// V022: the real bindDevices camera-close path emits exactly one protocol
// revocation frame (event unavailable / quality unavailable / confidence 0)
// at the page monotonic t_ms and stops emitting; reopening continues with a
// later t_ms and strictly larger seq so the server accepts the new run.
import test from "node:test";
import assert from "node:assert/strict";

import { installEnv, createDeviceRunner, makeFace } from "./vision_b008_harness.mjs";

const REST = { jawOpen: 0.01 };
const HOT = { jawOpen: 0.95, eyeWideLeft: 0.9, eyeWideRight: 0.9 };

test("V022 real camera close emits one unavailable revocation and reopen continues sequence", async () => {
  for (let run = 0; run < 5; run += 1) {
    const env = installEnv();
    try {
      const r = createDeviceRunner(env, { mode: "main" });
      try {
        await r.enable();
        assert.equal(r.devices.cameraState(), "on", `run ${run}: camera did not start`);
        for (let t = 0; t <= 1500; t += 100) {
          await r.feed(t, { values: REST, light: 130, face: makeFace() });
        }
        await r.feed(1600, { values: HOT, light: 130, face: makeFace() });
        await r.feed(1700, { values: HOT, light: 130, face: makeFace() });
        const goodBefore = r.sent.filter((m) => m.event === "affect_state" && m.quality === "good");
        assert.ok(goodBefore.length >= 1, `run ${run}: no good affect_state before close`);

        const beforeClose = r.sent.length;
        env.state.now = 1800;
        await r.devices.disableCamera();
        const closed = r.sent.slice(beforeClose);
        assert.equal(closed.length, 1, `run ${run}: close must emit one frame: ${JSON.stringify(closed)}`);
        const revoke = closed[0];
        assert.equal(revoke.type, "vision.event");
        assert.equal(revoke.event, "unavailable");
        assert.equal(revoke.quality, "unavailable");
        assert.equal(revoke.confidence, 0);
        assert.equal(revoke.t_ms, 1800);
        assert.equal(revoke.seq, r.sent[beforeClose - 1].seq + 1);
        assert.equal(revoke.affect, undefined, "revoke must not carry affect");
        assert.equal(r.devices.cameraState(), "off");
        assert.equal(r.camera.checked, false);

        // A queued/late callback after close cannot reopen the outbound stream.
        const afterClose = r.sent.length;
        await r.feed(1900, { values: HOT, light: 130, face: makeFace() });
        assert.equal(r.sent.length, afterClose, `run ${run}: closed camera emitted again`);

        // Reopen: new t_ms and seq above the revocation are accepted by the
        // server's revoked_ms/seq guards and reach the live expression path.
        await r.enable();
        assert.equal(r.devices.cameraState(), "on", `run ${run}: camera did not reopen`);
        for (let t = 2000; t <= 3500; t += 100) {
          await r.feed(t, { values: REST, light: 130, face: makeFace() });
        }
        await r.feed(3600, { values: HOT, light: 130, face: makeFace() });
        await r.feed(3700, { values: HOT, light: 130, face: makeFace() });
        const reopened = r.sent.slice(afterClose).filter(
          (m) => m.t_ms > revoke.t_ms && m.seq > revoke.seq && m.event === "affect_state" && m.quality === "good");
        assert.ok(reopened.length >= 1, `run ${run}: reopened run emitted no good affect_state`);

        const beforeSecond = r.sent.length;
        env.state.now = 3800;
        await r.devices.disableCamera();
        const second = r.sent.slice(beforeSecond);
        assert.equal(second.length, 1, `run ${run}: second close must emit one frame: ${JSON.stringify(second)}`);
        assert.equal(second[0].event, "unavailable");
        assert.equal(second[0].quality, "unavailable");
        assert.equal(second[0].t_ms, 3800);
        assert.ok(second[0].t_ms > revoke.t_ms && second[0].seq > revoke.seq);
        assert.equal(r.devices.cameraState(), "off");
      } finally {
        r.dispose();
      }
    } finally {
      env.restore();
    }
  }
});
