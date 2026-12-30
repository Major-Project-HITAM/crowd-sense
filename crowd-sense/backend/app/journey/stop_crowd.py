"""Timetable-based arrival estimates shared with the journey planner.

The local feed is a daily schedule. The selected weekday controls crowd
inference. No live passenger count or calendar-exception coverage is implied.
"""
from itertools import islice
from math import ceil

from fastapi import HTTPException

from .boarding import origin_group
from .crowd_evaluator import BUS_CAPACITY, evaluate_leg_crowd
from .eta_calculator import compute_leg_timing, parse_clock_to_seconds, seconds_to_clock
from .route_engine import _collapse_consecutive_stops

MAX_CARDS = 30
MAX_LATER = 12


def _departures(conn, stands, ref):
    """Collect departures first, then read full trips only in small batches."""
    keys = ",".join("?" for _ in stands)
    rows = conn.execute(f"""
        SELECT st.trip_id, CAST(st.stop_id AS TEXT), CAST(st.stop_sequence AS INTEGER),
               st.arrival_time, CAST(t.route_id AS TEXT)
        FROM stop_times st JOIN trips t ON t.trip_id = st.trip_id
        WHERE st.stop_id IN ({keys})
    """, tuple(stands))
    events = []
    for trip, sid, sequence, clock, route in rows:
        if not route or sequence is None or str(clock).strip().lower() == "now":
            continue
        seconds = parse_clock_to_seconds(clock)
        if seconds is None or seconds < 0:
            continue
        diff = seconds - ref
        if diff < 0:
            diff += 86400
        if 60 <= diff <= 86400:
            events.append((diff, route, sid, str(trip), sequence, clock))
    return sorted(events)


def _load_trips(conn, batch):
    ids = sorted({event[3] for event in batch})
    keys = ",".join("?" for _ in ids)
    trips = {}
    for row in conn.execute(f"""
        SELECT CAST(st.trip_id AS TEXT) AS trip_id, CAST(st.stop_sequence AS INTEGER) AS seq,
               st.arrival_time, CAST(s.stop_id AS TEXT) AS stop_id, s.stop_name,
               CAST(s.stop_lat AS REAL) AS lat, CAST(s.stop_lon AS REAL) AS lon,
               COALESCE(s.route_count, 5) AS route_count, COALESCE(s.hub_score, 0.3) AS hub_score
        FROM stop_times st JOIN stops s ON s.stop_id = st.stop_id
        WHERE st.trip_id IN ({keys})
        ORDER BY st.trip_id, seq
    """, ids):
        trips.setdefault(row["trip_id"], []).append(dict(row))
    return {key: _collapse_consecutive_stops(rows) for key, rows in trips.items()}


def _segments(conn, events):
    iterator = iter(events)
    while batch := list(islice(iterator, 48)):
        trips = _load_trips(conn, batch)
        for event in batch:
            _, _, sid, trip, sequence, _ = event
            rows = trips.get(trip, [])
            start = next((i for i, r in enumerate(rows)
                          if r["stop_id"] == sid and r["seq"] == sequence), None)
            if start is None or start == len(rows) - 1:
                continue  # An arrival at the terminus cannot be boarded.
            segment = [dict(rows[i], stop_progress=i / (len(rows) - 1))
                       for i in range(start, len(rows))]
            yield event, segment


def _score(conn, predict, loaded, route, segment, ref, day):
    # A single physical visit fixes the clock even on routes with loops.
    segment[0]["_pattern_arrivals"] = (segment[0]["arrival_time"],)

    def timing(level):
        return compute_leg_timing(conn, route, segment[0]["stop_id"], segment,
                                  ref, False, level)

    def slot(t):
        seconds = t["departure_secs"]
        return (day + seconds // 86400) % 7, seconds // 3600 % 24

    def predict_at(t):
        return evaluate_leg_crowd(conn, predict, loaded, route, segment[0], segment, *slot(t))

    t = timing("UNKNOWN")
    score = predict_at(t)
    level = score["crowd_level"].value
    if level in ("MODERATE", "HIGH"):
        adjusted = timing(level)
        if slot(adjusted) != slot(t):
            score = predict_at(adjusted)
        t = adjusted
    return t, slot(t), score


def arrivals(conn, stop_id, day, hour, predict, loaded):
    if not conn.execute("SELECT 1 FROM stops WHERE stop_id = ?", (stop_id,)).fetchone():
        raise HTTPException(404, "Stop not found")
    primary, group = origin_group(conn, stop_id)
    if not primary:
        raise HTTPException(404, "Stop not found")
    # The stop search groups nearby same-name bays. Keep the physical ID
    # throughout inference, map display and passenger feedback.
    stands = {s["stop_id"]: s for s in group
              if s["stop_name"].strip().casefold() == primary["stop_name"].strip().casefold()}
    routes = {str(row["route_id"]): dict(row) for row in conn.execute("SELECT * FROM routes")}
    ref = hour * 3600
    seen = set()
    active, later = [], []
    events = _departures(conn, stands, ref)
    for event, segment in _segments(conn, events):
        diff, rid, sid, trip, seq, _ = event
        if diff > 7200 and len(later) >= MAX_LATER:
            break
        direction = (rid, sid, segment[1]["stop_id"], segment[-1]["stop_id"])
        if direction in seen:
            continue
        stand = stands[sid]
        walk = int(stand.get("walk_from_primary_m") or 0)
        walk_mins = ceil(walk / 75) if walk >= 35 else 0
        if diff < (walk_mins + 1) * 60:
            continue
        seen.add(direction)
        meta = routes.get(rid, {})
        card = {
            "route_id": rid, "trip_id": trip, "board_sequence": seq,
            "route_number": str(meta.get("route_short_name") or meta.get("route_long_name") or rid),
            "route_name": str(meta.get("route_long_name") or ""),
            "board_stop_id": sid, "board_stop": stand["stand_label"],
            "towards": segment[-1]["stop_name"], "walk_mins": walk_mins,
            "arrival_clock": seconds_to_clock(ref + diff),
            "eta_mins": max(1, round(diff / 60)), "provenance": "estimated",
        }
        if diff > 7200:
            card["eta_mins"] = max(121, card["eta_mins"])
            later.append(card)
            continue
        t, slot, score = _score(conn, predict, loaded, rid, segment, ref + walk_mins * 60, day)
        card.update(arrival_clock=t["departure_clock"], eta_mins=t["arrival_eta_mins"] + walk_mins)
        if card["eta_mins"] > 120:
            later.append(card)
            continue
        points = score["stop_predictions"]
        card.update(
            boarding_day=slot[0], boarding_hour=slot[1],
            predicted_passengers=score["predicted_occupancy"],
            occupancy_pct=score["occupancy_pct"], crowd_level=score["crowd_level"],
            bus_capacity=BUS_CAPACITY,
            stops=[dict(stop_id=row["stop_id"], stop_name=row["stop_name"],
                        stop_sequence=row["seq"], lat=row["lat"], lon=row["lon"],
                        **(points[i] if points else {})) for i, row in enumerate(segment)],
        )
        active.append(card)
        if len(active) >= MAX_CARDS:
            break
    active.sort(key=lambda x: x["eta_mins"])
    later.sort(key=lambda x: x["eta_mins"])
    return {"stop_id": stop_id, "day_of_week": day, "hour": hour,
            "buses": active + later[:MAX_LATER]}
