/**
 * 纯逻辑：MediaPipe Face Landmarker 结果 → 可从单测验证的信号与事件。
 *
 * 约束来源：
 *   docs/weekend-modules.md  §5   回调只需 t_ms / event / quality / confidence
 *   docs/weekend-wire.md     §3   event ∈ mouth_motion|head_turn|model_result|unavailable
 *   contracts/events.v1.json      quality ∈ good|low|unavailable；unavailable ⇒ confidence=0
 *
 * 本文件不引用 DOM，因此能在 Node 里直接跑 `node --test`。
 */

/** 与 MediaPipe 的 52 个 ARKit 风格 blendshape 对齐；这里只取判断话轮需要的子集。 */
export const MOUTH_KEYS = [
  "jawOpen",
  "mouthClose",
  "mouthFunnel",
  "mouthPucker",
  "mouthStretchLeft",
  "mouthStretchRight",
  "mouthUpperUpLeft",
  "mouthUpperUpRight",
  "mouthLowerDownLeft",
  "mouthLowerDownRight",
];

export const BROW_KEYS = ["browInnerUp", "browDownLeft", "browDownRight"];
export const EYE_KEYS = ["eyeBlinkLeft", "eyeBlinkRight", "eyeWideLeft", "eyeWideRight"];

/** 关键点索引（MediaPipe 478 点模型）。 */
export const LM = {
  noseTip: 1,
  chin: 152,
  forehead: 10,
  leftEyeOuter: 33,
  leftEyeInner: 133,
  rightEyeInner: 362,
  rightEyeOuter: 263,
  leftIris: 468,
  rightIris: 473,
  leftEyeUpper: 159,
  leftEyeLower: 145,
  rightEyeUpper: 386,
  rightEyeLower: 374,
};

export const DEFAULT_THRESHOLDS = {
  /** blendshape 归一化分值超过它才算活动（实测：静默时残余约 0.02–0.05，故起判点要抬高） */
  mouthOn: 0.09,
  mouthOff: 0.055,
  /** 两次转头 episode 的最小间隔：正负交替的噪声不应连续触发 */
  headTurnCooldownMs: 0,
  /** 连续多少帧超过 mouthOn 才认定"在动嘴"，压住单帧噪声 */
  mouthFramesToArm: 2,
  /** 头部偏航（= 鼻尖相对脸框中心的位移 ×100）超过它就算"转头"；0.02 ≈ 2% 画幅宽 */
  yawOn: 2,
  yawOff: 0.8,
  /** 质量判定用的"偏头"阈值（比事件阈值宽，避免正常坐姿被判 low） */
  turnedYaw: 8,
  /** 有效人脸面积占画面的下限 */
  minFaceRatio: 0.02,
  /** 亮度 0-255 的下限 */
  minBrightness: 38,
  /** 亮度上限（过曝）：与 calibrate.js 的 maxBrightness 保持一致 */
  maxBrightness: 210,
  /** 判定"画面不可用"前允许的无人脸时长（毫秒） */
  faceGraceMs: 1200,
  /** 同类事件的最小间隔（冷却），避免一帧一条刷屏 */
  cooldownMs: 500,
  /** EMA 平滑系数 */
  smooth: 0.35,
  /** M5：滑动窗口长度（基线要求 0.5–1 秒），用于给出可解释的窗口统计 */
  windowMs: 600,
  /** M3：视线代理的"看向镜头"阈值（归一化偏移） */
  gazeCenter: 0.3,
  gazeVertical: 0.4,
  /** 自适应基线：起判点 = 静息基线 + mouthRise；释放点比起判低 mouthHysteresis */
  mouthRise: 0.12,
  mouthHysteresis: 0.035,
  /** 基线最多把起判点抬高多少（防止抬到永远触发不了） */
  mouthFloorMax: 0.25,
  /** 转头连续超阈帧数（1 帧尖峰不算转头） */
  headFramesToArm: 2,
  /** 慢速参考偏航的 EMA 系数：约 1.5 s 收敛，用来吸收"一直保持的姿势" */
  yawRefAlpha: 0.02,
  /** 快速转头：单帧角速度超过这个值就直接算一次转头（慢速参考来不及跟） */
  yawFastOn: 3.5,
  /** unavailable 的重复上报冷却：人脸检测抖动时不要刷屏 */
  unavailableCooldownMs: 1500,
  /** 人脸重新稳定这么久之后才允许再报一次 unavailable */
  faceStableMs: 600,
};

