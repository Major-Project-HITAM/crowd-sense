"""Crowd Sense API monitoring. Run python -m app.monitor for a local report."""
import logging
import math
import sqlite3
import time
from collections import Counter
from contextlib import closing

from starlette.concurrency import run_in_threadpool
from app.journey.sanity_guard import get_ops_db_path

LIMIT = 5000
SLOW_MS = 3000
LOG = logging.getLogger("uvicorn.error")
SCHEMA = """
CREATE TABLE IF NOT EXISTS api_checks (
    id INTEGER PRIMARY KEY,
    utc TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    endpoint TEXT NOT NULL,
    status INTEGER NOT NULL,
    ms INTEGER NOT NULL,
    fault TEXT NOT NULL
)
"""


def record(endpoint, status, ms, fault):
    with closing(sqlite3.connect(get_ops_db_path(), timeout=0.1)) as db, db:
        db.execute(SCHEMA)
        db.execute(
            "INSERT INTO api_checks(endpoint,status,ms,fault) VALUES (?,?,?,?)",
            (endpoint, status, ms, fault),
        )
        db.execute("DELETE FROM api_checks WHERE id <= last_insert_rowid() - ?", (LIMIT,))


class Monitor:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (scope["type"] != "http" or scope["method"] == "OPTIONS"
                or not scope["path"].startswith("/api/")):
            return await self.app(scope, receive, send)

        started = time.perf_counter()
        status = None
        fault = ""

        async def capture(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, capture)
        except Exception as exc:
            fault = type(exc).__name__
            status = status or 500
            raise
        finally:
            if status is not None:
                try:
                    ms = round((time.perf_counter() - started) * 1000)
                    # Store only the registered path template, never the raw URL.
                    route = getattr(scope.get("route"), "path", None) or "[unmatched]"
                    method = scope["method"]
                    if method not in {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"}:
                        method = "OTHER"
                    await run_in_threadpool(record, method + " " + route, status, ms, fault)
                except Exception:
                    LOG.warning("Crowd Sense skipped one API log entry. Check local storage.")


def create_app():
    from app.main import app
    return Monitor(app)


def report():
    path = get_ops_db_path()
    if not path.exists():
        return "No API samples yet. Start the monitored server and try a search."
    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='api_checks'").fetchone():
            return "No API samples yet. Start the monitored server and try a search."
        rows = db.execute(
            "SELECT utc,endpoint,status,ms,fault FROM api_checks ORDER BY id DESC LIMIT ?",
            (LIMIT,),
        ).fetchall()
    if not rows:
        return "No API samples yet."
    failures = [r for r in rows if r[2] >= 500 or r[4]]
    rejected = [r for r in rows if 400 <= r[2] < 500 and not r[4]]
    slow = [r for r in rows if r[3] > SLOW_MS]
    times = sorted(r[3] for r in rows)
    p95 = f"{times[math.ceil(len(rows) * .95) - 1]} ms" if len(rows) >= 20 else "need 20 requests"
    lines = [
        f"{len(rows)} API requests | {rows[-1][0]} to {rows[0][0]} UTC",
        f"5xx or exceptions {len(failures)} ({len(failures) / len(rows):.1%})"
        f" | other 4xx {len(rejected)} | over {SLOW_MS} ms {len(slow)} | p95 {p95}",
    ]
    for label, group, hint in [
        ("Failures", failures, "Check backend logs at the listed UTC times."),
        ("4xx", rejected, "Check input validation, stop matching and API paths."),
        ("Slow", slow, "Compare timings by endpoint. For Planner, run python -m app.ops.planner_audit if installed."),
    ]:
        if group:
            lines.append(f"{label} - {hint}")
            counts = Counter(r[1] for r in group)
            for endpoint, count in counts.most_common(3):
                utc, _, code, ms, fault = next(r for r in group if r[1] == endpoint)
                lines.append(f"  {count} x {endpoint} | latest {utc} UTC | HTTP {code} | {ms} ms {fault}".rstrip())
    return "\n".join(lines)


if __name__ == "__main__":
    try:
        print(report())
    except (OSError, sqlite3.Error):
        raise SystemExit("Cannot read API samples. Check runtime directory access or SQLite locks.")

