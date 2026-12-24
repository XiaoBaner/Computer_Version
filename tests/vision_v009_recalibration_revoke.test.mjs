// V009: after a valid baseline and an adopted high-arousal suggestion, five
// consecutive face frames with sustained lighting drift trigger exactly one
// recalibration.  The triggering frame revokes the old suggestion immediately
// with a protocol unavailable (no waiting for the new baseline), emits no
// affirmative observation, and stays blocked until recalibration completes.
// Main ESM and the generated classic Worker must match field-for-field.
import test from "node:test";
import assert from "node:assert/strict";

import { installEnv, createDeviceRunner, makeFace } from "./vision_b008_harness.mjs";

const REST = { jawOpen: 0.01 };
const HOT = { jawOpen: 0.95, eyeWideLeft: 0.9, eyeWideRight: 0.9 };

for (const mode of ["main", "worker"]) {
  test(`V009 ${mode}: five drifting face frames -> one recalibration, immediate revoke, zero affirmative during recalibration`, async () => {
    const env = installEnv();
    try {
      for (let run = 0; run < 10; run += 1) {
        const r = createDeviceRunner(env, { mode });
        await r.enable();
        for (let t = 0; t <= 1500; t += 100) await r.feed(t, { values: REST, light: 130, face: makeFace() });
        assert.deepEqual(r.calEvents.map((e) => e.t), [1500], `run ${run}: initial calibration at 1500`);
        await r.feed(1600, { values: HOT, light: 130, face: makeFace() });
        for (let t = 1700; t <= 2000; t += 100) await r.feed(t, { values: HOT, light: 70, face: makeFace() });
        assert.equal(r.staleEvents.length, 0, `run ${run}: four drifting frames do not trigger recalibration`);
        const before = r.sent.filter((m) => m.event === "affect_state" && m.quality === "good");
        assert.ok(before.length >= 4, `run ${run}: valid good suggestion existed: ${JSON.stringify(r.sent)}`);
        assert.ok(before.some((m) => m.affect.arousal >= 0.65 && m.confidence >= 0.4),
          `run ${run}: good suggestion was adoptable before drift`);
        const lastGoodSeq = Math.max(...before.map((m) => m.seq));

        await r.feed(2100, { values: HOT, light: 70, face: makeFace() });
        assert.equal(r.staleEvents.length, 1, `run ${run}: one recalibration at 2100`);
        assert.equal(r.staleEvents[0].t, 2100);
        assert.deepEqual([...r.staleEvents[0].reasons], ["lighting_changed"],
          `run ${run}: drift reason`);
        assert.deepEqual(r.calEvents.map((e) => e.t), [1500],
          `run ${run}: new baseline not ready yet, old suggestion must revoke immediately`);
        const trigger = r.debugs.filter((d) => d.t_ms === 2100).at(-1);
        assert.equal(trigger.stale, true, `run ${run}: trigger snapshot stale`);
        assert.equal(trigger.eligible, false, `run ${run}: trigger snapshot not eligible`);
        assert.equal(trigger.calibrating, true, `run ${run}: trigger snapshot recalibrating`);
        assert.deepEqual([...trigger.staleReasons], ["lighting_changed"], `run ${run}: drift reason on snapshot`);
        assert.equal(trigger.frameSeq, 22);
        assert.equal(trigger.cameraEpoch, 1);

        const atTrigger = r.sent.filter((m) => m.t_ms === 2100);
        assert.deepEqual(atTrigger.map((m) => [m.event, m.quality, m.confidence]), [
          ["unavailable", "unavailable", 0],
        ], `run ${run}: only protocol revoke leaves trigger frame: ${JSON.stringify(atTrigger)}`);
        assert.ok(atTrigger[0].seq > lastGoodSeq, `run ${run}: revoke seq follows old suggestion`);
        assert.equal(atTrigger[0].events, undefined, `run ${run}: no fabricated end events`);
        assert.equal(atTrigger[0].affect, undefined, `run ${run}: no affect on revoke`);
        assert.equal(atTrigger[0].reasons, undefined, `run ${run}: drift reasons remain local evidence`);
        assert.equal(r.states.some((s) => s.t_ms === 2100), false, `run ${run}: no state during trigger frame`);

        for (let t = 2200; t <= 3700; t += 100) await r.feed(t, { values: HOT, light: 70, face: makeFace() });
        assert.deepEqual(r.calEvents.map((e) => e.t), [1500, 3700],
          `run ${run}: recalibration completes at 3700`);
        assert.equal(r.staleEvents.length, 1, `run ${run}: recalibration triggered exactly once`);
        const during = r.sent.filter((m) => m.t_ms > 2100 && m.t_ms <= 3700);
        assert.deepEqual(during, [], `run ${run}: zero outward frames while recalibrating: ${JSON.stringify(during)}`);
        assert.equal(r.sent.some((m) => m.t_ms > 2100 && m.t_ms <= 3700 && m.quality === "good"), false);
        const completing = r.debugs.filter((d) => d.t_ms === 3700).at(-1);
        assert.equal(completing.eligible, false, `run ${run}: completion frame remains blocked`);
        assert.equal(completing.calibrating, true);
        assert.equal(completing.stale, false);

        await r.feed(3800, { values: HOT, light: 70, face: makeFace() });
        const recovered = r.debugs.filter((d) => d.t_ms === 3800).at(-1);
        assert.equal(recovered.eligible, true, `run ${run}: next frame after recalibration is eligible`);
        assert.equal(recovered.calibrating, false);
        assert.equal(recovered.stale, false);
        const after = r.sent.filter((m) => m.t_ms === 3800);
        assert.ok(after.some((m) => m.event === "affect_state" && m.quality === "good"),
          `run ${run}: new evidence resumes only after recalibration: ${JSON.stringify(after)}`);
        assert.equal(after.some((m) => m.event === "unavailable"), false);
        assert.equal(r.errors.length, 0, `run ${run}: no runtime errors: ${JSON.stringify(r.errors)}`);
        r.dispose();
      }
    } finally {
      env.restore();
    }
  });
}
