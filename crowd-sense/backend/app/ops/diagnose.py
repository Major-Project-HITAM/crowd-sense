"""Read-only Crowd Sense diagnostics. Run from backend with python -m app.ops.diagnose."""

import argparse
import json
import math
import os
import sqlite3
import time

from collections import Counter, defaultdict
from contextlib import closing
from datetime import datetime, timezone

from app.monitor import SLOW_MS, get_ops_db_path


WINDOW = 500

# Only fixed labels and numeric aggregates are shared with the AI.
ENDPOINTS = {
    "GET /api/health": "health",
    "GET /api/stops/search": "stop search",
    "POST /api/journey/plan": "planner",
    "POST /api/journey/insights": "smart insights",
    "POST /api/feedback": "feedback",
    "POST /api/telemetry/live": "live GPS",
    "POST /api/telemetry/gtfs-rt": "GTFS feed",
    "POST /api/telemetry/gtfs-rt/sync": "GTFS sync",
    "GET /api/routes/by-stop/{stop_id}": "arrivals",
    "GET /api/routes/{route_id:path}/live-buses": "live buses",
    "GET /api/routes/{route_id:path}/forecast": "forecast",
    "GET /api/analytics/busiest-stops": "busiest stops",
    "GET /api/analytics/hourly-demand": "hourly demand",
    "GET /api/analytics/heatmap": "heatmap",
    "GET /api/ops/status": "ops status",
    "POST /api/ops/run-agent": "ops checks",
    "POST /api/ops/anomalies/clear": "ops cleanup",
}


# Each entry contains a possible explanation and a recommended check.
CHECKS = {
    "sqlite": (
        "SQLite access may have failed.",
        "Check the backend traceback for a lock, missing table or file permission error.",
    ),

    "trace": (
        "An API handler or dependency may have failed.",
        "Match the latest UTC time to the Uvicorn traceback and inspect the first application frame.",
    ),

    "dependency": (
        "A dependency or gateway may be unavailable.",
        "Compare the backend health response and dependency logs for the same minute.",
    ),

    "limit": (
        "A request limit may have been reached.",
        "Check Retry-After and pause automatic refreshes. Do not replay submissions.",
    ),

    "access": (
        "A permission or authentication check may have failed.",
        "Check the expected access policy and the server's authentication configuration.",
    ),

    "input": (
        "The submitted request may not match the API schema.",
        "Check the 422 field locations and types against the FastAPI request model.",
    ),

    "stop": (
        "A stop identifier may be missing or outdated.",
        "Verify both stop IDs against the current GTFS stop list.",
    ),

    "path": (
        "An API path or resource may be missing.",
        "Compare the Vite /api proxy and the registered FastAPI route.",
    ),

    "request": (
        "The server rejected a request.",
        "Review the response detail locally before changing the client.",
    ),

    "planner": (
        "Route discovery or transfer processing may be slow.",
        "Compare direct and two-transfer searches for the same stops and time.",
    ),

    "insights": (
        "Smart Insights may be waiting on its provider.",
        "Compare local fallback latency with provider latency and review timeout settings.",
    ),

    "timing": (
        "Processing may have slowed for this endpoint.",
        "Compare identical requests under similar load and time the database and external calls separately.",
    ),
}


PRIORITY = (
    "server",
    "rate_limit",
    "access",
    "slow",
    "regression",
    "validation",
    "missing",
    "other_4xx",
)

TOOL = "inspect_signal"


def read_samples():
    """Read Phase 2 monitoring logs without modifying them."""

    path = get_ops_db_path()

    if not path.exists():
        return []

    with closing(
        sqlite3.connect(
            path.resolve().as_uri() + "?mode=ro",
            uri=True,
            timeout=1,
        )
    ) as db:

        table_exists = db.execute(
            """
            SELECT 1
            FROM sqlite_master
            WHERE type='table'
            AND name='api_checks'
            """
        ).fetchone()

        if not table_exists:
            return []

        rows = db.execute(
            """
            SELECT id, utc, endpoint, status, ms, fault
            FROM api_checks
            ORDER BY id DESC
            LIMIT ?
            """,
            (WINDOW,),
        ).fetchall()

    return rows[::-1]


