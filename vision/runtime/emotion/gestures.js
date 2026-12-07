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
  /**
   * 结束判定只看最近这么长的尾巴，而不是整个 1.5 s 窗口：
   * 否则一次 0.5 s 的点头要等极值滑出整窗才发 end，事件会被拉长到 1.5 s 以上。
   */
  endWindowMs: 500,
  /** 摆动事件最长持续；超时强制收尾，避免一直挂着 start 没有 end */
  maxSwingMs: 4000,
};

function createSwingState() {
  return { buffer: [], emitted: false, cooling: false, startMs: 0, peakMs: 0, peakValue: 0 };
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
    Object.assign(nod, createSwingState());
    Object.assign(shake, createSwingState());
    Object.assign(tilt, { active: false, startMs: 0, peak: 0, peakMs: 0 });
  }

  function pushWindow(state, value, t_ms) {
    state.buffer.push({ v: value, t: t_ms });
    const cutoff = t_ms - limits.windowMs;
    while (state.buffer.length && state.buffer[0].t < cutoff) state.buffer.shift();
  }

  function detectSwing(state, kind, value, t_ms, spanThreshold) {
    pushWindow(state, value, t_ms);
    if (state.buffer.length < 3) return null;

    // 刚发过 end：要等这一轮动作整体滑出窗口才能重新武装，
    // 否则尾巴里还留着旧极值，会立刻再发一个 start，形成重复事件。
    if (state.cooling) {
      if (swingExtremes(state.buffer).span < spanThreshold) state.cooling = false;
      return null;
    }

    if (state.emitted) {
      // 结束看"最近的尾巴"：动作停下约 0.5 s 就能收尾，不必等极值滑出整窗
      const tailStart = t_ms - limits.endWindowMs;
      const tail = state.buffer.filter((point) => point.t >= tailStart);
      const tailSpan = tail.length >= 2 ? swingExtremes(tail).span : 0;
      const duration = t_ms - state.startMs;
      const settled = tailSpan < spanThreshold * 0.6;
      const timedOut = duration >= limits.maxSwingMs;
      if (!settled && !timedOut) return null;
      state.emitted = false;
      state.cooling = true;
      return {
        kind,
        state: "end",
        start_ms: state.startMs,
        peak_ms: state.peakMs,
        peak_value: state.peakValue,
        end_ms: t_ms,
        duration_ms: duration,
        ...(timedOut && !settled ? { truncated: true } : {}),
      };
    }

    const { min, max, span } = swingExtremes(state.buffer);
    const duration = state.buffer[state.buffer.length - 1].t - state.buffer[0].t;
    const reversals = countReversals(state.buffer, limits.reversalHysteresis);
    if (span >= spanThreshold && reversals >= 1 && duration >= limits.minSwingMs) {
      state.emitted = true;
      // 摆动从窗口里的第一个极值开始；start 与 end 成对，指标才能算"状态复位"
      state.startMs = Math.min(min.t, max.t);
      const peakPoint = Math.abs(max.v) >= Math.abs(min.v) ? max : min;
      state.peakMs = peakPoint.t;
      state.peakValue = round3(span);
      return {
        kind,
        state: "start",
        start_ms: state.startMs,
        peak_ms: state.peakMs,
        peak_value: state.peakValue,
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
        return {
          kind: "head_tilt",
          state: "start",
          start_ms: t_ms,
          peak_ms: t_ms,
          peak_value: round3(magnitude),
        };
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