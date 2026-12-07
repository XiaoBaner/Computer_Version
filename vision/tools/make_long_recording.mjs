/**
 * 生成一段"接近真实节奏"的长录像（默认 10 分钟），用于回放台在真实时长下压测。
 *
 *   node vision/tools/make_long_recording.mjs --minutes 10 --out vision/recordings/synthetic-10min.jsonl
 *
 * 注意：**这是合成数据**，用于验证工具链与阈值在长时段下的行为（事件频率、翻转率、
 * 事件状态复位、停止后输出），不代表真人指标。真实素材请用 demo.html 录制。
 *
 * 片段类型：静息 / 说话 / 微笑 / 抬眉 / 眨眼 / 视线偏离 / 转头 / 点头 / 摇头，
 * 外加逐帧小抖动；用固定种子保证可复现。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** 简单可复现的伪随机（LCG） */
function createRandom(seed = 20261204) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0xffffffff;
  };
}

const BASE = {
  jawOpen: 0.04,
  browInnerUp: 0.05,
  browOuterUpLeft: 0.03,
  browOuterUpRight: 0.03,
  mouthSmileLeft: 0.03,
  mouthSmileRight: 0.03,
  cheekSquintLeft: 0.02,
  cheekSquintRight: 0.02,
  eyeBlinkLeft: 0.02,
  eyeBlinkRight: 0.02,
  eyeWideLeft: 0.02,
  eyeWideRight: 0.02,
  mouthPressLeft: 0.02,
  mouthPressRight: 0.02,
  mouthFrownLeft: 0.01,
  mouthFrownRight: 0.01,
  noseSneerLeft: 0.01,
  noseSneerRight: 0.01,
  browDownLeft: 0.02,
  browDownRight: 0.02,
  mouthPucker: 0.01,
  mouthFunnel: 0.01,
  mouthStretchLeft: 0.01,
  mouthStretchRight: 0.01,
};

function jitter(random, value, amount = 0.008) {
  return Math.max(0, Math.min(1, value + (random() * 2 - 1) * amount));
}

function makeFrame(t, patch, extras, random) {
  const values = {};
  for (const [key, value] of Object.entries({ ...BASE, ...patch })) {
    values[key] = Math.round(jitter(random, value, 0.006) * 1000) / 1000;
  }
  return {
    t_ms: t,
    quality: "good",
    brightness: 130 + Math.round(random() * 6 - 3),
    faceRatio: 0.11,
    values,
    gaze: { gazeX: extras.gazeX ?? 0.03, gazeY: 0.02 },
    head: { yaw: extras.yaw ?? 0.5, pitch: extras.pitch ?? 0.0, roll: extras.roll ?? 0.0 },
  };
}

