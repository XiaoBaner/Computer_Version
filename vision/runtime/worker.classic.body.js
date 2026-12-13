/**
 * classic worker 的主体（被 tools/build_worker.mjs 拼到 signals.js + pipeline.js 之后）。
 *
 * 为什么必须是 classic worker：
 *   MediaPipe 的 FilesetResolver 用 self.importScripts() 载 wasm 胶水代码；
 *   module worker 里没有 importScripts、classic worker 里不能用动态 import，
 *   所以两边合起来的解只有「classic worker + 静态拼接」。
 *
 * 本文件不是模块，不要写 import / export。
 */

/* global self, createPipeline, OffscreenCanvas */

var visionLandmarker = null;
var visionPipeline = null;
var visionEmotion = null;
var visionScheduler = null;
var visionGovernor = null;
var visionProbe = null;
var visionProbeCtx = null;
var visionConfig = null;

function visionEstimateBrightness(source) {
  try {
    if (!visionProbeCtx) return null;
    visionProbeCtx.drawImage(source, 0, 0, visionProbe.width, visionProbe.height);
    var data = visionProbeCtx.getImageData(0, 0, visionProbe.width, visionProbe.height).data;
    var total = 0;
    for (var i = 0; i < data.length; i += 4) {
      total += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    }
    return total / (data.length / 4);
  } catch (e) {
    return null;
  }
}

function visionStage(name, from, t0) {
  var now = performance.now();
  self.postMessage({
    type: "stage",
    name: name,
    ms: Math.round(now - from),
    totalMs: Math.round(now - t0),
  });
}

/** 先试本地 vendor，再退回 CDN。importScripts 是同步的，失败用 try/catch 切。 */
function visionLoadUmd(config, t0) {
  var local = config.umdUrlLocal || "models/vendor/vision_bundle.js";
  try {
    self.importScripts(local);
  } catch (e1) {
    if (config.umdUrlRemote) self.importScripts(config.umdUrlRemote);
    else throw e1;
  }
  if (!self.Vision) throw new Error("vision_bundle.js 加载后没有暴露 Vision 全局对象");
  visionStage("umd(importScripts)", t0, t0);
}

async function visionInit(config) {
  visionConfig = config;
  var t0 = performance.now();

  visionProbe = new OffscreenCanvas(config.probeSize || 32, config.probeSize || 32);
  visionProbeCtx = visionProbe.getContext("2d", { willReadFrequently: true });

  var t = performance.now();
  visionPipeline = createPipeline({
    thresholds: config.thresholds,
    calibrateMs: config.calibrateMs || 0,
    onCalibration: function (result) {
      self.postMessage({ type: "calibration", result: result });
      // 52 维基线喂给强度计算（若表情模块已建好）
      if (visionEmotion && result && result.baseline) visionEmotion.setBaseline(result.baseline);
    },
    onCalibrationStale: function (reasons) {
      self.postMessage({ type: "calibrationStale", reasons: reasons });
    },
    onObservation: function (observation) {
      self.postMessage({ type: "observation", observation: observation });
    },
  });
  // 表情规则分类和主线程共用 emotion.js（已拼进本脚本）；真权重接入后换这里即可。
  visionEmotion = config.emotion === false ? null : createEmotionTracker({
    intervalMs: config.emotionIntervalMs,
    stateIntervalMs: config.emotionStateIntervalMs || config.emotionIntervalMs,
    minScore: config.emotionMinScore,
    top2Margin: config.emotionTop2Margin,
    stableFrames: config.emotionStableFrames,
    useBaseline: config.emotionUseBaseline,
    neutralSlope: config.emotionNeutralSlope,
    temperature: config.emotionTemperature,
    candidateResetMs: config.emotionCandidateResetMs,
    // 异步分类器（若主线程把错误转发进来）不能静默：回传主线程由页面展示
    onClassifierError: function (error) {
      self.postMessage({ type: "classifierError", message: String((error && error.message) || error) });
    },
  });
  // 若校准在表情模块创建之前就已产出（极短窗口），补一次
  if (visionEmotion && visionPipeline.baseline) visionEmotion.setBaseline(visionPipeline.baseline);
  // 分时调度（与主线程同一套语义）：正常每帧全跑，超预算才丢姿态/手势
  visionScheduler = createFrameScheduler({ schedule: config.schedule });
  visionGovernor = createBudgetGovernor({
    budgetMs: config.budgetMs || (1000 / Math.max(6, config.fps || 12)) * 1.3,
    degradeAfter: config.degradeAfter || 6,
    recoverAfter: config.recoverAfter || 30,
  });
  visionStage("pipeline", t, t0);

  t = performance.now();
  visionLoadUmd(config, t0);
  visionStage("umd", t, t0);

  t = performance.now();
  var fileset = await self.Vision.FilesetResolver.forVisionTasks(config.wasmRoot);
  visionStage("fileset", t, t0);

  t = performance.now();
  visionLandmarker = await self.Vision.FaceLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: config.modelUrl, delegate: config.delegate },
    runningMode: "VIDEO",
    numFaces: config.numFaces || 1,
    outputFaceBlendshapes: true,
    outputFacialTransformationMatrixes: true,
    minFaceDetectionConfidence: 0.5,
    minFacePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  visionStage("createFromOptions(wasm编译+模型)", t, t0);

  self.postMessage({ type: "ready", totalMs: Math.round(performance.now() - t0) });
}

