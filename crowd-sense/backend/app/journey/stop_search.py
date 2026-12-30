"""Search the local timetable by stop, locality or boarding landmark."""
from collections import Counter, defaultdict
from contextlib import closing
import csv
from difflib import get_close_matches
from functools import lru_cache
import re
import sqlite3
import sys
import unicodedata

from . import boarding
from .transfer_validator import haversine_meters

# These expand the search only. No alias creates a stop, a trip or a route.
ALIASES = (
    ("secunderabad", "secbad", "secunderabad station", "secundrabad"),
    ("hitech city", "hitec city"), ("mehdipatnam", "mehadipatnam"),
    ("mgbs", "mahatma gandhi bus station", "imlibun", "imliban"),
    ("jbs", "jubilee bus station"), ("kphb", "kukatpally housing board"),
    ("dsnr", "dilsukhnagar"), ("panjagutta", "punjagutta"),
    ("lakdikapul", "lakdikapool"), ("patancheru", "patancheruvu"),
    ("moulali", "moula ali"), ("rathifile", "rathifile bus station", "retifile"),
    ("malkajgiri", "malkajigiri", "malkajgiri bus stop"),
    ("gachibowli", "gachibouli"), ("ecil", "ecil x roads"),
)
ACRONYMS = re.compile(r"\b(kphb|mgbs|jbs|ecil|lb|rtc|jntu|rgia|bhel|iiit|iit|hcu|ou|nims|cbs)\b", re.I)
DIRECTION = re.compile(r"\b(?:twd|twds|towards?)\b\.?\s*", re.I)