/** Categories[] → {name: score}；缺失值按 0 处理。 */
export function blendshapeMap(faceBlendshapes) {
  const out = {};
  const first = Array.isArray(faceBlendshapes) ? faceBlendshapes[0] : null;
  const categories = first && Array.isArray(first.categories) ? first.categories : [];
  for (const item of categories) {
    if (item && typeof item.categoryName === "string") {
      out[item.categoryName] = Number.isFinite(item.score) ? item.score : 0;
    }
  }
  return out;
}

export function sumScores(map, keys) {
  let total = 0;
  for (const key of keys) total += map[key] ?? 0;
  return total;
}

/**
 * 嘴部活动强度 0..1。
 * 说话时 jawOpen 与口型形变交替出现；静默时整组接近 0。
 * 注意 mouthClose 表示"唇闭合"，静默时也会很高，不能计入活动强度，
 * 它只作为"停声"的证据（见 mouthClosed）。
 */
export function mouthActivity(map) {
  // 真机静息数据：jawOpen p50=0.042、p99=0.131；但 pucker/stretch/upper/lower
  // 这些唇形通道在静息时也有 0.1–0.6 的噪声峰值，全部相加会把“没动”算成 0.3+ 活动
  // （36 s 静息曾刷出 58 次 mouth_motion）。嘴部活动只认“张口 + 漏斗”，唇形只做嘴型描述。
  return clamp01((map.jawOpen ?? 0) + (map.mouthFunnel ?? 0) * 0.5);
}

/** 唇闭合程度 0..1，用于"停声/说完"的佐证。 */
export function mouthClosed(map) {
  return clamp01((map.mouthClose ?? 0) + (map.mouthPressLeft ?? 0) * 0.5 + (map.mouthPressRight ?? 0) * 0.5);
}

/** 眨眼/瞪眼等眼部证据，用于"看回屏幕"这类代理信号，不单独发事件。 */
export function eyeActivity(map) {
  return clamp01((map.eyeBlinkLeft ?? 0) + (map.eyeBlinkRight ?? 0) + (map.eyeWideLeft ?? 0) * 0.5 + (map.eyeWideRight ?? 0) * 0.5);
}

export function browActivity(map) {
  return clamp01((map.browInnerUp ?? 0) + (map.browDownLeft ?? 0) * 0.5 + (map.browDownRight ?? 0) * 0.5);
}

function pick(landmarks, index) {
  const point = landmarks?.[index];
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  return point;
}

/** 人脸外接框（归一化坐标）。点不足时返回 null。 */
export function faceBox(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length === 0) return null;
  let x0 = 1;
  let y0 = 1;
  let x1 = 0;
  let y1 = 0;
  let count = 0;
  for (const point of landmarks) {
    if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) continue;
    x0 = Math.min(x0, point.x);
    y0 = Math.min(y0, point.y);
    x1 = Math.max(x1, point.x);
    y1 = Math.max(y1, point.y);
    count += 1;
  }
  if (count === 0) return null;
  return {
    x0,
    y0,
    x1,
    y1,
    width: x1 - x0,
    height: y1 - y0,
    area: Math.max(0, x1 - x0) * Math.max(0, y1 - y0),
    centerX: (x0 + x1) / 2,
    centerY: (y0 + y1) / 2,
  };
}

const dist = (a, b) => (a && b ? Math.hypot(a.x - b.x, a.y - b.y) : NaN);

/**
 * 头部姿态的几何代理（不用矩阵求逆，便于在日志里解释）：
 *   yaw   = 鼻尖相对两眼中点的横向偏移 / 双眼间距
 *   pitch = 鼻尖到"眼线"与"下巴"的距离比例
 * 返回弧度近似值；缺关键点时返回 null。
 */
export function headPose(landmarks) {
  // 占位点（0,0）不是真实关键点：否则“输入 0”会回读出 -16.47 这种伪偏航
  const isPlaceholder = (point) => point && point.x === 0 && point.y === 0;
  const nose = pick(landmarks, LM.noseTip);
  const lIn = pick(landmarks, LM.leftEyeInner);
  const rIn = pick(landmarks, LM.rightEyeInner);
  const lOut = pick(landmarks, LM.leftEyeOuter);
  const rOut = pick(landmarks, LM.rightEyeOuter);
  const chin = pick(landmarks, LM.chin);
  if (!nose || !lIn || !rIn || !chin) return null;
  if ([nose, lIn, rIn, chin].some(isPlaceholder)) return null;

  const eyeMidX = (lIn.x + rIn.x) / 2;
  const eyeMidY = (lIn.y + rIn.y) / 2;
  const eyeSpan = dist(lOut ?? lIn, rOut ?? rIn) || dist(lIn, rIn);
  if (!Number.isFinite(eyeSpan) || eyeSpan <= 0) return null;

  // 用眼间距归一：同姿态下人脸缩小一半，offset 与 eyeSpan 同比缩小，读数不变。
  // ×25 是为了让常见转头幅度与旧阈值（8）保持同一量级；代理值仍不写作角度。
  const yaw = ((nose.x - eyeMidX) / eyeSpan) * 25;

  const chinDx = Math.abs(chin.y - eyeMidY) || 1;
  const pitch = clampRange((nose.y - eyeMidY) / chinDx, 0, 1) * 2 - 1;

  // roll：两眼外角连线的倾角（度）。歪头就是这条线变斜。
  let roll = 0;
  if (rOut && lOut) {
    roll = (Math.atan2(rOut.y - lOut.y, rOut.x - lOut.x) * 180) / Math.PI;
  }
  return { yaw, pitch, roll, eyeSpan, noseX: nose.x, yawCenter: eyeMidX };
}

