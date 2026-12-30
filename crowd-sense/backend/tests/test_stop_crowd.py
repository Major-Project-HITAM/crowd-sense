"""Integration checks using a temporary timetable, never the local transit DB."""
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import main
from app.journey import boarding


class StopCrowdTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        path = Path(folder.name) / "sample.db"
        self.db = sqlite3.connect(path)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            CREATE TABLE stops(stop_id TEXT PRIMARY KEY,stop_name TEXT,stop_lat REAL,
                stop_lon REAL,route_count INTEGER,hub_score REAL);
            CREATE TABLE stop_times(trip_id TEXT,stop_id TEXT,stop_sequence INTEGER,arrival_time TEXT);
            CREATE TABLE routes(route_id TEXT PRIMARY KEY,route_long_name TEXT);
            CREATE TABLE trips(trip_id TEXT PRIMARY KEY,route_id TEXT);
            CREATE TABLE crowd_feedback(route_id TEXT,stop_id TEXT,day_of_week INTEGER,
                hour INTEGER,reported_passengers INTEGER);
            INSERT INTO stops VALUES ('P','Previous',17.40,78.40,1,0.1),
                ('A','Ameerpet',17.42,78.42,30,0.2),('B','Ameerpet',17.42,78.421,3,0.3),
                ('M','Middle',17.44,78.44,40,0.9),('D','Destination',17.46,78.46,2,0.1);
            INSERT INTO routes VALUES ('R','113Y/K'),('S','16A');
            INSERT INTO trips VALUES ('T','R'),('U','S');
            INSERT INTO stop_times VALUES ('T','P',10,'08:50:00'),('T','A',20,'09:05:00'),
                ('T','M',30,'09:15:00'),('T','D',40,'09:25:00'),
                ('U','B',1,'09:10:00'),('U','D',2,'09:25:00');
        """)
        def predict(items, day, hour):
            return [10 + round(30*x["stop_progress"]) + round(30*x["hub_score"]) for x in items]
        for stub in [patch.object(main, "DB_PATH", path),
                     patch.object(boarding, "STOPS_FILE", path.with_suffix(".txt"))]:
            stub.start()
            self.addCleanup(stub.stop)
        mock = patch.object(main, "predict_batch", side_effect=predict)
        self.predict = mock.start()
        self.addCleanup(mock.stop)
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)

    def get(self, sid="A", day=1, hour=9):
        return self.client.get("/api/journey/arrivals",
                               params=dict(stop_id=sid, day_of_week=day, hour=hour))

    def buses(self, *args, **kwargs):
        response = self.get(*args, **kwargs)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()["buses"]

    def test_same_boarding_estimate_as_planner_and_map(self):
        response = self.client.post("/api/journey/plan", json=dict(
            source_stop_id="A", destination_stop_id="D", day_of_week=1,
            departure_time="09:00", max_interchanges=0))
        self.assertEqual(response.status_code, 200, response.text)
        legs = {o["legs"][0]["route_id"]: o["legs"][0] for o in response.json()["options"]}
        self.assertEqual(set(legs), {"R","S"})
        buses = self.buses()
        self.assertEqual(len(buses), 2)
        for b in buses:
            leg = legs[b["route_id"]]
            self.assertEqual(b["board_stop_id"], leg["board_stop_id"])
            self.assertEqual(b["arrival_clock"], leg["departure_clock"])
            self.assertEqual(b["occupancy_pct"], leg["occupancy_pct"])
            self.assertEqual(b["predicted_passengers"], leg["predicted_occupancy"])
            self.assertEqual(b["occupancy_pct"], b["stops"][0]["occupancy_pct"])
        self.assertGreater(legs["R"]["peak_occupancy_pct"], legs["R"]["occupancy_pct"])

    def test_repeated_calls_are_identical(self):
        self.assertEqual(self.buses(), self.buses())

    def test_full_trip_progress_and_correct_bay(self):
        a, b = self.buses()
        self.assertEqual((a["predicted_passengers"], b["predicted_passengers"]), (26, 19))
        self.assertEqual((a["board_stop_id"], b["board_stop_id"]), ("A", "B"))
        self.assertEqual([x["stop_id"] for x in a["stops"]], ["A", "M", "D"])

    def test_only_matching_reports_count(self):
        self.db.executescript("""
            INSERT INTO crowd_feedback VALUES ('R','B',1,9,55),('S','A',1,9,55),
             ('R','A',2,9,55),('R','A',1,10,55),('R','A',1,9,46);
        """)
        self.assertEqual([b["predicted_passengers"] for b in self.buses()], [35, 19])

    def test_dwell_crossing_midnight_changes_slot(self):
        self.db.executescript("UPDATE stop_times SET arrival_time='23:59:00' WHERE stop_id='A';")
        self.predict.side_effect = lambda rows,d,h: [50 if d == 6 else 20] * len(rows)
        first = self.buses(day=6,hour=23)[0]
        self.assertEqual((first["boarding_day"], first["boarding_hour"]), (0,0))
        self.assertEqual(first["predicted_passengers"], 20)

    def test_terminal_is_not_boardable(self):
        self.assertEqual(self.buses("D"), [])

    def test_loop_preserves_exact_visit(self):
        self.db.executescript("UPDATE stop_times SET stop_id='A' WHERE stop_id='P';")
        # Consecutive duplicates collapse to one visit. Insert a real intervening stop.
        self.db.executescript("INSERT INTO stop_times VALUES ('T','P',15,'08:55:00');")
        first = self.buses()[0]
        self.assertEqual(first["board_sequence"],20)
        self.assertEqual(first["predicted_passengers"],31)

    def test_missing_times_do_not_invent_arrivals(self):
        self.db.executescript("UPDATE stop_times SET arrival_time=NULL;")
        self.assertEqual(self.buses(), [])

    def test_later_services_have_no_fabricated_crowd(self):
        later = self.buses(hour=6)
        self.assertEqual(len(later),2)
        self.assertTrue(all(b["eta_mins"]>120 and "occupancy_pct" not in b for b in later))
        self.predict.assert_not_called()

    def test_invalid_prediction_is_unknown(self):
        self.predict.side_effect = lambda rows,d,h: [float("nan")] * len(rows)
        with self.assertLogs("app.journey.crowd_evaluator", level="ERROR"):
            b = self.buses()[0]
        self.assertIsNone(b["occupancy_pct"])
        self.assertEqual(b["crowd_level"],"UNKNOWN")
        self.assertEqual(len(b["stops"]),3)

    def test_validate_query(self):
        self.assertEqual(self.get("bad").status_code,404)
        self.assertEqual(self.get(hour=24).status_code,422)
        self.assertEqual(self.get(day=-1).status_code,422)


if __name__ == "__main__":
    unittest.main()
