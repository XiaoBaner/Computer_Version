/**
 * 中性偏置参数扫描：找一组"弱表情召回↑、翻转率不恶化"的配置。
 *
 *   node vision/tools/sweep_neutral_bias.mjs --input vision/recordings/real-10min.jsonl
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { createEmotionTracker } from "../runtime/emotion.js";
import { createCalibration } from "../runtime/calibrate.js";

const args = process.argv.slice(2);
const inputIndex = args.indexOf("--input");
const input = resolve(inputIndex !== -1 ? args[inputIndex + 1] : "vision/recordings/real-10min.jsonl");
const frames = readFileSync(input, "utf8").split("\n").filter(Boolean).map(JSON.parse).filter((f) => f.values);

function replay(opts) {
  const tracker = createEmotionTracker({ intervalMs: 250, stateIntervalMs: 83, onlyOnChange: false, ...opts });
  const calibration = createCalibration({ durationMs: 1500 });
  const states = [];
  for (const frame of frames) {
    const blendshapes = [{ categories: Object.entries(frame.values).map(([categoryName, score]) => ({ categoryName, score })) }];
    const quality = frame.quality ?? "good";
    if (!calibration.done()) {
      calibration.add({
        t_ms: frame.t_ms, face: true, quality, faceRatio: frame.faceRatio ?? 0.1,
        brightness: frame.brightness ?? 130, yaw: frame.head?.yaw ?? 0, centerX: 0.5,
        gazeX: frame.gaze?.gazeX ?? null, values: frame.values,
      });
      if (calibration.done()) {
        const r = calibration.result();
        if (r.baseline) tracker.setBaseline(r.baseline);
      }
      continue;
    }
    const state = tracker.update(blendshapes, frame.t_ms, quality, { gaze: frame.gaze, head: frame.head });
    if (!state) continue;
    const smile = ((frame.values.mouthSmileLeft ?? 0) + (frame.values.mouthSmileRight ?? 0)) / 2;
    const brow = frame.values.browInnerUp ?? 0;
    states.push({ ...state, smile, brow });
  }
  return states;
}

function evaluate(states) {
  const labeled = states.filter((s) => s.labels?.length);
  const top = (s) => s.labels?.[0]?.label_id ?? "none";
  const neutral = labeled.filter((s) => top(s) === "neutral").length;
  const band = (fn, lo, hi) => states.filter((s) => fn(s) >= lo && fn(s) < hi);
  const recall = (list, label) => (list.length ? list.filter((s) => (label === "*" ? top(s) !== "neutral" : top(s) === label)).length / list.length : null);
  const smileBand = band((s) => s.smile ?? 0, 0.2, 0.5);
  const browBand = band((s) => s.brow ?? 0, 0.2, 0.5);
  let changes = 0;
  for (let i = 1; i < labeled.length; i += 1) if (top(labeled[i]) !== top(labeled[i - 1])) changes += 1;
  const durationMs = states.length ? states.at(-1).t_ms - states[0].t_ms : 1;
  return {
    neutralShare: labeled.length ? neutral / labeled.length : 0,
    weakSmileRecall: recall(smileBand, "happiness"),
    weakBrowRecall: recall(browBand, "surprise"),
    flipsPer2s: (changes / durationMs) * 2000,
  };
}

const configs = [];
for (const slope of [1.7, 3.0, 5.0, 8.0]) {
  for (const temperature of [0.16, 0.25, 0.35]) {
    for (const useBaseline of [false, true]) {
      configs.push({ slope, temperature, useBaseline, top2Margin: useBaseline ? 0.08 : 0, stableFrames: useBaseline ? 2 : 1 });
    }
  }
}

const rows = [];
for (const c of configs) {
  const metrics = evaluate(replay({
    neutralSlope: c.slope, temperature: c.temperature, useBaseline: c.useBaseline,
    top2Margin: c.top2Margin, stableFrames: c.stableFrames,
  }));
  rows.push({ ...c, ...metrics });
}

const pct = (v) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);
console.log("| slope | temp | 基线 | 中性占比 | 弱微笑召回 | 弱抬眉召回 | 翻转/2s |");
console.log("| --- | --- | --- | --- | --- | --- | --- |");
for (const r of rows.sort((a, b) => (b.weakSmileRecall ?? 0) - (a.weakSmileRecall ?? 0) || a.flipsPer2s - b.flipsPer2s).slice(0, 12)) {
  console.log(`| ${r.slope} | ${r.temperature} | ${r.useBaseline ? "开" : "关"} | ${pct(r.neutralShare)} | ${pct(r.weakSmileRecall)} | ${pct(r.weakBrowRecall)} | ${r.flipsPer2s.toFixed(2)} |`);
}