/**
 * M3：回视/视线代理（基线 §1.2「嘴部、头部和视线代理信号」、§6.1「回视的代理」）。
 *
 * 用虹膜中心相对眼框中心的偏移做代理：**不表示真实视点**，只表示"眼睛可能朝哪边"。
 * gazeX > 0 表示虹膜整体偏向画面右侧，gazeY > 0 表示偏下（范围 -1..1）。
 * 缺虹膜关键点时返回 null（低分辨率或模型差异会出现）。
 */
export function eyeGaze(landmarks) {
  const lOut = pick(landmarks, LM.leftEyeOuter);
  const lIn = pick(landmarks, LM.leftEyeInner);
  const rIn = pick(landmarks, LM.rightEyeInner);
  const rOut = pick(landmarks, LM.rightEyeOuter);
  const lIris = pick(landmarks, LM.leftIris);
  const rIris = pick(landmarks, LM.rightIris);
  if (!lOut || !lIn || !rIn || !rOut || !lIris || !rIris) return null;

  const leftWidth = Math.abs(lIn.x - lOut.x);
  const rightWidth = Math.abs(rOut.x - rIn.x);
  const halfWidth = (leftWidth + rightWidth) / 4; // 两只眼的"半宽"均值
  if (!Number.isFinite(halfWidth) || halfWidth <= 0) return null;

  const leftCenterX = (lOut.x + lIn.x) / 2;
  const rightCenterX = (rIn.x + rOut.x) / 2;
  const offsetX = (lIris.x - leftCenterX + (rIris.x - rightCenterX)) / 2;
  const gazeX = clampRange(offsetX / halfWidth, -1, 1);

  const lUp = pick(landmarks, LM.leftEyeUpper);
  const lDown = pick(landmarks, LM.leftEyeLower);
  const rUp = pick(landmarks, LM.rightEyeUpper);
  const rDown = pick(landmarks, LM.rightEyeLower);
  let gazeY = null;
  if (lUp && lDown && rUp && rDown) {
    const leftHeight = Math.abs(lDown.y - lUp.y);
    const rightHeight = Math.abs(rDown.y - rUp.y);
    const halfHeight = (leftHeight + rightHeight) / 4;
    if (halfHeight > 0) {
      const leftCenterY = (lUp.y + lDown.y) / 2;
      const rightCenterY = (rUp.y + rDown.y) / 2;
      const offsetY = (lIris.y - leftCenterY + (rIris.y - rightCenterY)) / 2;
      gazeY = clampRange(offsetY / halfHeight, -1, 1);
    }
  }

  // 实测：虹膜不可靠时 gazeX 会饱和在 ±1（12-04 录像 100% 帧都是 1.000）。
  // 这种值不能当"用户一直没看屏幕"，按契约"无虹膜时 gaze=null，不编造"处理。
  if (Math.abs(gazeX) >= 0.98) return null;
  // 来源必须显式标注：事件检测只接受虹膜来源（blendshape 回退值饱和不可信）
  return { gazeX: signalRound3(gazeX), gazeY: gazeY === null ? null : signalRound3(gazeY), source: "iris" };
}

/**
 * 用 blendshape 的 eyeLook* 估算视线方向（虹膜不可用时的回退）。
 *
 * MediaPipe 的虹膜点在不 refine 的情况下可能全是 0（实测 gazeX 饱和在 ±1），
 * 而 eyeLookOut/In/Up/Down 是模型直接输出的注视方向证据，量级稳定。
 *
 * 约定：gazeX > 0 表示看向用户自身的左侧（与 eyeLookOutLeft 一致），
 * 只用于"是否在屏"这类弱判断，不做精确角度。
 */
