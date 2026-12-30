"""Return the GTFS path between the passenger's stops, in Leaflet lat/lon order."""
import csv
import logging
import math
import sqlite3
from collections import defaultdict
from functools import lru_cache
from pathlib import Path
from threading import Lock

from .journey_models import ShapeSection

SHAPES_FILE = Path(__file__).resolve().parents[2] / "data" / "gtfs_raw" / "shapes.txt"
MAX_STOP_OFFSET_M = 120
_log = logging.getLogger(__name__)
_read_lock = Lock()


def _coordinate(lat, lon):
    try:
        y, x = float(lat), float(lon)
    except (ValueError, TypeError, OverflowError):
        return None
    if -90 <= y <= 90 and -180 <= x <= 180 and (y, x) != (0, 0):
        return y, x
    return None


@lru_cache(maxsize=1)
def _read_shapes(path, modified_ns, size):
    # File metadata forms the cache key. No writes to the transit database.
    groups = defaultdict(list)
    invalid = set()
    try:
        with path.open(encoding="utf-8-sig", newline="") as stream:
            rows = csv.reader(stream)
            header = [s.strip() for s in next(rows)]
            sid, lat, lon, seq = [header.index(k) for k in (
                "shape_id", "shape_pt_lat", "shape_pt_lon", "shape_pt_sequence"
            )]
            for row in rows:
                if not row or len(row) <= sid:
                    continue
                key = row[sid].strip()
                if not key or key in invalid:
                    continue
                try:
                    point = _coordinate(row[lat], row[lon])
                    order = int(row[seq])
                    if point is None or order < 0:
                        raise ValueError
                except (IndexError, ValueError):
                    invalid.add(key)
                    continue
                groups[key].append((order, point))
    except (OSError, UnicodeError, ValueError, StopIteration, csv.Error) as exc:
        _log.warning("Cannot read GTFS shapes (%s). Using stop markers.", type(exc).__name__)
        return {}

    result = {}
    for key, rows in groups.items():
        if key in invalid or len(rows) < 2:
            continue
        rows.sort()
        if any(a[0] == b[0] for a, b in zip(rows, rows[1:])):
            continue
        result[key] = tuple(point for _, point in rows)
    return result


def _clip_shape(shape, stops, *, sections=None):
    """Project every stop onto the path and find an ordered minimum-error match.

    Keep the original bends between boarding and alighting. An out-of-order
    match, a reversed trip or a distant shape must not be shown as a bus path.
    """
    if len(shape) < 3 or len(stops) < 2 or any(p is None for p in stops):
        return []
    y0, x0 = stops[0]
    scale_x = 111320 * math.cos(math.radians(y0))

    def xy(p):
        return ((p[1] - x0) * scale_x, (p[0] - y0) * 111320)

    points = [xy(p) for p in shape]
    segments = []
    distance = 0.0
    cumulative = [0.0]
    for i, ((x, y), (u, v)) in enumerate(zip(points, points[1:])):
        dx, dy = u - x, v - y
        length = math.hypot(dx, dy)
        if length > 0:
            segments.append((i, x, y, dx, dy, length, distance))
            distance += length
        cumulative.append(distance)
    if not segments:
        return []

    # States are ordered by distance along the shape. Keep the best previous
    # match for each candidate, including repeated roads and loop routes.
    previous = []
    last = None
    for n, stop in enumerate(stops):
        sx, sy = xy(stop)
        gap = math.dist(last, (sx, sy)) if last is not None else 0
        last = (sx, sy)
        current = []
        cursor, best = 0, None
        for i, x, y, dx, dy, length, start in segments:
            t = max(0.0, min(1.0, ((sx-x)*dx + (sy-y)*dy) / (length*length)))
            error = (sx-x-t*dx)**2 + (sy-y-t*dy)**2
            if error > MAX_STOP_OFFSET_M**2:
                continue
            along = start + t * length
            pos = i + t
            if not n:
                current.append((along, error, pos, pos, along, None))
                continue
            while cursor < len(previous) and previous[cursor][0] <= along - min(3, gap / 2):
                candidate = previous[cursor]
                if best is None or candidate[1] < best[1]:
                    best = candidate
                cursor += 1
            if best is not None:
                current.append((along, best[1] + error, best[2], pos, best[4], best))
        if not current:
            return []
        previous = current

    winner = min(previous, key=lambda state: (state[1], state[0] - state[4]))
    # All runs must share this forward alignment. Independently snapping
    # pairs could switch to the return side of a loop or a different visit.
    chain = []
    state = winner
    while state is not None:
        chain.append(state)
        state = state[5]
    chain.reverse()

    def vertex(vertices, pos):
        idx = min(int(pos), len(vertices) - 2)
        return tuple(a + (b - a) * (pos - idx)
                     for a, b in zip(vertices[idx], vertices[idx + 1]))

    def plausible_hop(n):
        prev, curr = chain[n], chain[n + 1]
        road = curr[0] - prev[0]
        chord = math.dist(xy(stops[n]), xy(stops[n + 1]))
        if road > max(850, 3 * chord + 250) or road < 0.55 * chord:
            return False
        if road <= 500:
            return True
        # Reject a spur that rejoins the same block without serving a stop.
        samples = [(prev[0], vertex(points, prev[3]))]
        samples.extend((cumulative[k], points[k])
                       for k in range(int(prev[3]) + 1, math.ceil(curr[3])))
        samples.append((curr[0], vertex(points, curr[3])))
        for j, (dist, point) in enumerate(samples):
            for earlier in range(j):
                if dist - samples[earlier][0] <= 500:
                    break
                if math.dist(point, samples[earlier][1]) < 55:
                    return False
        return True

    def cut(first, last):
        start, end = chain[first][3], chain[last][3]
        length = chain[last][0] - chain[first][0]
        direct = sum(math.dist(xy(stops[k]), xy(stops[k + 1])) for k in range(first, last))
        if length < max(5, direct * 0.55) or length > direct * 3 + 500:
            return []
        path = [vertex(shape, start), *shape[int(start)+1:math.ceil(end)], vertex(shape, end)]
        clean = []
        for lat, lon in path:
            pt = (round(lat, 7), round(lon, 7))
            if not clean or pt != clean[-1]:
                clean.append(pt)
        return clean if len(clean) >= 3 else []

    last_stop = len(stops) - 1
    invalid = [n for n in range(last_stop) if not plausible_hop(n)]
    if not invalid:
        return cut(0, last_stop)
    if sections is not None:
        first = 0
        for last in [*invalid, last_stop]:
            if last > first:
                path = cut(first, last)
                if path:
                    sections.append(ShapeSection(start_index=first, end_index=last, polyline=path))
            first = last + 1
    # Older clients see an empty polyline. Never concatenate across a gap.
    return []


