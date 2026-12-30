import { useEffect, useRef, useState, useReducer } from "react";

const TILE_URL =
  import.meta.env.VITE_MAP_TILE_URL ||
  "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

const TILE_ATTRIBUTION =
  import.meta.env.VITE_MAP_TILE_ATTRIBUTION ||
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>';

const HYDERABAD_CENTER = [17.4126, 78.4772];

function toLatLng(point) {
  if (!point) return null;

  const rawLat = Array.isArray(point)
    ? point[0]
    : point.lat ?? point.stop_lat;

  const rawLon = Array.isArray(point)
    ? point[1]
    : point.lon ?? point.stop_lon;

  if (rawLat == null || rawLon == null || rawLat === "" || rawLon === "") {
    return null;
  }

  const lat = Number(rawLat);
  const lon = Number(rawLon);

  if (
    (lat === 0 && lon === 0) ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180
  ) {
    return null;
  }

  return [lat, lon];
}

// Use the demo only in local Vite development. Configure a compatible host
// in production, or set VITE_OSRM_BASE_URL=off for a network-free fallback.
const ROUTER = (import.meta.env.VITE_OSRM_BASE_URL ??
  (import.meta.env.DEV ? "https://router.project-osrm.org" : "")).trim().replace(/\/+$/, "");
const roadCache = new Map();
let nextStart = 0;

function metres(a, b) {
  const dx = (a[1] - b[1]) * Math.cos(a[0] * Math.PI / 180);
  return Math.hypot(a[0] - b[0], dx) * 111320;
}

function recordedPath(leg) {
  if (leg.geometry_source !== "gtfs_shape" || !Array.isArray(leg.polyline)) return null;
  const line = leg.polyline.map(toLatLng);
  const stops = orderedStops(leg);
  if (!stops || line.length < 3 || !line.every(Boolean)) return null;
  return metres(line[0], stops[0]) <= 121 && metres(line.at(-1), stops.at(-1)) <= 121 ? line : null;
}

function orderedStops(leg) {
  const list = leg.polyline_stops;
  if (!Array.isArray(list) || list.length < 2) return null;
  if (leg.board_stop_id == null || leg.drop_stop_id == null || list.some(s => s?.stop_id == null)) return null;
  if (String(list[0].stop_id) !== String(leg.board_stop_id) ||
      String(list.at(-1).stop_id) !== String(leg.drop_stop_id)) return null;
  const pts = list.map(toLatLng);
  return pts.every(p => p && (p[0] || p[1])) ? pts : null;
}

// Sections use indexes, since the same stop ID can occur twice on a loop.
// Only gaps go to OSRM. No line joins the end of one section to the next.
function sectionsForLeg(leg, legIndex) {
  const stops = orderedStops(leg);
  const full = recordedPath(leg);
  const section = (from, to, path) => ({
    legIndex, path, stops: path || !stops ? null : stops.slice(from, to + 1),
    from: leg.polyline_stops?.[from]?.stop_name,
    to: leg.polyline_stops?.[to]?.stop_name,
  });
  const fallback = () => [section(0, (stops?.length ?? 0) - 1, full)];
  if (full || !stops || !Array.isArray(leg.shape_sections) || !leg.shape_sections.length) return fallback();
  const result = [];
  let cursor = 0;
  for (const run of leg.shape_sections) {
    const { start_index: start, end_index: end, polyline } = run ?? {};
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < cursor ||
        end <= start || end >= stops.length || !Array.isArray(polyline)) return fallback();
    const path = polyline.map(toLatLng);
    if (path.length < 3 || !path.every(Boolean) ||
        metres(path[0], stops[start]) > 121 || metres(path.at(-1), stops[end]) > 121) return fallback();
    if (start > cursor) result.push(section(cursor, start, null));
    result.push(section(start, end, path));
    cursor = end;
  }
  if (cursor < stops.length - 1) result.push(section(cursor, stops.length - 1, null));
  return result;
}

