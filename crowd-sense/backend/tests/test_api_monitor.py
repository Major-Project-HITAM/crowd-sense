"""Exercise the API monitor without writing to the user's runtime database."""
import os
import sqlite3
import tempfile
import unittest
from contextlib import closing
from unittest.mock import patch

from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient
from app import monitor


class ApiMonitorTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        env = patch.dict(os.environ, CROWD_SENSE_RUNTIME_DIR=tmp.name)
        env.start()
        self.addCleanup(env.stop)
        api = FastAPI()

        @api.post("/api/stops/{stop_id}")
        def stop(stop_id: str, data: dict):
            return {"ok": True}

        @api.get("/api/unavailable")
        def unavailable():
            raise HTTPException(503, "unavailable")

        @api.get("/api/broken")
        def broken():
            raise RuntimeError("private exception detail")

        self.client = TestClient(monitor.Monitor(api))
        self.addCleanup(self.client.close)

    def rows(self):
        with closing(sqlite3.connect(monitor.get_ops_db_path())) as db:
            return db.execute("SELECT endpoint,status,ms,fault FROM api_checks ORDER BY id").fetchall()

    def test_privacy_and_template(self):
        response = self.client.post("/api/stops/secret?q=secret",
                                    headers={"Authorization": "Bearer secret"},
                                    json={"GPS": "private"})
        self.assertEqual(response.json(), {"ok": True})
        self.client.get("/api/secret-path")
        rows = self.rows()
        self.assertEqual(rows[0][0], "POST /api/stops/{stop_id}")
        self.assertEqual(rows[1][0], "GET [unmatched]")
        for word in ["private", "secret", "GPS", "Authorization"]:
            self.assertNotIn(word, repr(rows))

    def test_distinguishes_http_statuses(self):
        self.assertEqual(self.client.post("/api/stops/abc").status_code, 422)
        self.assertEqual(self.client.get("/api/unavailable").status_code, 503)
        text = monitor.report()
        self.assertIn("5xx or exceptions 1 (50.0%)", text)
        self.assertIn("other 4xx 1", text)
        self.assertIn("HTTP 422", text)
        self.assertIn("HTTP 503", text)

    def test_unhandled_exception_propagates(self):
        with self.assertRaisesRegex(RuntimeError, "private exception detail"):
            self.client.get("/api/broken")
        self.assertEqual(self.rows()[0][1::2], (500, "RuntimeError"))
        self.assertNotIn("private exception detail", monitor.report())

    def test_monitor_failure_does_not_break_requests(self):
        with patch.object(monitor, "record", side_effect=sqlite3.OperationalError("locked")):
            with self.assertLogs("uvicorn.error", level="WARNING"):
                self.assertEqual(self.client.post("/api/stops/a", json={}).status_code, 200)
                with self.assertRaises(RuntimeError):
                    self.client.get("/api/broken")

    def test_sample_limit_and_p95(self):
        with patch.object(monitor, "LIMIT", 20):
            monitor.record("GET /api/old", 500, 4, "")
            for number in range(1, 21):
                monitor.record("GET /api/sample", 200, number * 200, "")
            text = monitor.report()
            self.assertEqual(len(self.rows()), 20)
            self.assertNotIn("old", text)
            self.assertIn("p95 3800 ms", text)
            self.assertIn("over 3000 ms 5", text)

    def test_unrelated_traffic_and_preflight_excluded(self):
        self.client.options("/api/stops/a")
        self.client.get("/docs")
        self.assertIn("No API samples", monitor.report())

    def test_crowd_sense_health_integration(self):
        with closing(TestClient(monitor.create_app())) as client:
            self.assertEqual(client.get("/api/health").status_code, 200)
        self.assertEqual(self.rows()[0][:2], ("GET /api/health", 200))


if __name__ == "__main__":
    unittest.main()

