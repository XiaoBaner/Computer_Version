/**
 * 表情输出：MediaPipe 的 52 个 ARKit 风格 blendshape → 标签 + 过程量。
 *
 * 结构（按《一周技术路线与验收方案》4.7「emotion.js 拆成三个文件」）：
 *   emotion/features.js  52 维 → 区域聚合 / 左右差 / 强度 / 眨眼
 *   emotion/affect.js    动作直算 效价·唤醒（不从标签反推）+ 一致性检查
 *   emotion/events.js    动作事件的生命周期（start / peak / end）
 *   本文件               薄壳：节流 + EMA + 组装，保持 createEmotionTracker 接口不变
 *
 * 标签仍来自规则版（blendshape-au-v1）：训练侧目前只有 fixture，不能拿假权重冒充模型。
 * 郭子毅交付真权重后，通过 classifier 注入替换（见 emotion-model.js），本文件不用改。
 *
 * 本文件必须只依赖 signals.js 与 emotion/ 下的纯逻辑——它会被拼进 classic worker。
 */

import { blendshapeMap, clamp01 } from "./signals.js";
import { asymmetry, blinkStats, intensity, regionStats } from "./emotion/features.js";
import { rollingRestReference } from "./emotion/rest.js";
import { AFFECT_SOURCE, checkConsistency, estimateAffect } from "./emotion/affect.js";
import { createEventDetector } from "./emotion/events.js";
import { createGestureDetector } from "./emotion/gestures.js";

export const EMOTION_MODEL_VERSION = "blendshape-au-v1";
export const EMOTION_LABEL_IDS = [
  "neutral", "happiness", "surprise", "sadness",
  "anger", "disgust", "fear", "contempt",
];

const avg = (map, ...keys) => keys.reduce((sum, key) => sum + (map[key] ?? 0), 0) / keys.length;

/** 52 维原值保留三位小数，避免 JSONL 录制文件过大 */
function roundMap(map) {
  const out = {};
  for (const [key, value] of Object.entries(map)) out[key] = Math.round(value * 1000) / 1000;
  return out;
}

// 必须是 function 声明，不能是 const：本文件会被拼进 classic worker，
// signals.js / emotion/*.js 也各自声明了同名的 round3。同名的 function
// 声明可以重复（后者覆盖前者，实现相同），而 const 与 function 同名会直接
// SyntaxError，浏览器只在 worker 里报 “Identifier 'round3' has already been declared”。
function round3(value) {
  return Math.round(value * 1000) / 1000;
}

/**
 * 单帧 blendshape → 八类概率（已归一化，按分数降序）。
 * 纯函数，方便用固定动作单元做回归测试。
 */
