/**
 * 表情分类器的"可注入"接口与权重包校验（主线程用）。
 *
 * 设计约束（先看清楚再改）：
 *   1. 真实模型需要 ONNX 运行时，而它是 ESM；`worker.classic.js` 是 classic 脚本
 *      （为了 MediaPipe 的 importScripts），所以**真实模型只能跑主线程**，
 *      worker 内继续用规则版。切换方式：`useWorker: false` + 注入 classifier。
 *   2. 契约 `vision.event` 的 `model_result` 只有 `model_version` 与 `labels`，
 *      **没有 label_version**。所以 label_version 只用于本地校验与调试展示，
 *      不写进事件；要写进事件必须先改 contracts（找陈尧武）。
 *   3. 训练侧规格看 `vision/training/common.py`：kind=resnet18、PREPROCESS 固定、
 *      threshold ∈ [0,1]、label_order 与标签表一致、权重 SHA-256。
 */

import { PREPROCESS, preprocessMatches, cropFaceTo224, toNCHWTensor } from "./preprocess.js";

export const RULE_MODEL_VERSION = "blendshape-au-v1";

/**
 * 校验一个权重包（manifest + 标签表）是否可用于浏览器推理。
 * 规则与 `vision/tools/model_result_adapter.py check-manifest` 保持一致，
 * 便于两边对同一份包得出同样结论。
 *
 * @param {{manifest:object, labels?:object}} bundle labels 为标签表内容（不是文件名）
 */
export function validateBundle({ manifest, labels = null } = {}) {
  const problems = [];
  const info = {};
  if (!manifest || typeof manifest !== "object") {
    return { ok: false, problems: ["manifest 缺失或不是对象"], info };
  }

  info.kind = manifest.kind;
  info.model_version = manifest.model_version;
  info.label_version = manifest.label_version;

  if (manifest.schema_version !== 1) problems.push(`schema_version 应为 1，实际 ${manifest.schema_version ?? "(缺失)"}`);
  if (!["fixture", "resnet18"].includes(manifest.kind)) {
    problems.push(`kind 只能是 fixture 或 resnet18，实际 ${manifest.kind ?? "(缺失)"}`);
  }
  if (typeof manifest.model_version !== "string" || !manifest.model_version.trim()) {
    problems.push("model_version 必须是非空字符串（会写进 model_result）");
  }
  if (manifest.kind === "fixture" && manifest.model_version !== "fixture-only") {
    problems.push("fixture 包的 model_version 必须是 'fixture-only'");
  }
  if (typeof manifest.label_version !== "string" || !manifest.label_version.trim()) {
    problems.push("label_version 必须是非空字符串");
  }

  if (manifest.kind === "resnet18") {
    const match = preprocessMatches(manifest.preprocessing);
    problems.push(...match.problems);

    if (typeof manifest.threshold !== "number" || !(manifest.threshold >= 0 && manifest.threshold <= 1)) {
      problems.push(`threshold 必须在 0–1，实际 ${manifest.threshold ?? "(缺失)"}`);
    }
    if (!Array.isArray(manifest.label_order) || manifest.label_order.length === 0) {
      problems.push("label_order 必须是非空数组");
    }
    if (!manifest.weights || typeof manifest.weights.file !== "string" || typeof manifest.weights.sha256 !== "string") {
      problems.push("weights 需要 file 与 sha256");
    } else if (!/^[0-9a-f]{64}$/i.test(manifest.weights.sha256)) {
      problems.push("weights.sha256 应为 64 位十六进制");
    }
    // 注意：io 名称允许由调用方用 inputName/outputName 显式提供，
    // 所以这里不强制；真正解析不到时 createOnnxClassifier 会给出明确错误。
    if (manifest.io !== undefined) {
      if (typeof manifest.io?.input !== "string" || !manifest.io.input) {
        problems.push("io.input 必须是非空字符串");
      }
      if (typeof manifest.io?.output !== "string" || !manifest.io.output) {
        problems.push("io.output 必须是非空字符串");
      }
    }

    if (labels) {
      const ids = Array.isArray(labels.labels) ? labels.labels.map((row) => row?.label_id) : [];
      if (!ids.length) {
        problems.push("标签表的 labels 为空");
      } else {
        if (labels.label_version !== manifest.label_version) {
          problems.push(`标签表 label_version=${labels.label_version} 与 manifest=${manifest.label_version} 不一致`);
        }
        if (JSON.stringify(ids) !== JSON.stringify(manifest.label_order)) {
          problems.push("label_order 与标签表顺序不一致（类别编号会错位）");
        }
        info.labels = ids.length;
      }
    } else {
      problems.push("缺少标签表内容，无法核对 label_order");
    }
  }

  return { ok: problems.length === 0, problems, info };
}

/**
 * 把任意 `predict` 函数包成统一分类器接口。
 * @param {object} options
 * @param {(input:object)=>Array<{label_id:string, score:number}>|null} options.predict
 */
export function createClassifier({ predict, modelVersion, labelVersion = null, labelIds = null } = {}) {
  if (typeof predict !== "function") throw new Error("createClassifier: 需要 predict 函数");
  if (typeof modelVersion !== "string" || !modelVersion) throw new Error("createClassifier: 需要非空 modelVersion");
  return {
    modelVersion,
    labelVersion,
    labelIds,
    predict,
  };
}

/**
 * 规则版分类器（MediaPipe blendshape → 八类）。保持现有行为，作为默认实现。
 * @param {(blendshapes:any)=>Array<{label_id:string, score:number}>} scoreEmotions
 */
