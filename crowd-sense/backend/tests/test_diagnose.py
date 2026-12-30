"""Offline coverage for Crowd Sense Phase 3."""

import io
import json
import os
import sqlite3
import tempfile
import unittest

from contextlib import closing, redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from app import monitor
from app.ops import diagnose as agent


PLAN = "POST /api/journey/plan"


def sample(
    i=1,
    status=200,
    ms=40,
    fault="",
    route=PLAN,
):
    """Generate a sample API monitoring record."""

    return (
        i,
        "2026-12-26 06:15:00",
        route,
        status,
        ms,
        fault,
    )


def client_for(
    tool='{"id":"0"}',
    final='{"check":"sqlite"}',
    name=agent.TOOL,
):
    """Create a simulated OpenAI client."""

    client = MagicMock()

    client.__enter__.return_value = client

    call = SimpleNamespace(
        type="function_call",
        name=name,
        arguments=tool,
        call_id="abc",
    )

    client.responses.create.side_effect = [
        SimpleNamespace(
            status="completed",
            output=[call],
        ),

        SimpleNamespace(
            status="completed",
            output_text=final,
        ),
    ]

    return client


def run_fake(client, rows):
    """Run AI diagnostics without making real API calls."""

    sdk = SimpleNamespace(
        OpenAI=MagicMock(return_value=client)
    )

    with patch.dict(
        os.environ,
        {"OPENAI_API_KEY": "test-only"},
    ), patch.dict(
        "sys.modules",
        openai=sdk,
    ):
        return agent.diagnose(
            rows,
            ai=True,
        )


