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
  /** 判定"画面不可用"前允许的无人脸时长（毫秒） */
  faceGraceMs: 1200,
  /** 同类事件的最小间隔（冷却），避免一帧一条刷屏 */
  cooldownMs: 320,
  /** EMA 平滑系数 */
  smooth: 0.35,
  /** M5：滑动窗口长度（基线要求 0.5–1 秒），用于给出可解释的窗口统计 */
  windowMs: 600,
  /** M3：视线代理的"看向镜头"阈值（归一化偏移） */
  gazeCenter: 0.3,
  gazeVertical: 0.4,
  /** 自适应基线：起判点 = 静息基线 + mouthRise；释放点比起判低 mouthHysteresis */
  mouthRise: 0.07,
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
  const open = (map.jawOpen ?? 0) + (map.mouthFunnel ?? 0) * 0.5;
  const shape =
    (map.mouthPucker ?? 0) +
    (map.mouthStretchLeft ?? 0) * 0.5 +
    (map.mouthStretchRight ?? 0) * 0.5 +
    (map.mouthUpperUpLeft ?? 0) * 0.25 +
    (map.mouthUpperUpRight ?? 0) * 0.25 +
    (map.mouthLowerDownLeft ?? 0) * 0.25 +
    (map.mouthLowerDownRight ?? 0) * 0.25;
  return clamp01(open + shape * 0.8);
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
  const nose = pick(landmarks, LM.noseTip);
  const lIn = pick(landmarks, LM.leftEyeInner);
  const rIn = pick(landmarks, LM.rightEyeInner);
  const lOut = pick(landmarks, LM.leftEyeOuter);
  const rOut = pick(landmarks, LM.rightEyeOuter);
  const chin = pick(landmarks, LM.chin);
  if (!nose || !lIn || !rIn || !chin) return null;

  const eyeMidX = (lIn.x + rIn.x) / 2;
  const eyeMidY = (lIn.y + rIn.y) / 2;
  const eyeSpan = dist(lOut ?? lIn, rOut ?? rIn) || dist(lIn, rIn);
  if (!Number.isFinite(eyeSpan) || eyeSpan <= 0) return null;

  // 偏航：直接用"鼻尖相对脸部外接框中心的横向位移"（归一化坐标，×100 放大成百分之一脸宽）。
  // 教训：归一化（除以眼距/脸宽）再钳位，会让真实数据长期顶在上限，
  // 人再转数值也不变 → 偏差恒 0 → 永远不出事件（现场原始偏航曾恒为 -1.2 / -2）。
  // 位移量本身已经包含"转头"的信息，阈值按归一化坐标给（0.02 ≈ 2% 画幅宽）。
  const box = faceBox(landmarks);
  const yawCenter = box ? box.centerX : eyeMidX;
  const yaw = (nose.x - yawCenter) * 100;

  const chinDx = Math.abs(chin.y - eyeMidY) || 1;
  const pitch = clamp((nose.y - eyeMidY) / chinDx, 0, 1) * 2 - 1;

  // roll：两眼外角连线的倾角（度）。歪头就是这条线变斜。
  let roll = 0;
  if (rOut && lOut) {
    roll = (Math.atan2(rOut.y - lOut.y, rOut.x - lOut.x) * 180) / Math.PI;
  }
  return { yaw, pitch, roll, eyeSpan, noseX: nose.x, yawCenter };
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
  const gazeX = clamp(offsetX / halfWidth, -1, 1);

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
      gazeY = clamp(offsetY / halfHeight, -1, 1);
    }
  }

  return { gazeX: round3(gazeX), gazeY: gazeY === null ? null : round3(gazeY) };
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
      mean: round3(total / count),
      activeRatio: round3(active / count),
      floor: round3(quantile(windowBuffer.map((item) => item.raw), 0.25)),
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
    return { floor: round3(floor), on: round3(on), off: round3(off) };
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
    yawRef = null;
    prevYawSigned = null;
    prevYawDelta = 0;
  }

  function reset() {
    smoothedMouth = 0;
    mouthActive = false;
    mouthAbove = 0;
    headTurned = false;
    headAbove = 0;
    lastFaceMs = -Infinity;
    unavailableSent = false;
    lastEmit = { mouth_motion: -Infinity, head_turn: -Infinity, unavailable: -Infinity };
    firstMs = null;
    windowBuffer.length = 0;
    lastDebug = { ...lastDebug, face: false, reasons: ["no_face"], quality: "unavailable" };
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
      lastDebug = {
        t_ms: t,
        face: false,
        raw: 0,
        smoothed: round3(smoothedMouth),
        mouthActive: false,
        mouthAbove: 0,
        yaw: 0,
        yawSigned: 0,
        headTurned: false,
        quality: "unavailable",
        reasons: ["no_face"],
        brightness: frame.brightness ?? null,
        faceRatio: 0,
        centerX: 0.5,
        gazeX: null,
        gazeY: null,
        lookingAtCamera: false,
        window: updateWindow(t, 0),
      };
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
        return {
          t_ms: t,
          event: "mouth_motion",
          quality,
          confidence: round3(clamp01(mouthPeak)),
          phase: "end",
          start_ms: mouthStartMs,
          peak_ms: mouthPeakMs,
          peak_value: round3(clamp01(mouthPeak)),
          end_ms: t,
          duration_ms: t - mouthStartMs,
        };
      }
    }

    // 头部：只在"从回正到偏开"的跨越时刻发一条
    const yaw = pose ? Math.abs(pose.yaw - yawOffset) : 0;
    const yawSigned = pose ? pose.yaw : 0;
    if (pose) {
      // 慢速参考跟随当前姿势；dev = 相对它的瞬时偏移（转头就是一次 dev 突变）
      yawRef = yawRef === null ? yawSigned : yawRef + (yawSigned - yawRef) * thresholds.yawRefAlpha;
    }
    const yawDev = pose ? Math.abs(yawSigned - (yawRef ?? yawSigned)) : 0;
    // 角速度：快速转头时参考来不及跟，靠它兜住（噪声一般在 0.03 以下）
    const yawDelta = pose && prevYawSigned !== null ? yawSigned - prevYawSigned : 0;
    const yawSpeed = Math.abs(yawDelta);
    if (pose) prevYawSigned = yawSigned;
    const headSignal = Math.max(yawDev, yawSpeed);
    // 比较结束后再更新，避免自己和自己比
    const lastDelta = prevYawDelta;

    if (!headTurned) {
      const fastTurn = headSignal >= thresholds.yawFastOn;
      if (headSignal >= thresholds.yawOn) {
        headAbove += 1;
        if (fastTurn || headAbove >= thresholds.headFramesToArm) {
          headTurned = true;
          headPeak = headSignal;
          headStartMs = t;
          headPeakMs = t;
        }
      } else {
        headAbove = 0;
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
        headAbove = 0;
        headEmitted = false;
        const ended = wasEmitted
          ? {
            t_ms: t,
            event: "head_turn",
            quality,
            confidence: round3(clamp01(headPeak / 10)),
            phase: "end",
            start_ms: headStartMs,
            peak_ms: headPeakMs,
            peak_value: round3(headPeak),
            end_ms: t,
            duration_ms: t - headStartMs,
          }
          : null;
        headPeak = 0;
        if (ended) return ended;
      }
    }
    if (pose) prevYawDelta = yawDelta;

    // M4：每帧都更新调试快照（含命中的具体依据），与是否发事件无关
    lastDebug = {
      t_ms: t,
      face: true,
      raw: round3(raw),
      smoothed: round3(smoothedMouth),
      mouthActive,
      mouthAbove,
      yaw: round3(yaw),
      // 本轮流头的峰值偏航：现场调阈值时最有用
      yawPeak: round3(headPeak),
      // 最原始的输入：用来区分"帧没更新"与"算法算错"
      yawRaw: pose ? round3(pose.yaw) : 0,
      roll: pose ? round3(pose.roll ?? 0) : 0,
      yawRatio: pose ? round3(pose.yawRatio ?? 0) : 0,
      eyeSpan: pose ? round3(pose.eyeSpan ?? 0) : 0,
      yawDev: round3(yawDev),
      yawSpeed: round3(yawSpeed),
      yawDelta: round3(yawDelta),
      headSignal: round3(headSignal),
      // 带符号的原始偏航：个人基线要它，取绝对值会丢符号
      yawSigned: pose ? round3(pose.yaw) : 0,
      headTurned,
      quality,
      reasons: reasons.length ? reasons : [],
      brightness: typeof frame.brightness === "number" ? Math.round(frame.brightness) : null,
      faceRatio: box ? round3(box.area) : 0,
      centerX: box ? round3(box.centerX) : 0.5,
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

    if (mouthActive && t - lastEmit.mouth_motion >= thresholds.cooldownMs) {
      lastEmit.mouth_motion = t;
      return {
        t_ms: t,
        event: "mouth_motion",
        quality,
        confidence: round3(clamp01(Math.max(raw, smoothedMouth))),
        // 持续张嘴：按冷却刷新同一条事件（start 不变、peak 更新、尚未结束）
        phase: "start",
        start_ms: mouthStartMs,
        peak_ms: mouthPeakMs,
        peak_value: round3(clamp01(mouthPeak)),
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
        confidence: round3(clamp01(yaw / (thresholds.yawOn * 2))),
        phase: "start",
        start_ms: headStartMs,
        peak_ms: headPeakMs,
        peak_value: round3(headPeak),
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

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function round3(value) {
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
  return { left: round3(left), right: round3(right), mean: round3((left + right) / 2), diff: round3(Math.abs(left - right)) };
}

/** 四个区域的均值与峰值。峰值用 95% 分位近似（避免单帧尖峰主导）。 */
function regionStats(map) {
  const out = {};
  for (const [name, keys] of Object.entries(REGIONS)) {
    const values = keys.map((key) => map[key] ?? 0).sort((a, b) => a - b);
    const peakIndex = Math.min(values.length - 1, Math.floor(values.length * 0.95));
    out[name] = { mean: round3(meanOf(values)), peak: round3(values[peakIndex] ?? 0) };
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
    perRegion[name] = round3(motion(regions[name].peak, base));
    total += perRegion[name];
  }
  return { overall: round3(total / Object.keys(regions).length), perRegion };
}

/** 眨眼：取左右均值，同时给出左右是否分开（单眼眨是重要线索）。 */
function blinkStats(map) {
  const pair = pairStats(map, LEFT_RIGHT_PAIRS.blink);
  return { level: pair.mean, left: pair.left, right: pair.right, unilateral: pair.diff > 0.25 };
}

function round3(value) {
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
    .map(([key, weight]) => ({ key, contribution: round3((map[key] ?? 0) * weight) }))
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
      ...topEvidence(map, POSITIVE).map((item) => ({ ...item, side: "positive" })),
      ...topEvidence(map, NEGATIVE).map((item) => ({ ...item, side: "negative" })),
    ].slice(0, 3),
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

function clamp(low, high, value) {
  return Math.min(high, Math.max(low, value));
}

function round3(value) {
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
  brow_flash: { on: 0.34, off: 0.18, minMs: 80 },
  smile_onset: { on: 0.3, off: 0.15, minMs: 120 },
  lip_press: { on: 0.28, off: 0.14, minMs: 120 },
  gaze_aversion: { on: 0.6, off: 0.4, minMs: 200 },
  blink: { on: 0.5, off: 0.25, minMs: 40 },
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

  function reset() {
    active.clear();
  }

  function update({ map, gaze = null, head = null, t_ms } = {}) {
    const events = [];
    for (const kind of EVENT_KINDS) {
      const limit = limits[kind];
      if (!limit) continue;
      const value = round3(valueOf(kind, { map, gaze, head }));
      const current = active.get(kind);

      if (!current) {
        if (value >= limit.on) {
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

  return { update, reset, activeKinds: () => Array.from(active.keys()) };
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

/** 对外事件里不要暴露内部状态字段。 */
function stripInternal(event) {
  const { announced, ...rest } = event;
  return rest;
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
        peak_value: round3(span),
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
        peak_value: round3(tilt.peak),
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

function round3(value) {
  return Math.round(value * 1000) / 1000;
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
  /** 偏航超过它算侧脸；单位与 signals.js 一致：鼻尖相对脸框中心的位移 ×100（≈0–20） */
  turnedYaw: 8,
};

function createCalibration(options = {}) {
  // 支持两种写法：
  //   createCalibration({ thresholds })            ← pipeline 的写法（signals 的阈值对象）
  //   createCalibration({ turnedYaw: 8, ... })     ← 直接覆盖单项
  // 之前只做了浅合并，thresholds 里的值根本没生效，一直用默认 0.35（单位还不一致），
  // 导致正脸（yaw≈0.5）也被判成 turned_away。
  const { thresholds = {}, ...rest } = options ?? {};
  const settings = { ...DEFAULT_CALIBRATION, ...(thresholds ?? {}), ...rest };
  const samples = [];
  let startedAt = null;
  let finished = false;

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
    if (sample.t_ms - startedAt >= settings.durationMs) finished = true;
  }

  function done() {
    if (finished) return true;
    // 兜底：调用方明确结束（例如只有 3 帧但已经超时）
    return samples.length >= settings.minFrames && startedAt !== null &&
      samples[samples.length - 1].t_ms - startedAt >= settings.durationMs;
  }

  function result() {
    return summarize(samples, settings);
  }

  return {
    add,
    done,
    result,
    get frames() {
      return samples.length;
    },
    /** 采样窗口用满或被显式结束 */
    finish() {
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
      visibility: round3(visibility),
      advice: "确认摄像头对着人、光线足够，再重新打开页面；期间角色仍可只用文字/语音开场。",
    };
  }

  const ratios = faces.map((sample) => sample.faceRatio);
  const brightnesses = faces.map((sample) => sample.brightness).filter((value) => value !== null);
  const yaws = faces.map((sample) => Math.abs(sample.yaw));
  const centers = faces.map((sample) => sample.centerX);
  const gazes = faces.map((sample) => sample.gazeX).filter((value) => value !== null);

  const faceRatio = { mean: round3(mean(ratios) ?? 0), min: round3(Math.min(...ratios)), max: round3(Math.max(...ratios)) };
  const brightness = brightnesses.length ? round3(mean(brightnesses)) : null;
  const yaw = { mean: round3(mean(yaws) ?? 0), max: round3(Math.max(...yaws)) };
  const centerX = round3(mean(centers) ?? 0.5);
  const gazeX = gazes.length ? round3(mean(gazes)) : null;

  const reasons = [];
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
    mean: round3(mean(faces.map((sample) => Math.abs(sample.yaw))) ?? 0),
    signed: round3(mean(faces.map((sample) => sample.yaw)) ?? 0),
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
    visibility: round3(visibility),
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
    values[key] = round3(series[Math.floor(series.length / 2)]);
  }
  if (Object.keys(values).length === 0) return null;

  return {
    frames: chosen.length,
    values,
    // 头部偏航：mean 是 |yaw| 的均值，signed 用来做个人基线偏移
    yaw: { mean: round3(mean(faces.map((s) => Math.abs(s.yaw))) ?? 0), signed: round3(mean(faces.map((s) => s.yaw)) ?? 0) },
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

function round3(value) {
  return Math.round(value * 1000) / 1000;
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
function scoreEmotions(faceBlendshapes, { baseline = null, neutralSlope = 1.7, temperature: temp = 0.16 } = {}) {
  const map = blendshapeMap(faceBlendshapes);
  if (Object.keys(map).length === 0) return [];

  // 按人基线：先减掉"这个人静息时的动作单元水平"，再算证据。
  // 否则常带轻微皱眉/抿嘴的人会被系统性地判成 sadness/anger。
  // baseline 是 calibrate.js 采到的 52 维中位数（没有时保持原样）。
  const adj = baseline
    ? Object.fromEntries(Object.entries(map).map(([key, value]) => [
      key, Math.max(0, value - (baseline[key] ?? 0)),
    ]))
    : map;

  const smileLeft = adj.mouthSmileLeft ?? 0;
  const smileRight = adj.mouthSmileRight ?? 0;
  const smile = (smileLeft + smileRight) / 2;
  const dimple = avg(adj, "mouthDimpleLeft", "mouthDimpleRight");
  const squint = avg(adj, "eyeSquintLeft", "eyeSquintRight",
    "cheekSquintLeft", "cheekSquintRight");
  const frown = avg(adj, "mouthFrownLeft", "mouthFrownRight");
  const lowerDown = avg(adj, "mouthLowerDownLeft", "mouthLowerDownRight");
  const innerUp = adj.browInnerUp ?? 0;
  const browDown = avg(adj, "browDownLeft", "browDownRight");
  const browUp = avg(adj, "browOuterUpLeft", "browOuterUpRight");
  const press = avg(adj, "mouthPressLeft", "mouthPressRight");
  const sneer = avg(adj, "noseSneerLeft", "noseSneerRight");
  const upperUp = avg(adj, "mouthUpperUpLeft", "mouthUpperUpRight");
  const jaw = adj.jawOpen ?? 0;
  const wide = avg(adj, "eyeWideLeft", "eyeWideRight");
  const stretch = avg(adj, "mouthStretchLeft", "mouthStretchRight");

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
  const peak = Math.max(...Object.values(raw));
  // neutralSlope 越大，中性先验越容易被证据压过。
  // 实测（真机 10 分钟）1.7 + 温度 0.16 会把 97.9% 的帧判成中性，
  // 连明显的笑也压不过它；所以把它做成可调参数并可实测对比。
  raw.neutral = clamp01(1 - neutralSlope * peak);

  // 温度越低越果断；0.16 让 0.5 以上的证据能压过中性先验，
  // 又不会把 0.1 的噪声放大成 90%。
  const temperature = temp;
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
  /** top1 与 top2 的最小分差；低于它说明"两类差不多"，按未确定处理，不硬给标签 */
  top2Margin = 0,
  /** 同一个 top1 至少连续出现几帧才允许发出（时间窗，压住来回抖） */
  stableFrames = 1,
  /** 是否用个人基线做动作单元归一（默认开；关闭用于对比实验） */
  useBaseline = false,
  /** 两次有效观测的最大间隔；超过就把"稳定候选"清零，避免沿用十秒前的计数 */
  candidateResetMs = 1000,
  /** 中性先验斜率：越大越不容易被中性吞掉（默认 8.0，实测对比见 docs/neutral-bias-comparison.md） */
  neutralSlope = 1.7,
  /** softmax 温度：越低越果断（默认 0.16） */
  temperature = 0.16,
} = {}) {
  let baselineValues = null;
  // 非默认配置（中性斜率/基线/margin/时间窗）会改变输出分布；
  // 在 model_version 上加后缀，避免新旧 model_result 混在一起无法区分。
  const customCalibration =
    top2Margin !== 0 ||
    stableFrames !== 1 ||
    useBaseline ||
    neutralSlope !== 1.7 ||
    temperature !== 0.16;
  const defaultModelVersion = customCalibration
    ? `${EMOTION_MODEL_VERSION}+calib`
    : EMOTION_MODEL_VERSION;
  // 注入 classifier 时也要标明“非默认校准”，否则新旧 model_result 无法区分
  const active = classifier
    ? (customCalibration
      ? Object.assign({}, classifier, {
        modelVersion: `${classifier.modelVersion ?? "classifier"}+calib`,
      })
      : classifier)
    : {
    modelVersion: defaultModelVersion,
    labelVersion: "blendshape-au",
    labelIds: EMOTION_LABEL_IDS,
    predict: ({ blendshapes }) => scoreEmotions(blendshapes, {
      baseline: useBaseline ? baselineValues : null,
      neutralSlope,
      temperature,
    }),
  };
  const labelIds = active.labelIds ?? EMOTION_LABEL_IDS;
  const detector = events ? createEventDetector() : null;
  // 姿态手势（点头/摇头/歪头）与表情事件互不影响，各自维护生命周期
  const gestures = events ? createGestureDetector() : null;

  let smoothed = null;
  let lastEmit = -Infinity;
  let lastStateEmit = -Infinity;
  let lastLabel = null;
  let lastConfidence = 0;
  let lastEmission = "unknown";
  // 52 维个人基线（calibrate.js 产出）；没有它时强度用默认静息先验
  let baselineRegions = null;
  // 滚动静息参考：长会话里一次性基线会漂移（实测 10 分钟后静息强度仍 ~0.09）
  const restHistory = [];
  // 事件在"本帧不发状态"时被算出来不能丢：先排队，等下一次输出带上
  let pendingEvents = [];
  // 异步推理：请求在途时记下时间戳；回来后先存 lateLabels，下一帧再落库
  let pendingRequest = null;
  let lateLabels = null;
  // 时间窗：同一个 top1 连续出现多少帧（压住来回抖）
  let stableTop = null;
  let stableCount = 0;
  // 上一次 update 的时间（任何质量都算），用于判断"观测间隔是否超限"
  let lastSeenAt = null;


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
    const gap = sorted.length > 1 ? top.score - sorted[1].score : 1;
    // 弱标签有两种：证据本身不够（score < minScore），或两类几乎并列（gap < margin）
    const weakByScore = top.label_id !== "neutral" && top.score < minScore;
    const weakByGap = top.label_id !== "neutral" && gap < top2Margin;
    const weak = weakByScore || weakByGap;
    return { sorted, weak, gap };
  }

  /** 校准完成后注入基线；只保留在内存里（文档 §0.4 隐私约束） */
  function setBaseline(baseline) {
    baselineRegions = baseline?.regions ?? null;
    baselineValues = baseline?.values ?? null;
  }

  function reset() {
    smoothed = null;
    lastEmit = -Infinity;
    lastStateEmit = -Infinity;
    lastLabel = null;
    lastConfidence = 0;
    lastEmission = "unknown";
    detector?.reset();
    gestures?.reset();
    restHistory.length = 0;
    pendingEvents = [];
    pendingRequest = null;
    lateLabels = null;
    stableTop = null;
    stableCount = 0;
    lastSeenAt = null;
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
    // 断帧/失联：如果距离上次 update 太久（例如关镜 10 秒后重新出现），
    // 之前累计的"稳定候选"不能沿用，否则恢复第一帧就会被当成第二帧直接发标签。
    const gap = lastSeenAt === null ? Infinity : t_ms - lastSeenAt;
    lastSeenAt = t_ms;
    if (gap > candidateResetMs) {
      stableTop = null;
      stableCount = 0;
    }

    // 只有完全不可用（没脸/没数据）才不产出；low 仍要给过程量与证据，
    // 否则低光或轻微偏头会让页面录制与基线报告整段空白
    if (quality === "unavailable") {
      // 失去有效观测：候选清零，恢复后从第一帧重新累计
      stableTop = null;
      stableCount = 0;
      return null;
    }
    if (quality === "low") {
      // 低质可能持续很久；不能把 low 之前的稳定候选带到恢复后的第一帧
      stableTop = null;
      stableCount = 0;
    }

    const map = blendshapeMap(faceBlendshapes);
    const hasMap = Object.keys(map).length > 0;
    // 规则版没有 blendshape 就等于没脸，直接不产出；注入的真实模型用像素推理，不依赖 map
    if (!classifier && !hasMap) return null;
    // 事件每帧都跑（事件需要连续帧才能定起止），输出按 stateIntervalMs 节流
    const fired = detector ? detector.update({ map, gaze: extras.gaze ?? null, head: extras.head ?? null, t_ms }) : [];
    // 调度器说这一帧丢手势（降级），就跳过手势分析；脸与表情不受影响
    const runGestures = gestures && extras.plan?.gesture !== false;
    const gestured = runGestures ? gestures.update({ head: extras.head ?? null, t_ms }) : [];

    // 异步标签已到达时，这一帧必须输出，否则会把结果压到下一个 83 ms 之外
    const stateDue = lateLabels !== null || t_ms - lastStateEmit >= stateIntervalMs;
    // 标签只在 good 质量下发（低光/偏头时不编情绪）
    const labelDue = quality === "good" && t_ms - lastEmit >= intervalMs;
    if (!stateDue && !labelDue) {
      // 这一帧不发状态，但已检测到的事件（尤其是 end）必须排队，否则状态机会卡住
      if (fired.length || gestured.length) pendingEvents.push(...fired, ...gestured);
      return null;
    }

    let sorted = null;
    let weak = true;
    /** 供时间窗判断：本次算出的原始 top1（未经稳定性过滤） */
    let candidateTop = null;
    if (lateLabels) {
      // 异步结果回来了：只要不过期就用它（这时不再重复请求）
      if (t_ms - lateLabels.t_ms <= lateMaxAgeMs) {
        sorted = lateLabels.sorted;
        weak = lateLabels.weak;
        candidateTop = sorted?.[0]?.label_id ?? null;
      }
      lateLabels = null;
    } else if (labelDue) {
      // 已有异步请求在途：不要每帧再发一次（否则慢推理会堆积请求）
      const scores = pendingRequest ? null : active.predict({ blendshapes: faceBlendshapes, t_ms, quality, ...extras });
      if (scores && typeof scores.then === "function") {
        // 真实 ONNX 的 run() 是异步的：记下请求时间，结果回来后存进 lateLabels，
        // 由下一次 update 落库（帧循环不阻塞，过程量照常 12 Hz 输出）。
        const requestT = t_ms;
        pendingRequest = { t_ms: requestT };
        Promise.resolve(scores)
          .then((resolved) => {
            if (!pendingRequest || pendingRequest.t_ms !== requestT) return; // 已被更新的请求取代
            pendingRequest = null;
            const computed = scoresToSorted(resolved);
            if (computed) lateLabels = { t_ms: requestT, ...computed };
          })
          .catch((error) => {
            pendingRequest = null;
            if (typeof onClassifierError === "function") onClassifierError(error);
          });
      } else {
        const computed = scoresToSorted(scores);
        if (computed) {
          sorted = computed.sorted;
          weak = computed.weak;
          candidateTop = computed.sorted?.[0]?.label_id ?? null;
        }
      }
      lastEmit = t_ms;
    }

    // 维护滚动静息参考（只存区域峰值，20 s 窗口）
    const regionsNow = regionStats(map);
    restHistory.push({ t: t_ms, regions: regionsNow });
    const restReference = restReferenceProvider
      ? restReferenceProvider({ history: restHistory, regions: regionsNow, now: t_ms })
      : rollingRestReference(restHistory, { windowMs: 20000, quantile: 0.2, now: t_ms });

    // 时间窗：同一个 top1 连续 stableFrames 帧后才允许作为结论；否则按未确定处理。
    // 只作用于"要发标签"的路径（candidateTop 非空），事件与过程量不受影响。
    if (candidateTop) {
      if (candidateTop === stableTop) stableCount += 1;
      else {
        stableTop = candidateTop;
        stableCount = 1;
      }
      // 第一条标签不延迟（用户需要尽快看到反馈）；只有"改标签"才要求连续稳定，
      // 避免 A→B→A 的来回抖。
      const isFirstLabel = lastLabel === null;
      const changing = candidateTop !== lastLabel;
      if (!isFirstLabel && changing && stableCount < Math.max(1, stableFrames)) {
        sorted = null;
        weak = true;
      }
    }

    const affectResult = affect ? estimateAffect(map) : null;
    // 注入了分类器但没有预测结果、也没有事件、连 blendshape 都没有 → 没有任何可报的东西
    if (!sorted && !fired.length && !hasMap) return null;
    const labels = sorted && !weak ? sorted.filter((item) => item.score >= 0.05).slice(0, 3) : [];
    const confidence = labels.length ? labels[0].score : 0;
    const emission = labels.length ? "ok" : "unknown";

    // 只在"标签变了 / 置信度跳变 / 太久没发"时真正推 model_result
    let emitModelResult = labels.length > 0;
    if (emitModelResult && onlyOnChange) {
      const changed = lastLabel === null
        || labels[0].label_id !== lastLabel
        || Math.abs(confidence - lastConfidence) >= 0.15
        || t_ms - (lastEmit - intervalMs) >= 2000;
      emitModelResult = changed;
    }
    if (emitModelResult) {
      lastLabel = labels[0].label_id;
      lastConfidence = confidence;
      lastEmission = "ok";
    }
    lastStateEmit = t_ms;

    return {
      t_ms,
      // 不给标签时保持空数组；调用方只在 emit_model_result 为 true 时才发 model_result
      labels,
      emit_model_result: emitModelResult,
      model_version: active.modelVersion,
      label_version: active.labelVersion ?? undefined,
      emission_status: labels.length ? "ok" : lastEmission === "ok" ? "ok" : emission,
      // FR1 的过程量
      regions: regionStats(map),
      // 52 维原值（FR1 要求"保留 52 维原值"）：录制回放、基线核对、答辩证据都靠它
      values: roundMap(map),
      asym: asymmetry(map),
      intensity: intensity(map, restReference ?? baseline?.regions ?? baselineRegions),
      blink: blinkStats(map),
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
        const all = [...pendingEvents, ...fired, ...gestured];
        pendingEvents = [];
        return all.length ? all : undefined;
      })(),
      gaze: extras.gaze ?? undefined,
      head: extras.head ?? undefined,
    };
  }

  return { update, reset, setBaseline, classifier: active };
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



function createPipeline(options = {}) {
  const tracker = createSignalTracker({ thresholds: options.thresholds });

  // M2：加载期校准——复用同一条流水线采样，不额外加载模型
  const calibrationOptions = { durationMs: options.calibrateMs, thresholds: options.thresholds };
  let calibration = options.calibrateMs > 0 ? createCalibration(calibrationOptions) : null;
  let calibrationReported = false;
  let calibrationSummary = null;
  let driftStreak = 0;
  const driftFrames = Math.max(1, options.driftFrames ?? 5);

  function driftSample(snapshot) {
    return {
      brightness: snapshot.brightness,
      yawSigned: snapshot.yawSigned,
      faceRatio: snapshot.faceRatio,
    };
  }

  /** 漂移持续 driftFrames 帧 → 重新采一次基线（旧基线先留用，新基线到了再替换） */
  function checkDrift(snapshot) {
    if (!calibration || !calibrationReported || !calibrationSummary) return;
    const drift = isDrifted(driftSample(snapshot), calibrationSummary, options.driftThresholds);
    driftStreak = drift.stale ? driftStreak + 1 : 0;
    if (driftStreak < driftFrames) return;
    driftStreak = 0;
    calibration = createCalibration(calibrationOptions);
    calibrationReported = false;
    calibrationSummary = null;
    options.onCalibrationStale?.(drift.reasons);
  }

  return {
    /**
     * @param {{t_ms:number, landmarks:object[]|null, blendshapes:object[]|null, brightness:number|null}} frame
     * @returns {{t_ms:number,event:string,quality:string,confidence:number}|null}
     */
    feed(frame) {
      // 校准窗口内不对外发事件：此时还没有个人基线，"没动"也可能被判成转头
      const calibrating = Boolean(calibration && !calibrationReported);
      const observation = tracker.push(frame);
      const snapshot = tracker.debug();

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
      } else if (calibration) {
        checkDrift(snapshot);
      }

      if (calibrating) {
        // 判据照常回传（页面要显示"校准中"），但不发事件
        if (options.onDebug) options.onDebug(snapshot, null);
        return null;
      }
      if (observation && options.onObservation) options.onObservation(observation);
      // M4：每帧都回调判据快照（与是否发事件无关），供调试面板展示依据
      if (options.onDebug) options.onDebug(snapshot, observation);
      return observation;
    },

    /** 扩类/表情结果：label 与 model_version 的约束见 contracts/events.v1.json */
    pushModelResult(payload) {
      // 校准还没结束就拿到了表情标签：此时还没有个人基线，先不对外发，
      // 否则开局会先冒一条 model_result（neutral），看着像"系统自己判断了情绪"
      if (calibration && !calibrationReported) return null;
      const observation = tracker.pushModelResult(payload);
      if (options.onObservation) options.onObservation(observation);
      return observation;
    },

    /** 提前结束校准（例如用户提前关闭摄像头） */
    finishCalibration() {
      if (calibration && !calibrationReported) {
        calibrationReported = true;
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

    /** 最近一帧的判据快照 */
    debug() {
      return tracker.debug();
    },

    reset() {
      tracker.reset();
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

/** 先试本地 vendor，再退回 CDN。importScripts 是同步的，失败用 try/catch 切。 */
function visionLoadUmd(config, t0) {
  var local = config.umdUrlLocal || "models/vendor/vision_bundle.js";
  try {
    self.importScripts(local);
  } catch (e1) {
    if (config.umdUrlRemote) self.importScripts(config.umdUrlRemote);
    else throw e1;
  }
  if (!self.Vision) throw new Error("vision_bundle.js 加载后没有暴露 Vision 全局对象");
  visionStage("umd(importScripts)", t0, t0);
}

async function visionInit(config) {
  visionConfig = config;
  var t0 = performance.now();

  visionProbe = new OffscreenCanvas(config.probeSize || 32, config.probeSize || 32);
  visionProbeCtx = visionProbe.getContext("2d", { willReadFrequently: true });

  var t = performance.now();
  visionPipeline = createPipeline({
    thresholds: config.thresholds,
    calibrateMs: config.calibrateMs || 0,
    onCalibration: function (result) {
      self.postMessage({ type: "calibration", result: result });
      // 52 维基线喂给强度计算（若表情模块已建好）
      if (visionEmotion && result && result.baseline) visionEmotion.setBaseline(result.baseline);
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
    minScore: config.emotionMinScore,
    top2Margin: config.emotionTop2Margin,
    stableFrames: config.emotionStableFrames,
    useBaseline: config.emotionUseBaseline,
    neutralSlope: config.emotionNeutralSlope,
    temperature: config.emotionTemperature,
    candidateResetMs: config.emotionCandidateResetMs,
    // 异步分类器（若主线程把错误转发进来）不能静默：回传主线程由页面展示
    onClassifierError: function (error) {
      self.postMessage({ type: "classifierError", message: String((error && error.message) || error) });
    },
  });
  // 若校准在表情模块创建之前就已产出（极短窗口），补一次
  if (visionEmotion && visionPipeline.baseline) visionEmotion.setBaseline(visionPipeline.baseline);
  // 分时调度（与主线程同一套语义）：正常每帧全跑，超预算才丢姿态/手势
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
  var fileset = await self.Vision.FilesetResolver.forVisionTasks(config.wasmRoot);
  visionStage("fileset", t, t0);

  t = performance.now();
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
      self.postMessage({
        type: "error",
        message: String(error && error.message ? error.message : error),
      });
    }
    return;
  }

  if (message.type === "close") {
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
      if (visionEmotion && frame.blendshapes) {
        var snapshot = visionPipeline.debug();
        var head = null;
        try { head = headPose(face); } catch (e) { head = null; }
        var gaze = null;
        try { gaze = eyeGaze(face); } catch (e) { gaze = null; }
        var model = visionEmotion.update(frame.blendshapes, tMs, snapshot.quality, {
          gaze: gaze,
          head: head,
          plan: plan,
        });
        // 弱证据不发 model_result（labels 必须非空；未知结果不触发分类反馈）
        // 12 Hz 过程量回传：页面录制基线报告需要（只在页面传了 onEmotion 时才开）
        if (model && visionConfig && visionConfig.stateStream) {
          self.postMessage({ type: "state", state: Object.assign({}, model, { quality: snapshot.quality }) });
        }
        if (model && model.emit_model_result && model.labels.length > 0) {
          var payload = {
            t_ms: model.t_ms,
            labels: model.labels,
            model_version: model.model_version,
            quality: snapshot.quality,
          };
          var extended = [
            "regions", "asym", "intensity", "affect", "events", "blink", "gaze", "head",
            "emission_status", "label_version", "source",
          ];
          for (var i = 0; i < extended.length; i++) {
            if (model[extended[i]] !== undefined) payload[extended[i]] = model[extended[i]];
          }
          visionPipeline.pushModelResult(payload);
        }
      }
      // M4：页面开了调试面板时才回传判据快照
      if (visionConfig && visionConfig.debug) {
        self.postMessage({ type: "debug", debug: visionPipeline.debug() });
      }
    } catch (error2) {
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
