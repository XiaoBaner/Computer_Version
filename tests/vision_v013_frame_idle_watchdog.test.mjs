// V013: an independent idle watchdog expires stale vision state strictly after
// expiredMs (1000ms) even when no further frame arrives.  A fake clock/timer
// drives the exact boundary: nothing at 2000ms, one expired at 2001ms, no
// duplicate expiry, and the next frame rebuilds fresh state.
import test from "node:test";
import assert from "node:assert/strict";

import { createPipeline } from "../vision/runtime/pipeline.js";
import { makeFace, makeBlendshapes } from "./vision_b008_harness.mjs";

const REST = { jawOpen: 0.01 };
const SMILE = { mouthSmileLeft: 0.7, mouthSmileRight: 0.7 };

function createFakeClock() {
  let now = 0;
  let nextId = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++nextId;
      timers.set(id, { due: now + Math.max(0, ms), fn, id });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      while (true) {
        const due = [...timers.values()].filter((t) => t.due <= target)
          .sort((a, b) => a.due - b.due || a.id - b.id);
        if (!due.length) break;
        const timer = due[0];
        timers.delete(timer.id);
        now = Math.max(now, timer.due);
        timer.fn();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

function feedFrame(pipeline, t, { face = true, values = REST, light = 130 } = {}) {
  const landmarks = face ? makeFace() : null;
  const blendshapes = face ? makeBlendshapes(values) : [];
  return pipeline.feed({ t_ms: t, landmarks, blendshapes, brightness: face ? light : null });
}

function makeWatchPipeline(clock) {
  const observations = [];
  const debugs = [];
  const pipeline = createPipeline({
    calibrateMs: 0,
    expiredMs: 1000,
    now: clock.now,
    setTimeout: clock.setTimeout.bind(clock),
    clearTimeout: clock.clearTimeout.bind(clock),
    onObservation: (observation) => observations.push(observation),
    onDebug: (snapshot, observation) => debugs.push({ snapshot, observation }),
  });
  return { pipeline, observations, debugs };
}

function expiredEvents(observations) {
  return observations.filter((item) => item.event === "unavailable"
    && Array.isArray(item.reasons) && item.reasons.includes("expired"));
}

for (let run = 1; run <= 10; run += 1) {
  test(`V013 run ${run}/10: frames to 1000ms, silent 2000ms no expiry, 2001ms one expiry, recovery rebuilds`, () => {
    const clock = createFakeClock();
    const { pipeline, observations, debugs } = makeWatchPipeline(clock);
    try {
      // Frames at 0..1000ms with the clock aligned to each frame's t_ms. The
      // last frame carries a visible expression so expiry must revoke live state.
      for (let t = 0; t <= 1000; t += 100) {
        if (t > 0) clock.advance(100);
        feedFrame(pipeline, t, { values: t === 1000 ? SMILE : REST });
      }
      assert.equal(clock.now(), 1000, "clock is 1000 when last frame t_ms=1000 is fed");
      clock.advance(1000);
      assert.equal(clock.now(), 2000);
      assert.equal(expiredEvents(observations).length, 0,
        "strictly greater than 1000ms: no expiry at 2000ms");
      assert.notEqual(pipeline.debug()?.unavailableReason, "expired");

      clock.advance(1);
      assert.equal(clock.now(), 2001);
      const expired = expiredEvents(observations);
      assert.equal(expired.length, 1, "exactly one expired event at 2001ms");
      assert.deepEqual(expired[0], {
        t_ms: 2001,
        event: "unavailable",
        quality: "unavailable",
        confidence: 0,
        reasons: ["expired"],
      });
      assert.equal(pipeline.lastFrame?.unavailableReason, "expired");
      assert.equal(pipeline.lastFrame?.quality, "unavailable");
      assert.equal(pipeline.lastFrame?.face, false);
      assert.equal(pipeline.lastFrame?.eligible, false);
      const debugAtExpiry = debugs.filter((d) => d.observation === expired[0]);
      assert.equal(debugAtExpiry.length, 1, "debug snapshot delivered once with the expired observation");
      assert.equal(debugAtExpiry[0].snapshot.unavailableReason, "expired");

      // No more frames: advancing the clock must not emit repeated expiry.
      clock.advance(5000);
      assert.equal(expiredEvents(observations).length, 1, "expiry fires only once per outage");
      // Late model_result from the pre-outage frame is rejected after expiry.
      const oldSeq = pipeline.lastFrame.frameSeq;
      assert.equal(pipeline.pushModelResult({
        frameSeq: oldSeq,
        cameraEpoch: pipeline.cameraEpoch,
        labels: [{ label_id: "happiness", score: 0.9 }],
        model_version: "late-after-expired",
        quality: "good",
        confidence: 0.9,
        t_ms: 2001,
      }), null, "late model result cannot revive expired frame");

      // Recovery: next frames after expiry rebuild state without a second expired.
      clock.advance(100);
      const recoveryT = clock.now();
      const beforeRecovery = observations.length;
      feedFrame(pipeline, recoveryT, { values: { jawOpen: 0.7 } });
      assert.equal(expiredEvents(observations).length, 1, "recovery frame must not duplicate expired");
      assert.equal(pipeline.debug().face, true, "face state rebuilt after recovery");
      assert.equal(pipeline.debug().quality, "good");
      for (const delta of [20, 40]) {
        feedFrame(pipeline, recoveryT + delta, { values: { jawOpen: 0.7 } });
      }
      assert.equal(expiredEvents(observations).length, 1);
      assert.ok(observations.slice(beforeRecovery).some((item) => item.event !== "unavailable"
        && item.t_ms >= recoveryT), "recovered frames deliver fresh observations");
      assert.equal(pipeline.debug().face, true);
    } finally {
      pipeline.reset();
    }
  });
}

test("V013 negative control: fresh frames re-arm the watchdog, calibration never emits outward expiry", () => {
  const clock = createFakeClock();
  const { pipeline, observations } = makeWatchPipeline(clock);
  try {
    feedFrame(pipeline, 0);
    clock.advance(900);
    feedFrame(pipeline, 900); // keeps the stream alive before 1000ms
    clock.advance(1000);
    assert.equal(expiredEvents(observations).length, 0, "new frame reset the deadline");
    clock.advance(101);
    assert.equal(expiredEvents(observations).length, 1, "expires after 1001ms from the newest frame");
    assert.equal(expiredEvents(observations)[0].t_ms, 1901);
  } finally {
    pipeline.reset();
  }

  const calClock = createFakeClock();
  const calibrated = makeWatchPipeline(calClock);
  // Calibration window: frames 0..160ms (6 frames) do not finish 1500ms calibration.
  const calibration = createPipeline({
    calibrateMs: 1500,
    expiredMs: 1000,
    now: calClock.now,
    setTimeout: calClock.setTimeout.bind(calClock),
    clearTimeout: calClock.clearTimeout.bind(calClock),
    onObservation: (observation) => calibrated.observations.push(observation),
  });
  try {
    for (let i = 0; i < 6; i += 1) {
      feedFrame(calibration, i * 32);
      calClock.advance(32);
    }
    calClock.advance(5000);
    assert.equal(calibrated.observations.length, 0,
      "calibration in progress never emits outward expired/unavailable");
  } finally {
    calibration.reset();
  }
});
