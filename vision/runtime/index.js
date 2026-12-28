/**
 * 浏览器侧入口（docs/weekend-modules.md §5）：
 *
 *   startVision(videoElement, onObservation) -> Promise<stop>
 *
 * 约定：
 *   - 摄像头轨道由页面持有并已获准，这里只读 videoElement，不开摄像头、不释放轨道。
 *   - onObservation 收到 {t_ms, event, quality, confidence}；协议头与 seq 由传输层补。
 *   - stop() 停止观察并释放视觉窗口（FaceLandmarker / Worker / 缓存画布），不触碰摄像头轨道。
 *   - 视觉只保留最新有效窗口，不攒历史帧。
 *
 * 两种运行方式：
 *   useWorker: true  —— 推理在 Web Worker 里（docs/demo-development-baseline.md §1.1 的要求）
 *   useWorker: false —— 主线程推理，调试时看堆栈方便
 * 两条路径共用 runtime/pipeline.js，事件完全相同。
 */

import { createPipeline, isFrameAdmitted } from "./pipeline.js";
import { eyeGaze, faceBox, headPose } from "./signals.js";
import { createBudgetGovernor, createFrameScheduler } from "./scheduler.js";
import { createEmotionTracker } from "./emotion.js";
import { createLiveLKBridge, reportLiveLK } from "./live-lk-adapter.js";
import { createSessionWindow } from "./aggregate.js";
import { createVisionStateReporter } from "./aggregate-sample.js";
import {
  DEFAULT_LOCAL_MODELS_ROOT,
  VisionModelMissingError,
  localAssetPaths,
  probeLocalAssets,
  resolveLocalAsset,
  toVisionModelMissingError,
} from "./local-assets.js";
// 版本号模块由构建脚本生成；缺失时降级为 "dev"，不能因为它 404 就让整页脚本挂掉
let WORKER_VERSION = "dev";
try {
  ({ WORKER_VERSION } = await import("./worker.version.js"));
} catch {
  // 静默降级：缓存破不了但功能可用
}

