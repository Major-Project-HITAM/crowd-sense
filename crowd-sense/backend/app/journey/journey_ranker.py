"""Rank journey options without changing the trip objects used for map geometry."""
from dataclasses import dataclass
from math import floor, inf, isfinite

from .journey_models import ComparisonTile, CrowdCategory, JourneyOption

MAX_TRAVEL_MINS = 180  # Existing eligibility limit applies to riding time.
MAX_JOURNEY_RESULTS = 20

# Balanced is a preference rule, not an ETA or a learned prediction.
TRANSFER_COST = 5
METRES_PER_WALK_COST = 100
UNKNOWN_CROWD_COST = 24


def elapsed_mins(option):
    """Use the full planned interval, falling back to non-overlapping components."""
    def minutes(value):
        h, m = map(int, value.split(":"))
        if not (0 <= h < 24 and 0 <= m < 60):
            raise ValueError("Invalid journey clock")
        return 60 * h + m

    try:
        delta = (minutes(option.destination_arrival_clock) -
                 minutes(option.departure_clock)) % 1440
        if delta:
            return delta
    except (ValueError, TypeError, AttributeError):
        pass
    return (option.total_duration_mins + option.first_bus_eta_mins
            + option.total_waiting_mins + option.total_walking_mins)


def _number(value):
    if isinstance(value, (float, int)) and not isinstance(value, bool):
        if isfinite(value) and value >= 0:
            return value
    return None


def _percentage(pct, count, capacity):
    if _number(pct) is not None:
        return pct
    if _number(count) is not None:
        return floor(count / capacity * 100 + 0.5)
    return None


def _leg_peak(leg):
    cap = _number(getattr(leg, "bus_capacity", None)) or 60
    peak = _percentage(getattr(leg, "peak_occupancy_pct", None),
                       getattr(leg, "peak_occupancy", None), cap)
    if peak is not None:
        return peak
    # An older response may only have per-stop observations. A boarding
    # estimate alone does not describe the full ride.
    stops = getattr(leg, "polyline_stops", None) or []
    values = [_percentage(getattr(s, "occupancy_pct", None),
                          getattr(s, "predicted_passengers", None), cap) for s in stops]
    return max(values) if values and None not in values else None


def _crowd(option):
    """Return the comparable peak and the largest available lower bound."""
    legs = getattr(option, "legs", None) or []
    cap = _number(getattr(legs[0], "bus_capacity", None)) if legs else None
    aggregate = _percentage(option.peak_occupancy_pct,
                            getattr(option, "peak_occupancy", None), cap or 60)
    peaks = [_leg_peak(leg) for leg in legs]
    highest = max((x for x in [aggregate, *peaks] if x is not None), default=None)
    if len(legs) > 1 and None in peaks:
        return None, highest
    return highest, highest


def _balanced_cost(option, elapsed, peak, lower_bound):
    # Add effort for transfers and walking, plus a steeper penalty above 60%.
    # Unknown is a fixed uncertainty cost, never a fabricated occupancy.
    pct = lower_bound or 0
    discomfort = 0.10 * pct + 0.35 * max(0, pct - 60)
    if peak is None:
        discomfort = max(UNKNOWN_CROWD_COST, discomfort)
    # Protect the preference score from inconsistent clocks in older records.
    time_cost = max(elapsed, option.total_duration_mins + option.first_bus_eta_mins)
    return (time_cost + TRANSFER_COST * option.interchanges_count
            + option.total_walking_m / METRES_PER_WALK_COST + discomfort)


@dataclass(frozen=True)
class _Candidate:
    option: JourneyOption
    peak: float | None
    time_key: tuple[int, int, int]
    balanced_cost: float

    @classmethod
    def read(cls, option):
        elapsed = elapsed_mins(option)
        peak, lower = _crowd(option)
        time_key = (elapsed, option.total_duration_mins, option.first_bus_eta_mins)
        return cls(option, peak, time_key, _balanced_cost(option, elapsed, peak, lower))

    def comfort_key(self):
        return (self.peak if self.peak is not None else inf, self.time_key)

    def balanced_key(self):
        return (self.balanced_cost, self.time_key, self.comfort_key()[0])


