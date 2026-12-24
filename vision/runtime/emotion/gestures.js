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

export const GESTURE_KINDS = ["nod", "head_shake", "head_tilt"];

export const DEFAULT_GESTURE_THRESHOLDS = {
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
export function createGestureDetector({ thresholds = {} } = {}) {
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