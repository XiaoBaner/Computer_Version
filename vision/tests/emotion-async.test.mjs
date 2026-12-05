import test from "node:test";
import assert from "node:assert/strict";

import { createEmotionTracker } from "../runtime/emotion.js";

const blend = (pairs) => [{ categories: pairs.map(([categoryName, score]) => ({ categoryName, score })) }];
const smile = blend([["mouthSmileLeft", 0.9], ["mouthSmileRight", 0.9]]);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function asyncClassifier({ delayMs = 40, scores = [{ label_id: "happiness", score: 0.9 }], calls = [] } = {}) {
  return {
    modelVersion: "fake-async@1",
    labelIds: ["happiness", "neutral", "sadness"],
    predict: () => {
      calls.push(Date.now());
      return new Promise((resolve) => setTimeout(() => resolve(scores), delayMs));
    },
  };
}

test("异步分类器：结果回来后在下一帧产出标签，不抛错", async () => {
  const tracker = createEmotionTracker({
    intervalMs: 250,
    stateIntervalMs: 83,
    minScore: 0.2,
    classifier: asyncClassifier(),
  });

  const states = [];
  for (let t = 0; t <= 900; t += 83) {
    states.push(tracker.update(smile, t, "good"));
    await sleep(20);
  }

  const withLabels = states.filter((state) => state && state.labels && state.labels.length > 0);
  assert.ok(withLabels.length > 0, "异步标签应该最终出现在过程量里");
  assert.equal(withLabels[0].labels[0].label_id, "happiness");

  // tracker 用 emit_model_result 旗标通知上层发 model_result（事件由 pipeline/页面组装）
  const emitted = states.filter((state) => state && state.emit_model_result);
  assert.ok(emitted.length > 0, "异步标签也应触发 model_result 发送");
});

test("异步等待期间：过程量照常输出（labels 为空），帧循环不被阻塞", async () => {
  const tracker = createEmotionTracker({
    intervalMs: 250,
    stateIntervalMs: 83,
    minScore: 0.2,
    classifier: asyncClassifier({ delayMs: 200 }),
  });

  const first = tracker.update(smile, 0, "good");
  assert.ok(first, "第一帧就应有过程量（哪怕标签还没到）");
  assert.deepEqual(first.labels, [], "标签未到时 labels 为空，而不是抛错或卡住");
  assert.ok(first.intensity, "强度等过程量应正常");

  const second = tracker.update(smile, 83, "good");
  assert.ok(second, "第二帧仍应有过程量");
});

test("异步标签过期：超过 lateMaxAgeMs 的结果不再使用", async () => {
  const tracker = createEmotionTracker({
    intervalMs: 250,
    stateIntervalMs: 83,
    minScore: 0.2,
    lateMaxAgeMs: 50,
    classifier: asyncClassifier({ delayMs: 120 }),
  });

  // 请求一次（0 ms），随后把逻辑时间推得很远，让结果回来时已过期
  tracker.update(smile, 0, "good");
  await sleep(200);
  const late = tracker.update(smile, 5000, "good");
  assert.ok(late, "仍应输出过程量");
  assert.deepEqual(late.labels ?? [], [], "过期结果不应被当成当前标签");
});

test("异步分类器报错：走 onClassifierError，不打断帧循环", async () => {
  const errors = [];
  const tracker = createEmotionTracker({
    intervalMs: 250,
    stateIntervalMs: 83,
    classifier: {
      modelVersion: "boom-async",
      labelIds: ["happiness"],
      predict: () => Promise.reject(new Error("ort 运行时错误")),
    },
    onClassifierError: (error) => errors.push(error),
  });

  tracker.update(smile, 0, "good");
  await sleep(30);
  const next = tracker.update(smile, 83, "good");
  assert.ok(next, "出错后仍应继续输出过程量");
  assert.equal(errors.length, 1, "错误应通过回调暴露");
  assert.match(String(errors[0]), /ort 运行时错误/);
});

test("异步请求去重：慢推理期间不会堆积请求", async () => {
  const calls = [];
  const tracker = createEmotionTracker({
    intervalMs: 0,          // 每帧都想算标签
    stateIntervalMs: 0,
    classifier: asyncClassifier({ delayMs: 150, calls }),
  });

  for (let t = 0; t <= 300; t += 50) {
    tracker.update(smile, t, "good");
    await sleep(10);
  }
  // 150 ms 未回来之前，不应因为每帧都到期而发第二个请求
  assert.equal(calls.length, 1, `在途请求期间不应重复调用，实际 ${calls.length} 次`);
});