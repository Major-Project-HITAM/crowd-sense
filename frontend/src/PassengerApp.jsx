import "./planner.css";
import { createStopSharing, watchRouteReports } from "./gpsSafety.mjs";
import { boarding, byLowestPeak, formatOccupancy, getOptionOccupancy, legPeak } from "./crowdDisplay.mjs";
import { createPlannerSupervisor, elapsedMinutes, fastestFirst } from "./plannerSupervisor.mjs";
import { useEffect, useRef, useState } from "react";
import {
  Search,
  MapPin,
  Clock,
  ArrowLeft,
  ThumbsUp,
  Navigation,
  LocateFixed,
  RefreshCw,
  Footprints,
  Play,
  Square,
  Bell,
  ShieldAlert,
  ArrowRight,
} from "lucide-react";
import JourneyMap from "./components/JourneyMap";
import SmartInsights from "./components/SmartInsights";

const API_BASE = import.meta.env.VITE_API_BASE || "/api";
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const HOURS = Array.from({ length: 17 }, (_, i) => i + 6);
const QUICK_HUBS = [
  "Secunderabad",
  "Ameerpet",
  "Malkajgiri",
  "Hitech City",
  "Kukatpally",
  "Mehdipatnam",
  "Uppal",
];

const MAP_TILE_URL = import.meta.env.VITE_MAP_TILE_URL || "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const MAP_TILE_ATTRIBUTION = import.meta.env.VITE_MAP_TILE_ATTRIBUTION || '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>';

const CROWD_STYLES = {
  Low: {
    badge: "bg-emerald-50 text-emerald-700 border border-emerald-200",
    bar: "bg-emerald-500",
    hex: "#10B981",
    text: "text-emerald-700",
  },
  Moderate: {
    badge: "bg-amber-50 text-amber-700 border border-amber-200",
    bar: "bg-amber-500",
    hex: "#F59E0B",
    text: "text-amber-700",
  },
  High: {
    badge: "bg-orange-50 text-orange-700 border border-orange-200",
    bar: "bg-orange-500",
    hex: "#EA580C",
    text: "text-orange-700",
  },
  "Very High": {
    badge: "bg-rose-50 text-rose-700 border border-rose-200",
    bar: "bg-rose-500",
    hex: "#E11D48",
    text: "text-rose-700",
  },
  Overcrowded: {
    badge: "bg-red-100 text-red-800 border border-red-300",
    bar: "bg-red-600",
    hex: "#DC2626",
    text: "text-red-800",
  },
  Critical: {
    badge: "bg-purple-100 text-purple-900 border border-purple-300",
    bar: "bg-purple-700",
    hex: "#6D28D9",
    text: "text-purple-900",
  },
  UNKNOWN: {
    badge: "bg-slate-100 text-slate-600 border border-slate-200",
    bar: "bg-slate-400",
    hex: "#64748B",
    text: "text-slate-600",
  },
};

const FEEDBACK_OPTIONS = [
  { value: "empty_bus", label: "Empty" },
  { value: "seats_available", label: "Seats" },
  { value: "mostly_standing", label: "Standing" },
  { value: "very_crowded", label: "Crowded" },
  { value: "footboard_passengers", label: "Footboard" },
  { value: "unable_to_board", label: "No Board" },
];

const LEGACY_CROWD_FALLBACK = {
  empty_bus: "Low",
  seats_available: "Low",
  mostly_standing: "Moderate",
  very_crowded: "High",
  footboard_passengers: "High",
  unable_to_board: "High",
};

function newReportId() {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (byte, i) =>
    ([4, 6, 8, 10].includes(i) ? "-" : "") + byte.toString(16).padStart(2, "0")
  ).join("");
}

function CrowdBar({ occ, showPeak = false }) {
  const style = CROWD_STYLES[occ.tier];
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
      <span className="text-slate-600">
        At boarding <strong className="font-semibold text-slate-800">{showPeak ? occ.board.label : occ.label}</strong>
      </span>
      {showPeak && <span className="text-slate-600">
        Trip peak <strong className={style.text}>{occ.label}</strong>
      </span>}
      {occ.pct !== null && (
        <div aria-hidden="true" className="flex-1 min-w-16 h-1.5 rounded-full bg-slate-100 overflow-hidden">
          <div className={`h-full ${style.bar}`} style={{ width: `${occ.barWidth}%` }} />
        </div>
      )}
    </div>
  );
}

function getPrimaryBoardStop(opt) {
  const firstLeg = opt?.legs?.[0];
  return (
    firstLeg?.board_stop_name ||
    opt?.board_stop_name ||
    firstLeg?.stop_name ||
    "Hub Stand"
  );
}

function boardKey(option) {
  const id = option?.legs?.[0]?.board_stop_id;
  return id == null ? "name:" + getPrimaryBoardStop(option) : "id:" + id;
}

function formatProvenance(item, fallbackSource = "synthetic") {
  const prov = item?.provenance || (item?.active_reports_count > 0 ? "reported" : "estimated");
  const src = item?.data_source || fallbackSource;
  return `${prov} · ${src}`;
}

