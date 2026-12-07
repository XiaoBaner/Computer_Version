import test from "node:test";
import assert from "node:assert/strict";

import { computeMetrics, metricsToMarkdown, summarizeStates } from "../runtime/metrics.js";

const REST = { jawOpen: 0.03, browInnerUp: 0.04, mouthSmileLeft: 0.02, mouthSmileRight: 0.02, eyeBlinkLeft: 0.02, eyeBlinkRight: 0.02 };

function frame(t, patch = {}, extras = {}) {
  return { t_ms: t, quality: "good", brightness: 130, faceRatio: 0.1, values: { ...REST, ...patch }, ...extras };
}

/** 前 1.6 s 静息（校准），随后 800 ms 微笑，再静息到 4 s。 */
function smileRecording() {
  const frames = [];
  for (let t = 0; t <= 4000; t += 80) {
    const smiling = t >= 1600 && t < 2400;
    frames.push(frame(t, smiling ? { mouthSmileLeft: 0.85, mouthSmileRight: 0.85 } : {}));
  }
  frames.push({ type: "stop" });
  return frames;
}

test("回放台：识别微笑事件并给出起止延迟", () => {
  const metrics = computeMetrics(smileRecording());
  assert.equal(metrics.events.byKind["smile_onset:start"], 1);
  assert.equal(metrics.events.byKind["smile_onset:end"], 1);
  assert.ok(metrics.events.latencyP95Ms <= 300, `P95=${metrics.events.latencyP95Ms}`);
  assert.equal(metrics.pass.latency, true);
  assert.ok(metrics.baselineFrames >= 3, `基线帧数 ${metrics.baselineFrames}`);
});

test("回放台：事件状态复位，且标签翻转受控", () => {
  const metrics = computeMetrics(smileRecording());
  assert.equal(metrics.pass.reset, true);
  assert.equal(metrics.reset.tail.rest, true);
  assert.ok(metrics.reset.samples >= 1, `样本 ${metrics.reset.samples}`);
  assert.ok(metrics.reset.p95Ms <= 1500, `P95=${metrics.reset.p95Ms}`);
  assert.deepEqual(metrics.reset.activeAtEnd, []);
  // 强度归零只作诊断，不参与判定
  assert.equal(metrics.intensity.diagnosticOnly, true);
  assert.ok(metrics.pass.flips, "翻转率应可判定");
  assert.ok(metrics.labels.flipsPer2s <= 1, `翻转率 ${metrics.labels.flipsPer2s}`);
});

test("回放台：gaze 为 -1 占位时不产生 gaze_aversion 假事件", () => {
  const frames = [];
  for (let t = 0; t <= 5000; t += 80) frames.push(frame(t, {}, { gaze: { gazeX: -1, gazeY: -1 } }));
  const metrics = computeMetrics(frames);
  assert.equal(metrics.events.byKind["gaze_aversion:start"] ?? 0, 0);
  assert.equal(metrics.events.byKind["gaze_aversion:end"] ?? 0, 0);
});

test("回放台：stop 之后如果还有帧，会被计为违规", () => {
  const frames = smileRecording().filter((item) => item.type !== "stop");
  frames.push({ type: "stop" });
  // 故意在 stop 之后塞两帧，模拟"页面没停干净"
  frames.push(frame(4100));
  frames.push(frame(4200));
  const metrics = computeMetrics(frames);
  assert.ok(metrics.afterStopOutputs > 0, "应检测到 stop 之后的输出");
  assert.equal(metrics.pass.stop, false);
});

test("回放台：没有帧时不炸，pass 为 null", () => {
  const metrics = computeMetrics([]);
  assert.equal(metrics.durationMs, 0);
  assert.equal(metrics.pass.latency, null);
  assert.equal(metrics.pass.flips, null);
});

test("summarizeStates：页面记录的过程量也能直接出报告", () => {
  const states = [];
  for (let t = 0; t <= 4000; t += 80) {
    const smiling = t >= 1600 && t < 2400;
    const events = [];
    if (t === 1600) events.push({ kind: "smile_onset", state: "start", start_ms: 1600, peak_value: 0.85, end_ms: null });
    if (t === 2400) events.push({ kind: "smile_onset", state: "end", start_ms: 1600, end_ms: 2400, duration_ms: 800 });
    states.push({
      t_ms: t,
      labels: smiling ? [{ label_id: "happiness", score: 0.8 }] : [],
      values: { ...REST, ...(smiling ? { mouthSmileLeft: 0.85, mouthSmileRight: 0.85 } : {}) },
      events,
      intensity: { overall: smiling ? 0.4 : 0, perRegion: {} },
    });
  }
  const metrics = summarizeStates(states);
  assert.equal(metrics.events.byKind["smile_onset:start"], 1);
  assert.equal(metrics.events.byKind["smile_onset:end"], 1);
  assert.equal(metrics.pass.latency, true, "P95=" + metrics.events.latencyP95Ms);
  assert.equal(metrics.pass.reset, true, `P95=${metrics.reset.p95Ms}, samples=${metrics.reset.samples}`);
  const md = metricsToMarkdown(metrics, "测试报告");
  assert.match(md, /测试报告/);
  assert.match(md, /事件起止延迟 P95/);
  assert.match(md, /事件状态复位/);
  assert.match(md, /强度归零（仅诊断）/);
});

test("事件状态复位：结尾没有静息段时不可判，不会假通过", () => {
  const states = [];
  for (let t = 0; t <= 4000; t += 80) {
    states.push({
      t_ms: t,
      labels: [],
      values: { ...REST, mouthSmileLeft: 0.85, mouthSmileRight: 0.85 },
      events: [],
      intensity: { overall: 0.4, perRegion: {} },
    });
  }
  const metrics = summarizeStates(states);
  assert.equal(metrics.pass.reset, null);
  assert.equal(metrics.reset.tail.rest, false);
  assert.equal(metrics.reset.reason, "no_rest_tail");
  assert.match(metricsToMarkdown(metrics), /结尾无 1\.5 s 静息段/);
});

test("事件状态复位：静息段里还挂着事件时判失败", () => {
  const states = [];
  for (let t = 0; t <= 4000; t += 80) {
    const events = t === 800
      ? [{ kind: "smile_onset", state: "start", start_ms: 800, peak_value: 0.85, end_ms: null }]
      : [];
    states.push({
      t_ms: t,
      labels: [],
      values: { ...REST },
      events,
      intensity: { overall: 0, perRegion: {} },
    });
  }
  const metrics = summarizeStates(states);
  assert.equal(metrics.reset.tail.rest, true);
  assert.deepEqual(metrics.reset.activeAtEnd, ["smile_onset"]);
  assert.equal(metrics.pass.reset, false);
  assert.match(metricsToMarkdown(metrics), /静息段仍有活跃：smile_onset/);
});

test("事件状态复位：事件对象丢了 start，也能从原始信号发现没释放", () => {
  const states = [];
  for (let t = 0; t <= 4000; t += 80) {
    states.push({
      t_ms: t,
      labels: [],
      values: { ...REST, mouthSmileLeft: 0.5, mouthSmileRight: 0.5 },
      events: [],
      intensity: { overall: 0.03, perRegion: {} },
    });
  }
  const metrics = summarizeStates(states);
  assert.equal(metrics.reset.tail.rest, true);
  assert.deepEqual(metrics.reset.tail.activeKinds, ["smile_onset"]);
  assert.equal(metrics.pass.reset, false);
});
