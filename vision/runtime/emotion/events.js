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
export const EVENT_KINDS = [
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
export const DEFAULT_EVENT_THRESHOLDS = {
  brow_flash: { on: 0.34, off: 0.18, minMs: 80 },
  smile_onset: { on: 0.3, off: 0.15, minMs: 120 },
  lip_press: { on: 0.28, off: 0.14, minMs: 120 },
  gaze_aversion: { on: 0.6, off: 0.4, minMs: 200 },
  blink: { on: 0.5, off: 0.25, minMs: 40 },
};

/** 单个事件最长持续多久（防止一路开着不关，把 active 表涨满）。 */
const MAX_ACTIVE_MS = 4000;

/**
 * 某一类事件的当前强度。导出给指标统计复用，保证"检测"与"统计释放延迟"用同一口径。
 *
 * gaze 的 (-1, -1) 是 MediaPipe 缺虹膜时的占位，不是"看到极偏"：
 * 必须按 0 处理，否则 gaze_aversion 会一直开着，每 4 秒被 MAX_ACTIVE_MS 截断成一条假事件。
 */
export function eventSignal(kind, { map, gaze, head } = {}) {
  const m = map ?? {};
  switch (kind) {
    case "brow_flash":
      return 0.7 * (m.browInnerUp ?? 0) + 0.3 * (((m.browOuterUpLeft ?? 0) + (m.browOuterUpRight ?? 0)) / 2);
    case "smile_onset":
      return ((m.mouthSmileLeft ?? 0) + (m.mouthSmileRight ?? 0)) / 2;
    case "lip_press":
      return ((m.mouthPressLeft ?? 0) + (m.mouthPressRight ?? 0)) / 2;
    case "gaze_aversion":
      if (!gaze || gazeInvalid(gaze)) return 0;
      return Math.abs(gaze.gazeX);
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

/** gaze 是否来自缺虹膜占位（任一维为 -1 都不可用）。 */
function gazeInvalid(gaze) {
  return gaze.gazeX === -1 || gaze.gazeY === -1 || !Number.isFinite(gaze.gazeX);
}

/**
 * @param {{thresholds?:object}} [options]
 * @returns {{update:({map,gaze,head,t_ms})=>object[], reset:()=>void, activeKinds:()=>string[]}}
 */
export function createEventDetector({ thresholds = {} } = {}) {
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
      const value = round3(eventSignal(kind, { map, gaze, head }));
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