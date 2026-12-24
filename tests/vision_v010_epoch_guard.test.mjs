// V010: an async model result started in the previous cameraEpoch must never
// be accepted into the new session.  Reopen, permission revoke, disconnect and
// device switch are exercised at the pipeline, runtime-wiring and device layers:
// stale frames deliver 0 observations, counters do not advance, capture does
// not resume on stale callbacks, and valid new-epoch results still land.
import test from "node:test";
import assert from "node:assert/strict";

import { createPipeline } from "../vision/runtime/pipeline.js";
import { createEmotionTracker } from "../vision/runtime/emotion.js";
import {
  installEnv, createDeviceRunner, makeFace, makeBlendshapes,
} from "./vision_b008_harness.mjs";

const REST = { jawOpen: 0.01 };
const AFFECT = { valence: 0.2, arousal: 0.82, confidence: 0.6, source: "blendshape-au-v2" };

function feedFrame(pipeline, t, { face = makeFace(), values = REST, light = 130 } = {}) {
  const blendshapes = face ? makeBlendshapes(values) : [];
  return pipeline.feed({
    t_ms: t,
    landmarks: face,
    blendshapes,
    brightness: face ? light : null,
  });
}

function payloadFor({ frameSeq, cameraEpoch, marker, t_ms = 5000 }) {
  return {
    t_ms,
    frameSeq,
    ...(cameraEpoch === undefined ? {} : { cameraEpoch }),
    labels: [{ label_id: "happiness", score: 0.9 }],
    model_version: marker,
    quality: "good",
    confidence: 0.9,
  };
}

function makePipeline() {
  const observed = [];
  const pipeline = createPipeline({
    calibrateMs: 0,
    cameraEpoch: 1,
    driftFrames: 5,
    onObservation: (observation) => observed.push(observation),
  });
  return { pipeline, observed };
}

function assertRejected(pipeline, observed, payload, label) {
  const before = pipeline.counters;
  const observationsBefore = observed.length;
  const result = pipeline.pushModelResult(payload);
  assert.equal(result, null, `${label}: stale payload must be rejected`);
  assert.deepEqual(pipeline.counters, before, `${label}: counters must not advance`);
  assert.equal(observed.length, observationsBefore, `${label}: nothing delivered`);
  assert.equal(observed.some((item) => item.model_version === payload.model_version), false,
    `${label}: stale marker was not delivered`);
}

function assertAccepted(pipeline, observed, payload, label) {
  const before = pipeline.counters;
  const result = pipeline.pushModelResult(payload);
  assert.ok(result, `${label}: valid payload must be accepted`);
  assert.equal(result.event, "model_result");
  assert.equal(result.model_version, payload.model_version);
  assert.deepEqual(pipeline.counters, {
    ...before,
    accepted: before.accepted + 1,
    adopted: before.adopted + 1,
    delivered: before.delivered + 1,
  }, `${label}: accepted/adopted/delivered advance once`);
  assert.equal(observed.at(-1).model_version, payload.model_version);
}

test("V010 pipeline reopen: setCameraEpoch invalidates old frame seq/epoch while new epoch still delivers", () => {
  for (let run = 0; run < 5; run += 1) {
    const { pipeline, observed } = makePipeline();
    feedFrame(pipeline, 0);
    assert.equal(pipeline.lastFrame.frameSeq, 1);
    assert.equal(pipeline.lastFrame.cameraEpoch, 1);
    pipeline.setCameraEpoch(2);
    feedFrame(pipeline, 100, { values: { jawOpen: 0.4 } });
    assert.equal(pipeline.lastFrame.frameSeq, 2);
    assert.equal(pipeline.lastFrame.cameraEpoch, 2);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 1, cameraEpoch: 1, marker: "stale-reopen" }), `run ${run} old epoch+seq`);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 1, cameraEpoch: undefined, marker: "stale-reopen-noepoch" }), `run ${run} old seq without epoch`);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 1, cameraEpoch: 2, marker: "stale-reopen-forged" }), `run ${run} forged current epoch with old seq`);
    assertAccepted(pipeline, observed, payloadFor({ frameSeq: 2, cameraEpoch: 2, marker: "valid-reopen", t_ms: 100 }), `run ${run} valid`);
  }
});

