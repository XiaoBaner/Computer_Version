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

/**
 * 单帧 blendshape → 八类概率（已归一化，按分数降序）。
 * 纯函数，方便用固定动作单元做回归测试。
 */
export function scoreEmotions(faceBlendshapes, { baseline = null, neutralSlope = 1.7, temperature: temp = 0.16 } = {}) {
  const map = blendshapeMap(faceBlendshapes);
  if (Object.keys(map).length === 0) return [];

  // 按人基线：先减掉"这个人静息时的动作单元水平"，再算证据。
  // 否则常带轻微皱眉/抿嘴的人会被系统性地判成 sadness/anger。
  // baseline 是 calibrate.js 采到的 52 维中位数（没有时保持原样）。
  const adj = baseline
    ? Object.fromEntries(Object.entries(map).map(([key, value]) => [
      key, Math.max(0, value - (baseline[key] ?? 0)),
    ]))
    : map;

  const smileLeft = adj.mouthSmileLeft ?? 0;
  const smileRight = adj.mouthSmileRight ?? 0;
  const smile = (smileLeft + smileRight) / 2;
  const dimple = avg(adj, "mouthDimpleLeft", "mouthDimpleRight");
  const squint = avg(adj, "eyeSquintLeft", "eyeSquintRight",
    "cheekSquintLeft", "cheekSquintRight");
  const frown = avg(adj, "mouthFrownLeft", "mouthFrownRight");
  const lowerDown = avg(adj, "mouthLowerDownLeft", "mouthLowerDownRight");
  const innerUp = adj.browInnerUp ?? 0;
  const browDown = avg(adj, "browDownLeft", "browDownRight");
  const browUp = avg(adj, "browOuterUpLeft", "browOuterUpRight");
  const press = avg(adj, "mouthPressLeft", "mouthPressRight");
  const sneer = avg(adj, "noseSneerLeft", "noseSneerRight");
  const upperUp = avg(adj, "mouthUpperUpLeft", "mouthUpperUpRight");
  const jaw = adj.jawOpen ?? 0;
  const wide = avg(adj, "eyeWideLeft", "eyeWideRight");
  const stretch = avg(adj, "mouthStretchLeft", "mouthStretchRight");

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
  // neutralSlope 越大，中性先验越容易被证据压过。
  // 实测（真机 10 分钟）1.7 + 温度 0.16 会把 97.9% 的帧判成中性，
  // 连明显的笑也压不过它；所以把它做成可调参数并可实测对比。
  raw.neutral = clamp01(1 - neutralSlope * peak);

  // 温度越低越果断；0.16 让 0.5 以上的证据能压过中性先验，
  // 又不会把 0.1 的噪声放大成 90%。
  const temperature = temp;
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
  /** 异步分类器报错时的回调（默认静默丢弃，不打断帧循环） */
  onClassifierError = null,
  /** 异步标签回来得太晚（超过这个毫秒数）就不再用，避免贴旧标签 */
  lateMaxAgeMs = 400,
  /** top1 与 top2 的最小分差；低于它说明"两类差不多"，按未确定处理，不硬给标签 */
  top2Margin = 0,
  /** 同一个 top1 至少连续出现几帧才允许发出（时间窗，压住来回抖） */
  stableFrames = 1,
  /** 是否用个人基线做动作单元归一（默认开；关闭用于对比实验） */
  useBaseline = false,
  /** 两次有效观测的最大间隔；超过就把"稳定候选"清零，避免沿用十秒前的计数 */
  candidateResetMs = 1000,
  /** 中性先验斜率：越大越不容易被中性吞掉（默认 1.7；对照值 8.0 只能显式传，见 docs/neutral-bias-comparison.md） */
  neutralSlope = 1.7,
  /** softmax 温度：越低越果断（默认 0.16） */
  temperature = 0.16,
} = {}) {
  let baselineValues = null;
  // 非默认配置（中性斜率/基线/margin/时间窗）会改变输出分布；
  // 在 model_version 上加后缀，避免新旧 model_result 混在一起无法区分。
  const customCalibration =
    top2Margin !== 0 ||
    stableFrames !== 1 ||
    useBaseline ||
    neutralSlope !== 1.7 ||
    candidateResetMs !== 1000 ||
    temperature !== 0.16;
  const defaultModelVersion = customCalibration
    ? `${EMOTION_MODEL_VERSION}+calib`
    : EMOTION_MODEL_VERSION;
  // 注入 classifier 时也要标明“非默认校准”，否则新旧 model_result 无法区分
  const active = classifier
    ? (customCalibration
      ? Object.assign({}, classifier, {
        modelVersion: `${classifier.modelVersion ?? "classifier"}+calib`,
      })
      : classifier)
    : {
    modelVersion: defaultModelVersion,
    labelVersion: "blendshape-au",
    labelIds: EMOTION_LABEL_IDS,
    predict: ({ blendshapes }) => scoreEmotions(blendshapes, {
      baseline: useBaseline ? baselineValues : null,
      neutralSlope,
      temperature,
    }),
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
  // 滚动静息参考：长会话里一次性基线会漂移（实测 10 分钟后静息强度仍 ~0.09）
  const restHistory = [];
  // 事件在"本帧不发状态"时被算出来不能丢：先排队，等下一次输出带上
  let pendingEvents = [];
  // 异步推理：请求在途时记下时间戳；回来后先存 lateLabels，下一帧再落库
  let pendingRequest = null;
  let lateLabels = null;
  // 时间窗：同一个 top1 连续出现多少帧（压住来回抖）
  let stableTop = null;
  let stableCount = 0;
  // 上一次 update 的时间（任何质量都算），用于判断"观测间隔是否超限"
  let lastSeenAt = null;


  /** 把分类器输出（数组或 Promise 的结果）换算成排序后的标签；顺带更新 EMA 平滑 */
  function scoresToSorted(scores) {
    if (!Array.isArray(scores) || scores.length === 0) return null;
    const byId = new Map(scores.map((item) => [item.label_id, item.score]));
    smoothed = smoothed === null
      ? Object.fromEntries(byId)
      : Object.fromEntries(Array.from(byId, ([id, score]) => [
        id,
        smooth * (smoothed[id] ?? score) + (1 - smooth) * score,
      ]));
    const sorted = labelIds
      .filter((id) => smoothed[id] !== undefined)
      .map((label_id) => ({ label_id, score: smoothed[label_id] }))
      .sort((a, b) => b.score - a.score);
    if (sorted.length === 0) return null;
    const top = sorted[0];
    const gap = sorted.length > 1 ? top.score - sorted[1].score : 1;
    // 弱标签有两种：证据本身不够（score < minScore），或两类几乎并列（gap < margin）
    const weakByScore = top.label_id !== "neutral" && top.score < minScore;
    const weakByGap = top.label_id !== "neutral" && gap < top2Margin;
    const weak = weakByScore || weakByGap;
    return { sorted, weak, gap };
  }

  /** 校准完成后注入基线；只保留在内存里（文档 §0.4 隐私约束） */
  function setBaseline(baseline) {
    baselineRegions = baseline?.regions ?? null;
    baselineValues = baseline?.values ?? null;
  }

  function reset() {
    smoothed = null;
    lastEmit = -Infinity;
    lastStateEmit = -Infinity;
    lastLabel = null;
    lastConfidence = 0;
    lastEmission = "unknown";
    detector?.reset();
    gestures?.reset();
    restHistory.length = 0;
    pendingEvents = [];
    pendingRequest = null;
    lateLabels = null;
    stableTop = null;
    stableCount = 0;
    lastSeenAt = null;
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
    // 断帧/失联：如果距离上次 update 太久（例如关镜 10 秒后重新出现），
    // 之前累计的"稳定候选"不能沿用，否则恢复第一帧就会被当成第二帧直接发标签。
    const gap = lastSeenAt === null ? Infinity : t_ms - lastSeenAt;
    lastSeenAt = t_ms;
    if (gap > candidateResetMs) {
      stableTop = null;
      stableCount = 0;
    }

    // 只有完全不可用（没脸/没数据）才不产出；low 仍要给过程量与证据，
    // 否则低光或轻微偏头会让页面录制与基线报告整段空白
    if (quality === "unavailable") {
      // 失去有效观测：候选清零，恢复后从第一帧重新累计
      stableTop = null;
      stableCount = 0;
      return null;
    }
    if (quality === "low") {
      // 低质可能持续很久；不能把 low 之前的稳定候选带到恢复后的第一帧
      stableTop = null;
      stableCount = 0;
    }

    const map = blendshapeMap(faceBlendshapes);
    const hasMap = Object.keys(map).length > 0;
    // 规则版没有 blendshape 就等于没脸，直接不产出；注入的真实模型用像素推理，不依赖 map
    if (!classifier && !hasMap) return null;
    // 事件每帧都跑（事件需要连续帧才能定起止），输出按 stateIntervalMs 节流
    const fired = detector ? detector.update({ map, gaze: extras.gaze ?? null, head: extras.head ?? null, t_ms }) : [];
    // 调度器说这一帧丢手势（降级），就跳过手势分析；脸与表情不受影响
    const runGestures = gestures && extras.plan?.gesture !== false;
    const gestured = runGestures ? gestures.update({ head: extras.head ?? null, t_ms }) : [];

    // 异步标签已到达时，这一帧必须输出，否则会把结果压到下一个 83 ms 之外
    const stateDue = lateLabels !== null || t_ms - lastStateEmit >= stateIntervalMs;
    // 标签只在 good 质量下发（低光/偏头时不编情绪）
    const labelDue = quality === "good" && t_ms - lastEmit >= intervalMs;
    if (!stateDue && !labelDue) {
      // 这一帧不发状态，但已检测到的事件（尤其是 end）必须排队，否则状态机会卡住
      if (fired.length || gestured.length) pendingEvents.push(...fired, ...gestured);
      return null;
    }

    let sorted = null;
    let weak = true;
    /** 供时间窗判断：本次算出的原始 top1（未经稳定性过滤） */
    let candidateTop = null;
    if (lateLabels) {
      // 异步结果回来了：只要不过期就用它（这时不再重复请求）
      if (t_ms - lateLabels.t_ms <= lateMaxAgeMs) {
        sorted = lateLabels.sorted;
        weak = lateLabels.weak;
        candidateTop = sorted?.[0]?.label_id ?? null;
      }
      lateLabels = null;
    } else if (labelDue) {
      // 已有异步请求在途：不要每帧再发一次（否则慢推理会堆积请求）
      const scores = pendingRequest ? null : active.predict({ blendshapes: faceBlendshapes, t_ms, quality, ...extras });
      if (scores && typeof scores.then === "function") {
        // 真实 ONNX 的 run() 是异步的：记下请求时间，结果回来后存进 lateLabels，
        // 由下一次 update 落库（帧循环不阻塞，过程量照常 12 Hz 输出）。
        const requestT = t_ms;
        pendingRequest = { t_ms: requestT };
        Promise.resolve(scores)
          .then((resolved) => {
            if (!pendingRequest || pendingRequest.t_ms !== requestT) return; // 已被更新的请求取代
            pendingRequest = null;
            const computed = scoresToSorted(resolved);
            if (computed) lateLabels = { t_ms: requestT, ...computed };
          })
          .catch((error) => {
            pendingRequest = null;
            if (typeof onClassifierError === "function") onClassifierError(error);
          });
      } else {
        const computed = scoresToSorted(scores);
        if (computed) {
          sorted = computed.sorted;
          weak = computed.weak;
          candidateTop = computed.sorted?.[0]?.label_id ?? null;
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

    // 时间窗：同一个 top1 连续 stableFrames 帧后才允许作为结论；否则按未确定处理。
    // 只作用于"要发标签"的路径（candidateTop 非空），事件与过程量不受影响。
    if (candidateTop) {
      if (candidateTop === stableTop) stableCount += 1;
      else {
        stableTop = candidateTop;
        stableCount = 1;
      }
      // 第一条标签不延迟（用户需要尽快看到反馈）；只有"改标签"才要求连续稳定，
      // 避免 A→B→A 的来回抖。
      const isFirstLabel = lastLabel === null;
      const changing = candidateTop !== lastLabel;
      if (!isFirstLabel && changing && stableCount < Math.max(1, stableFrames)) {
        sorted = null;
        weak = true;
      }
    }

    const affectResult = affect ? estimateAffect(map) : null;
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