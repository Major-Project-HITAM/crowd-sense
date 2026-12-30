"""Planner regressions for directional stop order and bad shape detours."""
import sqlite3
import unittest

from app.journey.route_engine import discover_candidate_paths
from app.journey import route_geometry as geometry


class DirectionalRouteTests(unittest.TestCase):
    def setUp(self):
        self.conn = sqlite3.connect(":memory:")
        self.addCleanup(self.conn.close)
        self.conn.row_factory = sqlite3.Row
        self.conn.executescript("""
            CREATE TABLE stops(stop_id TEXT PRIMARY KEY, stop_name TEXT, stop_lat REAL,
                               stop_lon REAL, route_count INTEGER, hub_score REAL);
            CREATE TABLE routes(route_id TEXT PRIMARY KEY, route_long_name TEXT);
            CREATE TABLE trips(trip_id TEXT PRIMARY KEY, route_id TEXT);
            CREATE TABLE stop_times(trip_id TEXT, stop_id TEXT, stop_sequence INTEGER,
                                    arrival_time TEXT);
            INSERT INTO routes VALUES ('R', 'Route R'), ('T', 'Transfer'), ('B', 'Bridge');
        """)
        self.conn.executemany("INSERT INTO stops VALUES (?,?,17.4,?,3,0.1)",
                              [(x, x, 78.4 + i * 0.012) for i, x in enumerate("AXYDZQ")])

    def trip(self, trip_id, route_id, order):
        self.conn.execute("INSERT INTO trips VALUES (?,?)", (trip_id, route_id))
        self.conn.executemany("INSERT INTO stop_times VALUES (?,?,?,NULL)",
                              [(trip_id, sid, 10 * i) for i, sid in enumerate(order, 1)])

    def search(self, start, end, changes=0):
        return discover_candidate_paths(self.conn, [{"stop_id": start}], [{"stop_id": end}],
                                        max_interchanges=changes, max_walking_distance_m=100)

    def test_no_backward_invention(self):
        self.trip("out", "R", "AXD")
        self.assertFalse(self.search("D", "A"))

    def test_two_directions_are_different_segments(self):
        self.trip("out", "R", "ZAXDQ")
        self.trip("in", "R", "QDYAZ")
        for start, end, pattern in [("A", "D", "AXD"), ("D", "A", "DYA")]:
            found = self.search(start, end)
            self.assertEqual(len(found), 1)
            seg = found[0][0]["segment_stops"]
            self.assertEqual("".join(s["stop_id"] for s in seg), pattern)
            self.assertEqual([s["seq"] for s in seg], [20, 30, 40])

    def test_repeated_visits_use_nearest_forward_pair(self):
        self.trip("loop", "R", "DAXAYD")
        seg = self.search("A", "D")[0][0]["segment_stops"]
        self.assertEqual([s["seq"] for s in seg], [40, 50, 60])

    def test_no_backwards_transfer(self):
        self.trip("first", "R", "XA")
        self.trip("last", "T", "XD")
        self.assertFalse(self.search("A", "D", 1))
        self.trip("second", "R", "AX")
        self.assertTrue(self.search("A", "D", 1))

    def test_no_backwards_middle_bus(self):
        self.trip("first", "R", "AX")
        self.trip("last", "T", "YD")
        self.trip("reverse", "B", "YX")
        self.assertFalse(self.search("A", "D", 2))
        self.trip("forward", "B", "XY")
        self.assertTrue(self.search("A", "D", 2))

    def test_local_detour_cannot_hide_in_long_journey(self):
        shape = [(17.4, 78.38), (17.4, 78.41), (17.418, 78.41),
                 (17.418, 78.416), (17.4, 78.416), (17.4, 78.45)]
        self.assertFalse(geometry._clip_shape(shape, [shape[i] for i in (0, 1, 4, 5)]))
        # If the trip actually serves the two outer stops, preserve the bend.
        self.assertEqual(geometry._clip_shape(shape, shape), shape)

    def test_return_to_same_block_between_stops(self):
        shape = [(17.4, 78.40), (17.4, 78.403), (17.403, 78.403),
                 (17.403, 78.4032), (17.4, 78.4032), (17.4, 78.41)]
        self.assertFalse(geometry._clip_shape(shape, [shape[0], shape[-1]]))
        self.assertEqual(geometry._clip_shape(shape, [shape[0], shape[2], shape[-1]]), shape)

    def test_113yk_current_feed(self):
        path = geometry.SHAPES_FILE
        if not path.is_file():
            self.skipTest("No local shapes.txt")
        stat = path.stat()
        shape = geometry._read_shapes(path, stat.st_mtime_ns, stat.st_size).get("map-113Y/K")
        if not shape or len(shape) != 314 or shape[255] != (17.42452, 78.41354):
            self.skipTest("113Y/K shape has changed. Inspect the new feed separately.")
        stops = [(17.431553, 78.447650), (17.437045, 78.442785), (17.436445, 78.439537),
                 (17.436489, 78.433674), (17.436460, 78.428089), (17.432817, 78.426490),
                 (17.429479, 78.424805), (17.430616, 78.421010), (17.427611, 78.414198),
                 (17.429966, 78.410878), (17.431783, 78.406865), (17.439457, 78.396015),
                 (17.441158, 78.389533), (17.446358, 78.385005), (17.450800, 78.381700)]
        self.assertEqual(geometry._clip_shape(shape, stops), [])
        self.assertTrue(geometry._clip_shape(shape, stops[9:]))


if __name__ == "__main__":
    unittest.main()
