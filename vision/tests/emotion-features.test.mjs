import test from "node:test";
import assert from "node:assert/strict";

import { asymmetry, blinkStats, intensity, motion, regionStats } from "../runtime/emotion/features.js";
import { AFFECT_SOURCE, checkConsistency, estimateAffect } from "../runtime/emotion/affect.js";
import { EVENT_KINDS, createEventDetector } from "../runtime/emotion/events.js";
import { createEmotionTracker } from "../runtime/emotion.js";

function blend(pairs) {
  return [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];
}

test("regionStats：四区域均值与峰值", () => {
  const map = { browInnerUp: 0.6, browDownLeft: 0.2, browDownRight: 0.2, jawOpen: 0.5, jawLeft: 0.4, eyeWideLeft: 0.3 };
  const regions = regionStats(map);
  assert.ok(regions.brow.mean > 0.1, JSON.stringify(regions.brow));
  assert.ok(regions.brow.peak >= 0.6);
  assert.ok(regions.jaw.mean > 0, JSON.stringify(regions.jaw));
  for (const name of ["brow", "eye", "mouth", "jaw"]) assert.ok(name in regions, `缺区域 ${name}`);
});

test("asymmetry：左右差取 |L−R|", () => {
  const map = { mouthSmileLeft: 0.8, mouthSmileRight: 0.2, browDownLeft: 0.1, browDownRight: 0.1 };
  const asym = asymmetry(map);
  assert.equal(asym.mouth, 0.6);
  assert.equal(asym.brow, 0);
  assert.ok("cheek" in asym);
});

test("motion / intensity：相对基线归一到 0–1，且不会因基线接近 1 而爆掉", () => {
  assert.ok(Math.abs(motion(0.1, 0.05) - 0.0526) < 1e-3, String(motion(0.1, 0.05)));
  assert.ok(Math.abs(motion(0.5, 0.1) - 0.4444) < 1e-3, String(motion(0.5, 0.1)));
  // 基线接近 1 时分母保底 0.15，不会把小幅变化放大成 1
  assert.ok(Math.abs(motion(1, 0.95) - 0.333) < 0.01, String(motion(1, 0.95)));

  const flat = intensity({}, null);
  assert.equal(flat.overall, 0);

  const raised = intensity({ jawOpen: 0.9, browInnerUp: 0.9 }, { jaw: { mean: 0.1 }, brow: { mean: 0.1 } });
  assert.ok(raised.overall > 0.2, JSON.stringify(raised));
});

test("blinkStats：单眼眨要被识别出来", () => {
  const both = blinkStats({ eyeBlinkLeft: 0.8, eyeBlinkRight: 0.8 });
  assert.equal(both.unilateral, false);
  const one = blinkStats({ eyeBlinkLeft: 0.8, eyeBlinkRight: 0.1 });
  assert.equal(one.unilateral, true);
});

test("estimateAffect：微笑→正效价，皱眉+内眉抬→负效价，张口→唤醒升高", () => {
  const smile = estimateAffect({ mouthSmileLeft: 0.9, mouthSmileRight: 0.9, cheekSquintLeft: 0.5, cheekSquintRight: 0.5 });
  assert.ok(smile.valence > 0.3, JSON.stringify(smile));
  assert.equal(smile.source, AFFECT_SOURCE);

  const frown = estimateAffect({ browInnerUp: 0.8, mouthFrownLeft: 0.7, mouthFrownRight: 0.7 });
  assert.ok(frown.valence < -0.2, JSON.stringify(frown));

  const quiet = estimateAffect({});
  const loud = estimateAffect({ jawOpen: 0.9, eyeWideLeft: 0.8, eyeWideRight: 0.8 });
  assert.ok(loud.arousal > quiet.arousal);
  assert.ok(quiet.confidence < 0.3, `静息置信度应偏低，实际 ${quiet.confidence}`);
});

test("estimateAffect：个人基线把天生的嘴角上扬归零，真笑仍然为正", () => {
  const resting = { mouthSmileLeft: 0.18, mouthSmileRight: 0.18, cheekSquintLeft: 0.08 };
  const baseline = { mouthSmileLeft: 0.18, mouthSmileRight: 0.18, cheekSquintLeft: 0.08 };

  const raw = estimateAffect(resting);
  const corrected = estimateAffect(resting, { baseline });
  assert.ok(raw.valence > 0.25, `未去基线时应偏高，实际 ${raw.valence}`);
  assert.ok(Math.abs(corrected.valence) < 0.08, `静息应接近 0，实际 ${corrected.valence}`);

  const smile = estimateAffect(
    { mouthSmileLeft: 0.72, mouthSmileRight: 0.72, cheekSquintLeft: 0.3 },
    { baseline },
  );
  assert.ok(smile.valence > 0.25, `基线之后真笑仍应为正，实际 ${smile.valence}`);
});