export function scoreEmotions(faceBlendshapes) {
  const map = blendshapeMap(faceBlendshapes);
  if (Object.keys(map).length === 0) return [];

  const smileLeft = map.mouthSmileLeft ?? 0;
  const smileRight = map.mouthSmileRight ?? 0;
  const smile = (smileLeft + smileRight) / 2;
  const dimple = avg(map, "mouthDimpleLeft", "mouthDimpleRight");
  const squint = avg(map, "eyeSquintLeft", "eyeSquintRight",
    "cheekSquintLeft", "cheekSquintRight");
  const frown = avg(map, "mouthFrownLeft", "mouthFrownRight");
  const lowerDown = avg(map, "mouthLowerDownLeft", "mouthLowerDownRight");
  const innerUp = map.browInnerUp ?? 0;
  const browDown = avg(map, "browDownLeft", "browDownRight");
  const browUp = avg(map, "browOuterUpLeft", "browOuterUpRight");
  const press = avg(map, "mouthPressLeft", "mouthPressRight");
  const sneer = avg(map, "noseSneerLeft", "noseSneerRight");
  const upperUp = avg(map, "mouthUpperUpLeft", "mouthUpperUpRight");
  const jaw = map.jawOpen ?? 0;
  const wide = avg(map, "eyeWideLeft", "eyeWideRight");
  const stretch = avg(map, "mouthStretchLeft", "mouthStretchRight");

  // 每类先算 0..1 的动作单元证据强度；系数来自 FACS 的常见组合，
  // 没做人群校准，所以下游只当弱线索。
  const raw = {
    happiness: 0.9 * smile + 0.2 * dimple + 0.15 * squint,
    sadness: 0.55 * innerUp + 0.5 * frown + 0.15 * lowerDown,
    anger: 0.7 * browDown + 0.35 * press + 0.25 * sneer + 0.15 * upperUp,
    surprise: 0.5 * jaw + 0.3 * wide + 0.35 * browUp,
    fear: 0.4 * wide + 0.35 * innerUp + 0.25 * stretch + 0.2 * jaw,
    disgust: 0.6 * sneer + 0.45 * upperUp + 0.15 * press,
    contempt: 0.8 * Math.abs(smileLeft - smileRight) + 0.1 * dimple,
  };
  // 静息脸不是“七类都很低、概率全零”，要有明确的中性先验。
  const peak = Math.max(...Object.values(raw));
  raw.neutral = clamp01(1 - 1.7 * peak);

  // 温度越低越果断；0.16 让 0.5 以上的证据能压过中性先验，
  // 又不会把 0.1 的噪声放大成 90%。
  const temperature = 0.16;
  const exps = {};
  let total = 0;
  for (const [label, score] of Object.entries(raw)) {
    const value = Math.exp(clamp01(score) / temperature);
    exps[label] = value;
    total += value;
  }
  return EMOTION_LABEL_IDS
    .map((label_id) => ({ label_id, score: exps[label_id] / total }))
    .sort((a, b) => b.score - a.score);
}

/**
 * 连续帧的节流 + EMA，并在同一结果里附带过程量。
 *
 * `classifier` 可注入（真实模型见 emotion-model.js）；默认规则版。
 * `baseline` 是 calibrate.js 采到的 52 维个人基线聚合（按区域均值），用于算强度。
 *
 * @returns {{t_ms:number, labels:object[], model_version:string, label_version?:string,
 *   regions?:object, asym?:object, intensity?:object, affect?:object,
 *   events?:object[], blink?:object, gaze?:object, head?:object,
 *   emission_status:string, consistency?:object}|null}
 */
