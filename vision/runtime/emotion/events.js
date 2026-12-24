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
export function createEventDetector({ thresholds = {} } = {}) {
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