export function createRuleClassifier(scoreEmotions) {
  if (typeof scoreEmotions !== "function") throw new Error("createRuleClassifier: 需要 scoreEmotions");
  return createClassifier({
    modelVersion: RULE_MODEL_VERSION,
    labelVersion: "blendshape-au",
    labelIds: null,
    predict: ({ blendshapes }) => scoreEmotions(blendshapes),
  });
}

/**
 * 面向页面的一步式体检：结构校验 + 权重 SHA-256 比对。
 *
 * 页面拿到用户选的文件后，用这个函数就能给出"这份权重包能不能用"的结论，
 * 不需要先创建 ort session。哈希由页面用 Web Crypto 算好后传进来，
 * 这里只做比较，保证与 `check-manifest` 的判定口径一致。
 *
 * @param {{manifest:object, labels?:object, weightsSha256?:string|null}} input
 */
export function describeBundle({ manifest, labels = null, weightsSha256 = null } = {}) {
  const report = validateBundle({ manifest, labels });
  const problems = [...report.problems];

  let hashMatch = null;
  const expected = manifest?.weights?.sha256;
  if (typeof weightsSha256 === "string" && typeof expected === "string") {
    hashMatch = weightsSha256.toLowerCase() === expected.toLowerCase();
    if (!hashMatch) problems.push("权重文件 SHA-256 与 manifest 不一致（权重被替换过或下错版本）");
  }

  const kind = manifest?.kind ?? null;
  return {
    ok: problems.length === 0,
    problems,
    info: { ...report.info, weightsSha256Match: hashMatch },
    /** 结构通过且是真实权重包时，才谈得上"注入 ort/session 后能推理" */
    readyForInference: problems.length === 0 && kind === "resnet18",
    /** fixture 包永远不能用于推理，只能当接口替身 */
    fixtureOnly: kind === "fixture",
  };
}

/**
 * 真实模型分类器（ONNX Runtime Web）。
 *
 * 现阶段没有可用权重（`vision/training/manifest.json` 是 fixture），所以：
 *   - 校验不通过时**直接抛错**，绝不静默退回规则版冒充模型；
 *   - 需要调用方传入已创建好的 `session` 与 `ort`，本模块不负责下载运行时，
 *     以免在演示机上引入一个会阻塞开场的网络依赖。
 *
 * @param {object} options
 * @param {object} options.manifest 已通过 validateBundle 的 manifest
 * @param {object} options.labels   标签表
 * @param {object} options.ort      onnxruntime-web 导出对象（含 Tensor）
 * @param {object} options.session  ort.InferenceSession
 * @param {(source:any, box:any)=>any} [options.crop] 自定义裁剪（默认 cropFaceTo224）
 */
export function createOnnxClassifier({
  manifest,
  labels = null,
  ort,
  session,
  crop = cropFaceTo224,
  /** 输入/输出名：优先取显式参数，其次 manifest.io，**不写死**（真实权重常与默认名不同） */
  inputName = null,
  outputName = null,
} = {}) {
  const report = validateBundle({ manifest, labels });
  if (!report.ok) {
    throw new Error("权重包未通过校验：" + report.problems.join("；"));
  }
  if (manifest.kind !== "resnet18") {
    throw new Error("fixture 包不能当真实模型用（model_version=fixture-only）");
  }
  if (!ort || typeof ort.Tensor !== "function" || !session) {
    throw new Error("createOnnxClassifier: 需要已创建的 ort 与 session（运行时由页面注入）");
  }

  // 输入/输出名必须来自 manifest 或显式参数。写死 "input"/"probabilities"
  // 在接真实权重时极容易对不上，而且报错会发生在推理阶段，很难定位。
  const inputKey = inputName ?? manifest.io?.input;
  const outputKey = outputName ?? manifest.io?.output;
  if (typeof inputKey !== "string" || !inputKey) {
    throw new Error("缺少输入名：请在 manifest.io.input 或参数 inputName 中指定（不写死默认名）");
  }
  if (typeof outputKey !== "string" || !outputKey) {
    throw new Error("缺少输出名：请在 manifest.io.output 或参数 outputName 中指定（不写死默认名）");
  }

  const labelOrder = manifest.label_order;

  return createClassifier({
    modelVersion: manifest.model_version,
    labelVersion: manifest.label_version,
    labelIds: labelOrder,
    predict: ({ source, box }) => {
      const imageData = crop(source, box, { size: PREPROCESS.resize[0] });
      if (!imageData) return null;
      const tensor = toNCHWTensor(imageData, { mean: PREPROCESS.mean, std: PREPROCESS.std, scale: PREPROCESS.scale });
      if (!tensor) return null;
      const input = new ort.Tensor("float32", tensor, [1, 3, PREPROCESS.resize[0], PREPROCESS.resize[1]]);
      const output = session.run({ [inputKey]: input });

      // onnxruntime-web 的 InferenceSession.run() 返回 Promise；
      // tracker 现在支持异步标签（emotion.js 的 pendingRequest / lateLabels），
      // 所以这里把 Promise 原样往上抛，由 tracker 在结果回来后的下一帧落库。
      if (output && typeof output.then === "function") {
        return output.then((resolved) => toLabels(resolved));
      }
      return toLabels(output);

      function toLabels(rawOutput) {
        const raw = rawOutput?.[outputKey] ?? rawOutput;
        if (!raw) return null;
        const scores = Array.from(raw?.data ?? raw);
        if (scores.length !== labelOrder.length) {
          throw new Error(`输出维度 ${scores.length} 与 label_order ${labelOrder.length} 不一致`);
        }
        return labelOrder
          .map((label_id, index) => ({ label_id, score: scores[index] }))
          .sort((a, b) => b.score - a.score);
      }
    },
  });
}