@lru_cache(maxsize=24000)
def words(value):
    return " ".join(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", value).casefold()))


def key(value):
    return words(value).replace(" ", "")


EXPANSIONS = {key(alias): tuple(key(v) for v in group if v != alias)
              for group in ALIASES for alias in group}


def pretty(name):
    text = " ".join(name.split())
    text = re.sub(r"\b[A-Z]{3,}\b", lambda m: m[0].title(), text)
    text = re.sub(r"\b(\d+)(St|Nd|Rd|Th)\b", lambda m: m[0].lower(), text)
    text = re.sub(r"\bHyderanad\b", "Hyderabad", text, flags=re.I)
    text = ACRONYMS.sub(lambda m: m[0].upper(), text)
    return DIRECTION.sub("towards ", text)


def candidates(conn):
    columns = {c[1] for c in conn.execute("PRAGMA table_info(stops)")}
    extras = ", ".join(c if c in columns else "NULL" for c in ("route_count", "hub_score", "stop_desc"))
    feed = boarding._feed_details()
    for sid, name, lat, lon, count, hub, desc in conn.execute(
            "SELECT CAST(stop_id AS TEXT), stop_name, stop_lat, stop_lon, " + extras + " FROM stops"):
        if not sid or not name or not name.strip() or re.fullmatch(r"test stage[- ]*\d+", name.strip(), re.I):
            continue
        original, detail = feed.get(sid, ("", ""))
        if not (desc or "").strip() and original.casefold() == name.strip().casefold():
            desc = detail
        parts = DIRECTION.split(desc or "", maxsplit=1)
        try:
            lat, lon = float(lat), float(lon)
            if not (-90 <= lat <= 90 and -180 <= lon <= 180) or (lat == lon == 0):
                lat = lon = None
        except (ValueError, TypeError):
            lat = lon = None
        yield dict(stop_id=sid, stop_name=name.strip(), stop_lat=lat, stop_lon=lon,
                   route_count=int(count or 0), hub_score=float(hub or 0),
                   landmark=parts[0].strip(), direction=parts[-1].strip() if len(parts) > 1 else "")


def distance(a, b):
    if a is b:
        return 0
    if a["stop_lat"] is None or b["stop_lat"] is None:
        return float("inf")
    return haversine_meters(a["stop_lat"], a["stop_lon"], b["stop_lat"], b["stop_lon"])


def clusters(rows):
    # Pick a central stand, avoiding transitive chains that bridge distant places.
    while rows:
        def priority(a):
            nearby = [d for b in rows if (d := distance(a, b)) <= 600]
            return -len(nearby), -a["route_count"], sum(nearby), a["stop_id"]
        anchor = min(rows, key=priority)
        yield [anchor] + [b for b in rows if b is not anchor and distance(anchor, b) <= 600]
        rows = [b for b in rows if distance(anchor, b) > 600]


def score(text, query, tokens, aliases):
    normal = words(DIRECTION.split(text, maxsplit=1)[0])
    compact = normal.replace(" ", "")
    if not compact:
        return 99
    if query == compact:
        return 0
    if compact in aliases:
        return 1
    if compact.startswith(query):
        return 2
    if any(t.startswith(query) for t in normal.split()):
        return 3
    if len(tokens) > 1 and min(map(len, tokens)) >= 2 and all(t in compact for t in tokens):
        return 4
    if any(compact.startswith(a) for a in aliases):
        return 5
    if query in compact:
        return 6
    return 99


def location(group, total):
    if total < 2:
        return ""
    name = key(group[0]["stop_name"])
    directions = sorted({pretty(s["direction"]) for s in group if s["direction"]
                         and key(s["direction"]) not in {name, "hyderabad", "hyderanad"}})
    landmarks = sorted({pretty(s["landmark"]) for s in group if s["landmark"]
                        and key(s["landmark"]) != name})
    if landmarks and (len(group) == 1 or not directions or len(landmarks) > 1):
        return " / ".join(landmarks[:2])
    if directions:
        return "towards " + " / ".join(directions[:2])
    return ""


# These are landmark reference points, never inserted into the transit database.
# Bridge midpoint https://en.wikipedia.org/wiki/Durgam_Cheruvu_Bridge
# Metro https://mapcarta.com/N6451675812 and https://ltmetro.com/stations/durgam-cheruvu/
# Restrict matches by BOTH stop name and distance so another Cable Bridge
# or Image Hospital in a different part of the city cannot be selected.
LANDMARKS = (
    ("Durgam Cheruvu Cable Bridge", 17.4317, 78.3900, 1000,
     ("cablebridge",), ("cablebridge", "bridge", "lake", "cablebridgebusstop")),
    ("Durgam Cheruvu Metro", 17.44295, 78.38757, 500,
     ("imagehospital", "madhapurpetrolpump"), ("metrostation", "metrobusstop")),
)


def landmark_options(query, by_name):
    normalized = re.sub(r"^durgam(?:cheruvu|cheruv|cheru|cherwoo|chervu)", "durgamcheruvu", query)
    if normalized in {"durgamcheruvubusstop", "durgamcheruvubusstation"}:
        normalized = "durgamcheruvu"
    if len(normalized) < 6:
        return []
    results = []
    for title, lat, lon, radius, stops, endings in LANDMARKS:
        names = [key(title), *("durgamcheruvu" + suffix for suffix in endings)]
        if not any(name.startswith(normalized) for name in names):
            continue
        for stop in stops:
            options = []
            for row in by_name.get(stop, ()):
                if row["stop_lat"] is None:
                    continue
                meters = haversine_meters(lat, lon, row["stop_lat"], row["stop_lon"])
                if meters <= radius:
                    options.append((meters, row))
            if not options:
                continue
            _, stand = min(options, key=lambda item: (item[0], -item[1]["route_count"], item[1]["stop_id"]))
            label = ("Durgam Cheruvu · Cable Bridge" if stop == "cablebridge"
                     else pretty(stand["stop_name"]) + " · near Durgam Cheruvu Metro")
            results.append(dict(stop_id=stand["stop_id"], stop_name=stand["stop_name"],
                                display_name=label, stop_lat=stand["stop_lat"], stop_lon=stand["stop_lon"],
                                route_count=stand["route_count"], hub_score=stand["hub_score"],
                                bay_count=len(options), match_kind="nearby"))
    return results


def search_places(conn, text):
    query = key(text)
    if len(query) < 2:
        return []
    aliases = EXPANSIONS.get(query, ())
    tokens = words(text).split()
    by_name = defaultdict(list)
    for row in candidates(conn):
        by_name[key(row["stop_name"])].append(row)
    landmarks = landmark_options(query, by_name)
    matches = []
    for name, rows in by_name.items():
        name_score = score(rows[0]["stop_name"], query, tokens, aliases)
        for row in rows:
            row["detail_score"] = score(row["landmark"], query, tokens, aliases)
        if name_score == 99 and all(r["detail_score"] == 99 for r in rows):
            continue
        groups = list(clusters(rows))
        for group in groups:
            stand = min(group, key=lambda r: (r["detail_score"], -r["route_count"], r["stop_id"]))
            detail = stand["detail_score"]
            if min(name_score, detail) == 99:
                continue
            via_landmark = detail < name_score
            anchor = stand if via_landmark else group[0]
            label = pretty(anchor["stop_name"])
            if via_landmark and key(stand["landmark"]) not in name:
                landmark = pretty(stand["landmark"])
                if landmark.casefold().startswith(label.casefold() + " "):
                    label = landmark
                else:
                    label += " · " + landmark
            else:
                hint = location(group, len(groups))
                if hint:
                    label += " · " + hint
            rank = (min(name_score, detail), via_landmark, -anchor["route_count"],
                    -len(group), len(name), label, anchor["stop_id"])
            matches.append((rank, anchor, label, len(group)))

    # A typo is an explicit suggestion only, never a silent planning decision.
    if not matches and not landmarks and len(query) >= 5:
        names = {key(DIRECTION.split(rows[0]["stop_name"])[0]): name for name, rows in by_name.items()}
        for i, match in enumerate(get_close_matches(query, names, n=4, cutoff=0.82)):
            name = names[match]
            groups = list(clusters(by_name[name]))
            for group in groups:
                anchor = group[0]
                hint = location(group, len(groups))
                label = pretty(anchor["stop_name"]) + (" · " + hint if hint else "")
                matches.append(((10, i, -len(group), anchor["stop_id"]), anchor, label, len(group)))

    results = []
    for rank, anchor, label, size in sorted(matches, key=lambda entry: entry[0]):
        sid, lat, lon = anchor["stop_id"], anchor["stop_lat"], anchor["stop_lon"]
        if label == pretty(anchor["stop_name"]) and len(by_name[key(anchor["stop_name"])]) > size and lat is not None:
            # If there is no description, use another real stop as a location clue.
            nearby = (other for group in by_name.values() for other in group
                      if other["stop_lat"] is not None and abs(other["stop_lat"] - lat) < 0.02
                      and abs(other["stop_lon"] - lon) < 0.02
                      and key(other["stop_name"]) != key(anchor["stop_name"]))
            closest = min(nearby, key=lambda s: distance(anchor, s), default=None)
            if closest and distance(anchor, closest) < 2000:
                label += " · near " + pretty(closest["stop_name"])
            else:
                label += f" · {lat:.4f}, {lon:.4f}"
        kind = "exact" if rank[0] <= 1 else "suggested" if rank[0] == 10 else "partial"
        results.append(dict(stop_id=sid, stop_name=anchor["stop_name"], display_name=label,
                            stop_lat=lat, stop_lon=lon, route_count=anchor["route_count"],
                            hub_score=anchor["hub_score"], bay_count=size, match_kind=kind))
    duplicates = Counter(row["display_name"] for row in results)
    for row in results:
        if duplicates[row["display_name"]] > 1:
            row["display_name"] += (" · {:.4f}, {:.4f}".format(row["stop_lat"], row["stop_lon"])
                                    if row["stop_lat"] is not None else " · location unavailable")
    if query in {"secunderabad", "secbad", "secunderabadstation", "secundrabad"}:
        results.sort(key=lambda row: (key(row["stop_name"]) != "secunderabad", -row["bay_count"]))
    if landmarks:
        # Prefer explicitly named stops in a newer feed. Never promote a substring
        # like RaiDURGAM to an exact Durgam Cheruvu match.
        direct = [row for row in results if row["match_kind"] == "exact" or key(row["stop_name"]).startswith(query)]
        ids = {row["stop_id"] for row in direct}
        return direct + [row for row in landmarks if row["stop_id"] not in ids]
    return results


def resolve_query(conn, text):
    """Keep selected IDs intact. Do not silently choose among unrelated partial matches."""
    raw = text.strip()
    if conn.execute("SELECT 1 FROM stops WHERE stop_id = ?", (raw,)).fetchone():
        return raw
    if len(raw) > 128 or "%" in raw or "_" in raw:
        return None
    rows = search_places(conn, raw)
    if not rows or rows[0]["match_kind"] in {"suggested", "nearby"}:
        return None
    exact = [s for s in rows if s["match_kind"] == "exact"]
    direct = [s for s in exact if key(s["stop_name"]) in (key(raw), *EXPANSIONS.get(key(raw), ()))]
    literal = [s for s in direct if key(s["stop_name"]) == key(raw)]
    if len(literal) == 1:
        return literal[0]["stop_id"]
    if len(direct) == 1:
        return direct[0]["stop_id"]
    if len(exact) > 1:
        # Preserve the existing default hub for typed Secunderabad and its aliases.
        if key(raw) in {"secunderabad", "secbad", "secunderabadstation", "secundrabad"}:
            return max(direct or exact, key=lambda row: (row["bay_count"], row["route_count"]))["stop_id"]
        return None
    return rows[0]["stop_id"] if exact or len(rows) == 1 else None


def audit(terms):
    """Read-only comparison, including GTFS records absent from the local database."""
    db = boarding.STOPS_FILE.parent.parent / "hyderabad_transit.db"
    if not db.is_file():
        raise SystemExit(f"Missing database {db}")
    with closing(sqlite3.connect(db.resolve().as_uri() + "?mode=ro", uri=True)) as conn:
        feed = {}
        if boarding.STOPS_FILE.is_file():
            with boarding.STOPS_FILE.open(encoding="utf-8-sig", newline="") as stream:
                feed = {row["stop_id"]: (row["stop_name"], row.get("stop_desc") or "")
                        for row in csv.DictReader(stream)}
        local = {str(sid): name for sid, name in conn.execute("SELECT stop_id, stop_name FROM stops")}
        print(f"SQLite {len(local)} stops | GTFS {len(feed)} stops")
        if feed:
            missing = feed.keys() - local.keys()
            changed = [sid for sid in feed.keys() & local.keys() if key(feed[sid][0]) != key(local[sid] or "")]
            print(f"GTFS IDs missing in SQLite {len(missing)} | name differences {len(changed)}")
        else:
            print("GTFS stops.txt unavailable or empty. Checking SQLite only.")
        for term in terms:
            print(f"\n{term}")
            rows = search_places(conn, term)
            if not rows:
                print("  No local match")
            for row in rows:
                print(" ", row["match_kind"], row["display_name"])
            for sid in sorted(feed.keys() - local.keys()):
                name, desc = feed[sid]
                if key(term) in key(name) or key(term) in key(DIRECTION.split(desc)[0]):
                    print("  GTFS only", name, sid)


if __name__ == "__main__":
    audit(sys.argv[1:] or ["Durgam Cheruvu", "Malkajgiri", "Cyber Towers", "Rathifile"])
