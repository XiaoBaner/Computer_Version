const WORKER_VERSION = "130f5d77e1c47688";
/** 生成文件：不要直接编辑。源文件是 signals.js + calibrate.js + emotion/*.js + emotion.js + pipeline.js + worker.classic.body.js */
/* eslint-disable */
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
const MOUTH_KEYS = [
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

const BROW_KEYS = ["browInnerUp", "browDownLeft", "browDownRight"];
const EYE_KEYS = ["eyeBlinkLeft", "eyeBlinkRight", "eyeWideLeft", "eyeWideRight"];

/** 关键点索引（MediaPipe 478 点模型）。 */
const LM = {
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

const DEFAULT_THRESHOLDS = {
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
function blendshapeMap(faceBlendshapes) {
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

function sumScores(map, keys) {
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
function mouthActivity(map) {
  // 真机静息数据：jawOpen p50=0.042、p99=0.131；但 pucker/stretch/upper/lower
  // 这些唇形通道在静息时也有 0.1–0.6 的噪声峰值，全部相加会把“没动”算成 0.3+ 活动
  // （36 s 静息曾刷出 58 次 mouth_motion）。嘴部活动只认“张口 + 漏斗”，唇形只做嘴型描述。
  return clamp01((map.jawOpen ?? 0) + (map.mouthFunnel ?? 0) * 0.5);
}

/** 唇闭合程度 0..1，用于"停声/说完"的佐证。 */
function mouthClosed(map) {
  return clamp01((map.mouthClose ?? 0) + (map.mouthPressLeft ?? 0) * 0.5 + (map.mouthPressRight ?? 0) * 0.5);
}

/** 眨眼/瞪眼等眼部证据，用于"看回屏幕"这类代理信号，不单独发事件。 */
function eyeActivity(map) {
  return clamp01((map.eyeBlinkLeft ?? 0) + (map.eyeBlinkRight ?? 0) + (map.eyeWideLeft ?? 0) * 0.5 + (map.eyeWideRight ?? 0) * 0.5);
}

function browActivity(map) {
  return clamp01((map.browInnerUp ?? 0) + (map.browDownLeft ?? 0) * 0.5 + (map.browDownRight ?? 0) * 0.5);
}

function pick(landmarks, index) {
  const point = landmarks?.[index];
  if (!point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  return point;
}

/** 人脸外接框（归一化坐标）。点不足时返回 null。 */
function faceBox(landmarks) {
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
function headPose(landmarks) {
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
function eyeGaze(landmarks) {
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
function gazeFromBlendshapes(map) {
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
function assessQuality({ landmarks, brightness = null, thresholds = DEFAULT_THRESHOLDS, yawOffset = 0 }) {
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
function createSignalTracker(options = {}) {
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

function clampRange(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function signalRound3(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * 会话级聚合（12 秒观测窗口的另一半：短/中/长三窗）。
 *
 * 对应《组内工作要求更新-2026-12-09》§2.6 与《long-dialogue-division-review》§5.4 P0-1：
 * 视觉侧只给**摘要**，不给原始帧、关键点或逐帧序列。
 *
 * 输出字段（供 `ctx['vision_state']` 消费）：
 *   engagement, affect_trend, presence_ratio, gaze_on_ratio, mouth_active_ratio,
 *   head_turn_ratio, blink_count, blink_rate_per_min, blink_last_ms,
 *   confidence, source:'vision-aggregate-v1', updated_at,
 *   presence_at, motion_at
 *
 * 设计约束：
 * - 固定环形缓冲，10 分钟内存不增长（不 push 到无限数组）；
 * - 只累计计数/时间戳，不保存人脸点、图像或 52 维原值；
 * - 视觉摘要**不得**包含"结束/打断"这类控制字段，避免视觉单独触发结束。
 */

const DEFAULT_SOURCE = "vision-aggregate-v1";

/**
 * @param {{shortMs?:number, midMs?:number, longMs?:number, expectedIntervalMs?:number}} [options]
 */
function createSessionWindow({
  shortMs = 2000,
  midMs = 12000,
  longMs = 60000,
  expectedIntervalMs = 83,
} = {}) {
  // 环形缓冲容量：按最长窗口 + 20% 余量；超出后覆盖最旧样本，内存恒定。
  const capacity = Math.max(32, Math.ceil((longMs / expectedIntervalMs) * 1.2));
  const samples = new Array(capacity).fill(null);
  let cursor = 0;
  let count = 0;

  let presenceAt = null;
  let motionAt = null;
  let blinkAt = null;

  function push(sample) {
    if (!sample || !Number.isFinite(sample.t_ms)) return;
    const frame = {
      t: sample.t_ms,
      face: Boolean(sample.facePresent),
      good: sample.quality === "good",
      unavailable: sample.quality === "unavailable",
      gazeOn: sample.gazeOn === true,
      // 没有脸就没有可信的视线：即使调用方给了 gazeOn 也不计入
      gazeKnown: sample.facePresent === true && sample.gazeOn !== null && sample.gazeOn !== undefined,
      gazeSource: sample.gazeSource ?? null,
      gazeX: Number.isFinite(sample.gazeX) ? sample.gazeX : null,
      mouth: sample.mouthActive === true,
      headTurned: sample.headTurned === true,
  blinkActive: sample.blinkActive === true,
      valence: Number.isFinite(sample.affect?.valence) ? sample.affect.valence : null,
    };
    // 先取上一帧再写入：cursor 前进后 samples[(cursor-1)] 正是当前帧自身
    const prev = count > 0 ? samples[(cursor - 1 + capacity) % capacity] : null;
    samples[cursor] = frame;
    cursor = (cursor + 1) % capacity;
    count = Math.min(count + 1, capacity);

    // presence：有人脸且质量不是 unavailable 就刷新。
    // 之前要求 quality=good，结果"转头超过 turnedYaw"被判 low 时在场直接掉 0，
    // 与验收要求"转头不清空在场"冲突（见 2026-12-11 六场景数据）。
    // 人确实在画面里 → 算在场；数据能不能用于判断由 quality 比例单独体现。
    if (frame.face && !frame.unavailable) presenceAt = frame.t;
    // 动作：嘴部活动或转头都算（presence 不受转头影响，只由 face+good 决定）
    if (frame.mouth || frame.headTurned) motionAt = frame.t;
    // 眨眼：只在 0→1 的上升沿计数，避免一次闭眼被多帧重复统计
    if (frame.blinkActive && (!prev || !prev.blinkActive)) blinkAt = frame.t;
  }

  function recent(t, windowMs) {
    const start = t - windowMs;
    const out = [];
    for (let i = 0; i < count; i += 1) {
      const frame = samples[(cursor - 1 - i + capacity) % capacity];
      if (!frame || frame.t < start) break;
      out.push(frame);
    }
    return out;
  }

  function ratio(list, predicate, denominator = list.length) {
    if (!list.length || denominator === 0) return 0;
    return list.filter(predicate).length / denominator;
  }

  function meanValence(list) {
    const values = list.map((f) => f.valence).filter((v) => v !== null);
    if (!values.length) return null;
    return values.reduce((a, b) => a + b, 0) / values.length;
  }

  /**
   * @param {number} [tNow] 当前时刻；不传用最后一条样本
   */
  function summary(tNow = null, { presenceTtlMs = 1500 } = {}) {
    if (!count) {
      return {
        engagement: 0,
        affect_trend: "unknown",
        presence_ratio: 0,
        gaze_on_ratio: 0,
        mouth_active_ratio: 0,
        head_turn_ratio: 0,
        blink_count: 0,
        blink_rate_per_min: 0,
        blink_last_ms: null,
        confidence: 0,
        source: DEFAULT_SOURCE,
        updated_at: tNow ?? 0,
        presence_at: presenceAt,
        motion_at: motionAt,
        frames: 0,
      };
    }
    const last = samples[(cursor - 1 + capacity) % capacity];
    const t = tNow ?? last.t;
    const long = recent(t, longMs);
    const mid = recent(t, midMs);
    const short = recent(t, shortMs);

    // 窗口内眨眼次数：按时间顺序数 blinkActive 的 0→1 边沿
    const countBlinks = (list) => {
      let n = 0;
      let prevBlink = false;
      for (const f of list) {
        if (f.blinkActive && !prevBlink) n += 1;
        prevBlink = f.blinkActive;
      }
      return n;
    };
    const stats = (list, windowMs) => {
      const known = list.filter((f) => f.gazeKnown);
      return {
        presence_ratio: round3Agg(ratio(list, (f) => f.face && !f.unavailable)),
        quality_good_ratio: round3Agg(ratio(list, (f) => f.good)),
        quality_low_ratio: round3Agg(ratio(list, (f) => f.face && !f.good && !f.unavailable)),
        quality_unavailable_ratio: round3Agg(ratio(list, (f) => f.unavailable)),
        gaze_on_ratio: round3Agg(ratio(known, (f) => f.gazeOn, Math.max(1, known.length))),
        mouth_active_ratio: round3Agg(ratio(list, (f) => f.mouth)),
        head_turn_ratio: round3Agg(ratio(list.filter((f) => f.face), (f) => f.headTurned)),
        blink_count: countBlinks(list),
        // 每个窗口按自己的实际时长折算每分钟次数（短窗 2s、长窗 60s）
        blink_rate_per_min: round3Agg(countBlinks(list) / (Math.max(1, windowMs) / 60000)),
        frames: list.length,
      };
    };
    const windows = {
      short: stats(short, shortMs),
      mid: stats(mid, midMs),
      long: stats(long, longMs),
    };

    // presence 过期：超过 presenceTtlMs 没有刷新 → 人已经不在（关镜/离镜）。
    // 这样"关镜后 1.5 s 内归零"在摘要里直接可验，不必等窗口把旧帧挤出去。
    const presenceStale = presenceAt === null || t - presenceAt > presenceTtlMs;
    const presence = presenceStale ? 0 : ratio(mid, (f) => f.face && !f.unavailable);
    // 原始 gazeX 中位数：用于校准 on_screen 阈值（摘要不暴露逐帧值）
    const gazeXs = mid.map((f) => f.gazeX).filter((v) => v !== null).sort((a, b) => a - b);
    const gazeXMedian = gazeXs.length ? gazeXs[Math.floor(gazeXs.length / 2)] : null;
    const gazeSources = mid.map((f) => f.gazeSource).filter(Boolean);
    const gaze_source = gazeSources.length ? gazeSources[gazeSources.length - 1] : null;
    const gazeKnown = mid.filter((f) => f.gazeKnown);
    const gazeOn = ratio(gazeKnown, (f) => f.gazeOn, Math.max(1, gazeKnown.length));
    const mouthActive = ratio(mid, (f) => f.mouth);
    const goodRatio = ratio(mid, (f) => f.good);

    // 参与度：在场为主，视线上屏与嘴部活动为辅（权重写死并可测）
    const engagement = 0.5 * presence + 0.3 * gazeOn + 0.2 * mouthActive;

    // 情绪走向：短窗均值 vs 长窗均值
    const vs = meanValence(short);
    const vl = meanValence(long);
    let trend = "unknown";
    if (vs !== null && vl !== null) {
      const delta = vs - vl;
      trend = delta > 0.1 ? "rising" : delta < -0.1 ? "falling" : "stable";
    }

    return {
      engagement: round3Agg(engagement),
      affect_trend: trend,
      presence_ratio: round3Agg(presence),
      presence_stale: presenceStale,
      quality: {
        good_ratio: windows.mid.quality_good_ratio,
        low_ratio: windows.mid.quality_low_ratio,
        unavailable_ratio: windows.mid.quality_unavailable_ratio,
      },
      gaze_on_ratio: round3Agg(gazeOn),
      gaze_source,
      gaze_x_median: gazeXMedian === null ? null : round3Agg(gazeXMedian),
      mouth_active_ratio: round3Agg(mouthActive),
      head_turn_ratio: ratio(mid.filter((f) => f.face), (f) => f.headTurned),
      blink_count: countBlinks(mid),
      blink_rate_per_min: round3Agg(countBlinks(mid) / (midMs / 60000)),
      blink_last_ms: blinkAt,
      confidence: round3Agg(Math.min(1, goodRatio * Math.min(1, mid.length / 30))),
      source: DEFAULT_SOURCE,
      updated_at: t,
      presence_at: presenceAt,
      motion_at: motionAt,
      frames: { short: short.length, mid: mid.length, long: long.length },
      windows,
    };
  }

  function reset() {
    samples.fill(null);
    cursor = 0;
    count = 0;
    presenceAt = null;
    motionAt = null;
    blinkAt = null;
  }

  return {
    push,
    summary,
    reset,
    get size() {
      return count;
    },
    get capacity() {
      return capacity;
    },
  };
}

function round3Agg(value) {
  return Math.round(value * 1000) / 1000;
}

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


/** 四个区域到 blendshape 的映射（按 FACS 动作单元分组）。 */
const REGIONS = {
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
const LEFT_RIGHT_PAIRS = {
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
function pairStats(map, pair) {
  const left = map[pair[0]] ?? 0;
  const right = map[pair[1]] ?? 0;
  return { left: featureRound3(left), right: featureRound3(right), mean: featureRound3((left + right) / 2), diff: featureRound3(Math.abs(left - right)) };
}

/** 四个区域的均值与峰值。峰值用 95% 分位近似（避免单帧尖峰主导）。 */
function regionStats(map) {
  const out = {};
  for (const [name, keys] of Object.entries(REGIONS)) {
    const values = keys.map((key) => map[key] ?? 0).sort((a, b) => a - b);
    const peakIndex = Math.min(values.length - 1, Math.floor(values.length * 0.95));
    out[name] = { mean: featureRound3(meanOf(values)), peak: featureRound3(values[peakIndex] ?? 0) };
  }
  return out;
}

/** 左右差：眉、嘴、脸颊（文档要求的三个可解释对照）。 */
function asymmetry(map) {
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
function motion(value, baseline = 0) {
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
function intensity(map, baseline = null) {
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
function blinkStats(map) {
  const pair = pairStats(map, LEFT_RIGHT_PAIRS.blink);
  return { level: pair.mean, left: pair.left, right: pair.right, unilateral: pair.diff > 0.25 };
}

function featureRound3(value) {
  return Math.round(value * 1000) / 1000;
}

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


/** 来源标记：告诉下游这是"动作直算"，不是标签反推，也不是训练模型。 */
const AFFECT_SOURCE = "blendshape-au-v2";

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

function weighted(map, table) {
  return table.reduce((sum, [key, weight]) => sum + (map[key] ?? 0) * weight, 0);
}

function topEvidence(map, table, limit = 2) {
  return table
    .map(([key, weight]) => ({ key, contribution: affectRound3((map[key] ?? 0) * weight) }))
    .filter((item) => item.contribution > 0.01)
    .sort((a, b) => b.contribution - a.contribution)
    .slice(0, limit);
}

/**
 * @param {Record<string, number>} map blendshapeMap() 的结果
 * @returns {{valence:number, arousal:number, confidence:number, source:string, evidence:object[]}}
 *   valence ∈ [-1,1]（负=不悦，正=愉悦）；arousal ∈ [0,1]；confidence ∈ [0,1]
 */
function estimateAffect(map) {
  const positive = weighted(map, POSITIVE);
  const negative = weighted(map, NEGATIVE);
  const arousalRaw = weighted(map, AROUSAL);

  // 分母加 0.25 是"静息下限"：面部完全不动时也把比值压到接近 0，而不是放大噪声
  const evidence = positive + negative;
  const valence = affectClamp(-1, 1, (positive - negative) / Math.max(0.25, evidence + 0.25));
  const arousal = clamp01(arousalRaw);

  // 正负证据同时很强：净效价接近 0，但"强度"不等于"结论可信"。
  // 这种情况降置信，并把两侧证据都列出来，避免把矛盾包装成高置信的中性。
  const conflict = positive >= 0.2 && negative >= 0.2
    && Math.abs(positive - negative) < 0.5 * (positive + negative);
  let confidence = clamp01(0.1 + 0.9 * Math.min(1, evidence + arousalRaw));
  if (conflict) confidence *= 0.45;

  const evidenceList = [
    ...topEvidence(map, POSITIVE).map((item) => ({ ...item, side: "positive" })),
    ...topEvidence(map, NEGATIVE).map((item) => ({ ...item, side: "negative" })),
    // 只有张口也会抬高唤醒度：把唤醒来源列出来，不能出现“ arousal 0.5、解释为空”
    ...topEvidence(map, AROUSAL).map((item) => ({ ...item, side: "arousal" })),
  ]
    .filter((item, index, list) => list.findIndex((other) => other.key === item.key) === index)
    .slice(0, 3);

  return {
    valence: affectRound3(valence),
    arousal: affectRound3(arousal),
    confidence: affectRound3(confidence),
    source: AFFECT_SOURCE,
    conflict,
    evidence: evidenceList,
  };
}

/**
 * 一致性检查：动作直算的效价 vs 分类器给出的八类标签。
 * 只用于**报告矛盾**（答辩可展示），不用任何一方去"修正"另一方。
 */
function checkConsistency(affect, labels = [], { minScore = 0.4 } = {}) {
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

function affectClamp(low, high, value) {
  return Math.min(high, Math.max(low, value));
}

function affectRound3(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * 动作事件检测：把连续的动作强度变成「有起止的事件」。
 *
 * 对应 FR1 的"事件"与基线验收："事件 P95 ≤ 300 ms、起止延迟可测"。
 * 每个事件都带 start / peak / end，供答辩链路展示"哪个动作 → 哪条规则"。
 *
 * 纯逻辑、无 DOM；可在 Node 里用帧序列单测，也能拼进 classic worker。
 */

/** 事件类型（与文档 4.1 的 events 列表一致）。 */
/**
 * 表情侧只负责"面部动作单元"事件。
 * 转头（head_turn）由 signals.js 从关键点判定；点头/摇头/歪头由 gestures.js 判定，
 * 这里不再重复定义——否则同一次转头会产出两条事件，而且阈值量纲会各说各话。
 */
const EVENT_KINDS = [
  "brow_flash",
  "smile_onset",
  "lip_press",
  "gaze_aversion",
  "blink",
];

/**
 * 阈值：on 起判、off 释放；minMs 是"至少持续多久才算一个事件"（防单帧噪声）。
 * 这些是初值，等 10 分钟录像回放标定后再冻结。
 */
const DEFAULT_EVENT_THRESHOLDS = {
  // 真机基线：browInnerUp 中位数 0.314、p90 0.556；0.34 会让“静息抬眉”一直过线。
  // 提高起判 + 冷却，避免朗读时每几秒一次 brow_flash。
  // 相对个人基线：clip 里 browInnerUp 中位数可到 0.5，绝对阈值 0.45 会一直误报。
  brow_flash: { on: 0.55, off: 0.28, minMs: 120, cooldownMs: 1000 },
  smile_onset: { on: 0.3, off: 0.15, minMs: 120, cooldownMs: 600 },
  lip_press: { on: 0.28, off: 0.14, minMs: 120, cooldownMs: 600 },
  // 视线代理当前不可用（|gazeX| 饱和在 1，见 open-issues/gaze-unusable.md）；
  // 真机 3.5 分钟里它单独刷了 51 次事件，先加大冷却，并在非 iris 来源时禁用。
  // 确认窗 200 ms：12 Hz 帧间隔下宣布延迟最多 249 ms，仍满足验收「开始延迟 P95 ≤300 ms」；
  // 300 ms 的确认窗会让该类事件的结构性延迟必然超过 300 ms（与验收口径冲突）。
  gaze_aversion: { on: 0.6, off: 0.4, minMs: 200, cooldownMs: 1000 },
  blink: { on: 0.5, off: 0.25, minMs: 40, cooldownMs: 200 },
};

/** 单个事件最长持续多久（防止一路开着不关，把 active 表涨满）。 */
const MAX_ACTIVE_MS = 4000;

function valueOf(kind, { map, gaze, head }) {
  const m = map ?? {};
  switch (kind) {
    case "brow_flash":
      return 0.7 * (m.browInnerUp ?? 0) + 0.3 * (((m.browOuterUpLeft ?? 0) + (m.browOuterUpRight ?? 0)) / 2);
    case "smile_onset":
      return ((m.mouthSmileLeft ?? 0) + (m.mouthSmileRight ?? 0)) / 2;
    case "lip_press":
      return ((m.mouthPressLeft ?? 0) + (m.mouthPressRight ?? 0)) / 2;
    case "gaze_aversion":
      return gaze && Number.isFinite(gaze.gazeX) ? Math.abs(gaze.gazeX) : 0;
    case "nod":
      return head && Number.isFinite(head.pitch) ? Math.abs(head.pitch) : 0;
    case "head_turn":
      return head && Number.isFinite(head.yaw) ? Math.abs(head.yaw) : 0;
    case "blink":
      return ((m.eyeBlinkLeft ?? 0) + (m.eyeBlinkRight ?? 0)) / 2;
    default:
      return 0;
  }
}

/**
 * @param {{thresholds?:object}} [options]
 * @returns {{update:({map,gaze,head,t_ms})=>object[], reset:()=>void, activeKinds:()=>string[]}}
 */
function createEventDetector({ thresholds = {} } = {}) {
  const limits = { ...DEFAULT_EVENT_THRESHOLDS, ...thresholds };
  const active = new Map();
  const lastEnd = new Map();

  function reset() {
    active.clear();
    lastEnd.clear();
  }

  function update({ map, gaze = null, head = null, t_ms, gazeSource = null, browBaseline = 0 } = {}) {
    const events = [];
    for (const kind of EVENT_KINDS) {
      const limit = limits[kind];
      if (!limit) continue;
      // 视线代理不可靠时（blendshape 回退）不产生 gaze_aversion，避免“一直移开”
      if (kind === "gaze_aversion" && gazeSource === "blendshape") continue;
      let value = eventRound3(valueOf(kind, { map, gaze, head }));
      // 抬眉相对于这个人的静息基线，而不是全组固定值
      if (kind === "brow_flash") value = Math.max(0, eventRound3(value - (Number.isFinite(browBaseline) ? browBaseline : 0)));
      const current = active.get(kind);

      if (!current) {
        const cooling = t_ms - (lastEnd.get(kind) ?? -Infinity) < (limit.cooldownMs ?? 0);
        if (!cooling && value >= limit.on) {
          active.set(kind, {
            kind,
            state: "pending",
            // start_ms 记真实起止（首个超阈帧），但**持续满 minMs 才对外宣布**，
            // 避免单帧噪声发出一个有头无尾的事件
            start_ms: t_ms,
            peak_ms: t_ms,
            peak_value: value,
            end_ms: null,
            announced: false,
          });
        }
        continue;
      }

      // 已激活：更新峰值 / 判断结束
      if (value > current.peak_value) {
        current.peak_value = value;
        current.peak_ms = t_ms;
      }

      if (value <= limit.off) {
        const duration = t_ms - current.start_ms;
        if (current.announced && duration >= limit.minMs) {
          events.push(...[stripInternal({ ...current, state: "end", end_ms: t_ms, duration_ms: duration })]);
        }
        // 未宣布过（不足 minMs）视为噪声：直接丢弃，不产生任何事件
        active.delete(kind);
        continue;
      }

      if (!current.announced && t_ms - current.start_ms >= limit.minMs) {
        current.announced = true;
        events.push(stripInternal({ ...current, state: "start" }));
      }

      if (t_ms - current.start_ms >= MAX_ACTIVE_MS) {
        const duration = t_ms - current.start_ms;
        if (current.announced) {
          events.push(stripInternal({ ...current, state: "end", end_ms: t_ms, duration_ms: duration, truncated: true }));
        }
        active.delete(kind);
      }
    }
    return events;
  }

  /**
   * 低质量 / 关镜时强制收尾：把仍在进行的事件按 phase=end 发出，并标注原因。
   * 不这样做的话，事件会挂着直到 MAX_ACTIVE_MS，服务端会看到人已离开但事件没结束。
   */
  function flush(t_ms, reason = "quality_lost") {
    const events = [];
    for (const [kind, current] of active) {
      if (current.announced) {
        const duration = t_ms - current.start_ms;
        events.push(stripInternal({
          ...current, state: "end", end_ms: t_ms, duration_ms: duration, reason,
        }));
      }
      active.delete(kind);
    }
    return events;
  }

  return { update, reset, flush, activeKinds: () => Array.from(active.keys()) };
}

function eventRound3(value) {
  return Math.round(value * 1000) / 1000;
}

/** 对外事件里不要暴露内部状态字段。 */
function stripInternal(event) {
  const { announced, ...rest } = event;
  return rest;
}
/**
 * 把一帧的运行时状态压成聚合窗口的输入样本。
 *
 * 主线程（index.js）与 Worker（worker.classic.body.js）必须用**同一份**构造逻辑，
 * 否则两个路径的摘要会悄悄不一致（历史上 Worker 少了 blink/gaze 来源，导致
 * blink_count 恒为 0）。改这里即可同时影响两边。
 */
function toAggregateSample({
  tMs,
  face,
  quality,
  snapshot,
  model,
  gazeX = null,
  gazeSource = null,
}) {
  const finiteGaze = Number.isFinite(gazeX) ? gazeX : null;
  return {
    t_ms: tMs,
    facePresent: Boolean(face),
    quality,
    // 视线是否在屏：|gazeX| ≤ 0.35 视为看屏幕；没有虹膜数据时 null（不编造）
    gazeOn: finiteGaze === null ? null : Math.abs(finiteGaze) <= 0.35,
    mouthActive: Boolean(snapshot?.mouthActive),
    // 眨眼看 blendshape level，>=0.5 记一次"闭眼帧"；上升沿由聚合窗口计数
    blinkActive: ((model?.blink?.level ?? 0) >= 0.5),
    gazeSource: gazeSource ?? model?.gaze?.source ?? null,
    gazeX: finiteGaze,
    headTurned: Boolean(snapshot?.headTurned),
    affect: model?.affect ?? null,
  };
}

/** 会话聚合摘要的默认节流间隔（毫秒）：主线程与 Worker 共用同一默认值 */
const DEFAULT_VISION_STATE_INTERVAL_MS = 1000;

/**
 * 节流判断：距离上次摘要是否已到间隔。
 * 显式传值（>0）按传值；未传/非法值回退 1000 ms（主线程与 Worker 同口径）。
 */
function visionStateDue(tMs, lastAt, intervalMs) {
  const interval = Number.isFinite(intervalMs) && intervalMs > 0
    ? intervalMs
    : DEFAULT_VISION_STATE_INTERVAL_MS;
  return tMs - lastAt >= interval;
}

/**
 * 主线程与 Worker 共用的聚合喂样 + 节流回调封装：
 *   - 每个处理帧（含无脸/unavailable/emotion:false）都 push 样本；
 *   - 到节流间隔才产出 summary 并回调 onState；
 *   - 内部只保留计数/时间戳，不保存原始帧。
 */
function createVisionStateReporter({
  window,
  intervalMs = DEFAULT_VISION_STATE_INTERVAL_MS,
  onState = null,
} = {}) {
  if (!window || typeof window.push !== "function") {
    throw new Error("createVisionStateReporter: 需要 createSessionWindow() 产物");
  }
  let lastAt = -Infinity;
  return {
    push(input) {
      const sample = toAggregateSample(input);
      window.push(sample);
      if (!visionStateDue(input.tMs, lastAt, intervalMs)) return null;
      lastAt = input.tMs;
      const summary = window.summary(input.tMs);
      if (typeof onState === "function") onState(summary);
      return summary;
    },
    summary(tMs) {
      return window.summary(tMs);
    },
    get lastAt() {
      return lastAt;
    },
    get window() {
      return window;
    },
  };
}

/**
 * 姿态手势：点头 / 摇头 / 歪头。
 *
 * 只用头姿（pitch / yaw / roll），不依赖任何新模型，属于文档 4.1「姿态每 3–5 帧」那一路。
 * 输出与 emotion/events.js 同构：{kind, state:"start"|"end", start_ms, peak_ms, peak_value,
 * end_ms, duration_ms}，直接并进 tracker 的 events 数组。
 *
 * 判定方式（时间窗 + 方向反转，比单纯阈值稳）：
 *   - 点头：窗内 pitch 的极差 ≥ 幅度阈值，且出现 ≥2 次方向反转（下-上 或 上-下）
 *   - 摇头：同上，用 yaw
 *   - 歪头：|roll| 持续 ≥ 阈值的时长 ≥ 持续时间(minMs)，回落则结束
 *
 * 纯逻辑、无 DOM，可在 Node 里用合成序列单测，也能拼进 classic worker。
 */

const GESTURE_KINDS = ["nod", "head_shake", "head_tilt"];

const DEFAULT_GESTURE_THRESHOLDS = {
  /** 点头：pitch 极差阈值（pitch 是 -1..1，这里按 ×100 的百分比尺度） */
  nodSpan: 8,
  /** 摇头：yaw 极差阈值（yaw 已经是"脸宽百分比"，与 signals 同尺度） */
  shakeSpan: 6,
  /** 歪头：roll 角度阈值（度） */
  tiltAngle: 12,
  /** 判定窗口与最短持续时间 */
  windowMs: 1500,
  minSwingMs: 120,
  tiltMinMs: 250,
  /** 方向反转的滞回：超过它才算换向 */
  reversalHysteresis: 1.5,
};

function createSwingState() {
  return { buffer: [], emitted: false };
}

function createTiltState() {
  return { active: false, startMs: 0, peak: 0, peakMs: 0 };
}

/** 统计窗口内方向反转次数（带去滞回）。 */
function countReversals(buffer, hysteresis) {
  let reversals = 0;
  let direction = 0;
  let lastExtreme = buffer.length ? buffer[0].v : 0;
  for (const point of buffer) {
    if (direction === 0) {
      if (point.v - lastExtreme >= hysteresis) direction = 1;
      else if (lastExtreme - point.v >= hysteresis) direction = -1;
      if (direction !== 0) lastExtreme = point.v;
      continue;
    }
    if (direction > 0) {
      if (point.v > lastExtreme) lastExtreme = point.v;
      else if (lastExtreme - point.v >= hysteresis) {
        direction = -1;
        lastExtreme = point.v;
        reversals += 1;
      }
    } else if (point.v < lastExtreme) {
      lastExtreme = point.v;
    } else if (point.v - lastExtreme >= hysteresis) {
      direction = 1;
      lastExtreme = point.v;
      reversals += 1;
    }
  }
  return reversals;
}

function swingExtremes(buffer) {
  let min = buffer[0];
  let max = buffer[0];
  for (const point of buffer) {
    if (point.v < min.v) min = point;
    if (point.v > max.v) max = point;
  }
  return { min, max, span: max.v - min.v };
}

/**
 * @param {{thresholds?:object}} [options]
 * @returns {{update:({head,t_ms})=>object[], reset:()=>void}}
 */
function createGestureDetector({ thresholds = {} } = {}) {
  const limits = { ...DEFAULT_GESTURE_THRESHOLDS, ...(thresholds ?? {}) };
  const nod = createSwingState();
  const shake = createSwingState();
  const tilt = createTiltState();

  function reset() {
    nod.buffer.length = 0;
    nod.emitted = false;
    shake.buffer.length = 0;
    shake.emitted = false;
    Object.assign(tilt, { active: false, startMs: 0, peak: 0, peakMs: 0 });
  }

  function pushWindow(state, value, t_ms) {
    state.buffer.push({ v: value, t: t_ms });
    const cutoff = t_ms - limits.windowMs;
    while (state.buffer.length && state.buffer[0].t < cutoff) state.buffer.shift();
  }

  function detectSwing(state, kind, value, t_ms, spanThreshold) {
    pushWindow(state, value, t_ms);
    if (state.buffer.length < 3) {
      state.emitted = false;
      return null;
    }
    const { min, max, span } = swingExtremes(state.buffer);
    const duration = state.buffer[state.buffer.length - 1].t - state.buffer[0].t;
    const reversals = countReversals(state.buffer, limits.reversalHysteresis);

    if (state.emitted) {
      // 已经报过这一轮：等窗口滑走（幅度回落）再允许下一次
      if (span < spanThreshold * 0.6) state.emitted = false;
      return null;
    }
    if (span >= spanThreshold && reversals >= 1 && duration >= limits.minSwingMs) {
      state.emitted = true;
      const startMs = Math.min(min.t, max.t);
      const peakPoint = Math.abs(max.v) >= Math.abs(min.v) ? max : min;
      return {
        kind,
        state: "end",
        start_ms: startMs,
        peak_ms: peakPoint.t,
        peak_value: gestureRound3(span),
        end_ms: t_ms,
        duration_ms: t_ms - startMs,
      };
    }
    return null;
  }

  function detectTilt(roll, t_ms) {
    const magnitude = Math.abs(roll);
    if (!tilt.active) {
      if (magnitude >= limits.tiltAngle) {
        tilt.active = true;
        tilt.startMs = t_ms;
        tilt.peak = magnitude;
        tilt.peakMs = t_ms;
      }
      return null;
    }
    if (magnitude > tilt.peak) {
      tilt.peak = magnitude;
      tilt.peakMs = t_ms;
    }
    if (magnitude < limits.tiltAngle * 0.6 && t_ms - tilt.startMs >= limits.tiltMinMs) {
      const event = {
        kind: "head_tilt",
        state: "end",
        start_ms: tilt.startMs,
        peak_ms: tilt.peakMs,
        peak_value: gestureRound3(tilt.peak),
        end_ms: t_ms,
        duration_ms: t_ms - tilt.startMs,
      };
      Object.assign(tilt, { active: false, startMs: 0, peak: 0, peakMs: 0 });
      return event;
    }
    return null;
  }

  /**
   * @param {{head:{yaw:number,pitch:number,roll:number}|null, t_ms:number}} input
   * @returns {object[]} 零或多条手势事件
   */
  function update({ head = null, t_ms } = {}) {
    if (!head || !Number.isFinite(t_ms)) return [];
    const events = [];
    const pitchPct = Number.isFinite(head.pitch) ? head.pitch * 100 : 0;
    const yawPct = Number.isFinite(head.yaw) ? head.yaw : 0;
    const roll = Number.isFinite(head.roll) ? head.roll : 0;

    const nodEvent = detectSwing(nod, "nod", pitchPct, t_ms, limits.nodSpan);
    if (nodEvent) events.push(nodEvent);
    const shakeEvent = detectSwing(shake, "head_shake", yawPct, t_ms, limits.shakeSpan);
    if (shakeEvent) events.push(shakeEvent);
    const tiltEvent = detectTilt(roll, t_ms);
    if (tiltEvent) events.push(tiltEvent);
    return events;
  }

  return { update, reset };
}

function gestureRound3(value) {
  return Math.round(value * 1000) / 1000;
}
// 仅对默认规则打分。参数是工程初值，不是心理学诊断阈值。
// 每个模板要求主动作和另一组动作共同偏离静息值，避免单独张嘴/眨眼触发增强。
function actionPairs(m) {
  const pair = key => ((m[key + "Left"] ?? 0) + (m[key + "Right"] ?? 0)) / 2;
  const inner = m.browInnerUp ?? 0;
  const wide = pair("eyeWide");
  return {
    happiness: [pair("mouthSmile"), Math.max(pair("cheekSquint"), pair("eyeBlink") < 0.3 ? pair("eyeSquint") : 0)],
    sadness: [pair("mouthFrown"), Math.max(inner, pair("browDown"))],
    anger: [pair("browDown"), pair("mouthPress")],
    surprise: [pair("browOuterUp"), wide],
    fear: [wide, pair("mouthStretch")],
    disgust: [pair("noseSneer"), pair("mouthUpperUp")],
  };
}

function createTemporalEvidence(baseline) {
  let reference;
  const history = [];
  const states = new Map();
  function reset() {
    history.length = 0;
    states.clear();
  }
  function calibrate(b) {
    reset();
    reference = b?.values ? actionPairs(b.values) : null;
  }
  calibrate(baseline);

  function update(map, t, speaking = false, lk = null) {
    const last = history.at(-1);
    const discontinuity = !!last && (t <= last.t || t - last.t > 450);
    if (discontinuity) reset();
    while (history.length && t - history[0].t > 20000) history.shift();
    const pairs = actionPairs(map);
    // Optional synchronized displacement / outer eye distance, positive upward.
    if (lk && lk.t_ms === t && [lk.mouth, lk.cheek].every(Number.isFinite)) {
      const w = lk.mode === "fusion" ? 0.35 : lk.mode === "flow" ? 1 : 0;
      pairs.happiness = [lk.mouth, lk.cheek].map((x, i) =>
        (1 - w) * pairs.happiness[i] + w * Math.max(0, Math.min(1, 5 * x)));
    }
    const evidence = {};
    const completed = [];
    // 未校准时取历史低分位，排除最近 200ms。事件期间冻结参考值。
    const past = reference ? [] : history.filter(x => t - x.t >= 200);
    for (const [id, values] of Object.entries(pairs)) {
      let s = states.get(id);
      // 短片可能从动作中段开始，冷启动使用保守参考，仍要求连续协同。
      const base = s?.base ?? reference?.[id] ?? values.map((_, i) => {
        const sorted = past.map(x => x.pairs[id][i]).sort((a,b) => a-b);
        return Math.min(0.10, sorted[Math.floor(sorted.length * 0.2)] ?? 0.08);
      });
      const a = values[0] - base[0], b = values[1] - base[1];
      if (speaking && id !== "surprise") {
        states.delete(id);
        continue;
      }
      if (!s) {
        if (a < 0.08) continue;
        s = { base, start: t, peak: a, peakAt: t, points: [], confirmed: false };
        states.set(id, s);
      }
      if (a < 0.04) {
        if (s.confirmed) completed.push({ label_id: id, start_ms: s.start, peak_ms: s.peakAt,
          peak: s.peak, end_ms: t, duration_ms: t - s.start, area: s.area, overlap_ms: s.overlap });
        states.delete(id);
        continue;
      }
      if (a > s.peak) { s.peak = a; s.peakAt = t; }
      const points = s.points;
      if (b >= 0.025 && s.secondaryAt == null) s.secondaryAt = t;
      const previous = points.at(-1);
      s.overlap = (s.overlap ?? 0) + (previous?.joint && b >= 0.025 && a >= 0.08 ? t - previous.t : 0);
      s.area = previous ? s.area + (previous.a + a) * (t - previous.t) / 2000 : 0;
      points.push({ t, a, joint: b >= 0.025 && a >= 0.08 });
      while (t - points[0].t > 2000) points.shift();
      let area = 0, overlap = 0;
      for (let i = 1; i < points.length; i++) {
        const p = points[i-1], q = points[i];
        const dt = q.t - p.t;
        area += (p.a + q.a) * dt / 2000;
        if (p.joint && q.joint) overlap += dt;
      }
      const recent = previous;
      const velocity = !recent || t <= recent.t ? 0 : 1000 * (a - recent.a) / (t - recent.t);
      if (points.length >= 3 && overlap >= 120 && area >= 0.025 && a >= 0.10 && b >= 0.025) {
        s.confirmed = true;
        s.lastJoint = t;
      }
      const fading = a < s.peak * 0.75;
      const phase = fading ? "offset" : t - s.start < 120 || velocity > 0.15 && a > points.at(-2)?.a
        ? "onset" : "apex";
      const hold = s.confirmed ? Math.max(0, 1 - (t - s.lastJoint) / 350) : 0;
      const boost = hold * Math.min(0.36, 0.24 + area * 1.5 + Math.min(a,b) * 0.7)
        * (fading ? a / s.peak : 1);
      evidence[id] = { phase, start_ms: s.start, peak: s.peak, peak_ms: s.peakAt,
        lag_ms: s.secondaryAt == null ? null : s.secondaryAt - s.start,
        duration_ms: t - s.start, velocity, area, overlap_ms: overlap, boost };
    }
    history.push({ t, pairs });
    return { evidence, completed, discontinuity };
  }
  return { reset, calibrate, update };
}

/**
 * 滚动静息参考：从最近一段时间的区域峰值里取低分位，作为"这个人此刻的静息水平"。
 *
 * 为什么需要：一次性校准基线会在长会话里漂移（光照、坐姿、疲劳都会让静息 blendshape 变化）。
 * 实测 10 分钟数据里，校准 1.2 s 得到的基线让后期静息强度仍停在 0.09 左右，
 * 导致"静息归零"指标失真（P95 31.9 s）。
 *
 * 用低分位（默认 p20）而不是均值：均值会被微笑/说话片段抬高。
 */

/**
 * @param {{t:number, regions:Record<string,{mean:number,peak:number}>}[]} history 就地维护的历史
 * @param {{windowMs?:number, quantile?:number, now?:number}} [options]
 * @returns {Record<string,{peak:number}>|null}
 */
function rollingRestReference(history, { windowMs = 20000, quantile = 0.2, now = null } = {}) {
  if (!Array.isArray(history) || history.length === 0) return null;
  const cutoff = (now ?? history[history.length - 1].t) - windowMs;
  // 就地裁剪，避免数组无限增长
  while (history.length && history[0].t < cutoff) history.shift();
  if (history.length < 5) return null;

  const names = Object.keys(history[history.length - 1].regions ?? {});
  const reference = {};
  for (const name of names) {
    const values = history
      .map((item) => item.regions?.[name]?.peak)
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);
    if (!values.length) continue;
    const index = Math.min(values.length - 1, Math.max(0, Math.floor((values.length - 1) * quantile)));
    reference[name] = { peak: values[index], mean: values[index] };
  }
  return Object.keys(reference).length ? reference : null;
}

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


const DEFAULT_CALIBRATION = {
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

function createCalibration(options = {}) {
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
function summarize(samples, options = {}) {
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
function isDrifted(sample, calibration, thresholds = {}) {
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

// MediaPipe only seeds the previous frame. All displacements are measured from pixels.
// Keep the working set local to the vision worker; never retain the source image.
function createLiveLK() {
  // Same anchors and four bilateral groups as vision/tools/lk_extract.py.
  const ids = [10,151,9,8,168,6,197,195,5,4,33,263,127,356,234,454,
    61,146,185,78,291,375,409,308,50,101,205,187,280,330,425,411];
  const radius = 4, count = (radius * 2 + 1) ** 2;
  const template = new Float32Array(count), gx = new Float32Array(count), gy = new Float32Array(count);
  let previous = null, spare = null, context = null;
  function reset() {
    previous = spare = context = null;
    template.fill(0); gx.fill(0); gy.fill(0);
  }

  function capture(image, w, h) {
    // Small single-channel input also supports deterministic offline replay.
    const gray = image.data?.length === w * h && image.width === w && image.height === h;
    const pyr = spare?.[0].w === w && spare[0].h === h ? spare : [0,1,2].map(level => {
      const width = w >> level, height = h >> level;
      return { w: width, h: height, pixels: new Uint8Array(width * height) };
    });
    const pixels = pyr[0].pixels;
    if (gray) {
      pixels.set(image.data);
    } else {
      if (context?.canvas.width !== w || context.canvas.height !== h) {
        const canvas = typeof OffscreenCanvas === "function"
          ? new OffscreenCanvas(w, h) : document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        context = canvas.getContext("2d", { willReadFrequently: true, alpha: false });
      }
      context.drawImage(image, 0, 0, w, h);
      const rgba = context.getImageData(0, 0, w, h).data;
      for (let i = 0, j = 0; i < pixels.length; i++, j += 4) {
        pixels[i] = (77 * rgba[j] + 150 * rgba[j+1] + 29 * rgba[j+2]) >> 8;
      }
    }
    for (let level = 1; level < pyr.length; level++) {
      const { pixels: src, w: stride } = pyr[level-1];
      const { pixels: dst, w: width, h: height } = pyr[level];
      for (let y = 0; y < height; y++) {
        let k = y * stride * 2;
        for (let x = 0; x < width; x++, k += 2) {
          dst[y * width+x] = (src[k] + src[k+1] + src[k+stride] + src[k+stride+1] + 2) >> 2;
        }
      }
    }
    return pyr;
  }

  function sample(im, x, y) {
    const i = x | 0, j = y | 0, a = x - i, b = y - j;
    const k = i + j * im.w, p = im.pixels, m = k + im.w;
    return (1-b) * (p[k]*(1-a) + p[k+1]*a) + b * (p[m]*(1-a) + p[m+1]*a);
  }
  function inside(im, x, y) {
    return x >= radius+1 && y >= radius+1 && x < im.w-radius-2 && y < im.h-radius-2;
  }

  // Inverse compositional LK, translation per patch. Centering removes a uniform
  // brightness offset. Reject aperture ambiguity and photometric mismatches.
  function track(src, dst, x, y) {
    let dx = 0, dy = 0;
    for (let l = 2; l >= 0; l--) {
      const p = src[l], q = dst[l];
      const u = (x + 0.5) / (1 << l) - 0.5, v = (y + 0.5) / (1 << l) - 0.5;
      dx *= 2; dy *= 2;
      if (!inside(p, u, v)) {
        if (!l) return null;
        continue;
      }
      let xx = 0, xy = 0, yy = 0, sx = 0, sy = 0, k = 0;
      for (let j = -radius; j <= radius; j++) {
        for (let i = -radius; i <= radius; i++, k++) {
          const a = u+i, b = v+j;
          template[k] = sample(p,a,b);
          const g = gx[k] = (sample(p,a+1,b) - sample(p,a-1,b)) * 0.5;
          const h = gy[k] = (sample(p,a,b+1) - sample(p,a,b-1)) * 0.5;
          sx += g; sy += h;
          xx += g*g; xy += g*h; yy += h*h;
        }
      }
      xx -= sx*sx/count; xy -= sx*sy/count; yy -= sy*sy/count;
      const det = xx*yy - xy*xy;
      if (det <= count * (l ? 0.5 : 1.5) * (xx + yy)) {
        if (!l) return null;
        continue;
      }
      for (let it = 0; it < 8; it++) {
        const a = u+dx, b = v+dy;
        if (!inside(q,a,b)) return null;
        let ex = 0, ey = 0, total = 0, error = 0;
        k = 0;
        for (let j = -radius; j <= radius; j++) {
          for (let i = -radius; i <= radius; i++, k++) {
            const d = template[k] - sample(q,a+i,b+j);
            total += d; ex += gx[k]*d; ey += gy[k]*d; error += d*d;
          }
        }
        ex -= total*sx/count; ey -= total*sy/count;
        const mx = (yy*ex - xy*ey)/det, my = (xx*ey - xy*ex)/det;
        dx += mx; dy += my;
        if (mx*mx + my*my < 0.001 || it === 7) {
          if (!l && (error - total*total/count > count*225 || mx*mx + my*my > 0.64)) return null;
          break;
        }
      }
    }
    return { x: x+dx, y: y+dy };
  }

  // Bounded, deterministic two-point consensus, then least squares on inliers.
  // x' = a*x - b*y + tx, y' = b*x + a*y + ty.
  function headMotion(anchors, scale) {
    let best = [], bestError = Infinity;
    for (let i = 0; i < anchors.length; i++) {
      const p = anchors[i];
      for (let j = 0; j < i; j++) {
        const q = anchors[j], x = q.x-p.x, y = q.y-p.y;
        const dx = q.dx-p.dx, dy = q.dy-p.dy, den = x*x + y*y;
        if (den < (scale*0.3)**2) continue;
        const a = (dx*x + dy*y)/den, b = (dy*x - dx*y)/den;
        if (Math.abs(a) > 0.2 || Math.abs(b) > 0.25) continue;
        let error = 0;
        const good = [];
        for (const r of anchors) {
          const u = r.x-p.x, v = r.y-p.y;
          const e = (r.dx-p.dx-a*u+b*v)**2 + (r.dy-p.dy-b*u-a*v)**2;
          if (e <= 1.5**2) { good.push(r); error += e; }
        }
        if (good.length > best.length || (good.length === best.length && error < bestError)) {
          best = good; bestError = error;
        }
      }
    }
    if (best.length < 6 || best.length < 0.7 * anchors.length) return null;
    const mean = key => best.reduce((s, p) => s+p[key], 0) / best.length;
    const cx = mean("x"), cy = mean("y"), tx = mean("dx"), ty = mean("dy");
    let den = 0, dot = 0, cross = 0;
    for (const p of best) {
      const x = p.x-cx, y = p.y-cy;
      den += x*x + y*y;
      dot += x*p.dx + y*p.dy; cross += x*p.dy - y*p.dx;
    }
    if (den < best.length * (0.15*scale)**2) return null;
    return { cx, cy, tx, ty, a: dot/den, b: cross/den };
  }

  function update(image, faceLandmarks, t_ms, quality, speaking) {
    const start = performance.now();
    const diag = { t_ms, status: "", tracked: 0, total: ids.length, raw: null, residual: null,
      mouth: null, cheek: null, cost_ms: 0, vectors: [] };
    function finish(status, clear = false) {
      if (clear) reset();
      diag.status = status;
      diag.cost_ms = performance.now() - start;
      const lk = status === "tracking" ? { t_ms, mouth: diag.mouth, cheek: diag.cheek, mode: "fusion" } : null;
      return { lk, diag };
    }
    if (speaking) return finish("speaking", true);
    if (quality !== "good") return finish("quality", true);
    if (!faceLandmarks?.length) return finish("no_face", true);
    if (!Number.isFinite(t_ms)) return finish("gap", true);
    const iw = image?.videoWidth || image?.displayWidth || image?.width;
    const ih = image?.videoHeight || image?.displayHeight || image?.height;
    if (!(iw > 0 && ih > 0)) return finish("unavailable", true);
    const ratio = Math.min(1, 320 / Math.max(iw,ih));
    const w = Math.round(iw*ratio), h = Math.round(ih*ratio);
    const points = ids.map(id => {
      const p = faceLandmarks[id];
      return p?.x >= 0 && p.x <= 1 && p.y >= 0 && p.y <= 1
        ? { x: p.x*w, y: p.y*h } : null;
    });
    if (!points[10] || !points[11] || points.slice(0,16).filter(Boolean).length < 6) return finish("anchors", true);
    const distance = Math.hypot(points[10].x - points[11].x, points[10].y - points[11].y);
    if (distance < 20 || h < 32 || w < 32) return finish("too_small", true);
    let pyr;
    try {
      pyr = capture(image,w,h);
    } catch {
      return finish("unavailable", true);
    }
    const prev = previous;
    previous = { pyr, points, distance, t_ms, iw, ih };
    spare = prev?.pyr;
    if (!prev) return finish("warmup");
    if (prev.iw !== iw || prev.ih !== ih || prev.t_ms >= t_ms || t_ms-prev.t_ms > 450) return finish("gap");
    const anchors = [], local = [], scale = prev.distance;
    for (let i = 0; i < ids.length; i++) {
      const p = prev.points[i];
      if (!p || !points[i]) continue;
      const q = track(prev.pyr, pyr, p.x, p.y);
      if (!q) continue;
      const back = track(pyr, prev.pyr, q.x, q.y);
      if (!back || Math.hypot(back.x-p.x, back.y-p.y) >= 1) continue;
      diag.tracked++;
      (i < 16 ? anchors : local).push({ ...p, i, dx: q.x-p.x, dy: q.y-p.y });
    }
    if (!diag.tracked) return finish("texture");
    const head = headMotion(anchors,scale);
    if (!head) return finish("anchors");
    const groups = [[],[],[],[]], vectors = [];
    let raw = 0, residual = 0;
    for (const p of local) {
      const x = p.x-head.cx, y = p.y-head.cy;
      const rx = p.dx-head.tx-head.a*x+head.b*y;
      const ry = p.dy-head.ty-head.b*x-head.a*y;
      groups[(p.i-16)>>2].push(-ry/scale); // temporal.js uses positive upward.
      raw += Math.hypot(p.dx,p.dy); residual += Math.hypot(rx,ry);
      vectors.push({ x: p.x/w, y: p.y/h, dx: p.dx/w, dy: p.dy/h, rx: rx/w, ry: ry/h });
    }
    if (groups.some(g => g.length < 2)) return finish("coverage");
    const med = groups.map(g => {
      g.sort((a,b) => a-b);
      return (g[(g.length-1)>>1] + g[g.length>>1])/2;
    });
    diag.mouth = (med[0]+med[1])/2;
    diag.cheek = (med[2]+med[3])/2;
    diag.raw = raw / (local.length*scale);
    diag.residual = residual / (local.length*scale);
    diag.vectors = vectors;
    return finish("tracking");
  }

  return { update, reset };
}

// 本地相机的光流证据。主线程与 classic Worker 使用同一个准入、降级与复位规则。

function reportLiveLK(callback, diag) {
  // 调试面板关闭或绘制失败时，不影响摄像头和原有的观察链路。
  try { callback?.(diag); } catch { /* local UI only */ }
}

function createLiveLKBridge(config, onDiag, factory = createLiveLK) {
  if (!config.liveLK || !config.emotion || config.emotionTemporal !== true || config.emotionClassifier) return null;
  let tracker;
  try { tracker = factory(); } catch {
    reportLiveLK(onDiag, null);
    return null;
  }
  let visible = false;
  let epoch;
  function reset() {
    try { tracker.reset(); } catch { /* tracking is optional */ }
    if (visible) reportLiveLK(onDiag, null);
    visible = false;
    epoch = undefined;
    return null;
  }
  function update(image, frame, snapshot, admitted, speaking) {
    if (!admitted || !frame.landmarks?.length || !frame.blendshapes?.length || frame.plan?.level >= 2) {
      return reset();
    }
    if (epoch !== undefined && epoch !== snapshot.cameraEpoch) reset();
    epoch = snapshot.cameraEpoch;
    const { t_ms } = frame;
    try {
      const { lk, diag } = tracker.update(image, frame.landmarks, t_ms, snapshot.quality, speaking);
      if (!diag || (diag.t_ms != null && diag.t_ms !== t_ms)) return reset();
      if (diag.status === "tracking" && (!lk || lk.mode !== "fusion" || lk.t_ms !== t_ms ||
          !Number.isFinite(lk.mouth) || !Number.isFinite(lk.cheek) || snapshot.quality !== "good" || speaking)) {
        return reset();
      }
      visible = true;
      reportLiveLK(onDiag, { ...diag, t_ms, frameSeq: snapshot.frameSeq, cameraEpoch: epoch });
      return diag.status === "tracking" ? lk : null;
    } catch {
      return reset();
    }
  }
  return { update, reset };
}

/**
 * 表情输出：MediaPipe 的 52 个 ARKit 风格 blendshape → 标签 + 过程量。
 *
 * 结构（按《一周技术路线与验收方案》4.7「emotion.js 拆成三个文件」）：
 *   emotion/features.js  52 维 → 区域聚合 / 左右差 / 强度 / 眨眼
 *   emotion/affect.js    动作直算 效价·唤醒（不从标签反推）+ 一致性检查
 *   emotion/events.js    动作事件的生命周期（start / peak / end）
 *   本文件               薄壳：节流 + EMA + 组装，保持 createEmotionTracker 接口不变
 *
 * 标签仍来自规则版（blendshape-au-v1）：训练侧目前只有 fixture，不能拿假权重冒充模型。
 * 郭子毅交付真权重后，通过 classifier 注入替换（见 emotion-model.js），本文件不用改。
 *
 * 本文件必须只依赖 signals.js 与 emotion/ 下的纯逻辑——它会被拼进 classic worker。
 */








const EMOTION_MODEL_VERSION = "blendshape-au-v1";
const EMOTION_LABEL_IDS = [
  "neutral", "happiness", "surprise", "sadness",
  "anger", "disgust", "fear", "contempt",
];

const round3Field = (value) => Math.round(value * 1000) / 1000;

const avg = (map, ...keys) => keys.reduce((sum, key) => sum + (map[key] ?? 0), 0) / keys.length;

/** 52 维原值保留三位小数，避免 JSONL 录制文件过大 */
function roundMap(map) {
  const out = {};
  for (const [key, value] of Object.entries(map)) out[key] = Math.round(value * 1000) / 1000;
  return out;
}

/**
 * 单帧 blendshape → 八类概率（已归一化，按分数降序）。
 * 纯函数，方便用固定动作单元做回归测试。
 */
function scoreEmotions(faceBlendshapes, temporalEvidence = null) {
  const map = blendshapeMap(faceBlendshapes);
  if (Object.keys(map).length === 0) return [];

  const smileLeft = map.mouthSmileLeft ?? 0;
  const smileRight = map.mouthSmileRight ?? 0;
  const smile = (smileLeft + smileRight) / 2;
  const dimple = avg(map, "mouthDimpleLeft", "mouthDimpleRight");
  const squint = avg(map, "eyeSquintLeft", "eyeSquintRight",
    "cheekSquintLeft", "cheekSquintRight");
  const frown = avg(map, "mouthFrownLeft", "mouthFrownRight");
  const lowerDown = avg(map, "mouthLowerDownLeft", "mouthLowerDownRight");
  const innerUp = map.browInnerUp ?? 0;
  const browDown = avg(map, "browDownLeft", "browDownRight");
  const browUp = avg(map, "browOuterUpLeft", "browOuterUpRight");
  const press = avg(map, "mouthPressLeft", "mouthPressRight");
  const sneer = avg(map, "noseSneerLeft", "noseSneerRight");
  const upperUp = avg(map, "mouthUpperUpLeft", "mouthUpperUpRight");
  const jaw = map.jawOpen ?? 0;
  const wide = avg(map, "eyeWideLeft", "eyeWideRight");
  const stretch = avg(map, "mouthStretchLeft", "mouthStretchRight");

  // 每类先算 0..1 的动作单元证据强度；系数来自 FACS 的常见组合，
  // 没做人群校准，所以下游只当弱线索。
  const raw = {
    happiness: 0.9 * smile + 0.2 * dimple + 0.15 * squint,
    sadness: 0.55 * innerUp + 0.5 * frown + 0.15 * lowerDown,
    anger: 0.7 * browDown + 0.35 * press + 0.25 * sneer + 0.15 * upperUp,
    surprise: 0.5 * jaw + 0.3 * wide + 0.35 * browUp,
    fear: 0.4 * wide + 0.35 * innerUp + 0.25 * stretch + 0.2 * jaw,
    disgust: 0.6 * sneer + 0.45 * upperUp + 0.15 * press,
    contempt: 0.8 * Math.abs(smileLeft - smileRight) + 0.1 * dimple,
  };
  // 静息脸不是“七类都很低、概率全零”，要有明确的中性先验。
  // 时序证据只给“已确认的候选”加分；boost 由 temporal.js 按面积/协同/持续计算
  for (const [id, signal] of Object.entries(temporalEvidence ?? {})) {
    if (Object.hasOwn(raw, id) && Number.isFinite(signal?.boost)) raw[id] += signal.boost;
  }
  const peak = Math.max(...Object.values(raw));
  raw.neutral = clamp01(1 - 1.7 * peak);

  // 温度越低越果断；0.16 让 0.5 以上的证据能压过中性先验，
  // 又不会把 0.1 的噪声放大成 90%。
  const temperature = 0.16;
  const exps = {};
  let total = 0;
  for (const [label, score] of Object.entries(raw)) {
    const value = Math.exp(clamp01(score) / temperature);
    exps[label] = value;
    total += value;
  }
  return EMOTION_LABEL_IDS
    .map((label_id) => ({ label_id, score: exps[label_id] / total }))
    .sort((a, b) => b.score - a.score);
}

/**
 * 连续帧的节流 + EMA，并在同一结果里附带过程量。
 *
 * `classifier` 可注入（真实模型见 emotion-model.js）；默认规则版。
 * `baseline` 是 calibrate.js 采到的 52 维个人基线聚合（按区域均值），用于算强度。
 *
 * @returns {{t_ms:number, labels:object[], model_version:string, label_version?:string,
 *   regions?:object, asym?:object, intensity?:object, affect?:object,
 *   events?:object[], blink?:object, gaze?:object, head?:object,
 *   emission_status:string, consistency?:object}|null}
 */
/** 讲话干扰：只调整送进分类器的 jawOpen，事件与嘴部活动仍用原始值 */
function applySpeechPolicy(blendshapes, policy) {
  if (!blendshapes || !policy || policy === "off") return blendshapes;
  const factor = policy === "mask" ? 0 : policy === "downweight" ? 0.3 : 1;
  if (factor === 1) return blendshapes;
  return blendshapes.map((group) => ({
    ...group,
    categories: (group.categories ?? []).map((item) => (
      item.categoryName === "jawOpen" ? { ...item, score: item.score * factor } : item
    )),
  }));
}

function createEmotionTracker({
  intervalMs = 250,
  stateIntervalMs = intervalMs,
  smooth = 0.35,
  minScore = 0.4,
  classifier = null,
  baseline = null,
  affect = true,
  events = true,
  consistency = true,
  /** 静息参考提供者：默认滚动静息（20 s p20）。接手“基线漂移”问题的人可注入自己的实现。 */
  restReferenceProvider = null,
  /** 只在标签变化/置信度跳变时发 model_result，避免 4 Hz 稳定刷屏 */
  onlyOnChange = true,
  /** 异步分类器报错时的回调（默认静默丢弃，不打断帧循环） */
  onClassifierError = null,
  /** 异步标签回来得太晚（超过这个毫秒数）就不再用，避免贴旧标签 */
  lateMaxAgeMs = 400,
  /** 排队事件的最大滞留时间：超过就丢弃，不把几秒前的事件当现在 */
  pendingMaxAgeMs = 400,
  /** 质量心跳间隔（毫秒）：低质持续时按 1 Hz 报一次 quality+原因 */
  qualityHeartbeatMs = 1000,
  /** 标签心跳：即使标签没变，也至少每这么久重报一次（服务端 1.5 s 有效期需要续报） */
  labelHeartbeatMs = 1000,
  /** 时序证据（郭子毅）：只认布尔 true；默认 false */
  temporal = false,
  /** 讲话时的口部策略：off（默认）/ mask（屏蔽 jawOpen）/ downweight（降权） */
  speechPolicy = "off",
} = {}) {
  const dynamics = !classifier && temporal === true ? createTemporalEvidence(baseline) : null;
  const active = classifier ?? {
    modelVersion: dynamics ? "blendshape-temporal-v2" : EMOTION_MODEL_VERSION,
    labelVersion: "blendshape-au",
    labelIds: EMOTION_LABEL_IDS,
    predict: ({ blendshapes, temporalEvidence }) => scoreEmotions(blendshapes, temporalEvidence),
  };
  const labelIds = active.labelIds ?? EMOTION_LABEL_IDS;
  const detector = events ? createEventDetector() : null;
  // 姿态手势（点头/摇头/歪头）与表情事件互不影响，各自维护生命周期
  const gestures = events ? createGestureDetector() : null;

  let smoothed = null;
  let lastEmit = -Infinity;
  let lastStateEmit = -Infinity;
  let lastLabel = null;
  let lastLabelAt = null;
  let lastConfidence = 0;
  let lastEmission = "unknown";
  // 52 维个人基线（calibrate.js 产出）；没有它时强度用默认静息先验
  let baselineRegions = null;
  // 滚动静息参考：长会话里一次性基线会漂移（实测 10 分钟后静息强度仍 ~0.09）
  const restHistory = [];
  // 事件在"本帧不发状态"时被算出来不能丢：先排队，等下一次输出带上
  let pendingEvents = [];
  let completed = [];
  // 异步推理：请求在途时记下时间戳；回来后先存 lateLabels，下一帧再落库
  let pendingRequest = null;
  let lateLabels = null;

  // P0-3 结构化字段的时序累计（只留计数与时间戳，不留坐标/帧）
  let mouthActiveAt = null;
  let lastBlinkAt = null;
  const blinkTimes = []; // 最近 60 s 的眨眼时刻（固定上限，超出即 shift）
  let gazeOffSince = null;
  let gazeOffMs = 0;
  // P0-4：质量心跳
  let lastQuality = null;
  let lastQualityAt = -Infinity;
  let lastQualityReasons = [];


  /** 把分类器输出（数组或 Promise 的结果）换算成排序后的标签；顺带更新 EMA 平滑 */
  function scoresToSorted(scores) {
    if (!Array.isArray(scores) || scores.length === 0) return null;
    const byId = new Map(scores.map((item) => [item.label_id, item.score]));
    smoothed = smoothed === null
      ? Object.fromEntries(byId)
      : Object.fromEntries(Array.from(byId, ([id, score]) => [
        id,
        smooth * (smoothed[id] ?? score) + (1 - smooth) * score,
      ]));
    const sorted = labelIds
      .filter((id) => smoothed[id] !== undefined)
      .map((label_id) => ({ label_id, score: smoothed[label_id] }))
      .sort((a, b) => b.score - a.score);
    if (sorted.length === 0) return null;
    const top = sorted[0];
    const weak = (dynamics || top.label_id !== "neutral") && top.score < minScore;
    return { sorted, weak };
  }

  /** 校准完成后注入基线；只保留在内存里（文档 §0.4 隐私约束） */
  function setBaseline(baseline) {
    dynamics?.calibrate(baseline);
    if (dynamics) clearTemporalOutput();
    baselineRegions = baseline?.regions ?? null;
  }

  function clearTemporalOutput() {
    completed = [];
    smoothed = null;
    lastLabel = null;
    lastLabelAt = null;
    lastEmission = "unknown";
    lastEmit = -Infinity;
  }

  function reset() {
    completed = [];
    dynamics?.reset();
    smoothed = null;
    lastEmit = -Infinity;
    lastStateEmit = -Infinity;
    lastLabel = null;
    lastLabelAt = null;
    lastConfidence = 0;
    lastEmission = "unknown";
    detector?.reset();
    gestures?.reset();
    restHistory.length = 0;
    pendingEvents = [];
    pendingRequest = null;
    lateLabels = null;
    mouthActiveAt = null;
    lastBlinkAt = null;
    blinkTimes.length = 0;
    gazeOffSince = null;
    gazeOffMs = 0;
    lastQuality = null;
    lastQualityAt = -Infinity;
    lastQualityReasons = [];
  }

  /**
   * 双速率输出：
   *   - 过程量（regions/asym/intensity/affect/events/blink/…）按 stateIntervalMs（默认 12 Hz）
   *   - 标签（model_result）按 intervalMs（默认 4 Hz），且 onlyOnChange 时只在变化时发
   *
   * @param {any} faceBlendshapes MediaPipe 的 Classifications[]
   * @param {number} t_ms
   * @param {string} quality
   * @param {{source?:any, box?:object, gaze?:object, head?:object}} [extras]
   */
  function update(faceBlendshapes, t_ms, quality = "good", extras = {}) {
    // 只有完全不可用（没脸/没数据）才不产出；low 仍要给过程量与证据，
    // 否则低光或轻微偏头会让页面录制与基线报告整段空白
    // ---- P0-4：质量心跳与低质收尾 ----
    // 质量变差（low/unavailable）时，不能把进行中的事件挂在 ACTIVE 状态：
    // 强制按 phase=end + reason=quality_lost 收尾，并复位手势。
    if (quality !== "good") {
      dynamics?.reset();
      if (dynamics) clearTemporalOutput();
      const flushed = detector ? detector.flush(t_ms, "quality_lost") : [];
      gestures?.reset();
      for (const event of flushed) pendingEvents.push({ ...event, _queuedAt: t_ms });
    }

    if (quality === "unavailable") {
      // 关镜/丢脸：作废在途与迟到的异步结果，避免旧证据在恢复后驱动新状态
      pendingRequest = null;
      lateLabels = null;
      // 进行中的动作事件已在上面按 quality_lost 收尾；必须把收尾事件带出去，
      // 否则撤回/关镜后 start 永远等不到 end（无未闭合活动事件）。
      // 不带标签/过程量：unavailable 帧仍不产情绪结论。
      const events = pendingEvents
        .filter((event) => t_ms - (event._queuedAt ?? t_ms) <= pendingMaxAgeMs)
        .map(({ _queuedAt, ...event }) => event);
      pendingEvents = [];
      if (!events.length) return null;
      lastStateEmit = t_ms;
      return {
        t_ms,
        labels: [],
        top_label: null,
        top_score: null,
        weak: true,
        emit_model_result: false,
        model_version: active.modelVersion,
        label_version: active.labelVersion ?? undefined,
        emission_status: lastEmission === "ok" ? "ok" : "unknown",
        events,
        gaze: null,
        head: null,
        quality_heartbeat: {
          quality,
          reasons: extras.qualityReasons ?? lastQualityReasons,
          at: Math.round(t_ms),
        },
      };
    }

    const map = blendshapeMap(faceBlendshapes);
    const hasMap = Object.keys(map).length > 0;
    // 规则版没有 blendshape 就等于没脸，直接不产出；注入的真实模型用像素推理，不依赖 map
    if (!classifier && !hasMap) {
      if (dynamics) { dynamics.reset(); clearTemporalOutput(); }
      return null;
    }

    // 静息参考要先算：事件检测（抬眉相对基线）与时序模块都要用
    const regionsNow = regionStats(map);
    restHistory.push({ t: t_ms, regions: regionsNow });
    const restReference = restReferenceProvider
      ? restReferenceProvider({ history: restHistory, regions: regionsNow, now: t_ms })
      : rollingRestReference(restHistory, { windowMs: 20000, quantile: 0.2, now: t_ms });

    // 事件每帧都跑（事件需要连续帧才能定起止），输出按 stateIntervalMs 节流
    // 用“计算后的 gaze”（含 on_screen/source），而不是原始 extras.gaze：
    // 原始虹膜值可能饱和，直接喂给事件检测会一直报 gaze_aversion。
    const fired = detector
      ? detector.update({
          map,
          // 只有 iris 来源的 gaze 才参与 gaze_aversion；blendshape 回退当前饱和不可用
          gaze: extras.gaze && extras.gaze.source === "iris" ? extras.gaze : null,
          head: extras.head ?? null,
          t_ms,
          gazeSource: extras.gaze?.source ?? null,
          browBaseline: 0,
        })
      : [];
    // 讲话时按策略调整口部输入（只影响分类，不影响事件/嘴部活动）
    const speaking = extras.speaking === true;
    const scoringInput = speaking ? applySpeechPolicy(faceBlendshapes, speechPolicy) : faceBlendshapes;
    // 内部时序证据：接 PR43 的 onset/apex/offset + 协同；LK 残差从 extras.lk 传入
    const motion = quality === "good" && dynamics
      ? dynamics.update(map, t_ms, speaking, extras.lk ?? null)
      : null;
    if (motion?.discontinuity) clearTemporalOutput();
    if (motion) completed.push(...motion.completed);

    // 调度器说这一帧丢手势（降级），就跳过手势分析；脸与表情不受影响
    const runGestures = gestures && extras.plan?.gesture !== false;
    const gestured = runGestures ? gestures.update({ head: extras.head ?? null, t_ms }) : [];

    // 异步标签已到达时，这一帧必须输出，否则会把结果压到下一个 83 ms 之外
    const stateDue = lateLabels !== null || t_ms - lastStateEmit >= stateIntervalMs;
    // 标签只在 good 质量下发（低光/偏头时不编情绪）
    const labelDue = quality === "good" && t_ms - lastEmit >= intervalMs;
    if (!stateDue && !labelDue) {
      // 这一帧不发状态，但已检测到的事件（尤其是 end）必须排队，否则状态机会卡住
      if (fired.length || gestured.length) {
        for (const event of [...fired, ...gestured]) pendingEvents.push({ ...event, _queuedAt: t_ms });
      }
      return null;
    }

    let sorted = null;
    let weak = true;
    let originMeta = null;
    if (lateLabels) {
      // 异步结果回来了：只要不过期就用它（这时不再重复请求）
      if (t_ms - lateLabels.t_ms <= lateMaxAgeMs) {
        sorted = lateLabels.sorted;
        weak = lateLabels.weak;
        originMeta = {
          frameSeq: lateLabels.frameSeq,
          cameraEpoch: lateLabels.cameraEpoch,
        };
      }
      lateLabels = null;
    } else if (labelDue) {
      // 已有异步请求在途：不要每帧再发一次（否则慢推理会堆积请求）
      const scores = pendingRequest ? null : active.predict({
      blendshapes: scoringInput,
      t_ms,
      quality,
      ...extras,
      ...(motion ? { temporalEvidence: motion.evidence } : {}),
    });
      if (scores && typeof scores.then === "function") {
        // 真实 ONNX 的 run() 是异步的：记下请求时间与原始帧标识，结果回来后存进 lateLabels，
        // 由下一次 update 落库（帧循环不阻塞，过程量照常 12 Hz 输出）。
        const requestT = t_ms;
        pendingRequest = {
          t_ms: requestT,
          frameSeq: extras.frameSeq,
          cameraEpoch: extras.cameraEpoch,
        };
        Promise.resolve(scores)
          .then((resolved) => {
            if (!pendingRequest || pendingRequest.t_ms !== requestT) return; // 已被更新的请求取代
            const requestMeta = pendingRequest;
            pendingRequest = null;
            const computed = scoresToSorted(fuseClipLK(resolved, quality === "good" && extras.lkClip, requestT));
            if (computed) {
              lateLabels = {
                t_ms: requestT,
                frameSeq: requestMeta.frameSeq,
                cameraEpoch: requestMeta.cameraEpoch,
                ...computed,
              };
            }
          })
          .catch((error) => {
            pendingRequest = null;
            if (typeof onClassifierError === "function") onClassifierError(error);
          });
      } else {
        const computed = scoresToSorted(fuseClipLK(scores, quality === "good" && extras.lkClip, t_ms));
        if (computed) {
          sorted = computed.sorted;
          weak = computed.weak;
        }
      }
      lastEmit = t_ms;
    }

    // ---- P0-3：gaze / head / mouth / blink 结构化字段 ----
    // 只输出摘要型字段（是否在屏、累计离屏时长、嘴部活动与静默时长、眨眼频率），
    // 不输出虹膜/关键点坐标；没有虹膜数据时 gaze 为 null，不编造。
    // 优先用虹膜算出的 gaze；它饱和/缺失时退回 blendshape 的 eyeLook*
    let gazeSource = extras.gaze ?? null;
    if (!gazeSource) gazeSource = gazeFromBlendshapes(map);
    const gazeX = gazeSource?.gazeX;
    let gaze = null;
    if (Number.isFinite(gazeX)) {
      const onScreen = Math.abs(gazeX) <= 0.35;
      if (onScreen) {
        gazeOffSince = null;
        gazeOffMs = 0;
      } else if (gazeOffSince === null) {
        gazeOffSince = t_ms;
      }
      if (gazeOffSince !== null) gazeOffMs = t_ms - gazeOffSince;
      gaze = {
        gazeX,
        gazeY: Number.isFinite(gazeSource?.gazeY) ? gazeSource.gazeY : null,
        source: gazeSource?.source ?? null,
        on_screen: onScreen,
        off_ms: Math.round(gazeOffMs),
      };
    }

    const head = extras.head
      ? { yaw: extras.head.yaw ?? 0, pitch: extras.head.pitch ?? 0, roll: extras.head.roll ?? 0 }
      : null;

    const mouthLevel = clamp01(mouthActivity(map));
    const mouthActiveNow = mouthLevel >= 0.09; // 与 signals 的 mouthOn 保持一致
    if (mouthActiveNow) mouthActiveAt = t_ms;
    const mouth = {
      active: mouthActiveNow,
      // 嘴部"闭合比例"：活动越低越接近 1（只作弱线索，不做表情结论）
      closed_ratio: round3Field(clamp01(1 - mouthLevel)),
      silent_ms: mouthActiveAt === null ? Math.round(t_ms) : Math.round(t_ms - mouthActiveAt),
    };

    const blinkNow = blinkStats(map);
    if (blinkNow.level >= 0.5 && (lastBlinkAt === null || t_ms - lastBlinkAt > 150)) {
      lastBlinkAt = t_ms;
      blinkTimes.push(t_ms);
    }
    while (blinkTimes.length && t_ms - blinkTimes[0] > 60000) blinkTimes.shift();
    const blink = {
      ...blinkNow,
      // 最近 60 s 的眨眼次数（≈ 次/分钟）
      rate: blinkTimes.length,
      last_ms: lastBlinkAt === null ? null : Math.round(lastBlinkAt),
    };

    // 质量心跳：质量变化或每 qualityHeartbeatMs 报一次（供页面/服务端判断"还在不在看"）
    const qualityChanged = quality !== lastQuality;
    if (qualityChanged || t_ms - lastQualityAt >= qualityHeartbeatMs) {
      lastQuality = quality;
      lastQualityAt = t_ms;
      lastQualityReasons = extras.qualityReasons ?? lastQualityReasons;
    }
    const qualityHeartbeat = {
      quality,
      reasons: lastQualityReasons,
      at: Math.round(lastQualityAt),
    };

    const affectResult = affect ? estimateAffect(map) : null;
    // 低质量帧的动作直算不能当成强证据：置信上限压到 0.4（unavailable 已提前返回）
    if (affectResult && quality !== "good") {
      affectResult.confidence = Math.min(affectResult.confidence, 0.4);
    }
    // 注入了分类器但没有预测结果、也没有事件、连 blendshape 都没有 → 没有任何可报的东西
    if (!sorted && !fired.length && !hasMap) return null;
    const labels = sorted && !weak ? sorted.filter((item) => item.score >= 0.05).slice(0, 3) : [];
    const confidence = labels.length ? labels[0].score : 0;
    const emission = labels.length ? "ok" : "unknown";

    // 只在"标签变了 / 置信度跳变 / 太久没发"时真正推 model_result
    if (dynamics && sorted && weak) { lastEmission = "unknown"; lastLabel = null; }
    let emitModelResult = labels.length > 0;
    if (emitModelResult && onlyOnChange) {
      // 标签没变也要续报：服务端把超过 1.5 s 的观察当作过期，
      // 只发"变化"会让稳定输入在服务端看起来像断流。
      const heartbeat = lastLabelAt !== null && t_ms - lastLabelAt >= labelHeartbeatMs;
      const changed = lastLabel === null
        || labels[0].label_id !== lastLabel
        || Math.abs(confidence - lastConfidence) >= 0.15
        || heartbeat;
      emitModelResult = changed;
    }
    if (emitModelResult) {
      lastLabel = labels[0].label_id;
      lastLabelAt = t_ms;
      lastConfidence = confidence;
      lastEmission = "ok";
    }
    lastStateEmit = t_ms;

    return {
      t_ms,
      // 不给标签时保持空数组；调用方只在 emit_model_result 为 true 时才发 model_result
      labels,
      // 顶层候选即使低于阈值也报出来，界面可以显示“低于阈值”而不是空白
      top_label: sorted?.[0]?.label_id ?? null,
      top_score: sorted?.[0]?.score ?? null,
      weak: Boolean(weak),
      emit_model_result: emitModelResult,
      model_version: active.modelVersion,
      label_version: active.labelVersion ?? undefined,
      emission_status: labels.length ? "ok" : lastEmission === "ok" ? "ok" : emission,
      // FR1 的过程量
      regions: regionsNow,
      // 52 维原值（FR1 要求"保留 52 维原值"）：录制回放、基线核对、答辩证据都靠它
      values: roundMap(map),
      asym: asymmetry(map),
      intensity: intensity(map, restReference ?? baseline?.regions ?? baselineRegions),
      blink,
      // FR2：动作直算的效价/唤醒 + 与标签的一致性（只报告矛盾，不互相修正）
      affect: affectResult
        ? {
          ...affectResult,
          source: affectResult.source ?? AFFECT_SOURCE,
          ...(consistency && !weak && sorted?.length
            ? { consistency: checkConsistency(affectResult, sorted, { minScore }) }
            : {}),
        }
        : undefined,
      events: (() => {
        const queued = pendingEvents
          .filter((event) => t_ms - (event._queuedAt ?? t_ms) <= pendingMaxAgeMs)
          .map(({ _queuedAt, ...event }) => event);
        const fresh = [...fired, ...gestured].map((event) => event);
        pendingEvents = [];
        const all = [...queued, ...fresh];
        return all.length ? all : undefined;
      })(),
      // 内存态用 null 表示"本次没有可用数据"；组帧时 null 会被跳过（见 emit.js）
      gaze,
      head,
      mouth,
      quality_heartbeat: qualityHeartbeat,
      // 异步标签的原始帧世代/帧序：主线程/Worker 用它组装 model_result 的迟到校验
      ...(originMeta && originMeta.frameSeq !== undefined ? { origin_frame_seq: originMeta.frameSeq } : {}),
      ...(originMeta && originMeta.cameraEpoch !== undefined ? { origin_camera_epoch: originMeta.cameraEpoch } : {}),
      ...(motion ? { temporal: motion.evidence, temporal_events: completed.splice(0) } : {}),
    };
  }

  /** 校准结束/会话重置后调用：强制下一次标签机会立即对外发，不等"变化" */
  function forceNextLabel() {
    lastLabel = null;
    lastLabelAt = null;
    lastEmit = -Infinity;
  }

  return { update, reset, setBaseline, forceNextLabel, classifier: active };
}

// Frozen CREMA-D six-class branch. Both scores must refer to the same clip.
function fuseClipLK(scores, clip, time) {
  if (!clip || clip.t_ms !== time || !(clip.coverage >= .6 && clip.coverage <= 1)
      || !Array.isArray(scores) || scores.length !== 6 || !clip.probs) return scores;
  const ids = new Set(scores.map(x => x.label_id));
  if (!["neutral","happiness","sadness","anger","disgust","fear"].every(k => ids.has(k))) return scores;
  const valid = a => a.every(v => Number.isFinite(v) && v >= 0 && v <= 1)
    && Math.abs(a.reduce((s,v)=>s+v,0)-1)<.001;
  const flow = scores.map(x=>clip.probs[x.label_id]);
  if (!valid(flow) || !valid(scores.map(x=>x.score))) return scores;
  return scores.map((x,i)=>({...x,score:.7*x.score+.3*flow[i]}));
}

/**
 * 主线程与 Worker 共用的流水线：一帧原始结果 → 零或一条观察值。
 *
 * 抽出来的原因：docs/demo-development-baseline.md §1.1 要求视觉检测在 Web Worker 里做，
 * 而 docs/weekend-modules.md §5 的回调形态与线程无关。两条路径必须产出**完全相同**的事件，
 * 所以判定逻辑只留这一份。
 *
 * 这里还负责"加载期校准"的生命周期：
 *   采样 1.5 s → 产出 52 维个人基线 → 之后持续检测条件漂移（光照/姿态/取景），
 *   漂移持续若干帧就自动重采一次基线（只留内存，不落库）。
 */



function isFrameAdmitted(snapshot) {
  return Boolean(snapshot && snapshot.eligible === true && !snapshot.calibrating && !snapshot.stale);
}

function createPipeline(options = {}) {
  const tracker = createSignalTracker({ thresholds: options.thresholds });

  // M2：加载期校准——复用同一条流水线采样，不额外加载模型
  const calibrationOptions = { durationMs: options.calibrateMs, thresholds: options.thresholds ?? {} };
  let calibration = options.calibrateMs > 0 ? createCalibration(calibrationOptions) : null;
  let calibrationReported = false;
  let calibrationSummary = null;
  // 联调五段：已采样 → 已计算 → 已接纳 → 已送达 → 已采用
  const counters = { sampled: 0, computed: 0, accepted: 0, delivered: 0, adopted: 0 };
  let lastFrameAt = null;
  let lastFrame = null;
  let frameSeq = 0;
  let cameraEpoch = Number.isFinite(options.cameraEpoch) ? options.cameraEpoch : 0;
  const expiredMs = Number.isFinite(options.expiredMs) ? options.expiredMs : 1000;
  // 独立看门狗：完全停帧时不能等下一帧到达才撤销旧状态（05.1.4 / V013）。
  // 计时器与时钟可注入，测试用假钟和假计时器即可精确验证 1000/1001ms 边界。
  const clockNow = typeof options.now === "function"
    ? options.now
    : () => (typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now());
  function defaultSetTimer(fn, ms) {
    if (typeof setTimeout === "function") {
      const id = setTimeout(fn, ms);
      if (id && typeof id.unref === "function") id.unref();
      return id;
    }
    return null;
  }
  function defaultClearTimer(id) {
    if (typeof clearTimeout === "function") clearTimeout(id);
  }
  const timerSet = typeof options.setTimeout === "function" ? options.setTimeout : defaultSetTimer;
  const timerClear = typeof options.clearTimeout === "function" ? options.clearTimeout : defaultClearTimer;
  const watchdogEnabled = options.watchdog !== false && Number.isFinite(expiredMs) && expiredMs > 0;
  let watchdogTimer = null;
  let watchdogSeenAt = null;
  let watchdogFrameT = null;
  let expiredSinceLastFrame = false;
  let driftStreak = 0;
  const driftFrames = Math.max(1, options.driftFrames ?? 5);
  // 异步模型结果只能引用本代次内曾经满足准入条件的帧；只保留有界历史，
  // 防止旧帧/旧代次结果写进新会话（V010）。
  const frameStates = new Map();
  const maxFrameStates = 128;
  // 兼容旧调用：从未喂过帧、也没有换过代次时允许无帧标识的 model_result；
  // 一旦有过帧、reset 或代次切换，迟到结果必须带可验证的当前帧标识。
  let allowUnframedModelResult = true;

  function rememberFrame(snapshot) {
    frameStates.set(snapshot.frameSeq, snapshot);
    while (frameStates.size > maxFrameStates) {
      const oldest = frameStates.keys().next().value;
      frameStates.delete(oldest);
    }
  }

  function clearWatchdog() {
    if (watchdogTimer !== null) {
      try { timerClear(watchdogTimer); } catch { /* ignore */ }
      watchdogTimer = null;
    }
  }

  function armWatchdog(frameTMs) {
    clearWatchdog();
    if (!watchdogEnabled || expiredSinceLastFrame) return;
    if (calibration && !calibrationReported) return;
    watchdogSeenAt = clockNow();
    watchdogFrameT = frameTMs;
    watchdogTimer = timerSet(fireWatchdog, expiredMs + 1);
    if (watchdogTimer === undefined) watchdogTimer = null;
  }

  function fireWatchdog() {
    watchdogTimer = null;
    if (!watchdogEnabled || expiredSinceLastFrame) return;
    if (calibration && !calibrationReported) return; // 校准期内绝不外发观察
    const now = clockNow();
    const elapsed = watchdogSeenAt === null ? expiredMs + 1 : now - watchdogSeenAt;
    if (elapsed <= expiredMs) {
      // 假钟/系统时钟尚未跨过严格大于 expiredMs 的边界：补一次定时
      watchdogTimer = timerSet(fireWatchdog, expiredMs + 1 - Math.max(0, elapsed));
      if (watchdogTimer === undefined) watchdogTimer = null;
      return;
    }
    tracker.reset();
    expiredSinceLastFrame = true;
    const expiredAt = (watchdogFrameT === null ? 0 : watchdogFrameT) + elapsed;
    lastFrameAt = expiredAt;
    counters.computed += 1;
    const expired = {
      t_ms: expiredAt,
      event: "unavailable",
      quality: "unavailable",
      confidence: 0,
      reasons: ["expired"],
    };
    const base = tracker.debug();
    const snapshot = makeSnapshot(base, {
      cameraEpoch,
      frameSeq,
      t_ms: expiredAt,
      face: false,
      quality: "unavailable",
      reasons: ["expired"],
      calibrating: false,
      stale: false,
      eligible: false,
      driftStreak,
      unavailableReason: "expired",
    });
    lastFrame = snapshot;
    rememberFrame(snapshot);
    if (options.onObservation) { options.onObservation(expired); counters.delivered += 1; }
    if (options.onDebug) options.onDebug(snapshot, expired);
  }

  function driftSample(snapshot) {
    return {
      brightness: snapshot.brightness,
      yawSigned: snapshot.yawSigned,
      faceRatio: snapshot.faceRatio,
    };
  }

  /** 漂移持续 driftFrames 帧 → 重新采一次基线（旧基线先留用，新基线到了再替换） */
  function checkDrift(snapshot) {
    if (!calibration || !calibrationReported || !calibrationSummary) return null;
    // 无脸帧不参与构图漂移统计：缺脸时亮度/脸框/偏航本来就不该和基线比，
    // 否则持续丢脸会被误判成"光照变化"而反复重校。无脸计时由 signal tracker 独立负责。
    if (!snapshot || snapshot.face !== true) {
      driftStreak = 0;
      return null;
    }
    const drift = isDrifted(driftSample(snapshot), calibrationSummary, options.driftThresholds);
    driftStreak = drift.stale ? driftStreak + 1 : 0;
    if (driftStreak < driftFrames) return null;
    driftStreak = 0;
    calibration = createCalibration(calibrationOptions);
    calibrationReported = false;
    calibrationSummary = null;
    options.onCalibrationStale?.(drift.reasons);
    return drift.reasons ?? [];
  }

  function makeSnapshot(base, fields) {
    const reasons = Object.freeze([...(base?.reasons ?? fields.reasons ?? [])]);
    const snapshot = {
      ...base,
      ...fields,
      reasons,
    };
    if (snapshot.face !== true) {
      snapshot.face = false;
      snapshot.gazeX = null;
      snapshot.gazeY = null;
      snapshot.lookingAtCamera = false;
      snapshot.brightness = snapshot.brightness ?? null;
      if (snapshot.faceRatio === undefined) snapshot.faceRatio = 0;
      if (snapshot.centerX === undefined) snapshot.centerX = 0.5;
      if (snapshot.centerY === undefined) snapshot.centerY = 0.5;
    }
    return Object.freeze(snapshot);
  }

  function unavailableReasonFor({ expired, face, reasons, quality }) {
    if (expired) return "expired";
    if (!face) return "no_face";
    if (quality === "low" || quality === "unavailable") return reasons?.[0] ?? "quality";
    return null;
  }

  return {
    /**
     * @param {{t_ms:number, landmarks:object[]|null, blendshapes:object[]|null, brightness:number|null}} frame
     * @returns {{t_ms:number,event:string,quality:string,confidence:number}|null}
     */
    feed(frame) {
      counters.sampled += 1;
      frameSeq += 1;
      allowUnframedModelResult = false;
      clearWatchdog();
      const wasExpired = expiredSinceLastFrame;
      expiredSinceLastFrame = false;
      const gap = lastFrameAt === null ? 0 : frame.t_ms - lastFrameAt;
      lastFrameAt = frame.t_ms;
      // 校准窗口内不对外发事件：此时还没有个人基线，"没动"也可能被判成转头
      const calibratingAtStart = Boolean(calibration && !calibrationReported);
      // 断流/关镜：超过 expiredMs 没有新帧，先作废旧状态并明确报 expired，
      // 不能把"很久没数据"混在"低质"或"无脸"里。
      // 校准期内则绝不外发任何观察（包括 unavailable），但仍把该帧送入校准采样。
      // 看门狗已在外发过同一段断流的 expired 时，恢复帧不再重复报，直接重建成新状态。
      if (gap > expiredMs) {
        tracker.reset();
        if (!calibratingAtStart && !wasExpired) {
          counters.computed += 1;
          const expired = { t_ms: frame.t_ms, event: "unavailable", quality: "unavailable", confidence: 0, reasons: ["expired"] };
          const base = tracker.debug();
          const snapshot = makeSnapshot(base, {
            cameraEpoch,
            frameSeq,
            t_ms: frame.t_ms,
            face: false,
            quality: "unavailable",
            reasons: ["expired"],
            calibrating: false,
            stale: false,
            eligible: true,
            driftStreak,
            unavailableReason: "expired",
          });
          lastFrame = snapshot;
          rememberFrame(snapshot);
          expiredSinceLastFrame = true;
          if (options.onObservation) { options.onObservation(expired); counters.delivered += 1; }
          if (options.onDebug) options.onDebug(snapshot, expired);
          return expired;
        }
      }
      const pushed = tracker.push(frame);
      counters.computed += 1;
      const snapshot = tracker.debug();

      let observation = pushed;
      let staleReasons = null;
      let revocation = null;
      if (calibration && !calibrationReported) {
        calibration.add({
          t_ms: frame.t_ms,
          face: snapshot.face,
          quality: snapshot.quality,
          faceRatio: snapshot.faceRatio,
          brightness: snapshot.brightness,
          yaw: snapshot.yawSigned ?? snapshot.yaw,
          centerX: snapshot.centerX,
          gazeX: snapshot.gazeX,
          // 52 维原值：基线靠它才存在（没有 blendshape 时退化为只做画质校准）
          values: frame.blendshapes ? blendshapeMap(frame.blendshapes) : null,
        });
        if (calibration.done()) {
          calibrationReported = true;
          calibrationSummary = calibration.result();
          // 校准结束：先清掉校准期间的内部状态（否则"校准中已经在转头"会残留），
          // 再应用个人偏航基线。正脸不等于 0 度，这是每个人的差异。
          tracker.reset();
          tracker.setYawBaseline(
            calibrationSummary?.yawBaseline?.signed ??
            calibrationSummary?.baseline?.yaw?.signed ??
            0
          );
          options.onCalibration?.(calibrationSummary);
        }
        // 初始校准帧（包括刚好完成校准的这一帧）一律不准出：
        // 本帧开始仍在校准，下一张有效帧才允许对外。
        observation = null;
      } else if (calibration) {
        staleReasons = checkDrift(snapshot);
        if (staleReasons) {
          // 触发重校的帧本身不产生任何肯定观察；但重校优先撤销已送出的旧状态，
          // 不等待新基线：当帧发出一条协议 unavailable 撤销（05.1.2 / V009）。
          observation = null;
          revocation = {
            t_ms: frame.t_ms,
            event: "unavailable",
            quality: "unavailable",
            confidence: 0,
            reasons: ["recalibration", ...staleReasons],
          };
        }
      }

      // 触发重校后 calibration 已重置，需要从状态重新判断本帧的准入。
      const staleTriggered = Boolean(
        calibration && !calibrationReported && !calibratingAtStart
      );
      const blockedCalibration = calibratingAtStart || staleTriggered;
      const eligible = !blockedCalibration;
      // 校准帧的观察已在上面清空；这里只保留非校准期的观察。
      if (blockedCalibration) observation = null;
      const frameSnapshot = makeSnapshot(snapshot, {
        cameraEpoch,
        frameSeq,
        t_ms: frame.t_ms,
        face: snapshot.face === true,
        quality: snapshot.quality ?? "unavailable",
        calibrating: blockedCalibration,
        stale: staleTriggered,
        eligible,
        driftStreak,
        staleReasons: Object.freeze([...(staleReasons ?? [])]),
        reasons: snapshot.reasons ?? [],
        unavailableReason: unavailableReasonFor({
          expired: false,
          face: snapshot.face === true,
          reasons: snapshot.reasons ?? [],
          quality: snapshot.quality,
        }),
      });
      lastFrame = frameSnapshot;
      rememberFrame(frameSnapshot);

      if (blockedCalibration) {
        if (revocation) {
          // 重校触发帧可以发协议撤销，但绝不发任何肯定观察。
          counters.delivered += 1;
          if (options.onObservation) options.onObservation(revocation);
          if (options.onDebug) options.onDebug(frameSnapshot, revocation);
          armWatchdog(frame.t_ms);
          return revocation;
        }
        // 判据照常回传（页面要显示"校准中"），但不发任何肯定观察
        if (options.onDebug) options.onDebug(frameSnapshot, null);
        armWatchdog(frame.t_ms);
        return null;
      }
      if (observation && observation.quality !== "unavailable") counters.accepted += 1;
      if (observation && options.onObservation) { options.onObservation(observation); counters.delivered += 1; }
      // M4：每帧都回调判据快照（与是否发事件无关），供调试面板展示依据
      if (options.onDebug) options.onDebug(frameSnapshot, observation);
      armWatchdog(frame.t_ms);
      return observation;
    },

    /** 扩类/表情结果：label 与 model_version 的约束见 contracts/events.v1.json */
    pushModelResult(payload) {
      // 校准还没结束就拿到了表情标签：此时还没有个人基线，先不对外发，
      // 否则开局会先冒一条 model_result（neutral），看着像"系统自己判断了情绪"
      if (calibration && !calibrationReported) return null;
      const hasSeq = Boolean(payload && payload.frameSeq !== undefined);
      const hasEpoch = Boolean(payload && payload.cameraEpoch !== undefined);
      // 当前代次永远以 pipeline 为准；旧代次 payload 即使帧序碰巧相同也丢弃。
      if (hasEpoch && payload.cameraEpoch !== cameraEpoch) return null;
      if (!lastFrame) {
        if (!allowUnframedModelResult || hasSeq || hasEpoch) return null;
      } else {
        // 异步结果只能在当前帧仍满足准入条件、且最近一帧质量/人脸合格时落地。
        if (lastFrame.cameraEpoch !== cameraEpoch) return null;
        if (lastFrame.eligible !== true || lastFrame.stale === true) return null;
        if (lastFrame.quality !== "good" || lastFrame.face !== true) return null;
        if (hasSeq) {
          const origin = frameStates.get(payload.frameSeq);
          if (!origin) return null;
          if (origin.cameraEpoch !== cameraEpoch) return null;
          if (origin.eligible !== true || origin.stale === true) return null;
          if (origin.quality !== "good" || origin.face !== true) return null;
        }
      }
      const observation = tracker.pushModelResult(payload);
      if (observation) {
        counters.accepted += 1;
        counters.adopted += 1;
      }
      if (observation && options.onObservation) { options.onObservation(observation); counters.delivered += 1; }
      return observation;
    },

    /** 提前结束校准（例如用户提前关闭摄像头） */
    finishCalibration() {
      if (calibration && !calibrationReported) {
        calibrationReported = true;
        calibration.finish?.();
        calibrationSummary = calibration.result();
        tracker.reset();
        tracker.setYawBaseline(
          calibrationSummary?.yawBaseline?.signed ??
          calibrationSummary?.baseline?.yaw?.signed ??
          0
        );
        options.onCalibration?.(calibrationSummary);
      }
    },

    /** 更新相机代次（重连/换设备时递增）；旧代次的迟到结果不会再通过准入 */
    setCameraEpoch(epoch) {
      if (Number.isFinite(epoch) && epoch !== cameraEpoch) {
        cameraEpoch = epoch;
        // 旧代次的帧、活动状态与基线全部作废；新代次需要重新准入/校准。
        clearWatchdog();
        expiredSinceLastFrame = false;
        tracker.reset();
        lastFrame = null;
        lastFrameAt = null;
        driftStreak = 0;
        frameStates.clear();
        allowUnframedModelResult = false;
        if (options.calibrateMs > 0) {
          calibration = createCalibration(calibrationOptions);
          calibrationReported = false;
          calibrationSummary = null;
        }
      }
      return cameraEpoch;
    },

    get cameraEpoch() {
      return cameraEpoch;
    },

    get lastFrame() {
      return lastFrame;
    },

    /** 五段计数快照（只读副本，联调/测试用） */
    get counters() {
      return { ...counters };
    },

    resetCounters() {
      for (const key of Object.keys(counters)) counters[key] = 0;
    },

    /** 当前的 52 维基线（可能为 null） */
    /** 是否还在校准窗口内（此时不应发任何事件，包括 model_result） */
    get calibrating() {
      return Boolean(calibration && !calibrationReported);
    },

    get baseline() {
      return calibrationSummary?.baseline ?? null;
    },

    /** 偏航基线（只要校准期间看到过脸就有） */
    get yawBaseline() {
      return calibrationSummary?.yawBaseline ?? null;
    },

    /** 最近一帧的判据快照（含准入状态） */
    debug() {
      return lastFrame ?? tracker.debug();
    },

    reset() {
      clearWatchdog();
      expiredSinceLastFrame = false;
      tracker.reset();
      lastFrame = null;
      lastFrameAt = null;
      driftStreak = 0;
      frameStates.clear();
      allowUnframedModelResult = false;
    },

    get state() {
      return tracker.state;
    },
  };
}

/**
 * 分时调度：脸每帧、手势每 2–3 帧、姿态每 3–5 帧；掉帧时**先丢姿态、再丢手势**。
 *
 * 对应文档 4.1 第 3 条。当前运行时只有"脸"这一路（MediaPipe 一次给出 blendshape + 头姿 + 视线），
 * 手势与姿态分析尚未接入，所以这个模块**先把接口定下来**：
 *   - 未来接入手势/姿态分析时，把 `plan()` 的结果当作"这一帧要不要跑"的依据即可；
 *   - `degrade()` 在单帧耗时超预算时调用，按"姿态 → 手势"的顺序减负，脸永远不丢。
 *
 * 纯函数式状态机，不依赖计时器，方便单测。
 */

const DEFAULT_SCHEDULE = Object.freeze({
  /** 脸：每帧都跑（FR1 要求 12–15 Hz，脸不能降频） */
  faceEvery: 1,
  /** 姿态：每 3 帧一次 */
  poseEvery: 3,
  /** 手势：每 2 帧一次 */
  gestureEvery: 2,
});

/** 降级顺序：0=正常，1=丢姿态，2=姿态+手势都丢 */
const DROP_ORDER = Object.freeze(["pose", "gesture"]);

function createFrameScheduler({ schedule = {}, maxLevel = DROP_ORDER.length } = {}) {
  const every = { ...DEFAULT_SCHEDULE, ...(schedule ?? {}) };
  let index = 0;
  let level = 0;

  function reset() {
    index = 0;
    level = 0;
  }

  /**
   * 这一帧要跑哪些分析。
   * @returns {{face:boolean, pose:boolean, gesture:boolean, level:number, index:number}}
   */
  function plan() {
    const current = index;
    index += 1;

    // 正常情况（level 0）：每帧全跑。
    // 原因是文档同时要求「姿态每 3–5 帧」和「事件 P95 ≤300 ms」——
    // 按 3 帧节奏转头要两帧才触发，延迟会超 300 ms，所以只在降级时才抽帧。
    if (level === 0) {
      return { face: true, pose: true, gesture: true, level, index: current };
    }
    if (level === 1) {
      // 一级降级：优先丢姿态 → 姿态改为每 3 帧
      const pose = current % Math.max(1, every.poseEvery) === 0;
      return { face: true, pose, gesture: true, level, index: current };
    }
    // 二级：姿态和手势都丢，只剩脸（脸永远不丢）
    return { face: true, pose: false, gesture: false, level, index: current };
  }

  /** 超预算：按姿态 → 手势的顺序减负（脸永远保留） */
  function degrade() {
    level = Math.min(maxLevel, level + 1);
    return level;
  }

  /** 恢复：反向逐级恢复 */
  function recover() {
    level = Math.max(0, level - 1);
    return level;
  }

  return {
    plan,
    degrade,
    recover,
    reset,
    get level() {
      return level;
    },
    /** 当前被丢掉的分析（供日志/答辩展示） */
    get dropped() {
      return DROP_ORDER.slice(0, level);
    },
  };
}

/**
 * 预算调节器：根据每帧耗时决定是否降级。
 *
 * 为什么需要它：文档同时要求「姿态每 3–5 帧」与「事件 P95 ≤300 ms」。
 * 按 3 帧节奏，转头要连续 2 帧才触发，延迟会超过 300 ms。
 * 所以正常情况**每帧都跑**（保延迟），只有在持续超预算时才按 DROP_ORDER 减负：
 * 先丢姿态（降到每 3 帧），再丢手势，脸永远不丢。
 */
function createBudgetGovernor({ budgetMs = 90, degradeAfter = 6, recoverAfter = 30 } = {}) {
  let level = 0;
  let slowStreak = 0;
  let fastStreak = 0;

  return {
    /** 喂一帧的耗时（毫秒），返回当前降级级别 0..2 */
    sample(elapsedMs) {
      if (elapsedMs > budgetMs) {
        slowStreak += 1;
        fastStreak = 0;
        if (slowStreak >= degradeAfter) {
          level = Math.min(DROP_ORDER.length, level + 1);
          slowStreak = 0;
        }
      } else if (elapsedMs < budgetMs * 0.6) {
        fastStreak += 1;
        slowStreak = 0;
        if (fastStreak >= recoverAfter) {
          level = Math.max(0, level - 1);
          fastStreak = 0;
        }
      } else {
        slowStreak = 0;
        fastStreak = 0;
      }
      return level;
    },
    get level() {
      return level;
    },
    get dropped() {
      return DROP_ORDER.slice(0, level);
    },
    reset() {
      level = 0;
      slowStreak = 0;
      fastStreak = 0;
    },
  };
}

/**
 * 本地视觉资源清单与探测工具（主线程 / 页面适配层共用，纯 JS，可被 Node 单测）。
 *
 * 本地模式只允许从同源本地资源目录加载脚本、WASM 与权重，禁止隐式回退 CDN。
 * HEAD 成功不代表 GET 成功：真正加载时仍可能 404 / 错 MIME / 截断 / 离线，
 * 这里提供可单独测试的 HEAD+GET 探测，并把缺件整理成可展示的清单。
 */

const DEFAULT_LOCAL_MODELS_ROOT = "/vision/runtime/models";

/** 部署包必须齐全的本地视觉文件（相对 models root）。 */
const LOCAL_VISION_FILES = Object.freeze([
  "vendor/vision_bundle.mjs",
  "vendor/vision_bundle.js",
  "wasm/vision_wasm_internal.js",
  "wasm/vision_wasm_internal.wasm",
  "wasm/vision_wasm_nosimd_internal.js",
  "wasm/vision_wasm_nosimd_internal.wasm",
  "face_landmarker.task",
]);

const LOCAL_FILE_SET = new Set(LOCAL_VISION_FILES);
const LOCAL_DIRS = new Set(["wasm", "vendor"]);
const MIME_RULES = [
  { test: /\.(mjs|js)$/i, accept: /(?:java|ecma)script|text\/plain/i, description: "JavaScript MIME" },
  { test: /\.wasm$/i, accept: /application\/wasm|application\/octet-stream/i, description: "application/wasm MIME" },
  { test: /\.task$/i, accept: /application\/octet-stream|application\/binary|model/i, description: "二进制模型 MIME" },
];

function normalizeRoot(modelsRoot) {
  if (typeof modelsRoot !== "string" || !modelsRoot.trim()) {
    throw new Error("本地视觉资源目录不能为空");
  }
  const root = modelsRoot.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(root) || root.startsWith("//") || root.includes("\\")) {
    throw new Error(`本地视觉资源目录必须是同源本地路径：${modelsRoot}`);
  }
  if (!root.startsWith("/")) throw new Error(`本地视觉资源目录必须以 / 开头：${modelsRoot}`);
  return root.replace(/\/+$/, "");
}

/**
 * 把资源值解析成同源本地清单路径；拒绝外域 URL、协议相对地址、反斜杠与 ..。
 * 返回规范化后的同源绝对路径（默认根 /vision/runtime/models）。
 */
function resolveLocalAsset(value, modelsRoot = DEFAULT_LOCAL_MODELS_ROOT) {
  const root = normalizeRoot(modelsRoot);
  if (typeof value !== "string" || !value.trim()) {
    throw new Error("本地视觉资源路径不能为空");
  }
  const raw = value.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith("//") || raw.includes("\\") ||
      raw.includes("?") || raw.includes("#") || raw.includes("\0")) {
    throw new Error(`拒绝非本地视觉资源：${value}`);
  }
  let rel;
  if (raw === root) rel = "";
  else if (raw.startsWith(root + "/")) rel = raw.slice(root.length + 1);
  else if (!raw.startsWith("/")) rel = raw.replace(/^\.\//, "");
  else throw new Error(`拒绝不在本地视觉资源目录内的路径：${value}`);
  if (rel.includes("..") || rel.startsWith("/") || rel.includes("//")) {
    throw new Error(`拒绝越界的本地视觉资源路径：${value}`);
  }
  if (rel === "" || LOCAL_DIRS.has(rel)) return `${root}/${rel}`.replace(/\/$/, "");
  if (!LOCAL_FILE_SET.has(rel)) {
    throw new Error(`本地视觉资源不在清单内：${value}`);
  }
  return `${root}/${rel}`;
}

function localAssetPaths(modelsRoot = DEFAULT_LOCAL_MODELS_ROOT) {
  const root = normalizeRoot(modelsRoot);
  const resolve = (rel) => resolveLocalAsset(`${root}/${rel}`, root);
  return {
    modelsRoot: root,
    moduleUrl: resolve("vendor/vision_bundle.mjs"),
    umdUrlLocal: resolve("vendor/vision_bundle.js"),
    wasmRoot: `${root}/wasm`,
    modelUrl: resolve("face_landmarker.task"),
    files: LOCAL_VISION_FILES.map((rel) => `${root}/${rel}`),
  };
}

class VisionModelMissingError extends Error {
  constructor(missingFiles = [], detail = "") {
    const files = (Array.isArray(missingFiles) ? missingFiles : [missingFiles]).filter(Boolean);
    const list = files.length ? files.join("、") : "本地视觉资源";
    const suffix = detail ? `（${detail}）` : "";
    super(`本地视觉模型缺失或不可用：${list}${suffix}。请由部署者安装本地视觉资源包后重试；仍可继续文字对话。`);
    this.name = "VisionModelMissingError";
    this.code = "VISION_LOCAL_ASSET_MISSING";
    this.missingFiles = files;
    this.detail = detail;
  }
}

/** 把加载期异常统一包装成可展示的缺件错误（不吞掉真正的非资源错误类型）。 */
function toVisionModelMissingError(error, fallbackFiles = []) {
  if (error instanceof VisionModelMissingError) return error;
  const files = Array.isArray(error?.missingFiles) && error.missingFiles.length
    ? error.missingFiles
    : fallbackFiles;
  return new VisionModelMissingError(files, error?.message ? String(error.message) : "");
}

function mimeAcceptable(rel, contentType) {
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!mime) return true; // 某些静态服务器省略 Content-Type；交给实际解析失败兜底
  if (mime === "text/html") return false;
  const rule = MIME_RULES.find((item) => item.test.test(rel));
  return rule ? rule.accept.test(mime) : true;
}

async function readBodyLength(response) {
  try {
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      let total = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) total += Number(value.byteLength ?? value.length ?? 0);
      }
      try { await reader.cancel(); } catch { /* ignore */ }
      return total;
    }
    if (typeof response.arrayBuffer === "function") {
      const buffer = await response.arrayBuffer();
      return Number(buffer?.byteLength ?? 0);
    }
  } catch {
    return -1;
  }
  return 0;
}

/**
 * 探测全部本地视觉清单文件。
 * verifyGet=true（默认）时 HEAD 成功之后还会验证 GET 的状态、MIME 与非空响应体，
 * 用来发现"HEAD 200 但 GET 404/错 MIME/截断/离线"的部署缺陷。
 */
async function probeLocalAssets(fetchImpl, {
  modelsRoot = DEFAULT_LOCAL_MODELS_ROOT,
  files = LOCAL_VISION_FILES,
  verifyGet = true,
} = {}) {
  if (typeof fetchImpl !== "function") throw new Error("probeLocalAssets 需要 fetch 函数");
  const root = normalizeRoot(modelsRoot);
  const details = [];
  const missingFiles = [];
  const failedFiles = [];

  for (const entry of files) {
    const rel = typeof entry === "string" ? entry : entry.rel;
    const localUrl = `${root}/${rel}`;
    const detail = {
      file: rel,
      url: localUrl,
      head: null,
      get: null,
      ok: false,
      reason: null,
    };
    try {
      resolveLocalAsset(localUrl, root);
    } catch (error) {
      detail.reason = String(error.message || error);
      missingFiles.push(rel);
      failedFiles.push(detail);
      details.push(detail);
      continue;
    }
    try {
      // redirect:"error"：同源本地资源一旦返回 3xx，fetch 直接失败，绝不跟随到外域。
      const head = await fetchImpl(localUrl, { method: "HEAD", cache: "no-store", redirect: "error" });
      detail.head = head.status;
      if (head.redirected) {
        detail.reason = "HEAD 拒绝重定向";
      } else if (!head.ok) {
        detail.reason = `HEAD ${head.status}`;
      } else if (verifyGet) {
        const get = await fetchImpl(localUrl, { method: "GET", cache: "no-store", redirect: "error" });
        detail.get = get.status;
        const contentType = get.headers?.get?.("content-type") || "";
        const rawLength = get.headers?.get?.("content-length");
        const declaredLength = rawLength === null || rawLength === undefined || rawLength === ""
          ? NaN
          : Number(rawLength);
        if (get.redirected) {
          detail.reason = "GET 拒绝重定向";
        } else if (!get.ok) {
          detail.reason = `GET ${get.status}`;
        } else if (!mimeAcceptable(rel, contentType)) {
          detail.reason = `GET 错误 MIME: ${contentType || "unknown"}`;
        } else if (Number.isFinite(declaredLength) && declaredLength <= 0) {
          detail.reason = "GET 内容为空/截断";
        } else {
          const bodyLength = await readBodyLength(get);
          if (bodyLength <= 0) {
            detail.reason = "GET 响应体为空/被截断";
          } else if (Number.isFinite(declaredLength) && bodyLength !== declaredLength) {
            detail.reason = `GET 响应体被截断（声明 ${declaredLength} 字节，实际 ${bodyLength} 字节）`;
          } else {
            detail.ok = true;
          }
        }
      } else {
        detail.ok = true;
      }
    } catch (error) {
      detail.reason = `请求失败: ${String(error?.message || error)}`;
    }
    if (!detail.ok) {
      if (!missingFiles.includes(rel)) missingFiles.push(rel);
      failedFiles.push(detail);
    }
    details.push(detail);
  }

  return { ok: missingFiles.length === 0, missingFiles, failedFiles, details, modelsRoot: root };
}

/**
 * classic worker 的主体（被 tools/build_worker.mjs 拼到 signals.js + pipeline.js 之后）。
 *
 * 为什么必须是 classic worker：
 *   MediaPipe 的 FilesetResolver 用 self.importScripts() 载 wasm 胶水代码；
 *   module worker 里没有 importScripts、classic worker 里不能用动态 import，
 *   所以两边合起来的解只有「classic worker + 静态拼接」。
 *
 * 本文件不是模块，不要写 import / export。
 */

/* global self, createPipeline, OffscreenCanvas */

var visionLandmarker = null;
var visionPipeline = null;
var visionEmotion = null;
var visionFlow = null;
// 会话级聚合（P0-1）：只累计计数，不保存原始帧；与主线程共用同一个 reporter 封装
var visionReporter = null;
var visionScheduler = null;
var visionGovernor = null;
var visionProbe = null;
var visionProbeCtx = null;
var visionConfig = null;

function visionEstimateBrightness(source) {
  try {
    if (!visionProbeCtx) return null;
    visionProbeCtx.drawImage(source, 0, 0, visionProbe.width, visionProbe.height);
    var data = visionProbeCtx.getImageData(0, 0, visionProbe.width, visionProbe.height).data;
    var total = 0;
    for (var i = 0; i < data.length; i += 4) {
      total += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    }
    return total / (data.length / 4);
  } catch (e) {
    return null;
  }
}

function visionStage(name, from, t0) {
  var now = performance.now();
  self.postMessage({
    type: "stage",
    name: name,
    ms: Math.round(now - from),
    totalMs: Math.round(now - t0),
  });
}

function visionMissingAsset(message, files) {
  var error = new Error(message);
  error.code = "VISION_LOCAL_ASSET_MISSING";
  error.missingFiles = files || [];
  return error;
}

/** 本地模式只允许清单内的本地 UMD；不再隐式回退 CDN。 */
function visionLoadUmd(config, t0) {
  var local = config.umdUrlLocal || "/vision/runtime/models/vendor/vision_bundle.js";
  try {
    self.importScripts(local);
  } catch (e1) {
    if (config.localOnly === false && config.umdUrlRemote) self.importScripts(config.umdUrlRemote);
    else {
      throw visionMissingAsset(
        "本地视觉模型缺失或不可用：" + local + "。请由部署者安装本地视觉资源包后重试；仍可继续文字对话。",
        [local]
      );
    }
  }
  if (!self.Vision) {
    throw visionMissingAsset(
      "本地视觉模型缺失或不可用：" + local + "（vision_bundle.js 未暴露 Vision 全局对象）。仍可继续文字对话。",
      [local]
    );
  }
  visionStage("umd(importScripts)", t0, t0);
}

async function visionInit(config) {
  if (visionFlow) visionFlow.reset();
  visionFlow = null;
  visionConfig = config;
  var t0 = performance.now();

  // 本地模式：加载前先做 HEAD+GET 全量探测（拒绝重定向/错误 MIME/截断），
  // 真实缺件名随业务 error 回传页面；两条路径共用 local-assets.js。
  if (config.localOnly !== false && config.preflight !== false &&
      typeof fetch === "function" && typeof probeLocalAssets === "function") {
    var preflight = await probeLocalAssets(fetch, {
      modelsRoot: typeof DEFAULT_LOCAL_MODELS_ROOT === "string" ? DEFAULT_LOCAL_MODELS_ROOT : "/vision/runtime/models",
      verifyGet: true,
    });
    if (!preflight.ok) {
      throw visionMissingAsset(
        "本地视觉模型缺失或不可用：" + preflight.missingFiles.join("、") +
        "。请由部署者安装本地视觉资源包后重试；仍可继续文字对话。",
        preflight.missingFiles
      );
    }
  }

  visionProbe = new OffscreenCanvas(config.probeSize || 32, config.probeSize || 32);
  visionProbeCtx = visionProbe.getContext("2d", { willReadFrequently: true });

  var t = performance.now();
  visionPipeline = createPipeline({
    thresholds: config.thresholds,
    calibrateMs: config.calibrateMs || 0,
    cameraEpoch: config.cameraEpoch,
    now: function () {
      return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    },
    onCalibration: function (result) {
      // 校准结束后强制第一条标签：否则校准期的 lastLabel 会让稳定输入只剩一条分类
      if (visionEmotion) visionEmotion.forceNextLabel();
      self.postMessage({ type: "calibration", result: result });
      // 52 维基线喂给强度计算（若表情模块已建好）；重采失败时清空旧基线，与主线程一致
      if (visionEmotion) visionEmotion.setBaseline(result && result.baseline ? result.baseline : null);
    },
    onCalibrationStale: function (reasons) {
      self.postMessage({ type: "calibrationStale", reasons: reasons });
    },
    onObservation: function (observation) {
      self.postMessage({ type: "observation", observation: observation });
    },
  });
  // 表情规则分类和主线程共用 emotion.js（已拼进本脚本）；真权重接入后换这里即可。
  visionEmotion = config.emotion === false ? null : createEmotionTracker({
    intervalMs: config.emotionIntervalMs,
    stateIntervalMs: config.emotionStateIntervalMs || config.emotionIntervalMs,
    // 与主线程同源：emotionTemporal 布尔 true 才开启时序证据
    temporal: config.emotionTemporal === true,
    minScore: config.emotionMinScore,
    speechPolicy: config.emotionSpeechPolicy,
    // 异步分类器（若主线程把错误转发进来）不能静默：回传主线程由页面展示
    onClassifierError: function (error) {
      self.postMessage({ type: "classifierError", message: String((error && error.message) || error) });
    },
  });
  visionFlow = createLiveLKBridge(config, function (diag) {
    self.postMessage({ type: "liveLK", diag: diag });
  });
  // 若校准在表情模块创建之前就已产出（极短窗口），补一次
  if (visionEmotion && visionPipeline.baseline) visionEmotion.setBaseline(visionPipeline.baseline);
  // 分时调度（与主线程同一套语义）：正常每帧全跑，超预算才丢姿态/手势
  visionReporter = config.visionState
    ? createVisionStateReporter({
        window: createSessionWindow(config.visionStateWindows || { shortMs: 2000, midMs: 12000, longMs: 60000 }),
        intervalMs: config.visionStateIntervalMs || 1000,
        onState: function (summary) {
          self.postMessage({ type: "visionState", summary: summary });
        },
      })
    : null;
  visionScheduler = createFrameScheduler({ schedule: config.schedule });
  visionGovernor = createBudgetGovernor({
    budgetMs: config.budgetMs || (1000 / Math.max(6, config.fps || 12)) * 1.3,
    degradeAfter: config.degradeAfter || 6,
    recoverAfter: config.recoverAfter || 30,
  });
  visionStage("pipeline", t, t0);

  t = performance.now();
  visionLoadUmd(config, t0);
  visionStage("umd", t, t0);

  t = performance.now();
  try {
    var fileset = await self.Vision.FilesetResolver.forVisionTasks(config.wasmRoot);
  } catch (eFileset) {
    if (config.localOnly !== false) {
      throw visionMissingAsset(
        "本地视觉 WASM 缺失或不可用：" + config.wasmRoot + "（" + String(eFileset && eFileset.message ? eFileset.message : eFileset) + "）。仍可继续文字对话。",
        [
          config.wasmRoot + "/vision_wasm_internal.js",
          config.wasmRoot + "/vision_wasm_internal.wasm",
          config.wasmRoot + "/vision_wasm_nosimd_internal.js",
          config.wasmRoot + "/vision_wasm_nosimd_internal.wasm",
        ]
      );
    }
    throw eFileset;
  }
  visionStage("fileset", t, t0);

  t = performance.now();
  try {
    visionLandmarker = await self.Vision.FaceLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: config.modelUrl, delegate: config.delegate },
      runningMode: "VIDEO",
      numFaces: config.numFaces || 1,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
      minFaceDetectionConfidence: 0.5,
      minFacePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    });
  } catch (eModel) {
    if (config.localOnly !== false) {
      throw visionMissingAsset(
        "本地视觉模型缺失或不可用：" + config.modelUrl + "（" + String(eModel && eModel.message ? eModel.message : eModel) + "）。仍可继续文字对话。",
        [config.modelUrl]
      );
    }
    throw eModel;
  }
  visionStage("createFromOptions(wasm编译+模型)", t, t0);

  self.postMessage({ type: "ready", totalMs: Math.round(performance.now() - t0) });
}

self.onmessage = async function (event) {
  var message = event.data;
  if (!message || typeof message !== "object") return;

  if (message.type === "init") {
    try {
      await visionInit(message.config);
    } catch (error) {
      var initError = {
        type: "error",
        message: String(error && error.message ? error.message : error),
      };
      if (error && error.code) initError.code = error.code;
      if (error && error.missingFiles) initError.missingFiles = error.missingFiles;
      self.postMessage(initError);
    }
    return;
  }

  if (message.type === "resetLK") {
    if (visionFlow) visionFlow.reset();
    return;
  }

  if (message.type === "close") {
    if (visionFlow) visionFlow.reset();
    visionFlow = null;
    try {
      if (visionLandmarker && visionLandmarker.close) visionLandmarker.close();
    } catch (e) {
      /* 忽略 */
    }
    visionLandmarker = null;
    self.close();
    return;
  }

  if (message.type === "frame") {
    var bitmap = message.bitmap;
    var tMs = message.t_ms;
    if (!visionLandmarker || !visionPipeline) {
      if (bitmap && bitmap.close) bitmap.close();
      self.postMessage({ type: "tick", t_ms: tMs, level: visionScheduler ? visionScheduler.level : 0 });
      return;
    }
    try {
      var inferStart = performance.now();
      var result = visionLandmarker.detectForVideo(bitmap, tMs);
      var elapsed = performance.now() - inferStart;
      var level = visionGovernor ? visionGovernor.sample(elapsed) : 0;
      while (visionScheduler && visionScheduler.level < level) visionScheduler.degrade();
      while (visionScheduler && visionScheduler.level > level) visionScheduler.recover();
      var plan = visionScheduler ? visionScheduler.plan() : { face: true, pose: true, gesture: true };
      var face = result && result.faceLandmarks && result.faceLandmarks[0] ? result.faceLandmarks[0] : null;
      var frame = {
        t_ms: tMs,
        landmarks: face,
        blendshapes: result ? result.faceBlendshapes : null,
        brightness: face ? visionEstimateBrightness(bitmap) : null,
        plan: plan,
      };
      visionPipeline.feed(frame);
      var snapshot = visionPipeline.lastFrame || visionPipeline.debug();
      var admitted = isFrameAdmitted(snapshot);
      var head = null;
      try { head = headPose(face); } catch (e) { head = null; }
      var gaze = null;
      try { gaze = eyeGaze(face); } catch (e) { gaze = null; }
      var extras = {
        gaze: gaze,
        head: head,
        plan: plan,
        speaking: message.speaking === true,
        qualityReasons: snapshot.reasons || [],
        frameSeq: snapshot.frameSeq,
        cameraEpoch: snapshot.cameraEpoch,
      };
      if (visionFlow) extras.lk = visionFlow.update(bitmap, frame, snapshot, admitted, extras.speaking);
      var model = null;
      if (visionEmotion) {
        if (admitted) {
          // 准入帧才更新表情/事件；无脸也传 null，让 detector 按协议收尾活动。
          model = visionEmotion.update(frame.blendshapes || null, tMs, snapshot.quality, extras);
          if (model) {
            // 与主线程同序：先让 pipeline 外发 model_result，再回传 12 Hz state，
            // 这样两条路径在同一帧上的 vision seq 顺序一致。
            if (model.emit_model_result && model.labels.length > 0) {
              var payload = {
                t_ms: model.t_ms,
                labels: model.labels,
                model_version: model.model_version,
                quality: snapshot.quality,
                frameSeq: model.origin_frame_seq !== undefined ? model.origin_frame_seq : snapshot.frameSeq,
                cameraEpoch: model.origin_camera_epoch !== undefined ? model.origin_camera_epoch : snapshot.cameraEpoch,
              };
              var extended = [
                "regions", "asym", "intensity", "affect", "events", "blink", "gaze", "head",
                "emission_status", "label_version", "source", "baseline_frames",
              ];
              for (var i = 0; i < extended.length; i++) {
                if (model[extended[i]] !== undefined) payload[extended[i]] = model[extended[i]];
              }
              visionPipeline.pushModelResult(payload);
            }
            if (visionConfig && visionConfig.stateStream) {
              self.postMessage({ type: "state", state: Object.assign({}, model, { quality: snapshot.quality }) });
            }
          }
        } else if (snapshot.stale) {
          // 触发重校帧：不产生任何肯定观察，只撤销已送出的旧表达活动。
          var flushed = visionEmotion.update(null, tMs, "unavailable", extras);
          if (flushed && visionConfig && visionConfig.stateStream) {
            self.postMessage({ type: "state", state: Object.assign({}, flushed, { quality: "unavailable" }) });
          }
          if (visionEmotion.forceNextLabel) visionEmotion.forceNextLabel();
        }
      }
      // 会话聚合与 emotion/model 解耦：无脸/unavailable/emotion:false 也喂样本
      if (visionReporter) {
        var gazeX = gaze && Number.isFinite(gaze.gazeX) ? gaze.gazeX : null;
        visionReporter.push({
          tMs,
          face,
          quality: snapshot.quality,
          snapshot,
          model,
          gazeX,
          gazeSource: model && model.gaze ? model.gaze.source : (gaze ? gaze.source : null),
        });
      }
      // M4：页面开了调试面板时才回传判据快照
      if (visionConfig && visionConfig.debug) {
        self.postMessage({ type: "debug", debug: visionPipeline.debug() });
      }
    } catch (error2) {
      if (visionFlow) visionFlow.reset();
      self.postMessage({
        type: "error",
        message: String(error2 && error2.message ? error2.message : error2),
      });
    } finally {
      if (bitmap && bitmap.close) bitmap.close();
      self.postMessage({ type: "tick", t_ms: tMs, level: visionScheduler ? visionScheduler.level : 0 });
    }
  }
};
