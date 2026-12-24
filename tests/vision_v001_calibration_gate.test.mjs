// V001: initial calibration window (0..1500 ms) must not leak outward
// affect_state/model_result/positive action starts.  The first eligible frame
// is the frame AFTER calibration completes.  Runs main ESM and generated
// classic Worker through the real bindDevices + startVision path.
import test from "node:test";
import assert from "node:assert/strict";

import { installEnv, createDeviceRunner } from "./vision_b008_harness.mjs";

const HOT = { jawOpen: 0.95, eyeWideLeft: 0.9, eyeWideRight: 0.9 };

for (const mode of ["main", "worker"]) {
  test(`V001 ${mode}: 15 hot frames during 0..1400ms emit no outward emotion/model/motion`, async () => {
    const env = installEnv();
    try {
      for (let run = 0; run < 10; run += 1) {
        const r = createDeviceRunner(env, { mode });
        await r.enable();
        assert.equal(r.devices.cameraState(), "on", `${mode} run ${run}: camera on`);
        for (let t = 0; t <= 1400; t += 100) await r.feed(t, { values: HOT });

        const early = r.sent.filter((m) => m.t_ms < 1500);
        assert.equal(early.filter((m) => m.event === "affect_state").length, 0,
          `${mode} run ${run}: affect_state leaked during calibration: ${JSON.stringify(early)}`);
        assert.equal(early.filter((m) => m.event === "model_result").length, 0,
          `${mode} run ${run}: model_result leaked during calibration`);
        assert.equal(early.filter((m) =>
          (m.event === "mouth_motion" || m.event === "head_turn") && m.phase === "start").length, 0,
          `${mode} run ${run}: positive action start leaked during calibration`);
        assert.equal(r.states.filter((s) => s.at < 1500).length, 0,
          `${mode} run ${run}: onEmotion leaked during calibration`);
        assert.equal(r.calEvents.length, 0, `${mode} run ${run}: calibration not finished before 1500`);

        // The frame that COMPLETES calibration is still not eligible.
        await r.feed(1500, { values: HOT });
        assert.equal(r.calEvents.length, 1, `${mode} run ${run}: calibration completes at 1500`);
        assert.equal(r.calEvents[0].t, 1500);
        assert.equal(r.sent.filter((m) => m.t_ms <= 1500 && m.event === "affect_state").length, 0,
          `${mode} run ${run}: calibration-complete frame must not emit affect_state`);

        // The next valid frame is eligible and proves the chain still works.
        await r.feed(1600, { values: HOT });
        const good = r.sent.filter((m) => m.event === "affect_state" && m.t_ms === 1600);
        assert.equal(good.length, 1, `${mode} run ${run}: next eligible frame emits affect_state`);
        assert.equal(good[0].quality, "good");
        assert.equal(good[0].affect.source, "blendshape-au-v2");
        assert.ok(r.states.some((s) => s.t_ms === 1600), `${mode} run ${run}: onEmotion resumes`);
        assert.ok(good[0].seq > 0, "outward vision sequence continues");
        r.dispose();
      }
    } finally {
      env.restore();
    }
  });
}
