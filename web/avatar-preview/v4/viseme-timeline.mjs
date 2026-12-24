// 可靠音节时间轴解析与接收（A053/A056/A057）。
// 内部统一使用“句内源采样号”：原点是每句最终下发 PCM 的第 0 个采样点（包含
// 该句已有的前置静音），区间采用左闭右开。坏段/超限整批拒绝，改为音量驱动。
import { VISEMES, visemeForSyllable } from "./viseme.mjs";

export const TIMELINE_MAX_INTERVALS = 512;
export const TIMELINE_MAX_SENTENCES = 2;

const VISEME_SET = new Set(VISEMES);

function rejected(reason, index = -1, total = 0) {
  return { ok: false, reason, index, intervals: [], valid: 0, rejected: total };
}

function readNumber(value) {
  return typeof value === "number" ? value : NaN;
}

function sampleFromMs(ms, sampleRate) {
  return Math.round(ms * sampleRate / 1000);
}

// 解析一个句子的时间轴。输入可以是片段数组，或 {segments, sample_rate, total_samples}。
// 选项：{unit: "sample"|"ms"|"auto", sampleRate, totalSamples, maxIntervals, sourceSampleRate}
export function parseVisemeTimeline(input, options = {}) {
  const container = input && typeof input === "object" && !Array.isArray(input) ? input : null;
  const raw = container ? container.segments : input;
  const maxIntervals = Number.isInteger(options.maxIntervals) && options.maxIntervals > 0
    ? options.maxIntervals : TIMELINE_MAX_INTERVALS;
  if (!Array.isArray(raw)) return rejected("not_array", -1, 0);
  if (raw.length > maxIntervals) return rejected("too_many", -1, raw.length);

  const unit = options.unit || container?.unit || "auto";
  const sampleRate = readNumber(options.sampleRate ?? container?.sample_rate);
  const totalRaw = options.totalSamples ?? container?.total_samples ?? null;
  const totalSamples = totalRaw === null || totalRaw === undefined ? null : readNumber(totalRaw);
  if (totalSamples !== null && (!Number.isFinite(totalSamples) || !Number.isInteger(totalSamples) || totalSamples < 0)) {
    return rejected("bad_total", -1, raw.length);
  }
  const sourceSampleRate = readNumber(options.sourceSampleRate ?? container?.source_sample_rate);
  if (Number.isFinite(sourceSampleRate) && Number.isFinite(sampleRate) && sourceSampleRate > 0
      && sampleRate > 0 && sourceSampleRate !== sampleRate && options.sampleMapping == null) {
    return rejected("resample_unmapped", -1, raw.length);
  }
  if (raw.length === 0) return { ok: true, reason: "empty", index: -1, intervals: [], valid: 0, rejected: 0 };

  const intervals = [];
  let previous = null;
  for (let index = 0; index < raw.length; index += 1) {
    const item = raw[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) return rejected("bad_segment", index, raw.length);

    let start;
    let end;
    if (item.startMs !== undefined || item.endMs !== undefined) {
      const rawStart = readNumber(item.startMs);
      const rawEnd = readNumber(item.endMs);
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return rejected("non_finite", index, raw.length);
      if (rawStart < 0 || rawEnd < 0) return rejected("negative", index, raw.length);
      if (!Number.isFinite(sampleRate) || sampleRate <= 0) return rejected("bad_sample_rate", index, raw.length);
      if (rawEnd < rawStart) return rejected("end_before_start", index, raw.length);
      if (rawEnd === rawStart) return rejected("empty_interval", index, raw.length);
      start = sampleFromMs(rawStart, sampleRate);
      end = sampleFromMs(rawEnd, sampleRate);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return rejected("non_finite", index, raw.length);
      if (end <= start) return rejected("empty_interval", index, raw.length);
    } else {
      const hasStartSample = item.start_sample !== undefined || item.end_sample !== undefined;
      let rawStart;
      let rawEnd;
      if (hasStartSample) {
        if (item.start_sample === undefined || item.end_sample === undefined) return rejected("missing_field", index, raw.length);
        rawStart = readNumber(item.start_sample);
        rawEnd = readNumber(item.end_sample);
      } else {
        if (item.start === undefined || item.end === undefined) return rejected("missing_field", index, raw.length);
        rawStart = readNumber(item.start);
        rawEnd = readNumber(item.end);
      }
      if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) return rejected("non_finite", index, raw.length);
      if (rawStart < 0 || rawEnd < 0) return rejected("negative", index, raw.length);
      if (unit === "ms" && !hasStartSample) {
        if (!Number.isFinite(sampleRate) || sampleRate <= 0) return rejected("bad_sample_rate", index, raw.length);
        if (rawEnd < rawStart) return rejected("end_before_start", index, raw.length);
        if (rawEnd === rawStart) return rejected("empty_interval", index, raw.length);
        start = sampleFromMs(rawStart, sampleRate);
        end = sampleFromMs(rawEnd, sampleRate);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return rejected("non_finite", index, raw.length);
        if (end <= start) return rejected("empty_interval", index, raw.length);
      } else {
        if (!Number.isInteger(rawStart) || !Number.isInteger(rawEnd)) return rejected("non_integer", index, raw.length);
        if (rawEnd < rawStart) return rejected("end_before_start", index, raw.length);
        if (rawEnd === rawStart) return rejected("empty_interval", index, raw.length);
        start = rawStart;
        end = rawEnd;
      }
    }
    if (totalSamples !== null && end > totalSamples) return rejected("out_of_bounds", index, raw.length);

    let viseme = item.viseme ?? item.category;
    if (viseme === undefined && typeof item.pinyin === "string" && item.pinyin.trim()) {
      viseme = visemeForSyllable(item.pinyin);
    }
    if (typeof viseme !== "string" || !VISEME_SET.has(viseme)) return rejected("unknown_viseme", index, raw.length);

    if (previous) {
      if (start < previous.start) return rejected("out_of_order", index, raw.length);
      if (start < previous.end) return rejected("overlap", index, raw.length);
    }
    const interval = Object.freeze({ start, end, viseme });
    intervals.push(interval);
    previous = interval;
  }
  return { ok: true, reason: "", index: -1, intervals, valid: intervals.length, rejected: 0 };
}