function formatDuration(mins, compact = false) {
  if (mins === null || mins === undefined || Number.isNaN(Number(mins))) return "—";
  const total = Math.max(0, Math.round(Number(mins)));
  if (total < 60) return compact ? `${total}m` : `${total} min`;
  const hrs = Math.floor(total / 60);
  const rem = total % 60;
  if (compact) return rem > 0 ? `${hrs}h ${rem}m` : `${hrs}h`;
  return rem > 0 ? `${hrs} hr ${rem} min` : `${hrs} hr`;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

async function lookupPlaces(text) {
  const res = await fetchWithTimeout(API_BASE + "/journey/places?q=" + encodeURIComponent(text.trim()), {}, 5000);
  if (!res.ok) throw new Error("Stop search unavailable");
  const places = await res.json();
  if (!Array.isArray(places)) throw new Error("Unexpected stop search result");
  return places;
}

const noPlaces = "No match in this timetable. Try a nearby landmark or a shorter name.";
const stopLabel = stop => stop.display_name || stop.stop_name;
const routeCountLabel = n => n === 1 ? "1 route" : n + " routes";
const morePlaces = (n, limit, change) => n > limit && (
  <button type="button" onMouseDown={e => e.preventDefault()} onClick={() => change(limit + 40)}
    className="w-full py-2 text-xs font-semibold text-purple-800 bg-purple-50">
    Show more stops ({n - limit} remaining)
  </button>
);
const placeOption = (stop, select) => (
  <button key={"place-" + stop.stop_id} type="button" onMouseDown={e => e.preventDefault()}
    onClick={() => select(stop)}
    className="w-full text-left px-3 py-2.5 text-xs hover:bg-purple-50 flex items-center gap-2 justify-between border-b border-slate-100">
    <span className="break-words">{stop.match_kind === "suggested" ? "Did you mean " + stopLabel(stop) + "?" : stopLabel(stop)}</span>
    <span className="text-[10px] text-slate-500 shrink-0">{routeCountLabel(stop.route_count)}</span>
  </button>
);

function smoothCurveCoords(coords, subdivisions = 3) {
  if (!Array.isArray(coords) || coords.length < 3) return coords;
  const result = [coords[0]];
  for (let i = 0; i < coords.length - 1; i++) {
    const p0 = coords[Math.max(0, i - 1)];
    const p1 = coords[i];
    const p2 = coords[i + 1];
    const p3 = coords[Math.min(coords.length - 1, i + 2)];
    for (let step = 1; step <= subdivisions; step++) {
      const t = step / subdivisions;
      const t2 = t * t;
      const t3 = t2 * t;
      const lat =
        0.5 *
        (2 * p1[0] +
          (-p0[0] + p2[0]) * t +
          (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2 +
          (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3);
      const lon =
        0.5 *
        (2 * p1[1] +
          (-p0[1] + p2[1]) * t +
          (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2 +
          (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3);
      result.push([lat, lon]);
    }
  }
  return result;
}

export default function App() {
  // Timetable controls use Hyderabad time regardless of the browser's timezone.
  const now = new Date(Date.now() + 330 * 60000);
  const jsDayToPython = (now.getUTCDay() + 6) % 7;
  const clampedHour = Math.max(6, Math.min(22, now.getUTCHours()));

  const [activeTab, setActiveTab] = useState("journey");
  const [dayOfWeek, setDayOfWeek] = useState(jsDayToPython);
  const [hour, setHour] = useState(clampedHour);
  const [openMenu, setOpenMenu] = useState(null); // "day" | "hour" | null

  // Stop Search & Live Arrivals
  const [query, setQuery] = useState("Secunderabad");
  const [stops, setStops] = useState([]);
  const [stopFilter, setStopFilter] = useState("ALL");
  const [selectedStop, setSelectedStop] = useState(null);
  const [buses, setBuses] = useState([]);
  const [loadingBuses, setLoadingBuses] = useState(false);
  const [stopError, setStopError] = useState("");

  // Single-bus route map
  const [selectedBus, setSelectedBus] = useState(null);
  const routeForecast = selectedBus; // Use the same trip and prediction batch as the card.
  const [activeStopSeq, setActiveStopSeq] = useState(null);

  // Live GPS
  const [liveVehicles, setLiveVehicles] = useState([]);
  const [sharingGps, setSharingGps] = useState(false);
  const [sharePrompt, setSharePrompt] = useState(false);
  const [shareMessage, setShareMessage] = useState("");
  const [showDemo, setShowDemo] = useState(false);
  const [reportError, setReportError] = useState(false);
  const gpsSession = useRef(null);
  const roadGeometryCacheRef = useRef(new Map());

  const passengerMapContainerRef = useRef(null);
  const passengerLeafletMapRef = useRef(null);
  const passengerLayerRef = useRef(null);
  const liveBusLayerRef = useRef(null);
  const passengerMarkersBySeqRef = useRef({});

  // Journey Planner (supports hub-wide or specific sub-stop/bay selection)
  const [srcQuery, setSrcQuery] = useState("Secunderabad");
  const [dstQuery, setDstQuery] = useState("Mehdipatnam");
  const [fromLimit, setFromLimit] = useState(40);
  const [toLimit, setToLimit] = useState(40);
  const [liveLimit, setLiveLimit] = useState(40);
  const [srcPlaces, setSrcPlaces] = useState([]);
  const [destStatus, setDestStatus] = useState("");
  const [liveHint, setLiveHint] = useState("");
  const [srcMatches, setSrcMatches] = useState([]);
  const [standStatus, setStandStatus] = useState("");
  const [dstMatches, setDstMatches] = useState([]);
  const [showSrcDropdown, setShowSrcDropdown] = useState(false);
  const [showDstDropdown, setShowDstDropdown] = useState(false);
  const [selectedSrcStop, setSelectedSrcStop] = useState(null);
  const [selectedDstStop, setSelectedDstStop] = useState(null);
  const [selectedBayFilter, setSelectedBayFilter] = useState("ALL");

  const [departureMode, setDepartureMode] = useState("sidebar");
  const [futureTime, setFutureTime] = useState("09:00");
  const [priority, setPriority] = useState("balanced");
  const [maxInterchanges, setMaxInterchanges] = useState(2);
  const [sortBy, setSortBy] = useState("recommended");

  const [supervisor] = useState(() => createPlannerSupervisor(API_BASE));
  const [journeyError, setJourneyError] = useState("");
  const [journeyResponse, setJourneyResponse] = useState(null);
  const [loadingJourney, setLoadingJourney] = useState(false);
  const [activeJourney, setActiveJourney] = useState(null);

  // Journey Mode
  const [journeyModeActive, setJourneyModeActive] = useState(false);
  const [activeLegIdx, setActiveLegIdx] = useState(0);
  const [delayOffsetMins, setDelayOffsetMins] = useState(0);
  const [journeyAlert, setJourneyAlert] = useState("");
  const [feedbackToast, setFeedbackToast] = useState("");

  const [metrics, setMetrics] = useState(null);

  const stopRequest = useRef(0);
  const arrivalRequest = useRef(0);
  const reportsChanged = useRef(false);
  const reportLock = useRef(false);
  const pendingReports = useRef(new Map());
  const confirmedReports = useRef(new Map());
  const [sendingReport, setSendingReport] = useState(null);
  const [reportNotice, setReportNotice] = useState(null);
  useEffect(() => {
    if (!reportNotice) return;
    const timer = setTimeout(() => setReportNotice(null), reportNotice.error ? 9000 : 4500);
    return () => clearTimeout(timer);
  }, [reportNotice]);
  const previousTime = useRef([dayOfWeek, hour]);
  const headerPickerRef = useRef(null);
  const detailsRef = useRef(null);
  const resultsRef = useRef(null);
  const lastRouteButton = useRef(null);
  useEffect(() => {
    if (!openMenu) return;
    const handleClickOutside = (e) => {
      if (headerPickerRef.current && !headerPickerRef.current.contains(e.target)) {
        setOpenMenu(null);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [openMenu]);

  const getRoadSnappedCoords = async (coords, externalSignal = null) => {
    if (!Array.isArray(coords) || coords.length < 2) return coords;
    let waypoints = coords;
    if (coords.length > 10) {
      const step = (coords.length - 1) / 9;
      waypoints = Array.from({ length: 10 }, (_, i) => coords[Math.round(i * step)]);
    }
    const cacheKey = waypoints.map((c) => `${c[0].toFixed(4)},${c[1].toFixed(4)}`).join("|");
    if (roadGeometryCacheRef.current.has(cacheKey)) return roadGeometryCacheRef.current.get(cacheKey);
    const fallback = smoothCurveCoords(coords);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 900);
    if (externalSignal) externalSignal.addEventListener("abort", () => controller.abort(), { once: true });
    try {
      const coordStr = waypoints.map((c) => `${c[1]},${c[0]}`).join(";");
      const res = await fetch(
        `https://router.project-osrm.org/route/v1/driving/${coordStr}?overview=simplified&geometries=geojson`,
        { signal: controller.signal }
      );
      if (res.ok) {
        const data = await res.json();
        const rawCoords = data?.routes?.[0]?.geometry?.coordinates;
        if (Array.isArray(rawCoords) && rawCoords.length >= 2) {
          const snapped = rawCoords.map(([lon, lat]) => [lat, lon]);
          roadGeometryCacheRef.current.set(cacheKey, snapped);
          return snapped;
        }
      }
    } catch {
      if (!externalSignal?.aborted) roadGeometryCacheRef.current.set(cacheKey, fallback);
    } finally {
      clearTimeout(timer);
    }
    return fallback;
  };

  useEffect(() => {
    fetchWithTimeout(`${API_BASE}/health`, {}, 5000)
      .then((res) => res.json())
      .then((data) => {
        setMetrics(data.model_metrics || null);
      })
      .catch(() => setMetrics(null));
  }, []);

  useEffect(() => {
    const trimmed = srcQuery.trim();
    setFromLimit(40);
    setSrcMatches([]);
    setSrcPlaces([]);
    setStandStatus("");
    if (trimmed.length < 2 || selectedSrcStop?.stand_label) return;
    let current = true;
    setStandStatus("Finding stops…");
    const timer = setTimeout(async () => {
      try {
        const places = selectedSrcStop ? [] : await lookupPlaces(trimmed);
        if (!current) return;
        setSrcPlaces(places);
        const exact = places.filter(s => s.match_kind === "exact");
        const expand = selectedSrcStop || exact.length === 1 || /^(secunderabad|secbad)$/i.test(trimmed);
        if (!expand && places.length) {
          setStandStatus(places[0]?.match_kind === "nearby" ? "Choose a nearby bus stop for this landmark." : "");
          return;
        }
        const ref = selectedSrcStop?.stop_id || (exact.length === 1 ? exact[0].stop_id : trimmed);
        const res = await fetchWithTimeout(API_BASE + "/journey/stands?q=" + encodeURIComponent(ref), {}, 5000);
        if (!res.ok) throw new Error();
        const rows = await res.json();
        if (!Array.isArray(rows)) throw new Error();
        if (!current) return;
        const hub = selectedSrcStop || (exact.length === 1 ? { ...exact[0], isHub: true } : null);
        setSrcMatches(rows.map((s, index) => {
          const suffix = " · " + s.stop_id;
          const label = s.stand_label.endsWith(suffix)
            ? s.stand_label.slice(0, -suffix.length) + " · Stand " + (index + 1) : s.stand_label;
          return { ...s, hub, stand_label: label.replace(/\btwd\b/gi, "towards") };
        }));
        setStandStatus(rows.length || places.length ? "" : noPlaces);
      } catch {
        if (current) setStandStatus("Stop lookup unavailable. Check the backend and retry.");
      }
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [srcQuery, selectedSrcStop]);

  useEffect(() => {
    const trimmed = dstQuery.trim();
    setToLimit(40);
    setDstMatches([]);
    setDestStatus("");
    if (trimmed.length < 2 || selectedDstStop) return;
    let current = true;
    setDestStatus("Finding stops…");
    const timer = setTimeout(async () => {
      try {
        const rows = await lookupPlaces(trimmed);
        if (!current) return;
        setDstMatches(rows);
        setDestStatus(!rows.length ? noPlaces : rows[0].match_kind === "nearby" ? "Choose a nearby bus stop for this landmark." : "");
      } catch {
        if (current) setDestStatus("Stop lookup unavailable. Check the backend and retry.");
      }
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [dstQuery, selectedDstStop]);

  const stopGpsSharing = (message = "") => {
    gpsSession.current?.stop();
    gpsSession.current = null;
    setSharePrompt(false);
    setSharingGps(false);
    setShareMessage(message);
  };

  const startStopReports = () => {
    if (!sharePrompt || !selectedBus || activeTab !== "passenger" || document.hidden) return;
    stopGpsSharing();
    const session = createStopSharing({
      geo: navigator.geolocation,
      status: (active, message) => {
        setSharingGps(active);
        setShareMessage(message);
      },
      publish: (payload, signal) => fetch(API_BASE + "/telemetry/live", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal,
      }),
    });
    gpsSession.current = session;
    session.start(selectedBus);
  };

  useEffect(() => {
    const leave = () => {
      if (gpsSession.current || sharePrompt) stopGpsSharing("Sharing is off. Start again to resume.");
    };
    const visibility = () => { if (document.hidden) leave(); };
    document.addEventListener?.("visibilitychange", visibility);
    window.addEventListener?.("pagehide", leave);
    return () => {
      document.removeEventListener?.("visibilitychange", visibility);
      window.removeEventListener?.("pagehide", leave);
    };
  }, [sharePrompt]);

  useEffect(() => () => gpsSession.current?.stop(), []);

  const handleSearch = async (searchText = query) => {
    if (searchText.trim().length < 2) {
      setStopError("Enter at least two characters to search.");
      return;
    }
    const requestId = ++stopRequest.current;
    arrivalRequest.current++;
    setSelectedStop(null);
    setStops([]);
    setBuses([]);
    setLoadingBuses(true);
    setQuery(searchText);
    setStopFilter("ALL");
    closeBusRouteMap();
    setStopError("");
    try {
      setLiveLimit(40);
      setLiveHint("");
      const data = await lookupPlaces(searchText);
      if (requestId !== stopRequest.current) return;
      setStops(data);
      const exact = data.filter(s => s.match_kind === "exact");
      const auto = data.length && !["suggested", "nearby"].includes(data[0].match_kind) &&
        (data.length === 1 || exact.length === 1 || /^secunderabad$/i.test(searchText.trim()));
      if (auto) loadBusesForStop(data[0], ...previousTime.current);
      else {
        setLiveHint(!data.length ? noPlaces : "Select a stop above to see arrivals.");
        setLoadingBuses(false);
        setSelectedStop(null);
        setBuses([]);
      }
    } catch {
      if (requestId !== stopRequest.current) return;
      setLoadingBuses(false);
      setStopError("Unable to look up stops. Please retry.");
    }
  };

  const loadBusesForStop = async (stop, day = dayOfWeek, at = hour) => {
    const requestId = ++arrivalRequest.current;
    setBuses([]);
    setSelectedStop(stop);
    setLoadingBuses(true);
    setStopError("");
    try {
      const res = await fetchWithTimeout(
        `${API_BASE}/journey/arrivals?stop_id=${encodeURIComponent(stop.stop_id)}&day_of_week=${day}&hour=${at}`
      );
      const data = await res.json();
      if (requestId !== arrivalRequest.current) return;
      if (res.status === 404 && data?.detail === "Not Found") {
        setStopError("The arrivals endpoint is missing. Restart the updated backend.");
        return;
      }
      if (!res.ok || !Array.isArray(data?.buses)) throw new Error("Invalid arrivals");
      setBuses(data.buses);
    } catch {
      if (requestId !== arrivalRequest.current) return;
      setBuses([]);
      setStopError("Arrivals are temporarily unavailable. Please retry.");
    } finally {
      if (requestId === arrivalRequest.current) setLoadingBuses(false);
    }
  };

  const buildBusQuery = (busObj) => {
    const params = new URLSearchParams({ day_of_week: String(dayOfWeek), hour: String(hour) });
    if (busObj?.board_stop_id) params.set("board_stop_id", busObj.board_stop_id);
    return params.toString();
  };

  const openBusRouteMap = (busItem) => {
    stopGpsSharing();
    setSelectedBus(busItem);
    setActiveStopSeq(null);
    setShowDemo(false);
    setReportError(false);
    setLiveVehicles([]);
  };

  const closeBusRouteMap = () => {
    stopGpsSharing();
    setSelectedBus(null);
    setLiveVehicles([]);
    setActiveStopSeq(null);
    setShowDemo(false);
  };

  useEffect(() => {
    if (activeTab !== "passenger" || !selectedBus?.route_id) return;
    setLiveVehicles([]);
    setReportError(false);
    const routeId = selectedBus.route_id;
    return watchRouteReports({
      url: API_BASE + "/routes/" + encodeURIComponent(routeId) + "/live-buses?" + buildBusQuery(selectedBus),
      routeId, showDemo,
      render: (vehicles, failed) => {
        setLiveVehicles(vehicles);
        setReportError(failed);
      },
    });
  }, [activeTab, selectedBus, dayOfWeek, hour, showDemo]);

  const handleReportCrowd = async (event, bus, category) => {
    event.stopPropagation();
    if (reportLock.current) return;
    const slot = {
      route_id: String(bus.route_id ?? "").trim(),
      stop_id: String(bus.board_stop_id ?? "").trim(),
      day_of_week: bus.boarding_day ?? dayOfWeek,
      hour: bus.boarding_hour ?? hour,
    };
    const label = FEEDBACK_OPTIONS.find(opt => opt.value === category)?.label;
    const place = `Bus ${bus.route_number} at ${bus.board_stop || slot.stop_id}`;
    const warn = text => setReportNotice({ error: true, text });
    if (!slot.route_id || !slot.stop_id || !label) {
      warn("Choose a bus with a valid boarding stand.");
      return;
    }

    // Retain the same ID for an uncertain result. A new passenger action
    // after confirmation gets a fresh ID. No phone ID or GPS is recorded.
    const key = JSON.stringify([slot, bus.trip_id, bus.board_sequence, category]);
    const now = Date.now();
    for (const [id, until] of confirmedReports.current) {
      if (until <= now) confirmedReports.current.delete(id);
    }
    if (confirmedReports.current.has(key)) {
      setReportNotice({ text: `${label} already saved for ${place}.` });
      return;
    }

    const request = arrivalRequest.current;
    reportLock.current = true;
    setSendingReport({ trip: bus.trip_id, sequence: bus.board_sequence, category });
    setReportNotice(null);
    try {
      const id = pendingReports.current.get(key) ?? newReportId();
      pendingReports.current.set(key, id);
      const body = { ...slot, report_category: category,
        crowd_level: LEGACY_CROWD_FALLBACK[category], report_id: id };
      const response = await fetchWithTimeout(`${API_BASE}/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status === 409) {
        warn("Report ID conflict. Check the previous submission before reporting again.");
        return;
      }
      if (response.status === 422 || response.status === 400) {
        pendingReports.current.delete(key);
        warn("Report rejected. Refresh the bus list and check the selected stand.");
        return;
      }
      if (!response.ok) throw new Error("Submission unconfirmed");
      const data = await response.json();
      if (data.status !== "ok" || data.report_id !== id || data.report_category !== category ||
          data.route_id !== slot.route_id || data.stop_id !== slot.stop_id ||
          data.day_of_week !== slot.day_of_week || data.hour !== slot.hour) {
        warn("The server did not confirm the exact report. Check the backend version before resending.");
        return;
      }
      pendingReports.current.delete(key);
      confirmedReports.current.set(key, Date.now() + 5000);
      reportsChanged.current = true;
      setReportNotice({ text: `${label} ${data.duplicate ? "already saved" : "saved"} for ${place}.` });
      if (request === arrivalRequest.current && selectedStop) loadBusesForStop(selectedStop);
    } catch {
      warn(`Could not confirm ${label} for ${place}. Tap the same button again to retry.`);
    } finally {
      reportLock.current = false;
      setSendingReport(null);
    }
  };

  const endTracking = () => {
    setJourneyModeActive(false);
    setActiveLegIdx(0);
    setDelayOffsetMins(0);
    setJourneyAlert("");
  };

  const invalidatePlan = () => {
    supervisor.cancel();
    setLoadingJourney(false);
    setJourneyResponse(null);
    setActiveJourney(null);
    setJourneyError("");
    setSelectedBayFilter("ALL");
    endTracking();
  };

  const executeJourneyPlan = async (
    srcVal = selectedSrcStop?.stop_id || srcQuery.trim(),
    dstVal = selectedDstStop?.stop_id || dstQuery.trim(),
    extraDelayMins = 0,
    overridePriority = priority,
    overrideMaxIx = maxInterchanges,
    overrideDepMode = departureMode,
    specificStand = selectedSrcStop?.stand_label ? selectedSrcStop : null
  ) => {
    setShowSrcDropdown(false);
    setShowDstDropdown(false);
    const source = String(srcVal ?? "").trim();
    const target = String(dstVal ?? "").trim();
    const depVal = overrideDepMode === "now" ? "now" : overrideDepMode === "future"
      ? futureTime : String(hour).padStart(2, "0") + ":00";
    if (!source || !target || !depVal || source.toLowerCase() === target.toLowerCase()) {
      invalidatePlan();
      setJourneyError("Choose two different stops and a departure time.");
      return;
    }
    const tracking = journeyModeActive && extraDelayMins > 0;
    if (!tracking) endTracking();
    setJourneyError("");
    setLoadingJourney(true);
    if (!tracking) setJourneyResponse(null);
    if (!tracking) setSelectedBayFilter("ALL");
    // A typed hub uses server-side expansion, independent of autocomplete timing.
    const candidateOriginIds = specificStand ? [String(specificStand.stop_id)] : undefined;
    const result = await supervisor.run({
      source_stop_id: source,
      source_stop_ids: candidateOriginIds,
      destination_stop_id: target,
      departure_time: depVal,
      day_of_week: dayOfWeek,
      max_interchanges: overrideMaxIx,
      delay_offset_mins: extraDelayMins,
      preferences: {
        priority: overridePriority,
        max_walking_distance_m: 400,
        show_high_crowd: true,
        min_safety_buffer_mins: 2,
      },
    });
    if (!result) return; // A newer search or edit owns the UI now.
    // Anonymous client timings. A failed report never blocks a journey.
    const {kind, ms, retried} = result.check;
    void fetchWithTimeout(API_BASE + "/telemetry/planner-check", {
      method: "POST", headers: {"Content-Type":"application/json"},
      body: JSON.stringify({kind, ms, retried}),
    }, 3000).catch(() => {});
    setLoadingJourney(false);
    setJourneyResponse(result.data);
    setJourneyError(result.message);
    const options = result.data?.options || [];
    if (specificStand && options.some(o => boardKey(o) !== "id:" + specificStand.stop_id)) {
      setJourneyResponse(null);
      setActiveJourney(null);
      setJourneyError("The server returned another stand. Check the boarding update and retry.");
      endTracking();
      return;
    }
    const same = tracking && options.find(o => o.journey_id === activeJourney?.journey_id);
    setActiveJourney(same || options[0] || null);
    if (same) {
      if (selectedBayFilter !== "ALL" && boardKey(same) !== selectedBayFilter) setSelectedBayFilter("ALL");
      setDelayOffsetMins(extraDelayMins);
      setJourneyAlert("Recalculated with +" + extraDelayMins + "m delay.");
    } else if (tracking) {
      setSelectedBayFilter("ALL");
      endTracking();
      if (options.length) {
        setFeedbackToast("Your previous trip is unavailable. Select a new trip.");
        setTimeout(() => setFeedbackToast(""), 4000);
      }
    }
  };

  const handlePlanJourneySubmit = (sText = srcQuery, dText = dstQuery) => {
    if (sText.trim().length < 2 || dText.trim().length < 2) {
      invalidatePlan();
      setJourneyError("Enter at least two characters for each stop.");
      return;
    }
    return executeJourneyPlan(selectedSrcStop?.stop_id || sText.trim(), selectedDstStop?.stop_id || dText.trim(), 0);
  };

  const handleStartJourneyMode = () => {
    if (!heroOption?.legs?.length) return;
    setActiveJourney(heroOption);
    setJourneyModeActive(true);
    setActiveLegIdx(0);
    setDelayOffsetMins(0);
    const firstLeg = heroOption.legs[0];
    setJourneyAlert(
      `Leg 1/${heroOption.legs.length}: Bus ${firstLeg.route_number} from ${getPrimaryBoardStop(heroOption)} → ${firstLeg.drop_stop_name}`
    );
  };

  const handleSimulateDelayRecalculate = async () => {
    const nextDelay = delayOffsetMins + 8;
    await executeJourneyPlan(selectedSrcStop?.stop_id || srcQuery.trim(), selectedDstStop?.stop_id || dstQuery.trim(), nextDelay);
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      handleSearch("Secunderabad");
      executeJourneyPlan("Secunderabad", "Mehdipatnam", 0);
    }, 0);
    return () => {
      clearTimeout(timer);
      supervisor.cancel();
      stopRequest.current++;
      arrivalRequest.current++;
    };
  }, []);

  useEffect(() => {
    if (previousTime.current[0] === dayOfWeek && previousTime.current[1] === hour) return;
    previousTime.current = [dayOfWeek, hour];
    if (selectedStop) loadBusesForStop(selectedStop);
    if (selectedBus) closeBusRouteMap();
    if (activeTab === "journey" && (journeyResponse || loadingJourney)) {
      executeJourneyPlan();
    } else if (activeTab !== "journey") invalidatePlan();
  }, [dayOfWeek, hour]);

  useEffect(() => {
    const abortCtrl = new AbortController();
    if (activeTab !== "passenger" || !selectedBus) {
      if (passengerLeafletMapRef.current) {
        passengerLeafletMapRef.current.remove();
        passengerLeafletMapRef.current = null;
        passengerLayerRef.current = null;
        liveBusLayerRef.current = null;
        passengerMarkersBySeqRef.current = {};
      }
      return;
    }
    if (!window.L || !passengerMapContainerRef.current) return;
    if (!passengerLeafletMapRef.current) {
      const map = window.L.map(passengerMapContainerRef.current, { preferCanvas: true, zoomAnimation: false, fadeAnimation: false }).setView([17.4126, 78.4772], 12);
      window.L.tileLayer(MAP_TILE_URL, { attribution: MAP_TILE_ATTRIBUTION, maxZoom: 19, keepBuffer: 1, updateWhenIdle: true }).addTo(map);
      passengerLeafletMapRef.current = map;
      passengerLayerRef.current = window.L.layerGroup().addTo(map);
      liveBusLayerRef.current = window.L.layerGroup().addTo(map);
    }
    if (passengerLayerRef.current && routeForecast?.stops) {
      passengerLayerRef.current.clearLayers();
      passengerMarkersBySeqRef.current = {};
      const validStops = routeForecast.stops
        .map((st) => ({ ...st, latNum: Number(st.lat ?? st.stop_lat), lonNum: Number(st.lon ?? st.stop_lon) }))
        .filter((st) => !Number.isNaN(st.latNum) && !Number.isNaN(st.lonNum));
      if (validStops.length > 0) {
        const latLngs = validStops.map((st) => [st.latNum, st.lonNum]);
        const line = window.L.polyline(smoothCurveCoords(latLngs), { color: "#5B21B6", weight: 5, opacity: 0.9 }).addTo(passengerLayerRef.current);
        getRoadSnappedCoords(latLngs, abortCtrl.signal).then((snapped) => {
          if (!abortCtrl.signal.aborted && line && snapped.length >= 2) line.setLatLngs(snapped);
        });
        validStops.forEach((st) => {
          const occ = formatOccupancy(st.predicted_passengers, st.bus_capacity || selectedBus.bus_capacity, st.occupancy_pct);
          const tier = occ.tier;
          const style = CROWD_STYLES[tier] || CROWD_STYLES.Moderate;
          const marker = window.L.circleMarker([st.latNum, st.lonNum], { radius: 6, fillColor: style.hex, color: "#4C1D95", weight: 2, fillOpacity: 0.95 });
          marker.bindPopup(`<b>#${st.stop_sequence} ${st.stop_name}</b><br/>${tier} · ${occ.label}`);
          marker.on("click", () => setActiveStopSeq(st.stop_sequence));
          marker.addTo(passengerLayerRef.current);
          passengerMarkersBySeqRef.current[st.stop_sequence] = marker;
        });
        passengerLeafletMapRef.current.invalidateSize();
        passengerLeafletMapRef.current.fitBounds(latLngs, { padding: [36, 36], animate: false });
      }
    }
    return () => abortCtrl.abort();
  }, [activeTab, selectedBus?.route_id, routeForecast]);

  useEffect(() => {
    if (!liveBusLayerRef.current || !window.L || !selectedBus) return;
    liveBusLayerRef.current.clearLayers();
    liveVehicles.forEach((v) => {
      const color = v.kind === "Demo" ? "#475569" : v.kind === "Rider stop" ? "#5B21B6" : "#036969";
      const label = document.createElement("span");
      label.textContent = v.kind;
      label.style.cssText = "display:inline-block;white-space:nowrap;color:white;padding:3px 8px;font-size:11px;font-weight:700;border-radius:9px;border:2px solid white;background:" + color;
      const icon = window.L.divIcon({ className: "", iconSize: [84, 28], iconAnchor: [42, 29], html: label });
      window.L.marker([v.lat, v.lon], { icon, title: v.kind, zIndexOffset: 1000 }).addTo(liveBusLayerRef.current);
    });
  }, [liveVehicles, selectedBus, activeTab]);

  const focusStopOnMap = (st) => {
    setActiveStopSeq(st.stop_sequence);
    const latNum = Number(st.lat ?? st.stop_lat);
    const lonNum = Number(st.lon ?? st.stop_lon);
    if (passengerLeafletMapRef.current && !Number.isNaN(latNum) && !Number.isNaN(lonNum)) {
      passengerLeafletMapRef.current.setView([latNum, lonNum], 15, { animate: false });
      passengerMarkersBySeqRef.current[st.stop_sequence]?.openPopup();
    }
  };

  const displayedStops = stopFilter === "QUIET" ? stops.filter((s) => (s.route_count || 0) <= 15) : stops;
  const activeStopBuses = buses.filter((b) => (b.eta_mins ?? 0) <= 120);
  const laterStopBuses = buses.filter((b) => (b.eta_mins ?? 0) > 120);

  const visibleError = activeTab === "journey" ? journeyError : activeTab === "passenger" ? stopError : "";
  const rawJourneyOptions = (journeyResponse?.options || []).filter((opt) => (opt.total_duration_mins ?? 0) <= 180);
  const availableBays = new Map();
  for (const option of rawJourneyOptions) {
    const key = boardKey(option);
    const entry = availableBays.get(key) || { label: getPrimaryBoardStop(option), count: 0 };
    entry.count++;
    availableBays.set(key, entry);
  }
  const bayLabel = key => availableBays.get(key)?.label ?? null;
  const useAllStands = () => {
    invalidatePlan();
    const hub = selectedSrcStop?.isHub ? selectedSrcStop : selectedSrcStop?.hub || srcMatches[0]?.hub;
    setSelectedSrcStop(hub || null);
    setSrcQuery(hub ? stopLabel(hub) : selectedSrcStop?.hub_name || srcMatches[0]?.hub_name || srcQuery);
    setShowSrcDropdown(false);
  };

  const sortedJourneyOptions = [...rawJourneyOptions]
    .filter((opt) => selectedBayFilter === "ALL" || boardKey(opt) === selectedBayFilter)
    .sort((a, b) => {
      if (sortBy === "fastest") return fastestFirst(a, b);
      if (sortBy === "lowest_crowd") return byLowestPeak(a, b);
      if (sortBy === "earliest") return a.first_bus_eta_mins - b.first_bus_eta_mins;
      if (sortBy === "fewest_interchanges") return a.interchanges_count - b.interchanges_count || a.total_duration_mins - b.total_duration_mins;
      return 0;
    })
    .slice(0, 20);

  const selectTab = (tab) => {
    setActiveTab(tab);
    setOpenMenu(null);
    if (selectedBus || tab === "passenger") closeBusRouteMap();
    if (tab === "journey" && !loadingJourney && !journeyModeActive &&
        (reportsChanged.current || (!journeyResponse && !journeyError))) {
      reportsChanged.current = false;
      handlePlanJourneySubmit(srcQuery, dstQuery);
    }
  };

  const heroOption = sortedJourneyOptions.find((opt) => opt.journey_id === activeJourney?.journey_id) || sortedJourneyOptions[0] || null;
  const handleBayFilter = (bay) => {
    if (loadingJourney) return;
    setSelectedBayFilter(bay);
    if (heroOption && bay !== "ALL" && boardKey(heroOption) !== bay) {
      setActiveJourney(null);
      setJourneyModeActive(false);
      setActiveLegIdx(0);
      setJourneyAlert("");
    }
  };
  const heroOcc = heroOption ? getOptionOccupancy(heroOption) : null;
  const dataSourceLabel = metrics?.data_source || "synthetic";

  // Compare only the visible boarding stands. Keep unknown peaks out of comparisons.
  const visibleCrowds = new Map(sortedJourneyOptions.map(opt => [opt, getOptionOccupancy(opt)]));
  const shownPeaks = [...visibleCrowds.values()].map(occ => occ.pct).filter(Number.isFinite);
  const lowestPeak = new Set(shownPeaks).size > 1 ? Math.min(...shownPeaks) : null;
  const shownDurations = sortedJourneyOptions.map(elapsedMinutes).filter(Number.isFinite);
  const quickest = new Set(shownDurations).size > 1 ? Math.min(...shownDurations) : null;

  const goToPanel = (node) => {
    if (!node) return;
    node.focus({ preventScroll: true });
    node.scrollIntoView({ block: "start", behavior: "instant" });
  };

  const chooseRoute = (option, button) => {
    lastRouteButton.current = button;
    if (option !== heroOption) {
      endTracking();
      setActiveJourney(option);
    }
    if (window.matchMedia?.("(max-width: 1023px)").matches) {
      requestAnimationFrame(() => goToPanel(detailsRef.current));
    }
  };

  const returnToBuses = () => {
    const button = lastRouteButton.current;
    if (button?.isConnected && button.getAttribute("aria-pressed") === "true") {
      button.focus({ preventScroll: true });
      button.scrollIntoView({ block: "center", behavior: "instant" });
    } else {
      goToPanel(resultsRef.current);
    }
  };

  return (
    <div className="min-h-screen bg-[#F3F2F8] text-slate-900 font-body antialiased pb-20 lg:pb-6">
      <header className="cs-head sticky top-0 z-30 bg-[#5B21B6] text-white shadow-md">
        <div className="max-w-[1440px] mx-auto px-4 lg:px-6 h-16 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-white/15 flex items-center justify-center">
              <Navigation size={18} />
            </div>
            <div className="leading-tight">
              <div className="font-bold text-sm tracking-tight">Crowd Sense</div>
              <div className="text-[11px] text-purple-200">Hyderabad · TGSRTC · {dataSourceLabel}</div>
            </div>
          </div>

          <nav aria-label="Primary tabs" className="hidden lg:flex items-center gap-1 bg-white/10 p-1 rounded-xl">
            {[
              ["journey", "Planner"],
              ["passenger", "Stops & Live"],
            ].map(([tab, label]) => (
              <button
                key={tab}
                type="button"
                onClick={() => selectTab(tab)}
                className={`px-4 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  activeTab === tab ? "bg-white text-[#5B21B6]" : "text-purple-100 hover:bg-white/10"
                }`}
              >
                {label}
              </button>
            ))}
          </nav>

          <div ref={headerPickerRef} onKeyDown={e => { if (e.key === "Escape") setOpenMenu(null); }} className="flex items-center gap-2">
            <div className="relative flex items-center gap-1 px-2 py-1 rounded-xl bg-white/15 text-xs font-mono text-white">
              <button
                type="button"
                aria-label="Day of week" aria-expanded={openMenu === "day"}
                onClick={() => setOpenMenu(openMenu === "day" ? null : "day")}
                className="px-2 py-1 rounded-lg hover:bg-white/15 transition-colors cursor-pointer"
              >
                {DAYS[dayOfWeek].slice(0, 3)} ▾
              </button>
              <span className="text-purple-200">·</span>
              <button
                type="button"
                aria-label="Forecast hour" aria-expanded={openMenu === "hour"}
                onClick={() => setOpenMenu(openMenu === "hour" ? null : "hour")}
                className="px-2 py-1 rounded-lg hover:bg-white/15 transition-colors cursor-pointer"
              >
                {String(hour).padStart(2, "0")}:00 ▾
              </button>

              {openMenu === "day" && (
                <div className="absolute right-12 top-full mt-2 w-24 rounded-2xl bg-white text-slate-800 shadow-xl border border-purple-100 p-1.5 z-50">
                  {DAYS.map((d, idx) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => {
                        setDayOfWeek(idx);
                        setOpenMenu(null);
                      }}
                      className={`w-full text-left px-3 py-1.5 rounded-xl text-xs font-medium ${
                        dayOfWeek === idx ? "bg-[#5B21B6] text-white" : "hover:bg-purple-50 text-slate-700"
                      }`}
                    >
                      {d.slice(0, 3)}
                    </button>
                  ))}
                </div>
              )}

              {openMenu === "hour" && (
                <div className="absolute right-0 top-full mt-2 w-28 max-h-60 overflow-y-auto rounded-2xl bg-white text-slate-800 shadow-xl border border-purple-100 p-1.5 z-50">
                  {HOURS.map((h) => (
                    <button
                      key={h}
                      type="button"
                      onClick={() => {
                        setHour(h);
                        setOpenMenu(null);
                      }}
                      className={`w-full text-left px-3 py-1.5 rounded-xl text-xs font-mono ${
                        hour === h ? "bg-[#5B21B6] text-white" : "hover:bg-purple-50 text-slate-700"
                      }`}
                    >
                      {String(h).padStart(2, "0")}:00
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      {reportNotice && (
        <div role={reportNotice.error ? "alert" : "status"}
          className={`fixed top-20 left-1/2 -translate-x-1/2 z-[1100] w-[92%] max-w-lg px-4 py-3 rounded-xl shadow-md border text-sm flex items-center justify-between gap-3 ${reportNotice.error ? "bg-red-50 border-red-200 text-red-900" : "bg-emerald-50 border-emerald-200 text-emerald-900"}`}>
          <span>{reportNotice.text}</span>
          <button type="button" aria-label="Dismiss report message" className="text-xl px-1" onClick={() => setReportNotice(null)}>×</button>
        </div>
      )}
      {(visibleError || feedbackToast) && (
        <div className="max-w-[1440px] mx-auto px-4 lg:px-6 pt-3 flex flex-col gap-2">
          {visibleError && (
            <div className="rounded-2xl bg-red-50 border border-red-200 px-4 py-2.5 text-xs text-red-800 flex items-center justify-between gap-2">
              <span>{visibleError}</span>
              <button type="button" onClick={() => (activeTab === "journey" ? handlePlanJourneySubmit() : selectedStop ? loadBusesForStop(selectedStop) : handleSearch(query))} className="px-3 py-1 rounded-lg bg-red-700 text-white font-semibold">Retry</button>
            </div>
          )}
          {feedbackToast && (
            <div className="rounded-2xl bg-emerald-50 border border-emerald-200 px-4 py-2.5 text-xs text-emerald-800 flex items-center gap-2">
              <ThumbsUp size={14} /> {feedbackToast}
            </div>
          )}
        </div>
      )}

      {activeTab === "journey" && (
        <main style={{ isolation: "isolate" }} className="cs-planner max-w-[1440px] mx-auto px-4 lg:px-6 pt-4 grid grid-cols-1 lg:grid-cols-12 gap-4">
          <div className="lg:col-span-5 flex flex-col gap-4">
            <form
              onSubmit={(e) => { e.preventDefault(); handlePlanJourneySubmit(srcQuery, dstQuery); }}
              className="rounded-3xl bg-[#5B21B6] text-white p-5 shadow-lg flex flex-col gap-3"
            >
              <div className="flex items-center justify-between">
                <span className="text-xs uppercase tracking-wider text-purple-200 font-semibold">Plan Your Trip</span>
                <span className="text-[11px] font-mono bg-white/15 px-2.5 py-0.5 rounded-full">
                  {selectedSrcStop?.stand_label ? "Specific stand" : "All hub stands"}
                </span>
              </div>

              <div className="cs-stops">
                <div className="relative" onBlur={e => {
                  if (!e.currentTarget.contains(e.relatedTarget)) setShowSrcDropdown(false);
                }} onKeyDown={e => { if (e.key === "Escape") setShowSrcDropdown(false); }}>
                  <label htmlFor="cs-origin">From</label>
                  <input
                    type="text"
                    id="cs-origin" aria-label="Boarding hub or stand"
                    autoComplete="off"
                    value={srcQuery}
                    onFocus={() => setShowSrcDropdown(true)}
                    onKeyDown={e => { if (e.key === "Escape") setShowSrcDropdown(false); }}
                    onChange={(e) => { invalidatePlan(); setSrcPlaces([]); setSrcMatches([]); setSrcQuery(e.target.value); setSelectedSrcStop(null); setShowSrcDropdown(true); }}
                    placeholder="From hub or stand"
                    className="w-full rounded-2xl bg-white text-slate-900 px-3.5 py-2.5 text-xs font-semibold focus:outline-none"
                  />
                  {showSrcDropdown && !selectedSrcStop?.stand_label && (srcPlaces.length > 0 || srcMatches.length > 0 || standStatus) && (
                    <div id="origin-stands" className="absolute left-0 top-full mt-1 z-30 max-h-64 overflow-y-auto w-[min(21rem,78vw)] rounded-2xl bg-white text-slate-900 shadow-xl border border-purple-100">
                      {standStatus && <p role="status" className="px-3 py-3 text-xs text-slate-600">{standStatus}</p>}
                      {srcMatches.length > 0 && (
                        <button type="button" onMouseDown={e => e.preventDefault()} onClick={useAllStands}
                          className="w-full text-left px-3 py-2.5 text-xs font-semibold text-[#5B21B6] bg-purple-50 hover:bg-purple-100 border-b border-purple-100">
                          All stands near {srcMatches[0].hub_name} ({srcMatches.length})
                        </button>
                      )}
                      {srcMatches.map(s => (
                        <button key={s.stop_id} type="button" onMouseDown={e => e.preventDefault()} onClick={() => {
                          invalidatePlan();
                          setSelectedSrcStop(s);
                          setSrcQuery(s.stand_label);
                          setShowSrcDropdown(false);
                        }} className="w-full text-left px-3 py-2 text-xs hover:bg-purple-50 border-b border-slate-100">
                          <span className="block font-semibold">{s.stand_label}</span>
                          <span className="block mt-1 text-[11px] text-slate-500">
                            {s.distance_m > 0 ? "About " + s.distance_m + " m from hub reference" : "At hub reference"}
                          </span>
                        </button>
                      ))}
                      {srcPlaces.length > 0 && srcMatches.length > 0 && (
                        <p className="px-3 py-2 text-xs font-semibold bg-slate-50">Matching places</p>
                      )}
                      {srcPlaces.slice(0, fromLimit).map(s => placeOption(s, place => {
                        invalidatePlan();
                        setSrcMatches([]);
                        setSrcPlaces([]);
                        setSelectedSrcStop({ ...place, isHub: true });
                        setSrcQuery(stopLabel(place));
                        setShowSrcDropdown(true);
                      }))}
                      {morePlaces(srcPlaces.length, fromLimit, setFromLimit)}
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  aria-label="Swap origin and destination"
                  onClick={() => {
                    invalidatePlan(); setSrcPlaces([]); setSrcMatches([]); setDstMatches([]);
                    // Destination suggestions represent grouped stops. They cannot
                    // silently pin a new origin to a representative platform.
                    const nextStand = selectedDstStop?.stand_label ? selectedDstStop : null;
                    const newSource = nextStand?.stand_label || dstQuery.trim();
                    const newTarget = selectedSrcStop?.display_name || selectedSrcStop?.stop_name || srcQuery.trim();
                    setSrcQuery(newSource);
                    setDstQuery(newTarget);
                    setSelectedSrcStop(nextStand || (selectedDstStop ? { ...selectedDstStop, isHub: true } : null));
                    setSelectedDstStop(selectedSrcStop);
                    executeJourneyPlan(selectedDstStop?.stop_id || newSource, selectedSrcStop?.stop_id || newTarget,
                      0, priority, maxInterchanges, departureMode, nextStand);
                  }}
                  className="w-9 h-9 rounded-full bg-white/15 hover:bg-white/25 flex items-center justify-center"
                >
                  <ArrowRight size={15} />
                </button>

                <div className="relative"
                  onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) setShowDstDropdown(false); }}
                  onKeyDown={e => { if (e.key === "Escape") setShowDstDropdown(false); }}>
                  <label htmlFor="cs-destination">To</label>
                  <input
                    type="text"
                    id="cs-destination"
                    autoComplete="off"
                    value={dstQuery}
                    onFocus={() => setShowDstDropdown(true)}
                    onChange={(e) => { invalidatePlan(); setDstMatches([]); setDstQuery(e.target.value); setSelectedDstStop(null); setShowDstDropdown(true); }}
                    placeholder="To stop"
                    className="w-full rounded-2xl bg-white text-slate-900 px-3.5 py-2.5 text-xs font-semibold focus:outline-none"
                  />
                  {showDstDropdown && (dstMatches.length > 0 || destStatus) && (
                    <div className="absolute right-0 top-full mt-1 z-30 max-h-64 overflow-y-auto w-[min(21rem,78vw)] rounded-2xl bg-white text-slate-900 shadow-xl border border-purple-100">
                      {destStatus && <p role="status" className="px-3 py-3 text-xs text-slate-600">{destStatus}</p>}
                      {dstMatches.slice(0, toLimit).map(s => placeOption(s, place => {
                        invalidatePlan();
                        setSelectedDstStop(place);
                        setDstQuery(stopLabel(place));
                        setShowDstDropdown(false);
                      }))}
                      {morePlaces(dstMatches.length, toLimit, setToLimit)}
                    </div>
                  )}
                </div>
              </div>

              {selectedSrcStop?.stand_label && (
                <div className="flex flex-wrap justify-between items-center gap-2 text-xs text-white">
                  <span>Board only at {selectedSrcStop.stand_label}</span>
                  <button type="button" onClick={useAllStands} className="font-semibold underline underline-offset-2">Use all stands</button>
                </div>
              )}

              <div className="cs-controls">
                <label><span>Departure</span>
                  <select value={departureMode} onChange={(e) => { const m = e.target.value; setDepartureMode(m); if (m === "future") invalidatePlan(); else if (journeyResponse || loadingJourney) executeJourneyPlan(selectedSrcStop?.stop_id || srcQuery.trim(), selectedDstStop?.stop_id || dstQuery.trim(), 0, priority, maxInterchanges, m); }} className="rounded-xl bg-white/15 px-2.5 py-2 text-xs text-white focus:outline-none">
                    <option value="sidebar" className="text-slate-900">{String(hour).padStart(2, "0")}:00</option>
                    <option value="now" className="text-slate-900">Now</option>
                    <option value="future" className="text-slate-900">Custom</option>
                  </select>
                </label>
                <label><span>Priority</span>
                  <select value={priority} onChange={(e) => { const v = e.target.value; setPriority(v); setSortBy("recommended"); if (journeyResponse || loadingJourney) executeJourneyPlan(selectedSrcStop?.stop_id || srcQuery.trim(), selectedDstStop?.stop_id || dstQuery.trim(), 0, v, maxInterchanges); }} className="rounded-xl bg-white/15 px-2.5 py-2 text-xs text-white focus:outline-none">
                    <option value="balanced" className="text-slate-900">Balanced</option>
                    <option value="fastest" className="text-slate-900">Fastest</option>
                    <option value="least_crowded" className="text-slate-900">Low Crowd</option>
                  </select>
                </label>
                <label><span>Transfers</span>
                  <select value={maxInterchanges} onChange={(e) => { const v = Number(e.target.value); setMaxInterchanges(v); if (journeyResponse || loadingJourney) executeJourneyPlan(selectedSrcStop?.stop_id || srcQuery.trim(), selectedDstStop?.stop_id || dstQuery.trim(), 0, priority, v); }} className="rounded-xl bg-white/15 px-2.5 py-2 text-xs text-white focus:outline-none">
                    <option value={2} className="text-slate-900">Up to 2</option>
                    <option value={1} className="text-slate-900">Up to 1</option>
                    <option value={0} className="text-slate-900">Direct</option>
                  </select>
                </label>
              </div>

              {departureMode === "future" && (
                <input type="time" aria-label="Custom departure time" required value={futureTime} onChange={(e) => { invalidatePlan(); setFutureTime(e.target.value); }} className="rounded-xl bg-white/15 px-3 py-2 text-xs font-mono text-white" />
              )}

              <button type="submit" disabled={loadingJourney} className="w-full rounded-2xl bg-white text-[#5B21B6] py-2.5 text-xs font-bold hover:bg-purple-50 disabled:opacity-60">
                {loadingJourney ? "Searching buses..." : "Search Bus Routes"}
              </button>
            </form>

            <div ref={resultsRef} tabIndex={-1} className="cs-results rounded-3xl bg-white border border-slate-200/80 p-4 shadow-sm flex flex-col gap-3">
              <div className="cs-sort flex items-center justify-between gap-2">
                <h2 aria-live="polite" className="text-sm font-bold text-slate-900">{journeyResponse ? sortedJourneyOptions.length + (sortedJourneyOptions.length === 1 ? " bus option" : " bus options") : "Bus options"}</h2>
                <select aria-label="Sort journeys" value={sortBy} onChange={(e) => {
                  setSortBy(e.target.value);
                  if (!journeyModeActive) setActiveJourney(null);
                }} className="rounded-xl bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-700">
                  <option value="recommended">Recommended</option>
                  <option value="fastest">Fastest</option>
                  <option value="lowest_crowd">Lowest trip peak</option>
                  <option value="earliest">Shortest Wait</option>
                </select>
              </div>

              {availableBays.size > 1 && (
                <div className="cs-bays flex flex-wrap gap-1.5">
                  <button type="button" aria-pressed={selectedBayFilter === "ALL"} onClick={() => handleBayFilter("ALL")} className={`px-2.5 py-1 rounded-full text-[11px] font-semibold ${selectedBayFilter === "ALL" ? "bg-[#5B21B6] text-white" : "bg-[#F3F2F8] text-slate-700"}`}>
                    All Stands ({rawJourneyOptions.length})
                  </button>
                  {Array.from(availableBays, ([bay, info]) => (
                    <button key={bay} aria-pressed={selectedBayFilter === bay} type="button" onClick={() => handleBayFilter(bay)} className={`px-2.5 py-1 rounded-full text-[11px] font-semibold ${selectedBayFilter === bay ? "bg-[#5B21B6] text-white" : "bg-[#F3F2F8] text-slate-700"}`}>
                      {info.label} ({info.count})
                    </button>
                  ))}
                </div>
              )}

              <div className="cs-choices flex flex-col gap-2.5 max-h-[460px] overflow-y-auto pr-1">
                {loadingJourney ? (
                  <div className="py-8 text-center text-xs text-slate-500">Evaluating direct & connecting buses...</div>
                ) : !journeyResponse ? (
                  <div className="py-8 text-center text-xs text-slate-500">{journeyError ? "Check the message above." : "Search to see routes for these stops."}</div>
                ) : sortedJourneyOptions.length === 0 ? (
                  <div className="py-8 text-center text-xs text-slate-500">{journeyResponse.later_buses?.length ? "Only later buses available. Next listed arrival " + journeyResponse.later_buses[0].next_arrival_clock : selectedSrcStop?.stand_label ? "No buses found from this stand with these filters. Try Use all stands." : "No buses found for these stops and filters."}</div>
                ) : (
                  sortedJourneyOptions.map((opt) => {
                    const occ = visibleCrowds.get(opt);
                    const style = CROWD_STYLES[occ.tier] || CROWD_STYLES.Moderate;
                    const isSelected = heroOption === opt;
                    const boardStop = getPrimaryBoardStop(opt);
                    const total = elapsedMinutes(opt);
                    const transfers = opt.legs.length - 1;
                    const firstWait = opt.first_bus_eta_mins;
                    const extraWait = opt.total_waiting_mins ?? 0;
                    const route = opt.legs.map(leg => leg.route_number).join(" → ");
                    const peakBest = lowestPeak !== null && occ.pct === lowestPeak;
                    return (
                      <article key={opt.journey_id} className="cs-option" data-selected={isSelected}>
                        <div className="cs-topline">
                          <button type="button" aria-pressed={isSelected} aria-controls="cs-details"
                            aria-label={`View route ${route} from ${boardStop}, ${formatDuration(total)} total, trip peak ${occ.label}`}
                            onClick={event => chooseRoute(opt, event.currentTarget)}
                            className="cs-open">{route}</button>
                          {total === quickest && <span className="cs-hint">Fastest</span>}
                          {peakBest && <span className="cs-hint">Lowest peak</span>}
                          <strong>{formatDuration(total, true)} total</strong>
                        </div>
                        <div className="cs-board">Board at <b>{boardStop}</b></div>
                        <div className="cs-times">
                          <span><Clock size={13} />{formatDuration(firstWait, true)} first wait</span>
                          <span>{formatDuration(opt.total_duration_mins, true)} ride</span>
                          <span><Footprints size={13} />{opt.total_walking_m ?? 0} m walk</span>
                          <span>{transfers ? transfers + (transfers === 1 ? " transfer" : " transfers") : "Direct"}</span>
                          {extraWait > 0 && <span>{formatDuration(extraWait, true)} transfer wait</span>}
                        </div>
                        <div className="cs-crowd">
                          <CrowdBar occ={occ} showPeak />
                          {occ.pct !== null && <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${style.badge}`}>{occ.tier}</span>}
                        </div>
                        <div className="cs-footer">
                          <b>Arrive {opt.destination_arrival_clock || "—"}</b>
                          <span>{formatProvenance(opt, dataSourceLabel)}</span>
                          <span className="cs-map-link" aria-hidden="true">{isSelected && journeyModeActive ? "Active trip" : "View map"} →</span>
                        </div>
                        {(opt.footboard_risk || opt.high_crowd_warning) && (
                          <div className="text-xs text-red-700 flex items-center gap-1">
                            <ShieldAlert size={13} /> {opt.high_crowd_warning || "Footboard risk reported"}
                          </div>
                        )}
                      </article>
                    );
                  })
                )}
              </div>
            </div>
          </div>

          <div className="lg:col-span-7 flex flex-col gap-4">
            <section id="cs-details" ref={detailsRef} tabIndex={-1} aria-label="Selected route" className="cs-details rounded-3xl bg-white border border-slate-200/80 p-4 shadow-sm flex flex-col gap-3">
              {heroOption && <button className="cs-back" type="button" onClick={returnToBuses}><ArrowLeft size={15} /> Back to buses</button>}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h1 className="text-base font-bold text-slate-900">
                    {heroOption ? `Route ${heroOption.legs.map((l) => l.route_number).join(" → ")}` : "Route map"}
                  </h1>
                  <p className="text-xs text-slate-500">
                    {heroOption ? `Board at ${getPrimaryBoardStop(heroOption)} · Arrive ${heroOption.destination_arrival_clock || "—"} · At boarding ${heroOcc.board.label} · Trip peak ${heroOcc.label} · ${formatProvenance(heroOption, dataSourceLabel)}` : "Select a journey option"}
                  </p>
                </div>

                {heroOption && (
                  <div className="flex items-center gap-2">
                    {!journeyModeActive ? (
                      <button type="button" onClick={handleStartJourneyMode} className="px-4 py-2 rounded-xl bg-[#5B21B6] text-white text-xs font-semibold inline-flex items-center gap-1.5">
                        <Play size={13} /> Start Trip
                      </button>
                    ) : (
                      <>
                        <button type="button" disabled={loadingJourney} onClick={handleSimulateDelayRecalculate} className="px-3 py-2 rounded-xl bg-amber-50 text-amber-800 border border-amber-200 text-xs font-semibold inline-flex items-center gap-1">
                          <RefreshCw size={12} /> +8m Delay
                        </button>
                        <button type="button" onClick={() => { supervisor.cancel(); setLoadingJourney(false); endTracking(); }} className="px-3 py-2 rounded-xl bg-red-600 text-white text-xs font-semibold inline-flex items-center gap-1">
                          <Square size={12} /> End
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>

              {journeyModeActive && journeyAlert && (
                <div className="rounded-2xl bg-purple-50 border border-purple-200 px-4 py-2.5 text-xs text-purple-900 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-2"><Bell size={14} />{journeyAlert} · Manual guidance · GPS off</span>
                  {heroOption?.legs?.length > 1 && (
                    <button type="button" disabled={activeLegIdx >= heroOption.legs.length - 1} onClick={() => { const n = Math.min(heroOption.legs.length - 1, activeLegIdx + 1); setActiveLegIdx(n); setJourneyAlert(`Leg ${n + 1}: Board Bus ${heroOption.legs[n].route_number}.`); }} className="px-3 py-1 rounded-lg bg-[#5B21B6] text-white text-[11px] font-semibold disabled:opacity-40">
                      Next Leg
                    </button>
                  )}
                </div>
              )}

              <div className="cs-map h-[380px] rounded-2xl overflow-hidden border border-slate-200">
                {heroOption ? (
                  <JourneyMap journey={heroOption} sourceStopName={getPrimaryBoardStop(heroOption)} activeLegIdx={activeLegIdx} />
                ) : (
                  <div className="h-full bg-slate-100 flex items-center justify-center text-xs text-slate-500">No corridor selected.</div>
                )}
              </div>
            </section>

            {!loadingJourney && heroOption && journeyResponse?.insight_context_id && journeyResponse?.insight_questions?.length > 0 && (
              <SmartInsights
                key={JSON.stringify([journeyResponse.insight_context_id, heroOption.journey_id, selectedBayFilter])}
                apiBase={API_BASE}
                contextId={journeyResponse.insight_context_id}
                questions={journeyResponse.insight_questions}
                selectedJourneyId={heroOption.journey_id}
                boardStopName={bayLabel(selectedBayFilter)}
                optionCount={sortedJourneyOptions.length}
              />
            )}

            {heroOption?.legs?.length > 0 && (
              <section className="rounded-3xl bg-white border border-slate-200/80 p-5 shadow-sm flex flex-col gap-3">
                <h2 className="text-sm font-bold text-slate-900">Your Trip Timeline</h2>
                <div className="flex flex-col gap-2.5">
                  {heroOption.legs.map((lg, idx) => (
                    <div key={lg.leg_number} className="cs-leg rounded-2xl bg-[#5B21B6] text-white px-4 py-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="text-[11px] text-purple-200 font-mono">Leg {idx + 1} · Bus {lg.route_number}</div>
                        <div className="text-xs font-semibold break-words">{lg.board_stop_name || getPrimaryBoardStop(heroOption)} → {lg.drop_stop_name}</div>
                      </div>
                      <div className="text-right font-mono text-xs shrink-0">
                        <div>{formatDuration(lg.arrival_eta_mins, true)} wait</div>
                        <div className="text-purple-100">Board {boarding(lg).label}</div>
                        <div className="text-purple-100">Leg peak {legPeak(lg).label}</div>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            )}
          </div>
        </main>
      )}

      {activeTab === "passenger" && !selectedBus && (
        <main style={{ isolation: "isolate" }} className="max-w-[1440px] mx-auto px-4 lg:px-6 pt-4 flex flex-col gap-4">
          <section className="rounded-3xl bg-white border border-slate-200/80 p-5 shadow-sm flex flex-col gap-3">
            <form className="flex flex-col sm:flex-row gap-2.5" onSubmit={(e) => { e.preventDefault(); handleSearch(); }}>
              <div className="relative flex-1 flex items-center">
                <Search size={16} className="text-slate-400 absolute left-3.5" />
                <input type="search" value={query} onChange={(e) => {
                  stopRequest.current++;
                  arrivalRequest.current++;
                  setStopError("");
                  setLoadingBuses(false);
                  setStops([]);
                  setSelectedStop(null);
                  setBuses([]);
                  setLiveHint("");
                  setQuery(e.target.value);
                }} placeholder="Find Hyderabad bus stops or stands..." className="w-full rounded-2xl bg-[#F3F2F8] pl-10 pr-4 py-2.5 text-xs text-slate-900 focus:outline-none focus:ring-2 focus:ring-[#5B21B6]" />
              </div>
              <button type="submit" className="px-6 py-2.5 rounded-2xl bg-[#5B21B6] text-white text-xs font-bold">Search</button>
            </form>

            <div className="flex flex-wrap gap-1.5">
              {QUICK_HUBS.map((hub) => (
                <button key={hub} type="button" onClick={() => handleSearch(hub)} className={`px-3.5 py-1.5 rounded-full text-xs font-medium ${query.toLowerCase() === hub.toLowerCase() ? "bg-[#5B21B6] text-white" : "bg-[#F3F2F8] text-slate-700 hover:bg-purple-100"}`}>{hub}</button>
              ))}
            </div>

            {stops.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-2 border-t border-slate-100 max-h-28 overflow-y-auto">
                {displayedStops.slice(0, liveLimit).map((s) => (
                  <button key={s.stop_id} type="button" onClick={() => loadBusesForStop(s)} className={`px-3 py-1 rounded-full text-xs inline-flex items-center gap-1 ${selectedStop?.stop_id === s.stop_id ? "bg-[#5B21B6] text-white font-semibold" : "bg-slate-100 text-slate-700"}`}>
                    <MapPin size={11} /> {s.match_kind === "suggested" ? "Did you mean " : ""}{stopLabel(s)} ({routeCountLabel(s.route_count)})
                  </button>
                ))}
                {morePlaces(displayedStops.length, liveLimit, setLiveLimit)}
              </div>
            )}
          </section>

          {loadingBuses && <p role="status" className="text-sm text-slate-600">Checking stops and arrivals…</p>}
          {!loadingBuses && !stopError && !buses.length && <p role="status" className="text-sm text-slate-600">{selectedStop ? "No timed departures found for this stop." : liveHint || "Search for another stop or hub."}</p>}
          {selectedStop && !loadingBuses && buses.length > 0 && (
            <p className="text-xs text-slate-600">
              {activeStopBuses.length ? "Upcoming departures" : "No departures in the next two hours"} · Daily timetable from {String(hour).padStart(2, "0")}:00 · Crowd estimated at boarding
            </p>
          )}
          {selectedStop && (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {activeStopBuses.map((b) => {
                const occ = formatOccupancy(b.predicted_passengers, b.bus_capacity, b.occupancy_pct);
                const tier = occ.tier;
                const style = CROWD_STYLES[tier] || CROWD_STYLES.Moderate;
                return (
                  <article key={`${b.trip_id}-${b.board_sequence}`} onClick={() => openBusRouteMap(b)} className="rounded-3xl bg-white border border-slate-200/80 hover:border-[#5B21B6] p-4 shadow-sm cursor-pointer flex flex-col gap-3">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-1.5">
                          <h3 className="font-bold text-sm text-slate-900">Bus {b.route_number}</h3>
                        </div>
                        {b.route_name && b.route_name.trim() !== String(b.route_number).trim() && (
                          <p className="text-xs text-slate-500 line-clamp-1">{b.route_name}</p>
                        )}
                        <p className="text-xs text-slate-700">Towards {b.towards}</p>
                        <p className="text-[11px] text-slate-500">{b.board_stop || selectedStop.stop_name} · {formatProvenance(b, dataSourceLabel)}</p>
                      </div>
                      <div className="text-right">
                        <div className="font-mono text-xs font-bold text-[#5B21B6]">{b.arrival_clock || formatDuration(b.eta_mins, true)}</div>
                        <span className={`inline-block mt-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold ${style.badge}`}>{tier === "UNKNOWN" ? "Unavailable" : tier}</span>
                      </div>
                    </div>

                    <CrowdBar occ={occ} />

                    <div className="pt-2 border-t border-slate-100" onClick={e => e.stopPropagation()}>
                      <div className="text-[11px] font-medium text-slate-600 mb-1.5">Report crowd at this stand</div>
                      <div className="flex flex-wrap gap-1.5">
                        {FEEDBACK_OPTIONS.map(opt => {
                          const pending = sendingReport?.trip === b.trip_id &&
                            sendingReport?.sequence === b.board_sequence && sendingReport?.category === opt.value;
                          return (
                            <button key={opt.value} type="button" disabled={sendingReport !== null}
                              onClick={e => handleReportCrowd(e, b, opt.value)}
                              className="px-2 py-1.5 rounded-lg bg-[#F3F2F8] hover:bg-purple-100 text-[11px] font-medium text-slate-700 disabled:opacity-60">
                              {pending ? "Saving…" : opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {laterStopBuses.length > 0 && (
            <div className="rounded-2xl bg-white border border-slate-200 p-3.5 flex flex-wrap gap-2 items-center">
              <span className="text-xs text-slate-500">Later (2h+):</span>
              {laterStopBuses.map((b) => (
                <span key={`${b.trip_id}-${b.board_sequence}`} className="px-2.5 py-1 rounded-full bg-[#F3F2F8] text-xs font-mono text-slate-700">{b.route_number} · {b.arrival_clock || "Later"}</span>
              ))}
            </div>
          )}
        </main>
      )}

      {activeTab === "passenger" && selectedBus && (
        <main style={{ isolation: "isolate" }} className="max-w-[1440px] mx-auto px-4 lg:px-6 pt-4 flex flex-col gap-4">
          <div className="rounded-3xl bg-white border border-slate-200/80 p-4 shadow-sm flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <button type="button" onClick={closeBusRouteMap} className="px-3.5 py-2 rounded-xl bg-[#F3F2F8] text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5">
                <ArrowLeft size={14} /> Back
              </button>
              <div>
                <h1 className="font-bold text-sm text-slate-900">Bus {selectedBus.route_number}</h1>
                <p className="text-xs text-slate-500">{selectedBus.board_stop} · {formatProvenance(selectedBus, dataSourceLabel)}</p>
              </div>
            </div>
            <button type="button" aria-expanded={sharePrompt} onClick={() => {
              if (sharingGps) stopGpsSharing("Sharing stopped. Previous reports may remain visible briefly.");
              else { setShareMessage(""); setSharePrompt(!sharePrompt); }
            }} className={`px-4 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 ${sharingGps ? "bg-red-600 text-white" : "bg-[#5B21B6] text-white"}`}>
              <LocateFixed size={14} /> {sharingGps ? "Stop sharing" : "Share nearby stop"}
            </button>
            {sharePrompt && (
              <div className="w-full rounded-2xl bg-violet-50 p-4 text-sm text-violet-950">
                <p className="font-semibold">On board bus {selectedBus.route_number}?</p>
                <p className="my-2 text-xs leading-5">
                  Your browser uses GPS to find stops within 200 m. For up to 15 minutes, Crowd Sense
                  receives your route and nearby public stop coordinates. Other riders can see these
                  reports and may infer your location. The server keeps the last report until replaced.
                  Leaving this map or hiding the tab stops new reports.
                </p>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={startStopReports} className="rounded-xl bg-[#5B21B6] text-white px-4 py-2 text-xs font-semibold">Start sharing</button>
                  <button type="button" onClick={() => setSharePrompt(false)} className="rounded-xl bg-white border border-violet-200 px-4 py-2 text-xs font-semibold">Cancel</button>
                </div>
              </div>
            )}
            {shareMessage && <p role="status" className="w-full text-xs text-violet-900">{shareMessage}</p>}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            <div className="lg:col-span-8 rounded-3xl bg-white border border-slate-200/80 p-3 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2 px-1 pb-3 text-xs text-slate-600">
                <div>
                  <p className="font-semibold text-slate-800" role="status">
                    {reportError ? "Vehicle reports unavailable" : liveVehicles.some(v => v.kind !== "Demo")
                      ? "Recent route reports · Direction unconfirmed" : "No recent GPS reports for this route"}
                  </p>
                  <p className="mt-1">Rider stops are approximate. Reports cover both directions. Arrival times use the timetable or estimates.</p>
                </div>
                <label className="inline-flex items-center gap-2 cursor-pointer font-semibold">
                  <input type="checkbox" checked={showDemo} onChange={e => setShowDemo(e.target.checked)} className="accent-violet-700" />
                  Show demo markers
                </label>
              </div>
              <div ref={passengerMapContainerRef} style={{ width: "100%", height: "460px" }} className="rounded-2xl overflow-hidden border border-slate-200" />
            </div>
            <div className="lg:col-span-4 rounded-3xl bg-white border border-slate-200/80 p-4 shadow-sm flex flex-col gap-2">
              <div className="text-sm font-bold text-slate-900 pb-2 border-b border-slate-100">
                Onward stops ({routeForecast?.stops?.length || 0})
              </div>
              <div className="flex flex-col gap-1.5 max-h-[410px] overflow-y-auto">
                {(routeForecast?.stops || []).map((st) => {
                  const occ = formatOccupancy(st.predicted_passengers, st.bus_capacity || selectedBus.bus_capacity, st.occupancy_pct);
                  const tier = occ.tier;
                  const style = CROWD_STYLES[tier] || CROWD_STYLES.Moderate;
                  return (
                    <button key={`${st.stop_sequence}-${st.stop_id}`} type="button" onClick={() => focusStopOnMap(st)} className={`w-full text-left rounded-2xl p-3 border flex items-center justify-between gap-2 ${activeStopSeq === st.stop_sequence ? "border-[#5B21B6] bg-purple-50" : "border-slate-100 bg-[#F8F7FC]"}`}>
                      <div className="min-w-0">
                        <div className="text-xs font-semibold text-slate-900 truncate">#{st.stop_sequence} {st.stop_name}</div>
                        <div className="font-mono text-[10px] text-slate-500">{occ.detail}</div>
                      </div>
                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold ${style.badge}`}>{tier === "UNKNOWN" ? "Unavailable" : tier}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </main>
      )}

      <nav aria-label="Mobile navigation" className="lg:hidden fixed bottom-0 inset-x-0 z-40 bg-white border-t border-slate-200 p-1.5 grid grid-cols-2 gap-1">
        {[
          ["journey", "Planner", Navigation],
          ["passenger", "Stops", Search],
        ].map(([tab, label, Icon]) => (
          <button key={tab} type="button" onClick={() => selectTab(tab)} className={`flex flex-col items-center gap-0.5 py-1.5 rounded-xl text-[11px] font-semibold ${activeTab === tab ? "bg-[#5B21B6] text-white" : "text-slate-600"}`}>
            <Icon size={15} /> {label}
          </button>
        ))}
      </nav>
    </div>
  );
}
