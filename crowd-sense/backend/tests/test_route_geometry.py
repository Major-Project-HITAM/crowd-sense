"""Offline tests for route geometry and the local 16A/250X feed."""
from contextlib import closing
from pathlib import Path
import sqlite3
import tempfile
from types import SimpleNamespace as Record
import unittest
from unittest.mock import patch

from app.journey import route_geometry as geo


class RouteGeometryTests(unittest.TestCase):
    def test_project_and_clip(self):
        shape = [(17.4, 78.40), (17.4, 78.41), (17.405, 78.41), (17.405, 78.42)]
        stops = [(17.40001, 78.405), (17.40501, 78.415)]
        self.assertEqual(geo._clip_shape(shape, stops), [
            (17.4, 78.405), (17.4, 78.41), (17.405, 78.41), (17.405, 78.415)
        ])

    def test_reject_unrelated_stops_and_reverse_order(self):
        shape = [(17.4, 78.40), (17.4, 78.41), (17.405, 78.41), (17.405, 78.42)]
        self.assertFalse(geo._clip_shape(shape, [shape[-1], shape[0]]))
        self.assertFalse(geo._clip_shape(shape, [shape[0], (17.6, 78.8), shape[-1]]))
        self.assertFalse(geo._clip_shape(shape, [shape[0], None, shape[-1]]))

    def test_sqlite_trip_and_shape_sequence(self):
        with tempfile.TemporaryDirectory() as folder, closing(sqlite3.connect(":memory:")) as db:
            path = Path(folder) / "shapes.txt"
            path.write_text(
                "shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n"
                "S,17.405,78.41,13\nS,17.4,78.40,1\nS,17.4,78.41,9\n",
                encoding="utf-8",
            )
            db.execute("CREATE TABLE trips (route_id TEXT, trip_id TEXT, shape_id TEXT)")
            db.execute("INSERT INTO trips VALUES ('16A/250X', 'A', 'S')")
            db.execute("INSERT INTO trips VALUES ('16A/250X', 'B', '')")
            for trip, final_seq, expected in [('A', 2, True), ('B', 2, False), ('A', 0, False)]:
                leg = Record(route_id='16A/250X', polyline=[], polyline_stops=[
                    Record(lat=17.4, lon=78.40), Record(lat=17.405, lon=78.41)
                ])
                option = Record(legs=[leg])
                raw = {id(option): [{'segment_stops': [
                    {'trip_id': trip, 'seq': 1}, {'trip_id': trip, 'seq': final_seq}
                ]}]}
                with patch.object(geo, "SHAPES_FILE", path):
                    geo.attach_route_geometry(db, [option], raw)
                self.assertEqual(bool(leg.polyline), expected)
                if expected:
                    self.assertEqual(leg.polyline[1], (17.4, 78.41))
                    self.assertEqual(leg.geometry_source, "gtfs_shape")

    def test_sairam_theatre_feed(self):
        path = geo.SHAPES_FILE
        if not path.is_file():
            self.skipTest("Local GTFS shapes.txt unavailable")
        stat = path.stat()
        shapes = geo._read_shapes(path, stat.st_mtime_ns, stat.st_size)
        shape = shapes.get("map-16A/250X")
        self.assertIsNotNone(shape, "The local feed has no map-16A/250X shape")
        stops = [
            (17.434259, 78.501577), (17.43330525, 78.50677192),
            (17.435588, 78.514285), (17.43659867, 78.51987954),
            (17.439543, 78.525307), (17.44225932, 78.53248224),
            (17.44617406, 78.535548),
        ]
        path_points = geo._clip_shape(shape, stops)
        self.assertGreater(len(path_points), len(stops))
        self.assertAlmostEqual(path_points[-1][1], stops[-1][1], delta=0.001)
        self.assertLess(max(p[1] for p in path_points), 78.54)
        print(f"16A/250X: {len(stops)} stops, {len(path_points)} path points")


if __name__ == "__main__":
    unittest.main()