export function gazeFromBlendshapes(map) {
  if (!map || typeof map !== "object") return null;
  const outL = map.eyeLookOutLeft ?? 0;
  const inL = map.eyeLookInLeft ?? 0;
  const outR = map.eyeLookOutRight ?? 0;
  const inR = map.eyeLookInRight ?? 0;
  const upL = map.eyeLookUpLeft ?? 0;
  const upR = map.eyeLookUpRight ?? 0;
  const downL = map.eyeLookDownLeft ?? 0;
  const downR = map.eyeLookDownRight ?? 0;
  const any = outL + inL + outR + inR + upL + upR + downL + downR;
  if (any <= 0) return null;
  // 两只眼睛看向同一侧时，一只 out、另一只 in
  const horizontal = (outL + inR) / 2 - (inL + outR) / 2;
  const vertical = (upL + upR) / 2 - (downL + downR) / 2;
  // 与虹膜一致：饱和值不可信（实测真机导出里出现过常驻 ±1），按不可用处理
  if (Math.abs(horizontal) >= 0.98) return null;
  return {
    gazeX: clampRange(horizontal, -1, 1),
    gazeY: clampRange(vertical, -1, 1),
    source: "blendshape",
  };
}

/**
 * 画面质量分级。画面很暗、脸太小或被侧过去时给 low；
 * 完全看不到脸由 tracker 走 unavailable，不在这里判。
 */
export function assessQuality({ landmarks, brightness = null, thresholds = DEFAULT_THRESHOLDS, yawOffset = 0 }) {
  const reasons = [];
  const box = faceBox(landmarks);
  if (!box) return { quality: "unavailable", reasons: ["no_landmarks"], box: null };

  if (box.area < thresholds.minFaceRatio) reasons.push("face_too_small");
  if (typeof brightness === "number" && brightness < thresholds.minBrightness) reasons.push("too_dark");
  if (typeof brightness === "number" && brightness > (thresholds.maxBrightness ?? 255)) reasons.push("too_bright");

  const pose = headPose(landmarks);
  if (pose && Math.abs(pose.yaw - yawOffset) > (thresholds.turnedYaw ?? thresholds.yawOn)) reasons.push("turned_away");

  const low = reasons.length > 0;
  return { quality: low ? "low" : "good", reasons, box, pose };
}

/**
 * 事件跟踪器：把逐帧信号变成离散的 vision.event 观察值。
 *
 * push(frame) 返回 null 或 {t_ms, event, quality, confidence}；
 * 需要 model_result 的场合由外部调用 pushModelResult()。
 */