// 左闭右开查询：区间 [start, end) 命中 sample；相邻区间的边界属于后一段。
export function visemeSampleAt(intervals, sample) {
  if (!Array.isArray(intervals) || !intervals.length) return null;
  if (!Number.isFinite(sample)) return null;
  let low = 0;
  let high = intervals.length - 1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    const item = intervals[mid];
    if (sample < item.start) high = mid - 1;
    else if (sample >= item.end) low = mid + 1;
    else return item;
  }
  return null;
}

function sentenceKey(turnId, sentenceId) {
  return JSON.stringify([turnId, sentenceId]);
}

function validBinding(binding) {
  return !!binding && typeof binding === "object"
    && binding.connectionEpoch !== undefined && binding.connectionEpoch !== null
    && typeof binding.sessionId === "string" && binding.sessionId.length > 0
    && typeof binding.turnId === "string" && binding.turnId.length > 0
    && typeof binding.sentenceId === "string" && binding.sentenceId.length > 0
    && Number.isInteger(binding.mediaGeneration) && binding.mediaGeneration >= 0;
}

// 按连接代次、会话、回合、句子、媒体代次绑定的时间轴接收器。
// 每句最多 512 段，只保留当前和下一条已排队句（最多 2 句）。依赖失效、坏段、
// 超限或迟到过期都就地回退音量驱动，不阻塞音频。
export function createVisemeTimelineReceiver({
  maxSentences = TIMELINE_MAX_SENTENCES,
  maxIntervals = TIMELINE_MAX_INTERVALS,
} = {}) {
  const entries = new Map();
  let scope = null;
  const stat = {
    accepted: 0, rejected: 0, empty: 0, staleConnection: 0, staleMedia: 0,
    staleBinding: 0, late: 0, expired: 0, evicted: 0, scopeChanges: 0,
    queries: 0, reliableHits: 0, volumeFallbacks: 0, lastReason: "",
  };

  function setScope({ connectionEpoch, sessionId } = {}) {
    const next = { connectionEpoch, sessionId };
    const changed = !scope || scope.connectionEpoch !== connectionEpoch || scope.sessionId !== sessionId;
    if (changed) stat.scopeChanges += 1;
    scope = next;
    entries.clear();
    return changed;
  }

  function clear() {
    entries.clear();
  }

  function noteLate(reason = "late") {
    stat.late += 1;
    stat.lastReason = reason;
  }

  function stale(binding, reason) {
    if (!scope) { stat.staleConnection += 1; return staleResult("no_scope", reason); }
    if (binding.connectionEpoch !== scope.connectionEpoch) { stat.staleConnection += 1; return staleResult("stale_connection", reason); }
    if (binding.sessionId !== scope.sessionId) { stat.staleConnection += 1; return staleResult("stale_session", reason); }
    return null;
  }

  function staleResult(reason, detail) {
    stat.lastReason = reason;
    return { accepted: false, stored: false, valid: 0, expired: 0, reason, detail };
  }

  function receive(binding, input, options = {}) {
    if (!validBinding(binding)) {
      stat.staleBinding += 1;
      stat.lastReason = "bad_binding";
      return { accepted: false, stored: false, valid: 0, expired: 0, reason: "bad_binding" };
    }
    const staleCheck = stale(binding, options.reason);
    if (staleCheck) return staleCheck;

    const key = sentenceKey(binding.turnId, binding.sentenceId);
    const existing = entries.get(key);
    if (existing && existing.binding.mediaGeneration !== binding.mediaGeneration) {
      if (binding.mediaGeneration < existing.binding.mediaGeneration) {
        stat.staleMedia += 1;
        return staleResult("stale_media", options.reason);
      }
      entries.delete(key);
    }

    const container = input && typeof input === "object" && !Array.isArray(input) ? input : null;
    const optionRate = options.sampleRate;
    const rawRate = container?.sample_rate;
    if (optionRate !== undefined && rawRate !== undefined && optionRate !== rawRate) {
      stat.rejected += 1;
      stat.lastReason = "sample_rate_mismatch";
      entries.delete(key);
      return { accepted: false, stored: false, valid: 0, expired: 0, reason: "sample_rate_mismatch" };
    }
    const sampleRate = optionRate ?? rawRate ?? options.defaultSampleRate;
    const totalSamples = options.totalSamples ?? container?.total_samples ?? null;
    const parsed = parseVisemeTimeline(container ?? input, {
      unit: options.unit,
      sampleRate,
      totalSamples,
      maxIntervals,
      sourceSampleRate: options.sourceSampleRate ?? container?.source_sample_rate,
      sampleMapping: options.sampleMapping ?? container?.sample_mapping,
    });
    if (!parsed.ok) {
      stat.rejected += 1;
      stat.lastReason = parsed.reason;
      entries.delete(key);
      return { accepted: false, stored: false, valid: 0, expired: 0, reason: parsed.reason, index: parsed.index };
    }
    if (!parsed.valid) {
      stat.empty += 1;
      stat.lastReason = "empty";
      entries.delete(key);
      return { accepted: false, stored: false, valid: 0, expired: 0, reason: "empty" };
    }

    let intervals = parsed.intervals;
    let expired = 0;
    const playhead = options.currentSample;
    if (Number.isFinite(playhead)) {
      const keep = [];
      for (const interval of intervals) {
        if (interval.end <= playhead) expired += 1;
        else keep.push(interval);
      }
      intervals = keep;
      stat.expired += expired;
    }
    if (!intervals.length) {
      entries.delete(key);
      stat.lastReason = "expired";
      return { accepted: true, stored: false, valid: 0, expired, reason: "expired" };
    }

    if (!entries.has(key) && entries.size >= maxSentences) {
      const oldest = entries.keys().next().value;
      entries.delete(oldest);
      stat.evicted += 1;
    }
    entries.set(key, {
      binding: {
        connectionEpoch: binding.connectionEpoch, sessionId: binding.sessionId,
        turnId: binding.turnId, sentenceId: binding.sentenceId,
        mediaGeneration: binding.mediaGeneration,
      },
      intervals,
      sampleRate: Number.isFinite(sampleRate) ? sampleRate : null,
      totalSamples: Number.isFinite(totalSamples) ? totalSamples : null,
    });
    stat.accepted += 1;
    stat.lastReason = "";
    return { accepted: true, stored: true, valid: intervals.length, expired, reason: "" };
  }

  function query(binding, sample) {
    stat.queries += 1;
    if (!validBinding(binding)) {
      stat.staleBinding += 1;
      stat.volumeFallbacks += 1;
      return { mode: "volume", reason: "bad_binding", viseme: null };
    }
    const staleCheck = stale(binding, "query");
    if (staleCheck) { stat.volumeFallbacks += 1; return { mode: "volume", reason: staleCheck.reason, viseme: null }; }
    const entry = entries.get(sentenceKey(binding.turnId, binding.sentenceId));
    if (!entry) {
      stat.volumeFallbacks += 1;
      return { mode: "volume", reason: "missing", viseme: null };
    }
    if (entry.binding.mediaGeneration !== binding.mediaGeneration) {
      stat.staleMedia += 1;
      stat.volumeFallbacks += 1;
      return { mode: "volume", reason: "stale_media", viseme: null };
    }
    if (!Number.isFinite(sample)) {
      stat.volumeFallbacks += 1;
      return { mode: "volume", reason: "no_position", viseme: null };
    }
    const hit = visemeSampleAt(entry.intervals, sample);
    if (!hit) {
      stat.volumeFallbacks += 1;
      return { mode: "volume", reason: "uncovered", viseme: null };
    }
    stat.reliableHits += 1;
    return { mode: "reliable", reason: "", viseme: hit.viseme, start: hit.start, end: hit.end, sample };
  }

  function complete({ turnId, sentenceId } = {}) {
    if (typeof turnId !== "string" || typeof sentenceId !== "string") return false;
    return entries.delete(sentenceKey(turnId, sentenceId));
  }

  function invalidateTurn(turnId) {
    let removed = 0;
    for (const [key, entry] of entries) {
      if (entry.binding.turnId === turnId) {
        entries.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  function invalidateMedia({ turnId, sentenceId } = {}) {
    return complete({ turnId, sentenceId });
  }

  function intervalsOf({ turnId, sentenceId } = {}) {
    const entry = entries.get(sentenceKey(turnId, sentenceId));
    return entry ? entry.intervals : null;
  }

  function stats() {
    let intervals = 0;
    for (const entry of entries.values()) intervals += entry.intervals.length;
    return { ...stat, sentences: entries.size, intervals, maxSentences, maxIntervals };
  }

  return {
    setScope, clear, noteLate, receive, query, lookup: query,
    complete, invalidateTurn, invalidateMedia, intervalsOf, stats,
    entryCount: () => entries.size,
    intervalCount: () => stats().intervals,
    scope: () => scope && { ...scope },
  };
}
