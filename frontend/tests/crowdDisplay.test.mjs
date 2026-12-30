import { test } from "node:test";
import assert from "node:assert/strict";

import {
  normalizeTier,
  formatOccupancy,
  boarding,
  legPeak,
  getOptionOccupancy,
  byLowestPeak,
} from "../src/crowdDisplay.mjs";

test(
  "unavailable, invalid and blank values never become empty buses",
  () => {
    for (const bad of [
      null,
      undefined,
      NaN,
      Infinity,
      false,
      -1,
      "",
      " ",
      [],
      "bad",
    ]) {
      const occ = formatOccupancy(bad, 60, bad);

      assert.equal(occ.pct, null);
      assert.equal(occ.label, "Unavailable");
      assert.equal(occ.tier, "UNKNOWN");
    }
  }
);

test("a genuine zero is preserved", () => {
  const zero = formatOccupancy(0, 60, null);

  assert.equal(zero.label, "0%");
  assert.equal(zero.barWidth, 0);
});

test(
  "align base tiers with the planner and keep overload tiers",
  () => {
    assert.deepEqual(
      [44, 45, 74, 75, 100, 120, 140].map(
        normalizeTier
      ),
      [
        "Low",
        "Moderate",
        "Moderate",
        "High",
        "Very High",
        "Overcrowded",
        "Critical",
      ]
    );

    const occ = formatOccupancy(75, 60, null);

    assert.equal(occ.label, "125%");
    assert.equal(occ.barWidth, 100);
  }
);

test(
  "use backend count field names and capacity",
  () => {
    assert.equal(
      boarding({
        predicted_occupancy: 20,
        bus_capacity: 50,
      }).pct,
      40
    );

    assert.equal(
      getOptionOccupancy({
        peak_occupancy: 33,
      }).pct,
      55
    );

    assert.equal(
      formatOccupancy(null, 60, "27").detail,
      "27%"
    );
  }
);

test(
  "first boarding stays separate from the peak across legs",
  () => {
    const occ = getOptionOccupancy({
      legs: [
        {
          occupancy_pct: 30,
          peak_occupancy_pct: 70,
        },
        {
          occupancy_pct: 50,
          peak_occupancy_pct: 90,
        },
      ],
    });

    assert.equal(occ.board.pct, 30);
    assert.equal(occ.pct, 90);
  }
);

test(
  "do not turn boarding alone into a peak",
  () => {
    assert.equal(
      legPeak({
        occupancy_pct: 20,
      }).pct,
      null
    );

    assert.equal(
      legPeak({
        polyline_stops: [
          { occupancy_pct: 10 },
          { occupancy_pct: 90 },
        ],
      }).pct,
      90
    );
  }
);

test(
  "incomplete transfers do not look quiet",
  () => {
    const occ = getOptionOccupancy({
      peak_occupancy_pct: 25,

      legs: [
        {
          occupancy_pct: 15,
          peak_occupancy_pct: 25,
        },
        {
          peak_occupancy_pct: null,
        },
      ],
    });

    assert.equal(occ.label, "Incomplete");
    assert.equal(occ.pct, null);
    assert.equal(occ.board.pct, 15);
  }
);

test(
  "known peak first, shortest ride to break ties, missing values last",
  () => {
    const rows = [
      [null, 3],
      [75, 2],
      [0, 10],
      [75, 1],
    ].map(
      ([
        peak_occupancy_pct,
        total_duration_mins,
      ]) => ({
        peak_occupancy_pct,
        total_duration_mins,
      })
    );

    assert.deepEqual(
      rows
        .sort(byLowestPeak)
        .map((r) => r.total_duration_mins),
      [10, 1, 2, 3]
    );
  }
);

test(
  "24 passengers when boarding and 52 at peak are distinct estimates",
  () => {
    const occ = getOptionOccupancy({
      legs: [
        {
          predicted_occupancy: 24,
          peak_occupancy: 52,
        },
      ],
    });

    assert.equal(occ.board.label, "40%");
    assert.equal(occ.label, "87%");
  }
);