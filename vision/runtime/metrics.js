/**
 * 性能基线指标（纯逻辑，浏览器与 Node 共用）。
 *
 * 两条入口：
 *   - computeMetrics(frames)：从**原始帧序列**跑完整流水线（回放台用，可复算历史）
 *   - summarizeStates(states)：从页面**已经产出的过程量**直接汇总（演示页用，零重复计算）
 *
 * 指标口径见《一周技术路线与验收方案》§3.5：
 *   事件起止延迟 P95 ≤300 ms、翻转 ≤1 次/2s、事件状态复位、关摄像头后不再输出。
 *
 * 「事件状态复位」取代原来的「静息后强度归零」：录像最后 1.5 s 必须是静息段，
 * 该段内不得有新事件、也不得有事件保持活跃（end 之后状态机回到空闲）。
 * 只看释放延迟会构造性通过——end 本来就在信号落到 off 的那一帧发出，永远只有 1–2 个采样；
 * 释放延迟仍会算出来，但只作诊断。强度归零同样只作诊断：真机静息噪声底约 0.02–0.09，
 * 绝对阈值 0.01 在自然光下不可达。
 */

import { createEmotionTracker } from "./emotion.js";
import { createCalibration } from "./calibrate.js";
import { createPipeline } from "./pipeline.js";
import { DEFAULT_EVENT_THRESHOLDS, eventSignal } from "./emotion/events.js";

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)));
  return Math.round(sorted[index]);
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

/** 帧序列里只有 blendshape 时，合成一张标准正脸，供质量评估与头姿计算使用 */
export function syntheticLandmarks({ yaw = 0, pitch = 0, roll = 0 } = {}) {
  const points = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  const box = { x0: 0.3, y0: 0.2, x1: 0.7, y1: 0.8 };
  const cx = (box.x0 + box.x1) / 2;
  const cy = (box.y0 + box.y1) / 2;
  // headPose 的 yaw = (nose.x - centerX) * 100，这里反解
  const noseX = cx + yaw / 100;
  points[1] = { x: noseX, y: cy };                 // noseTip
  points[10] = { x: cx, y: box.y0 + 0.05 };        // forehead
  points[152] = { x: cx, y: box.y1 - 0.02 };       // chin
  const half = 0.12;
  const tilt = (roll * Math.PI) / 180;
  points[33] = { x: cx - half, y: cy - half * Math.tan(tilt) };            // leftEyeOuter
  points[133] = { x: cx - half * 0.5, y: cy - half * 0.5 * Math.tan(tilt) };
  points[362] = { x: cx + half * 0.5, y: cy + half * 0.5 * Math.tan(tilt) };
  points[263] = { x: cx + half, y: cy + half * Math.tan(tilt) };            // rightEyeOuter
  // 其余点铺在脸框内，保证 faceBox 面积与真实人脸同量级
  for (let i = 0; i < points.length; i += 1) {
    if (points[i].x === 0.5 && points[i].y === 0.5) {
      points[i] = {
        x: box.x0 + ((i % 17) / 17) * (box.x1 - box.x0),
        y: box.y0 + ((i % 23) / 23) * (box.y1 - box.y0),
      };
    }
  }
  return points;
}

function toBlendshapes(frame) {
  if (Array.isArray(frame.blendshapes)) return frame.blendshapes;
  const values = frame.values ?? frame.map;
  if (!values || typeof values !== "object") return null;
  return [{ categories: Object.entries(values).map(([categoryName, score]) => ({ categoryName, score })) }];
}

/** 回放旧录像时把 MediaPipe 缺虹膜的 (-1,-1) 占位转成 null，避免污染校准与事件。 */
function usableGaze(gaze) {
  if (!gaze || gaze.gazeX === -1 || gaze.gazeY === -1 || !Number.isFinite(gaze.gazeX)) return null;
  return gaze;
}

