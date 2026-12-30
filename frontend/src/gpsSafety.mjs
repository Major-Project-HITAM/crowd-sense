// Phone coordinates stay in the browser.
// Only a known stop on the selected route can be sent to Crowd Sense.

const PHONE_LABEL = "Passenger stop report";
const REPORT_INTERVAL_MS = 15000;
const MAX_REPORT_AGE = 90;
const MAX_SESSION_MS = 15 * 60 * 1000;

function inServiceArea(lat, lon) {
  return (
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    lat >= 17.1 &&
    lat <= 17.7 &&
    lon >= 78.1 &&
    lon <= 78.8
  );
}

export function stopReport(bus, coords) {
  if (
    !bus?.route_id ||
    !Array.isArray(bus.stops) ||
    !inServiceArea(coords?.latitude, coords?.longitude) ||
    !Number.isFinite(coords.accuracy) ||
    coords.accuracy < 0 ||
    coords.accuracy > 100
  ) {
    return null;
  }

  let nearest = null;
  let best = 200;

  for (const stop of bus.stops) {
    const lat = Number(stop?.lat ?? stop?.stop_lat);
    const lon = Number(stop?.lon ?? stop?.stop_lon);

    if (!inServiceArea(lat, lon)) continue;

    const metres = Math.hypot(
      (lat - coords.latitude) * 111320,
      (lon - coords.longitude) *
        111320 *
        Math.cos((lat * Math.PI) / 180)
    );

    if (metres <= best) {
      best = metres;

      nearest = {
        route_id: String(bus.route_id),
        bus_label: PHONE_LABEL,
        lat,
        lon,
      };
    }
  }

  return nearest;
}

export function createStopSharing({
  geo,
  publish,
  status,
  now = Date.now,
}) {
  let session = null;

  function stop(message = "") {
    const old = session;
    session = null;

    if (old) {
      clearTimeout(old.timer);

      old.pending?.abort();

      if (old.watch != null) {
        geo.clearWatch(old.watch);
      }
    }

    status(false, message);
  }

  function start(bus) {
    if (session) return;

    if (!geo?.watchPosition) {
      return stop(
        "Location is unavailable in this browser."
      );
    }

    if (!bus?.route_id || !bus.stops?.length) {
      return stop("No stops available for this bus.");
    }

    const current = {
      last: -Infinity,
      started: now(),
    };

    session = current;

    const expire = () => {
      if (session === current) {
        stop("Sharing ended after 15 minutes.");
      }
    };

    current.timer = setTimeout(
      expire,
      MAX_SESSION_MS
    );

    status(
      true,
      "Waiting for location permission and a GPS reading…"
    );

    const update = async (position) => {
      if (session !== current || current.pending) {
        return;
      }

      const time = now();

      if (time - current.started >= MAX_SESSION_MS) {
        return expire();
      }

      if (time - current.last < REPORT_INTERVAL_MS) {
        return;
      }

      const payload = stopReport(
        bus,
        position?.coords
      );

      if (
        !payload ||
        !Number.isFinite(position?.timestamp) ||
        Math.abs(time - position.timestamp) > 15000
      ) {
        status(
          true,
          "Waiting for a clear GPS reading near a stop on this route."
        );

        return;
      }

      current.last = time;

      const request = new AbortController();

      current.pending = request;

      const timer = setTimeout(
        () => request.abort(),
        6000
      );

      try {
        const response = await publish(
          payload,
          request.signal
        );

        if (session !== current) return;

        if (
          !response?.ok ||
          (await response.json()).status !== "ok"
        ) {
          throw new Error("Report unconfirmed");
        }

        if (session === current) {
          status(
            true,
            "Shared a nearby stop. Sharing ends after 15 minutes."
          );
        }
      } catch {
        if (session === current) {
          stop(
            "Could not confirm the stop report. Sharing stopped."
          );
        }
      } finally {
        clearTimeout(timer);
        current.pending = null;
      }
    };

    try {
      const watch = geo.watchPosition(
        update,

        (err) => {
          if (session !== current) return;

          stop(
            err?.code === 1
              ? "Permission denied. Sharing is off."
              : "GPS unavailable. Sharing stopped."
          );
        },

        {
          enableHighAccuracy: true,
          maximumAge: 3000,
          timeout: 15000,
        }
      );

      if (session === current) {
        current.watch = watch;
      } else {
        geo.clearWatch(watch);
      }
    } catch {
      stop("Unable to start location sharing.");
    }
  }

  return {
    start,
    stop,
  };
}

export function mapReports(
  data,
  routeId,
  showDemo = false
) {
  if (
    String(data?.route_id) !== String(routeId) ||
    !Array.isArray(data?.vehicles)
  ) {
    return [];
  }

  const result = [];

  for (const item of data.vehicles) {
    if (!inServiceArea(item?.lat, item?.lon)) {
      continue;
    }

    const label = String(item.label ?? "").trim();

    const demo =
      item.source === "GTFS_LIVE" ||
      /^GTFS-RT #\d+$/i.test(label);

    if (demo) {
      if (showDemo) {
        result.push({
          lat: item.lat,
          lon: item.lon,
          kind: "Demo",
        });
      }

      continue;
    }

    if (
      item.source !== "LIVE_GPS" ||
      !Number.isFinite(item.seconds_ago) ||
      item.seconds_ago < 0 ||
      item.seconds_ago >= MAX_REPORT_AGE
    ) {
      continue;
    }

    // Exclude older precise phone GPS reports.

    if (/^Live GPS/i.test(label)) {
      continue;
    }

    result.push({
      lat: item.lat,
      lon: item.lon,

      kind:
        label === PHONE_LABEL
          ? "Rider stop"
          : "GPS report",
    });
  }

  return result;
}

// Each map view owns its own polling process.
// Previous routes cannot update the newly selected map.

export function watchRouteReports({
  url,
  routeId,
  showDemo,
  render,
  request = fetch,
}) {
  let closed = false;
  let active = null;
  let timer;

  async function refresh() {
    if (closed || active) return;

    const controller = new AbortController();

    active = controller;

    const timeout = setTimeout(
      () => controller.abort(),
      4500
    );

    try {
      const res = await request(url, {
        signal: controller.signal,
        cache: "no-store",
      });

      if (!res.ok) {
        throw new Error("Feed unavailable");
      }

      const body = await res.json();

      if (!closed && !controller.signal.aborted) {
        render(
          mapReports(body, routeId, showDemo),
          false
        );
      }
    } catch {
      if (!closed) {
        render([], true);
      }
    } finally {
      clearTimeout(timeout);

      active = null;

      if (!closed) {
        timer = setTimeout(refresh, 5000);
      }
    }
  }

  refresh();

  return () => {
    closed = true;

    clearTimeout(timer);

    active?.abort();
  };
}