function checkRoadResponse(data, stops) {
  const route = data?.routes?.[0];
  if (data?.code !== "Ok" || route?.geometry?.type !== "LineString" ||
      !Array.isArray(route.geometry.coordinates) || !Array.isArray(route.legs) ||
      route.legs.length !== stops.length - 1 ||
      !Array.isArray(data.waypoints) || data.waypoints.length !== stops.length) return null;

  const points = route.geometry.coordinates.map(([lon, lat]) => toLatLng([lat, lon]));
  if (points.length < 2 || !points.every(Boolean)) return null;
  // Match the routed waypoints in order. Never trust an endpoint-only
  // shortcut, the opposite direction, or a large unscheduled detour.
  let cursor = 0;
  for (let i = 0; i < stops.length; i++) {
    const loc = data.waypoints[i]?.location;
    const snapped = Array.isArray(loc) && toLatLng([loc[1], loc[0]]);
    if (!snapped || metres(snapped, stops[i]) > 100) return null;
    if (!i && metres(points[0], snapped) > 5) return null;
    if (i === stops.length - 1 && metres(points.at(-1), snapped) > 5) return null;
    const start = cursor;
    while (cursor < points.length && metres(points[cursor], snapped) > 5) cursor++;
    if (cursor === points.length) return null;
    if (i) {
      const distance = route.legs[i-1]?.distance;
      const direct = metres(stops[i-1], stops[i]);
      const limit = Math.max(850, 3 * direct + 250);
      if (!Number.isFinite(distance) || distance < 0 || distance > limit) return null;
      // Detect a large spur which returns to the same block before the
      // next scheduled stop. Keep visits that actually serve another stop.
      const samples = [];
      let travelled = 0;
      for (let j = start; j <= cursor; j++) {
        if (j > start) travelled += metres(points[j - 1], points[j]);
        if (travelled > limit) return null;
        if (samples.length && j !== cursor && travelled - samples.at(-1).at < 20) continue;
        for (const sample of samples) {
          if (travelled - sample.at <= 500) break;
          if (metres(points[j], sample.point) < 55) return null;
        }
        samples.push({ at: travelled, point: points[j] });
      }
    }
  }
  // A route may revisit the destination and then continue beyond it.
  // Never render an unverified tail after the matched final waypoint.
  if (cursor < points.length - 1) return points.slice(0, cursor + 1);
  return points;
}

function pause(ms, signal) {
  return new Promise(resolve => {
    if (signal.aborted) return resolve();
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    const timer = setTimeout(finish, ms);
    signal.addEventListener("abort", finish, { once: true });
  });
}

async function estimateRoad(stops, signal, onProblem = () => {}) {
  if (!ROUTER || ROUTER === "off" || !stops || stops.length > 90 || signal.aborted) return null;
  // Only scheduled stop coordinates go to the router. Never send GPS,
  // passenger reports, API keys, or alternative journeys.
  const key = stops.map(([lat, lon]) => lon.toFixed(6) + "," + lat.toFixed(6)).join(";");
  if (roadCache.has(key)) return roadCache.get(key);
  while (Date.now() < nextStart && !signal.aborted) await pause(nextStart - Date.now(), signal);
  if (signal.aborted) return null;
  nextStart = Date.now() + 1100;
  const request = new AbortController();
  const cancel = () => request.abort();
  signal.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(cancel, 7500);
  try {
    const res = await fetch(ROUTER + "/route/v1/driving/" + key +
      "?overview=full&geometries=geojson&alternatives=false&steps=false&continue_straight=true",
      { signal: request.signal, credentials: "omit", referrerPolicy: "strict-origin" });
    if (!res.ok) {
      onProblem(res.status === 429 ? "Road service busy" : "Road service unavailable");
      return null;
    }
    const path = checkRoadResponse(await res.json(), stops);
    if (request.signal.aborted) return null;
    if (!path) {
      onProblem("Road path could not be verified");
      return null;
    }
    if (roadCache.size >= 64) roadCache.delete(roadCache.keys().next().value);
    roadCache.set(key, path);
    return path;
  } catch {
    if (!signal.aborted) onProblem(request.signal.aborted ? "Routing timed out" : "Road service unavailable");
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
  }
}