/** 从"帧序列"跑一遍流水线，得到指标（回放台用）。 */
export function computeMetrics(frames, options = {}) {
  const calibrateMs = options.calibrateMs ?? 1500;
  const tracker = createEmotionTracker({
    intervalMs: options.intervalMs ?? 250,
    stateIntervalMs: options.stateIntervalMs ?? 83,
    onlyOnChange: options.onlyOnChange ?? false,
  });
  const calibration = calibrateMs > 0 ? createCalibration({ durationMs: calibrateMs }) : null;

  // 行为事件（mouth_motion / head_turn / unavailable）由 signals 流水线产出；
  // 表情与手势事件由 emotion tracker 产出。回放台两条都跑，避免"只统计了一半"。
  const signalPipeline = createPipeline({ calibrateMs: 0 });
  const signalEvents = [];
  const states = [];
  let stoppedAt = null;
  let afterStop = 0;
  let baseline = null;
  let firstT = null;
  let lastT = null;

  for (const frame of frames) {
    if (frame?.type === "stop") {
      stoppedAt = lastT;
      continue;
    }
    if (typeof frame?.t_ms !== "number") continue;
    if (firstT === null) firstT = frame.t_ms;
    lastT = frame.t_ms;

    const blendshapes = toBlendshapes(frame);
    if (!blendshapes) continue;
    const quality = frame.quality ?? "good";

    // 只有 blendshape 的帧：合成一张正脸，让行为事件（嘴部/转头）与质量评估都能工作
    const landmarks = frame.landmarks
      ?? syntheticLandmarks({
        yaw: frame.head?.yaw ?? 0,
        pitch: frame.head?.pitch ?? 0,
        roll: frame.head?.roll ?? 0,
      });

    // 行为流水线：校准期也照常跑（calibrateMs=0，不做静默），保证事件统计完整
    const signalObservation = signalPipeline.feed({
      t_ms: frame.t_ms,
      landmarks,
      blendshapes,
      brightness: frame.brightness ?? 130,
    });
    if (signalObservation) {
      signalEvents.push({
        kind: signalObservation.event,
        state: signalObservation.phase ?? "start",
        start_ms: signalObservation.start_ms ?? signalObservation.t_ms,
        announce_ms: signalObservation.t_ms,
        latency_ms: signalObservation.t_ms - (signalObservation.start_ms ?? signalObservation.t_ms),
      });
    }

    const gaze = usableGaze(frame.gaze);
    if (calibration && !calibration.done()) {
      calibration.add({
        t_ms: frame.t_ms,
        face: true,
        quality,
        faceRatio: frame.faceRatio ?? 0.1,
        brightness: frame.brightness ?? 130,
        yaw: frame.head?.yaw ?? 0,
        centerX: frame.centerX ?? 0.5,
        gazeX: gaze?.gazeX ?? null,
        values: frame.values ?? null,
      });
      if (calibration.done()) {
        const result = calibration.result();
        baseline = result.baseline;
        if (baseline) tracker.setBaseline(baseline);
      }
      continue;
    }

    const state = tracker.update(blendshapes, frame.t_ms, quality, {
      gaze,
      head: frame.head ?? null,
    });
    if (stoppedAt !== null && state) afterStop += 1;
    if (state) states.push({ ...state, quality });
  }

  const result = summarizeStates(states, { durationMs: firstT === null ? 0 : lastT - firstT });
  // 把行为事件并入统计（summarizeStates 只统计 emotion tracker 的事件）。
  // 延迟只统计"每次动作的第一条"：持续说话会按冷却刷新 start，
  // 把刷新也计入的话 P95 会被拖到秒级（实测 4648 ms），失去意义。
  const episodes = new Set();
  for (const event of signalEvents) {
    const key = `${event.kind}:${event.state}`;
    result.events.byKind[key] = (result.events.byKind[key] ?? 0) + 1;
    result.events.total += 1;
    if (event.state === "start") {
      const episodeKey = `${event.kind}:${event.start_ms}`;
      if (!episodes.has(episodeKey)) {
        episodes.add(episodeKey);
        result.events.latencySamples.push(event.latency_ms);
      }
    }
  }
  result.events.latencyP50Ms = percentile(result.events.latencySamples, 0.5);
  result.events.latencyP95Ms = percentile(result.events.latencySamples, 0.95);
  result.pass.latency = result.events.latencySamples.length === 0
    ? null
    : (result.events.latencyP95Ms ?? 0) <= 300;
  return {
    ...result,
    frames: frames.length,
    baselineFrames: baseline?.frames ?? 0,
    afterStopOutputs: afterStop,
    pass: { ...result.pass, stop: afterStop === 0 },
  };
}

