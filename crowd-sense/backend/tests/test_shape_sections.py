from contextlib import closing
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from app.journey import route_geometry as geo
from app.journey.journey_models import BusLeg, ShapeSection


# The middle pair is close, but the shape makes an unserved 4 km detour.
PATH = [(17.40, 78.40), (17.401, 78.405), (17.40, 78.410),
        (17.418, 78.410), (17.418, 78.416), (17.40, 78.416),
        (17.401, 78.421), (17.40, 78.426)]
STOPS = [PATH[k] for k in (0, 2, 5, 7)]


class ShapeSectionTests(unittest.TestCase):
    def test_two_runs_leave_a_gap(self):
        sections = []
        self.assertEqual(geo._clip_shape(PATH, STOPS, sections=sections), [])
        self.assertEqual([(s.start_index, s.end_index) for s in sections], [(0, 1), (2, 3)])
        self.assertEqual(sections[0].polyline, PATH[:3])
        self.assertEqual(sections[1].polyline, PATH[5:])

    def test_forward_shape_cannot_fill_return_trip(self):
        sections = []
        self.assertFalse(geo._clip_shape(PATH, STOPS[::-1], sections=sections))
        self.assertFalse(sections)

    def test_real_served_detour_is_preserved(self):
        sections = []
        self.assertEqual(geo._clip_shape(PATH, PATH, sections=sections), PATH)
        self.assertFalse(sections)

    def test_missing_stop_cannot_be_skipped(self):
        sections = []
        self.assertFalse(geo._clip_shape(PATH, [STOPS[0], None, STOPS[-1]], sections=sections))
        self.assertFalse(sections)

    def test_empty_or_single_bad_hop(self):
        for stops in [[], STOPS[1:3]]:
            sections = []
            self.assertFalse(geo._clip_shape(PATH, stops, sections=sections))
            self.assertFalse(sections)

    def test_api_keeps_sections_separate_and_checks_identity(self):
        with TemporaryDirectory() as folder, closing(sqlite3.connect(":memory:")) as db:
            db.execute("CREATE TABLE trips (route_id TEXT, trip_id TEXT, shape_id TEXT)")
            db.execute("INSERT INTO trips VALUES ('R','T','S')")
            f = Path(folder) / "shapes.txt"
            f.write_text("shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\n" +
                         "".join(f"S,{lat},{lon},{i}\n" for i, (lat, lon) in enumerate(PATH)),
                         encoding="utf-8")
            stops = [dict(stop_id=str(i), stop_name=str(i), lat=y, lon=x)
                     for i, (y, x) in enumerate(STOPS)]
            leg = BusLeg(leg_number=1, route_id="R", route_number="R", route_name="R",
                         board_stop_id="0", board_stop_name="0", drop_stop_id="3",
                         drop_stop_name="3", stops_count=3, arrival_eta_mins=2,
                         departure_clock="08:00", arrival_clock="08:12", travel_duration_mins=12,
                         eta_source="SCHEDULED", crowd_level="UNKNOWN", crowd_label_text="Unknown",
                         crowd_source="UNKNOWN", prediction_timestamp="08:00", polyline_stops=stops)
            segment = [dict(trip_id="T", seq=i, stop_id=str(i)) for i in range(len(stops))]
            with patch.object(geo, "SHAPES_FILE", f):
                def attach(rows):
                    obj = SimpleNamespace(legs=[leg.model_copy(deep=True)])
                    geo.attach_route_geometry(db, [obj], {id(obj): [{"segment_stops": rows}]})
                    return BusLeg.model_validate_json(obj.legs[0].model_dump_json())

                valid = attach(segment)
                self.assertEqual(len(valid.shape_sections), 2)
                self.assertIsInstance(valid.shape_sections[0], ShapeSection)
                self.assertEqual(valid.geometry_source, "stops")
                self.assertEqual(valid.polyline, [])
                for bad in [dict(stop_id="wrong"), dict(trip_id="other"), dict(seq=0)]:
                    altered = [row.copy() for row in segment]
                    altered[1].update(bad)
                    self.assertFalse(attach(altered).shape_sections)
                self.assertFalse(attach(segment[:-1]).shape_sections)

    def test_113yk_saved_feed(self):
        path = geo.SHAPES_FILE
        if not path.is_file():
            self.skipTest("No local GTFS shapes")
        stat = path.stat()
        shape = geo._read_shapes(path, stat.st_mtime_ns, stat.st_size).get("map-113Y/K")
        if not shape or len(shape) != 314 or shape[255] != (17.42452, 78.41354):
            self.skipTest("The feed differs from the original 113Y/K sample")
        stops = [(17.431553, 78.447650), (17.437045, 78.442785), (17.436445, 78.439537),
                 (17.436489, 78.433674), (17.436460, 78.428089), (17.432817, 78.426490),
                 (17.429479, 78.424805), (17.430616, 78.421010), (17.427611, 78.414198),
                 (17.429966, 78.410878), (17.431783, 78.406865), (17.439457, 78.396015),
                 (17.441158, 78.389533), (17.446358, 78.385005), (17.450800, 78.381700)]
        sections = []
        self.assertEqual(geo._clip_shape(shape, stops, sections=sections), [])
        self.assertEqual([(s.start_index, s.end_index) for s in sections], [(0, 7), (8, 14)])


if __name__ == "__main__":
    unittest.main()