def demo_samples():
    """
    Generate synthetic API monitoring data.

    Includes:
    - 40 successful API calls
    - One database error
    - One invalid request
    - Performance degradation
    """

    plan = "POST /api/journey/plan"

    return [
        (
            i,
            f"10:00:{i:02d}",
            plan,
            200,
            400 if i <= 20 else 3400,
            "",
        )
        for i in range(1, 41)
    ] + [
        (
            41,
            "10:00:41",
            plan,
            500,
            80,
            "OperationalError",
        ),
        (
            42,
            "10:00:42",
            "POST /api/feedback",
            422,
            15,
            "",
        ),
    ]


def p95(values):
    """Calculate the 95th percentile response time."""

    if len(values) < 20:
        return None

    return sorted(values)[math.ceil(len(values) * 0.95) - 1]


def analyze(rows):
    """Analyze API requests and identify abnormal behavior."""

    groups = defaultdict(list)

    for row in rows:
        label = ENDPOINTS.get(row[2], "other API")
        groups[label].append(row)

    findings = []

    for label, samples in groups.items():

        signals = defaultdict(list)
        successful = []

        for row in samples:

            _, _, _, code, ms, fault = row

            # Detect server-side failures.
            if code >= 500 or fault:
                signals["server"].append(row)

            # Detect client-side errors.
            elif 400 <= code < 500:

                key = {
                    429: "rate_limit",
                    401: "access",
                    403: "access",
                    422: "validation",
                    404: "missing",
                }.get(code, "other_4xx")

                signals[key].append(row)

            # Collect successful requests.
            elif 200 <= code < 300:
                successful.append(row)

            # Detect slow API responses.
            if ms > SLOW_MS:
                signals["slow"].append(row)

        # Compare two consecutive groups of successful requests.
        before = p95(
            [r[4] for r in successful[-40:-20]]
        )

        after = p95(
            [r[4] for r in successful[-20:]]
        )

        if (
            label != "other API"
            and before is not None
            and after >= 2 * before
            and after - before >= 500
        ):
            signals["regression"] = successful[-20:]

        for kind, hits in signals.items():

            if kind == "server":

                checks = ["trace"]

                if any(
                    r[5] in (
                        "OperationalError",
                        "DatabaseError",
                        "IntegrityError",
                    )
                    for r in hits
                ):
                    checks.insert(0, "sqlite")

                if any(
                    r[3] in (502, 503, 504)
                    for r in hits
                ):
                    checks.insert(0, "dependency")

            elif kind in ("regression", "slow"):

                checks = {
                    "planner": ["planner"],
                    "smart insights": ["insights"],
                }.get(label, []) + ["timing"]

            elif kind == "missing":

                checks = (
                    ["stop", "path"]
                    if label in ("planner", "arrivals")
                    else ["path"]
                )

            else:

                checks = {
                    "access": ["access"],
                    "validation": ["input"],
                    "rate_limit": ["limit"],
                    "other_4xx": ["request"],
                }[kind]

            facts = {
                "area": label,
                "signal": kind,
                "matches": len(hits),
                "requests": len(samples),

                "http": dict(
                    Counter(r[3] for r in hits)
                ),

                "max_ms": max(
                    r[4] for r in hits
                ),

                "sqlite_exception_count": sum(
                    r[5] in (
                        "OperationalError",
                        "DatabaseError",
                        "IntegrityError",
                    )
                    for r in hits
                ),
            }

            if kind == "regression":
                facts.update(
                    previous_p95_ms=before,
                    latest_p95_ms=after,
                )

            findings.append(
                {
                    "facts": facts,
                    "latest_utc": hits[-1][1],
                    "checks": checks,
                }
            )

    # Sort issues according to severity and frequency.
    findings.sort(
        key=lambda f: (
            PRIORITY.index(f["facts"]["signal"]),
            -f["facts"]["matches"],
        )
    )

    return findings


def schema(field, allowed):
    """Create a strict JSON schema for OpenAI responses."""

    return {
        "type": "object",
        "additionalProperties": False,
        "required": [field],

        "properties": {
            field: {
                "type": "string",
                "enum": list(allowed),
            }
        },
    }


def validate(raw, field, allowed):
    """Validate AI output before accepting a decision."""

    obj = json.loads(raw)

    if (
        not isinstance(obj, dict)
        or set(obj) != {field}
        or not isinstance(obj[field], str)
        or obj[field] not in allowed
    ):
        raise ValueError("Unexpected selection")

    return obj[field]