test("V010 pipeline revoke/reset: late results without a live admitted frame are rejected", () => {
  for (let run = 0; run < 5; run += 1) {
    const { pipeline, observed } = makePipeline();
    feedFrame(pipeline, 0);
    pipeline.reset();
    assert.equal(pipeline.lastFrame, null);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 1, cameraEpoch: 1, marker: "stale-revoke" }), `run ${run} old frame after reset`);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: undefined, cameraEpoch: undefined, marker: "stale-revoke-plain" }), `run ${run} unframed after reset`);
    feedFrame(pipeline, 100);
    assert.equal(pipeline.lastFrame.frameSeq, 2);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 1, cameraEpoch: 1, marker: "stale-revoke-oldseq" }), `run ${run} cleared old frame`);
    assertAccepted(pipeline, observed, payloadFor({ frameSeq: 2, cameraEpoch: 1, marker: "valid-revoke", t_ms: 100 }), `run ${run} valid after reset`);
  }
});

test("V010 pipeline disconnect: low/unavailable origin frames stay rejected even after a newer good frame", () => {
  for (let run = 0; run < 5; run += 1) {
    const { pipeline, observed } = makePipeline();
    feedFrame(pipeline, 0);
    pipeline.setCameraEpoch(2);
    feedFrame(pipeline, 100, { light: 10 });
    assert.equal(pipeline.lastFrame.frameSeq, 2);
    assert.equal(pipeline.lastFrame.quality, "low");
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 1, cameraEpoch: 1, marker: "stale-disconnect-old" }), `run ${run} old epoch`);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 2, cameraEpoch: 2, marker: "stale-disconnect-low" }), `run ${run} low current frame`);
    feedFrame(pipeline, 200, { face: null, values: null });
    assert.equal(pipeline.lastFrame.frameSeq, 3);
    assert.equal(pipeline.lastFrame.face, false);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 3, cameraEpoch: 2, marker: "stale-disconnect-noface" }), `run ${run} no-face current frame`);
    feedFrame(pipeline, 300, { light: 130 });
    assert.equal(pipeline.lastFrame.frameSeq, 4);
    assert.equal(pipeline.lastFrame.quality, "good");
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 2, cameraEpoch: 2, marker: "stale-disconnect-originlow" }), `run ${run} low origin even with newer good frame`);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 3, cameraEpoch: 2, marker: "stale-disconnect-originnoface" }), `run ${run} no-face origin even with newer good frame`);
    assertAccepted(pipeline, observed, payloadFor({ frameSeq: 4, cameraEpoch: 2, marker: "valid-disconnect", t_ms: 300 }), `run ${run} valid`);
  }
});

test("V010 pipeline device switch: old generation results cannot land in the new generation", () => {
  for (let run = 0; run < 5; run += 1) {
    const { pipeline, observed } = makePipeline();
    feedFrame(pipeline, 0);
    pipeline.setCameraEpoch(2);
    feedFrame(pipeline, 100);
    feedFrame(pipeline, 200);
    assert.equal(pipeline.lastFrame.frameSeq, 3);
    assert.equal(pipeline.lastFrame.cameraEpoch, 2);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 1, cameraEpoch: 1, marker: "stale-switch-old" }), `run ${run} old generation`);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 1, cameraEpoch: undefined, marker: "stale-switch-noepoch" }), `run ${run} old seq no epoch`);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 1, cameraEpoch: 2, marker: "stale-switch-mixed" }), `run ${run} mixed epoch/seq`);
    assertRejected(pipeline, observed, payloadFor({ frameSeq: 2, cameraEpoch: 1, marker: "stale-switch-mixed2" }), `run ${run} new seq old epoch`);
    assertAccepted(pipeline, observed, payloadFor({ frameSeq: 3, cameraEpoch: 2, marker: "valid-switch", t_ms: 200 }), `run ${run} valid new generation`);
  }
});

