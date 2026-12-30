import test from "node:test";
import assert from "node:assert/strict";

import {
  createStopSharing,
  mapReports,
  stopReport,
  watchRouteReports,
} from "../src/gpsSafety.mjs";

const bus = {
  route_id: "16AK",

  stops: [
    {
      lat: 17.44,
      lon: 78.5,
    },
    {
      lat: 17.45,
      lon: 78.51,
    },
  ],
};

const coords = {
  latitude: 17.4404,
  longitude: 78.5003,
  accuracy: 25,
  speed: 12,
};

const report = {
  lat: 17.44,
  lon: 78.5,
  source: "LIVE_GPS",
  seconds_ago: 3,
  label: "vehicle-7",
};

function mock(
  t,
  response = async () =>
    Response.json({ status: "ok" })
) {
  const h = {
    time: 100000,
    sent: [],
    watches: 0,
    cleared: [],
  };

  const geo = {
    watchPosition(ok, err) {
      h.watches++;
      h.ok = ok;
      h.err = err;

      return 0;
    },

    clearWatch(id) {
      h.cleared.push(id);
    },
  };

  h.session = createStopSharing({
    geo,

    now: () => h.time,

    publish(payload, signal) {
      h.sent.push(payload);
      h.signal = signal;

      return response();
    },

    status(active, message) {
      h.active = active;
      h.message = message;
    },
  });

  h.locate = () =>
    h.ok({
      timestamp: h.time,
      coords,
    });

  t.after(() => h.session.stop());

  return h;
}

// Test 1 - Location privacy

test(
  "only the nearest public stop and route label are submitted",
  () => {
    assert.deepEqual(stopReport(bus, coords), {
      lat: 17.44,
      lon: 78.5,
      route_id: "16AK",
      bus_label: "Passenger stop report",
    });
  }
);

// Test 2 - Invalid coordinates

test(
  "no stop report for invalid, distant, or inaccurate coordinates",
  () => {
    for (const mod of [
      { accuracy: 101 },
      { latitude: NaN },
      { longitude: 78.52 },
      { latitude: 0 },
      { longitude: null },
      { accuracy: -1 },
    ]) {
      assert.equal(
        stopReport(bus, {
          ...coords,
          ...mod,
        }),
        null
      );
    }

    assert.equal(
      stopReport(
        {
          route_id: "x",
          stops: [],
        },
        coords
      ),
      null
    );
  }
);

// Test 3 - Prevent duplicate GPS watchers

test(
  "sharing requires start, double clicks use one watcher, no stale readings",
  async (t) => {
    const h = mock(t);

    assert.equal(h.watches, 0);

    h.session.start(bus);
    h.session.start(bus);

    assert.equal(h.watches, 1);

    await h.ok({
      timestamp: 0,
      coords,
    });

    assert.equal(h.sent.length, 0);

    await h.locate();
    await h.locate();

    assert.equal(h.sent.length, 1);

    h.time += 15000;

    await h.locate();

    assert.equal(h.sent.length, 2);
  }
);

// Test 4 - Stop sharing and cancel pending requests

test(
  "stopping clears watcher ID zero, aborts pending work and ignores callbacks",
  async (t) => {
    let done;

    const h = mock(
      t,
      () =>
        new Promise((resolve) => {
          done = resolve;
        })
    );

    h.session.start(bus);

    const finished = h.locate();

    h.session.stop("off");

    assert.equal(h.signal.aborted, true);

    done(
      Response.json({
        status: "ok",
      })
    );

    await finished;
    await h.locate();

    assert.equal(h.message, "off");

    assert.deepEqual(h.cleared, [0]);

    assert.equal(h.sent.length, 1);
  }
);

// Test 5 - Prevent stale route updates

test(
  "a stale callback cannot submit a location for a new route",
  async (t) => {
    const h = mock(t);

    h.session.start(bus);

    const old = h.ok;

    h.session.stop();

    h.session.start({
      ...bus,
      route_id: "new",
    });

    await old({
      timestamp: h.time,
      coords,
    });

    await h.locate();

    assert.deepEqual(
      h.sent.map((x) => x.route_id),
      ["new"]
    );
  }
);

