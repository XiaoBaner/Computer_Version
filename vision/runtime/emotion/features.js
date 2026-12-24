/**
 * 面部动作特征：52 维 blendshape → 区域聚合 / 左右差 / 强度。
 *
 * 对应 FR1（文档《一周技术路线与验收方案》§0.3）：
 *   "浏览器内实时提取面部动作（12–15 Hz），输出区域、左右差、强度、事件、个人基线"
 *
 * 设计原则：
 *   - **原始 52 维不丢**：调用方拿到 features 后仍可拿到 map 原件；
 *   - 只做"过程量"，不做情绪结论；结论归 affect.js；
 *   - 纯函数、不碰 DOM，可在 Node 里单测，也能拼进 classic worker。
 */

import { clamp01 } from "../signals.js";

/** 四个区域到 blendshape 的映射（按 FACS 动作单元分组）。 */
export const REGIONS = {
  brow: ["browInnerUp", "browDownLeft", "browDownRight", "browOuterUpLeft", "browOuterUpRight"],
  eye: ["eyeBlinkLeft", "eyeBlinkRight", "eyeWideLeft", "eyeWideRight", "eyeSquintLeft", "eyeSquintRight"],
  mouth: [
    "jawOpen", "mouthClose", "mouthSmileLeft", "mouthSmileRight", "mouthPucker", "mouthFunnel",
    "mouthStretchLeft", "mouthStretchRight", "mouthUpperUpLeft", "mouthUpperUpRight",
    "mouthLowerDownLeft", "mouthLowerDownRight", "mouthPressLeft", "mouthPressRight",
  ],
  jaw: ["jawForward", "jawLeft", "jawRight"],
};

/** 左右成对的动作单元，用于算不对称。 */
export const LEFT_RIGHT_PAIRS = {
  brow: ["browDownLeft", "browDownRight"],
  brow_outer: ["browOuterUpLeft", "browOuterUpRight"],
  smile: ["mouthSmileLeft", "mouthSmileRight"],
  dimple: ["mouthDimpleLeft", "mouthDimpleRight"],
  frown: ["mouthFrownLeft", "mouthFrownRight"],
  cheek: ["cheekSquintLeft", "cheekSquintRight"],
  squint: ["eyeSquintLeft", "eyeSquintRight"],
  blink: ["eyeBlinkLeft", "eyeBlinkRight"],
};

const meanOf = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);

/** 一对左右动作单元 → {left, right, mean, diff}。 */
export function pairStats(map, pair) {
  const left = map[pair[0]] ?? 0;
  const right = map[pair[1]] ?? 0;
  return { left: featureRound3(left), right: featureRound3(right), mean: featureRound3((left + right) / 2), diff: featureRound3(Math.abs(left - right)) };
}

/** 四个区域的均值与峰值。峰值用 95% 分位近似（避免单帧尖峰主导）。 */
export function regionStats(map) {
  const out = {};
  for (const [name, keys] of Object.entries(REGIONS)) {
    const values = keys.map((key) => map[key] ?? 0).sort((a, b) => a - b);
    const peakIndex = Math.min(values.length - 1, Math.floor(values.length * 0.95));
    out[name] = { mean: featureRound3(meanOf(values)), peak: featureRound3(values[peakIndex] ?? 0) };
  }
  return out;
}

/** 左右差：眉、嘴、脸颊（文档要求的三个可解释对照）。 */
export function asymmetry(map) {
  return {
    brow: pairStats(map, LEFT_RIGHT_PAIRS.brow).diff,
    mouth: pairStats(map, LEFT_RIGHT_PAIRS.smile).diff,
    cheek: pairStats(map, LEFT_RIGHT_PAIRS.cheek).diff,
  };
}

/**
 * 相对个人基线的"动作强度"：0 = 与静息一致，1 = 明显抬起。
 * 分母取 max(0.15, 1 − baseline)，避免 baseline 接近 1 时被放大。
 */
export function motion(value, baseline = 0) {
  const base = clamp01(baseline);
  return clamp01((value - base) / Math.max(0.15, 1 - base));
}

/**
 * 区域强度（0–1）。用**区域峰值**而不是均值：一个强动作单元在 5 个关键点里只占 1/5，
 * 取均值会把"明显抬眉"稀释成 0.18，无法反映强度。均值仍保留在 regions 里供解释。
 *
 * baseline 可以是：
 *   - null：用默认静息先验（各区域 0.05）；
 *   - {brow:{mean,peak}, ...}：来自 calibrate.js 的 52 维基线聚合。
 */
export function intensity(map, baseline = null) {
  const regions = regionStats(map);
  const perRegion = {};
  let total = 0;
  for (const name of Object.keys(regions)) {
    const base = baseline?.[name]?.peak ?? baseline?.[name]?.mean ?? baseline?.[name] ?? 0.05;
    perRegion[name] = featureRound3(motion(regions[name].peak, base));
    total += perRegion[name];
  }
  return { overall: featureRound3(total / Object.keys(regions).length), perRegion };
}

/** 眨眼：取左右均值，同时给出左右是否分开（单眼眨是重要线索）。 */
export function blinkStats(map) {
  const pair = pairStats(map, LEFT_RIGHT_PAIRS.blink);
  return { level: pair.mean, left: pair.left, right: pair.right, unilateral: pair.diff > 0.25 };
}

function featureRound3(value) {
  return Math.round(value * 1000) / 1000;
}