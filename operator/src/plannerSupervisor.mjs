// One supervisor per Planner. Only the read-only planning operation may be retried.
export function elapsedMinutes(option) {
  function clock(text) {
    if (!/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(text)) return NaN;
    const [h, m] = text.split(":").map(Number);
    return h * 60 + m;
  }

  const delta =
    (clock(option.destination_arrival_clock) -
      clock(option.departure_clock) +
      1440) %
    1440;

  return (
    delta ||
    (option.total_duration_mins +
      (option.first_bus_eta_mins ?? 0) +
      (option.total_waiting_mins ?? 0) +
      (option.total_walking_mins ?? 0))
  );
}

export function fastestFirst(a, b) {
  return (
    elapsedMinutes(a) - elapsedMinutes(b) ||
    a.total_duration_mins - b.total_duration_mins ||
    a.first_bus_eta_mins - b.first_bus_eta_mins
  );
}

function validPlan(data) {
  return (
    Array.isArray(data?.options) &&
    data.total_options === data.options.length &&
    data.options.every(
      (o) =>
        o?.journey_id &&
        Number.isFinite(o.total_duration_mins) &&
        o.total_duration_mins >= 0 &&
        Array.isArray(o.legs) &&
        o.legs.length > 0 &&
        o.legs.every(
          (leg) =>
            leg?.route_id != null &&
            leg.route_number != null
        )
    )
  );
}

export function summarizeChecks(checks) {
  const eligible = checks.filter(
    (c) => c.kind !== "invalid"
  );

  const completed = eligible.length;

  const failed = eligible.filter(
    (c) => !["ok", "empty"].includes(c.kind)
  ).length;

  const times = eligible
    .map((c) => c.ms)
    .sort((a, b) => a - b);

  return {
    completed,
    failed,

    invalid: checks.length - completed,

    empty: eligible.filter(
      (c) => c.kind === "empty"
    ).length,

    retried: eligible.filter(
      (c) => c.retried
    ).length,

    recovered: eligible.filter(
      (c) =>
        c.retried &&
        ["ok", "empty"].includes(c.kind)
    ).length,

    failureRate: completed
      ? ((100 * failed) / completed).toFixed(1) + "%"
      : "—",

    p95:
      completed >= 20
        ? times[Math.ceil(completed * 0.95) - 1] + " ms"
        : "Need 20 searches",

    lastFailure: [...eligible]
      .reverse()
      .find((c) => !["ok", "empty"].includes(c.kind))
      ?.kind,
  };
}

export function createPlannerSupervisor(
  apiBase,
  {
    request = globalThis.fetch,
    timeoutMs = 15000,
    backoffMs = 350,
  } = {}
) {
  let active = null;

  function cancel() {
    active?.abort();
    active = null;
  }

  async function run(payload) {
    cancel();

    const controller = new AbortController();
    const { signal } = controller;

    active = controller;

    let expired = false;
    let retried = false;

    const start = performance.now();

    const deadline = setTimeout(() => {
      expired = true;
      controller.abort();
    }, timeoutMs);

    function finish(kind, message = "", data = null) {
      if (active !== controller) return null;

      return {
        data,
        message,
        check: {
          kind,
          retried,
          ms: Math.round(performance.now() - start),
        },
      };
    }

    try {
      const args = {
        method: "POST",

        headers: {
          "Content-Type": "application/json",
        },

        body: JSON.stringify(payload),
        signal,
      };

      const url = apiBase + "/journey/plan";

      let response = await request(url, args);

      // Automatically retry temporary server failures once.
      if (
        [502, 503, 504].includes(response.status) &&
        !signal.aborted
      ) {
        const retryAfter =
          response.headers?.get?.("Retry-After");

        const delay =
          retryAfter == null
            ? backoffMs
            : Math.max(
                backoffMs,
                /^\d+$/.test(retryAfter)
                  ? Number(retryAfter) * 1000
                  : Date.parse(retryAfter) - Date.now()
              );

        if (
          performance.now() - start + delay <
          timeoutMs
        ) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, delay);

            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve();
              },
              { once: true }
            );
          });

          signal.throwIfAborted();

          retried = true;

          response = await request(url, args);
        }
      }

      signal.throwIfAborted();

      if (!response.ok) {
        if ([400, 422].includes(response.status)) {
          return finish(
            "invalid",
            "Check both stops and your departure time."
          );
        }

        if (response.status === 404) {
          const detail = (
            await response.json().catch(() => null)
          )?.detail;

          if (
            typeof detail === "string" &&
            /stop.*not found/i.test(detail)
          ) {
            return finish(
              "invalid",
              "Choose a matching stop from the suggestions."
            );
          }
        }

        return finish(
          "HTTP " + response.status,
          "Journey planning is temporarily unavailable. Please try again."
        );
      }

      const data = await response.json();

      signal.throwIfAborted();

      // Validate backend response before displaying results.
      if (!validPlan(data)) {
        return finish(
          "invalid response",
          "Incomplete journey data. Please retry."
        );
      }

      return finish(
        data.options.length ? "ok" : "empty",
        "",
        data
      );
    } catch (error) {
      if (expired) {
        return finish(
          "timeout",
          "The search took too long. Try fewer transfers or retry."
        );
      }

      if (error instanceof SyntaxError) {
        return finish(
          "invalid response",
          "Unexpected journey data. Please retry."
        );
      }

      return finish(
        "network",
        "Unable to reach the journey planner. Check your connection and retry."
      );
    } finally {
      clearTimeout(deadline);

      if (active === controller) {
        active = null;
      }
    }
  }

  return { run, cancel };
}