export const DEFAULT_OPTIONS = {
  /** 本地视觉资源（同源清单内；禁止隐式回退 CDN） */
  moduleUrl: "/vision/runtime/models/vendor/vision_bundle.mjs",
  wasmRoot: "/vision/runtime/models/wasm",
  /** face_landmarker.task；也可传 Uint8Array 由页面内联加载 */
  modelUrl: "/vision/runtime/models/face_landmarker.task",
  modelBuffer: null,
  /** "GPU" 在核显上不一定更快，展示机实测后再定 */
  delegate: "GPU",
  /** 目标帧率：baseline 要求 10–15 FPS */
  fps: 12,
  numFaces: 1,
  /** 亮度采样用的极小画布尺寸 */
  probeSize: 32,
  /** 相机代次（重开/撤权/断线/换设备由 devices 递增；旧代次的迟到结果不落地） */
  cameraEpoch: 0,
  /** 推理放 Worker（基线 §1.1 的要求）。
   *  worker 是 classic 脚本（worker.classic.js，由 tools/build_worker.mjs 生成），
   *  因为 MediaPipe 用 importScripts 载 wasm。起不来时会自动回退主线程。 */
  useWorker: true,
  /** Worker 里用 importScripts 载 UMD 版 tasks-vision；本地模式只允许本地清单文件 */
  umdUrlLocal: "/vision/runtime/models/vendor/vision_bundle.js",
  /** 本地模式恒为 null；仅 localOnly:false 的测试/调试可显式提供远端回退 */
  umdUrlRemote: null,
  /** true（默认）：脚本/WASM/权重只能来自同源本地资源清单，拒绝外域和 CDN 回退 */
  localOnly: true,
  /** Worker/主线程初始化超时（毫秒）；超时终止并释放资源 */
  initTimeoutMs: 5000,
  /** 调试回调，收到每一帧的原始信号；只在主线程模式下可用 */
  onFrame: null,
  thresholds: undefined,
  /** 会话时钟。页面应传入与会话同源的时钟，保证与 input.audio 的 t_ms 可比 */
  now: () => performance.now(),
  /** false（默认）：t_ms = now()，即页面单调时钟，与页面自己发的事件同源；
   *  true：t_ms 从 startVision 起算。陈跃权的页面用 performance.now()，所以用默认值即可对齐。 */
  relativeTime: false,
  /** Worker 自身报错时的回调（例如模型加载失败） */
  onError: null,
  /** 异步表情分类器报错时的回调；不传则回退到 onError（见 createEmotionFromConfig） */
  onClassifierError: null,
  /** 非错误的"配置被自动调整"通知（例如注入了分类器、自动从 Worker 切到主线程） */
  onNotice: null,
  /** 加载阶段回调 (name, ms, totalMs)，用于定位"加载很久"到底卡在哪一步 */
  onStage: null,
  /** M4：每帧的判据快照回调 (debug, observation)，给页面的调试面板用 */
  onDebug: null,
  /** M2：加载期校准时长（毫秒）。0 表示关闭；基线要求 1–2 秒 */
  calibrateMs: 1500,
  /** M2：校准完成回调，收到可见性/取景/侧脸/光照与建议 */
  onCalibration: null,
  /** 条件漂移（光照/姿态/取景）触发重采时的回调，参数是原因数组 */
  onCalibrationStale: null,
  /** 漂移判定阈值与连续帧数（默认 |Δ亮度|>35、|Δyaw|>0.3、脸占比掉一半，连续 5 帧） */
  driftThresholds: undefined,
  driftFrames: 5,
  /** 每秒回调一次 {fps, processed, errors, elapsedMs}，用于记录实测帧率 */
  onStats: null,
  /** 统计上报间隔（毫秒） */
  statsIntervalMs: 1000,
  /** 八类表情输出（MediaPipe blendshape → 规则分类，model_version=blendshape-au-v1）。
   *  真权重交付前先用它把 model_result 链路跑通；关掉可完全回到行为判据。 */
  emotion: true,
  /** 表情结果上限 4 Hz，避免 model_result 挤掉行为事件 */
  emotionIntervalMs: 250,
  /** 过程量（区域/效价/事件）的输出频率：默认 12 Hz，落在 FR1 的 12–15 Hz 内 */
  emotionStateIntervalMs: 83,
  /** 非中性标签低于该概率就不发，避免噪声被当成情绪 */
  emotionMinScore: 0.4,
  /** 时序证据（郭子毅）：布尔 true 开启；默认 false，不改变默认行为。主线程与 Worker 都支持 */
  emotionTemporal: false,
  /** 本地光流诊断；传入回调才启用，断流时传 null。不会写入 observation。 */
  onLiveLK: null,
  /** 可注入的表情分类器（见 emotion-model.js）。null = 规则版。
   *  真实模型依赖 ESM 运行时，只能跑主线程（useWorker:false）。 */
  emotionClassifier: null,
  /** 讲话时口部策略：off / mask / downweight（主线程与 Worker 帧消息同源） */
  emotionSpeechPolicy: "off",
  /** 当前是否在播报语音：布尔或返回布尔的函数；主线程与 Worker 取同一帧同源值 */
  speaking: false,
  /** 弱证据（emission_status=unknown）时的回调：不进 model_result，但可给调试面板/日志 */
  onEmotion: null,
  /** 会话级聚合摘要回调（12 s 口径）；传入即启用，主线程与 Worker 同一条聚合逻辑 */
  onVisionState: null,
  /** 聚合摘要节流间隔（毫秒）：主线程与 Worker 共用同一默认值 */
  visionStateIntervalMs: 1000,
  /** 聚合窗口配置 { shortMs, midMs, longMs }；不传用默认 2s/12s/60s */
  visionStateWindows: undefined,
};


/**
 * useWorker 与 emotionClassifier 互斥：分类器是函数，无法传给 Worker。
 *
 * 处理方式（不留静默分支）：
 *   - 调用方**显式**写了 useWorker: true 又注入函数型分类器 → 直接抛错（配置自相矛盾）；
 *   - 没写 useWorker（走默认）→ 自动切主线程，并通过 onNotice 明确告知
 *     （没接 onNotice 时退化为 console.warn，浏览器控制台可见）。
 *
 * @returns {{ useWorker: boolean, notice: string|null }}
 */
/**
 * 判断一个值是否"像分类器"：
 *   - 裸函数：() => labels（兼容旧用法）
 *   - 对象：{ modelVersion, predict }（createOnnxClassifier / createClassifier 的产物）
 * 之前只判 typeof === "function"，导致 createOnnxClassifier 返回的对象被当成"没有分类器"，
 * 于是留在 Worker 里、分类器被静默忽略（Worker 无法接收函数/对象）。
 */
export function isClassifierLike(value) {
  if (typeof value === "function") return true;
  return Boolean(value) && typeof value === "object" && typeof value.predict === "function";
}

export function resolveMode(config = {}, options = config) {
  const wantsWorker = config.useWorker !== false;
  const hasClassifier = isClassifierLike(config.emotionClassifier);
  if (!hasClassifier || !wantsWorker) {
    return { useWorker: wantsWorker, notice: null };
  }
  const explicitWorker = Object.prototype.hasOwnProperty.call(options, "useWorker");
  if (explicitWorker) {
    throw new Error(
      "startVision: 注入了 emotionClassifier（函数或带 predict 的对象），它无法传给 Worker，" +
      "不能同时设置 useWorker: true。请删除 useWorker（自动走主线程）或显式写成 useWorker: false。"
    );
  }
  return {
    useWorker: false,
    notice: "已注入 emotionClassifier，自动从 Worker 切换到主线程（分类器无法跨线程传递）。",
  };
}