// Test 6 - Permission denial and session expiry

test(
  "denial and the session time limit both stop sharing",
  async (t) => {
    const h = mock(t);

    h.session.start(bus);

    h.err({
      code: 1,
    });

    assert.equal(h.active, false);

    assert.match(h.message, /denied/);

    h.session.start(bus);

    h.time += 900000;

    await h.locate();

    assert.equal(h.active, false);

    assert.equal(h.sent.length, 0);
  }
);

// Test 7 - Handle failed requests

test(
  "failed or unconfirmed uploads stop cleanly",
  async (t) => {
    for (const response of [
      () =>
        new Response("", {
          status: 503,
        }),

      () =>
        Response.json({
          status: "error",
        }),

      () =>
        Promise.reject(
          new Error("offline")
        ),
    ]) {
      const h = mock(t, response);

      h.session.start(bus);

      await h.locate();

      assert.equal(h.active, false);

      assert.match(
        h.message,
        /Could not confirm/
      );
    }
  }
);

// Test 8 - Separate simulated and reported buses

test(
  "simulation stays hidden by default, older exact phone reports are excluded",
  () => {
    const data = {
      route_id: "16AK",

      vehicles: [
        report,

        {
          ...report,
          source: "GTFS_LIVE",
        },

        {
          ...report,
          label: "GTFS-RT #101",
        },

        {
          ...report,
          label: "Live GPS (16AK)",
        },

        {
          ...report,
          label: "Live GPS Bus",
        },

        {
          ...report,
          label: "Passenger stop report",
        },
      ],
    };

    assert.deepEqual(
      mapReports(data, "16AK").map(
        (v) => v.kind
      ),
      ["GPS report", "Rider stop"]
    );

    assert.deepEqual(
      mapReports(data, "16AK", true).map(
        (v) => v.kind
      ),
      [
        "GPS report",
        "Demo",
        "Demo",
        "Rider stop",
      ]
    );

    assert.deepEqual(
      mapReports(data, "10H", true),
      []
    );
  }
);

// Test 9 - Filter outdated GPS reports

test(
  "stale, invalid and unsupported reports are omitted",
  () => {
    const vehicles = [
      { seconds_ago: 90 },
      { seconds_ago: -1 },
      { seconds_ago: null },
      { lat: null },
      { lon: 0 },
      { source: "unknown" },
    ].map((mod) => ({
      ...report,
      ...mod,
    }));

    assert.deepEqual(
      mapReports(
        {
          route_id: "16AK",
          vehicles,
        },
        "16AK"
      ),
      []
    );
  }
);

// Test 10 - Cancel polling after switching routes

test(
  "route switch aborts polling and late responses cannot draw on a new map",
  async () => {
    let done;
    let signal;

    const updates = [];

    const cancel = watchRouteReports({
      routeId: "16AK",

      url: "test",

      render: (rows) => updates.push(rows),

      request: (_, options) => {
        signal = options.signal;

        return new Promise((resolve) => {
          done = resolve;
        });
      },
    });

    cancel();

    done(
      Response.json({
        route_id: "16AK",
        vehicles: [report],
      })
    );

    await new Promise((resolve) =>
      setImmediate(resolve)
    );

    assert.equal(signal.aborted, true);

    assert.deepEqual(updates, []);
  }
);

// Test 11 - Clear markers after failed refresh

test(
  "failed refresh clears old markers",
  async () => {
    const updates = [];

    const cancel = watchRouteReports({
      routeId: "16AK",

      url: "test",

      render: (...args) =>
        updates.push(args),

      request: async () =>
        new Response("", {
          status: 500,
        }),
    });

    await new Promise((resolve) =>
      setImmediate(resolve)
    );

    cancel();

    assert.deepEqual(updates, [
      [[], true],
    ]);
  }
);