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

import { createPipeline } from "./pipeline.js";
import { eyeGaze, faceBox, headPose } from "./signals.js";
import { createBudgetGovernor, createFrameScheduler } from "./scheduler.js";
import { createEmotionTracker } from "./emotion.js";

export const DEFAULT_OPTIONS = {
  /** @mediapipe/tasks-vision 版本与 wasm 根路径 */
  moduleUrl: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/vision_bundle.mjs",
  wasmRoot: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/wasm",
  /** face_landmarker.task；也可传 Uint8Array 由页面内联加载 */
  modelUrl:
    "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
  modelBuffer: null,
  /** "GPU" 在核显上不一定更快，展示机实测后再定 */
  delegate: "GPU",
  /** 目标帧率：baseline 要求 10–15 FPS */
  fps: 12,
  numFaces: 1,
  /** 亮度采样用的极小画布尺寸 */
  probeSize: 32,
  /** 推理放 Worker（基线 §1.1 的要求）。
   *  worker 是 classic 脚本（worker.classic.js，由 tools/build_worker.mjs 生成），
   *  因为 MediaPipe 用 importScripts 载 wasm。起不来时会自动回退主线程。 */
  useWorker: true,
  /** Worker 里用 importScripts 载 UMD 版 tasks-vision；先本地，失败再 CDN */
  umdUrlLocal: "models/vendor/vision_bundle.js",
  umdUrlRemote: "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/vision_bundle.js",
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
  /** 中性偏置/稳定性参数（默认新行为；调用方可显式传旧值复现旧配置） */
  emotionTop2Margin: 0.08,
  emotionStableFrames: 2,
  emotionUseBaseline: true,
  emotionNeutralSlope: 8.0,
  emotionTemperature: 0.16,
  /** 观测间隔超过它（毫秒）就重置稳定候选 */
  emotionCandidateResetMs: 1000,
  /** 可注入的表情分类器（见 emotion-model.js）。null = 规则版。
   *  真实模型依赖 ESM 运行时，只能跑主线程（useWorker:false）。 */
  emotionClassifier: null,
  /** 弱证据（emission_status=unknown）时的回调：不进 model_result，但可给调试面板/日志 */
  onEmotion: null,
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
    // 六参数（与 Worker 保持一致，调用方可显式选择旧配置）
    top2Margin: config.emotionTop2Margin,
    stableFrames: config.emotionStableFrames,
    useBaseline: config.emotionUseBaseline,
    neutralSlope: config.emotionNeutralSlope,
    temperature: config.emotionTemperature,
    candidateResetMs: config.emotionCandidateResetMs,
    classifier: normalizeClassifier(config.emotionClassifier),
    onClassifierError: config.onClassifierError ?? config.onError ?? null,
  });
}

/** 合并默认选项并决定运行模式（Worker / 主线程）；startVision 用的就是它 */
export function resolveConfig(options = {}) {
  const config = { ...DEFAULT_OPTIONS, ...options };
  const mode = resolveMode(config, options);
  config.useWorker = mode.useWorker;
  if (mode.notice) {
    // 不留静默分支：接了 onNotice 就回调，没接就打到控制台
    if (typeof config.onNotice === "function") config.onNotice(mode.notice);
    else if (typeof console !== "undefined" && console.warn) console.warn("[vision] " + mode.notice);
  }
  return config;
}

export async function startVision(videoElement, onObservation, options = {}) {
  if (!videoElement) throw new Error("startVision: 需要已获准的 videoElement");
  if (typeof onObservation !== "function") throw new Error("startVision: onObservation 必须是函数");

  const config = resolveConfig(options);
  // 基线要求 t_ms 用"本页初始化后的单调时钟"。默认直接用 performance.now()，
  // 与页面自己发的事件（如 cameraUnavailable）同源；relativeTime=true 才改成从观察开始计时。
  const t0 = config.relativeTime ? config.now() : 0;
  const clock = () => config.now() - t0;

  return config.useWorker
    ? startWithWorker(videoElement, onObservation, config, clock)
    : startOnMainThread(videoElement, onObservation, config, clock);
}

