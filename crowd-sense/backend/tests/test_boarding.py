"""Planner stand selection against an isolated SQLite timetable."""
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import main
from app.journey import boarding


class BoardingTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        db = self.root / "transit.db"
        self.feed = self.root / "stops.txt"
        with closing(sqlite3.connect(db)) as conn:
            conn.executescript("""
                CREATE TABLE stops(stop_id TEXT PRIMARY KEY, stop_name TEXT, stop_lat REAL,
                    stop_lon REAL, route_count INTEGER, hub_score REAL);
                CREATE TABLE routes(route_id TEXT PRIMARY KEY, route_long_name TEXT);
                CREATE TABLE trips(trip_id TEXT PRIMARY KEY, route_id TEXT);
                CREATE TABLE stop_times(trip_id TEXT, stop_id TEXT, stop_sequence INTEGER, arrival_time TEXT);
                CREATE TABLE crowd_feedback(route_id TEXT, stop_id TEXT, day_of_week INTEGER,
                    hour INTEGER, reported_passengers INTEGER);
                INSERT INTO stops VALUES
                    ('A','Secunderabad',17.44,78.50,31,0.8),
                    ('B','Secunderabad',17.44,78.501,15,0.6),
                    ('C','Rathifile',17.44,78.502,1,0.5),
                    ('D','Malkajgiri',17.46,78.55,3,0.1),
                    ('F','Secunderabad',17.57,78.65,99,0.1),
                    ('U','Secunderabad',NULL,NULL,3,0.1);
                INSERT INTO routes VALUES ('16AK','16AK'),('16A','16A');
                INSERT INTO trips VALUES ('TA','16AK'),('TB','16A'),('TF','16A');
                INSERT INTO stop_times VALUES
                    ('TA','A',1,'10:11:00'),('TA','D',2,'10:30:00'),
                    ('TB','B',1,'10:17:00'),('TB','D',2,'10:37:00'),
                    ('TF','F',1,'10:07:00'),('TF','D',2,'10:40:00');
            """)
        for mock in (
            patch.object(main, "DB_PATH", db), patch.object(boarding, "STOPS_FILE", self.feed),
            patch.object(main, "predict_batch", side_effect=lambda items, day, hour: [22] * len(items)),
        ):
            mock.start()
            self.addCleanup(mock.stop)
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)

    def plan(self, source="Secunderabad", **kw):
        return self.client.post("/api/journey/plan", json={
            "source_stop_id": source, "destination_stop_id": "D", "day_of_week": 5,
            "departure_time": "10:00", "max_interchanges": 0, **kw,
        })

    def legs(self, *args, **kw):
        res = self.plan(*args, **kw)
        self.assertEqual(res.status_code, 200, res.text)
        return [o["legs"][0] for o in res.json()["options"]]

    def stands(self):
        response = self.client.get("/api/journey/stands", params={"q": "Secunderabad"})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_suggestions_keep_nearby_ids_but_not_remote_namesakes(self):
        stands = self.stands()
        self.assertEqual([x["stop_id"] for x in stands], ["A", "B", "C"])
        self.assertEqual(len({x["stand_label"] for x in stands}), 3)
        self.assertGreater(stands[1]["distance_m"], 0)

    def test_hub_plan_and_suggestions_agree(self):
        labels = {s["stop_id"]: s["stand_label"] for s in self.stands()}
        legs = self.legs()
        self.assertEqual({l["board_stop_id"] for l in legs}, {"A", "B"})
        for leg in legs:
            self.assertEqual(leg["board_stop_name"], labels[leg["board_stop_id"]])
            self.assertEqual(leg["board_stop_id"], leg["polyline_stops"][0]["stop_id"])

    def test_hub_alias_uses_the_same_group(self):
        self.assertEqual({l["board_stop_id"] for l in self.legs("Secbad")}, {"A", "B"})

    def test_specific_bay_only(self):
        legs = self.legs("B", source_stop_ids=["B"])
        self.assertEqual([(l["route_id"], l["board_stop_id"]) for l in legs], [("16A", "B")])

    def test_no_service_never_silently_broadens(self):
        self.assertEqual(self.legs("C", source_stop_ids=["C"]), [])

    def test_multiple_ids_are_an_allowlist(self):
        options = self.plan(source_stop_ids=[" B ", "B", "C"]).json()["options"]
        self.assertEqual([o["legs"][0]["board_stop_id"] for o in options], ["B"])
        self.assertGreater(options[0]["initial_walk_m"], 0)

    def test_null_preserves_legacy_hub_search(self):
        self.assertEqual({l["board_stop_id"] for l in self.legs("A", source_stop_ids=None)}, {"A", "B"})

    def test_reject_unknown_distant_blank_and_oversized_lists(self):
        for selection in [[], [" "], ["A", "missing"], ["F"], ["U"], ["A"] * 65]:
            with self.subTest(selection=selection):
                self.assertEqual(self.plan(source_stop_ids=selection).status_code, 422)

    def test_descriptions_from_gtfs_require_matching_name_and_id(self):
        self.feed.write_text("stop_id,stop_name,stop_desc\nA,Secunderabad,Railway Station\n"
                             "B,Other,Obsolete platform\n", encoding="utf-8-sig")
        labels = {s["stop_id"]: s["stand_label"] for s in self.stands()}
        self.assertIn("Railway Station", labels["A"])
        self.assertNotIn("Obsolete", labels["B"])
        self.assertEqual(self.legs("A", source_stop_ids=["A"])[0]["board_stop_name"], labels["A"])

    def test_same_desc_in_database_still_distinguishes_stands(self):
        with closing(main.get_db()) as db:
            db.execute("ALTER TABLE stops ADD COLUMN stop_desc TEXT")
            db.execute("UPDATE stops SET stop_desc='Station' WHERE stop_id IN ('A','B')")
            db.commit()
        labels = {s["stop_id"]: s["stand_label"] for s in self.stands()}
        self.assertIn("Station", labels["A"])
        self.assertNotEqual(labels["A"], labels["B"])

    def test_unknown_origin_does_not_choose_another_hub(self):
        self.assertEqual(self.plan("MissingHub").status_code, 404)
        self.assertEqual(self.client.get("/api/journey/stands", params={"q": "MissingHub"}).json(), [])


if __name__ == "__main__":
    unittest.main()
