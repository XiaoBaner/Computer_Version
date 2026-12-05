import test from "node:test";
import assert from "node:assert/strict";

import {
  COMPARED_KEYS,
  PREPROCESS,
  cropFaceTo224,
  preprocessMatches,
  squareCropWindow,
  toNCHWTensor,
} from "../runtime/preprocess.js";
import {
  RULE_MODEL_VERSION,
  createClassifier,
  createOnnxClassifier,
  createRuleClassifier,
  describeBundle,
  validateBundle,
} from "../runtime/emotion-model.js";
import { scoreEmotions } from "../runtime/emotion.js";
import { createEmotionTracker } from "../runtime/emotion.js";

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

function bundle(overrides = {}) {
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

test("validateBundle：完整包通过", () => {
  const report = validateBundle({ manifest: bundle(), labels: LABELS });
  assert.deepEqual(report.problems, []);
  assert.equal(report.ok, true);
  assert.equal(report.info.labels, 4);
});

test("validateBundle：fixture 包也能通过（但没有真实权重）", () => {
  const manifest = { schema_version: 1, kind: "fixture", model_version: "fixture-only", label_version: "fixture-v1" };
  const report = validateBundle({ manifest });
  assert.equal(report.ok, true, report.problems.join("；"));
});

test("validateBundle：预处理不一致要报出来（训练/推理口径不同）", () => {
  const manifest = bundle();
  manifest.preprocessing.mean = [0.5, 0.5, 0.5];
  const report = validateBundle({ manifest, labels: LABELS });
  assert.equal(report.ok, false);
  assert.ok(report.problems.some((p) => p.includes("preprocessing.mean")));
});

test("validateBundle：阈值、SHA-256、标签顺序、label_version 逐项拦下", () => {
  const bad = [];
  bad.push(validateBundle({ manifest: bundle({ threshold: 1.5 }), labels: LABELS }).problems.join());
  bad.push(validateBundle({ manifest: bundle({ weights: { file: "w.pt", sha256: "xyz" } }), labels: LABELS }).problems.join());
  bad.push(validateBundle({ manifest: bundle({ label_order: ["happiness", "neutral", "surprise", "sadness"] }), labels: LABELS }).problems.join());
  bad.push(validateBundle({ manifest: bundle({ label_version: "fer8-v0" }), labels: LABELS }).problems.join());
  bad.push(validateBundle({ manifest: bundle(), labels: null }).problems.join());
  assert.ok(bad[0].includes("threshold"));
  assert.ok(bad[1].includes("sha256"));
  assert.ok(bad[2].includes("label_order"));
  assert.ok(bad[3].includes("label_version"));
  assert.ok(bad[4].includes("缺少标签表"));
});

test("preprocessMatches：与训练侧比对只看张量口径字段", () => {
  assert.deepEqual(COMPARED_KEYS.includes("crop"), false, "crop 语义两边不同，不参与比较");
  const ok = preprocessMatches(bundle().preprocessing);
  assert.equal(ok.ok, true, ok.problems.join("；"));
  const bad = preprocessMatches({ ...bundle().preprocessing, scale: 1.0 });
  assert.equal(bad.ok, false);
});

test("squareCropWindow：扩成正方形并贴边平移，不越界", () => {
  const centered = squareCropWindow({ x0: 0.4, y0: 0.3, x1: 0.6, y1: 0.6 }, 1.2);
  assert.ok(Math.abs(centered.size - 0.36) < 1e-9, `size=${centered.size}`);
  assert.ok(centered.sx >= 0 && centered.sy >= 0);
  assert.ok(centered.sx + centered.size <= 1 + 1e-9);
  assert.ok(centered.sy + centered.size <= 1 + 1e-9);

  const corner = squareCropWindow({ x0: 0.0, y0: 0.0, x1: 0.2, y1: 0.2 }, 1.2);
  assert.ok(corner.sx >= 0 && corner.sy >= 0, "贴左上角时不能出现负坐标");
  assert.equal(squareCropWindow(null), null);
});

test("toNCHWTensor：按 ImageNet 参数归一化，通道顺序为 RGB", () => {
  // 1 个像素：R=255,G=0,B=128
  const image = { width: 1, height: 1, data: new Uint8ClampedArray([255, 0, 128, 255]) };
  const tensor = toNCHWTensor(image);
  const expectR = (1 - PREPROCESS.mean[0]) / PREPROCESS.std[0];
  const expectG = (0 - PREPROCESS.mean[1]) / PREPROCESS.std[1];
  const expectB = (128 / 255 - PREPROCESS.mean[2]) / PREPROCESS.std[2];
  assert.ok(Math.abs(tensor[0] - expectR) < 1e-5, `R=${tensor[0]} 期望 ${expectR}`);
  assert.ok(Math.abs(tensor[1] - expectG) < 1e-5);
  assert.ok(Math.abs(tensor[2] - expectB) < 1e-5);
});

test("cropFaceTo224 在没有 canvas 的环境返回 null（环境依赖清晰）", () => {
  assert.equal(cropFaceTo224({ width: 640, height: 480 }, { x0: 0.4, y0: 0.3, x1: 0.6, y1: 0.6 }), null);
});

test("createClassifier：缺 predict / modelVersion 直接报错", () => {
  assert.throws(() => createClassifier({ modelVersion: "v1" }), /predict/);
  assert.throws(() => createClassifier({ predict: () => [] }), /modelVersion/);
});

test("createRuleClassifier：包装 scoreEmotions，版本仍是 blendshape-au-v1", () => {
  const classifier = createRuleClassifier(scoreEmotions);
  assert.equal(classifier.modelVersion, RULE_MODEL_VERSION);
  const scores = classifier.predict({ blendshapes: [{ categories: [{ categoryName: "mouthSmileLeft", score: 0.9 }, { categoryName: "mouthSmileRight", score: 0.9 }] }] });
  assert.ok(Array.isArray(scores) && scores.length > 0);
});

test("可注入分类器：tracker 用注入的 model_version / label_version / 标签顺序", () => {
  const fake = createClassifier({
    modelVersion: "fer8-v2@sha256:abc12345",
    labelVersion: "fer8-v1",
    labelIds: ["neutral", "happiness"],
    predict: () => [
      { label_id: "happiness", score: 0.8 },
      { label_id: "neutral", score: 0.2 },
    ],
  });
  const tracker = createEmotionTracker({ classifier: fake, intervalMs: 0, minScore: 0.4 });
  const result = tracker.update([], 1000, "good");
  assert.equal(result.model_version, "fer8-v2@sha256:abc12345");
  assert.equal(result.label_version, "fer8-v1");
  assert.equal(result.labels[0].label_id, "happiness");
  assert.ok(result.labels[0].score > 0.5);
});

test("可注入分类器：预测为空或质量不足时不发事件", () => {
  const fake = createClassifier({ modelVersion: "v1", predict: () => [] });
  const tracker = createEmotionTracker({ classifier: fake, intervalMs: 0 });
  assert.equal(tracker.update([], 1000, "good"), null);
  assert.equal(tracker.update([], 1200, "low"), null);
});

test("describeBundle：哈希一致才算可用，不一致要拦下", () => {
  const hash = "a".repeat(64);
  const good = describeBundle({ manifest: bundle(), labels: LABELS, weightsSha256: hash });
  assert.equal(good.ok, true, good.problems.join("；"));
  assert.equal(good.readyForInference, true);
  assert.equal(good.info.weightsSha256Match, true);

  const wrong = describeBundle({ manifest: bundle(), labels: LABELS, weightsSha256: "b".repeat(64) });
  assert.equal(wrong.ok, false);
  assert.equal(wrong.info.weightsSha256Match, false);
  assert.ok(wrong.problems.some((p) => p.includes("SHA-256")));

  const noHash = describeBundle({ manifest: bundle(), labels: LABELS });
  assert.equal(noHash.info.weightsSha256Match, null);
  assert.equal(noHash.ok, true);
});

test("describeBundle：fixture 包结构通过但不可用于推理", () => {
  const fixture = { schema_version: 1, kind: "fixture", model_version: "fixture-only", label_version: "fixture-v1" };
  const result = describeBundle({ manifest: fixture });
  assert.equal(result.ok, true, result.problems.join("；"));
  assert.equal(result.fixtureOnly, true);
  assert.equal(result.readyForInference, false);
});

test("createOnnxClassifier：fixture 包与缺失运行时要明确拒绝，不能冒充模型", () => {
  const fixture = { schema_version: 1, kind: "fixture", model_version: "fixture-only", label_version: "fixture-v1" };
  assert.throws(() => createOnnxClassifier({ manifest: fixture }), /fixture 包不能当真实模型/);
  assert.throws(() => createOnnxClassifier({ manifest: bundle(), labels: LABELS }), /需要已创建的 ort 与 session/);
  assert.throws(
    () => createOnnxClassifier({ manifest: bundle({ threshold: 2 }), labels: LABELS }),
    /未通过校验/
  );
});

test("tracker：分类器返回 Promise 时按异步处理（不再抛错，结果下一帧落库）", async () => {
  const tracker = createEmotionTracker({
    intervalMs: 0,
    stateIntervalMs: 0,
    minScore: 0.1,
    classifier: {
      modelVersion: "async-fake",
      labelIds: ["happiness", "neutral"],
      predict: () => Promise.resolve([{ label_id: "happiness", score: 0.8 }]),
    },
  });
  const blendData = [{ categories: [["mouthSmileLeft", 0.9], ["mouthSmileRight", 0.9]].map(([categoryName, score]) => ({ categoryName, score })) }];
  const first = tracker.update(blendData, 0, "good");
  assert.ok(first, "第一帧仍应有过程量");
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  const second = tracker.update(blendData, 83, "good");
  assert.ok(second.labels.length > 0, "异步标签应落到后续帧");
  assert.equal(second.emit_model_result, true);
});
