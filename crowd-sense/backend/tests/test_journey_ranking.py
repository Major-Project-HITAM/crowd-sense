"""Passenger-facing ranking checks. These tests need no live timetable or model."""
from types import SimpleNamespace as Row
from unittest import TestCase

from app.journey.journey_models import CrowdCategory as Tier
from app.journey.journey_ranker import elapsed_mins, rank_and_summarize_journeys as rank


def bus(name, ride, peak, wait=0, *, walk=0, transfer_wait=0, legs=None):
    tier = (Tier.UNKNOWN if peak is None else Tier.HIGH if peak >= 75
            else Tier.MODERATE if peak >= 45 else Tier.LOW)
    if legs is None:
        legs = [peak]
    return Row(
        journey_id=name, route_summary=name, total_duration_mins=ride,
        first_bus_eta_mins=wait, total_waiting_mins=transfer_wait,
        total_walking_mins=walk, total_walking_m=walk * 75,
        departure_clock="", destination_arrival_clock="",
        interchanges_count=len(legs) - 1, is_direct=len(legs) == 1,
        peak_occupancy_pct=peak, overall_crowd_level=tier,
        has_high_crowd=tier == Tier.HIGH, scores={},
        legs=[Row(peak_occupancy_pct=value) for value in legs],
    )


class JourneyRankingTests(TestCase):
    def test_one_route_can_win_every_comparison(self):
        best = bus("direct", 12, 20)
        rows, tiles = rank([bus("later", 28, 40), best, bus("last", 45, 65)])
        self.assertIs(rows[0], best)
        self.assertEqual([t.journey_id for t in tiles], ["direct"] * 3)
        self.assertTrue({"FASTEST", "BALANCED", "LEAST CROWDED"} <= set(best.badges))

    def test_low_crowd_uses_peak_even_when_quiet_bus_is_slow(self):
        slow = bus("quiet", 90, 29, 20)
        rows, tiles = rank([bus("quick", 8, 30), slow], "least_crowded")
        self.assertIs(rows[0], slow)
        self.assertEqual(tiles[1].journey_id, slow.journey_id)
        self.assertEqual(tiles[0].journey_id, "quick")

    def test_equal_peaks_break_on_elapsed_time(self):
        short = bus("short", 11, 51, 50)
        early = bus("early", 21, 51, 3)
        rows, tiles = rank([short, early], "least_crowded")
        self.assertIs(rows[0], early)
        self.assertEqual(tiles[1].journey_id, "early")
        self.assertFalse(short.is_pareto_optimal)
        self.assertTrue(early.is_pareto_optimal)

    def test_midnight_and_missing_clocks(self):
        night = bus("late", 16, 90, 3)
        night.departure_clock, night.destination_arrival_clock = "23:52", "00:11"
        change = bus("change", 10, 25, 2, walk=4, transfer_wait=5, legs=[25, 20])
        self.assertEqual([elapsed_mins(r) for r in (night, change)], [19, 21])
        rows, tiles = rank([change, night], "fastest")
        self.assertIs(rows[0], night)
        self.assertEqual(tiles[0].duration_mins, 16)  # legacy ride-only field

    def test_partial_transfer_cannot_win_comfort(self):
        partial = bus("partial", 8, 10, legs=[10, None])
        unknown = bus("missing", 9, None)
        known = bus("known", 20, 115)
        rows, tiles = rank([unknown, partial, known], "least_crowded")
        self.assertIs(rows[0], known)
        self.assertEqual(tiles[1].journey_id, "known")
        self.assertEqual(tiles[0].crowd_text, "Crowd unavailable")
        self.assertEqual(partial.peak_occupancy_pct, 10)  # source data stays intact

    def test_no_estimates_no_comfort_claim(self):
        rows, tiles = rank([bus("slow", 25, None), bus("fast", 16, None)], "least_crowded")
        self.assertEqual(rows[0].journey_id, "fast")
        self.assertIsNone(tiles[1].journey_id)
        self.assertTrue(all("LEAST CROWDED" not in r.badges for r in rows))
        self.assertTrue(all(r.scores["least_crowded"] == 0 for r in rows))

    def test_zero_and_overcapacity_are_distinct(self):
        rows, _ = rank([bus("unknown", 5, None), bus("packed", 8, 145),
                        bus("full", 12, 100), bus("empty", 22, 0)], "least_crowded")
        self.assertEqual([r.journey_id for r in rows], ["empty", "full", "packed", "unknown"])

    def test_peak_considers_every_leg(self):
        rows, _ = rank([bus("transfer", 8, 15, legs=[15, 95]), bus("direct", 14, 50)],
                       "least_crowded")
        self.assertEqual(rows[0].journey_id, "direct")

    def test_balanced_can_trade_time_for_comfort(self):
        packed, calm = bus("busy", 15, 100), bus("calm", 25, 30)
        rows, tiles = rank([packed, calm])
        self.assertIs(rows[0], calm)
        self.assertEqual(tiles[2].journey_id, "calm")
        self.assertIn("FASTEST", packed.badges)
        self.assertTrue(packed.is_pareto_optimal)
        self.assertTrue(calm.is_pareto_optimal)

    def test_new_outlier_does_not_change_existing_scores(self):
        a, b = bus("a", 10, 60), bus("b", 14, 45)
        first, _ = rank([a, b])
        scores = a.scores.copy()
        second, _ = rank([a, b, bus("outlier", 170, 130, 80)])
        self.assertEqual(a.scores, scores)
        self.assertIs(first[0], second[0])
        self.assertEqual(a.badges.count("FASTEST"), 1)

    def test_cap_preserves_multiple_tiers_and_all_winners(self):
        options = [bus(str(i), 10 + i, 20) for i in range(24)]
        options += [bus("medium", 60, 55), bus("high", 75, 95)]
        rows, tiles = rank(options, "fastest")
        self.assertEqual(len(rows), 20)
        ids = {r.journey_id for r in rows}
        self.assertTrue({"medium", "high"} <= ids)
        self.assertTrue(all(t.journey_id in ids for t in tiles))
        self.assertEqual(rows, sorted(rows, key=elapsed_mins))

    def test_fast_crowded_route_survives_low_crowd_cap_and_filters_work(self):
        fast = bus("express", 7, 130)
        options = [bus(str(i), 12 + i, 10 + i) for i in range(25)] + [fast]
        rows, _ = rank(options, "least_crowded")
        self.assertEqual(len(rows), 20)
        self.assertIs(rows[-1], fast)
        rows, _ = rank([fast, bus("limit", 180, 20), bus("too long", 181, 20)],
                       "fastest", show_high_crowd=False)
        self.assertEqual([r.journey_id for r in rows], ["limit"])
        rows, tiles = rank([fast], show_high_crowd=False)
        self.assertEqual(rows, [])
        self.assertEqual([t.crowd_text for t in tiles], ["No routes"] * 3)
