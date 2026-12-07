import test from "node:test";
import assert from "node:assert/strict";

import { buildRecording } from "../tools/make_long_recording.mjs";
import { computeMetrics } from "../runtime/metrics.js";

test("长录像生成器：可复现、含停止标记、时长与频率符合 12 Hz", () => {
  const one = buildRecording(1, 1234);
  const two = buildRecording(1, 1234);
  assert.equal(JSON.stringify(one), JSON.stringify(two), "同一种子必须完全可复现");

  assert.equal(one.at(-1).type, "stop", "末尾必须是 stop 标记");
  const frames = one.filter((item) => typeof item.t_ms === "number");
  // 1 分钟 @83ms ≈ 723 帧（允许少量误差）
  assert.ok(frames.length >= 700 && frames.length <= 740, `帧数 ${frames.length}`);
  const step = frames[1].t_ms - frames[0].t_ms;
  assert.ok(step >= 80 && step <= 90, `帧间隔 ${step}ms`);
});

test("长录像回放：行为事件（嘴部/转头）会被计入，且四项判定可计算", () => {
  const frames = buildRecording(1, 20261204);
  const metrics = computeMetrics(frames, { calibrateMs: 1600 });
  assert.ok(metrics.events.byKind["mouth_motion:start"] >= 1, JSON.stringify(metrics.events.byKind));
  assert.ok(metrics.events.total >= 3, `事件总数 ${metrics.events.total}`);
  for (const key of ["latency", "flips", "reset", "stop"]) {
    assert.ok(metrics.pass[key] !== undefined, `缺少判定 ${key}`);
  }
  assert.equal(metrics.afterStopOutputs, 0);
});

test("长录像回放：延迟只统计每次动作的第一条（不被冷却刷新拉高）", () => {
  const frames = buildRecording(1, 20261204);
  const metrics = computeMetrics(frames, { calibrateMs: 1600 });
  // 若把"持续说话期间按冷却刷新的 start"也计入，P95 会被拉到秒级
  assert.ok(metrics.events.latencyP95Ms <= 300, `P95=${metrics.events.latencyP95Ms}`);
});