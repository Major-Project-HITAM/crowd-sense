"""Planner origins. A hub is a set of physical stops, never a text search result list."""
import csv
from collections import Counter
from functools import lru_cache
import math
from pathlib import Path

from fastapi import HTTPException

from .route_engine import STOP_ALIASES, resolve_stop_group
from .transfer_validator import haversine_meters

STOPS_FILE = Path(__file__).resolve().parents[2] / "data" / "gtfs_raw" / "stops.txt"


def _clean(value):
    return " ".join(str(value or "").split())


@lru_cache(maxsize=1)
def _descriptions(path, modified_ns, size):
    # The SQLite importer may omit stop_desc. A new feed invalidates this cache.
    with path.open(encoding="utf-8-sig", newline="") as stream:
        return {_clean(r.get("stop_id")): (_clean(r.get("stop_name")), _clean(r.get("stop_desc")))
                for r in csv.DictReader(stream) if _clean(r.get("stop_desc"))}


def _feed_details():
    try:
        stat = STOPS_FILE.stat()
        return _descriptions(STOPS_FILE, stat.st_mtime_ns, stat.st_size)
    except (OSError, UnicodeError, csv.Error):
        return {}


def label_stands(conn, rows):
    if not rows:
        return []
    details = {}
    if any(c[1] == "stop_desc" for c in conn.execute("PRAGMA table_info(stops)")):
        ids = [s["stop_id"] for s in rows]
        params = ",".join("?" for _ in ids)
        details = {str(row[0]): _clean(row[1]) for row in conn.execute(
            f"SELECT stop_id, stop_desc FROM stops WHERE stop_id IN ({params})", ids)}
    feed = _feed_details()
    labels = []
    for stop in rows:
        sid = stop["stop_id"]
        name = _clean(stop["stop_name"])
        feed_name, feed_detail = feed.get(sid, ("", ""))
        detail = details.get(sid) or (feed_detail if feed_name.casefold() == name.casefold() else "")
        if not detail or detail.casefold() == name.casefold():
            label = name
        elif detail.casefold().startswith(name.casefold() + " "):
            label = detail
        else:
            label = f"{name} · {detail}"
        labels.append(label)
    counts = Counter(label.casefold() for label in labels)
    return [dict(row, stand_label=label if counts[label.casefold()] == 1 else f"{label} · {row['stop_id']}")
            for row, label in zip(rows, labels)]


def _distance(a, b):
    try:
        y, x, v, u = (float(p[k]) for p in (a, b) for k in ("lat", "lon"))
        if not (0 < y <= 90 and 0 < v <= 90 and 0 < x <= 180 and 0 < u <= 180):
            return math.inf
        return haversine_meters(y, x, v, u)
    except (TypeError, ValueError):
        return math.inf


def _hub_anchor(conn, query):
    # A repeated name can have an isolated first row. For a typed name use
    # the most connected group, then route count and distance to break ties.
    # An explicit stop ID always retains its original walking reference.
    if conn.execute("SELECT 1 FROM stops WHERE stop_id = ? LIMIT 1", (query,)).fetchone():
        return query
    name = STOP_ALIASES.get(query.lower(), query)
    matches = [dict(r) for r in conn.execute("""
        SELECT CAST(stop_id AS TEXT) AS stop_id, stop_lat AS lat, stop_lon AS lon,
               COALESCE(route_count, 0) AS route_count FROM stops
        WHERE LOWER(TRIM(stop_name)) = LOWER(?)
        ORDER BY route_count DESC, stop_id LIMIT 64
    """, (name,))]
    if len(matches) < 2:
        return query

    def rank(stop):
        nearby = [d for other in matches if (d := _distance(stop, other)) <= 600]
        return (-len(nearby), -int(stop["route_count"]), sum(nearby), stop["stop_id"])

    return min(matches, key=rank)["stop_id"]


def origin_group(conn, query, requested=None):
    """Omitted IDs expand the hub. An explicit list is an exact allowlist."""
    text = query.strip()
    if not text:
        return None, []
    if any(c in text for c in "%_") and not conn.execute(
            "SELECT 1 FROM stops WHERE stop_id = ?", (text,)).fetchone():
        return None, []
    anchor = _hub_anchor(conn, text)
    primary, group = resolve_stop_group(conn, anchor)
    if not primary:
        return None, []
    # The legacy resolver includes same-name rows with missing coordinates.
    # Their walking distance is unknown, so never silently add them.
    group = [s for s in group if s["stop_id"] == primary["stop_id"] or _distance(primary, s) <= 600]
    group.sort(key=lambda s: (s["stop_id"] != primary["stop_id"], s["walk_from_primary_m"], s["stop_id"]))
    group = label_stands(conn, group)
    if requested is None:
        return primary, group
    chosen = set(requested)
    if not chosen or not chosen.issubset({s["stop_id"] for s in group}):
        raise HTTPException(422, "Unknown or unrelated boarding stand. Select a stand from this hub.")
    return primary, [s for s in group if s["stop_id"] in chosen]