test("V010 wiring: late async classifier label carries its origin frame identity and is rejected after epoch switch", async () => {
  for (let run = 0; run < 5; run += 1) {
    const requests = [];
    const classifier = {
      modelVersion: "test-async-v1",
      labelIds: ["neutral", "happiness", "sadness"],
      predict(input) {
        return new Promise((resolve) => { requests.push({ resolve, input }); });
      },
    };
    const tracker = createEmotionTracker({ classifier, intervalMs: 0, stateIntervalMs: 0 });
    const observed = [];
    const pipeline = createPipeline({
      calibrateMs: 0,
      cameraEpoch: 1,
      onObservation: (observation) => observed.push(observation),
    });
    const pushLikeRuntime = (model, snapshot) => {
      if (!model || model.emit_model_result !== true || model.labels.length === 0) return null;
      return pipeline.pushModelResult({
        ...model,
        quality: snapshot.quality,
        frameSeq: model.origin_frame_seq !== undefined ? model.origin_frame_seq : snapshot.frameSeq,
        cameraEpoch: model.origin_camera_epoch !== undefined ? model.origin_camera_epoch : snapshot.cameraEpoch,
      });
    };
    const frame = (t) => {
      feedFrame(pipeline, t);
      return pipeline.lastFrame;
    };

    let snapshot = frame(0);
    assert.equal(snapshot.frameSeq, 1);
    assert.equal(snapshot.cameraEpoch, 1);
    let model = tracker.update(makeBlendshapes(REST), 0, "good", {
      frameSeq: snapshot.frameSeq, cameraEpoch: snapshot.cameraEpoch,
    });
    pushLikeRuntime(model, snapshot);
    assert.equal(requests.length, 1, `run ${run}: first async request started in epoch 1`);

    pipeline.setCameraEpoch(2);
    snapshot = frame(100);
    assert.equal(snapshot.frameSeq, 2);
    assert.equal(snapshot.cameraEpoch, 2);
    // New epoch frame arrives before the previous generation's classifier resolves.
    model = tracker.update(makeBlendshapes(REST), 100, "good", {
      frameSeq: snapshot.frameSeq, cameraEpoch: snapshot.cameraEpoch,
    });
    pushLikeRuntime(model, snapshot);

    // Old promise resolves late: its label may only carry the ORIGINAL frame identity.
    requests[0].resolve([{ label_id: "happiness", score: 0.95 }]);
    await Promise.resolve();
    await Promise.resolve();
    snapshot = frame(200);
    assert.equal(snapshot.frameSeq, 3);
    assert.equal(snapshot.cameraEpoch, 2);
    model = tracker.update(makeBlendshapes(REST), 200, "good", {
      frameSeq: snapshot.frameSeq, cameraEpoch: snapshot.cameraEpoch,
    });
    assert.equal(model.origin_frame_seq, 1, `run ${run}: late label remembers origin frame`);
    assert.equal(model.origin_camera_epoch, 1, `run ${run}: late label remembers origin epoch`);
    const staleResult = pushLikeRuntime(model, snapshot);
    assert.equal(staleResult, null, `run ${run}: old-generation late label must not land`);
    assert.equal(observed.some((o) => o.event === "model_result" && o.model_version === "test-async-v1"), false);
    assert.equal(pipeline.counters.adopted, 0);

    // A request that actually belongs to epoch 2 resolves normally and lands.
    snapshot = frame(300);
    assert.equal(snapshot.frameSeq, 4);
    model = tracker.update(makeBlendshapes(REST), 300, "good", {
      frameSeq: snapshot.frameSeq, cameraEpoch: snapshot.cameraEpoch,
    });
    assert.equal(requests.length, 2, `run ${run}: new epoch started its own async request`);
    requests[1].resolve([{ label_id: "sadness", score: 0.92 }]);
    await Promise.resolve();
    await Promise.resolve();
    snapshot = frame(400);
    assert.equal(snapshot.frameSeq, 5);
    model = tracker.update(makeBlendshapes(REST), 400, "good", {
      frameSeq: snapshot.frameSeq, cameraEpoch: snapshot.cameraEpoch,
    });
    assert.equal(model.origin_frame_seq, 4);
    assert.equal(model.origin_camera_epoch, 2);
    const valid = pushLikeRuntime(model, snapshot);
    assert.ok(valid, `run ${run}: new-epoch late label lands`);
    assert.equal(valid.event, "model_result");
    assert.equal(valid.model_version, "test-async-v1");
    assert.equal(valid.labels[0].label_id, "sadness");
    assert.ok(observed.some((o) => o.event === "model_result" && o.labels.some((l) => l.label_id === "sadness")));
  }
});

function staleModelPayload(t, marker) {
  return {
    t_ms: t,
    event: "model_result",
    quality: "good",
    confidence: 0.9,
    labels: [{ label_id: "happiness", score: 0.9 }],
    model_version: marker,
  };
}

function injectStale(start) {
  start.observe(staleModelPayload(9001, "stale-callback-model"));
  start.reportState({
    t_ms: 9001,
    quality: "good",
    affect: AFFECT,
    events: [],
  });
}

