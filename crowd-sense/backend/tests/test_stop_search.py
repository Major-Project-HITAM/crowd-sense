"""Local, deterministic stop-search tests. No network or real transit writes."""
from contextlib import closing, redirect_stdout
from io import StringIO
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient
from app import main
from app.journey import boarding
from app.journey.stop_search import audit, resolve_query, search_places


class StopSearchTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.feed = root / "gtfs_raw" / "stops.txt"
        self.feed.parent.mkdir()
        self.db = root / "hyderabad_transit.db"
        for override in (patch.object(main, "DB_PATH", self.db),
                         patch.object(boarding, "STOPS_FILE", self.feed)):
            override.start()
            self.addCleanup(override.stop)
        self.conn = sqlite3.connect(self.db)
        self.conn.row_factory = sqlite3.Row
        self.addCleanup(self.conn.close)
        self.conn.executescript("""
            CREATE TABLE stops(stop_id TEXT PRIMARY KEY, stop_name TEXT,
              stop_lat REAL, stop_lon REAL, route_count INTEGER, hub_score REAL, stop_desc TEXT);
            INSERT INTO stops VALUES
              ('A','Malkajgiri',17.45,78.535,36,0.6,'Malkajgiri twd ECIL'),
              ('B','Malkajgiri',17.45,78.536,20,0.6,NULL),
              ('C','Sairam Theatre Malkajgiri',17.446,78.535,2,0.2,NULL),
              ('D','Vani Nagar Malkajgiri',17.452,78.533,4,0.2,NULL),
              ('E','Uttam Nagar',17.46,78.532,2,0.2,'UTTAM NAGAR Malkajgiri'),
              ('F','Mettuguda',17.436,78.519,51,0.6,'METTUGUDA twd Malkajgiri'),
              ('G','Malkapur',17.312,78.172,4,0,'MALKAPUR twd Vikarabad'),
              ('H','Malkapur',17.28,78.796,4,0,'MALKAPUR twd Nalgonda'),
              ('I','Hitech City',17.45,78.380,5,0,NULL),
              ('J','Lb Nagar',17.35,78.56,10,0,NULL),
              ('K','Kphb',17.49,78.40,6,0,NULL),
              ('L','Kukatpally',17.48,78.41,20,0,NULL),
              ('M','Balnagar',17.40,78.43,21,0,NULL),
              ('N','Test Stage-1',17.36,78.47,0,0,'Malkajgiri'),
              ('O','Return twd Malkajgiri',17.36,78.47,1,0,NULL);
        """)

    def search(self, text):
        return search_places(self.conn, text)

    def test_name_and_locality(self):
        hits = self.search("malkajgiri")
        self.assertEqual(hits[0]["stop_id"], "A")
        self.assertEqual(hits[0]["bay_count"], 2)
        self.assertEqual({r["stop_id"] for r in hits}, set("ACDE"))

    def test_distinct_places_never_show_internal_ids(self):
        hits = self.search("malkapur")
        self.assertEqual({r["display_name"] for r in hits},
                         {"Malkapur · towards Vikarabad", "Malkapur · towards Nalgonda"})
        self.assertIsNone(resolve_query(self.conn, "Malkapur"))
        self.assertEqual(resolve_query(self.conn, "H"), "H")

    def test_partial_query_does_not_pick_a_random_stop(self):
        self.assertIsNone(resolve_query(self.conn, "malk"))
        self.assertEqual(len(self.search("malk")), 6)

    def test_word_order_and_spacing(self):
        for text, sid in (("Malkajgiri Vani Nagar", "D"), ("Sai Ram Theatre", "C"),
                          ("Hi-Tech City", "I"), ("HITEC city", "I"), ("L.B. Nagar", "J")):
            with self.subTest(text=text):
                self.assertEqual(resolve_query(self.conn, text), sid)
        self.assertEqual(len(self.search("L.B. Nagar")), 1)

    def test_kphb_is_not_kukatpally(self):
        self.assertEqual(resolve_query(self.conn, "KPHB"), "K")
        self.assertEqual(self.search("K.P.H.B.")[0]["display_name"], "KPHB")

    def test_typo_needs_confirmation(self):
        rows = self.search("Malkajgri")
        self.assertEqual(rows[0]["match_kind"], "suggested")
        self.assertIsNone(resolve_query(self.conn, "Malkajgri"))

    def test_does_not_invent_missing_places(self):
        for q in ("%_", "   ", "NoSuchStopHyd", "Jubilee Bus Station"):
            self.assertEqual(self.search(q), [])

    def test_gtfs_match_requires_name_and_id(self):
        self.feed.write_text("stop_id,stop_name,stop_desc\nI,Hitech City,CYBER TOWERS twd RGIA\n"
                             "B,Old station,Obsolete Landmark\n", encoding="utf-8-sig")
        self.conn.execute("ALTER TABLE stops DROP COLUMN stop_desc")
        self.assertEqual(self.search("Cyber Towers")[0]["stop_id"], "I")
        self.assertEqual(self.search("obsolete"), [])
        self.assertEqual(self.search("RGIA"), [])

    def test_any_result_can_be_reached(self):
        self.conn.executemany("INSERT INTO stops VALUES(?,?,17,78,1,0,NULL)",
                              [(str(i), f"Garden {i}") for i in range(140)])
        self.assertEqual(len(self.search("Garden")), 140)
        self.assertEqual(self.search("Garden 139")[0]["stop_id"], "139")

    def test_api_and_stands_agree(self):
        with closing(TestClient(main.app)) as client:
            result = client.get("/api/journey/places", params={"q": "Malkajgiri"})
            self.assertEqual(result.status_code, 200)
            sid = result.json()[0]["stop_id"]
            stands = client.get("/api/journey/stands", params={"q": sid}).json()
            # The planner also offers Vani Nagar within its 350 m walking radius.
            self.assertEqual(stands[0]["stop_id"], sid)
            self.assertEqual({s["stop_id"] for s in stands}, {"A", "B", "D"})
            self.assertEqual(client.get("/api/journey/places?q=m").status_code, 422)

    def test_durgam_cheruvu_landmark_choices(self):
        self.conn.executescript("""
            INSERT INTO stops VALUES
              ('V','Cable Bridge',17.43575,78.3944,4,0,NULL),
              ('W','Cable Bridge',17.3,78.6,100,0,NULL),
              ('X','Image Hospital',17.44395,78.38722,2,0,NULL),
              ('Y','Madhapur Petrol Pump',17.44142,78.38989,10,0,NULL),
              ('Z','Mind Space Centre',17.4418,78.377,6,0,'Raidurgam Metro Station');
        """)
        for q in ("Durgam", "Durgam Cheruvu", "Durgamcheruvu", "Durgam Cheruv"):
            self.assertEqual([r["stop_id"] for r in self.search(q)], ["V", "X", "Y"])
            self.assertIsNone(resolve_query(self.conn, q))
        self.assertEqual([r["stop_id"] for r in self.search("Durgam Cheruvu Metro")], ["X", "Y"])
        self.assertEqual([r["stop_id"] for r in self.search("Durgam Cheruvu Lake")], ["V"])
        self.assertIsNone(resolve_query(self.conn, "Durgam Cheruvu Cable Bridge"))
        self.assertEqual(resolve_query(self.conn, "X"), "X")
        self.assertEqual(resolve_query(self.conn, "Raidurgam Metro Station"), "Z")

    def test_landmarks_require_real_stops_and_prefer_direct_matches(self):
        self.assertEqual(self.search("Durgam Cheruvu"), [])
        self.conn.execute("INSERT INTO stops VALUES('Q','Durgam Cheruvu',17.44,78.38,1,0,NULL)")
        self.assertEqual(resolve_query(self.conn, "Durgam Cheruvu"), "Q")

    def test_readonly_audit_reports_missing_ids_even_without_descriptions(self):
        self.feed.write_text("stop_id,stop_name,stop_desc\nA,Malkajgiri,\nX,Missing Garden,\n",
                             encoding="utf-8")
        output = StringIO()
        with redirect_stdout(output):
            audit(["Garden"])
        self.assertIn("GTFS IDs missing in SQLite 1", output.getvalue())
        self.assertIn("GTFS only Missing Garden", output.getvalue())
        self.assertEqual(self.search("Garden"), [])


if __name__ == "__main__":
    unittest.main()