test("tracker：注入 52 维基线后，同样的静息脸不再被读成正效价", () => {
  const tracker = createEmotionTracker({ intervalMs: 0, minScore: 0.4 });
  tracker.setBaseline({
    values: { mouthSmileLeft: 0.18, mouthSmileRight: 0.18, cheekSquintLeft: 0.08 },
  });
  const result = tracker.update(
    blend([["mouthSmileLeft", 0.18], ["mouthSmileRight", 0.18], ["cheekSquintLeft", 0.08]]),
    1000,
    "good",
  );
  assert.ok(result?.affect, "缺 affect");
  assert.ok(Math.abs(result.affect.valence) < 0.08, JSON.stringify(result.affect));
});

test("checkConsistency：只报告方向是否一致", () => {
  const positive = { valence: 0.5 };
  const negative = { valence: -0.5 };
  assert.equal(checkConsistency(positive, [{ label_id: "happiness", score: 0.8 }]).status, "agree");
  assert.equal(checkConsistency(negative, [{ label_id: "happiness", score: 0.8 }]).status, "conflict");
  assert.equal(checkConsistency(positive, [{ label_id: "neutral", score: 0.8 }]).status, "neutral_label");
  assert.equal(checkConsistency(positive, [{ label_id: "happiness", score: 0.1 }], { minScore: 0.4 }).status, "no_label");
});

test("事件检测：起止成对出现，带峰值；单帧噪声不产生事件", () => {
  const detector = createEventDetector();
  const events = [];
  // 眉抬持续 3 帧（每帧 80ms，超过 minMs=80）
  const strong = { browInnerUp: 0.8 };
  const weak = { browInnerUp: 0.05 };
  events.push(...detector.update({ map: strong, t_ms: 0 }));
  events.push(...detector.update({ map: strong, t_ms: 80 }));
  events.push(...detector.update({ map: strong, t_ms: 160 }));
  events.push(...detector.update({ map: weak, t_ms: 240 }));

  const brow = events.filter((item) => item.kind === "brow_flash");
  assert.equal(brow.length, 2, JSON.stringify(brow));
  assert.equal(brow[0].state, "start");
  assert.equal(brow[1].state, "end");
  assert.ok(brow[1].duration_ms >= 80);
  assert.ok(brow[1].peak_value >= 0.5, String(brow[1].peak_value));

  // 单帧尖峰：不足 minMs，不应留下事件
  const spike = createEventDetector();
  const spikeEvents = [
    ...spike.update({ map: { mouthPressLeft: 0.9, mouthPressRight: 0.9 }, t_ms: 0 }),
    ...spike.update({ map: {}, t_ms: 40 }),
  ];
  assert.equal(spikeEvents.filter((item) => item.kind === "lip_press").length, 0, JSON.stringify(spikeEvents));
});

test("事件检测：7 类事件都在枚举里，且 gaze/head 缺失时不误发", () => {
  // 表情侧只负责面部动作单元：head_turn 由 signals 判定、nod/head_turn 等姿态手势由 gestures 判定，
  // 这里不再重复定义（否则同一动作会出两条事件）。
  assert.deepEqual(EVENT_KINDS, ["brow_flash", "smile_onset", "lip_press", "gaze_aversion", "blink"]);
  const detector = createEventDetector();
  const events = detector.update({ map: {}, t_ms: 0 });
  assert.equal(events.length, 0);
});

test("tracker：输出带 FR1/FR2 过程量（区域/左右差/强度/效价/事件状态）", () => {
  const tracker = createEmotionTracker({ intervalMs: 0, minScore: 0.4 });
  const result = tracker.update(blend([["mouthSmileLeft", 0.85], ["mouthSmileRight", 0.85], ["cheekSquintLeft", 0.4]]), 1000, "good");
  assert.ok(result, "应产出结果");
  assert.ok(result.regions && result.regions.mouth, "缺 regions");
  assert.ok(result.asym && "mouth" in result.asym, "缺 asym");
  assert.ok(result.intensity && typeof result.intensity.overall === "number", "缺 intensity");
  assert.ok(result.affect && typeof result.affect.valence === "number", "缺 affect");
  assert.equal(result.affect.source, AFFECT_SOURCE);
  assert.ok(result.affect.consistency, "应带与标签的一致性检查");
  assert.equal(result.emission_status, "ok");
  assert.ok(result.blink && typeof result.blink.level === "number");
});

test("tracker：弱证据标 unknown 且不带标签，不硬猜", () => {
  // 用注入分类器构造"非中性但不够自信"的结果（规则版在弱表情时会给中性，属正常）
  const classifier = {
    modelVersion: "fake-v1",
    labelVersion: "fake",
    labelIds: ["neutral", "happiness"],
    predict: () => [{ label_id: "happiness", score: 0.3 }, { label_id: "neutral", score: 0.2 }],
  };
  const tracker = createEmotionTracker({ intervalMs: 0, minScore: 0.4, classifier });
  const result = tracker.update(blend([["mouthSmileLeft", 0.2]]), 1000, "good");
  assert.ok(result, "弱证据仍应返回过程量");
  assert.deepEqual(result.labels, []);
  assert.equal(result.emission_status, "unknown");
});