class DiagnoseTests(unittest.TestCase):

    def setUp(self):
        """Create an isolated temporary testing environment."""

        tmp = tempfile.TemporaryDirectory()

        self.addCleanup(tmp.cleanup)

        self.path = (
            Path(tmp.name) / "ops_telemetry.db"
        )

        env = patch.dict(
            os.environ,
            CROWD_SENSE_RUNTIME_DIR=tmp.name,
            OPENAI_API_KEY="",
        )

        env.start()

        self.addCleanup(env.stop)

    def test_missing_database_does_not_create_database(self):

        self.assertEqual(
            agent.read_samples(),
            [],
        )

        self.assertFalse(
            self.path.exists()
        )

        self.assertIn(
            "No samples",
            agent.render(
                agent.diagnose([])
            ),
        )

    def test_missing_table_is_not_migrated(self):

        with closing(
            sqlite3.connect(self.path)
        ) as db:

            db.execute(
                "CREATE TABLE unrelated(x)"
            )

        self.assertEqual(
            agent.read_samples(),
            [],
        )

        with closing(
            sqlite3.connect(self.path)
        ) as db:

            tables = db.execute(
                "SELECT name FROM sqlite_master"
            ).fetchall()

            self.assertEqual(
                tables,
                [("unrelated",)],
            )

    def test_phase_two_read_only_and_order(self):

        for code in (500, 422, 200):

            monitor.record(
                PLAN,
                code,
                35,
                "",
            )

        original = self.path.read_bytes()

        with patch.object(
            agent,
            "WINDOW",
            2,
        ):
            rows = agent.read_samples()

        self.assertEqual(
            [r[3] for r in rows],
            [422, 200],
        )

        self.assertEqual(
            self.path.read_bytes(),
            original,
        )

    def test_healthy_seven_skip_ai(self):

        client = client_for()

        result = run_fake(
            client,
            [sample(i) for i in range(7)],
        )

        self.assertIsNone(
            result["p95_ms"]
        )

        self.assertEqual(
            result["server_failures"],
            0,
        )

        self.assertEqual(
            result["findings"],
            [],
        )

        client.responses.create.assert_not_called()

    def test_latency_threshold_and_exception_after_response(self):

        rows = [
            sample(ms=3000),

            sample(
                2,
                ms=3001,
                fault="RuntimeError",
            ),
        ]

        result = agent.diagnose(rows)

        self.assertEqual(
            result["server_failures"],
            1,
        )

        self.assertEqual(
            [
                v["facts"]["signal"]
                for v in result["findings"]
            ],
            ["server", "slow"],
        )

        self.assertEqual(
            result["findings"][1]["facts"]["matches"],
            1,
        )

    def test_regression_requires_two_groups_per_endpoint(self):

        rows = [
            sample(
                i,
                ms=200 if i <= 20 else 850,
            )
            for i in range(1, 41)
        ]

        self.assertEqual(
            agent.analyze(
                rows[:-1]
                + [
                    sample(
                        40,
                        ms=850,
                        route="GET /api/health",
                    )
                ]
            ),
            [],
        )

        issue = agent.analyze(rows)[0]["facts"]

        self.assertEqual(
            issue["signal"],
            "regression",
        )

        self.assertEqual(
            (
                issue["previous_p95_ms"],
                issue["latest_p95_ms"],
            ),
            (200, 850),
        )

    def test_four_hundred_responses_are_not_server_errors(self):

        rows = [
            sample(i, code)
            for i, code in enumerate(
                [401, 403, 404, 422, 429, 400]
            )
        ]

        result = agent.diagnose(rows)

        self.assertEqual(
            result["server_failures"],
            0,
        )

        self.assertEqual(
            {
                f["facts"]["signal"]
                for f in result["findings"]
            },
            {
                "access",
                "missing",
                "validation",
                "rate_limit",
                "other_4xx",
            },
        )

    def test_demo_never_reads_or_writes_storage(self):

        with patch(
            "sys.argv",
            ["agent", "--demo", "--json"],
        ), redirect_stdout(
            io.StringIO()
        ) as out:

            agent.main()

        result = json.loads(
            out.getvalue()
        )

        self.assertEqual(
            result["source"],
            "synthetic demo",
        )

        self.assertEqual(
            result["p95_ms"],
            3400,
        )

        self.assertEqual(
            result["requests"],
            42,
        )

        self.assertFalse(
            self.path.exists()
        )

    def test_tool_flow_and_privacy(self):

        client = client_for(
            final='{"check":"trace"}'
        )

        rows = [
            sample(
                status=500,
                fault="PRIVATE_FAULT",
                route="GET /api/PRIVATE_ROUTE?key=private",
            )
        ]

        result = run_fake(
            client,
            rows,
        )

        self.assertEqual(
            result["mode"],
            "OpenAI",
        )

        calls = (
            client.responses.create.call_args_list
        )

        self.assertEqual(
            len(calls),
            2,
        )

        self.assertTrue(
            all(
                c.kwargs["store"] is False
                for c in calls
            )
        )

        self.assertTrue(
            calls[0].kwargs["tools"][0]["strict"]
        )

        message = calls[1].kwargs["input"][-1]

        self.assertEqual(
            message["type"],
            "function_call_output",
        )

        self.assertEqual(
            message["call_id"],
            "abc",
        )

        self.assertTrue(
            calls[1].kwargs["text"]["format"]["strict"]
        )

        for token in (
            "PRIVATE_FAULT",
            "PRIVATE_ROUTE",
            "test-only",
            "2026-12-26",
        ):
            self.assertNotIn(
                token,
                str(calls),
            )

    def test_ai_selects_an_allowed_check_and_keeps_all_issues(self):

        result = run_fake(
            client_for(
                final='{"check":"trace"}'
            ),
            agent.demo_samples(),
        )

        self.assertEqual(
            result["mode"],
            "OpenAI",
        )

        self.assertEqual(
            result["findings"][0]["next_check"],
            agent.CHECKS["trace"][1],
        )

        self.assertEqual(
            len(result["findings"]),
            4,
        )

    def test_rejects_unknown_tool_and_arguments(self):

        for client in [
            client_for(
                name="run_shell"
            ),

            client_for(
                tool='{"id":"99"}'
            ),

            client_for(
                tool='{"id":"0","other":"bad"}'
            ),

            client_for(
                tool='{"id":0}'
            ),
        ]:

            result = run_fake(
                client,
                agent.demo_samples(),
            )

            self.assertTrue(
                result["mode"].startswith(
                    "Local rules"
                )
            )

            self.assertEqual(
                client.responses.create.call_count,
                1,
            )

    def test_bad_or_unrelated_final_check_is_blocked(self):

        for raw in (
            "not json",
            '{"check":"input"}',
            '{"check":"sqlite","command":"bad"}',
        ):

            result = run_fake(
                client_for(final=raw),
                agent.demo_samples(),
            )

            self.assertTrue(
                result["mode"].startswith(
                    "Local rules"
                )
            )

            self.assertEqual(
                result["findings"][0]["next_check"],
                agent.CHECKS["sqlite"][1],
            )

    def test_provider_error_is_redacted(self):

        client = client_for()

        client.responses.create.side_effect = (
            TimeoutError("PRIVATE_KEY")
        )

        result = run_fake(
            client,
            agent.demo_samples(),
        )

        self.assertTrue(
            result["mode"].startswith(
                "Local rules"
            )
        )

        self.assertNotIn(
            "PRIVATE_KEY",
            str(result),
        )

    def test_missing_key_fallback(self):

        result = agent.diagnose(
            agent.demo_samples(),
            ai=True,
        )

        self.assertIn(
            "missing",
            result["mode"],
        )

    def test_watch_skips_unchanged_data_and_limits_ai_to_one_investigation(self):

        issue = [
            sample(1, 500)
        ]

        data = [
            [sample()],
            issue,
            issue,
            issue + [sample(2)],
        ]

        with patch(
            "sys.argv",
            ["agent", "--watch", "--ai"],
        ), patch.object(
            agent,
            "read_samples",
            side_effect=data,
        ), patch.object(
            agent.time,
            "sleep",
            side_effect=[
                None,
                None,
                None,
                KeyboardInterrupt,
            ],
        ), patch.object(
            agent,
            "diagnose",
            wraps=agent.diagnose,
        ) as scan, redirect_stdout(
            io.StringIO()
        ):

            with self.assertRaises(
                KeyboardInterrupt
            ):
                agent.main()

        self.assertEqual(
            [
                c.kwargs["ai"]
                for c in scan.call_args_list
            ],
            [True, True, False],
        )


if __name__ == "__main__":
    unittest.main()