self.onmessage = async function (event) {
  var message = event.data;
  if (!message || typeof message !== "object") return;

  if (message.type === "init") {
    try {
      await visionInit(message.config);
    } catch (error) {
      self.postMessage({
        type: "error",
        message: String(error && error.message ? error.message : error),
      });
    }
    return;
  }

  if (message.type === "close") {
    try {
      if (visionLandmarker && visionLandmarker.close) visionLandmarker.close();
    } catch (e) {
      /* 忽略 */
    }
    visionLandmarker = null;
    self.close();
    return;
  }

  if (message.type === "frame") {
    var bitmap = message.bitmap;
    var tMs = message.t_ms;
    if (!visionLandmarker || !visionPipeline) {
      if (bitmap && bitmap.close) bitmap.close();
      self.postMessage({ type: "tick", t_ms: tMs, level: visionScheduler ? visionScheduler.level : 0 });
      return;
    }
    try {
      var inferStart = performance.now();
      var result = visionLandmarker.detectForVideo(bitmap, tMs);
      var elapsed = performance.now() - inferStart;
      var level = visionGovernor ? visionGovernor.sample(elapsed) : 0;
      while (visionScheduler && visionScheduler.level < level) visionScheduler.degrade();
      while (visionScheduler && visionScheduler.level > level) visionScheduler.recover();
      var plan = visionScheduler ? visionScheduler.plan() : { face: true, pose: true, gesture: true };
      var face = result && result.faceLandmarks && result.faceLandmarks[0] ? result.faceLandmarks[0] : null;
      var frame = {
        t_ms: tMs,
        landmarks: face,
        blendshapes: result ? result.faceBlendshapes : null,
        brightness: face ? visionEstimateBrightness(bitmap) : null,
        plan: plan,
      };
      visionPipeline.feed(frame);
      if (visionEmotion && frame.blendshapes) {
        var snapshot = visionPipeline.debug();
        var head = null;
        try { head = headPose(face); } catch (e) { head = null; }
        var gaze = null;
        try { gaze = eyeGaze(face); } catch (e) { gaze = null; }
        var model = visionEmotion.update(frame.blendshapes, tMs, snapshot.quality, {
          gaze: gaze,
          head: head,
          plan: plan,
        });
        // 弱证据不发 model_result（labels 必须非空；未知结果不触发分类反馈）
        // 12 Hz 过程量回传：页面录制基线报告需要（只在页面传了 onEmotion 时才开）
        if (model && visionConfig && visionConfig.stateStream) {
          self.postMessage({ type: "state", state: Object.assign({}, model, { quality: snapshot.quality }) });
        }
        if (model && model.emit_model_result && model.labels.length > 0) {
          var payload = {
            t_ms: model.t_ms,
            labels: model.labels,
            model_version: model.model_version,
            quality: snapshot.quality,
          };
          var extended = [
            "regions", "asym", "intensity", "affect", "events", "blink", "gaze", "head",
            "emission_status", "label_version", "source",
          ];
          for (var i = 0; i < extended.length; i++) {
            if (model[extended[i]] !== undefined) payload[extended[i]] = model[extended[i]];
          }
          visionPipeline.pushModelResult(payload);
        }
      }
      // M4：页面开了调试面板时才回传判据快照
      if (visionConfig && visionConfig.debug) {
        self.postMessage({ type: "debug", debug: visionPipeline.debug() });
      }
    } catch (error2) {
      self.postMessage({
        type: "error",
        message: String(error2 && error2.message ? error2.message : error2),
      });
    } finally {
      if (bitmap && bitmap.close) bitmap.close();
      self.postMessage({ type: "tick", t_ms: tMs, level: visionScheduler ? visionScheduler.level : 0 });
    }
  }
};