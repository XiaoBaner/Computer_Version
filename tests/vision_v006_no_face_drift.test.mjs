// V006: sustained no-face frames must not count as framing drift.  The old
// code triggered recalibration at 2400 ms and swallowed the 3100 ms unavailable
// observation.  A real face-present brightness drift remains a positive control.
import test from "node:test";
import assert from "node:assert/strict";

import { createPipeline } from "../vision/runtime/pipeline.js";
import { makeFace } from "./vision_b008_harness.mjs";

const REST = { jawOpen: 0.01 };

function feedFrame(pipeline, t, { face = makeFace(), values = REST, light = 130 } = {}) {
  const blendshapes = face
    ? [{ categories: Object.entries(values).map(([categoryName, score]) => ({ categoryName, score })) }]
    : [];
  return pipeline.feed({ t_ms: t, landmarks: face, blendshapes, brightness: face ? light : null });
}

test("V006: last face at 1900ms, no-face 2000..5300 -> unavailable at 3100ms, zero recalibration", () => {
  for (let run = 0; run < 10; run += 1) {
    const observations = [];
    const stale = [];
    const calibrations = [];
    const pipeline = createPipeline({
      calibrateMs: 1500,
      driftFrames: 5,
      onObservation: (observation) => observations.push(observation),
      onCalibration: (result) => calibrations.push(result),
      onCalibrationStale: (reasons) => stale.push(reasons),
    });
    for (let t = 0; t <= 1500; t += 100) feedFrame(pipeline, t);
    assert.equal(calibrations.length, 1, `run ${run}: initial calibration finished at 1500`);
    for (let t = 1600; t <= 1900; t += 100) feedFrame(pipeline, t);

    const driftDuringFaceLoss = [];
    for (let t = 2000; t <= 5300; t += 100) {
      feedFrame(pipeline, t, { face: null });
      driftDuringFaceLoss.push({
        t,
        streak: pipeline.lastFrame?.driftStreak ?? null,
        calibrating: pipeline.calibrating,
      });
    }
    const unavailable = observations.filter((o) => o.event === "unavailable" || o.quality === "unavailable");
    assert.equal(stale.length, 0, `run ${run}: no-face frames must not trigger drift: ${JSON.stringify(stale)}`);
    assert.equal(calibrations.length, 1, `run ${run}: no recalibration during face loss`);
    assert.equal(pipeline.calibrating, false, `run ${run}: calibration must remain complete`);
    assert.deepEqual(unavailable.map((o) => o.t_ms), [3100],
      `run ${run}: first unavailable exactly at 1900+1200ms, not 2400/5300: ${JSON.stringify(observations)}`);
    assert.equal(unavailable[0].confidence, 0);
    assert.equal(unavailable[0].quality, "unavailable");
    assert.equal(driftDuringFaceLoss.filter((x) => x.streak !== 0).length, 0,
      `run ${run}: drift streak must reset to 0 on every no-face frame: ${JSON.stringify(driftDuringFaceLoss.filter((x) => x.streak !== 0))}`);
    assert.equal(pipeline.lastFrame?.face, false, `run ${run}: last frame snapshot exposes face=false`);
    assert.equal(pipeline.lastFrame?.quality, "unavailable");
    assert.equal(pipeline.lastFrame?.driftStreak, 0);
  }
});

test("V006 control: five real face frames with lighting drift still trigger one recalibration and block that frame", () => {
  for (let run = 0; run < 10; run += 1) {
    const observations = [];
    const stale = [];
    const calibrations = [];
    const pipeline = createPipeline({
      calibrateMs: 1500,
      driftFrames: 5,
      onObservation: (observation) => observations.push(observation),
      onCalibration: (result) => calibrations.push(result),
      onCalibrationStale: (reasons) => stale.push(reasons),
    });
    for (let t = 0; t <= 1500; t += 100) feedFrame(pipeline, t);
    for (let t = 1600; t <= 1900; t += 100) feedFrame(pipeline, t, { light: 70 });
    // The first four dark frames accumulate the streak; the fifth triggers.
    assert.equal(stale.length, 0, `run ${run}: drift must need 5 consecutive face frames`);
    const triggerFrame = feedFrame(pipeline, 2000, { light: 70, values: { jawOpen: 0.95 } });
    assert.equal(stale.length, 1, `run ${run}: recalibration triggered at 2000`);
    assert.deepEqual(stale[0], ["lighting_changed"]);
    // V009：重校触发帧只允许发一条协议 unavailable 撤销，不产任何肯定观察。
    assert.equal(triggerFrame?.event, "unavailable", `run ${run}: triggering frame is a revoke only`);
    assert.equal(triggerFrame?.quality, "unavailable");
    assert.equal(triggerFrame?.confidence, 0);
    assert.deepEqual(triggerFrame?.reasons, ["recalibration", "lighting_changed"]);
    const outwardAtTrigger = observations.filter((o) => o.t_ms === 2000);
    assert.deepEqual(outwardAtTrigger.map((o) => o.event), ["unavailable"],
      `run ${run}: only the protocol revoke leaves the recalibration frame`);
    assert.equal(outwardAtTrigger.some((o) => o.quality === "good"), false);
    assert.equal(outwardAtTrigger.some((o) => (o.events ?? []).length > 0), false,
      `run ${run}: revocation carries no affirmative events`);
    assert.equal(pipeline.calibrating, true, `run ${run}: new calibration is active`);
    assert.equal(pipeline.lastFrame?.eligible, false);
    assert.equal(pipeline.lastFrame?.calibrating, true);
    assert.equal(pipeline.lastFrame?.stale, true);
    assert.deepEqual(pipeline.lastFrame?.staleReasons, ["lighting_changed"]);
    // Recalibration needs another 1500ms window; completion frame stays blocked,
    // and the following valid frame is eligible again.
    for (let t = 2100; t <= 3600; t += 100) feedFrame(pipeline, t, { light: 70 });
    assert.equal(calibrations.length, 2, `run ${run}: second calibration completed`);
    assert.equal(pipeline.calibrating, false);
    feedFrame(pipeline, 3700, { light: 70 });
    assert.equal(pipeline.lastFrame?.eligible, true, `run ${run}: next valid frame eligible after recalibration`);
  }
});
