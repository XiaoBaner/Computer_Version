import test from "node:test";
import assert from "node:assert/strict";

import { GESTURE_KINDS, createGestureDetector } from "../runtime/emotion/gestures.js";
import { createEmotionTracker } from "../runtime/emotion.js";

const blend = (pairs) => [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];

function feed(sequence, step = 80) {
  const detector = createGestureDetector();
  const events = [];
  let t = 0;
  for (const head of sequence) {
    events.push(...detector.update({ head, t_ms: t }));
    t += step;
  }
  return events;
}

/** 动作结束后补一段静息帧，让检测器把事件收尾（start → end 成对）。 */
const REST_FRAMES = Array.from({ length: 12 }, () => ({ pitch: 0, yaw: 0, roll: 0 }));

test("手势类型只有三类：点头/摇头/歪头", () => {
  assert.deepEqual(GESTURE_KINDS, ["nod", "head_shake", "head_tilt"]);
});

test("点头：pitch 下-上两次反转 → nod 的 start + end 成对", () => {
  const events = feed([
    { pitch: 0, yaw: 0, roll: 0 },
    { pitch: -0.1, yaw: 0, roll: 0 },
    { pitch: -0.22, yaw: 0, roll: 0 },
    { pitch: -0.12, yaw: 0, roll: 0 },
    { pitch: 0.04, yaw: 0, roll: 0 },
    { pitch: 0.1, yaw: 0, roll: 0 },
    ...REST_FRAMES,
  ]);
  const nods = events.filter((item) => item.kind === "nod");
  assert.equal(nods.length, 2, JSON.stringify(events));
  assert.equal(nods[0].state, "start");
  assert.equal(nods[1].state, "end");
  assert.ok(nods[0].peak_value >= 8, String(nods[0].peak_value));
  assert.ok(Number.isFinite(nods[0].start_ms));
  assert.equal(nods[0].start_ms, nods[1].start_ms);
  assert.ok(nods[1].duration_ms > 0);
});

test("摇头：yaw 左-右两次反转 → head_shake 的 start + end 成对", () => {
  const events = feed([
    { pitch: 0, yaw: 0, roll: 0 },
    { pitch: 0, yaw: 6, roll: 0 },
    { pitch: 0, yaw: 14, roll: 0 },
    { pitch: 0, yaw: 6, roll: 0 },
    { pitch: 0, yaw: -2, roll: 0 },
    { pitch: 0, yaw: -10, roll: 0 },
    ...REST_FRAMES,
  ]);
  const shakes = events.filter((item) => item.kind === "head_shake");
  assert.equal(shakes.length, 2, JSON.stringify(events));
  assert.equal(shakes[0].state, "start");
  assert.equal(shakes[1].state, "end");
  assert.ok(shakes[0].peak_value >= 6);
});

test("歪头：roll 超过 12° 并保持 → head_tilt 的 start + end 成对", () => {
  const events = feed([
    { pitch: 0, yaw: 0, roll: 0 },
    { pitch: 0, yaw: 0, roll: 8 },
    { pitch: 0, yaw: 0, roll: 16 },
    { pitch: 0, yaw: 0, roll: 18 },
    { pitch: 0, yaw: 0, roll: 16 },
    { pitch: 0, yaw: 0, roll: 6 },
    { pitch: 0, yaw: 0, roll: 2 },
  ]);
  const tilts = events.filter((item) => item.kind === "head_tilt");
  assert.equal(tilts.length, 2, JSON.stringify(events));
  assert.equal(tilts[0].state, "start");
  assert.equal(tilts[1].state, "end");
  assert.ok(tilts[0].peak_value >= 12);
});

test("静止不动时不产生任何手势", () => {
  const events = feed(Array.from({ length: 30 }, () => ({ pitch: 0.02, yaw: 0.5, roll: 1 })));
  assert.equal(events.length, 0, JSON.stringify(events));
});

test("小幅抖动不产生手势（要两次反转且幅度够）", () => {
  const events = feed([
    { pitch: 0, yaw: 0, roll: 0 },
    { pitch: -0.02, yaw: 1, roll: 0 },
    { pitch: 0.01, yaw: -1, roll: 0 },
    { pitch: -0.01, yaw: 0.5, roll: 0 },
  ]);
  assert.equal(events.length, 0, JSON.stringify(events));
});

test("tracker 输出里能拿到手势事件（与表情事件合并）", () => {
  const tracker = createEmotionTracker({ intervalMs: 0, stateIntervalMs: 0 });
  const heads = [
    { pitch: 0, yaw: 0, roll: 0 },
    { pitch: -0.1, yaw: 0, roll: 0 },
    { pitch: -0.22, yaw: 0, roll: 0 },
    { pitch: -0.1, yaw: 0, roll: 0 },
    { pitch: 0.05, yaw: 0, roll: 0 },
  ];
  let found = null;
  let t = 0;
  for (const head of heads) {
    const state = tracker.update(blend([["jawOpen", 0.05]]), t, "good", { head });
    if (state?.events?.some((item) => item.kind === "nod")) found = state;
    t += 80;
  }
  assert.ok(found, "tracker 应把手势并进 events");
});