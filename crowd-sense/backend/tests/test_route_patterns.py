"""Offline regression tests for the Malkajgiri return trip and its timetable."""
import sqlite3
import unittest

from app.journey.eta_calculator import RouteTimetables, compute_leg_timing
from app.journey.route_engine import discover_candidate_paths


class PatternTests(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.addCleanup(self.db.close)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            CREATE TABLE stops(stop_id TEXT, stop_name TEXT, stop_lat REAL,
                stop_lon REAL, route_count INTEGER, hub_score REAL);
            CREATE TABLE routes(route_id TEXT, route_long_name TEXT);
            CREATE TABLE trips(trip_id TEXT, route_id TEXT);
            CREATE TABLE stop_times(trip_id TEXT, stop_id TEXT,
                                    stop_sequence INTEGER, arrival_time TEXT);
            INSERT INTO routes VALUES ('16AK','16AK'), ('R','R');
        """)
        stops = [
            ('M','Malkajgiri',17.4500,78.5361), ('S','Sairam Theatre',17.4461,78.5356),
            ('J','Mirjalguda',17.4421,78.5322), ('N','New Bridge',17.4394,78.5254),
            ('T','Mettuguda',17.4362,78.5207), ('A','Alugadda Bhavi',17.4353,78.5144),
            ('G','Sangeeth',17.4403,78.5072), ('B','Secunderabad',17.4371,78.5051),
            ('Z','Secunderabad',17.4343,78.5016)
        ]
        self.db.executemany("INSERT INTO stops VALUES (?,?,?,?,7,0.1)", stops)

    def trip(self, tid, ids, clock, route='16AK'):
        self.db.execute("INSERT INTO trips VALUES (?,?)", (tid, route))
        self.db.executemany("INSERT INTO stop_times VALUES (?,?,?,?)",
                            [(tid, sid, i*10, clock) for i, sid in enumerate(ids, 1)])

    def direct(self):
        found = discover_candidate_paths(self.db, [{'stop_id': 'M'}],
                                         [{'stop_id': 'B'}, {'stop_id': 'Z'}], 0)
        return [leg[0]['segment_stops'] for leg in found if leg[0]['route_id'] == '16AK']

    def test_remove_rare_double_reversal_preserve_real_bay(self):
        self.trip('bad', 'MSNTJAGZ', '10:03:00')
        for i in range(12):
            self.trip(str(i), 'MSJNTAB', '10:20:00')
        paths = self.direct()
        self.assertEqual([''.join(s['stop_id'] for s in seg) for seg in paths], ['MSJNTAB'])
        self.assertEqual(paths[0][-1]['trip_id'], paths[0][0]['trip_id'])

    def test_no_silent_reordering_without_evidence(self):
        self.trip('only', 'MSNTJAGZ', '10:03:00')
        for i in range(12):
            self.trip('other'+str(i), 'MSJNTAB', '10:10:00', 'R')
        self.assertEqual(''.join(s['stop_id'] for s in self.direct()[0]), 'MSNTJAGZ')

    def test_repeated_service_variant_is_retained(self):
        for i in range(12):
            self.trip(str(i), 'MSJNTAB', '10:20:00')
            self.trip('loop'+str(i), 'MSNTJAGZ', '10:03:00')
        self.assertEqual(len(self.direct()), 2)

    def test_same_number_different_stand_or_order_cannot_supply_eta(self):
        self.trip('otherbay', 'MSJNTAZ', '10:03:00')
        self.trip('short', 'MSJ', '10:04:00')
        self.trip('reverse', 'BATNJSM', '10:05:00')
        self.trip('variant', 'MSNTJAB', '10:06:00')
        self.trip('good', 'MSJNTAB', '10:20:00')
        seg = [dict(stop_id=x) for x in 'MSJNTAB']
        timing = compute_leg_timing(self.db, '16AK', 'M', seg, 36000, False, 'LOW')
        self.assertEqual(timing['arrival_eta_mins'], 20)
        self.assertEqual(timing['departure_clock'], '10:20')

    def test_second_visit_and_consecutive_duplicate(self):
        self.trip('loop', 'MSMMJNTAB', '10:15:00')
        self.db.execute("UPDATE stop_times SET arrival_time='10:01:00' WHERE stop_sequence=10")
        actual = RouteTimetables(self.db).matching_arrivals(
            '16AK', [dict(stop_id=x) for x in 'MJNTAB'])
        self.assertEqual(actual, ('10:15:00',))

    def test_reuse_segment_schedule_for_crowd_recalculation(self):
        self.trip('bad','MSNTJAGZ','10:01:00')
        for i in range(12):
            self.trip(str(i), 'MSJNTAB', '10:25:00')
        seg = next(s for s in self.direct() if s[-1]['stop_id']=='B')
        self.db.set_authorizer(lambda op, *args: sqlite3.SQLITE_DENY if op == sqlite3.SQLITE_READ else sqlite3.SQLITE_OK)
        timing = compute_leg_timing(self.db, '16AK','M',seg,36000,False,'LOW')
        self.assertEqual(timing['arrival_eta_mins'], 25)


if __name__ == '__main__':
    unittest.main()