export function createEmotionTracker({
  intervalMs = 250,
  stateIntervalMs = intervalMs,
  smooth = 0.35,
  minScore = 0.4,
  classifier = null,
  baseline = null,
  affect = true,
  events = true,
  consistency = true,
  /** 静息参考提供者：默认滚动静息（20 s p20）。接手“基线漂移”问题的人可注入自己的实现。 */
  restReferenceProvider = null,
  /** 只在标签变化/置信度跳变时发 model_result，避免 4 Hz 稳定刷屏 */
  onlyOnChange = true,
} = {}) {
  const active = classifier ?? {
    modelVersion: EMOTION_MODEL_VERSION,
    labelVersion: "blendshape-au",
    labelIds: EMOTION_LABEL_IDS,
    predict: ({ blendshapes }) => scoreEmotions(blendshapes),
  };
  const labelIds = active.labelIds ?? EMOTION_LABEL_IDS;
  const detector = events ? createEventDetector() : null;
  // 姿态手势（点头/摇头/歪头）与表情事件互不影响，各自维护生命周期
  const gestures = events ? createGestureDetector() : null;

  let smoothed = null;
  let lastEmit = -Infinity;
  let lastStateEmit = -Infinity;
  let lastLabel = null;
  let lastConfidence = 0;
  let lastEmission = "unknown";
  // 52 维个人基线（calibrate.js 产出）；没有它时强度用默认静息先验
  let baselineRegions = null;
  let baselineValues = null;
  // 效价/唤醒的短时平滑：单帧 blendshape 抖动不该让界面数字乱跳
  let smoothedAffect = null;
  // 滚动静息参考：长会话里一次性基线会漂移（实测 10 分钟后静息强度仍 ~0.09）
  const restHistory = [];
  // 事件在"本帧不发状态"时被算出来不能丢：先排队，等下一次输出带上
  let pendingEvents = [];

  // 0.28 的系数在 12 Hz 状态流下约 0.2–0.3 秒收敛：既不跟着单帧抖，也不拖慢反应。
  function smoothAffect(result) {
    if (!result) return null;
    const alpha = 0.28;
    if (!smoothedAffect) {
      smoothedAffect = { ...result };
      return smoothedAffect;
    }
    smoothedAffect = {
      ...result,
      valence: round3(smoothedAffect.valence + (result.valence - smoothedAffect.valence) * alpha),
      arousal: round3(smoothedAffect.arousal + (result.arousal - smoothedAffect.arousal) * alpha),
      confidence: round3(
        smoothedAffect.confidence + (result.confidence - smoothedAffect.confidence) * alpha,
      ),
    };
    return smoothedAffect;
  }

  /** 校准完成后注入基线；只保留在内存里（文档 §0.4 隐私约束） */
  function setBaseline(baseline) {
    baselineRegions = baseline?.regions ?? null;
    baselineValues = baseline?.values ?? null;
    smoothedAffect = null;
  }

  function reset() {
    smoothed = null;
    smoothedAffect = null;
    lastEmit = -Infinity;
    lastStateEmit = -Infinity;
    lastLabel = null;
    lastConfidence = 0;
    lastEmission = "unknown";
    detector?.reset();
    gestures?.reset();
    restHistory.length = 0;
    pendingEvents = [];
  }

  /**
   * 双速率输出：
   *   - 过程量（regions/asym/intensity/affect/events/blink/…）按 stateIntervalMs（默认 12 Hz）
   *   - 标签（model_result）按 intervalMs（默认 4 Hz），且 onlyOnChange 时只在变化时发
   *
   * @param {any} faceBlendshapes MediaPipe 的 Classifications[]
   * @param {number} t_ms
   * @param {string} quality
   * @param {{source?:any, box?:object, gaze?:object, head?:object}} [extras]
   */
  function update(faceBlendshapes, t_ms, quality = "good", extras = {}) {
    // 只有完全不可用（没脸/没数据）才不产出；low 仍要给过程量与证据，
    // 否则低光或轻微偏头会让页面录制与基线报告整段空白
    if (quality === "unavailable") return null;

    const map = blendshapeMap(faceBlendshapes);
    const hasMap = Object.keys(map).length > 0;
    // 规则版没有 blendshape 就等于没脸，直接不产出；注入的真实模型用像素推理，不依赖 map
    if (!classifier && !hasMap) return null;
    // 事件每帧都跑（事件需要连续帧才能定起止），输出按 stateIntervalMs 节流
    const fired = detector ? detector.update({ map, gaze: extras.gaze ?? null, head: extras.head ?? null, t_ms }) : [];
    // 调度器说这一帧丢手势（降级），就跳过手势分析；脸与表情不受影响
    const runGestures = gestures && extras.plan?.gesture !== false;
    const gestured = runGestures ? gestures.update({ head: extras.head ?? null, t_ms }) : [];

    const stateDue = t_ms - lastStateEmit >= stateIntervalMs;
    // 标签只在 good 质量下发（低光/偏头时不编情绪）
    const labelDue = quality === "good" && t_ms - lastEmit >= intervalMs;
    if (!stateDue && !labelDue) {
      // 这一帧不发状态，但已检测到的事件（尤其是 end）必须排队，否则状态机会卡住
      if (fired.length || gestured.length) pendingEvents.push(...fired, ...gestured);
      return null;
    }

    let sorted = null;
    let weak = true;
    if (labelDue) {
      const scores = active.predict({ blendshapes: faceBlendshapes, t_ms, quality, ...extras });
      // 分类器若返回 Promise（真实 ONNX 就是异步的），不能静默当作"没有结果"
      if (scores && typeof scores.then === "function") {
        throw new Error(
          "表情分类器返回了 Promise：当前 tracker 为同步路径，异步推理尚未接入（真实 ONNX 需先做异步改造）"
        );
      }
      if (Array.isArray(scores) && scores.length > 0) {
        const byId = new Map(scores.map((item) => [item.label_id, item.score]));
        smoothed = smoothed === null
          ? Object.fromEntries(byId)
          : Object.fromEntries(Array.from(byId, ([id, score]) => [
            id,
            smooth * (smoothed[id] ?? score) + (1 - smooth) * score,
          ]));
        sorted = labelIds
          .filter((id) => smoothed[id] !== undefined)
          .map((label_id) => ({ label_id, score: smoothed[label_id] }))
          .sort((a, b) => b.score - a.score);
        if (sorted.length === 0) sorted = null;
        else {
          const top = sorted[0];
          weak = top.label_id !== "neutral" && top.score < minScore;
        }
      }
      lastEmit = t_ms;
    }

    // 维护滚动静息参考（只存区域峰值，20 s 窗口）
    const regionsNow = regionStats(map);
    restHistory.push({ t: t_ms, regions: regionsNow });
    const restReference = restReferenceProvider
      ? restReferenceProvider({ history: restHistory, regions: regionsNow, now: t_ms })
      : rollingRestReference(restHistory, { windowMs: 20000, quantile: 0.2, now: t_ms });

    const affectResult = affect ? smoothAffect(estimateAffect(map, { baseline: baselineValues })) : null;
    // 注入了分类器但没有预测结果、也没有事件、连 blendshape 都没有 → 没有任何可报的东西
    if (!sorted && !fired.length && !hasMap) return null;
    const labels = sorted && !weak ? sorted.filter((item) => item.score >= 0.05).slice(0, 3) : [];
    const confidence = labels.length ? labels[0].score : 0;
    const emission = labels.length ? "ok" : "unknown";

    // 只在"标签变了 / 置信度跳变 / 太久没发"时真正推 model_result
    let emitModelResult = labels.length > 0;
    if (emitModelResult && onlyOnChange) {
      const changed = lastLabel === null
        || labels[0].label_id !== lastLabel
        || Math.abs(confidence - lastConfidence) >= 0.15
        || t_ms - (lastEmit - intervalMs) >= 2000;
      emitModelResult = changed;
    }
    if (emitModelResult) {
      lastLabel = labels[0].label_id;
      lastConfidence = confidence;
      lastEmission = "ok";
    }
    lastStateEmit = t_ms;

    return {
      t_ms,
      // 不给标签时保持空数组；调用方只在 emit_model_result 为 true 时才发 model_result
      labels,
      emit_model_result: emitModelResult,
      model_version: active.modelVersion,
      label_version: active.labelVersion ?? undefined,
      emission_status: labels.length ? "ok" : lastEmission === "ok" ? "ok" : emission,
      // FR1 的过程量
      regions: regionStats(map),
      // 52 维原值（FR1 要求"保留 52 维原值"）：录制回放、基线核对、答辩证据都靠它
      values: roundMap(map),
      asym: asymmetry(map),
      intensity: intensity(map, restReference ?? baseline?.regions ?? baselineRegions),
      blink: blinkStats(map),
      // FR2：动作直算的效价/唤醒 + 与标签的一致性（只报告矛盾，不互相修正）
      affect: affectResult
        ? {
          ...affectResult,
          source: affectResult.source ?? AFFECT_SOURCE,
          ...(consistency && !weak && sorted?.length
            ? { consistency: checkConsistency(affectResult, sorted, { minScore }) }
            : {}),
        }
        : undefined,
      events: (() => {
        const all = [...pendingEvents, ...fired, ...gestured];
        pendingEvents = [];
        return all.length ? all : undefined;
      })(),
      gaze: extras.gaze ?? undefined,
      head: extras.head ?? undefined,
    };
  }

  return { update, reset, setBaseline, classifier: active };
}