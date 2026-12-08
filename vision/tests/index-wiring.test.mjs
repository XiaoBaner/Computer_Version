import test from "node:test";
import assert from "node:assert/strict";

import {
  DEFAULT_OPTIONS,
  createEmotionFromConfig,
  resolveConfig,
  resolveUseWorker,
} from "../runtime/index.js";

const blend = (pairs) => [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];
const smile = blend([["mouthSmileLeft", 0.9], ["mouthSmileRight", 0.9]]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rejectingClassifier(message = "ort session 崩了") {
  return {
    modelVersion: "reject-async",
    labelIds: ["happiness", "neutral"],
    predict: () => Promise.reject(new Error(message)),
  };
}

test("startVision 的默认配置里有 onClassifierError（不再是未声明的字段）", () => {
  assert.ok("onClassifierError" in DEFAULT_OPTIONS, "DEFAULT_OPTIONS 必须声明 onClassifierError");
  assert.equal(DEFAULT_OPTIONS.onClassifierError, null);
});

test("createEmotionFromConfig：onClassifierError 会传给 tracker，reject 时真的被调用", async () => {
  const errors = [];
  const tracker = createEmotionFromConfig({
    emotion: true,
    emotionIntervalMs: 0,
    emotionStateIntervalMs: 0,
    emotionMinScore: 0.1,
    emotionClassifier: rejectingClassifier("显存不足"),
    onClassifierError: (error) => errors.push(String(error)),
  });

  tracker.update(smile, 0, "good");
  await sleep(10);
  const next = tracker.update(smile, 83, "good");
  assert.ok(next, "出错后帧循环仍应继续");
  assert.equal(errors.length, 1, `onClassifierError 应被调用一次，实际 ${errors.length}`);
  assert.match(errors[0], /显存不足/);
});

test("createEmotionFromConfig：没传 onClassifierError 时回退到 onError", async () => {
  const errors = [];
  const tracker = createEmotionFromConfig({
    emotion: true,
    emotionIntervalMs: 0,
    emotionStateIntervalMs: 0,
    emotionClassifier: rejectingClassifier("回退给 onError"),
    onError: (message) => errors.push(String(message)),
  });

  tracker.update(smile, 0, "good");
  await sleep(10);
  tracker.update(smile, 83, "good");
  assert.equal(errors.length, 1);
  assert.match(errors[0], /回退给 onError/);
});

test("createEmotionFromConfig：两个回调都传时 onClassifierError 优先", async () => {
  const specific = [];
  const generic = [];
  const tracker = createEmotionFromConfig({
    emotion: true,
    emotionIntervalMs: 0,
    emotionStateIntervalMs: 0,
    emotionClassifier: rejectingClassifier("优先测试"),
    onClassifierError: (error) => specific.push(String(error)),
    onError: (message) => generic.push(String(message)),
  });

  tracker.update(smile, 0, "good");
  await sleep(10);
  tracker.update(smile, 83, "good");
  assert.equal(specific.length, 1);
  assert.equal(generic.length, 0, "有专用回调时不应再走通用 onError");
});

test("createEmotionFromConfig：emotion=false 时不建 tracker", () => {
  assert.equal(createEmotionFromConfig({ emotion: false }), null);
});

test("resolveUseWorker：注入函数型分类器时自动走主线程（否则会被 Worker 静默忽略）", () => {
  assert.equal(resolveUseWorker({}), true, "默认仍是 Worker");
  assert.equal(resolveUseWorker({ useWorker: true }), true);
  assert.equal(resolveUseWorker({ emotionClassifier: { predict: () => [] } }), true,
    "对象型分类器不是函数，保持 Worker");
  assert.equal(resolveUseWorker({ emotionClassifier: () => [] }), false,
    "函数无法传给 Worker，必须切主线程");
  assert.equal(resolveUseWorker({ emotionClassifier: () => [], useWorker: false }), false);
});

test("resolveConfig：startVision 的入口配置会带上 onClassifierError 并切到主线程", () => {
  const classifier = () => [];
  const config = resolveConfig({ emotionClassifier: classifier, onError: () => {} });
  assert.ok("onClassifierError" in config, "合并后的配置必须含 onClassifierError");
  assert.equal(config.useWorker, false, "注入函数型分类器后 startVision 必须走主线程");
  // 配置能直接交给 createEmotionFromConfig（startVision 主线程分支用的就是它）
  assert.ok(createEmotionFromConfig(config), "应能据该配置建出 tracker");
});
