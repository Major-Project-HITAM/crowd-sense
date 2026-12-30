"""Phase 4 API checks. Every test uses a temporary SQLite file."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from fastapi.testclient import TestClient

from app import main
from app.journey.crowd_evaluator import evaluate_leg_crowd


class FeedbackTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name)/"feedback.db"
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript("""
                CREATE TABLE routes(route_id TEXT PRIMARY KEY);
                CREATE TABLE trips(trip_id TEXT, route_id TEXT);
                CREATE TABLE stop_times(trip_id TEXT, stop_id TEXT);
                INSERT INTO routes VALUES ('16AK'),('113Y/K');
                INSERT INTO trips VALUES ('T','16AK'),('U','113Y/K');
                INSERT INTO stop_times VALUES ('T','A'),('T','B'),('U','C');
            """)
        db_patch = patch.object(main, "DB_PATH", self.path)
        db_patch.start()
        self.addCleanup(db_patch.stop)
        self.client = TestClient(main.app)
        self.addCleanup(self.client.close)
        self.payload = dict(route_id="16AK", stop_id="A", day_of_week=5, hour=10,
                            report_category="seats_available", report_id=str(uuid4()))

    def post(self, **overrides):
        return self.client.post("/api/feedback", json={**self.payload, **overrides})

    def rows(self):
        with closing(sqlite3.connect(self.path)) as db:
            return db.execute("""SELECT route_id,stop_id,day_of_week,hour,
                report_category,crowd_level,reported_passengers FROM crowd_feedback ORDER BY rowid""").fetchall()

    def test_six_categories_persist(self):
        cases = [("empty_bus","Low",0),("seats_available","Low",15),
                 ("mostly_standing","Moderate",34),("very_crowded","High",52),
                 ("footboard_passengers","High",60),("unable_to_board","High",60)]
        for category,level,_ in cases:
            response=self.post(report_category=category,crowd_level=level,report_id=str(uuid4()))
            self.assertEqual(response.status_code,200,response.text)
            self.assertEqual(response.json()["report_category"],category)
        self.assertEqual(self.rows(),[("16AK","A",5,10,*case) for case in cases])

    def test_old_frontend_labels(self):
        for category,label in [("footboard_passengers","Overcrowded"),("unable_to_board","Critical")]:
            response=self.post(report_category=category,crowd_level=label,report_id=str(uuid4()))
            self.assertEqual(response.status_code,200,response.text)
            self.assertEqual(response.json()["crowd_level"],"High")

    def test_legacy_without_stop_or_category(self):
        data={"route_id":"16AK","crowd_level":"low","day_of_week":0,"hour":0}
        response=self.client.post("/api/feedback",json=data)
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.rows(),[("16AK",None,0,0,None,"Low",15)])

    def test_existing_table_and_data_survive(self):
        with closing(sqlite3.connect(self.path)) as db:
            db.executescript("""
                CREATE TABLE crowd_feedback(id INTEGER PRIMARY KEY,route_id TEXT, stop_id TEXT,
                     day_of_week INTEGER,hour INTEGER,crowd_level TEXT,reported_passengers INTEGER,
                     created_at REAL);
                INSERT INTO crowd_feedback VALUES (1,'16AK','A',5,10,'High',52,1);
            """)
        self.assertEqual(self.post().json()["total_reports"],2)
        self.assertEqual(self.rows()[0],("16AK","A",5,10,None,"High",52))

    def test_retry_is_idempotent(self):
        self.assertFalse(self.post().json()["duplicate"])
        self.assertTrue(self.post().json()["duplicate"])
        self.assertEqual(len(self.rows()),1)

    def test_concurrent_first_requests(self):
        def send(_):
            with closing(TestClient(main.app)) as client:
                return client.post("/api/feedback",json=self.payload).json()
        with ThreadPoolExecutor(max_workers=4) as pool:
            responses=list(pool.map(send,range(4)))
        self.assertEqual(sum(r["duplicate"] for r in responses),3)
        self.assertEqual(len(self.rows()),1)

    def test_id_conflict(self):
        self.post()
        self.assertEqual(self.post(stop_id="B").status_code,409)
        self.assertEqual(self.post(report_category="empty_bus").status_code,409)
        self.assertEqual(len(self.rows()),1)

    def test_independent_reports_are_counted(self):
        self.post()
        self.assertEqual(self.post(report_id=str(uuid4())).json()["total_reports"],2)

    def test_invalid_fields(self):
        for data in [dict(route_id=" "),dict(stop_id=None),dict(report_category="full"),
                     dict(hour=24),dict(day_of_week=-1),dict(report_id="abc"),dict(crowd_level="High"),
                     dict(reported_passengers=100),dict(report_category=None)]:
            with self.subTest(data=data):
                self.assertEqual(self.post(**data).status_code,422)

    def test_route_and_stop_must_match(self):
        self.assertEqual(self.post(stop_id="C").status_code,422)
        self.assertEqual(self.post(route_id="unknown").status_code,422)
        self.assertEqual(self.post(route_id="113Y/K",stop_id="C").status_code,200)
        self.assertEqual(len(self.rows()),1)

    def test_failed_write_can_be_retried(self):
        with patch.object(main,"get_db",side_effect=sqlite3.OperationalError("locked")), \
                self.assertLogs("app.feedback", level="ERROR"):
            self.assertEqual(self.post().status_code,503)
        self.assertEqual(self.post().json()["total_reports"],1)

    def test_only_matching_stop_and_time_affect_planner(self):
        self.post(report_category="unable_to_board")
        def estimate(stop="A",day=5,hour=10):
            point=dict(stop_id=stop, stop_progress=0.25, route_count=4, hub_score=0.3)
            with closing(main.get_db()) as db:
                score=evaluate_leg_crowd(db,lambda *_:[20],True,"16AK",point,[point],day,hour)
                return score["predicted_occupancy"]
        self.assertEqual(estimate(),38)
        self.assertEqual(estimate("B"),20)
        self.assertEqual(estimate(day=6),20)
        self.assertEqual(estimate(hour=11),20)


if __name__ == "__main__":
    unittest.main()
