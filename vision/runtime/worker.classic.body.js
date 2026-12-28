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
var visionFlow = null;
// 会话级聚合（P0-1）：只累计计数，不保存原始帧；与主线程共用同一个 reporter 封装
var visionReporter = null;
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

function visionMissingAsset(message, files) {
  var error = new Error(message);
  error.code = "VISION_LOCAL_ASSET_MISSING";
  error.missingFiles = files || [];
  return error;
}

/** 本地模式只允许清单内的本地 UMD；不再隐式回退 CDN。 */
function visionLoadUmd(config, t0) {
  var local = config.umdUrlLocal || "/vision/runtime/models/vendor/vision_bundle.js";
  try {
    self.importScripts(local);
  } catch (e1) {
    if (config.localOnly === false && config.umdUrlRemote) self.importScripts(config.umdUrlRemote);
    else {
      throw visionMissingAsset(
        "本地视觉模型缺失或不可用：" + local + "。请由部署者安装本地视觉资源包后重试；仍可继续文字对话。",
        [local]
      );
    }
  }
  if (!self.Vision) {
    throw visionMissingAsset(
      "本地视觉模型缺失或不可用：" + local + "（vision_bundle.js 未暴露 Vision 全局对象）。仍可继续文字对话。",
      [local]
    );
  }
  visionStage("umd(importScripts)", t0, t0);
}