/**
 * 从"已产出的过程量"汇总指标（演示页用）。
 * @param {object[]} states tracker 输出的状态序列（可带 quality）
 * @param {{durationMs?:number, restThreshold?:number, resetWindowMs?:number}} [options]
 */
export function summarizeStates(states, options = {}) {
  const events = [];
  const labelsSeen = [];
  const intensities = [];
  for (const state of states) {
    for (const event of state.events ?? []) {
      events.push({ ...event, announce_ms: state.t_ms, latency_ms: state.t_ms - event.start_ms });
    }
    if (state.labels?.length) labelsSeen.push({ t_ms: state.t_ms, label: state.labels[0].label_id });
    if (state.intensity) intensities.push({ t_ms: state.t_ms, overall: state.intensity.overall });
  }

  const firstT = states.length ? states[0].t_ms : null;
  const lastT = states.length ? states[states.length - 1].t_ms : null;
  const durationMs = options.durationMs ?? (firstT === null ? 0 : lastT - firstT);
  // 延迟只统计表情事件：它们的 start_ms 是真实的首次超阈帧。
  // 手势是 1.5 s 滑动窗口判出来的，start_ms 会回填到窗口里的极值，
  // 用它算"检测延迟"会凭空虚高到 1.5 s，没有可比性。
  const latency = events
    .filter((item) => item.state === "start" && DEFAULT_EVENT_THRESHOLDS[item.kind])
    .map((item) => item.latency_ms);

  let flips = 0;
  for (let i = 1; i < labelsSeen.length; i += 1) {
    if (labelsSeen[i].label !== labelsSeen[i - 1].label) flips += 1;
  }

  // —— 诊断：静息后强度归零（保留原口径，但不再作为验收项）——
  const restThreshold = options.restThreshold ?? 0.05;
  let zeroAfterMs = null;
  for (let i = intensities.length - 1; i >= 0; i -= 1) {
    if (intensities[i].overall > restThreshold) {
      const next = intensities.slice(i + 1).find((item) => item.overall <= 0.01);
      zeroAfterMs = next ? next.t_ms - intensities[i].t_ms : null;
      break;
    }
  }

  // —— 验收：事件状态复位 ——
  // 对每一个 end：回看该事件仍在 on 阈值以上的最后一帧，释放延迟 = end_ms − 那一帧。
  // 只看表情事件（EVENT_KINDS）；手势的 end 由窗口回落触发，不适用这个口径。
  // truncated（到 4 s 上限被强制收尾）不算样本：它没有证明"释放"，只是被截断。
  const resetWindowMs = options.resetWindowMs ?? 1500;
  const resetSamples = [];
  const openKinds = new Set();
  for (let index = 0; index < states.length; index += 1) {
    const state = states[index];
    for (const event of state.events ?? []) {
      if (event.state === "start") {
        openKinds.add(event.kind);
        continue;
      }
      if (event.state !== "end") continue;
      // truncated 是 4 s 上限强制收尾，不等于信号释放：不把事件记为已复位
      if (event.truncated) continue;
      openKinds.delete(event.kind);
      const limit = DEFAULT_EVENT_THRESHOLDS[event.kind];
      if (!limit) continue;
      const endMs = event.end_ms ?? state.t_ms;
      const fromMs = event.start_ms ?? endMs;
      let lastOnMs = null;
      for (let j = index; j >= 0; j -= 1) {
        const sample = states[j];
        if (sample.t_ms < fromMs) break;
        if (!sample.values) continue;
        if (eventSignal(event.kind, { map: sample.values, gaze: sample.gaze, head: sample.head }) >= limit.on) {
          lastOnMs = sample.t_ms;
          break;
        }
      }
      if (lastOnMs !== null) resetSamples.push(Math.max(0, endMs - lastOnMs));
    }
  }
  const resetP50 = percentile(resetSamples, 0.5);
  const resetP95 = percentile(resetSamples, 0.95);

  // 复位的前提是"静息"：最后 1.5 s 必须是静息段（无新事件，强度在活动阈以下）。
  // 只看释放延迟会构造性通过——end 本来就在信号落到 off 的那一帧发出，
  // 永远只有 1–2 个采样。真正可失败的是：静息段里仍有事件保持活跃。
  const tailStates = lastT === null ? [] : states.filter((state) => state.t_ms >= lastT - resetWindowMs);
  const tailEvents = tailStates.flatMap((state) => state.events ?? []);
  const tailStarts = tailEvents.filter((event) => event.state === "start").length;
  const tailIntensity = tailStates
    .map((state) => state.intensity?.overall)
    .filter((value) => Number.isFinite(value));
  // "静息段"只看协议：没有新事件、强度在活动阈以下。信号是否仍高于 off 另算——
  // 那说明状态机没释放，是失败而不是"不可判"。
  const tailRest = tailStates.length >= 2
    && tailIntensity.length > 0
    && tailStarts === 0
    && Math.max(...tailIntensity) <= restThreshold;
  const tailActiveKinds = new Set();
  for (const state of tailStates) {
    if (!state.values) continue;
    for (const [kind, limit] of Object.entries(DEFAULT_EVENT_THRESHOLDS)) {
      const value = eventSignal(kind, { map: state.values, gaze: state.gaze, head: state.head });
      if (value >= limit.off) tailActiveKinds.add(kind);
    }
  }
  const resetEvaluable = tailRest;

  return {
    durationMs,
    outputStates: states.length,
    events: {
      total: events.length,
      byKind: events.reduce((acc, item) => {
        const key = `${item.kind}:${item.state}`;
        acc[key] = (acc[key] ?? 0) + 1;
        return acc;
      }, {}),
      latencyP50Ms: percentile(latency, 0.5),
      latencyP95Ms: percentile(latency, 0.95),
      latencySamples: latency, // 供 computeMetrics 合并行为事件后重算
      truncated: events.filter((item) => item.truncated).length,
    },
    labels: {
      changes: labelsSeen.length,
      flips,
      flipsPer2s: durationMs > 0 ? round2((flips / durationMs) * 2000) : 0,
      sequence: labelsSeen.slice(0, 12).map((item) => item.label),
    },
    intensity: {
      /** 只作诊断：真机静息噪声底通常高于 0.01，这个值经常是 null */
      zeroAfterRestMs: zeroAfterMs,
      diagnosticOnly: true,
      peak: intensities.reduce((max, item) => Math.max(max, item.overall), 0),
    },
    reset: {
      windowMs: resetWindowMs,
      /** 诊断：每个 end 的释放延迟（≈1 个采样，不能单独当验收） */
      samples: resetSamples.length,
      p50Ms: resetP50,
      p95Ms: resetP95,
      maxMs: resetSamples.length ? Math.max(...resetSamples) : null,
      /** 录像结束时仍未 end 的事件：静息段里还挂着，就是复位失败 */
      activeAtEnd: Array.from(openKinds),
      tail: {
        samples: tailStates.length,
        starts: tailStarts,
        intensityMax: tailIntensity.length ? Math.max(...tailIntensity) : null,
        rest: tailRest,
        /** 静息段里仍高于 off 阈值的信号：状态机没有释放 */
        activeKinds: Array.from(tailActiveKinds),
      },
      evaluable: resetEvaluable,
      /** 不可判的原因：录像没有以 1.5 s 静息收尾 */
      reason: resetEvaluable ? null : "no_rest_tail",
    },
    pass: {
      latency: latency.length === 0 ? null : (percentile(latency, 0.95) ?? 0) <= 300,
      flips: durationMs > 0 ? (flips / durationMs) * 2000 <= 1 : null,
      reset: resetEvaluable
        ? tailActiveKinds.size === 0 && openKinds.size === 0
          && (resetP95 === null || resetP95 <= resetWindowMs)
        : null,
    },
  };
}

