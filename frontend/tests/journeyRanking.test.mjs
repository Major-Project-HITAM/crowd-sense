import test from "node:test";
import assert from "node:assert/strict";

import {
  byLowestPeak,
  getOptionOccupancy,
} from "../src/crowdDisplay.mjs";

function bus(id, ride, wait, peak, extra = {}) {
  return {
    id,
    total_duration_mins: ride,
    first_bus_eta_mins: wait,
    peak_occupancy_pct: peak,
    ...extra,
  };
}

// Test 1
// Equal crowd percentages should prioritize
// the bus with the shortest overall journey.

test(
  "equal peak uses end-to-end time including the first wait",
  () => {
    const rows = [
      bus("short", 11, 50, 51),
      bus("early", 21, 3, 51),
    ];

    assert.equal(
      rows.sort(byLowestPeak)[0].id,
      "early"
    );
  }
);

// Test 2
// Overnight journeys and transfer walking time.

test(
  "midnight and transfer walking count in a tie",
  () => {
    const night = bus("night", 16, 3, 44, {
      departure_clock: "23:52",
      destination_arrival_clock: "00:11",
    });

    const transfer = bus("change", 10, 2, 44, {
      total_waiting_mins: 5,
      total_walking_mins: 4,
    });

    assert.equal(
      [transfer, night].sort(byLowestPeak)[0].id,
      "night"
    );
  }
);

// Test 3
// Incomplete crowd predictions should not
// receive a least-crowded recommendation.

test(
  "a partial transfer cannot outrank a complete trip",
  () => {
    const partial = bus("change", 10, 0, 12, {
      legs: [
        { occupancy_pct: 12 },
        {},
      ],
    });

    assert.equal(
      getOptionOccupancy(partial).label,
      "Incomplete"
    );

    assert.equal(
      [
        partial,
        bus("direct", 25, 3, 101),
      ].sort(byLowestPeak)[0].id,
      "direct"
    );
  }
);

// Test 4
// Empty, full, overcrowded and unknown buses
// must remain distinguishable.

test(
  "zero, overload, and missing estimates stay distinct",
  () => {
    const rows = [
      bus("unknown", 4, 0, null),
      bus("packed", 8, 0, 145),
      bus("empty", 21, 4, 0),
      bus("full", 30, 5, 100),
    ];

    assert.deepEqual(
      rows.sort(byLowestPeak).map((r) => r.id),
      [
        "empty",
        "full",
        "packed",
        "unknown",
      ]
    );
  }
);

// Test 5
// When crowd information is unavailable,
// prioritize overall journey time.

test(
  "unknown peaks use journey time without inventing a crowd estimate",
  () => {
    const a = bus("a", 8, 23, null);
    const b = bus("b", 22, 1, null);

    assert.equal(
      [a, b].sort(byLowestPeak)[0].id,
      "b"
    );

    assert.equal(
      getOptionOccupancy(b).pct,
      null
    );

    assert.equal(
      byLowestPeak(a, a),
      0
    );
  }
);