function useRoadEstimates(sections) {
  const key = JSON.stringify(sections.map(section => section.stops));
  const [result, setResult] = useState(null);
  const [attempt, retry] = useReducer(n => n + 1, 0);
  useEffect(() => {
    const stops = JSON.parse(key);
    if (!stops.some(Boolean) || !ROUTER || ROUTER === "off") return;
    const controller = new AbortController();
    const { signal } = controller;
    async function run() {
      // Avoid requests for rapid selection changes and StrictMode remounts.
      await pause(350, signal);
      const paths = [];
      const issues = [];
      for (const list of stops) {
        if (signal.aborted) return;
        paths.push(await estimateRoad(list, signal, message => issues.push(message)));
      }
      if (!signal.aborted) setResult({ key, paths, attempt, problem: issues[0] });
    }
    run();
    return () => controller.abort();
  }, [key, attempt]);
  const current = result?.key === key && result.attempt === attempt ? result : null;
  return { estimates: current?.paths, problem: current?.problem, retry };
}

function popupContent(title, detail) {
  const root = document.createElement("div");
  const heading = document.createElement("strong");

  heading.textContent = title;
  root.appendChild(heading);

  if (detail) {
    const line = document.createElement("div");
    line.textContent = detail;
    root.appendChild(line);
  }

  return root;
}

