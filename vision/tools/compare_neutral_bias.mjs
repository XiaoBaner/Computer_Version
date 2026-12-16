/**
 * 中性偏置对比实验：同一段录像，旧配置 vs 新配置（按人基线 + top-2 margin + 时间窗）。
 *
 *   node vision/tools/compare_neutral_bias.mjs --input vision/recordings/synthetic-10min.jsonl
 *
 * 输出：中性占比、弱表情召回（需要录像带 segment 标注）、标签翻转率、事件数，
 *       并验证"同一录像两次回放结果一致"。
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createEmotionTracker } from "../runtime/emotion.js";
import { createCalibration } from "../runtime/calibrate.js";

function readFrames(path) {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function blendshapesOf(frame) {
  if (!frame.values) return null;
  return [{ categories: Object.entries(frame.values).map(([categoryName, score]) => ({ categoryName, score })) }];
}

/** 用一组 tracker 选项回放，收集每次输出的 top 标签与事件 */
function replay(frames, trackerOptions) {
  const tracker = createEmotionTracker({
    intervalMs: 250,
    stateIntervalMs: 83,
    onlyOnChange: true, // 与运行时默认一致
    ...trackerOptions,
  });
  const calibration = createCalibration({ durationMs: 1500 });

  const states = [];
  for (const frame of frames) {
    if (frame.type === "stop") break;
    const blendshapes = blendshapesOf(frame);
    if (!blendshapes) continue;
    const quality = frame.quality ?? "good";
    if (!calibration.done()) {
      calibration.add({
        t_ms: frame.t_ms, face: true, quality,
        faceRatio: frame.faceRatio ?? 0.1, brightness: frame.brightness ?? 130,
        yaw: frame.head?.yaw ?? 0, centerX: 0.5,
        gazeX: frame.gaze?.gazeX ?? null, values: frame.values,
      });
      if (calibration.done()) {
        const result = calibration.result();
        if (result.baseline) tracker.setBaseline(result.baseline);
      }
      continue;
    }
    const state = tracker.update(blendshapes, frame.t_ms, quality, {
      gaze: frame.gaze ?? null, head: frame.head ?? null,
    });
    if (state) {
      const smile = ((frame.values.mouthSmileLeft ?? 0) + (frame.values.mouthSmileRight ?? 0)) / 2;
      const brow = frame.values.browInnerUp ?? 0;
      states.push({ ...state, segment: frame.segment ?? null, smile, brow });
    }
  }
  return states;
}

function weakRecall(states, wantLabel, pickAu) {
  const band = states.filter((state) => pickAu(state) >= 0.2 && pickAu(state) < 0.5);
  if (!band.length) return null;
  // 抬眉的弱证据不一定判成 surprise（也可能 sadness），这里按"给出任何非中性标签"算召回
  const hit = band.filter((state) => wantLabel === "*" 
    ? (state.labels?.[0]?.label_id ?? "neutral") !== "neutral" 
    : (state.labels?.[0]?.label_id ?? "") === wantLabel).length;
  return hit / band.length;
}

function weakBandCoverage(states, pickAu, lo = 0.2, hi = 0.5) {
  const band = states.filter((state) => {
    const value = pickAu(state);
    return value >= lo && value < hi;
  });
  const labeled = band.filter((state) => state.labels && state.labels.length > 0).length;
  return { frames: band.length, labeled, coverage: band.length ? labeled / band.length : 0 };
}

function summarize(states) {
  const labeled = states.filter((state) => state.labels && state.labels.length > 0);
  const top = (state) => state.labels?.[0]?.label_id ?? "none";
  const neutral = labeled.filter((state) => top(state) === "neutral").length;
  const changes = [];
  for (let i = 1; i < labeled.length; i += 1) {
    if (top(labeled[i]) !== top(labeled[i - 1])) changes.push(labeled[i].t_ms);
  }
  const durationMs = states.length ? states[states.length - 1].t_ms - states[0].t_ms : 0;
  const flipsPer2s = durationMs > 0 ? (changes.length / durationMs) * 2000 : 0;
  const events = states.flatMap((state) => (state.events ?? []).map((event) => ({ ...event, t_ms: state.t_ms })));
  const allNeutral = states.filter((state) => (state.labels?.[0]?.label_id ?? "") === "neutral").length;
  const undetermined = states.length - labeled.length;
  return {
    states: states.length,
    labeled: labeled.length,
    undetermined,
    // 全 states 口径：分母是每一次过程量输出（更接近"系统此刻有没有给结论"）
    neutralShareAll: states.length ? allNeutral / states.length : 0,
    undeterminedRate: states.length ? undetermined / states.length : 0,
    // 仅有标签帧口径：方便和旧报告对照
    neutralShare: labeled.length ? neutral / labeled.length : 0,
    weakSmileRecall: weakRecall(states, "happiness", (state) => state.smile ?? 0),
    // 弱动作召回必须和"覆盖率"一起报：没标签的帧不能算没漏检
    weakSmileCoverage: weakBandCoverage(states, (state) => state.smile ?? 0),
    weakBrowCoverage: weakBandCoverage(states, (state) => state.brow ?? 0),
    weakBrowRecall: weakRecall(states, "*", (state) => state.brow ?? 0),
    flipsPer2s: Math.round(flipsPer2s * 100) / 100,
    smileEvents: events.filter((event) => event.kind === "smile_onset" && event.state === "start").length,
    browEvents: events.filter((event) => event.kind === "brow_flash" && event.state === "start").length,
    labelSeq: labeled.map(top),
    events,
    labeledStates: labeled,
  };
}