/** 片段定义：返回该片段每一帧的 patch/extras */
const SEGMENTS = [
  {
    name: "rest",
    durationMs: [2000, 5000],
    frame: () => ({ patch: {}, extras: {} }),
  },
  {
    name: "talk",
    durationMs: [2500, 6000],
    frame: (offset) => {
      const phase = (offset / 1000) * Math.PI * 2 * 3.2;
      const openness = 0.18 + 0.28 * (0.5 + 0.5 * Math.sin(phase));
      return { patch: { jawOpen: openness, mouthClose: 0.05 }, extras: {} };
    },
  },
  {
    name: "smile",
    durationMs: [1500, 3500],
    frame: (offset, total) => {
      const ramp = Math.min(1, offset / 250) * Math.min(1, (total - offset) / 250);
      const level = 0.75 * Math.max(0, ramp);
      return {
        patch: { mouthSmileLeft: level, mouthSmileRight: level, cheekSquintLeft: level * 0.4, cheekSquintRight: level * 0.4 },
        extras: {},
      };
    },
  },
  {
    name: "brow",
    durationMs: [250, 600],
    frame: (offset, total) => {
      const ramp = Math.min(1, offset / 80) * Math.min(1, (total - offset) / 80);
      const level = 0.8 * Math.max(0, ramp);
      return { patch: { browInnerUp: level, browOuterUpLeft: level * 0.7, browOuterUpRight: level * 0.7 }, extras: {} };
    },
  },
  {
    name: "blink",
    durationMs: [140, 220],
    frame: () => ({ patch: { eyeBlinkLeft: 0.85, eyeBlinkRight: 0.85 }, extras: {} }),
  },
  {
    name: "gaze_away",
    durationMs: [1200, 2500],
    frame: (offset, total) => {
      const ramp = Math.min(1, offset / 150) * Math.min(1, (total - offset) / 150);
      return { patch: {}, extras: { gazeX: 0.85 * Math.max(0, ramp) } };
    },
  },
  {
    name: "turn",
    durationMs: [900, 1600],
    frame: (offset, total) => {
      const up = Math.min(1, offset / 220);
      const down = Math.min(1, (total - offset) / 220);
      const amount = 18 * Math.min(up, down);
      return { patch: {}, extras: { yaw: 0.5 + amount } };
    },
  },
  {
    name: "nod",
    durationMs: [800, 1400],
    frame: (offset, total) => {
      const phase = (offset / Math.max(1, total)) * Math.PI;
      return { patch: {}, extras: { pitch: -0.25 * Math.sin(phase) } };
    },
  },
  {
    name: "shake",
    durationMs: [900, 1500],
    frame: (offset, total) => {
      const phase = (offset / Math.max(1, total)) * Math.PI * 2;
      return { patch: {}, extras: { yaw: 0.5 + 16 * Math.sin(phase) } };
    },
  },
];

export function buildRecording(minutes, seed = 20261204) {
  const random = createRandom(seed);
  const step = 83; // 12 Hz
  const totalMs = Math.round(minutes * 60 * 1000);
  // 验收要求"静息后复位"，所以生成器必须留出结尾静息段；
  // 否则最后一条采样落在动作上，复位指标无法判定（真机录像也常犯这个错）。
  const restTailMs = 2000;
  const activeMs = Math.max(0, totalMs - restTailMs);
  const frames = [];
  let t = 0;
  let index = 0;

  // 前 1.6 s 静息：留给校准窗口
  for (; t < 1600; t += step) frames.push(makeFrame(t, {}, {}, random));

  while (t < activeMs) {
    const segment = SEGMENTS[index % SEGMENTS.length];
    index += 1;
    const [min, max] = segment.durationMs;
    const duration = Math.round(min + random() * (max - min));
    const start = t;
    for (; t < start + duration && t < activeMs; t += step) {
      const offset = t - start;
      const { patch, extras } = segment.frame(offset, duration);
      frames.push(makeFrame(t, patch, extras, random));
    }
    // 片段之间插入 1–2.5 s 静息，模拟自然停顿
    const rest = Math.round(1000 + random() * 1500);
    for (let r = 0; r < rest && t < activeMs; r += step, t += step) {
      frames.push(makeFrame(t, {}, {}, random));
    }
  }

  // 结尾 2 s 静息：让"事件状态复位"可判定
  for (; t < totalMs; t += step) frames.push(makeFrame(t, {}, {}, random));

  frames.push({ type: "stop" });
  return frames;
}

if (process.argv[1] && process.argv[1].endsWith("make_long_recording.mjs")) {
  const args = process.argv.slice(2);
  const minutesIndex = args.indexOf("--minutes");
  const outIndex = args.indexOf("--out");
  const minutes = minutesIndex !== -1 ? Number(args[minutesIndex + 1]) : 10;
  const out = outIndex !== -1
    ? resolve(args[outIndex + 1])
    : join(here, "..", "recordings", "synthetic-10min.jsonl");

  const frames = buildRecording(minutes, 20261204);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, frames.map((frame) => JSON.stringify(frame)).join("\n") + "\n", "utf8");
  const sizeMb = (Buffer.byteLength(JSON.stringify(frames)) / 1024 / 1024).toFixed(1);
  console.log(`wrote ${out}`);
  console.log(`  ${frames.length} 帧 / ${minutes} 分钟 / 约 ${sizeMb} MB`);
}