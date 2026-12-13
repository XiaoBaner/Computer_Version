import test from "node:test";
import assert from "node:assert/strict";

import { createEmotionTracker } from "../runtime/emotion.js";
import { DEFAULT_OPTIONS } from "../runtime/index.js";

const blend = (pairs) => [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];
const smile = blend([["mouthSmileLeft", 0.9], ["mouthSmileRight", 0.9]]);
const frown = blend([["mouthFrownLeft", 0.9], ["mouthFrownRight", 0.9], ["browInnerUp", 0.8]]);

test("断帧回归（默认参数）：unavailable 期间不能沿用十秒前的稳定计数", () => {
  const tracker = createEmotionTracker(); // 默认 intervalMs=250 / stableFrames=2

  const first = tracker.update(smile, 0, "good");
  assert.equal(first.labels[0]?.label_id, "happiness", "第一帧应发出 happiness");

  const second = tracker.update(frown, 250, "good");
  assert.deepEqual(second.labels, [], "切换标签需要连续两帧，250 ms 时不应发出");

  // 10 秒断帧（关镜/丢脸）
  assert.equal(tracker.update(null, 500, "unavailable"), null);
  assert.equal(tracker.update(null, 10250, "unavailable"), null);

  // 恢复第一帧：候选必须已清零，不能直接发 sadness
  const resumed = tracker.update(frown, 10500, "good");
  assert.deepEqual(resumed.labels, [], "恢复第一帧不应发标签（旧实现会直接发 sadness）");

  // 第二帧才允许切换
  const settled = tracker.update(frown, 10750, "good");
  assert.equal(settled.labels[0]?.label_id, "sadness", "连续两帧后才允许发出 sadness");
});

test("断帧回归：没有 unavailable、但观测间隔超过 candidateResetMs，同样重置", () => {
  const tracker = createEmotionTracker(); // candidateResetMs 默认 1000

  tracker.update(smile, 0, "good");
  const second = tracker.update(frown, 250, "good");
  assert.deepEqual(second.labels, []);

  // 跳过 4.75 秒（没有 unavailable 帧）
  const afterGap = tracker.update(frown, 5000, "good");
  assert.deepEqual(afterGap.labels, [], "间隔超限后第一帧不应发标签");

  const settled = tracker.update(frown, 5250, "good");
  assert.equal(settled.labels[0]?.label_id, "sadness");
});

test("调用方可显式选择旧配置：candidateResetMs 调大后恢复旧行为", () => {
  const tracker = createEmotionTracker({ candidateResetMs: 60000 });

  tracker.update(smile, 0, "good");
  tracker.update(frown, 250, "good");
  const afterGap = tracker.update(frown, 5000, "good");
  assert.equal(afterGap.labels[0]?.label_id, "sadness", "旧配置下间隔不断言重置");
});

test("startVision 的默认配置里暴露了这些参数，调用方可覆盖", () => {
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
  // 旧配置写法（示例）
  const legacy = {
    emotionTop2Margin: 0,
    emotionStableFrames: 1,
    emotionUseBaseline: false,
    emotionNeutralSlope: 1.7,
  };
  const tracker = createEmotionTracker({
    top2Margin: legacy.emotionTop2Margin,
    stableFrames: legacy.emotionStableFrames,
    useBaseline: legacy.emotionUseBaseline,
    neutralSlope: legacy.emotionNeutralSlope,
  });
  assert.ok(tracker, "旧配置应能正常创建 tracker");
});