def inspect_signal(finding):
    """
    Read-only AI tool.

    Provides aggregated evidence and approved diagnostic
    recommendations without exposing raw database records.
    """

    return {
        "evidence": finding["facts"],

        "choices": {
            c: CHECKS[c]
            for c in finding["checks"]
        },
    }


def ask_openai(client, findings):
    """Use OpenAI function calling to investigate an issue."""

    top = findings[0]["facts"]["signal"]

    offered = {
        str(i): f
        for i, f in enumerate(findings[:8])
        if f["facts"]["signal"] == top
    }

    menu = {
        key: {
            k: f["facts"][k]
            for k in (
                "area",
                "signal",
                "matches",
                "requests",
            )
        }
        for key, f in offered.items()
    }

    model = (
        os.getenv("CROWD_SENSE_OPS_MODEL")
        or os.getenv("OPENAI_MODEL")
        or "gpt-5-mini"
    )

    initial = [
        {
            "role": "user",
            "content": json.dumps(menu),
        }
    ]

    common = {
        "model": model,
        "store": False,
        "max_output_tokens": 1024,
    }

    # First AI call selects an issue to investigate.
    first = client.responses.create(
        **common,

        input=initial,

        parallel_tool_calls=False,

        instructions=(
            "Inspect the highest impact issue using the supplied IDs. "
            "Weigh frequency and affected functionality."
        ),

        tools=[
            {
                "type": "function",
                "name": TOOL,
                "strict": True,

                "description": (
                    "Read aggregated evidence for one supplied signal ID."
                ),

                "parameters": schema("id", offered),
            }
        ],

        tool_choice={
            "type": "function",
            "name": TOOL,
        },

        include=["reasoning.encrypted_content"],
    )

    calls = [
        v
        for v in first.output
        if v.type == "function_call"
    ]

    if (
        first.status != "completed"
        or len(calls) != 1
        or calls[0].name != TOOL
    ):
        raise ValueError("Invalid tool call")

    call = calls[0]

    key = validate(
        call.arguments,
        "id",
        offered,
    )

    # Execute the approved local diagnostic tool.
    details = inspect_signal(offered[key])

    options = details["choices"]

    # Second AI call selects an evidence-supported recommendation.
    second = client.responses.create(
        **common,

        instructions=(
            "Select the best supported next check from choices "
            "using only the tool evidence."
        ),

        input=[
            *initial,
            *first.output,

            {
                "type": "function_call_output",
                "call_id": call.call_id,
                "output": json.dumps(details),
            },
        ],

        text={
            "format": {
                "type": "json_schema",
                "name": "next_check",
                "strict": True,

                "schema": schema(
                    "check",
                    options,
                ),
            }
        },
    )

    if second.status != "completed":
        raise ValueError("Incomplete response")

    return int(key), validate(
        second.output_text,
        "check",
        options,
    )


def choose(findings, ai):
    """Choose between OpenAI and local diagnostic rules."""

    if not findings:
        return None, None, "Local scan"

    fallback = (
        0,
        findings[0]["checks"][0],
    )

    if not ai:
        return (
            fallback[0],
            fallback[1],
            "Local rules",
        )

    if not os.getenv("OPENAI_API_KEY", "").strip():
        return (
            fallback[0],
            fallback[1],
            "Local rules (OPENAI_API_KEY missing)",
        )

    try:
        from openai import OpenAI

        with OpenAI(
            timeout=12,
            max_retries=0,
        ) as client:

            index, check = ask_openai(
                client,
                findings,
            )

            return index, check, "OpenAI"

    except ImportError:

        return (
            fallback[0],
            fallback[1],
            "Local rules (OpenAI package unavailable)",
        )

    except Exception as error:

        # Never display provider response text or credentials.
        reason = {
            "AuthenticationError":
                "check the API key",

            "PermissionDeniedError":
                "check model access",

            "RateLimitError":
                "check provider limits or quota",

            "APITimeoutError":
                "provider timed out",

            "APIConnectionError":
                "connection failed",

            "NotFoundError":
                "check the selected model",

            "BadRequestError":
                "check model support and SDK version",

            "ValueError":
                "invalid tool or structured response",

            "JSONDecodeError":
                "invalid JSON response",

        }.get(
            type(error).__name__,
            "provider error or invalid response",
        )

        return (
            fallback[0],
            fallback[1],
            f"Local rules ({reason})",
        )