def _mark_frontier(rows):
    # Compare like-for-like. Missing estimates cannot dominate known ones.
    groups = {True: [], False: []}
    for row in rows:
        opt = row.option
        metrics = (row.time_key[0], opt.interchanges_count, opt.total_walking_m)
        if row.peak is not None:
            metrics += (row.peak,)
        groups[row.peak is None].append((opt, metrics))
    for group in groups.values():
        for opt, current in group:
            opt.is_pareto_optimal = not any(
                other != current and all(b <= a for b, a in zip(other, current))
                for _, other in group
            )


def mark_pareto_frontier(options: list[JourneyOption]) -> None:
    _mark_frontier([_Candidate.read(o) for o in options])


def _score(cost):
    """Stable higher-is-better scores. Rounding is for API output only."""
    return round(6000 / (60 + cost), 4)


def _tile(mode, title, row, empty=False):
    if row is None:
        return ComparisonTile(mode=mode, title=title,
                              crowd_text="No routes" if empty else "Crowd unavailable")
    opt = row.option
    label = {
        CrowdCategory.LOW: "Low crowd",
        CrowdCategory.MODERATE: "Moderate crowd",
        CrowdCategory.HIGH: "High crowd",
    }.get(opt.overall_crowd_level, "Crowd unavailable")
    return ComparisonTile(
        mode=mode, title=title, journey_id=opt.journey_id,
        duration_mins=opt.total_duration_mins,  # preserve existing API field
        arrival_eta_mins=opt.first_bus_eta_mins,
        crowd_text=label if row.peak is not None else "Crowd unavailable",
        route_summary=opt.route_summary, interchanges_count=opt.interchanges_count,
    )


def _shortlist(rows, winners):
    if len(rows) <= MAX_JOURNEY_RESULTS:
        return [r.option for r in rows]
    # Reserve every winner and a representative of each available tier
    # together. Replacing the last slot repeatedly can evict a prior winner.
    keep = {id(r.option) for r in winners if r is not None}
    for tier in (CrowdCategory.LOW, CrowdCategory.MODERATE, CrowdCategory.HIGH):
        rep = next((r for r in rows if r.peak is not None and
                    r.option.overall_crowd_level == tier), None)
        if rep is not None:
            keep.add(id(rep.option))
    for row in rows:
        if len(keep) >= MAX_JOURNEY_RESULTS:
            break
        keep.add(id(row.option))
    return [r.option for r in rows if id(r.option) in keep][:MAX_JOURNEY_RESULTS]


def rank_and_summarize_journeys(
    options: list[JourneyOption],
    priority: str = "balanced",
    show_high_crowd: bool = True,
) -> tuple[list[JourneyOption], list[ComparisonTile]]:
    rows = [_Candidate.read(o) for o in options
            if o.total_duration_mins <= MAX_TRAVEL_MINS
            and (show_high_crowd or not o.has_high_crowd)]
    if not rows:
        return [], [_tile(mode, title, None, empty=True) for mode, title in
                    (("fastest", "Fastest"), ("comfort", "Comfort"), ("balanced", "Balanced"))]

    _mark_frontier(rows)
    fastest = min(rows, key=lambda r: r.time_key)
    quietest = min((r for r in rows if r.peak is not None),
                   key=_Candidate.comfort_key, default=None)
    balanced = min(rows, key=_Candidate.balanced_key)
    winners = (fastest, quietest, balanced)
    fewest = min(r.option.interchanges_count for r in rows)
    for row in rows:
        opt = row.option
        opt.scores.update({
            "fastest": _score(row.time_key[0]),
            "least_crowded": _score(row.peak) if row.peak is not None else 0.0,
            "balanced": _score(row.balanced_cost),
        })
        opt.badges = [label for winner, label in zip(winners, ("FASTEST", "LEAST CROWDED", "BALANCED"))
                      if row is winner]
        if opt.is_direct:
            opt.badges.append("DIRECT ROUTE")
        elif opt.interchanges_count == fewest:
            opt.badges.append("FEWEST INTERCHANGES")

    if priority == "fastest":
        rows.sort(key=lambda r: r.time_key)
    elif priority == "least_crowded":
        rows.sort(key=_Candidate.comfort_key)
    else:
        rows.sort(key=_Candidate.balanced_key)

    tiles = [_tile("fastest", "Fastest", fastest),
             _tile("comfort", "Comfort", quietest),
             _tile("balanced", "Balanced", balanced)]
    return _shortlist(rows, winners), tiles
