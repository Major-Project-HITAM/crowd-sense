import { fastestFirst } from "./plannerSupervisor.mjs";

// Keep null separate from zero.
// Numeric strings are accepted for older API builds.

function number(value) {
  if (typeof value !== "number" && typeof value !== "string") {
    return null;
  }

  if (typeof value === "string" && !value.trim()) {
    return null;
  }

  const n = Number(value);

  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function normalizeTier(pct) {
  const n = number(pct);

  if (n === null) return "UNKNOWN";
  if (n >= 140) return "Critical";
  if (n >= 120) return "Overcrowded";
  if (n >= 100) return "Very High";
  if (n >= 75) return "High";
  if (n >= 45) return "Moderate";

  return "Low";
}

export function formatOccupancy(
  passengers,
  capacity,
  occupancyPct
) {
  const cap = number(capacity) || 60;
  const pax = number(passengers);

  const pct =
    number(occupancyPct) ??
    (pax === null
      ? null
      : number(Math.round((pax / cap) * 100)));

  const label = pct === null
    ? "Unavailable"
    : pct + "%";

  return {
    cap,
    pax,
    pct,
    label,
    tier: normalizeTier(pct),

    detail:
      pax === null
        ? label
        : pax + "/" + cap + " · " + label,

    barWidth: Math.min(100, pct ?? 0),
  };
}

export function boarding(leg) {
  return formatOccupancy(
    leg?.predicted_occupancy ??
      leg?.predicted_passengers,
    leg?.bus_capacity,
    leg?.occupancy_pct
  );
}

export function legPeak(leg) {
  const peak = formatOccupancy(
    leg?.peak_occupancy,
    leg?.bus_capacity,
    leg?.peak_occupancy_pct
  );

  if (peak.pct !== null) {
    return peak;
  }

  const stops = leg?.polyline_stops;

  if (!Array.isArray(stops) || !stops.length) {
    return peak;
  }

  const values = stops.map((s) =>
    formatOccupancy(
      s?.predicted_passengers,
      leg.bus_capacity,
      s?.occupancy_pct
    )
  );

  if (values.some((v) => v.pct === null)) {
    return peak;
  }

  return values.reduce((a, b) =>
    a.pct >= b.pct ? a : b
  );
}

export function getOptionOccupancy(opt) {
  const legs = opt?.legs ?? [];

  const board = boarding(legs[0]);

  const reported = formatOccupancy(
    opt?.peak_occupancy ?? opt?.peak_passengers,
    opt?.bus_capacity ?? board.cap,
    opt?.peak_occupancy_pct
  );

  const legPeaks = legs.map(legPeak);

  const known = legPeaks.filter(
    (x) => x.pct !== null
  );

  const partial =
    legs.length > 1 &&
    known.length < legs.length;

  const best = known.reduce(
    (a, b) =>
      a.pct === null || b.pct > a.pct ? b : a,
    reported
  );

  const result = partial
    ? formatOccupancy(null, board.cap, null)
    : best;

  return {
    ...result,
    board,
    partial,
    label: partial ? "Incomplete" : result.label,
  };
}

export function byLowestPeak(a, b) {
  const left =
    getOptionOccupancy(a).pct ?? Infinity;

  const right =
    getOptionOccupancy(b).pct ?? Infinity;

  if (left !== right) {
    return left < right ? -1 : 1;
  }

  return fastestFirst(a, b) || 0;
}