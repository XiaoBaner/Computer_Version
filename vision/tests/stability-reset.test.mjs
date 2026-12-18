import test from "node:test";
import assert from "node:assert/strict";

import { createEmotionTracker } from "../runtime/emotion.js";
import { DEFAULT_OPTIONS } from "../runtime/index.js";

const blend = (pairs) => [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];
const smile = blend([["mouthSmileLeft", 0.9], ["mouthSmileRight", 0.9]]);
const frown = blend([["mouthFrownLeft", 0.9], ["mouthFrownRight", 0.9], ["browInnerUp", 0.8]]);

/** 对照配置：稳定性 2 次标签机会（默认 intervalMs=250，所以约 500ms） */
const compareConfig = { stableFrames: 2, candidateResetMs: 1000 };

test("断帧回归（stableFrames=2）：unavailable 期间不能沿用十秒前的稳定计数", () => {
  const tracker = createEmotionTracker(compareConfig);

  const first = tracker.update(smile, 0, "good");
  assert.equal(first.labels[0]?.label_id, "happiness", "第一帧应发出 happiness");

  const second = tracker.update(frown, 250, "good");
  assert.deepEqual(second.labels, [], "第 1 次标签机会只出现 frown，不应发出");

  assert.equal(tracker.update(null, 500, "unavailable"), null);
  assert.equal(tracker.update(null, 10250, "unavailable"), null);

  const resumed = tracker.update(frown, 10500, "good");
  assert.deepEqual(resumed.labels, [], "恢复第一帧不应发标签（候选已清零）");

  const settled = tracker.update(frown, 10750, "good");
  assert.equal(settled.labels[0]?.label_id, "sadness", "第 2 次标签机会才允许切换");
});

test("stableFrames 按标签机会计数（默认 intervalMs=250，不是视频帧）", () => {
  const tracker = createEmotionTracker(compareConfig);

  tracker.update(smile, 0, "good");
  // 250 / 500 两次标签机会都是 frown：第二次才允许切换
  assert.deepEqual(tracker.update(frown, 250, "good").labels, []);
  assert.equal(tracker.update(frown, 500, "good").labels[0]?.label_id, "sadness");
});

test("断帧回归：没有 unavailable、但间隔超过 candidateResetMs，同样重置", () => {
  const tracker = createEmotionTracker(compareConfig);

  tracker.update(smile, 0, "good");
  assert.deepEqual(tracker.update(frown, 250, "good").labels, []);

  const afterGap = tracker.update(frown, 5000, "good");
  assert.deepEqual(afterGap.labels, [], "间隔超限后第一帧不应发标签");

  const settled = tracker.update(frown, 5250, "good");
  assert.equal(settled.labels[0]?.label_id, "sadness");
});

test("调用方可显式选择旧配置：candidateResetMs 调大后恢复旧行为", () => {
  const tracker = createEmotionTracker({ ...compareConfig, candidateResetMs: 60000 });

  tracker.update(smile, 0, "good");
  tracker.update(frown, 250, "good");
  const afterGap = tracker.update(frown, 5000, "good");
  assert.equal(afterGap.labels[0]?.label_id, "sadness", "旧配置下间隔不重置");
});

test("默认配置仍是旧行为：不启用稳定性/基线/斜率，model_version 不变", () => {
  const tracker = createEmotionTracker(); // 全部默认
  const first = tracker.update(smile, 0, "good");
  assert.equal(first.model_version, "blendshape-au-v1", "默认配置不应带 +calib 后缀");
  // 默认 stableFrames=1：下一次标签机会即可切换
  const switched = tracker.update(frown, 250, "good");
  assert.equal(switched.labels[0]?.label_id, "sadness");
});

test("对照配置会在 model_version 上标注 +calib，避免新旧结果混淆", () => {
  const tracker = createEmotionTracker(compareConfig);
  const state = tracker.update(smile, 0, "good");
  assert.equal(state.model_version, "blendshape-au-v1+calib");
});

test("默认配置下，中等张嘴（jawOpen=0.6）不应被判成 surprise", () => {
  const tracker = createEmotionTracker();
  const talking = blend([["jawOpen", 0.6]]);
  const state = tracker.update(talking, 0, "good");
  assert.notEqual(state.labels[0]?.label_id, "surprise", JSON.stringify(state.labels[0]));
});

test("startVision 默认配置暴露这些参数，调用方可显式启用对照配置", () => {
  for (const key of [
    "emotionTop2Margin",
    "emotionStableFrames",
    "emotionUseBaseline",
    "emotionNeutralSlope",
    "emotionTemperature",
    "emotionCandidateResetMs",
  ]) {
    assert.ok(key in DEFAULT_OPTIONS, `DEFAULT_OPTIONS 缺少 ${key}`);
  }
  // 默认值是旧行为
  assert.equal(DEFAULT_OPTIONS.emotionTop2Margin, 0);
  assert.equal(DEFAULT_OPTIONS.emotionStableFrames, 1);
  assert.equal(DEFAULT_OPTIONS.emotionUseBaseline, false);
  assert.equal(DEFAULT_OPTIONS.emotionNeutralSlope, 1.7);
});

test("quality=low 的长中断也清稳定候选，恢复后从第一帧重新累计", () => {
  const tracker = createEmotionTracker(compareConfig);
  tracker.update(smile, 0, "good");
  assert.deepEqual(tracker.update(frown, 250, "good").labels, []);
  tracker.update(frown, 500, "low");
  tracker.update(frown, 1500, "low");
  assert.deepEqual(tracker.update(frown, 2000, "good").labels, [], "low 后第一帧不应切标签");
  assert.equal(tracker.update(frown, 2250, "good").labels[0]?.label_id, "sadness");
});

test("注入 classifier 时非默认校准也要加 +calib 后缀", () => {
  const classifier = {
    modelVersion: "onnx-v1",
    labelVersion: "onnx",
    predict: () => [{ label_id: "neutral", score: 1 }],
  };
  const tracker = createEmotionTracker({ ...compareConfig, classifier });
  const state = tracker.update(smile, 0, "good");
  assert.equal(state.model_version, "onnx-v1+calib");
});

test("只改 candidateResetMs 也应标 +calib", () => {
  const tracker = createEmotionTracker({ candidateResetMs: 60000 });
  const state = tracker.update(smile, 0, "good");
  assert.equal(state.model_version, "blendshape-au-v1+calib");
});
