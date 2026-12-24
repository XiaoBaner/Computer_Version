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

import { blendshapeMap, clamp01, gazeFromBlendshapes, mouthActivity } from "./signals.js";
import { asymmetry, blinkStats, intensity, regionStats } from "./emotion/features.js";
import { rollingRestReference } from "./emotion/rest.js";
import { AFFECT_SOURCE, checkConsistency, estimateAffect } from "./emotion/affect.js";
import { createEventDetector } from "./emotion/events.js";
import { createGestureDetector } from "./emotion/gestures.js";
import { createTemporalEvidence } from "./emotion/temporal.js";

export const EMOTION_MODEL_VERSION = "blendshape-au-v1";
export const EMOTION_LABEL_IDS = [
  "neutral", "happiness", "surprise", "sadness",
  "anger", "disgust", "fear", "contempt",
];

const round3Field = (value) => Math.round(value * 1000) / 1000;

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
export function scoreEmotions(faceBlendshapes, temporalEvidence = null) {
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
  // 时序证据只给“已确认的候选”加分；boost 由 temporal.js 按面积/协同/持续计算
  for (const [id, signal] of Object.entries(temporalEvidence ?? {})) {
    if (Object.hasOwn(raw, id) && Number.isFinite(signal?.boost)) raw[id] += signal.boost;
  }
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
/** 讲话干扰：只调整送进分类器的 jawOpen，事件与嘴部活动仍用原始值 */
function applySpeechPolicy(blendshapes, policy) {
  if (!blendshapes || !policy || policy === "off") return blendshapes;
  const factor = policy === "mask" ? 0 : policy === "downweight" ? 0.3 : 1;
  if (factor === 1) return blendshapes;
  return blendshapes.map((group) => ({
    ...group,
    categories: (group.categories ?? []).map((item) => (
      item.categoryName === "jawOpen" ? { ...item, score: item.score * factor } : item
    )),
  }));
}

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
  /** 排队事件的最大滞留时间：超过就丢弃，不把几秒前的事件当现在 */
  pendingMaxAgeMs = 400,
  /** 质量心跳间隔（毫秒）：低质持续时按 1 Hz 报一次 quality+原因 */
  qualityHeartbeatMs = 1000,
  /** 标签心跳：即使标签没变，也至少每这么久重报一次（服务端 1.5 s 有效期需要续报） */
  labelHeartbeatMs = 1000,
  /** 时序证据（郭子毅）：只认布尔 true；默认 false */
  temporal = false,
  /** 讲话时的口部策略：off（默认）/ mask（屏蔽 jawOpen）/ downweight（降权） */
  speechPolicy = "off",
} = {}) {
  const dynamics = !classifier && temporal === true ? createTemporalEvidence(baseline) : null;
  const active = classifier ?? {
    modelVersion: dynamics ? "blendshape-temporal-v2" : EMOTION_MODEL_VERSION,
    labelVersion: "blendshape-au",
    labelIds: EMOTION_LABEL_IDS,
    predict: ({ blendshapes, temporalEvidence }) => scoreEmotions(blendshapes, temporalEvidence),
  };
  const labelIds = active.labelIds ?? EMOTION_LABEL_IDS;
  const detector = events ? createEventDetector() : null;
  // 姿态手势（点头/摇头/歪头）与表情事件互不影响，各自维护生命周期
  const gestures = events ? createGestureDetector() : null;

  let smoothed = null;
  let lastEmit = -Infinity;
  let lastStateEmit = -Infinity;
  let lastLabel = null;
  let lastLabelAt = null;
  let lastConfidence = 0;
  let lastEmission = "unknown";
  // 52 维个人基线（calibrate.js 产出）；没有它时强度用默认静息先验
  let baselineRegions = null;
  // 滚动静息参考：长会话里一次性基线会漂移（实测 10 分钟后静息强度仍 ~0.09）
  const restHistory = [];
  // 事件在"本帧不发状态"时被算出来不能丢：先排队，等下一次输出带上
  let pendingEvents = [];
  let completed = [];
  // 异步推理：请求在途时记下时间戳；回来后先存 lateLabels，下一帧再落库
  let pendingRequest = null;
  let lateLabels = null;

  // P0-3 结构化字段的时序累计（只留计数与时间戳，不留坐标/帧）
  let mouthActiveAt = null;
  let lastBlinkAt = null;
  const blinkTimes = []; // 最近 60 s 的眨眼时刻（固定上限，超出即 shift）
  let gazeOffSince = null;
  let gazeOffMs = 0;
  // P0-4：质量心跳
  let lastQuality = null;
  let lastQualityAt = -Infinity;
  let lastQualityReasons = [];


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
    const weak = (dynamics || top.label_id !== "neutral") && top.score < minScore;
    return { sorted, weak };
  }

  /** 校准完成后注入基线；只保留在内存里（文档 §0.4 隐私约束） */
  function setBaseline(baseline) {
    dynamics?.calibrate(baseline);
    if (dynamics) clearTemporalOutput();
    baselineRegions = baseline?.regions ?? null;
  }

  function clearTemporalOutput() {
    completed = [];
    smoothed = null;
    lastLabel = null;
    lastLabelAt = null;
    lastEmission = "unknown";
    lastEmit = -Infinity;
  }

  function reset() {
    completed = [];
    dynamics?.reset();
    smoothed = null;
    lastEmit = -Infinity;
    lastStateEmit = -Infinity;
    lastLabel = null;
    lastLabelAt = null;
    lastConfidence = 0;
    lastEmission = "unknown";
    detector?.reset();
    gestures?.reset();
    restHistory.length = 0;
    pendingEvents = [];
    pendingRequest = null;
    lateLabels = null;
    mouthActiveAt = null;
    lastBlinkAt = null;
    blinkTimes.length = 0;
    gazeOffSince = null;
    gazeOffMs = 0;
    lastQuality = null;
    lastQualityAt = -Infinity;
    lastQualityReasons = [];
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
    // ---- P0-4：质量心跳与低质收尾 ----
    // 质量变差（low/unavailable）时，不能把进行中的事件挂在 ACTIVE 状态：
    // 强制按 phase=end + reason=quality_lost 收尾，并复位手势。
    if (quality !== "good") {
      dynamics?.reset();
      if (dynamics) clearTemporalOutput();
      const flushed = detector ? detector.flush(t_ms, "quality_lost") : [];
      gestures?.reset();
      for (const event of flushed) pendingEvents.push({ ...event, _queuedAt: t_ms });
    }

    if (quality === "unavailable") {
      // 关镜/丢脸：作废在途与迟到的异步结果，避免旧证据在恢复后驱动新状态
      pendingRequest = null;
      lateLabels = null;
      // 进行中的动作事件已在上面按 quality_lost 收尾；必须把收尾事件带出去，
      // 否则撤回/关镜后 start 永远等不到 end（无未闭合活动事件）。
      // 不带标签/过程量：unavailable 帧仍不产情绪结论。
      const events = pendingEvents
        .filter((event) => t_ms - (event._queuedAt ?? t_ms) <= pendingMaxAgeMs)
        .map(({ _queuedAt, ...event }) => event);
      pendingEvents = [];
      if (!events.length) return null;
      lastStateEmit = t_ms;
      return {
        t_ms,
        labels: [],
        top_label: null,
        top_score: null,
        weak: true,
        emit_model_result: false,
        model_version: active.modelVersion,
        label_version: active.labelVersion ?? undefined,
        emission_status: lastEmission === "ok" ? "ok" : "unknown",
        events,
        gaze: null,
        head: null,
        quality_heartbeat: {
          quality,
          reasons: extras.qualityReasons ?? lastQualityReasons,
          at: Math.round(t_ms),
        },
      };
    }

    const map = blendshapeMap(faceBlendshapes);
    const hasMap = Object.keys(map).length > 0;
    // 规则版没有 blendshape 就等于没脸，直接不产出；注入的真实模型用像素推理，不依赖 map
    if (!classifier && !hasMap) {
      if (dynamics) { dynamics.reset(); clearTemporalOutput(); }
      return null;
    }

    // 静息参考要先算：事件检测（抬眉相对基线）与时序模块都要用
    const regionsNow = regionStats(map);
    restHistory.push({ t: t_ms, regions: regionsNow });
    const restReference = restReferenceProvider
      ? restReferenceProvider({ history: restHistory, regions: regionsNow, now: t_ms })
      : rollingRestReference(restHistory, { windowMs: 20000, quantile: 0.2, now: t_ms });

    // 事件每帧都跑（事件需要连续帧才能定起止），输出按 stateIntervalMs 节流
    // 用“计算后的 gaze”（含 on_screen/source），而不是原始 extras.gaze：
    // 原始虹膜值可能饱和，直接喂给事件检测会一直报 gaze_aversion。
    const fired = detector
      ? detector.update({
          map,
          // 只有 iris 来源的 gaze 才参与 gaze_aversion；blendshape 回退当前饱和不可用
          gaze: extras.gaze && extras.gaze.source === "iris" ? extras.gaze : null,
          head: extras.head ?? null,
          t_ms,
          gazeSource: extras.gaze?.source ?? null,
          browBaseline: 0,
        })
      : [];
    // 讲话时按策略调整口部输入（只影响分类，不影响事件/嘴部活动）
    const speaking = extras.speaking === true;
    const scoringInput = speaking ? applySpeechPolicy(faceBlendshapes, speechPolicy) : faceBlendshapes;
    // 内部时序证据：接 PR43 的 onset/apex/offset + 协同；LK 残差从 extras.lk 传入
    const motion = quality === "good" && dynamics
      ? dynamics.update(map, t_ms, speaking, extras.lk ?? null)
      : null;
    if (motion?.discontinuity) clearTemporalOutput();
    if (motion) completed.push(...motion.completed);

    // 调度器说这一帧丢手势（降级），就跳过手势分析；脸与表情不受影响
    const runGestures = gestures && extras.plan?.gesture !== false;
    const gestured = runGestures ? gestures.update({ head: extras.head ?? null, t_ms }) : [];

    // 异步标签已到达时，这一帧必须输出，否则会把结果压到下一个 83 ms 之外
    const stateDue = lateLabels !== null || t_ms - lastStateEmit >= stateIntervalMs;
    // 标签只在 good 质量下发（低光/偏头时不编情绪）
    const labelDue = quality === "good" && t_ms - lastEmit >= intervalMs;
    if (!stateDue && !labelDue) {
      // 这一帧不发状态，但已检测到的事件（尤其是 end）必须排队，否则状态机会卡住
      if (fired.length || gestured.length) {
        for (const event of [...fired, ...gestured]) pendingEvents.push({ ...event, _queuedAt: t_ms });
      }
      return null;
    }

    let sorted = null;
    let weak = true;
    let originMeta = null;
    if (lateLabels) {
      // 异步结果回来了：只要不过期就用它（这时不再重复请求）
      if (t_ms - lateLabels.t_ms <= lateMaxAgeMs) {
        sorted = lateLabels.sorted;
        weak = lateLabels.weak;
        originMeta = {
          frameSeq: lateLabels.frameSeq,
          cameraEpoch: lateLabels.cameraEpoch,
        };
      }
      lateLabels = null;
    } else if (labelDue) {
      // 已有异步请求在途：不要每帧再发一次（否则慢推理会堆积请求）
      const scores = pendingRequest ? null : active.predict({
      blendshapes: scoringInput,
      t_ms,
      quality,
      ...extras,
      ...(motion ? { temporalEvidence: motion.evidence } : {}),
    });
      if (scores && typeof scores.then === "function") {
        // 真实 ONNX 的 run() 是异步的：记下请求时间与原始帧标识，结果回来后存进 lateLabels，
        // 由下一次 update 落库（帧循环不阻塞，过程量照常 12 Hz 输出）。
        const requestT = t_ms;
        pendingRequest = {
          t_ms: requestT,
          frameSeq: extras.frameSeq,
          cameraEpoch: extras.cameraEpoch,
        };
        Promise.resolve(scores)
          .then((resolved) => {
            if (!pendingRequest || pendingRequest.t_ms !== requestT) return; // 已被更新的请求取代
            const requestMeta = pendingRequest;
            pendingRequest = null;
            const computed = scoresToSorted(fuseClipLK(resolved, quality === "good" && extras.lkClip, requestT));
            if (computed) {
              lateLabels = {
                t_ms: requestT,
                frameSeq: requestMeta.frameSeq,
                cameraEpoch: requestMeta.cameraEpoch,
                ...computed,
              };
            }
          })
          .catch((error) => {
            pendingRequest = null;
            if (typeof onClassifierError === "function") onClassifierError(error);
          });
      } else {
        const computed = scoresToSorted(fuseClipLK(scores, quality === "good" && extras.lkClip, t_ms));
        if (computed) {
          sorted = computed.sorted;
          weak = computed.weak;
        }
      }
      lastEmit = t_ms;
    }

    // ---- P0-3：gaze / head / mouth / blink 结构化字段 ----
    // 只输出摘要型字段（是否在屏、累计离屏时长、嘴部活动与静默时长、眨眼频率），
    // 不输出虹膜/关键点坐标；没有虹膜数据时 gaze 为 null，不编造。
    // 优先用虹膜算出的 gaze；它饱和/缺失时退回 blendshape 的 eyeLook*
    let gazeSource = extras.gaze ?? null;
    if (!gazeSource) gazeSource = gazeFromBlendshapes(map);
    const gazeX = gazeSource?.gazeX;
    let gaze = null;
    if (Number.isFinite(gazeX)) {
      const onScreen = Math.abs(gazeX) <= 0.35;
      if (onScreen) {
        gazeOffSince = null;
        gazeOffMs = 0;
      } else if (gazeOffSince === null) {
        gazeOffSince = t_ms;
      }
      if (gazeOffSince !== null) gazeOffMs = t_ms - gazeOffSince;
      gaze = {
        gazeX,
        gazeY: Number.isFinite(gazeSource?.gazeY) ? gazeSource.gazeY : null,
        source: gazeSource?.source ?? null,
        on_screen: onScreen,
        off_ms: Math.round(gazeOffMs),
      };
    }

    const head = extras.head
      ? { yaw: extras.head.yaw ?? 0, pitch: extras.head.pitch ?? 0, roll: extras.head.roll ?? 0 }
      : null;

    const mouthLevel = clamp01(mouthActivity(map));
    const mouthActiveNow = mouthLevel >= 0.09; // 与 signals 的 mouthOn 保持一致
    if (mouthActiveNow) mouthActiveAt = t_ms;
    const mouth = {
      active: mouthActiveNow,
      // 嘴部"闭合比例"：活动越低越接近 1（只作弱线索，不做表情结论）
      closed_ratio: round3Field(clamp01(1 - mouthLevel)),
      silent_ms: mouthActiveAt === null ? Math.round(t_ms) : Math.round(t_ms - mouthActiveAt),
    };

    const blinkNow = blinkStats(map);
    if (blinkNow.level >= 0.5 && (lastBlinkAt === null || t_ms - lastBlinkAt > 150)) {
      lastBlinkAt = t_ms;
      blinkTimes.push(t_ms);
    }
    while (blinkTimes.length && t_ms - blinkTimes[0] > 60000) blinkTimes.shift();
    const blink = {
      ...blinkNow,
      // 最近 60 s 的眨眼次数（≈ 次/分钟）
      rate: blinkTimes.length,
      last_ms: lastBlinkAt === null ? null : Math.round(lastBlinkAt),
    };

    // 质量心跳：质量变化或每 qualityHeartbeatMs 报一次（供页面/服务端判断"还在不在看"）
    const qualityChanged = quality !== lastQuality;
    if (qualityChanged || t_ms - lastQualityAt >= qualityHeartbeatMs) {
      lastQuality = quality;
      lastQualityAt = t_ms;
      lastQualityReasons = extras.qualityReasons ?? lastQualityReasons;
    }
    const qualityHeartbeat = {
      quality,
      reasons: lastQualityReasons,
      at: Math.round(lastQualityAt),
    };

    const affectResult = affect ? estimateAffect(map) : null;
    // 低质量帧的动作直算不能当成强证据：置信上限压到 0.4（unavailable 已提前返回）
    if (affectResult && quality !== "good") {
      affectResult.confidence = Math.min(affectResult.confidence, 0.4);
    }
    // 注入了分类器但没有预测结果、也没有事件、连 blendshape 都没有 → 没有任何可报的东西
    if (!sorted && !fired.length && !hasMap) return null;
    const labels = sorted && !weak ? sorted.filter((item) => item.score >= 0.05).slice(0, 3) : [];
    const confidence = labels.length ? labels[0].score : 0;
    const emission = labels.length ? "ok" : "unknown";

    // 只在"标签变了 / 置信度跳变 / 太久没发"时真正推 model_result
    if (dynamics && sorted && weak) { lastEmission = "unknown"; lastLabel = null; }
    let emitModelResult = labels.length > 0;
    if (emitModelResult && onlyOnChange) {
      // 标签没变也要续报：服务端把超过 1.5 s 的观察当作过期，
      // 只发"变化"会让稳定输入在服务端看起来像断流。
      const heartbeat = lastLabelAt !== null && t_ms - lastLabelAt >= labelHeartbeatMs;
      const changed = lastLabel === null
        || labels[0].label_id !== lastLabel
        || Math.abs(confidence - lastConfidence) >= 0.15
        || heartbeat;
      emitModelResult = changed;
    }
    if (emitModelResult) {
      lastLabel = labels[0].label_id;
      lastLabelAt = t_ms;
      lastConfidence = confidence;
      lastEmission = "ok";
    }
    lastStateEmit = t_ms;

    return {
      t_ms,
      // 不给标签时保持空数组；调用方只在 emit_model_result 为 true 时才发 model_result
      labels,
      // 顶层候选即使低于阈值也报出来，界面可以显示“低于阈值”而不是空白
      top_label: sorted?.[0]?.label_id ?? null,
      top_score: sorted?.[0]?.score ?? null,
      weak: Boolean(weak),
      emit_model_result: emitModelResult,
      model_version: active.modelVersion,
      label_version: active.labelVersion ?? undefined,
      emission_status: labels.length ? "ok" : lastEmission === "ok" ? "ok" : emission,
      // FR1 的过程量
      regions: regionsNow,
      // 52 维原值（FR1 要求"保留 52 维原值"）：录制回放、基线核对、答辩证据都靠它
      values: roundMap(map),
      asym: asymmetry(map),
      intensity: intensity(map, restReference ?? baseline?.regions ?? baselineRegions),
      blink,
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
        const queued = pendingEvents
          .filter((event) => t_ms - (event._queuedAt ?? t_ms) <= pendingMaxAgeMs)
          .map(({ _queuedAt, ...event }) => event);
        const fresh = [...fired, ...gestured].map((event) => event);
        pendingEvents = [];
        const all = [...queued, ...fresh];
        return all.length ? all : undefined;
      })(),
      // 内存态用 null 表示"本次没有可用数据"；组帧时 null 会被跳过（见 emit.js）
      gaze,
      head,
      mouth,
      quality_heartbeat: qualityHeartbeat,
      // 异步标签的原始帧世代/帧序：主线程/Worker 用它组装 model_result 的迟到校验
      ...(originMeta && originMeta.frameSeq !== undefined ? { origin_frame_seq: originMeta.frameSeq } : {}),
      ...(originMeta && originMeta.cameraEpoch !== undefined ? { origin_camera_epoch: originMeta.cameraEpoch } : {}),
      ...(motion ? { temporal: motion.evidence, temporal_events: completed.splice(0) } : {}),
    };
  }

  /** 校准结束/会话重置后调用：强制下一次标签机会立即对外发，不等"变化" */
  function forceNextLabel() {
    lastLabel = null;
    lastLabelAt = null;
    lastEmit = -Infinity;
  }

  return { update, reset, setBaseline, forceNextLabel, classifier: active };
}

// Frozen CREMA-D six-class branch. Both scores must refer to the same clip.
export function fuseClipLK(scores, clip, time) {
  if (!clip || clip.t_ms !== time || !(clip.coverage >= .6 && clip.coverage <= 1)
      || !Array.isArray(scores) || scores.length !== 6 || !clip.probs) return scores;
  const ids = new Set(scores.map(x => x.label_id));
  if (!["neutral","happiness","sadness","anger","disgust","fear"].every(k => ids.has(k))) return scores;
  const valid = a => a.every(v => Number.isFinite(v) && v >= 0 && v <= 1)
    && Math.abs(a.reduce((s,v)=>s+v,0)-1)<.001;
  const flow = scores.map(x=>clip.probs[x.label_id]);
  if (!valid(flow) || !valid(scores.map(x=>x.score))) return scores;
  return scores.map((x,i)=>({...x,score:.7*x.score+.3*flow[i]}));
}