import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const bundle = readFileSync(join(here, "..", "runtime", "worker.classic.js"), "utf8");

test("worker 生成物包含异步 tracker（pendingRequest / lateLabels）", () => {
  assert.ok(bundle.includes("pendingRequest"), "缺少 pendingRequest：生成物可能是旧的");
  assert.ok(bundle.includes("lateLabels"), "缺少 lateLabels：生成物可能是旧的");
});

test("worker 生成物里不能再出现\"异步推理尚未接入\"的旧报错", () => {
  assert.equal(
    bundle.includes("异步推理尚未接入"),
    false,
    "worker.classic.js 是旧版本：请运行 node vision/tools/build_worker.mjs",
  );
});

test("worker 生成物包含 onClassifierError 回传（错误不能静默）", () => {
  assert.ok(bundle.includes("classifierError"), "缺少 classifierError 消息");
  assert.ok(bundle.includes("onClassifierError"), "缺少 onClassifierError 接线");
});

test("worker 生成物里没有 import/export 残留（classic 脚本）", () => {
  assert.equal(/^\s*(import|export)\s/m.test(bundle), false);
});
