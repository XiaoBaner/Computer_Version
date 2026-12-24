/**
 * M2：加载期视觉校准（docs/demo-development-baseline.md §2）。
 *
 * 页面加载时取相机约 1–2 秒画面，回答四个问题，供页面设定角色初始注视与构图：
 *   1. 人脸可见性（有多少帧真的看到脸）
 *   2. 取景（脸在画面里的位置与占比 → 太远 / 太近 / 偏左偏右）
 *   3. 侧脸（头部偏航的均值与最大值）
 *   4. 光照（平均亮度 → 太暗 / 正常 / 过曝）
 *
 * 纯逻辑，不碰 DOM；采样由 index.js 的逐帧循环喂进来（复用同一个模型，不额外加载）。
 */

import { regionStats } from "./emotion/features.js";

export const DEFAULT_CALIBRATION = {
  /** 采样窗口，落在基线要求的 1–2 秒内 */
  durationMs: 1500,
  /** 少于此帧数就判“没采到” */
  minFrames: 6,
  /** 与 signals.js 的阈值保持一致 */
  minFaceRatio: 0.02,
  minBrightness: 38,
  maxBrightness: 210,
  /** 偏航超过它算侧脸（鼻尖偏移×100，与 signals.js 的 turnedYaw 一致） */
  turnedYaw: 8,
};

export function createCalibration(options = {}) {
  // 支持 { thresholds: {...} } 的写法：与逐帧判据共用同一组阈值
  const { thresholds = {}, ...rest } = options ?? {};
  const settings = { ...DEFAULT_CALIBRATION, ...thresholds, ...rest };
  const samples = [];
  let startedAt = null;
  let finished = false;
  let insufficient = false;

  function add(sample) {
    if (finished) return;
    if (!sample || typeof sample.t_ms !== "number") return;
    if (startedAt === null) startedAt = sample.t_ms;
    samples.push({
      t_ms: sample.t_ms,
      face: Boolean(sample.face),
      quality: sample.quality ?? (sample.face ? "good" : "unavailable"),
      faceRatio: Number.isFinite(sample.faceRatio) ? sample.faceRatio : 0,
      brightness: Number.isFinite(sample.brightness) ? sample.brightness : null,
      yaw: Number.isFinite(sample.yaw) ? sample.yaw : 0,
      centerX: Number.isFinite(sample.centerX) ? sample.centerX : 0.5,
      gazeX: Number.isFinite(sample.gazeX) ? sample.gazeX : null,
      // 52 维原值（可选）：有它才能算个人基线；没有则只做画质校准
      values: sample.values && typeof sample.values === "object" ? sample.values : null,
    });
    if (sample.t_ms - startedAt >= settings.durationMs) {
      finished = true;
      // 自然超时与 finish() 同口径：样本不足一律判 insufficient，不能拿几帧建基线
      if (samples.length < settings.minFrames) insufficient = true;
    }
  }

  function done() {
    if (finished) return true;
    // 兜底：调用方明确结束（例如只有 3 帧但已经超时）
    return samples.length >= settings.minFrames && startedAt !== null &&
      samples[samples.length - 1].t_ms - startedAt >= settings.durationMs;
  }

  function result() {
    return summarize(samples, { ...settings, insufficient: insufficient || samples.length < settings.minFrames });
  }

  return {
    add,
    done,
    result,
    get frames() {
      return samples.length;
    },
    /** 采样窗口用满或被显式结束；帧数不足时标记 insufficient，不能算校准通过 */
    finish() {
      if (samples.length < settings.minFrames) insufficient = true;
      finished = true;
    },
  };
}