/** 兼容旧调用：只要布尔结果 */
export function resolveUseWorker(config = {}, options = config) {
  return resolveMode(config, options).useWorker;
}

/**
 * 按 startVision 的配置创建表情 tracker，并把异步分类器的错误回调接上
 * （onClassifierError 优先，否则回退 onError）。
 * 单独导出以便在 Node 里测"配置 → tracker"的接线，不必真的起 MediaPipe。
 */
/** 裸函数包装成 tracker 认识的分类器接口；modelVersion 如实标为 custom-fn */
export function normalizeClassifier(classifier) {
  if (classifier === null || classifier === undefined) return null;
  if (typeof classifier === "function") {
    return {
      modelVersion: "custom-fn",
      labelVersion: null,
      labelIds: null,
      predict: classifier,
    };
  }
  if (typeof classifier === "object" && typeof classifier.predict === "function") {
    return classifier;
  }
  throw new Error(
    "emotionClassifier 必须是 { modelVersion, predict } 对象，或 () => labels 函数；" +
    `实际收到 ${classifier === null ? "null" : typeof classifier}`
  );
}

export function createEmotionFromConfig(config = {}) {
  if (!config.emotion) return null;
  return createEmotionTracker({
    intervalMs: config.emotionIntervalMs,
    stateIntervalMs: config.emotionStateIntervalMs,
    minScore: config.emotionMinScore,
    // 只认布尔 true；默认 false，避免改变默认 metrics 回放
    temporal: config.emotionTemporal === true,
    speechPolicy: config.emotionSpeechPolicy,
    classifier: normalizeClassifier(config.emotionClassifier),
    onClassifierError: config.onClassifierError ?? config.onError ?? null,
  });
}

/** 合并默认选项并决定运行模式（Worker / 主线程）；startVision 用的就是它 */
export function resolveConfig(options = {}) {
  const config = { ...DEFAULT_OPTIONS, ...options };
  const mode = resolveMode(config, options);
  config.useWorker = mode.useWorker;
  config.liveLK = typeof config.onLiveLK === "function" && !!config.emotion && !config.emotionClassifier;
  if (config.liveLK) config.emotionTemporal = true;
  if (mode.notice) {
    // 不留静默分支：接了 onNotice 就回调，没接就打到控制台
    if (typeof config.onNotice === "function") config.onNotice(mode.notice);
    else if (typeof console !== "undefined" && console.warn) console.warn("[vision] " + mode.notice);
  }
  return config;
}

export function validateLocalVisionConfig(config) {
  if (config.localOnly === false) return config;
  const root = DEFAULT_LOCAL_MODELS_ROOT;
  const bad = [];
  const check = (value, label) => {
    try {
      resolveLocalAsset(value, root);
    } catch (error) {
      bad.push(`${label ?? value}${error?.message ? `（${error.message}）` : ""}`);
    }
  };
  check(config.moduleUrl, "moduleUrl");
  check(config.umdUrlLocal, "umdUrlLocal");
  if (!config.modelBuffer) check(config.modelUrl, "modelUrl");
  try {
    const wasm = resolveLocalAsset(config.wasmRoot, root);
    if (wasm !== `${root}/wasm`) throw new Error("wasmRoot 必须是本地清单 wasm 目录");
  } catch (error) {
    bad.push(`wasmRoot（${error.message}）`);
  }
  if (config.umdUrlRemote) bad.push(`umdUrlRemote（已禁用远端回退：${config.umdUrlRemote}）`);
  if (!config.modelBuffer && config.modelUrl && /^(?:https?:)?\/\//i.test(String(config.modelUrl))) {
    if (!bad.some((item) => item.startsWith("modelUrl"))) bad.push("modelUrl（拒绝外域模型地址）");
  }
  if (bad.length) {
    throw new VisionModelMissingError(bad, "本地模式仅允许同源资源清单，禁止外域或 CDN 回退");
  }
  return config;
}

function makeAbortError() {
  const error = new Error("视觉启动已取消");
  error.name = "AbortError";
  error.code = "VISION_CANCELLED";
  return error;
}

function isAbortError(error) {
  return error?.name === "AbortError" || error?.code === "VISION_CANCELLED";
}

function raceInit(promise, { signal = null, timeoutMs = 5000, label = "视觉初始化" } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (signal) signal.removeEventListener("abort", onAbort);
    };
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };
    const onAbort = () => finish(reject, makeAbortError());
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        const error = new Error(`${label}超时（${timeoutMs}ms）`);
        error.code = "VISION_INIT_TIMEOUT";
        finish(reject, error);
      }, timeoutMs);
      if (timer.unref) timer.unref();
    }
    Promise.resolve(promise).then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