export function createSignalTracker(options = {}) {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...(options.thresholds ?? {}) };
  let smoothedMouth = 0;
  let mouthActive = false;
  let mouthAbove = 0;
  // 事件生命周期（契约 v2 用；v1 服务端忽略这些字段）
  let mouthStartMs = 0;
  let mouthPeak = 0;
  let mouthPeakMs = 0;
  let headTurned = false;
  let headAbove = 0;
  // 本次转头过程中的偏航峰值：没完全回正时，靠"从峰值回落"重新武装
  let headPeak = 0;
  let headStartMs = 0;
  let headPeakMs = 0;
  // 慢速参考偏航：跟随"当前保持的头部姿势"。转头事件 = 相对它的一次突变，
  // 这样既不需要人的绝对幅度很大，也不会因为"一直偏着头"而持续报。
  let yawRef = null;
  let prevYawSigned = null;
  // 上一帧的带符号角速度：转向反了（符号翻转）说明这一轮结束
  let prevYawDelta = 0;
  // 这一轮转头是否已经发过事件：一直偏着头不能按冷却反复发
  let headEmitted = false;
  let lastHeadEventAt = -Infinity;
  // 连续同方向帧：交替抖动方向每帧翻转，永远凑不满两帧，不会起 episode
  let headDir = 0;
  let headDirRun = 0;
  let yawOffset = 0;
  let lastFaceMs = -Infinity;
  let faceSince = null;
  let unavailableSent = false;
  let lastEmit = { mouth_motion: -Infinity, head_turn: -Infinity, unavailable: -Infinity };
  let firstMs = null;

  /** M4：最近一帧的判据快照，供调试面板显示"为什么这么判"。 */
  let lastDebug = {
    t_ms: 0,
    face: false,
    raw: 0,
    smoothed: 0,
    mouthActive: false,
    mouthAbove: 0,
    yaw: 0,
    yawSigned: 0,
    headTurned: false,
    quality: "unavailable",
    reasons: ["no_face"],
    brightness: null,
    faceRatio: 0,
    centerX: 0.5,
    gazeX: null,
    gazeY: null,
    lookingAtCamera: false,
    window: { ms: thresholds.windowMs, frames: 0, mean: 0, activeRatio: 0 },
  };

  /** M5：最近 windowMs 内的原始嘴部活动，用来给出可解释的窗口统计。 */
  const windowBuffer = [];

  /**
   * 无人脸/复位时的完整调试快照。不能靠展开上一帧 lastDebug 生成：
   * 否则会复制上一帧的亮度、视线和嘴部活动，看起来像丢脸后仍在推断情绪。
   * 当前帧未测到的字段一律写 null 或中性值。
   */
  function noFaceDebug(t, brightness, windowStats) {
    return {
      t_ms: t,
      face: false,
      raw: 0,
      smoothed: 0,
      mouthActive: false,
      mouthAbove: 0,
      yaw: 0,
      yawPeak: 0,
      yawRaw: 0,
      roll: 0,
      yawRatio: 0,
      eyeSpan: 0,
      yawDev: 0,
      yawSpeed: 0,
      yawDelta: 0,
      headSignal: 0,
      yawSigned: 0,
      headTurned: false,
      quality: "unavailable",
      reasons: ["no_face"],
      brightness: typeof brightness === "number" ? Math.round(brightness) : null,
      faceRatio: 0,
      centerX: 0.5,
      centerY: 0.5,
      gazeX: null,
      gazeY: null,
      lookingAtCamera: false,
      window: windowStats ?? { ms: thresholds.windowMs, frames: 0, mean: 0, activeRatio: 0, floor: 0 },
      mouthFloor: 0,
      mouthGateOn: thresholds.mouthOn,
      mouthGateOff: thresholds.mouthOff,
    };
  }

  function updateWindow(t, raw) {
    windowBuffer.push({ t, raw });
    const cutoff = t - thresholds.windowMs;
    while (windowBuffer.length && windowBuffer[0].t < cutoff) windowBuffer.shift();
    const count = windowBuffer.length || 1;
    const total = windowBuffer.reduce((sum, item) => sum + item.raw, 0);
    const active = windowBuffer.filter((item) => item.raw >= thresholds.mouthOn).length;
    return {
      ms: thresholds.windowMs,
      frames: windowBuffer.length,
      mean: signalRound3(total / count),
      activeRatio: signalRound3(active / count),
      floor: signalRound3(quantile(windowBuffer.map((item) => item.raw), 0.25)),
    };
  }

  /**
   * 自适应基线：静息时 blendshape 本身就有非零值（不同人差异很大，实测可到 0.1–0.2）。
   * 用最近窗口的 25% 分位当作"这个人静息时的水平"，起判点抬到基线以上，
   * 避免不动也在报 mouth_motion。上限封顶，防止把阈值抬到永远触发不了。
   */
  function mouthGate() {
    const floor = quantile(windowBuffer.map((item) => item.raw), 0.25);
    const cap = thresholds.mouthOn + thresholds.mouthFloorMax;
    const on = Math.min(cap, Math.max(thresholds.mouthOn, floor + thresholds.mouthRise));
    const off = Math.max(thresholds.mouthOff, on - thresholds.mouthHysteresis);
    return { floor: signalRound3(floor), on: signalRound3(on), off: signalRound3(off) };
  }

  function quantile(values, q) {
    if (!values.length) return 0;
    const sorted = [...values].sort((a, b) => a - b);
    const index = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * (sorted.length - 1))));
    return sorted[index];
  }

  /** 个人头部偏航基线：正脸不等于 0，不同人差异很大 */
  function setYawBaseline(value) {
    yawOffset = Number.isFinite(value) ? value : 0;
    headTurned = false;
    headAbove = 0;
    headEmitted = false;
    headPeak = 0;
    headStartMs = 0;
    headPeakMs = 0;
    headDir = 0;
    headDirRun = 0;
    yawRef = null;
    prevYawSigned = null;
    prevYawDelta = 0;
  }

  function reset() {
    smoothedMouth = 0;
    mouthActive = false;
    mouthAbove = 0;
    mouthStartMs = 0;
    mouthPeak = 0;
    mouthPeakMs = 0;
    headTurned = false;
    headAbove = 0;
    // 断流/过期复位必须清空头转内部状态：否则 headEmitted 仍为 true，
    // 下一次转头永远不再发 head_turn start（事件丢失）
    headEmitted = false;
    headPeak = 0;
    headStartMs = 0;
    headPeakMs = 0;
    headDir = 0;
    headDirRun = 0;
    yawRef = null;
    prevYawSigned = null;
    prevYawDelta = 0;
    lastHeadEventAt = -Infinity;
    lastFaceMs = -Infinity;
    unavailableSent = false;
    lastEmit = { mouth_motion: -Infinity, head_turn: -Infinity, unavailable: -Infinity };
    firstMs = null;
    windowBuffer.length = 0;
    lastDebug = noFaceDebug(null, null, null);
  }

  /** 只读快照：不参与判定，纯给调试面板/日志用。 */
  function debug() {
    return { ...lastDebug };
  }

  /**
   * @param {object} frame
   * @param {number} frame.t_ms        浏览器单调时钟（毫秒）
   * @param {object[]|null} frame.landmarks  第一张脸的关键点
   * @param {object[]|null} frame.blendshapes MediaPipe 的 Classifications[]
   * @param {number|null} frame.brightness 0-255
   */
  function push(frame) {
    const t = frame.t_ms;
    if (firstMs === null) firstMs = t;
    const hasFace = Array.isArray(frame.landmarks) && frame.landmarks.length > 0;

    if (!hasFace) {
      faceSince = null;
      // 从未见过脸时从第一帧开始计时，避免一开页面就报不可用
      const base = lastFaceMs === -Infinity ? firstMs : lastFaceMs;
      const gap = t - base;
      lastDebug = noFaceDebug(t, frame.brightness, updateWindow(t, 0));
      if (!unavailableSent && gap >= thresholds.faceGraceMs && t - lastEmit.unavailable >= thresholds.unavailableCooldownMs) {
        unavailableSent = true;
        lastEmit.unavailable = t;
        return { t_ms: t, event: "unavailable", quality: "unavailable", confidence: 0 };
      }
      return null;
    }

    lastFaceMs = t;
    // 只有人脸稳定存在一段时间后，才允许重新武装 unavailable：
    // 检测偶尔丢一两帧很常见，否则会反复上报
    if (faceSince === null) faceSince = t;
    if (unavailableSent && t - faceSince >= thresholds.faceStableMs) unavailableSent = false;

    const map = blendshapeMap(frame.blendshapes);
    const raw = mouthActivity(map);
    smoothedMouth = smoothedMouth + (raw - smoothedMouth) * thresholds.smooth;

    const { quality, reasons, box } = assessQuality({
      landmarks: frame.landmarks,
      brightness: frame.brightness,
      thresholds,
      yawOffset,
    });
    // 调度器降级时丢姿态（先丢它、再丢手势），脸的关键点与表情不受影响
    const allowPose = !frame.plan || frame.plan.pose !== false;
    const pose = allowPose ? headPose(frame.landmarks) : null;
    const gaze = eyeGaze(frame.landmarks);
    const windowStats = updateWindow(t, raw);

    // 嘴部：起判点按"这个人静息时的基线"自适应抬高，再用「原始值连续 N 帧超阈」消抖。
    // 释放用 EMA 回落 + 原始值同时低，避免在阈值附近抖动。
    const gate = mouthGate();
    let mouthEndedEvent = null;
    let headEndedEvent = null;
    if (!mouthActive) {
      if (raw >= gate.on) {
        mouthAbove += 1;
        if (mouthAbove >= thresholds.mouthFramesToArm) {
          mouthActive = true;
          mouthStartMs = t;
          mouthPeak = raw;
          mouthPeakMs = t;
        }
      } else {
        mouthAbove = 0;
      }
    } else {
      if (raw > mouthPeak) {
        mouthPeak = raw;
        mouthPeakMs = t;
      }
      if (smoothedMouth <= gate.off && raw <= gate.off) {
        mouthActive = false;
        mouthAbove = 0;
        mouthEndedEvent = {
          t_ms: t,
          event: "mouth_motion",
          quality,
          confidence: signalRound3(clamp01(mouthPeak)),
          phase: "end",
          start_ms: mouthStartMs,
          peak_ms: mouthPeakMs,
          peak_value: signalRound3(clamp01(mouthPeak)),
          end_ms: t,
          duration_ms: t - mouthStartMs,
        };
      }
    }

    // 头部：只在"从回正到偏开"的跨越时刻发一条
    const yaw = pose ? Math.abs(pose.yaw - yawOffset) : 0;
    const yawSigned = pose ? pose.yaw : 0;
    const yawRefNext = pose
      ? (yawRef === null ? yawSigned : yawRef + (yawSigned - yawRef) * thresholds.yawRefAlpha)
      : yawRef;
    const yawDev = pose ? Math.abs(yawSigned - (yawRefNext ?? yawSigned)) : 0;
    // 角速度：快速转头时参考来不及跟，靠它兜住（噪声一般在 0.03 以下）
    const yawDelta = pose && prevYawSigned !== null ? yawSigned - prevYawSigned : 0;
    const yawSpeed = Math.abs(yawDelta);
    // 起判只用相对参考的偏移：帧间速度会把 1% 的左右抖动放大成“转头”
    const headSignal = yawDev;
    // 比较结束后再更新，避免自己和自己比
    const lastDelta = prevYawDelta;

    if (!mouthEndedEvent) {
      if (pose) {
        // 慢速参考跟随当前姿势；dev = 相对它的瞬时偏移（转头就是一次 dev 突变）
        yawRef = yawRefNext;
        prevYawSigned = yawSigned;
      }
      if (!headTurned) {
        // 起判要“同一方向连续两帧”：单帧尖峰与正负交替都不算转头。
        const dir = pose ? Math.sign(yawSigned - (yawRef ?? yawSigned)) : 0;
        if (headSignal >= thresholds.yawOn && dir !== 0) {
          if (dir === headDir) headDirRun += 1;
          else { headDir = dir; headDirRun = 1; }
          if (headDirRun >= thresholds.headFramesToArm) {
            headTurned = true;
            lastHeadEventAt = t;
            headPeak = headSignal;
            headStartMs = t;
            headPeakMs = t;
          }
        } else {
          headDir = 0;
          headDirRun = 0;
        }
      } else {
        if (headSignal > headPeak) {
          headPeak = headSignal;
          headPeakMs = t;
        }
        // 释放：偏移回到静息水平，或头已经回到绝对中心（基线已归零），
        // 且没有正在发生的大幅移动。这样"转右→回正→转左"不会只报一次。
        const centered = Math.abs(yawSigned) <= thresholds.yawOff;
        // 换向：上一帧在往一个方向转、这一帧往反方向转。
        // 连续左右扫头时速度始终不小，靠它把"每一次转头"切开。
        const reversed =
          Math.sign(yawDelta) !== 0 &&
          Math.sign(lastDelta) !== 0 &&
          Math.sign(yawDelta) !== Math.sign(lastDelta) &&
          Math.abs(lastDelta) >= thresholds.yawFastOn * 0.5 &&
          Math.abs(yawDelta) >= thresholds.yawOn * 0.5;
        if ((yawDev <= thresholds.yawOff || centered || reversed) && (yawSpeed <= 0.12 || reversed)) {
          const wasEmitted = headEmitted;
          headTurned = false;
          lastHeadEventAt = t;
          headAbove = 0;
          headEmitted = false;
          headEndedEvent = wasEmitted
            ? {
              t_ms: t,
              event: "head_turn",
              quality,
              confidence: signalRound3(clamp01(headPeak / 10)),
              phase: "end",
              start_ms: headStartMs,
              peak_ms: headPeakMs,
              peak_value: signalRound3(headPeak),
              end_ms: t,
              duration_ms: t - headStartMs,
            }
            : null;
          headPeak = 0;
        }
      }
      if (pose && !headEndedEvent) prevYawDelta = yawDelta;
    }

    // M4：每帧都更新调试快照（含命中的具体依据），与是否发事件无关
    lastDebug = {
      t_ms: t,
      face: true,
      raw: signalRound3(raw),
      smoothed: signalRound3(smoothedMouth),
      mouthActive,
      mouthAbove,
      yaw: signalRound3(yaw),
      // 本轮流头的峰值偏航：现场调阈值时最有用
      yawPeak: signalRound3(headPeak),
      // 最原始的输入：用来区分"帧没更新"与"算法算错"
      yawRaw: pose ? signalRound3(pose.yaw) : 0,
      roll: pose ? signalRound3(pose.roll ?? 0) : 0,
      yawRatio: pose ? signalRound3(pose.yawRatio ?? 0) : 0,
      eyeSpan: pose ? signalRound3(pose.eyeSpan ?? 0) : 0,
      yawDev: signalRound3(yawDev),
      yawSpeed: signalRound3(yawSpeed),
      yawDelta: signalRound3(yawDelta),
      headSignal: signalRound3(headSignal),
      // 带符号的原始偏航：个人基线要它，取绝对值会丢符号
      yawSigned: pose ? signalRound3(pose.yaw) : 0,
      headTurned,
      quality,
      reasons: reasons.length ? reasons : [],
      brightness: typeof frame.brightness === "number" ? Math.round(frame.brightness) : null,
      faceRatio: box ? signalRound3(box.area) : 0,
      centerX: box ? signalRound3(box.centerX) : 0.5,
      centerY: box ? signalRound3(box.centerY) : 0.5,
      // M3：视线代理（不是真实视点，只表示"眼睛可能朝哪边"）
      gazeX: gaze ? gaze.gazeX : null,
      gazeY: gaze ? gaze.gazeY : null,
      lookingAtCamera: gaze
        ? Math.abs(gaze.gazeX) <= thresholds.gazeCenter &&
          (gaze.gazeY === null || Math.abs(gaze.gazeY) <= thresholds.gazeVertical)
        : false,
      // M5：最近 windowMs 的窗口统计
      window: windowStats,
      // 自适应基线：静息水平与当前起判点，便于解释"为什么没触发/为什么触发了"
      mouthFloor: gate.floor,
      mouthGateOn: gate.on,
      mouthGateOff: gate.off,
    };

    // 低光/过曝/脸太小等不可信帧只在本地更新状态机和调试值，不产生任何肯定动作观察；
    // 既有外发活动的撤销由 devices/emotion 按同一快照发协议终止或 unavailable（V007）。
    // 单纯偏头（turned_away）本身就是 head_turn 的判据来源，保持原转头事件行为。
    if (quality !== "good" && reasons.some((reason) => reason !== "turned_away")) return null;

    // 结束事件也必须在返回前留下当帧调试值，不能沿用上一帧的 lastDebug。
    if (mouthEndedEvent) return mouthEndedEvent;
    if (headEndedEvent) return headEndedEvent;

    if (mouthActive && t - lastEmit.mouth_motion >= thresholds.cooldownMs) {
      lastEmit.mouth_motion = t;
      return {
        t_ms: t,
        event: "mouth_motion",
        quality,
        confidence: signalRound3(clamp01(Math.max(raw, smoothedMouth))),
        // 持续张嘴：按冷却刷新同一条事件（start 不变、peak 更新、尚未结束）
        phase: "start",
        start_ms: mouthStartMs,
        peak_ms: mouthPeakMs,
        peak_value: signalRound3(clamp01(mouthPeak)),
        end_ms: null,
      };
    }

    if (headTurned && !headEmitted) {
      headEmitted = true;
      lastEmit.head_turn = t;
      return {
        t_ms: t,
        event: "head_turn",
        quality,
        confidence: signalRound3(clamp01(yaw / (thresholds.yawOn * 2))),
        phase: "start",
        start_ms: headStartMs,
        peak_ms: headPeakMs,
        peak_value: signalRound3(headPeak),
        end_ms: null,
      };
    }

    return null;
  }

  /**
   * 扩类分类器给出结果时调用（郭子毅的 predict.py 或浏览器端分类器）。
   * labels 必须非空，model_version 必须来自权重包清单。
   */
  /** 过程量字段（FR1/FR2）：随 model_result 一起下发，契约未升版前由服务端忽略 */
  const EXTENDED_KEYS = [
    "regions", "asym", "intensity", "affect", "events", "blink", "gaze", "head",
    "emission_status", "label_version", "source",
  ];

  function pushModelResult({ t_ms, labels, model_version, quality = "good", classification_status, ...rest }) {
    if (!Array.isArray(labels) || labels.length === 0) {
      throw new Error("model_result requires non-empty labels");
    }
    if (typeof model_version !== "string" || model_version.length === 0) {
      throw new Error("model_result requires model_version");
    }
    if (labels.some((item) => !item || typeof item.label_id !== "string" || !item.label_id ||
        !Number.isFinite(item.score) || item.score < 0 || item.score > 1)) {
      throw new Error("model_result requires non-empty label ids and raw scores in 0..1");
    }
    if (classification_status !== undefined && !["ok", "unknown"].includes(classification_status)) {
      throw new Error("model_result requires classification_status ok or unknown");
    }
    return {
      t_ms,
      event: "model_result",
      quality,
      confidence: Math.max(...labels.map(({ score }) => score)),
      labels: labels.map(({ label_id, score }) => ({ label_id, score })),
      model_version,
      ...(classification_status === undefined ? {} : { classification_status }),
      // 过程量：只带调用方真的给了的字段，避免无意义地撑大每一帧
      ...Object.fromEntries(EXTENDED_KEYS.filter((key) => rest[key] !== undefined).map((key) => [key, rest[key]])),
    };
  }

  return {
    push,
    pushModelResult,
    setYawBaseline,
    reset,
    /** M4：最近一帧的判据快照（含 reasons），供调试面板显示“为什么这么判” */
    debug,
    get state() {
      return { smoothedMouth, mouthActive, headTurned, unavailableSent };
    },
  };
}

export function clampRange(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

export function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

export function signalRound3(value) {
  return Math.round(value * 1000) / 1000;
}