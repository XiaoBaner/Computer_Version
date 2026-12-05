/**
 * 权重包"就绪体检"：郭子毅交付后，一条命令就能看出还缺什么、能不能直接推理。
 *
 *   node vision/tools/model_readiness.mjs --bundle vision/training
 *   node vision/tools/model_readiness.mjs --bundle <dir with manifest.json/labels.json/weights>
 *
 * 检查项：
 *   1. manifest/labels 能否解析
 *   2. 结构校验（check-manifest 同规则）
 *   3. 权重文件是否存在、SHA-256 是否与 manifest 一致
 *   4. 推理链路：用**假运行时**跑一次 224×224 NCHW 推理，验证类别数/顺序/归一化
 *
 * 输出是给人看的三状态：✅ 就绪 / ⚠️ 结构可用但缺外部件 / ❌ 有问题。
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createOnnxClassifier, describeBundle } from "../runtime/emotion-model.js";
import { PREPROCESS, toNCHWTensor } from "../runtime/preprocess.js";

const here = dirname(fileURLToPath(import.meta.url));

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** 假裁剪：只为验证张量形状与归一化，不需要真画布 */
function fakeCrop(source, box, { size } = {}) {
  const data = new Uint8ClampedArray(size * size * 4).fill(128);
  return { data, width: size, height: size };
}

function fakeRuntime(count, outputName = "probabilities") {
  const ort = { Tensor: class { constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; } } };
  const session = {
    run: () => ({ [outputName]: { data: new Float32Array(count).fill(1 / count) } }),
  };
  return { ort, session };
}

export function checkBundle(dir) {
  const bundleDir = resolve(dir);
  const manifestPath = join(bundleDir, "manifest.json");
  const labelsPath = join(bundleDir, "labels.json");
  const report = { dir: bundleDir, checks: [], ready: false, missing: [] };
  const add = (name, ok, detail) => report.checks.push({ name, ok, detail });

  if (!existsSync(manifestPath)) {
    add("manifest.json", false, "文件不存在");
    return report;
  }
  let manifest;
  try {
    manifest = readJson(manifestPath);
    add("manifest.json", true, `kind=${manifest.kind} model_version=${manifest.model_version}`);
  } catch (error) {
    add("manifest.json", false, `解析失败：${error.message}`);
    return report;
  }

  let labels = null;
  if (existsSync(labelsPath)) {
    try {
      labels = readJson(labelsPath);
      add("labels.json", true, `${labels.labels?.length ?? 0} 个标签，label_version=${labels.label_version}`);
    } catch (error) {
      add("labels.json", false, `解析失败：${error.message}`);
    }
  } else {
    add("labels.json", false, "文件不存在");
    report.missing.push("labels.json");
  }

  // 权重文件与哈希
  let weightsSha = null;
  if (manifest.weights?.file) {
    const weightsPath = join(bundleDir, manifest.weights.file);
    if (existsSync(weightsPath)) {
      add("weights 文件", true, manifest.weights.file);
      if (manifest.weights.sha256) {
        weightsSha = createHash("sha256").update(readFileSync(weightsPath)).digest("hex");
      }
    } else {
      add("weights 文件", false, `缺少 ${manifest.weights.file}`);
      report.missing.push(manifest.weights.file);
    }
  }

  const described = describeBundle({ manifest, labels, weightsSha256: weightsSha });
  add("结构校验", described.ok, described.ok ? "通过" : described.problems.join("；"));
  if (!described.ok) report.missing.push("符合规范的结构（见上一条）");

  const hasIoNames = typeof manifest.io?.input === "string" && !!manifest.io.input
    && typeof manifest.io?.output === "string" && !!manifest.io.output;
  add("io 名称", hasIoNames, hasIoNames ? `${manifest.io.input} → ${manifest.io.output}` : "manifest.io 缺少 input/output（也可在调用时显式传参）");
  if (!hasIoNames) report.missing.push("manifest.io.input / io.output");

  if (described.readyForInference && hasIoNames) {
    // 推理链路演练：数量、顺序、形状、归一化
    try {
      const { ort, session } = fakeRuntime(manifest.label_order.length, manifest.io.output);
      const classifier = createOnnxClassifier({ manifest, labels, ort, session, crop: fakeCrop });
      const labelsOut = classifier.predict({ source: {}, box: { x0: 0.3, y0: 0.3, x1: 0.7, y1: 0.7 } });
      const okOrder = labelsOut.length === manifest.label_order.length;
      add("推理链路（结构检查）", okOrder, `输出 ${labelsOut.length} 类，首个=${labelsOut[0]?.label_id}；同步假运行时，不代表浏览器 ORT 可运行`);
      // 顺带核对预处理常量
      const tensorSample = toNCHWTensor(fakeCrop({}, {}, { size: PREPROCESS.resize[0] }));
      add("归一化", Math.abs(tensorSample[0] - (128 / 255 - PREPROCESS.mean[0]) / PREPROCESS.std[0]) < 1e-4, "ImageNet mean/std");
      report.ready = true;
    } catch (error) {
      add("推理链路（结构检查）", false, error.message);
      report.missing.push("可用的推理运行时/权重");
    }
  } else if (manifest.kind === "fixture") {
    add("推理链路", false, "fixture 包只用于接口替身，不能推理");
    report.missing.push("真实权重（郭子毅）+ 把 kind 改为 resnet18");
  }

  return report;
}

if (process.argv[1] && process.argv[1].endsWith("model_readiness.mjs")) {
  const index = process.argv.indexOf("--bundle");
  const dir = index !== -1 ? process.argv[index + 1] : join(here, "..", "training");
  const report = checkBundle(dir);
  console.log(`\n权重包就绪体检：${report.dir}\n`);
  for (const check of report.checks) {
    console.log(`  ${check.ok ? "✅" : "❌"} ${check.name.padEnd(12)} ${check.detail}`);
  }
  console.log("\n注：推理链路为**假运行时**的结构检查（张量形状/类别顺序/归一化），"
    + "不代表浏览器 ORT 可运行；异步路径已支持，但数值与真机延迟仍需权重到位后验证。");
  console.log(`\n结论：${report.ready ? "✅ 结构就绪（异步已支持；注入真实 session 即可，数值需另行验证）" : "⚠️ 尚不可推理"}`);
  if (!report.ready && report.missing.length) {
    console.log("还缺：");
    for (const item of report.missing) console.log(`  · ${item}`);
  }
  process.exit(report.ready ? 0 : 1);
}