export async function startVision(videoElement, onObservation, options = {}, control = {}) {
  if (!videoElement) throw new Error("startVision: 需要已获准的 videoElement");
  if (typeof onObservation !== "function") throw new Error("startVision: onObservation 必须是函数");

  const signal = control?.signal ?? options?.signal ?? null;
  if (signal?.aborted) throw makeAbortError();
  const config = resolveConfig(options);
  if (Number.isFinite(control?.cameraEpoch)) config.cameraEpoch = control.cameraEpoch;
  validateLocalVisionConfig(config);
  // 基线要求 t_ms 用"本页初始化后的单调时钟"。默认直接用 performance.now()，
  // 与页面自己发的事件（如 cameraUnavailable）同源；relativeTime=true 才改成从观察开始计时。
  const t0 = config.relativeTime ? config.now() : 0;
  const clock = () => config.now() - t0;

  return config.useWorker
    ? startWithWorker(videoElement, onObservation, config, clock, signal)
    : startOnMainThread(videoElement, onObservation, config, clock, signal);
}

/**
 * 实测帧率统计：processed 是"真正跑完推理的帧数"，不是 rAF 次数。
 * 基线要求记录 10–15 FPS 的实测值，以及 GPU/CPU delegate 的对比。
 */
export function readSpeaking(config) {
  if (typeof config.speaking === "function") return config.speaking() === true;
  return config.speaking === true;
}

/** Worker init 消息的配置（单独导出便于测试接线；emotionTemporal 只认布尔 true） */
export function workerInitConfig(config) {
  return {
    moduleUrl: config.moduleUrl,
    umdUrlLocal: config.umdUrlLocal,
    umdUrlRemote: config.umdUrlRemote,
    localOnly: config.localOnly !== false,
    preflight: config.preflight !== false,
    initTimeoutMs: config.initTimeoutMs,
    wasmRoot: config.wasmRoot,
    modelUrl: config.modelUrl,
    delegate: config.delegate,
    numFaces: config.numFaces,
    probeSize: config.probeSize,
    thresholds: config.thresholds,
    calibrateMs: config.calibrateMs,
    driftThresholds: config.driftThresholds,
    driftFrames: config.driftFrames,
    cameraEpoch: config.cameraEpoch,
    emotion: config.emotion,
    emotionIntervalMs: config.emotionIntervalMs,
    emotionStateIntervalMs: config.emotionStateIntervalMs,
    emotionMinScore: config.emotionMinScore,
    emotionTemporal: config.emotionTemporal === true,
    liveLK: config.liveLK === true,
    emotionSpeechPolicy: config.emotionSpeechPolicy,
    visionState: Boolean(config.onVisionState),
    visionStateIntervalMs: config.visionStateIntervalMs,
    visionStateWindows: config.visionStateWindows,
    // 只有页面要用调试面板时才让 Worker 每帧回传判据，避免无谓的消息量
    debug: Boolean(config.onDebug),
    // 页面要录基线报告时，让 Worker 把 12 Hz 过程量也回传
    stateStream: Boolean(config.onEmotion),
  };
}

function createStats(config, clock, levelOf = null) {
  const state = { processed: 0, errors: 0, last: clock(), startedAt: clock() };
  const timer = setInterval(() => {
    if (!config.onStats) return;
    const now = clock();
    const elapsed = now - state.last;
    config.onStats({
      fps: elapsed > 0 ? Math.round((state.processed / elapsed) * 1000 * 10) / 10 : 0,
      processed: state.processed,
      errors: state.errors,
      elapsedMs: now - state.startedAt,
      delegate: config.delegate,
      useWorker: config.useWorker,
      level: levelOf ? levelOf() : 0,
    });
    state.processed = 0;
    state.errors = 0;
    state.last = now;
  }, config.statsIntervalMs);
  if (timer.unref) timer.unref();
  return {
    countFrame() {
      state.processed += 1;
    },
    countError() {
      state.errors += 1;
    },
    dispose() {
      clearInterval(timer);
    },
  };
}

/* ------------------------------------------------------------------ 主线程模式 */

