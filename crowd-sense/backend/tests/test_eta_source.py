"""Route-level GPS reports cannot verify the ETA for a specific trip."""
import sqlite3
import time
import unittest

from app.journey.eta_calculator import compute_leg_timing
from app.journey.journey_models import DataFreshness


class EtaSourceTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.execute("CREATE TABLE live_bus_gps(route_id TEXT, bus_label TEXT, updated_at REAL)")

    def report(self, label, age=1, route="16AK"):
        self.db.execute("INSERT INTO live_bus_gps VALUES(?, ?, ?)", (route, label, time.time() - age))

    def timing(self, arrivals, now=True):
        return compute_leg_timing(
            conn=self.db, route_id="16AK", board_stop_id="m",
            segment_stops=[{"stop_id": "m", "_pattern_arrivals": arrivals}, {"stop_id": "s"}],
            ref_seconds=10 * 3600, is_now=now, crowd_level="LOW",
        )

    def test_schedule_does_not_become_live(self):
        self.report("Vehicle 7")
        timing = self.timing(["10:08:00"])
        self.assertEqual(timing["live_vehicles_count"], 1)
        self.assertEqual(timing["eta_source"], DataFreshness.SCHEDULED)
        self.assertEqual(timing["arrival_eta_mins"], 8)

    def test_frequency_estimate_does_not_become_live(self):
        self.report("Vehicle 7")
        self.assertEqual(self.timing([])["eta_source"], DataFreshness.ESTIMATED)

    def test_ignore_phone_demo_stale_and_unrelated_reports(self):
        for name in ["Passenger stop report", "Live GPS Bus", "Live GPS (16AK)", "GTFS-RT #101"]:
            self.report(name)
        self.report("Expired", 91)
        self.report("Wrong time", -60)
        self.report("Different route", route="16A")
        self.assertEqual(self.timing([])["live_vehicles_count"], 0)

    def test_future_search_does_not_count_current_reports(self):
        self.report("Vehicle 7")
        self.assertEqual(self.timing(["10:08:00"], now=False)["live_vehicles_count"], 0)

    def test_timetable_works_before_telemetry_setup(self):
        self.db.execute("DROP TABLE live_bus_gps")
        self.assertEqual(self.timing(["10:08:00"])["eta_source"], DataFreshness.SCHEDULED)
