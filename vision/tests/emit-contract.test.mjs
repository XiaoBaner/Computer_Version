import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EXTENDED_KEYS, toVisionFrame } from "../runtime/emit.js";

const here = dirname(fileURLToPath(import.meta.url));
const contract = JSON.parse(readFileSync(join(here, "..", "..", "contracts", "events.v1.json"), "utf8"));
const visionEvent = contract.events["vision.event"];

/** 契约 v1 允许的 key = common + required + optional（按 contracts/events.v1.json 推导） */
const CONTRACT_KEYS = [
  ...Object.keys(contract.common),
  ...Object.keys(visionEvent.required),
  ...Object.keys(visionEvent.optional ?? {}),
].sort();

const FULL_OBSERVATION = {
  t_ms: 1234,
  event: "model_result",
  quality: "good",
  confidence: 0.82,
  labels: [{ label_id: "happiness", score: 0.82 }],
  model_version: "blendshape-au-v1",
  classification_status: "ok",
  // 以下是 v2 才有资格发送的过程量 / 生命周期字段
  regions: { brow: { mean: 0.1, peak: 0.2 } },
  asym: { brow: 0.01, mouth: 0.02, cheek: 0 },
  intensity: { overall: 0.3, perRegion: { brow: 0.2 } },
  affect: { valence: 0.4, arousal: 0.3, confidence: 0.6, source: "blendshape-au-v2" },
  events: [{ kind: "smile_onset", state: "end" }],
  blink: { level: 0.02, left: 0.02, right: 0.02, unilateral: false },
  gaze: { gazeX: 0.02, gazeY: 0 },
  head: { yaw: 1.2, pitch: 0, roll: 0 },
  emission_status: "ok",
  label_version: "ferplus-proposed-v1",
  source: "blendshape-au-v2",
  phase: "start",
  start_ms: 1200,
  peak_ms: 1300,
  peak_value: 0.82,
  end_ms: null,
  duration_ms: 100,
};

test("v1 帧只带旧字段，服务端契约声明全部 v2 过程量", () => {
  const frame = toVisionFrame(FULL_OBSERVATION, { sessionId: "S1", seq: 0 });
  const extended = EXTENDED_KEYS;
  assert.deepEqual(Object.keys(frame).sort(), CONTRACT_KEYS.filter((key) => !extended.includes(key)));
  for (const key of extended) assert.ok(CONTRACT_KEYS.includes(key), key);
});

test("v1 帧不会带任何过程量字段（静默漂移回归）", () => {
  const frame = toVisionFrame(FULL_OBSERVATION, { sessionId: "S1", seq: 0 });
  for (const key of ["regions", "affect", "events", "label_version", "phase", "start_ms", "emission_status"]) {
    assert.equal(frame[key], undefined, `v1 帧不应带 ${key}`);
  }
  // 契约声明的三个可选字段必须保留
  assert.ok(frame.labels && frame.model_version && frame.classification_status);
});

test("v1 行为事件（mouth_motion）同样只带契约字段", () => {
  const observation = {
    t_ms: 900,
    event: "mouth_motion",
    quality: "good",
    confidence: 0.7,
    phase: "start",
    start_ms: 800,
    peak_ms: 850,
    peak_value: 0.9,
  };
  const frame = toVisionFrame(observation, { sessionId: "S1", seq: 3 });
  assert.deepEqual(
    Object.keys(frame).sort(),
    ["confidence", "event", "quality", "seq", "session_id", "t_ms", "type", "v"].sort()
  );
});

test("v2 才带过程量与生命周期字段", () => {
  const frame = toVisionFrame(FULL_OBSERVATION, { sessionId: "S1", seq: 1 }, { contractVersion: 2 });
  for (const key of ["regions", "asym", "intensity", "affect", "events", "blink", "gaze", "head", "phase", "start_ms"]) {
    assert.notEqual(frame[key], undefined, `v2 帧应带 ${key}`);
  }
});