async function startOnMainThread(videoElement, onObservation, config, clock, signal = null) {
  const pipeline = createPipeline({
    thresholds: config.thresholds,
    onObservation,
    onDebug: config.onDebug,
    calibrateMs: config.calibrateMs,
    driftThresholds: config.driftThresholds,
    driftFrames: config.driftFrames,
    cameraEpoch: config.cameraEpoch,
    now: clock,
    onCalibration: (result) => {
      // 校准结束后强制首条标签（防止校准期的 lastLabel 让稳定输入只剩一条分类）
      emotion?.forceNextLabel?.();
      // 校准产出的 52 维基线直接喂给强度计算（只留内存）
      emotion?.setBaseline(result?.baseline ?? null);
      config.onCalibration?.(result);
    },
    onCalibrationStale: (reasons) => config.onCalibrationStale?.(reasons),
  });
  // 分时调度：正常每帧全跑（保延迟），持续超预算才按先丢姿态、再丢手势降级
  const scheduler = createFrameScheduler({ schedule: config.schedule });
  const stats = createStats(config, clock, () => scheduler.level);
  const governor = createBudgetGovernor({
    budgetMs: config.budgetMs ?? (1000 / Math.max(6, config.fps)) * 1.3,
    degradeAfter: config.degradeAfter ?? 6,
    recoverAfter: config.recoverAfter ?? 30,
  });
  // MediaPipe 的 blendshape 已经在 result 里，不再额外加载分类器；
  // 规则版只输出 model_result，不改变嘴部/转头事件。
  const emotion = createEmotionFromConfig(config);
  const flow = createLiveLKBridge(config, config.onLiveLK);
  // 会话级聚合：只累计计数与时间戳，不保存原始帧/关键点；
  // 每 visionStateIntervalMs 输出一次摘要（12 s 口径见 docs/vision-state-12s.md）。
  const sessionReporter = config.onVisionState
    ? createVisionStateReporter({
        window: createSessionWindow(config.visionStateWindows),
        intervalMs: config.visionStateIntervalMs,
        onState: config.onVisionState,
      })
    : null;
  const probe = document.createElement("canvas");
  probe.width = config.probeSize;
  probe.height = config.probeSize;
  const probeCtx = probe.getContext("2d", { willReadFrequently: true });

  let landmarker = null;
  let stopped = false;
  let rafId = 0;
  let lastInferMs = -Infinity;
  const frameInterval = 1000 / Math.max(1, config.fps);

  function estimateBrightness() {
    if (!probeCtx || !videoElement.videoWidth) return null;
    try {
      probeCtx.drawImage(videoElement, 0, 0, probe.width, probe.height);
      const { data } = probeCtx.getImageData(0, 0, probe.width, probe.height);
      let total = 0;
      for (let i = 0; i < data.length; i += 4) {
        total += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      }
      return total / (data.length / 4);
    } catch {
      return null;
    }
  }

  function tick() {
    if (stopped) return;
    rafId = requestAnimationFrame(tick);
    const now = clock();
    if (now - lastInferMs < frameInterval) return;
    if (videoElement.readyState < 2 || !videoElement.videoWidth) {
      flow?.reset();
      return;
    }
    try {
      const inferStart = config.now();
      const result = landmarker.detectForVideo(videoElement, now);
      // 用真实推理耗时驱动降级，而不是拍脑袋的帧率
      const level = governor.sample(config.now() - inferStart);
      while (scheduler.level < level) scheduler.degrade();
      while (scheduler.level > level) scheduler.recover();
      const plan = scheduler.plan();
      lastInferMs = now;
      stats.countFrame();
      const face = result?.faceLandmarks?.[0] ?? null;
      const frame = {
        t_ms: now,
        landmarks: face,
        blendshapes: result?.faceBlendshapes ?? null,
        brightness: face ? estimateBrightness() : null,
        plan,
      };
      if (config.onFrame) config.onFrame(frame, result);
      pipeline.feed(frame);
      const snapshot = pipeline.lastFrame ?? pipeline.debug();
      const admitted = isFrameAdmitted(snapshot);
      const extras = face
        ? { source: videoElement, box: faceBox(face), gaze: eyeGaze(face), head: headPose(face), plan,
            speaking: readSpeaking(config), qualityReasons: snapshot.reasons ?? [],
            frameSeq: snapshot.frameSeq, cameraEpoch: snapshot.cameraEpoch }
        : { qualityReasons: snapshot.reasons ?? [],
            frameSeq: snapshot.frameSeq, cameraEpoch: snapshot.cameraEpoch };
      if (flow) extras.lk = flow.update(videoElement, frame, snapshot, admitted, extras.speaking === true);
      let model = null;
      if (emotion) {
        if (admitted) {
          // 准入帧才更新表情/事件；无脸也传 null，让 detector 把进行中的活动按协议收尾。
          model = emotion.update(frame.blendshapes ?? null, frame.t_ms, snapshot.quality, extras);
          if (model) {
            // model_result 与 12 Hz 过程量是两条通道：前者按 4 Hz 变化发，后者每帧都给页面
            if (model.emit_model_result && model.labels.length > 0) {
              pipeline.pushModelResult({
                ...model,
                quality: snapshot.quality,
                // 异步标签保留原始请求帧的帧序/代次，pipeline 据此拒绝旧代次迟到结果
                frameSeq: model.origin_frame_seq ?? snapshot.frameSeq,
                cameraEpoch: model.origin_camera_epoch ?? snapshot.cameraEpoch,
              });
            }
            config.onEmotion?.({ ...model, quality: snapshot.quality });
          }
        } else if (snapshot.stale) {
          // 触发重校：本帧不产生任何肯定观察，只撤销已送出的旧表达活动。
          const flushed = emotion.update(null, frame.t_ms, "unavailable", extras);
          if (flushed) config.onEmotion?.({ ...flushed, quality: "unavailable" });
          emotion.forceNextLabel?.();
        }
      }
      // 会话聚合与 emotion/model 解耦：无脸/unavailable/emotion:false 也喂样本
      if (sessionReporter) {
        sessionReporter.push({
          tMs: frame.t_ms,
          face,
          quality: snapshot.quality,
          snapshot,
          model,
          gazeX: extras.gaze?.gazeX ?? null,
          gazeSource: model?.gaze?.source ?? extras.gaze?.source ?? null,
        });
      }
    } catch (error) {
      flow?.reset();
      // 单帧失败不终止循环：切后台/切设备时 MediaPipe 会短暂抛错
      stats.countError();
      if (config.onFrame) config.onFrame({ error }, null);
    }
  }

  let stageHints = [config.moduleUrl];
  let initTimer = null;
  try {
    const t0 = config.now();
    const stage = (name, from) =>
      config.onStage?.(name, Math.round(config.now() - from), Math.round(config.now() - t0));

    const initialize = async () => {
      let t = config.now();
      stageHints = [config.moduleUrl];
      if (config.localOnly !== false && config.preflight !== false && typeof fetch === "function") {
        const probe = await probeLocalAssets(fetch, {
          modelsRoot: DEFAULT_LOCAL_MODELS_ROOT,
          verifyGet: true,
        });
        if (!probe.ok) {
          throw new VisionModelMissingError(probe.missingFiles, "本地视觉资源探测失败");
        }
      }
      if (stopped || signal?.aborted) throw makeAbortError();
      const vision = await import(/* webpackIgnore: true */ config.moduleUrl);
      stage("bundle(local)", t);
      if (stopped || signal?.aborted) throw makeAbortError();

      t = config.now();
      stageHints = [
        `${config.wasmRoot}/vision_wasm_internal.js`,
        `${config.wasmRoot}/vision_wasm_internal.wasm`,
        `${config.wasmRoot}/vision_wasm_nosimd_internal.js`,
        `${config.wasmRoot}/vision_wasm_nosimd_internal.wasm`,
      ];
      const fileset = await vision.FilesetResolver.forVisionTasks(config.wasmRoot);
      stage("fileset", t);
      if (stopped || signal?.aborted) throw makeAbortError();

      t = config.now();
      stageHints = [config.modelUrl];
      const common = {
        runningMode: "VIDEO",
        numFaces: config.numFaces,
        outputFaceBlendshapes: true,
        outputFacialTransformationMatrixes: true,
        minFaceDetectionConfidence: 0.5,
        minFacePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      };
      const created = config.modelBuffer
        ? await vision.FaceLandmarker.createFromOptions(fileset, {
            ...common,
            baseOptions: { modelAssetBuffer: config.modelBuffer, delegate: config.delegate },
          })
        : await vision.FaceLandmarker.createFromOptions(fileset, {
            ...common,
            baseOptions: { modelAssetPath: config.modelUrl, delegate: config.delegate },
          });
      stage("createFromOptions(wasm编译+模型)", t);
      if (stopped || signal?.aborted) {
        try { created?.close?.(); } catch { /* ignore */ }
        throw makeAbortError();
      }
      return created;
    };

    landmarker = await raceInit(initialize(), {
      signal,
      timeoutMs: config.initTimeoutMs,
      label: "主线程视觉",
    });
  } catch (error) {
    stopped = true;
    try { landmarker?.close?.(); } catch { /* ignore */ }
    landmarker = null;
    if (isAbortError(error)) throw error;
    if (config.localOnly !== false && error?.code !== "VISION_INIT_TIMEOUT") {
      throw toVisionModelMissingError(error, stageHints);
    }
    throw error;
  }

  if (signal?.aborted) {
    stopped = true;
    try { landmarker?.close?.(); } catch { /* ignore */ }
    landmarker = null;
    throw makeAbortError();
  }

  rafId = requestAnimationFrame(tick);

  return function stop() {
    if (stopped) return;
    stopped = true;
    if (initTimer) { clearTimeout(initTimer); initTimer = null; }
    cancelAnimationFrame(rafId);
    flow?.reset();
    pipeline.finishCalibration();
    pipeline.reset();
    stats.dispose();
    try {
      landmarker?.close?.();
    } catch {
      // 关闭失败不影响页面释放摄像头
    }
    landmarker = null;
    probe.width = 0;
    probe.height = 0;
  };
}

