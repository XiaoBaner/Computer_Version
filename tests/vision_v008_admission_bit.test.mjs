// V008: frame-level admission bit.  Initial calibration samples a complete
// 100 ms cadence (16 samples at 0..1500 ms); the frame that COMPLETES
// calibration and the first eligible frame afterwards are checked separately.
// The completion frame carries zero affirmative events; only the next valid
// frame may deliver new evidence.  Both main ESM and the generated Worker
// expose the same per-frame snapshot fields.
import test from "node:test";
import assert from "node:assert/strict";

import { installEnv, createDeviceRunner, makeFace } from "./vision_b008_harness.mjs";

const REST = { jawOpen: 0.01 };
const HOT = { jawOpen: 0.95, eyeWideLeft: 0.9, eyeWideRight: 0.9 };

for (const mode of ["main", "worker"]) {
  test(`V008 ${mode}: calibration completion frame has eligible=false and zero affirmative events; next frame is eligible`, async () => {
    const env = installEnv();
    try {
      for (let run = 0; run < 10; run += 1) {
        const r = createDeviceRunner(env, { mode });
        await r.enable();
        assert.equal(r.cameraState?.() ?? r.devices.cameraState(), "on");
        assert.equal(r.starts.length, 1, `run ${run}: one camera start`);
        assert.equal(r.starts[0].epoch, 1, `run ${run}: devices passes generation 1`);

        for (let t = 0; t <= 1400; t += 100) {
          await r.feed(t, { values: REST, light: 130, face: makeFace() });
          const snapshot = r.debugs[r.debugs.length - 1];
          assert.equal(snapshot.t_ms, t, `run ${run}: snapshot timestamp ${t}`);
          assert.equal(snapshot.frameSeq, t / 100 + 1, `run ${run}: frame sequence counts every sample`);
          assert.equal(snapshot.cameraEpoch, 1, `run ${run}: snapshot carries camera generation`);
          assert.equal(snapshot.calibrating, true, `run ${run}: ${t} still calibrating`);
          assert.equal(snapshot.eligible, false, `run ${run}: ${t} not admitted`);
          assert.equal(snapshot.stale, false, `run ${run}: ${t} not stale`);
        }
        assert.equal(r.calEvents.length, 0, `run ${run}: calibration not done before 1500`);
        assert.equal(r.states.filter((s) => s.at <= 1400).length, 0, `run ${run}: no emotion state during calibration`);
        assert.equal(r.sent.filter((m) => m.t_ms <= 1400).length, 0,
          `run ${run}: no outward frame during calibration: ${JSON.stringify(r.sent)}`);

        await r.feed(1500, { values: HOT, light: 130, face: makeFace() });
        assert.equal(r.calEvents.length, 1, `run ${run}: calibration completes on the 1500ms frame`);
        assert.equal(r.calEvents[0].t, 1500);
        assert.equal(r.calEvents[0].result.frames, 16,
          `run ${run}: complete 100ms samples 0..1500 = 16: ${JSON.stringify(r.calEvents[0].result)}`);
        assert.equal(r.calEvents[0].result.ok, true, `run ${run}: valid calibration baseline`);
        const completing = r.debugs.filter((d) => d.t_ms === 1500).at(-1);
        assert.equal(completing.calibrating, true, `run ${run}: completing frame still reports calibrating`);
        assert.equal(completing.eligible, false, `run ${run}: completing frame remains blocked`);
        assert.equal(completing.stale, false, `run ${run}: completing frame is not stale`);
        assert.equal(completing.frameSeq, 16);
        assert.equal(r.sent.filter((m) => m.t_ms <= 1500).length, 0,
          `run ${run}: completing frame emits zero affirmative frames: ${JSON.stringify(r.sent)}`);
        assert.equal(r.states.filter((s) => s.t_ms <= 1500).length, 0,
          `run ${run}: completing frame emits no emotion state`);
        assert.equal(r.sent.some((m) => m.t_ms <= 1500 && m.event === "affect_state"), false);
        assert.equal(r.sent.some((m) => m.t_ms <= 1500 && m.event === "model_result"), false);
        assert.equal(r.sent.some((m) => m.t_ms <= 1500 &&
          (m.event === "mouth_motion" || m.event === "head_turn") && m.phase === "start"), false);

        await r.feed(1600, { values: HOT, light: 130, face: makeFace() });
        const firstEligible = r.debugs.filter((d) => d.t_ms === 1600).at(-1);
        assert.equal(firstEligible.calibrating, false, `run ${run}: 1600 calibration finished`);
        assert.equal(firstEligible.eligible, true, `run ${run}: 1600 admitted`);
        assert.equal(firstEligible.stale, false);
        assert.equal(firstEligible.frameSeq, 17, `run ${run}: next frame sequence`);
        assert.equal(firstEligible.cameraEpoch, 1);
        const good = r.sent.filter((m) => m.t_ms === 1600 && m.event === "affect_state");
        assert.equal(good.length, 1, `run ${run}: first eligible frame delivers affect_state: ${JSON.stringify(r.sent)}`);
        assert.equal(good[0].quality, "good");
        assert.equal(good[0].affect.source, "blendshape-au-v2");
        assert.ok(r.states.some((s) => s.t_ms === 1600), `run ${run}: first eligible frame emits state`);
        assert.equal(r.sent.some((m) => m.t_ms > 1600), false, `run ${run}: no future frames exist`);
        r.dispose();
      }
    } finally {
      env.restore();
    }
  });
}