export default function JourneyMap({
  journey,
  sourceStopName = "Origin",
  activeLegIdx = 0,
  livePosition = null,
}) {
  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const layerGroupRef = useRef(null);
  const trackingLayerRef = useRef(null);
  const selectedLegs = Array.isArray(journey?.legs) ? journey.legs : [];
  const sections = selectedLegs.flatMap(sectionsForLeg);
  const { estimates, problem, retry } = useRoadEstimates(sections);

  useEffect(() => {
    const L = window.L;
    const container = containerRef.current;

    if (!L || !container || mapRef.current) return;

    const map = L.map(container, {
      preferCanvas: true,
      zoomAnimation: false,
      fadeAnimation: false,
    }).setView(HYDERABAD_CENTER, 12);

    L.tileLayer(TILE_URL, {
      attribution: TILE_ATTRIBUTION,
      maxZoom: 19,
      keepBuffer: 1,
      updateWhenIdle: true,
    }).addTo(map);

    const routeLayer = L.layerGroup().addTo(map);
    const trackingLayer = L.layerGroup().addTo(map);

    mapRef.current = map;
    layerGroupRef.current = routeLayer;
    trackingLayerRef.current = trackingLayer;

    return () => {
      routeLayer.clearLayers();
      trackingLayer.clearLayers();
      map.remove();
      mapRef.current = null;
      layerGroupRef.current = null;
      trackingLayerRef.current = null;
    };
  }, []);

  useEffect(() => {
    const L = window.L;
    const map = mapRef.current;
    const layerGroup = layerGroupRef.current;

    if (!L || !map || !layerGroup) return;

    layerGroup.clearLayers();

    const legs = Array.isArray(journey?.legs) ? journey.legs : [];
    const allBounds = [];

    const endpoints = legs.map(() => ({}));
    legs.flatMap(sectionsForLeg).forEach((part, index) => {
      const coords = part.path || estimates?.[index];
      if (!coords || coords.length < 2) return;
      const isActive = part.legIndex === activeLegIdx;
      L.polyline(coords, {
        color: isActive ? "#5B21B6" : "#7C3AED",
        weight: isActive ? 5 : 3.5,
        opacity: isActive ? 0.95 : 0.65,
        dashArray: part.path ? null : "10 5",
        smoothFactor: 0.4,
        interactive: false,
      }).addTo(layerGroup);
      allBounds.push(...coords);
      endpoints[part.legIndex].start ??= coords[0];
      endpoints[part.legIndex].end = coords.at(-1);
    });

    legs.forEach((leg, idx) => {
      const color = idx === activeLegIdx ? "#5B21B6" : "#7C3AED";
      // Render intermediate scheduled stops from the backend.
      const stops = Array.isArray(leg.polyline_stops)
        ? leg.polyline_stops
        : [];

      stops.slice(1, -1).forEach((stop, stopIndex) => {
        const point = toLatLng(stop);
        if (!point) return;

        L.circleMarker(point, {
          radius: 4,
          fillColor: "#FFFFFF",
          color,
          weight: 2,
          fillOpacity: 1,
        })
          .bindPopup(
            popupContent(
              `Stop ${stopIndex + 2} · ${stop.stop_name || "Bus stop"}`,
              stop.occupancy_pct != null
                ? `Estimated occupancy: ${stop.occupancy_pct}%`
                : ""
            )
          )
          .addTo(layerGroup);

        allBounds.push(point);
      });

      const boardPt = toLatLng({
        lat: leg.board_lat,
        lon: leg.board_lon,
      }) || toLatLng(stops[0]) || endpoints[idx].start;

      const dropPt = toLatLng({
        lat: leg.drop_lat,
        lon: leg.drop_lon,
      }) || toLatLng(stops.at(-1)) || endpoints[idx].end;

      if (boardPt) {
        const label = idx === 0
          ? `${sourceStopName} (Board)`
          : `Transfer ${idx}: ${leg.board_stop_name || "Stand"}`;

        L.circleMarker(boardPt, {
          radius: idx === 0 ? 8 : 7,
          fillColor: idx === 0 ? "#5B21B6" : "#F59E0B",
          color: "#FFFFFF",
          weight: 2,
          fillOpacity: 1,
        })
          .bindPopup(
            popupContent(label, `Bus ${leg.route_number || ""}`)
          )
          .addTo(layerGroup);

        allBounds.push(boardPt);
      }

      if (dropPt) {
        const isFinal = idx === legs.length - 1;

        L.circleMarker(dropPt, {
          radius: isFinal ? 8 : 6,
          fillColor: isFinal ? "#10B981" : "#FFFFFF",
          color: isFinal ? "#065F46" : "#5B21B6",
          weight: 2.5,
          fillOpacity: 1,
        })
          .bindPopup(popupContent(leg.drop_stop_name || "Stop"))
          .addTo(layerGroup);

        allBounds.push(dropPt);
      }
    });

    map.invalidateSize();

    if (allBounds.length >= 2) {
      map.fitBounds(allBounds, {
        padding: [36, 36],
        maxZoom: 16,
        animate: false,
      });
    } else if (allBounds.length === 1) {
      map.setView(allBounds[0], 14, { animate: false });
    }
  }, [journey, sourceStopName, activeLegIdx, estimates]);

  useEffect(() => {
    const L = window.L;
    const map = mapRef.current;
    const trackingLayer = trackingLayerRef.current;

    if (!L || !map || !trackingLayer) return;

    trackingLayer.clearLayers();

    const pt = toLatLng(livePosition);
    if (!pt) return;

    const icon = L.divIcon({
      className: "",
      iconSize: [28, 28],
      iconAnchor: [14, 14],
      html: '<div style="width:28px;height:28px;border-radius:9999px;background:#5B21B6;border:3px solid #EDE9FE;box-shadow:0 2px 8px rgba(91,33,182,0.45);"></div>',
    });

    L.marker(pt, {
      icon,
      zIndexOffset: 1000,
    }).addTo(trackingLayer);
  }, [livePosition]);

  const hasEstimate = estimates?.some(Boolean);
  const hasFeed = sections.some(section => section.path);
  const missing = sections.filter((part, i) => !part.path && !estimates?.[i]);
  const hasGap = missing.length > 0;
  const pending = !estimates && ROUTER && ROUTER !== "off" && missing.some(part => part.stops);
  const first = missing[0];
  const gapLabel = first?.from && first?.to
    ? first.from + " → " + first.to + (missing.length > 1 ? " (+" + (missing.length - 1) + " more)" : "")
    : "Selected stops";

  return (
    <div className="relative w-full h-full">
      <div
        ref={containerRef}
        style={{ width: "100%", height: "100%" }}
        aria-label="Journey route map"
      />

      {sections.length > 0 && (
        <div role="status" className="absolute bottom-6 left-2 z-[500] max-w-[90%] bg-white/95 border border-slate-200 rounded-md px-2 py-1 text-[11px] text-slate-700">
          {hasFeed && <div>Solid · GTFS route shape</div>}
          {hasEstimate && <div>Dashed · Estimated road path via <a className="underline" href="https://project-osrm.org/" target="_blank" rel="noreferrer">OSRM</a> · <a className="underline" href="https://www.openstreetmap.org/fixthemap" target="_blank" rel="noreferrer">Fix map</a></div>}
          {hasGap && (
            <div className="flex items-center gap-2">
              <span>{pending ? "Checking roads…" : `${hasFeed || hasEstimate ? "Gap" : "Stops only"} · ${gapLabel} · ${problem || "Road path unavailable"}`}</span>
              {!pending && problem && (
                <button type="button" onClick={retry}
                  className="font-semibold text-violet-800 underline underline-offset-2">
                  Retry
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
