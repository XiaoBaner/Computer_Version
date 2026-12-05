import test from "node:test";
import assert from "node:assert/strict";

import { createOnnxClassifier, validateBundle } from "../runtime/emotion-model.js";
import { PREPROCESS, toNCHWTensor } from "../runtime/preprocess.js";

const LABELS = {
  label_version: "fer8-v1",
  task: "single_label_image",
  labels: [
    { label_id: "neutral" },
    { label_id: "happiness" },
    { label_id: "surprise" },
    { label_id: "sadness" },
  ],
};

function manifest(overrides = {}) {
  return {
    schema_version: 1,
    kind: "resnet18",
    model_version: "fer8-v2@sha256:abc12345",
    label_version: "fer8-v1",
    preprocessing: {
      input_type: "image",
      crop: "pre_cropped_face_no_detector",
      resize: [224, 224],
      interpolation: "bilinear",
      antialias: true,
      channel_order: "RGB",
      scale: 255.0,
      mean: [0.485, 0.456, 0.406],
      std: [0.229, 0.224, 0.225],
      exif_transpose: true,
    },
    threshold: 0.4,
    io: { input: "input", output: "probabilities" },
    labels_file: "labels.json",
    label_order: ["neutral", "happiness", "surprise", "sadness"],
    weights: { file: "weights.pt", sha256: "a".repeat(64) },
    ...overrides,
  };
}

/** 假裁剪：只要证明"喂给了模型 224×224 的 RGB"即可，不需要真 canvas */
function fakeCrop(source, box, { size } = {}) {
  assert.equal(size, PREPROCESS.resize[0], "裁剪尺寸必须与训练规格一致");
  assert.ok(source && box, "裁剪需要原图与脸框");
  const data = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 255;      // R
    data[i + 1] = 0;    // G
    data[i + 2] = 128;  // B
    data[i + 3] = 255;
  }
  return { data, width: size, height: size };
}

/** 假 ort：记录被喂进来的张量，返回固定概率 */
function fakeRuntime(probabilities = [0.05, 0.7, 0.15, 0.1]) {
  const seen = [];
  const ort = {
    Tensor: class {
      constructor(type, data, dims) {
        this.type = type;
        this.data = data;
        this.dims = dims;
        seen.push({ type, dims, length: data.length });
      }
    },
  };
  const session = {
    run(inputs) {
      assert.ok(inputs.input, "推理必须传入 input 张量");
      // 输出名来自 manifest.io.output，而不是写死的 "probabilities"
      return { probabilities: { data: new Float32Array(probabilities) } };
    },
  };
  const asyncSession = {
    run() {
      // onnxruntime-web 的真实行为：返回 Promise
      return Promise.resolve({ probabilities: { data: new Float32Array(probabilities) } });
    },
  };
  return { ort, session, asyncSession, seen };
}

test("就绪演练（一）：权重包通过校验后，分类器能完成一次完整推理", () => {
  const { ort, session, seen } = fakeRuntime();
  const classifier = createOnnxClassifier({
    manifest: manifest(),
    labels: LABELS,
    ort,
    session,
    crop: fakeCrop,
  });

  const labels = classifier.predict({ source: { id: "video" }, box: { x0: 0.3, y0: 0.3, x1: 0.7, y1: 0.7 } });
  assert.equal(labels.length, LABELS.labels.length);
  assert.deepEqual(labels.map((item) => item.label_id).sort(), LABELS.labels.map((item) => item.label_id).sort());

  // 张量形状必须是 NCHW 的 [1,3,224,224]，且长 = 3*224*224
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].dims, [1, 3, 224, 224]);
  assert.equal(seen[0].length, 3 * 224 * 224);

  // 标签按分数降序，且 model_version / label_version 来自权重包
  assert.equal(labels[0].label_id, "happiness");
  assert.equal(classifier.modelVersion, "fer8-v2@sha256:abc12345");
  assert.equal(classifier.labelVersion, "fer8-v1");
});

test("就绪演练（二）：输出维度与 label_order 不一致必须报错（防止类别错位）", () => {
  const { ort, session } = fakeRuntime([0.5, 0.5]);
  const classifier = createOnnxClassifier({ manifest: manifest(), labels: LABELS, ort, session, crop: fakeCrop });
  assert.throws(
    () => classifier.predict({ source: {}, box: {} }),
    /输出维度 2 与 label_order 4 不一致/
  );
});