function resetText(metrics) {
  if (!metrics.reset) return "—";
  if (!metrics.reset.tail?.rest) return "结尾无 1.5 s 静息段";
  const stuck = [...new Set([...(metrics.reset.activeAtEnd ?? []), ...(metrics.reset.tail?.activeKinds ?? [])])];
  if (stuck.length) return `静息段仍有活跃：${stuck.join("/")}`;
  return `${metrics.reset.p95Ms ?? "—"} ms（${metrics.reset.samples} 个 end）`;
}

/** 把指标渲染成可直接贴进文档/答辩的 Markdown 表。 */
export function metricsToMarkdown(metrics, title = "视觉性能基线") {
  const cell = (value) => (value === true ? "✅" : value === false ? "❌" : "—");
  const stuckKinds = [...new Set([
    ...(metrics.reset?.activeAtEnd ?? []),
    ...(metrics.reset?.tail?.activeKinds ?? []),
  ])];
  const rows = [
    ["事件起止延迟 P95", "≤300 ms", `${metrics.events.latencyP95Ms ?? "—"} ms（P50 ${metrics.events.latencyP50Ms ?? "—"} ms）`, cell(metrics.pass.latency)],
    ["标签翻转率", "≤1 次/2 s", `${metrics.labels.flipsPer2s}`, cell(metrics.pass.flips)],
    ["事件状态复位", "结尾 1.5 s 静息段内无活跃事件", resetText(metrics), cell(metrics.pass.reset)],
    ["强度归零（仅诊断）", "—", `${metrics.intensity.zeroAfterRestMs ?? "—"} ms`, "—"],
    ["stop 之后的输出", "0 条", `${metrics.afterStopOutputs ?? 0} 条`, cell(metrics.pass.stop)],
  ];
  const lines = [
    `### ${title}`,
    "",
    "| 指标 | 目标 | 实测 | 判定 |",
    "| --- | --- | --- | --- |",
    ...rows.map((row) => `| ${row[0]} | ${row[1]} | ${row[2]} | ${row[3]} |`),
    "",
    `- 时长：${(metrics.durationMs / 1000).toFixed(1)} s · 过程量 ${metrics.outputStates ?? "—"} 条 · 事件 ${metrics.events.total} 条`,
    `- 事件分布：${Object.entries(metrics.events.byKind).map(([key, count]) => `${key}×${count}`).join("、") || "无"}`,
    `- 标签变化：${metrics.labels.flips} 次（序列 ${metrics.labels.sequence.join(" → ") || "无"}）`,
    `- 事件状态复位：${metrics.reset?.tail?.rest ? "结尾静息 ✓" : "结尾无 1.5 s 静息段，不可判"}；`
    + `释放延迟 P50 ${metrics.reset?.p50Ms ?? "—"} ms（${metrics.reset?.samples ?? 0} 个 end，仅诊断）；`
    + `静息段仍活跃 ${stuckKinds.length ? stuckKinds.join("/") : "无"}`,
    "",
    "> 隐私：本报告只含**聚合指标**（延迟/翻转/复位/条数）与标签序列，"
    + "不含 52 维原值、画面、会话 id 或时间戳；数据仅在本机生成与保存。",
  ];
  return lines.join("\n");
}