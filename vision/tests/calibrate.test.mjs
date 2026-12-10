import test from "node:test";
import assert from "node:assert/strict";

import { createCalibration, summarize } from "../runtime/calibrate.js";

function sample(overrides = {}) {
  return {
    t_ms: 0,
    face: true,
    faceRatio: 0.08,
    brightness: 130,
    yaw: 0.05,
    centerX: 0.5,
    gazeX: 0.05,
    ...overrides,
  };
}

test("没有采样时判 unavailable", () => {
  const result = summarize([]);
  assert.equal(result.ok, false);
  assert.equal(result.verdict, "unavailable");
  assert.equal(result.reason, "no_frames");
});

test("脸只出现一半时间 → unavailable（可见性不足）", () => {
  const samples = [sample({ face: true }), sample({ face: false }), sample({ face: false }), sample({ face: true, t_ms: 300 })];
  const result = summarize(samples);
  assert.equal(result.visibility, 0.5);
  assert.equal(result.verdict, "unavailable");
  assert.equal(result.reason, "face_missing");
  assert.ok(result.advice.includes("文字"));
});

test("画面正常 → good，并给出构图/注视建议", () => {
  const result = summarize([sample(), sample({ t_ms: 100 }), sample({ t_ms: 200 })]);
  assert.equal(result.ok, true);
  assert.equal(result.verdict, "good");
  assert.equal(result.guidance.distance, "ok");
  assert.equal(result.guidance.lighting, "ok");
  assert.equal(result.guidance.headPose, "front");
  assert.equal(result.guidance.gaze, "at_camera");
  assert.equal(result.guidance.engageFromFirstTurn, true);
});

test("太暗 → low；脸太小或侧过去 → unavailable", () => {
  const dark = summarize([sample({ brightness: 10 })]);
  assert.equal(dark.verdict, "low");
  assert.ok(dark.reasons.includes("too_dark"));
  assert.equal(dark.guidance.lighting, "dark");

  const far = summarize([sample({ faceRatio: 0.005 })]);
  assert.equal(far.verdict, "unavailable");
  assert.equal(far.guidance.distance, "far");

  // 偏航单位是"鼻尖偏移×100"：0.6 只是正脸的小偏移，真正的侧脸要 ~12；
  // 旧断言按 0.35 的错阈值写成 0.6，等于把 bug 固化进测试，这里一并修正。
  const turned = summarize([sample({ yaw: 12 })]);
  assert.equal(turned.verdict, "unavailable");
  assert.equal(turned.guidance.headPose, "turned");
});

test("人在画面偏左 → 建议角色视线朝右（对侧）", () => {
  const result = summarize([sample({ centerX: 0.3 })]);
  assert.equal(result.guidance.lookAt, "right_of_frame");
  assert.equal(result.guidance.initialGaze, "left");
});

test("createCalibration 在窗口用满后才 done，且只报一次", () => {
  const calibration = createCalibration({ durationMs: 400, minFrames: 2 });
  assert.equal(calibration.done(), false);
  calibration.add(sample({ t_ms: 0 }));
  assert.equal(calibration.done(), false);
  calibration.add(sample({ t_ms: 150 }));
  assert.equal(calibration.done(), false);
  calibration.add(sample({ t_ms: 420 }));
  assert.equal(calibration.done(), true);
  assert.equal(calibration.frames, 3);
  // 完成后继续 add 不再累积
  calibration.add(sample({ t_ms: 900 }));
  assert.equal(calibration.frames, 3);
  assert.equal(calibration.result().verdict, "good");
});

test("校准：正脸（yaw≈0.5）用默认阈值必须判 good，不能误判 turned_away", () => {
  const cal = createCalibration({ durationMs: 300 });
  for (let i = 0; i < 10; i += 1) {
    cal.add({ t_ms: i * 40, face: true, quality: "good", faceRatio: 0.12, brightness: 130, yaw: 0.5 });
  }
  const result = cal.result();
  assert.equal(result.verdict, "good", JSON.stringify(result.reasons));
  assert.deepEqual(result.reasons, []);
});

test("校准：pipeline 传进来的 thresholds 必须生效（turnedYaw 收紧后判 turned_away）", () => {
  const cal = createCalibration({ durationMs: 300, thresholds: { turnedYaw: 0.4 } });
  for (let i = 0; i < 10; i += 1) {
    cal.add({ t_ms: i * 40, face: true, quality: "good", faceRatio: 0.12, brightness: 130, yaw: 0.5 });
  }
  const result = cal.result();
  assert.ok(result.reasons.includes("turned_away"), JSON.stringify(result.reasons));
});

test("校准：真实侧脸（yaw≈12）仍应判 turned_away（修正后没有过度放宽）", () => {
  const cal = createCalibration({ durationMs: 300 });
  for (let i = 0; i < 10; i += 1) {
    cal.add({ t_ms: i * 40, face: true, quality: "good", faceRatio: 0.12, brightness: 130, yaw: 12 });
  }
  assert.ok(cal.result().reasons.includes("turned_away"));
});
