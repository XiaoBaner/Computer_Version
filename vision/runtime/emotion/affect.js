/**
 * 效价 / 唤醒度：**由面部动作直接估计**，不从八类标签反推。
 *
 * 对应 FR2（文档 §0.3）：
 *   "效价/唤醒度由动作直接估计，带来源与置信度，不再由标签反推"
 * 文档 §8 决策记录把"由八类标签反推"点名为循环论证，信息量为零，这里必须绕开。
 *
 * 依据（公开方法，非训练）：Russell 环形模型的二维表述 + FACS 动作组合的经验映射。
 * 这是**过程量**，不是诊断，也不声称"读懂情绪"；低证据时给低置信度，调用方据此不硬猜。
 */

import { clamp01 } from "../signals.js";
import { motion } from "./features.js";

/** 来源标记：告诉下游这是"动作直算"，不是标签反推，也不是训练模型。 */
export const AFFECT_SOURCE = "blendshape-au-v2";

/** 各动作单元对正/负效价的权重（经验值，可在标定时调）。 */
const POSITIVE = [
  ["mouthSmileLeft", 0.5],
  ["mouthSmileRight", 0.5],
  ["mouthDimpleLeft", 0.25],
  ["mouthDimpleRight", 0.25],
  ["cheekSquintLeft", 0.15],
  ["cheekSquintRight", 0.15],
];

const NEGATIVE = [
  ["browInnerUp", 0.6],
  ["mouthFrownLeft", 0.4],
  ["mouthFrownRight", 0.4],
  ["noseSneerLeft", 0.25],
  ["noseSneerRight", 0.25],
  ["mouthPressLeft", 0.2],
  ["mouthPressRight", 0.2],
];

const AROUSAL = [
  ["jawOpen", 0.5],
  ["eyeWideLeft", 0.2],
  ["eyeWideRight", 0.2],
  ["browOuterUpLeft", 0.15],
  ["browOuterUpRight", 0.15],
  ["mouthStretchLeft", 0.15],
  ["mouthStretchRight", 0.15],
];

function weighted(read, table) {
  return table.reduce((sum, [key, weight]) => sum + read(key) * weight, 0);
}

function topEvidence(read, table, limit = 2) {
  return table
    .map(([key, weight]) => ({ key, contribution: round3(read(key) * weight) }))
    .filter((item) => item.contribution > 0.01)
    .sort((a, b) => b.contribution - a.contribution)
    .slice(0, limit);
}

/**
 * @param {Record<string, number>} map blendshapeMap() 的结果
 * @param {{baseline?: Record<string, number>|null}} [options] 个人静息基线（52 维）
 * @returns {{valence:number, arousal:number, confidence:number, source:string, evidence:object[]}}
 *   valence ∈ [-1,1]（负=不悦，正=愉悦）；arousal ∈ [0,1]；confidence ∈ [0,1]
 */
export function estimateAffect(map, { baseline = null } = {}) {
  // 每个人的静息脸并不相同：有人嘴角天生略上扬，有人眉间有浅纹。
  // 直接用原始 blendshape 会把“天生”当成“此刻的情绪”，所以先用个人基线
  // 把动作增量归零，再算效价。没有基线时退回原始值。
  const read = (key) => (baseline ? motion(map[key] ?? 0, baseline[key] ?? 0) : (map[key] ?? 0));
  const positive = weighted(read, POSITIVE);
  const negative = weighted(read, NEGATIVE);
  const arousalRaw = weighted(read, AROUSAL);

  // 分母加 0.25 是"静息下限"：面部完全不动时也把比值压到接近 0，而不是放大噪声
  const evidence = positive + negative;
  const valence = clamp(-1, 1, (positive - negative) / Math.max(0.25, evidence + 0.25));
  const arousal = clamp01(arousalRaw);

  // 置信度 = 证据强度（0.1 起步，避免"完全无表情"被判成高置信的中性）
  const confidence = round3(clamp01(0.1 + 0.9 * Math.min(1, evidence + arousalRaw)));

  return {
    valence: round3(valence),
    arousal: round3(arousal),
    confidence,
    source: AFFECT_SOURCE,
    evidence: [
      ...topEvidence(read, POSITIVE).map((item) => ({ ...item, side: "positive" })),
      ...topEvidence(read, NEGATIVE).map((item) => ({ ...item, side: "negative" })),
    ].slice(0, 3),
  };
}

/**
 * 一致性检查：动作直算的效价 vs 分类器给出的八类标签。
 * 只用于**报告矛盾**（答辩可展示），不用任何一方去"修正"另一方。
 */
export function checkConsistency(affect, labels = [], { minScore = 0.4 } = {}) {
  const top = Array.isArray(labels) ? labels[0] : null;
  if (!top || top.score < minScore) return { status: "no_label", detail: "没有足够强的标签可对照" };

  const positiveLabels = new Set(["happiness"]);
  const negativeLabels = new Set(["sadness", "anger", "disgust", "fear", "contempt"]);
  const expected = positiveLabels.has(top.label_id) ? 1 : negativeLabels.has(top.label_id) ? -1 : 0;
  if (expected === 0) return { status: "neutral_label", detail: `标签 ${top.label_id} 不含效价方向` };

  const sign = Math.sign(affect.valence);
  if (sign === 0) return { status: "no_evidence", detail: "动作直算的效价接近 0" };
  return sign === expected
    ? { status: "agree", detail: `标签 ${top.label_id} 与动作直算同向` }
    : { status: "conflict", detail: `标签 ${top.label_id} 与动作直算方向相反（valence=${affect.valence}）` };
}

function clamp(low, high, value) {
  return Math.min(high, Math.max(low, value));
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}