/**
 * 实测帧率统计：processed 是"真正跑完推理的帧数"，不是 rAF 次数。
 * 基线要求记录 10–15 FPS 的实测值，以及 GPU/CPU delegate 的对比。
 */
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

async function startOnMainThread(videoElement, onObservation, config, clock) {
  const pipeline = createPipeline({
    thresholds: config.thresholds,
    onObservation,
    onDebug: config.onDebug,
    calibrateMs: config.calibrateMs,
    driftThresholds: config.driftThresholds,
    driftFrames: config.driftFrames,
    onCalibration: (result) => {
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
    if (videoElement.readyState < 2 || !videoElement.videoWidth) return;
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
      if (emotion && frame.blendshapes) {
        // 质量门槛用同一帧的判据：低光/人脸太小/偏头时不发表情标签。
        const snapshot = pipeline.debug();
        // 真实模型需要原图与脸框；规则版会忽略这两个字段。gaze/head 供 FR1 事件与过程量使用。
        const extras = face
          ? { source: videoElement, box: faceBox(face), gaze: eyeGaze(face), head: headPose(face), plan }
          : {};
        const model = emotion.update(frame.blendshapes, frame.t_ms, snapshot.quality, extras);
        // 契约第 2 版允许 unknown 带空 labels。运行时只在有候选时推送分类，
        // 过程量走独立的 onEmotion 回调。
        if (model) {
          // model_result 与 12 Hz 过程量是两条通道：前者按 4 Hz 变化发，后者每帧都给页面
          if (model.emit_model_result && model.labels.length > 0) {
            pipeline.pushModelResult({ ...model, quality: snapshot.quality });
          }
          config.onEmotion?.({ ...model, quality: snapshot.quality });
        }
      }
    } catch (error) {
      // 单帧失败不终止循环：切后台/切设备时 MediaPipe 会短暂抛错
      stats.countError();
      if (config.onFrame) config.onFrame({ error }, null);
    }
  }

  try {
    const t0 = config.now();
    const stage = (name, from) =>
      config.onStage?.(name, Math.round(config.now() - from), Math.round(config.now() - t0));

    let t = config.now();
    const vision = await import(/* webpackIgnore: true */ config.moduleUrl);
    stage("bundle(jsdelivr)", t);

    t = config.now();
    const fileset = await vision.FilesetResolver.forVisionTasks(config.wasmRoot);
    stage("fileset", t);

    t = config.now();
    const common = {
      runningMode: "VIDEO",
      numFaces: config.numFaces,
      outputFaceBlendshapes: true,
      outputFacialTransformationMatrixes: true,
      minFaceDetectionConfidence: 0.5,
      minFacePresenceConfidence: 0.5,
      minTrackingConfidence: 0.5,
    };
    landmarker = config.modelBuffer
      ? await vision.FaceLandmarker.createFromOptions(fileset, {
          ...common,
          baseOptions: { modelAssetBuffer: config.modelBuffer, delegate: config.delegate },
        })
      : await vision.FaceLandmarker.createFromOptions(fileset, {
          ...common,
          baseOptions: { modelAssetPath: config.modelUrl, delegate: config.delegate },
        });
    stage("createFromOptions(wasm编译+模型)", t);
  } catch (error) {
    stopped = true;
    onObservation({ t_ms: clock(), event: "unavailable", quality: "unavailable", confidence: 0 });
    throw error;
  }

  rafId = requestAnimationFrame(tick);

  return function stop() {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(rafId);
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

async function startWithWorker(videoElement, onObservation, config, clock) {
  const worker = new Worker(new URL("./worker.classic.js", import.meta.url));
  worker.addEventListener("error", (event) => {
    config.onError?.(`Worker 脚本错误：${event.message || "无法加载 worker.js"}`);
  });
  const stats = createStats(config, clock);

  let stopped = false;
  let rafId = 0;
  let lastInferMs = -Infinity;
  let inFlight = false;
  const frameInterval = 1000 / Math.max(1, config.fps);
  const canUseVideoFrame = typeof globalThis.VideoFrame === "function";

  const ready = new Promise((resolve, reject) => {
    const onMessage = (event) => {
      const message = event.data;
      if (!message) return;
      if (message.type === "ready") {
        resolve();
      } else if (message.type === "error") {
        config.onError?.(message.message);
        reject(new Error(message.message));
      }
    };
    worker.addEventListener("message", onMessage);
  });

  worker.addEventListener("message", (event) => {
    const message = event.data;
    if (!message) return;
    if (message.type === "observation") {
      onObservation(message.observation);
    } else if (message.type === "debug") {
      config.onDebug?.(message.debug, null);
    } else if (message.type === "calibration") {
      config.onCalibration?.(message.result);
    } else if (message.type === "state") {
      // Worker 侧 12 Hz 过程量（页面录制/证据面板用）
      config.onEmotion?.(message.state);
    } else if (message.type === "stage") {
      config.onStage?.(message.name, message.ms, message.totalMs);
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
  });

  worker.postMessage({
    type: "init",
    config: {
      moduleUrl: config.moduleUrl,
      umdUrlLocal: config.umdUrlLocal,
      umdUrlRemote: config.umdUrlRemote,
      wasmRoot: config.wasmRoot,
      modelUrl: config.modelUrl,
      delegate: config.delegate,
      numFaces: config.numFaces,
      probeSize: config.probeSize,
      thresholds: config.thresholds,
      calibrateMs: config.calibrateMs,
      driftThresholds: config.driftThresholds,
      driftFrames: config.driftFrames,
      emotion: config.emotion,
      emotionIntervalMs: config.emotionIntervalMs,
      emotionStateIntervalMs: config.emotionStateIntervalMs,
      emotionMinScore: config.emotionMinScore,
      emotionTop2Margin: config.emotionTop2Margin,
      emotionStableFrames: config.emotionStableFrames,
      emotionUseBaseline: config.emotionUseBaseline,
      emotionNeutralSlope: config.emotionNeutralSlope,
      emotionTemperature: config.emotionTemperature,
      emotionCandidateResetMs: config.emotionCandidateResetMs,
      // 只有页面要用调试面板时才让 Worker 每帧回传判据，避免无谓的消息量
      debug: Boolean(config.onDebug),
      // 页面要录基线报告时，让 Worker 把 12 Hz 过程量也回传
      stateStream: Boolean(config.onEmotion),
    },
  });

  try {
    await ready;
  } catch (error) {
    // Worker 起不来（例如个别浏览器不支持 classic worker 里的动态 import）：
    // 自动回退主线程，保证页面还能出视觉事件，而不是整页失败。
    config.onError?.(`Worker 初始化失败，已回退主线程：${error.message}`);
    try {
      worker.postMessage({ type: "close" });
    } catch {
      // 忽略
    }
    worker.terminate();
    stats.dispose();
    return startOnMainThread(videoElement, onObservation, config, clock);
  }

  /** 取帧并转移所有权；同一时刻只允许一帧在途，防止 Worker 队列堆积。 */
  async function pump() {
    if (stopped) return;
    rafId = requestAnimationFrame(pump);
    if (inFlight) return;
    const now = clock();
    if (now - lastInferMs < frameInterval) return;
    if (videoElement.readyState < 2 || !videoElement.videoWidth) return;
    lastInferMs = now;
    inFlight = true;
    try {
      if (canUseVideoFrame) {
        const frame = new VideoFrame(videoElement, { timestamp: Math.round(now * 1000) });
        worker.postMessage({ type: "frame", t_ms: now, bitmap: frame }, [frame]);
      } else {
        const bitmap = await createImageBitmap(videoElement);
        worker.postMessage({ type: "frame", t_ms: now, bitmap }, [bitmap]);
      }
    } catch {
      inFlight = false; // 取帧失败（切后台等），下一帧再试
    }
  }

  rafId = requestAnimationFrame(pump);

  return function stop() {
    if (stopped) return;
    stopped = true;
    cancelAnimationFrame(rafId);
    stats.dispose();
    try {
      worker.postMessage({ type: "close" });
    } catch {
      // Worker 可能已退出
    }
    // terminate 兜底：close 消息是异步的，页面卸载时不能等
    setTimeout(() => worker.terminate(), 0);
  };
}