/** 按月段标注算"弱表情召回"：该段内是否出现过对应标签/事件 */
function recallBySegment(states, summary) {
  const windows = new Map();
  for (const state of states) {
    if (!state.segment || state.segment === "rest") continue;
    if (!windows.has(state.segment)) windows.set(state.segment, []);
    windows.get(state.segment).push(state);
  }
  const expected = {
    smile: windows.get("smile") ?? [],
    brow: windows.get("brow") ?? [],
  };
  // 段可能被切成多段（同名多次出现）：按时间连续性分组
  function groups(list) {
    const out = [];
    let current = null;
    for (const item of list) {
      if (!current || item.t_ms - current.at(-1).t_ms > 500) {
        current = [item];
        out.push(current);
      } else {
        current.push(item);
      }
    }
    return out;
  }
  function hit(group, label, eventKind) {
    const start = group[0].t_ms - 100;
    const end = group.at(-1).t_ms + 400;
    const byLabel = summary.labeledStates.some((state) => state.t_ms >= start && state.t_ms <= end
      && (state.labels?.[0]?.label_id ?? "") === label);
    const byEvent = summary.events.some((event) => event.kind === eventKind
      && event.state === "start" && event.t_ms >= start && event.t_ms <= end);
    return byLabel || byEvent;
  }
  const smileGroups = groups(expected.smile);
  const browGroups = groups(expected.brow);
  const smileHit = smileGroups.filter((group) => hit(group, "happiness", "smile_onset")).length;
  const browHit = browGroups.filter((group) => hit(group, "surprise", "brow_flash")).length;
  return {
    smileSegments: smileGroups.length,
    smileRecall: smileGroups.length ? smileHit / smileGroups.length : null,
    browSegments: browGroups.length,
    browRecall: browGroups.length ? browHit / browGroups.length : null,
  };
}

const args = process.argv.slice(2);
const inputIndex = args.indexOf("--input");
const input = resolve(inputIndex !== -1
  ? args[inputIndex + 1]
  : "vision/tests/fixtures/weak-expression.jsonl");
const frames = readFrames(input);

const configs = {
  "旧配置（斜率1.7/无基线/窗1）": { useBaseline: false, top2Margin: 0, stableFrames: 1, neutralSlope: 1.7 },
  "新配置（斜率8.0+基线+margin0.08/窗2）": { useBaseline: true, top2Margin: 0.08, stableFrames: 2, neutralSlope: 8.0 },
};

const results = {};
for (const [name, options] of Object.entries(configs)) {
  const states = replay(frames, options);
  const summary = summarize(states);
  results[name] = { summary, recall: recallBySegment(states, summary) };
}

// 同一录像两次回放一致性
const NEW = "新配置（斜率8.0+基线+margin0.08/窗2）";
const again = summarize(replay(frames, configs[NEW]));
const repeatable = again.neutralShare === results[NEW].summary.neutralShare
  && again.smileEvents === results[NEW].summary.smileEvents
  && again.flipsPer2s === results[NEW].summary.flipsPer2s;

const pct = (value) => (value === null ? "—" : `${(value * 100).toFixed(1)}%`);
console.log(`## 中性偏置对比（${input.split(/[\\/]/).pop()}）\n`);
console.log("| 指标 | " + Object.keys(configs).join(" | ") + " |");
console.log("| --- | " + Object.keys(configs).map(() => "---").join(" | ") + " |");
const rows = [
  ["有标签的帧数", (name) => results[name].summary.labeled],
  ["中性率（全 states）", (name) => pct(results[name].summary.neutralShareAll)],
  ["未确定率（无标签）", (name) => pct(results[name].summary.undeterminedRate)],
  ["中性率（仅有标签帧）", (name) => pct(results[name].summary.neutralShare)],
  ["弱微笑帧召回（AU 0.2–0.5）", (name) => pct(results[name].summary.weakSmileRecall ?? null)],
  ["弱微笑帧覆盖率（有标签/弱动作帧）", (name) => pct(results[name].summary.weakSmileCoverage?.coverage ?? null)],
  ["弱抬眉帧非中性占比（AU 0.2–0.5）", (name) => pct(results[name].summary.weakBrowRecall ?? null)],
  ["微笑段召回（合成真值）", (name) => pct(results[name].recall.smileRecall)],
  ["抬眉段召回", (name) => pct(results[name].recall.browRecall)],
  ["smile_onset 事件数", (name) => results[name].summary.smileEvents],
  ["brow_flash 事件数", (name) => results[name].summary.browEvents],
  ["标签翻转 / 2s", (name) => results[name].summary.flipsPer2s],
];
for (const [label, cell] of rows) {
  console.log(`| ${label} | ${Object.keys(configs).map(cell).join(" | ")} |`);
}
console.log(`\n同一录像两次回放一致: ${repeatable ? "✅ 是" : "❌ 否"}`);
if (!repeatable) process.exitCode = 1;