def attach_route_geometry(conn, ranked, raw_by_option):
    """Enrich only returned legs. Use the exact representative trip's shape."""
    if not ranked:
        return
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(trips)")}
        if "shape_id" not in columns:
            return
        stat = SHAPES_FILE.stat()
        with _read_lock:
            shapes = _read_shapes(SHAPES_FILE, stat.st_mtime_ns, stat.st_size)
        if not shapes:
            return
        cache = {}
        for option in ranked:
            original = raw_by_option.get(id(option), ())
            for leg, raw in zip(option.legs, original):
                segment = raw.get("segment_stops") or []
                # Stand IDs, repeated visits and segment indexes must refer
                # to the exact same leg that will be serialized.
                if len(segment) < 2 or len(segment) != len(leg.polyline_stops):
                    continue
                if any(str(p.get("stop_id")) != str(getattr(q, "stop_id", None))
                       for p, q in zip(segment, leg.polyline_stops)):
                    continue
                if (str(getattr(leg, "board_stop_id", None)) != str(segment[0].get("stop_id"))
                        or str(getattr(leg, "drop_stop_id", None)) != str(segment[-1].get("stop_id"))):
                    continue
                trip_id = segment[0].get("trip_id")
                if trip_id is None or any(p.get("trip_id") != trip_id for p in segment):
                    continue
                if any(a.get("seq", 0) >= b.get("seq", 0) for a, b in zip(segment, segment[1:])):
                    continue
                record = conn.execute(
                    "SELECT shape_id FROM trips WHERE route_id=? AND trip_id=? LIMIT 1",
                    (leg.route_id, trip_id),
                ).fetchone()
                if not record or record[0] is None:
                    continue
                shape_id = str(record[0]).strip()
                if shape_id not in shapes:
                    continue
                coords = tuple(_coordinate(p.lat, p.lon) for p in leg.polyline_stops)
                key = (shape_id, coords)
                if key not in cache:
                    sections = []
                    line = _clip_shape(shapes[shape_id], coords, sections=sections)
                    cache[key] = line, sections
                line, sections = cache[key]
                if line:
                    leg.polyline = line
                    leg.geometry_source = "gtfs_shape"
                elif sections:
                    leg.shape_sections = list(sections)
    except (OSError, sqlite3.Error) as exc:
        _log.warning("Journey shapes unavailable (%s). Using stop coordinates.", type(exc).__name__)