async function visionInit(config) {
  if (visionFlow) visionFlow.reset();
  visionFlow = null;
  visionConfig = config;
  var t0 = performance.now();

  // 本地模式：加载前先做 HEAD+GET 全量探测（拒绝重定向/错误 MIME/截断），
  // 真实缺件名随业务 error 回传页面；两条路径共用 local-assets.js。
  if (config.localOnly !== false && config.preflight !== false &&
      typeof fetch === "function" && typeof probeLocalAssets === "function") {
    var preflight = await probeLocalAssets(fetch, {
      modelsRoot: typeof DEFAULT_LOCAL_MODELS_ROOT === "string" ? DEFAULT_LOCAL_MODELS_ROOT : "/vision/runtime/models",
      verifyGet: true,
    });
    if (!preflight.ok) {
      throw visionMissingAsset(
        "本地视觉模型缺失或不可用：" + preflight.missingFiles.join("、") +
        "。请由部署者安装本地视觉资源包后重试；仍可继续文字对话。",
        preflight.missingFiles
      );
    }
  }

  visionProbe = new OffscreenCanvas(config.probeSize || 32, config.probeSize || 32);
  visionProbeCtx = visionProbe.getContext("2d", { willReadFrequently: true });

  var t = performance.now();
  visionPipeline = createPipeline({
    thresholds: config.thresholds,
    calibrateMs: config.calibrateMs || 0,
    cameraEpoch: config.cameraEpoch,
    now: function () {
      return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
    },
    onCalibration: function (result) {
      // 校准结束后强制第一条标签：否则校准期的 lastLabel 会让稳定输入只剩一条分类
      if (visionEmotion) visionEmotion.forceNextLabel();
      self.postMessage({ type: "calibration", result: result });
      // 52 维基线喂给强度计算（若表情模块已建好）；重采失败时清空旧基线，与主线程一致
      if (visionEmotion) visionEmotion.setBaseline(result && result.baseline ? result.baseline : null);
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
    // 与主线程同源：emotionTemporal 布尔 true 才开启时序证据
    temporal: config.emotionTemporal === true,
    minScore: config.emotionMinScore,
    speechPolicy: config.emotionSpeechPolicy,
    // 异步分类器（若主线程把错误转发进来）不能静默：回传主线程由页面展示
    onClassifierError: function (error) {
      self.postMessage({ type: "classifierError", message: String((error && error.message) || error) });
    },
  });
  visionFlow = createLiveLKBridge(config, function (diag) {
    self.postMessage({ type: "liveLK", diag: diag });
  });
  // 若校准在表情模块创建之前就已产出（极短窗口），补一次
  if (visionEmotion && visionPipeline.baseline) visionEmotion.setBaseline(visionPipeline.baseline);
  // 分时调度（与主线程同一套语义）：正常每帧全跑，超预算才丢姿态/手势
  visionReporter = config.visionState
    ? createVisionStateReporter({
        window: createSessionWindow(config.visionStateWindows || { shortMs: 2000, midMs: 12000, longMs: 60000 }),
        intervalMs: config.visionStateIntervalMs || 1000,
        onState: function (summary) {
          self.postMessage({ type: "visionState", summary: summary });
        },
      })
    : null;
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
  try {
    var fileset = await self.Vision.FilesetResolver.forVisionTasks(config.wasmRoot);
  } catch (eFileset) {
    if (config.localOnly !== false) {
      throw visionMissingAsset(
        "本地视觉 WASM 缺失或不可用：" + config.wasmRoot + "（" + String(eFileset && eFileset.message ? eFileset.message : eFileset) + "）。仍可继续文字对话。",
        [
          config.wasmRoot + "/vision_wasm_internal.js",
          config.wasmRoot + "/vision_wasm_internal.wasm",
          config.wasmRoot + "/vision_wasm_nosimd_internal.js",
          config.wasmRoot + "/vision_wasm_nosimd_internal.wasm",
        ]
      );
    }
    throw eFileset;
  }
  visionStage("fileset", t, t0);

  t = performance.now();
  try {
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
  } catch (eModel) {
    if (config.localOnly !== false) {
      throw visionMissingAsset(
        "本地视觉模型缺失或不可用：" + config.modelUrl + "（" + String(eModel && eModel.message ? eModel.message : eModel) + "）。仍可继续文字对话。",
        [config.modelUrl]
      );
    }
    throw eModel;
  }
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
      var initError = {
        type: "error",
        message: String(error && error.message ? error.message : error),
      };
      if (error && error.code) initError.code = error.code;
      if (error && error.missingFiles) initError.missingFiles = error.missingFiles;
      self.postMessage(initError);
    }
    return;
  }

  if (message.type === "resetLK") {
    if (visionFlow) visionFlow.reset();
    return;
  }

  if (message.type === "close") {
    if (visionFlow) visionFlow.reset();
    visionFlow = null;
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
      var snapshot = visionPipeline.lastFrame || visionPipeline.debug();
      var admitted = isFrameAdmitted(snapshot);
      var head = null;
      try { head = headPose(face); } catch (e) { head = null; }
      var gaze = null;
      try { gaze = eyeGaze(face); } catch (e) { gaze = null; }
      var extras = {
        gaze: gaze,
        head: head,
        plan: plan,
        speaking: message.speaking === true,
        qualityReasons: snapshot.reasons || [],
        frameSeq: snapshot.frameSeq,
        cameraEpoch: snapshot.cameraEpoch,
      };
      if (visionFlow) extras.lk = visionFlow.update(bitmap, frame, snapshot, admitted, extras.speaking);
      var model = null;
      if (visionEmotion) {
        if (admitted) {
          // 准入帧才更新表情/事件；无脸也传 null，让 detector 按协议收尾活动。
          model = visionEmotion.update(frame.blendshapes || null, tMs, snapshot.quality, extras);
          if (model) {
            // 与主线程同序：先让 pipeline 外发 model_result，再回传 12 Hz state，
            // 这样两条路径在同一帧上的 vision seq 顺序一致。
            if (model.emit_model_result && model.labels.length > 0) {
              var payload = {
                t_ms: model.t_ms,
                labels: model.labels,
                model_version: model.model_version,
                quality: snapshot.quality,
                frameSeq: model.origin_frame_seq !== undefined ? model.origin_frame_seq : snapshot.frameSeq,
                cameraEpoch: model.origin_camera_epoch !== undefined ? model.origin_camera_epoch : snapshot.cameraEpoch,
              };
              var extended = [
                "regions", "asym", "intensity", "affect", "events", "blink", "gaze", "head",
                "emission_status", "label_version", "source", "baseline_frames",
              ];
              for (var i = 0; i < extended.length; i++) {
                if (model[extended[i]] !== undefined) payload[extended[i]] = model[extended[i]];
              }
              visionPipeline.pushModelResult(payload);
            }
            if (visionConfig && visionConfig.stateStream) {
              self.postMessage({ type: "state", state: Object.assign({}, model, { quality: snapshot.quality }) });
            }
          }
        } else if (snapshot.stale) {
          // 触发重校帧：不产生任何肯定观察，只撤销已送出的旧表达活动。
          var flushed = visionEmotion.update(null, tMs, "unavailable", extras);
          if (flushed && visionConfig && visionConfig.stateStream) {
            self.postMessage({ type: "state", state: Object.assign({}, flushed, { quality: "unavailable" }) });
          }
          if (visionEmotion.forceNextLabel) visionEmotion.forceNextLabel();
        }
      }
      // 会话聚合与 emotion/model 解耦：无脸/unavailable/emotion:false 也喂样本
      if (visionReporter) {
        var gazeX = gaze && Number.isFinite(gaze.gazeX) ? gaze.gazeX : null;
        visionReporter.push({
          tMs,
          face,
          quality: snapshot.quality,
          snapshot,
          model,
          gazeX,
          gazeSource: model && model.gaze ? model.gaze.source : (gaze ? gaze.source : null),
        });
      }
      // M4：页面开了调试面板时才回传判据快照
      if (visionConfig && visionConfig.debug) {
        self.postMessage({ type: "debug", debug: visionPipeline.debug() });
      }
    } catch (error2) {
      if (visionFlow) visionFlow.reset();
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