function mean(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** 把采样序列汇总成页面可用的结论。 */
export function summarize(samples, options = {}) {
  const settings = { ...DEFAULT_CALIBRATION, ...(options ?? {}) };
  const total = samples.length;
  if (total === 0) {
    return { ok: false, verdict: "unavailable", reason: "no_frames", frames: 0 };
  }

  const faces = samples.filter((sample) => sample.face);
  const visibility = faces.length / total;
  // 要求 60% 以上的采样帧能看到脸：一半时间看不到，说明取景或光照有问题，不能作为"可用"结论
  if (visibility < 0.6) {
    return {
      ok: false,
      verdict: "unavailable",
      reason: "face_missing",
      frames: total,
      visibility: calibrateRound3(visibility),
      advice: "确认摄像头对着人、光线足够，再重新打开页面；期间角色仍可只用文字/语音开场。",
    };
  }

  const ratios = faces.map((sample) => sample.faceRatio);
  const brightnesses = faces.map((sample) => sample.brightness).filter((value) => value !== null);
  const yaws = faces.map((sample) => Math.abs(sample.yaw));
  const centers = faces.map((sample) => sample.centerX);
  const gazes = faces.map((sample) => sample.gazeX).filter((value) => value !== null);

  const faceRatio = { mean: calibrateRound3(mean(ratios) ?? 0), min: calibrateRound3(Math.min(...ratios)), max: calibrateRound3(Math.max(...ratios)) };
  const brightness = brightnesses.length ? calibrateRound3(mean(brightnesses)) : null;
  const yaw = { mean: calibrateRound3(mean(yaws) ?? 0), max: calibrateRound3(Math.max(...yaws)) };
  const centerX = calibrateRound3(mean(centers) ?? 0.5);
  const gazeX = gazes.length ? calibrateRound3(mean(gazes)) : null;

  const reasons = [];
  if (settings.insufficient) {
    return {
      ok: false,
      verdict: "insufficient_samples",
      reasons: ["insufficient_samples"],
      frames: samples.length,
      baseline: null,
      advice: "有效帧不足，请保持正脸 1–2 秒后重试；期间角色仍可用文字/语音。",
    };
  }
  if (brightness !== null && brightness < settings.minBrightness) reasons.push("too_dark");
  if (brightness !== null && brightness > settings.maxBrightness) reasons.push("too_bright");
  if (faceRatio.mean < settings.minFaceRatio) reasons.push("face_too_small");
  if (yaw.mean > settings.turnedYaw) reasons.push("turned_away");

  const verdict = reasons.length === 0 ? "good" : reasons.includes("face_too_small") || reasons.includes("turned_away") ? "unavailable" : "low";

  // 52 维个人基线：只在"好帧"上取中位数（中位数抗单帧抖动与偶发怪表情）
  const baseline = buildBaseline(faces, settings);
  // 头部偏航基线：只看"有脸"的帧，不看质量——否则质量被判 low 时永远采不到 good 帧，
  // 基线就永远建立不起来（实测会死锁：偏头→low→没有基线→一直偏头）
  const yawBaseline = {
    mean: calibrateRound3(mean(faces.map((sample) => Math.abs(sample.yaw))) ?? 0),
    signed: calibrateRound3(mean(faces.map((sample) => sample.yaw)) ?? 0),
  };

  /** 给页面的动作建议（角色初始注视与构图） */
  const guidance = {
    distance: faceRatio.mean < 0.03 ? "far" : faceRatio.mean > 0.28 ? "near" : "ok",
    lighting: brightness === null ? "unknown" : brightness < settings.minBrightness ? "dark" : brightness > settings.maxBrightness ? "bright" : "ok",
    lookAt: centerX < 0.42 ? "right_of_frame" : centerX > 0.58 ? "left_of_frame" : "center",
    headPose: yaw.mean > settings.turnedYaw ? "turned" : "front",
    gaze: gazeX === null ? "unknown" : Math.abs(gazeX) <= 0.3 ? "at_camera" : "away",
    /** 角色开场时的初始注视方向（页面可直接用） */
    initialGaze: centerX < 0.42 ? "left" : centerX > 0.58 ? "right" : "center",
    /** 是否建议从首轮就让视觉参与话轮判定 */
    engageFromFirstTurn: verdict === "good",
  };

  return {
    ok: verdict === "good",
    verdict,
    reasons,
    frames: total,
    faceFrames: faces.length,
    visibility: calibrateRound3(visibility),
    faceRatio,
    brightness,
    yaw,
    centerX,
    gazeX,
    guidance,
    /** 52 维个人基线（供 intensity 使用）；没有 blendshape 时为 null */
    baseline,
    /** 偏航基线：只要看到脸就有，用来消除"天生偏头" */
    yawBaseline,
    advice:
      verdict === "good"
        ? "画面可用，可从首轮起让视觉参与话轮判定。"
        : "画面质量不足，建议先按音频与文本策略开场，等用户调整后再让视觉参与。",
  };
}

/**
 * 52 维个人基线：对"好帧"逐维取中位数，再聚合成四区域的 mean/peak。
 * 只保留在内存里，不落库（文档 §0.4 隐私硬约束）。
 */
function buildBaseline(faces, settings) {
  const withValues = faces.filter((sample) => sample.values);
  const goodFrames = withValues.filter((sample) => sample.quality === "good");
  // 好帧优先；但如果一个人的正脸本身被判 low（偏头/偏暗），好帧可能一帧都没有，
  // 这时退化为"有原值的帧"，否则基线永远建立不起来（偏头 → low → 无基线 死锁）
  const chosen = goodFrames.length >= Math.min(3, settings.minFrames) ? goodFrames : withValues;
  if (chosen.length < Math.min(3, settings.minFrames)) return null;

  const keys = new Set();
  for (const frame of chosen) for (const key of Object.keys(frame.values)) keys.add(key);

  const values = {};
  for (const key of keys) {
    const series = chosen
      .map((frame) => frame.values[key])
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
    if (!series.length) continue;
    values[key] = calibrateRound3(series[Math.floor(series.length / 2)]);
  }
  if (Object.keys(values).length === 0) return null;

  return {
    frames: chosen.length,
    values,
    // 头部偏航：mean 是 |yaw| 的均值，signed 用来做个人基线偏移
    yaw: { mean: calibrateRound3(mean(faces.map((s) => Math.abs(s.yaw))) ?? 0), signed: calibrateRound3(mean(faces.map((s) => s.yaw)) ?? 0) },
    // 与 features.regionStats 同口径的区域聚合，直接喂给 intensity()
    regions: regionStats(values),
  };
}

/**
 * 判断当前帧是否已经偏离校准时的条件（光照/姿态/取景大幅变化 → 需要重采）。
 * 只比较会影响 blendshape 数值的条件，不比较情绪相关量。
 */
export function isDrifted(sample, calibration, thresholds = {}) {
  if (!sample || !calibration) return { stale: false, reasons: [] };
  const limits = {
    brightnessDelta: 35,
    yawDelta: 5,
    faceRatioRatio: 0.5,
    ...thresholds,
  };
  const reasons = [];

  if (Number.isFinite(sample.brightness) && Number.isFinite(calibration.brightness)) {
    if (Math.abs(sample.brightness - calibration.brightness) > limits.brightnessDelta) reasons.push("lighting_changed");
  }
  // 注意：必须比较**带符号的原始偏航**。若拿已扣除基线的相对偏航去比绝对基线，
  // 校准后 yaw 会变成 0，而基线是 0.6，于是立刻判成 pose_changed，导致反复重采。
  const baseYaw = calibration.yawBaseline?.signed ?? calibration.yaw?.signed ?? 0;
  const sampleYaw = Number.isFinite(sample.yawSigned)
    ? sample.yawSigned
    : Number.isFinite(sample.yaw)
      ? sample.yaw
      : null;
  if (sampleYaw !== null && Number.isFinite(baseYaw)) {
    if (Math.abs(sampleYaw - baseYaw) > limits.yawDelta) reasons.push("pose_changed");
  }
  if (Number.isFinite(sample.faceRatio) && Number.isFinite(calibration.faceRatio?.mean) && calibration.faceRatio.mean > 0) {
    if (sample.faceRatio / calibration.faceRatio.mean < limits.faceRatioRatio) reasons.push("framing_changed");
  }
  return { stale: reasons.length > 0, reasons };
}

function calibrateRound3(value) {
  return Math.round(value * 1000) / 1000;
}