/* ------------------------------------------------------------------ Worker 模式 */

function workerErrorMessage(error) {
  const message = String((error && error.message) || error || "Worker 初始化失败");
  return message;
}

async function localAssetsComplete(config) {
  if (config.localOnly === false) return true;
  if (typeof fetch !== "function") return false;
  try {
    const result = await probeLocalAssets(fetch, {
      modelsRoot: DEFAULT_LOCAL_MODELS_ROOT,
      verifyGet: true,
    });
    return result.ok;
  } catch {
    return false;
  }
}

async function startWithWorker(videoElement, onObservation, config, clock, signal = null) {
  if (signal?.aborted) throw makeAbortError();
  // 带内容哈希的 URL：重建后自动破缓存（浏览器会缓存 classic worker 脚本）
  const workerUrl = new URL("./worker.classic.js", import.meta.url);
  workerUrl.searchParams.set("v", WORKER_VERSION);

  let worker;
  try {
    worker = new Worker(workerUrl);
  } catch (error) {
    if (config.localOnly !== false) {
      throw toVisionModelMissingError(error, [String(workerUrl)]);
    }
    throw error;
  }

  let workerLevel = 0;
  const stats = createStats(config, clock, () => workerLevel);
  let stopped = false;
  let cleanupDone = false;
  let rafId = 0;
  let lastInferMs = -Infinity;
  let inFlight = false;
  let initTimer = null;
  let initSettled = false;
  let workerReady = false;
  const frameInterval = 1000 / Math.max(1, config.fps);
  const canUseVideoFrame = typeof globalThis.VideoFrame === "function";

  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const destroyWorker = () => {
    try { worker.postMessage({ type: "close" }); } catch { /* ignore */ }
    try { worker.terminate(); } catch { /* ignore */ }
  };

  const cleanup = ({ terminate = true } = {}) => {
    if (cleanupDone) {
      if (terminate) destroyWorker();
      return;
    }
    cleanupDone = true;
    stopped = true;
    if (config.liveLK) reportLiveLK(config.onLiveLK, null);
    if (rafId) {
      try { cancelAnimationFrame(rafId); } catch { /* ignore */ }
      rafId = 0;
    }
    if (initTimer) { clearTimeout(initTimer); initTimer = null; }
    if (signal) signal.removeEventListener("abort", onAbort);
    stats.dispose();
    if (terminate) destroyWorker();
  };

  const settleReady = (ok, value) => {
    if (initSettled) return;
    initSettled = true;
    if (initTimer) { clearTimeout(initTimer); initTimer = null; }
    if (ok) resolveReady(value);
    else rejectReady(value);
  };

  const onAbort = () => {
    settleReady(false, makeAbortError());
  };

  if (signal) {
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  if (Number.isFinite(config.initTimeoutMs) && config.initTimeoutMs > 0) {
    initTimer = setTimeout(() => {
      const error = new Error(`Worker 初始化超时（${config.initTimeoutMs}ms）`);
      error.code = "VISION_INIT_TIMEOUT";
      settleReady(false, error);
    }, config.initTimeoutMs);
    if (initTimer.unref) initTimer.unref();
  }

  const failNative = (message) => {
    const error = new Error(message);
    error.code = "VISION_WORKER_NATIVE_ERROR";
    error.native = true;
    if (!initSettled) {
      settleReady(false, error);
    } else if (!stopped) {
      stats.countError();
      config.onError?.(message);
    }
  };

  const failMessageError = () => {
    const error = new Error("Worker 消息无法反序列化（messageerror）");
    error.code = "VISION_WORKER_MESSAGE_ERROR";
    error.native = true;
    if (!initSettled) settleReady(false, error);
    else if (!stopped) {
      stats.countError();
      config.onError?.(error.message);
    }
  };

  worker.addEventListener("error", (event) => {
    try { event?.preventDefault?.(); } catch { /* ignore */ }
    failNative(`Worker 脚本错误：${event?.message || "无法加载 worker.js"}`);
  });
  worker.addEventListener("messageerror", () => failMessageError());

  const handleMessage = (event) => {
    const message = event.data;
    if (!message) return;
    if (stopped || cleanupDone) {
      // 取消后迟到的 ready/消息：自动销毁，不再回调页面
      if (message.type === "ready") destroyWorker();
      return;
    }
    if (message.type === "stage") {
      config.onStage?.(message.name, message.ms, message.totalMs);
      return;
    }
    if (!workerReady) {
      if (message.type === "ready") {
        workerReady = true;
        settleReady(true);
        return;
      }
      if (message.type === "error") {
        stats.countError();
        const raw = new Error(workerErrorMessage(message));
        raw.code = message.code || "VISION_WORKER_INIT_ERROR";
        raw.missingFiles = Array.isArray(message.missingFiles) ? message.missingFiles : [];
        if (config.localOnly !== false &&
            (raw.code === "VISION_LOCAL_ASSET_MISSING" || raw.missingFiles.length > 0 ||
             /本地视觉|vision_bundle|缺失|缺件/u.test(raw.message))) {
          const missingDetail = /^本地视觉模型缺失或不可用[:：]/.test(raw.message) ? "" : raw.message;
          settleReady(false, new VisionModelMissingError(
            raw.missingFiles.length ? raw.missingFiles : [config.umdUrlLocal, config.moduleUrl],
            missingDetail,
          ));
        } else {
          settleReady(false, raw);
        }
        return;
      }
      return;
    }
    if (message.type === "observation") {
      onObservation(message.observation);
    } else if (message.type === "liveLK") {
      if (config.liveLK && (!message.diag || message.diag.cameraEpoch === config.cameraEpoch)) {
        reportLiveLK(config.onLiveLK, message.diag);
      }
    } else if (message.type === "debug") {
      config.onDebug?.(message.debug, null);
    } else if (message.type === "calibration") {
      config.onCalibration?.(message.result);
    } else if (message.type === "calibrationStale") {
      config.onCalibrationStale?.(message.reasons ?? []);
    } else if (message.type === "state") {
      config.onEmotion?.(message.state);
    } else if (message.type === "visionState") {
      config.onVisionState?.(message.summary);
    } else if (message.type === "tick") {
      inFlight = false;
      stats.countFrame();
      workerLevel = typeof message.level === "number" ? message.level : workerLevel;
    } else if (message.type === "classifierError") {
      (config.onClassifierError ?? config.onError)?.(message.message);
    } else if (message.type === "error") {
      stats.countError();
      config.onError?.(message.message);
    }
  };
  worker.addEventListener("message", handleMessage);

  try {
    worker.postMessage({ type: "init", config: workerInitConfig(config) });
  } catch (error) {
    cleanup({ terminate: true });
    throw config.localOnly !== false ? toVisionModelMissingError(error, [String(workerUrl)]) : error;
  }

  try {
    await ready;
  } catch (error) {
    const cancelled = isAbortError(error) || signal?.aborted;
    if (cancelled) {
      // 手动取消/撤权：立即终止，绝不回退主线程，也不弹错误
      cleanup({ terminate: true });
      throw isAbortError(error) ? error : makeAbortError();
    }
    cleanup({ terminate: true });
    const nativeFailure = error?.native && error?.code === "VISION_WORKER_NATIVE_ERROR";
    const timeoutFailure = error?.code === "VISION_INIT_TIMEOUT";
    if (nativeFailure || timeoutFailure) {
      // 仅当前授权仍有效且本地文件齐全时，允许主线程回退一次（最多一次，无 Worker 重试环）。
      const authorized = !signal || !signal.aborted;
      if (authorized && await localAssetsComplete(config)) {
        if (signal?.aborted) throw makeAbortError();
        config.onNotice?.(timeoutFailure
          ? "Worker 初始化超时，已回退主线程"
          : "Worker 原生加载失败，已回退主线程");
        return startOnMainThread(videoElement, onObservation, { ...config, useWorker: false }, clock, signal);
      }
    }
    throw error;
  }

  /** 取帧并转移所有权；同一时刻只允许一帧在途，防止 Worker 队列堆积。 */
  let streamPresent = false;
  function loseFrame() {
    if (!streamPresent || !config.liveLK) return;
    streamPresent = false;
    try { worker.postMessage({ type: "resetLK" }); } catch { /* Worker 已退出 */ }
  }
  async function pump() {
    if (stopped || signal?.aborted) return;
    rafId = requestAnimationFrame(pump);
    if (inFlight) return;
    const now = clock();
    if (now - lastInferMs < frameInterval) return;
    if (videoElement.readyState < 2 || !videoElement.videoWidth) {
      loseFrame();
      return;
    }
    streamPresent = true;
    lastInferMs = now;
    inFlight = true;
    try {
      if (canUseVideoFrame) {
        const frame = new VideoFrame(videoElement, { timestamp: Math.round(now * 1000) });
        worker.postMessage({ type: "frame", t_ms: now, bitmap: frame, speaking: readSpeaking(config) }, [frame]);
      } else {
        const bitmap = await createImageBitmap(videoElement);
        if (stopped || signal?.aborted) {
          try { bitmap?.close?.(); } catch { /* ignore */ }
          inFlight = false;
          return;
        }
        worker.postMessage({ type: "frame", t_ms: now, bitmap, speaking: readSpeaking(config) }, [bitmap]);
      }
    } catch {
      loseFrame();
      inFlight = false; // 取帧失败（切后台等），下一帧再试
    }
  }

  rafId = requestAnimationFrame(pump);

  return function stop() {
    if (stopped) return;
    cleanup({ terminate: true });
  };
}