def diagnose(rows, ai=False, demo=False):
    """Generate the complete diagnostic report."""

    issues = analyze(rows)

    focus, check, mode = choose(
        issues,
        ai,
    )

    for i, issue in enumerate(issues):

        code = (
            check
            if i == focus
            else issue["checks"][0]
        )

        (
            issue["possible_cause"],
            issue["next_check"],
        ) = CHECKS[code]

        issue["focus"] = i == focus

    return {
        "source": (
            "synthetic demo"
            if demo
            else "local monitor"
        ),

        "mode": mode,

        "requests": len(rows),

        "last_utc": (
            rows[-1][1]
            if rows
            else None
        ),

        "server_failures": sum(
            r[3] >= 500 or bool(r[5])
            for r in rows
        ),

        "p95_ms": p95(
            [r[4] for r in rows]
        ),

        "findings": issues,
    }


def render(result):
    """Format the diagnostic report for the terminal."""

    n = result["requests"]

    lines = [
        f"Crowd Sense | {result['source']} | {result['mode']}"
    ]

    if not n:
        return (
            lines[0]
            + "\nNo samples. Start the monitored backend and run a search."
        )

    latency = (
        "need 20 requests"
        if result["p95_ms"] is None
        else f"{result['p95_ms']} ms"
    )

    lines.append(
        f"{n} requests | "
        f"latest {result['last_utc']} UTC | "
        f"server failures {result['server_failures']} | "
        f"p95 {latency}"
    )

    if not result["findings"]:
        lines.append(
            "No monitored issues in this sample. "
            "This does not verify route or prediction accuracy."
        )

    if result["findings"]:
        lines.append(
            "Signals may overlap. "
            "FIRST marks the recommended starting point."
        )

    for issue in result["findings"]:

        f = issue["facts"]

        detail = (
            f"p95 {f['previous_p95_ms']} -> "
            f"{f['latest_p95_ms']} ms across two groups of 20"
            if f["signal"] == "regression"
            else f"{f['matches']} of {f['requests']} requests"
        )

        mark = (
            "FIRST"
            if issue["focus"]
            else "ALSO"
        )

        lines.append(
            f"\n{mark} | "
            f"{f['area']} | "
            f"{f['signal']} | "
            f"{detail} | "
            f"latest {issue['latest_utc']} UTC"
        )

        codes = ", ".join(
            f"{code} x {count}"
            for code, count in f["http"].items()
        )

        lines.append(
            f"  HTTP {codes} | max {f['max_ms']} ms"
        )

        lines.append(
            "  Possible cause - "
            + issue["possible_cause"]
        )

        lines.append(
            "  Next check - "
            + issue["next_check"]
        )

    return "\n".join(lines)


def main():
    """Command-line entry point."""

    parser = argparse.ArgumentParser(
        description=__doc__
    )

    parser.add_argument(
        "--ai",
        action="store_true",
        help=(
            "Allow one OpenAI investigation, "
            "up to two model calls per launch."
        ),
    )

    parser.add_argument(
        "--json",
        action="store_true",
        help="Write a structured report to stdout.",
    )

    group = parser.add_mutually_exclusive_group()

    group.add_argument(
        "--demo",
        action="store_true",
        help="Use synthetic samples only.",
    )

    group.add_argument(
        "--watch",
        action="store_true",
        help="Check for changes every 30 seconds. Ctrl+C stops.",
    )

    args = parser.parse_args()

    previous = None
    budget = args.ai

    while True:

        try:
            rows = (
                demo_samples()
                if args.demo
                else read_samples()
            )

        except (OSError, sqlite3.Error):
            raise SystemExit(
                "Cannot read Phase 2 logs. "
                "Check the runtime directory, "
                "database schema and SQLite locks."
            )

        if rows != previous:

            result = diagnose(
                rows,
                ai=budget,
                demo=args.demo,
            )

            # Limit AI usage to one investigation per launch.
            if result["findings"]:
                budget = False

            if args.watch and not args.json:
                print(
                    datetime.now(timezone.utc).strftime(
                        "%Y-%m-%d %H:%M:%S UTC"
                    )
                )

            print(
                json.dumps(result)
                if args.json
                else render(result),
                flush=True,
            )

            previous = rows

        if not args.watch:
            return

        time.sleep(30)


if __name__ == "__main__":

    try:
        main()

    except KeyboardInterrupt:
        pass