test("就绪演练（三）：权重包缺标签表 / 预处理不一致时根本进不到推理", () => {
  assert.equal(validateBundle({ manifest: manifest(), labels: null }).ok, false);

  const bad = manifest();
  bad.preprocessing.mean = [0.5, 0.5, 0.5];
  const { ort, session } = fakeRuntime();
  assert.throws(
    () => createOnnxClassifier({ manifest: bad, labels: LABELS, ort, session, crop: fakeCrop }),
    /未通过校验/
  );
});

test("就绪演练（四）：裁剪返回空（没脸）时安全返回 null，不会崩", () => {
  const { ort, session } = fakeRuntime();
  const classifier = createOnnxClassifier({
    manifest: manifest(),
    labels: LABELS,
    ort,
    session,
    crop: () => null,
  });
  assert.equal(classifier.predict({ source: {}, box: null }), null);
});

test("就绪演练（五）：归一化数值与训练规格一致（ImageNet）", () => {
  const image = { width: 1, height: 1, data: new Uint8ClampedArray([255, 0, 128, 255]) };
  const tensor = toNCHWTensor(image);
  assert.ok(Math.abs(tensor[0] - (1 - 0.485) / 0.229) < 1e-5);
  assert.ok(Math.abs(tensor[1] - (0 - 0.456) / 0.224) < 1e-5);
  assert.ok(Math.abs(tensor[2] - (128 / 255 - 0.406) / 0.225) < 1e-5);
});

test("就绪演练（六）：真实 session.run 返回 Promise 时，predict 也返回 Promise 并解析出标签", async () => {
  const { ort, asyncSession } = fakeRuntime();
  const classifier = createOnnxClassifier({
    manifest: manifest(),
    labels: LABELS,
    ort,
    session: asyncSession,
    crop: fakeCrop,
  });
  const pending = classifier.predict({ source: {}, box: {} });
  assert.equal(typeof pending?.then, "function", "predict 应把 Promise 原样返回给 tracker");
  const labels = await pending;
  assert.equal(labels.length, manifest().label_order.length);
  assert.equal(labels[0].label_id, "happiness");
  assert.ok(labels[0].score >= labels[1].score, "应按分数降序");
});

test("就绪演练（六·补）：异步标签经 tracker 后能产出 emit_model_result", async () => {
  const { createEmotionTracker } = await import("../runtime/emotion.js");
  const { ort, asyncSession } = fakeRuntime();
  const classifier = createOnnxClassifier({
    manifest: manifest(),
    labels: LABELS,
    ort,
    session: asyncSession,
    crop: fakeCrop,
  });
  const tracker = createEmotionTracker({ intervalMs: 0, stateIntervalMs: 0, minScore: 0.1, classifier });
  const blend = [{ categories: [["mouthSmileLeft", 0.9], ["mouthSmileRight", 0.9]].map(([categoryName, score]) => ({ categoryName, score })) }];
  tracker.update(blend, 0, "good", { source: {}, box: {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const next = tracker.update(blend, 83, "good", { source: {}, box: {} });
  assert.ok(next, "异步结果回来后应输出过程量");
  assert.ok(next.labels.length > 0, "应带上异步标签");
  assert.equal(next.emit_model_result, true, "应触发 model_result");
});

test("就绪演练（七）：manifest 未声明 io.input/io.output 时直接报错（不写死默认名）", () => {
  const badIo = manifest({ io: undefined });
  const { ort, session } = fakeRuntime();
  assert.throws(
    () => createOnnxClassifier({ manifest: badIo, labels: LABELS, ort, session, crop: fakeCrop }),
    /io\.input|未通过校验/
  );

  // 也可以不走 manifest，用显式参数覆盖
  const ok = createOnnxClassifier({
    manifest: badIo,
    labels: LABELS,
    ort,
    session,
    crop: fakeCrop,
    inputName: "input",
    outputName: "probabilities",
  });
  assert.ok(Array.isArray(ok.predict({ source: {}, box: {} })));
});