for (const transition of ["reopen", "revoke", "disconnect", "switch"]) {
  test(`V010 devices ${transition}: stale callbacks drop, generation advances, capture state is not resumed by stale signals`, async () => {
    const env = installEnv();
    try {
      for (let run = 0; run < 5; run += 1) {
        const r = createDeviceRunner(env, { mode: "main" });
        try {
          const trackBase = env.tracks.length;
          await r.enable();
          assert.equal(r.starts.length, 1, `${transition} run ${run}: initial start`);
          const first = r.starts[0];
          const firstEpoch = first.epoch;
          assert.ok(Number.isInteger(firstEpoch) && firstEpoch >= 1,
            `${transition} run ${run}: first start carries integer generation`);
          assert.equal(r.devices.cameraEpoch(), firstEpoch);

          if (transition === "reopen") {
            await r.devices.disableCamera();
            assert.equal(first.isCurrent(), false);
            await r.enable();
            assert.equal(r.starts.length, 2, `${transition} run ${run}: reopened`);
            assert.ok(r.starts[1].epoch > firstEpoch, `${transition} run ${run}: generation advanced`);
            assert.equal(r.devices.cameraState(), "on");
          } else if (transition === "revoke") {
            const track = env.tracks[trackBase];
            assert.ok(track, `${transition} run ${run}: initial capture track recorded`);
            track.dispatchEvent(new Event("ended"));
            assert.equal(r.devices.cameraState(), "disconnected");
            assert.equal(r.camera.checked, false);
            assert.ok(r.devices.cameraEpoch() > firstEpoch, `${transition} run ${run}: revoke advances generation`);
            assert.equal(r.starts.length, 1, `${transition} run ${run}: stale revoke does not start a new capture`);
            assert.equal(track.readyState, "ended");
          } else if (transition === "disconnect") {
            const result = r.devices.disconnect("连接中断");
            assert.equal(result.camera, true, `${transition} run ${run}: camera reported released`);
            assert.equal(r.devices.cameraState(), "disconnected");
            assert.equal(r.camera.checked, false);
            assert.ok(r.devices.cameraEpoch() > firstEpoch);
            assert.equal(r.starts.length, 1, `${transition} run ${run}: disconnect does not restart capture`);
          } else {
            const track = env.tracks[trackBase];
            track.dispatchEvent(new Event("ended"));
            assert.equal(r.devices.cameraState(), "disconnected");
            await r.enable();
            assert.equal(r.starts.length, 2, `${transition} run ${run}: switched to new device`);
            assert.ok(r.starts[1].epoch > firstEpoch, `${transition} run ${run}: switch advanced generation`);
            assert.ok(env.tracks.length > trackBase + 1, `${transition} run ${run}: new track acquired`);
            assert.equal(r.devices.cameraState(), "on");
          }

          const sentBefore = r.sent.length;
          const statesBefore = r.states.length;
          injectStale(first);
          assert.equal(first.isCurrent(), false, `${transition} run ${run}: old callback is no longer current`);
          assert.equal(r.sent.length, sentBefore,
            `${transition} run ${run}: stale observe/reportState delivered nothing: ${JSON.stringify(r.sent.slice(sentBefore))}`);
          assert.equal(r.sent.some((m) => m.t_ms === 9001), false);
          assert.equal(r.sent.some((m) => m.model_version === "stale-callback-model"), false);
          assert.equal(r.states.length, statesBefore,
            `${transition} run ${run}: stale state did not reach the render/state path`);

          if (transition === "reopen" || transition === "switch") {
            // The new generation's callbacks still work.
            const current = r.starts[1];
            assert.equal(current.isCurrent(), true, `${transition} run ${run}: new callback current`);
            current.reportState({
              t_ms: 9100,
              quality: "good",
              affect: AFFECT,
              events: [],
            });
            assert.ok(r.sent.some((m) => m.t_ms === 9100 && m.event === "affect_state" && m.quality === "good"),
              `${transition} run ${run}: new generation still delivers`);
          } else {
            assert.equal(r.starts.length, 1, `${transition} run ${run}: stale callback did not restore capture`);
            assert.notEqual(r.devices.cameraState(), "on");
          }
        } finally {
          r.dispose();
        }
      }
    } finally {
      env.restore();
    }
  });
}
