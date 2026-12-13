import test from "node:test";
import assert from "node:assert/strict";

import { createEmotionTracker, scoreEmotions } from "../runtime/emotion.js";

const blend = (pairs) => [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];

test("按人基线归一：同样的动作单元，基线高的人只算增量", () => {
  const face = blend([["mouthSmileLeft", 0.85], ["mouthSmileRight", 0.85]]);
  const withoutBaseline = scoreEmotions(face, { baseline: null });
  // 该用户静息时嘴就已经 0.80 → 增量只剩 0.05，不应再判成 happiness 主导
  const baseline = { mouthSmileLeft: 0.80, mouthSmileRight: 0.80 };
  const withBaseline = scoreEmotions(face, { baseline });

  assert.equal(withoutBaseline[0].label_id, "happiness", JSON.stringify(withoutBaseline[0]));
  assert.notEqual(withBaseline[0].label_id, "happiness",
    `基线归一后不应仍是 happiness 主导，实际 ${JSON.stringify(withBaseline[0])}`);
});

test("top-2 margin：分差不足时按未确定处理，不硬给标签", () => {
  const smile = blend([["mouthSmileLeft", 0.9], ["mouthSmileRight", 0.9]]);
  // margin 设得比实际分差还大 → 一定判"未确定"
  const strict = createEmotionTracker({
    intervalMs: 0, stateIntervalMs: 0, minScore: 0.1, top2Margin: 0.99, stableFrames: 1,
  });
  const strictState = strict.update(smile, 0, "good");
  assert.ok(strictState, "仍应输出过程量");
  assert.deepEqual(strictState.labels, [], "分差不足时 labels 应为空");
  assert.equal(strictState.emit_model_result, false);

  // margin 很低时，同样的输入应给出标签
  const loose = createEmotionTracker({
    intervalMs: 0, stateIntervalMs: 0, minScore: 0.1, top2Margin: 0.01, stableFrames: 1,
  });
  const looseState = loose.update(smile, 0, "good");
  assert.ok(looseState.labels.length > 0, "margin 低时应给出标签");
});

test("时间窗：标签变化要连续两帧稳定才发出，第一条标签不延迟", () => {
  const smile = blend([["mouthSmileLeft", 0.9], ["mouthSmileRight", 0.9]]);
  const frown = blend([["mouthFrownLeft", 0.9], ["mouthFrownRight", 0.9], ["browInnerUp", 0.8]]);
  const tracker = createEmotionTracker({ intervalMs: 0, stateIntervalMs: 0, minScore: 0.1, stableFrames: 2, onlyOnChange: false });

  const first = tracker.update(smile, 0, "good");
  assert.ok(first.labels.length > 0, "第一条标签应立即给出");

  // 立刻切到悲伤：只出现 1 帧，不应立刻改标签
  const switching = tracker.update(frown, 100, "good");
  assert.deepEqual(switching.labels, [], "只稳定 1 帧的切换先不发出");

  const settled = tracker.update(frown, 200, "good");
  assert.ok(settled.labels.length > 0, "连续 2 帧后才允许切换");
  assert.notEqual(settled.labels[0].label_id, "happiness");
});

test("useBaseline=false 可关闭基线归一（对比实验用）", () => {
  const face = blend([["mouthSmileLeft", 0.85], ["mouthSmileRight", 0.85]]);
  const baseline = { regions: {}, values: { mouthSmileLeft: 0.80, mouthSmileRight: 0.80 } };

  const on = createEmotionTracker({ intervalMs: 0, stateIntervalMs: 0, minScore: 0.1, stableFrames: 1, useBaseline: true });
  on.setBaseline(baseline);
  const withBaseline = on.update(face, 0, "good");

  const off = createEmotionTracker({ intervalMs: 0, stateIntervalMs: 0, minScore: 0.1, stableFrames: 1, useBaseline: false });
  off.setBaseline(baseline);
  const withoutBaseline = off.update(face, 0, "good");

  assert.equal(withoutBaseline.labels[0]?.label_id, "happiness", "关闭基线时应判 happiness");
  assert.equal(withBaseline.labels[0]?.label_id, "neutral", "开启基线后增量不足，应回到 neutral");
});