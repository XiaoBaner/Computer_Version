import { toAffectObservation, V1_FRAME_KEYS } from "../../vision/runtime/emit.js";

// 统一摄像头状态机（P1-04）：
// off / requesting / ready / on / denied / no-device / unsupported /
// insecure-context / disconnected / reconnecting / stopping / error。
export const CAMERA_STATES = Object.freeze([
  "off", "requesting", "ready", "on", "denied", "no-device", "unsupported",
  "insecure-context", "disconnected", "reconnecting", "stopping", "error",
]);

/**
 * 决定设置面板的 camera 值应触发什么动作。首次挂载时 want=true 必须显式返回
 * "enable"，不能把 want 当作已初始化而吞掉（P0-1：刷新/重挂载后恢复摄像头）。
 */
export function resolveCameraAction({ initialized = false, applied = null, want = false, canObserve = true } = {}) {
  if (!canObserve) return "none";
  if (!initialized) return want ? "enable" : "init-off";
  if (want === applied) return "none";
  return want ? "enable" : "disable";
}

export function cameraFailureState(error) {
  const name = error?.name;
  if (name === "NotAllowedError" || name === "SecurityError") return "denied";
  if (name === "NotFoundError" || name === "OverconstrainedError") return "no-device";
  if (name === "NotSupportedError") return "unsupported";
  return "error";
}

// 与 input.audio、startVision 共用同一个页面时钟，unavailable 的 t_ms 才能和
// 其它事件直接相减（clock.js 只在模块加载时取一次原点）。
export function bindDevices(bootstrap, session, {
  startCapture, startVision, onVisionObservation, onCameraState, nowMs = () => 0,
  shouldSuppressAudio, onMicrophoneState, onMicrophoneIntent, resetAudioEpoch, videoTimeoutMs = 3000,
}) {
  const microphone = document.querySelector("#microphone");
  const camera = document.querySelector("#camera");
  const status = document.querySelector("#device-status");
  const video = document.querySelector("#observation-video");
  const listeners = new AbortController();
  const insecureContext = typeof globalThis.isSecureContext === "boolean"
    && globalThis.isSecureContext === false;
  const canCapture = bootstrap.features.asr && Boolean(startCapture) && !insecureContext;
  const hasVisionApi = bootstrap.features.vision && Boolean(startVision);
  const canObserve = hasVisionApi && !insecureContext && Boolean(navigator.mediaDevices);
  const affectEnabled = bootstrap.features.vision_revision >= 2;
  let microphoneRequest = 0;
  let cameraRequest = 0;
  // 每次采集会话的代次；旧代次回调即使迟到也绝不能写进新会话（V010）。
  let cameraEpoch = 0;
  let cameraPromise = null;
  let cameraAbort = null;
  let cameraState = "off";
  let stopCapture;
  let stopVision;
  let cameraStream;
  // 已外发但尚未结束的表达/动作活动（按 kind），以及各作用域已发过的 unavailable，
  // 用于低光/失脸时只撤销一次、不伪造结束、不吞掉另一作用域的不可用事件。
  const outboundActivities = new Set();
  const unavailableScopes = new Set();
  // 是否已外发过可被后端采纳的 good affect_state（置信度达到服务端新鲜度门槛）。
  // 之后若进入低质，必须发协议 unavailable 撤销，不能让旧建议在低光里继续生效（V007）。
  let outboundGood = false;
  let audioSuppressed = false;
  let sendClosed = false;
  let visionSeq = 0;
  let reason;

  const CAMERA_STATUS = {
    off: canObserve ? "摄像头已关闭" : "摄像头不可用",
    requesting: "正在打开摄像头",
    ready: "摄像头就绪",
    on: "摄像头已开启",
    denied: "摄像头权限被拒绝",
    "no-device": "没有找到可用摄像头",
    unsupported: "浏览器不支持摄像头",
    "insecure-context": "需要 HTTPS 或 localhost 才能使用摄像头",
    disconnected: "摄像头已断开",
    reconnecting: "连接中断，摄像头已关闭",
    stopping: "正在关闭摄像头",
    error: "摄像头视觉不可用",
  };

  function updateStatus() {
    status.textContent = reason ?? [
      stopCapture ? "麦克风已开启" : "可用键盘输入",
      CAMERA_STATUS[cameraState] || "摄像头不可用",
    ].join(" · ");
  }

  function eventPhase(event) {
    return event?.state ?? event?.phase;
  }

  function trackOutboundEvents(events) {
    if (!Array.isArray(events)) return;
    for (const item of events) {
      const kind = item?.kind;
      if (typeof kind !== "string" || !kind) continue;
      const phase = eventPhase(item);
      if (phase === "start") outboundActivities.add(kind);
      else if (phase === "end") outboundActivities.delete(kind);
    }
  }

  function observe(event, scope = "observation") {
    // 关掉摄像头后仍可能有一条排队中的观察回调到达；除了撤回信号本身，
    // 一律不再上报，否则服务端会把 vision_at 重新置为可用、面板也会被回填。
    if (event.event !== "unavailable" && !camera.checked) return false;
    // 低质帧绝不能经观察通道送出肯定事件；无论它和情绪通道谁先到（V007）。
    if (scope !== "expression" && event.event !== "unavailable" && (event.quality ?? "good") !== "good") {
      return false;
    }
    if (event.event === "unavailable" && unavailableScopes.has(scope)) return false;
    const { reasons: _reasons, ...wireEvent } = event;
    const fields = affectEnabled ? wireEvent : Object.fromEntries(
      Object.entries(wireEvent).filter(([key]) => Object.prototype.hasOwnProperty.call(wireEvent, key) && V1_FRAME_KEYS.includes(key)),
    );
    if (session.emit("vision.event", { ...fields, seq: visionSeq++ })) {
      if (event.event === "unavailable") {
        unavailableScopes.add(scope);
        outboundGood = false;
      } else {
        unavailableScopes.clear();
        trackOutboundEvents(fields.events ?? event.events);
        if (scope === "expression" && event.event === "affect_state"
          && (event.quality ?? "good") === "good" && Number(event.confidence) >= 0.4) {
          outboundGood = true;
        }
      }
      return true;
    }
    return false;
  }

  function revokeExpression(state) {
    // 协议只支持 unavailable 作为不可用撤销；不伪造 end 事件，也不带 affect。
    observe({
      t_ms: Math.max(0, Math.round(state.t_ms ?? nowMs())),
      event: "unavailable",
      quality: "unavailable",
      confidence: 0,
    }, "expression");
    outboundActivities.clear();
    outboundGood = false;
  }

  function reportState(state) {
    if (!affectEnabled || !state) return;
    const quality = state.quality ?? "good";
    if (quality === "good") {
      if (state.affect) observe(toAffectObservation(state), "expression");
      return;
    }
    const events = Array.isArray(state.events) ? state.events : [];
    const closing = events.filter((item) => (
      item && typeof item.kind === "string" && outboundActivities.has(item.kind)
        && eventPhase(item) === "end"
    ));
    if (quality === "unavailable") {
      if (outboundActivities.size === 0 && closing.length === 0 && !outboundGood) return;
      revokeExpression(state);
      return;
    }
    if (quality === "low") {
      if (closing.length > 0 && state.affect) {
        // 低光用协议支持的 affect_state(low) + closing end 收尾，绝不伪造成 good。
        const observation = toAffectObservation({ ...state, events: closing, quality: "low" });
        observe(observation, "expression");
        outboundActivities.clear();
        outboundGood = false;
        return;
      }
      if (outboundGood) revokeExpression(state);
    }
  }

  function cameraUnavailable(force = false) {
    if (force) {
      unavailableScopes.clear();
      outboundActivities.clear();
      outboundGood = false;
    }
    observe({ t_ms: Math.max(0, Math.round(nowMs())), event: "unavailable", quality: "unavailable", confidence: 0 }, "availability");
  }

  function setCameraState(state, message = "", notify = true) {
    if (!CAMERA_STATES.includes(state)) throw new Error("unknown camera state: " + state);
    cameraState = state;
    if (message) reason = message;
    video.dispatchEvent(new CustomEvent("camera-state", { detail: { state, message } }));
    if (notify) onCameraState?.(state, message);
  }

  // 权限/硬件问题与模型、CDN 问题要分开说，否则离线演示时会被误导去重装驱动。
  function cameraFailure(error) {
    if (error?.name === "NotAllowedError" || error?.name === "SecurityError") {
      return "摄像头权限被拒绝，可在地址栏重新允许，仍可继续对话。";
    }
    if (error?.name === "NotFoundError") return "没有找到可用摄像头，仍可继续对话。";
    if (error?.name === "NotReadableError") return "摄像头被其他程序占用，仍可继续对话。";
    if (error?.name === "NotSupportedError") return "当前浏览器或环境不支持摄像头，仍可继续对话。";
    if (error?.name === "OverconstrainedError") return "没有找到符合要求的摄像头，仍可继续对话。";
    if (error?.name === "VideoNotReadyError") return "摄像头画面未能开始，仍可继续对话。";
    if (error?.name === "VisionModelMissingError" || error?.code === "VISION_LOCAL_ASSET_MISSING") {
      return String(error?.message || "本地视觉模型缺失或不可用，仍可继续文字对话。");
    }
    if (error?.code === "VISION_INIT_TIMEOUT") return "视觉模块初始化超时，仍可继续文字对话。";
    return "视觉模块未能启动（模型或网络），仍可继续对话。";
  }

  function stopCamera() {
    try { stopVision?.(); } catch (error) {}
    stopVision = undefined;
    cameraStream?.getTracks().forEach((track) => { try { track.stop(); } catch (error) {} });
    cameraStream = undefined;
    if (video) video.srcObject = null;
    // 关镜/断流/撤权后旧活动不再有效，等下一次显式开启重新累计。
    outboundActivities.clear();
    outboundGood = false;
  }

  function withTimeout(value, ms, name, signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { signal?.removeEventListener?.("abort", onAbort); } catch (e) {}
        if (error) reject(error); else resolve(result);
      };
      const onAbort = () => done(Object.assign(new Error("camera cancelled"), { name: "AbortError" }));
      if (signal?.aborted) return onAbort();
      try { signal?.addEventListener?.("abort", onAbort, { once: true }); } catch (e) {}
      const timer = setTimeout(
        () => done(Object.assign(new Error(name), { name })), ms,
      );
      Promise.resolve(value).then((result) => done(null, result), (error) => done(error));
    });
  }

  function waitForVideoReady(readySignal) {
    if (typeof video.readyState !== "number" || video.readyState >= 2) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { video.removeEventListener?.("loadeddata", onReady); video.removeEventListener?.("canplay", onReady); } catch (e) {}
        if (error) reject(error); else resolve();
      };
      const onReady = () => { if (video.readyState >= 2) done(); };
      const timer = setTimeout(() => done(Object.assign(new Error("camera video timeout"), { name: "VideoNotReadyError" })), videoTimeoutMs);
      try {
        video.addEventListener("loadeddata", onReady, { once: true, signal: readySignal });
        video.addEventListener("canplay", onReady, { once: true, signal: readySignal });
        readySignal?.addEventListener?.("abort", () => done(Object.assign(new Error("camera cancelled"), { name: "AbortError" })), { once: true });
      } catch (error) { done(error); }
    });
  }

  function disableCamera() {
    const active = camera.checked || cameraStream || stopVision || cameraState === "requesting" || cameraState === "stopping";
    cameraRequest += 1;
    try { cameraAbort?.abort(); } catch (error) {}
    cameraAbort = null;
    camera.checked = false;
    cameraPromise = null;
    if (!active && cameraState === "off") { updateStatus(); return Promise.resolve(false); }
    if (cameraState !== "off") setCameraState("stopping");
    cameraEpoch += 1;
    stopCamera();
    cameraUnavailable(true);
    reason = undefined;
    setCameraState("off");
    updateStatus();
    return Promise.resolve(true);
  }

  function enableCamera() {
    if (!canObserve) return Promise.resolve(false);
    if (cameraPromise && camera.checked) return cameraPromise;
    if (cameraState === "on" && cameraStream && stopVision && camera.checked) return Promise.resolve(true);
    camera.checked = true;
    const request = ++cameraRequest;
    const epoch = ++cameraEpoch;
    try { cameraAbort?.abort(); } catch (error) {}
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    cameraAbort = abort;
    stopCamera();
    reason = undefined;
    setCameraState("requesting");
    updateStatus();
    const promise = (async () => {
      const current = () => request === cameraRequest && camera.checked && !abort?.signal?.aborted;
      const liveTrack = (stream) => {
        const tracks = stream.getVideoTracks();
        return tracks.length > 0 && tracks.every((track) => track.readyState === "live");
      };
      const rollback = (stream) => {
        stream?.getTracks?.().forEach((track) => {
          if (track.readyState === "ended") return;
          try { track.stop(); } catch (error) {}
        });
      };
      let acquired = null;
      try {
        if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
          throw Object.assign(new Error("getUserMedia unavailable"), { name: "NotSupportedError" });
        }
        const stream = acquired = await navigator.mediaDevices.getUserMedia({ video: true });
        if (!current() || !liveTrack(stream)) {
          rollback(stream);
          return false;
        }
        cameraStream = stream;
        video.srcObject = stream;
        // Attach ended immediately so a device loss during video.play() or
        // model loading cannot be mistaken for a successful "on".
        for (const track of stream.getVideoTracks()) {
          track.addEventListener("ended", () => {
            if (request !== cameraRequest) return;
            cameraRequest += 1;
            cameraEpoch += 1;
            try { cameraAbort?.abort(); } catch (error) {}
            cameraAbort = null;
            camera.checked = false;
            cameraPromise = null;
            stopCamera();
            cameraUnavailable(true);
            reason = "摄像头已断开，可重新勾选。";
            setCameraState("disconnected", reason);
            updateStatus();
          }, { signal: listeners.signal });
        }
        await withTimeout(video.play(), videoTimeoutMs, "VideoNotReadyError", abort?.signal);
        if (!current() || !liveTrack(stream)) {
          if (cameraStream === stream) stopCamera();
          if (cameraStream === stream) rollback(stream);
          return false;
        }
        await waitForVideoReady(abort?.signal || listeners.signal);
        if (!current() || !liveTrack(stream)) {
          if (cameraStream === stream) { stopCamera(); rollback(stream); }
          return false;
        }
        const live = () => current() && epoch === cameraEpoch && cameraStream === stream && liveTrack(stream);
        const stop = await startVision(video, (event) => {
          if (!live()) return;
          const observation = { ...event, t_ms: Math.round(event.t_ms) };
          onVisionObservation?.(observation);
          // Device/stream unavailable and tracker unavailable share one
          // availability scope; expression revoke keeps its own scope so a
          // no-face frame can still close an outbound expression once.
          observe(observation, "availability");
        }, live, (state) => {
          if (!live()) return;
          reportState(state);
        }, { signal: abort?.signal, cameraEpoch: epoch });
        if (!live()) {
          try { stop?.(); } catch (error) {}
          if (cameraStream === stream) { stopCamera(); rollback(stream); }
          return false;
        }
        stopVision = stop;
        setCameraState("on");
        return true;
      } catch (error) {
        if (request !== cameraRequest) {
          rollback(acquired);
          return false;
        }
        camera.checked = false;
        try { cameraAbort?.abort(); } catch (e) {}
        cameraAbort = null;
        cameraEpoch += 1;
        stopCamera();
        rollback(acquired);
        cameraUnavailable(true);
        reason = cameraFailure(error);
        setCameraState(cameraFailureState(error), reason);
        return false;
      } finally {
        if (request === cameraRequest) {
          cameraPromise = null;
          cameraAbort = null;
          updateStatus();
        }
      }
    })();
    cameraPromise = promise;
    return promise;
  }

  document.querySelector("#microphone-option").hidden = !canCapture;
  document.querySelector("#camera-option").hidden = !canObserve;
  microphone.checked = camera.checked = false;
  if (hasVisionApi && insecureContext) {
    reason = "需要 HTTPS 或 localhost 才能使用摄像头。";
    setCameraState("insecure-context", reason);
  } else if (hasVisionApi && !insecureContext && !navigator.mediaDevices) {
    reason = "当前浏览器不支持摄像头，仍可继续对话。";
    setCameraState("unsupported", reason);
  }
  updateStatus();

  // ---- 麦克风：单一状态更新函数（01.2 第 1 条 / T001–T002） ----
  // 关麦时同步完成：标记用户意图（由 onMicrophoneIntent 回调写回）、使当前
  // 捕获批次失效、关发送闸、停轨道与 Worklet、清队列，最后刷新控件。
  function captureOptions(request) {
    return {
      onAudio: (frame, meta = {}) => {
        if (request !== microphoneRequest || sendClosed) return;
        const bypass = meta.bypassSuppress === true;
        const suppress = !bypass && !!shouldSuppressAudio?.();
        if (suppress) { audioSuppressed = true; return; }
        if (audioSuppressed || meta.batchStart) {
          audioSuppressed = false;
          resetAudioEpoch?.();
        }
        session.emit("input.audio", { ...frame });
      },
      onInterrupt: (turn) => {
        if (request === microphoneRequest && !sendClosed) session.interrupt("barge_in", turn);
      },
      getActiveTurn: session.getActiveTurn,
      // 自动监听且播报中才在采集层缓冲候选帧；其它时候直通。
      shouldBuffer: () => !!shouldSuppressAudio?.(),
      // 轨道被系统结束时采集层已 stop 并清了候选帧；这里同步界面状态。
      onEnded: () => {
        if (request !== microphoneRequest) return;
        microphoneRequest += 1;
        sendClosed = true;
        audioSuppressed = false;
        microphone.checked = false;
        stopCapture = undefined;
        onMicrophoneState?.(false, null);
        reason = "麦克风已断开，可重新勾选。";
        updateStatus();
      },
    };
  }

  function disableMicrophone(source = "user") {
    if (source === "user") onMicrophoneIntent?.(false, "user");
    microphoneRequest += 1; // 使当前批次和迟到的权限回调全部失效
    sendClosed = true;      // 同步关发送闸
    audioSuppressed = false;
    microphone.checked = false;
    const stop = stopCapture;
    stopCapture = undefined;
    try { stop?.(); } catch (error) {}
    reason = undefined;
    onMicrophoneState?.(false, null);
    updateStatus();
    return Promise.resolve(false);
  }

  function enableMicrophone(source = "user") {
    if (source === "user") onMicrophoneIntent?.(true, "user");
    if (!canCapture) return Promise.resolve(false);
    if (microphone.checked && stopCapture) return Promise.resolve(true);
    const request = ++microphoneRequest;
    microphone.checked = true;
    sendClosed = false;
    audioSuppressed = false;
    reason = undefined;
    // A new capture session starts a new audio epoch; seq is assigned only at
    // the transport boundary after a frame is actually sent.
    resetAudioEpoch?.();
    const promise = (async () => {
      try {
        const stop = await startCapture(captureOptions(request));
        if (request !== microphoneRequest || !microphone.checked || sendClosed) {
          // 权限挂起期间用户已关麦：迟到的轨道立即 stop，不申请不重试。
          try { stop?.(); } catch (error) {}
          return false;
        }
        stopCapture = stop;
        onMicrophoneState?.(true, null);
        return true;
      } catch (error) {
        if (request !== microphoneRequest) return false;
        microphone.checked = false;
        sendClosed = true;
        reason = "麦克风不可用，可继续键盘输入。";
        onMicrophoneState?.(false, error);
        return false;
      } finally {
        if (request === microphoneRequest) updateStatus();
      }
    })();
    updateStatus();
    return promise;
  }

  function clearCaptureBuffer() {
    try { stopCapture?.clearBuffer?.(); } catch (error) {}
  }

  microphone.addEventListener("change", () => {
    reason = undefined;
    if (microphone.checked) return enableMicrophone("user");
    return disableMicrophone("user");
  }, { signal: listeners.signal });
  camera.addEventListener("change", () => {
    if (camera.checked) return enableCamera();
    return disableCamera();
  }, { signal: listeners.signal });
  return {
    ready() {
      if (!camera.checked && canObserve) cameraUnavailable();
    },
    enableCamera,
    disableCamera,
    cameraState: () => cameraState,
    cameraEpoch: () => cameraEpoch,
    enableMicrophone,
    disableMicrophone,
    clearCaptureBuffer,
    microphoneOn: () => !!(microphone.checked && stopCapture),
    // P1-04: connection loss releases every local track and vision loop; the
    // user must visibly re-enable camera/microphone after reconnect.
    disconnect(message = "连接中断，摄像头与麦克风已关闭。") {
      microphoneRequest += 1;
      cameraRequest += 1;
      cameraEpoch += 1;
      sendClosed = true;
      try { cameraAbort?.abort(); } catch (error) {}
      cameraAbort = null;
      cameraPromise = null;
      const hadCamera = camera.checked || !!cameraStream || !!stopVision
        || cameraState === "requesting" || cameraState === "on";
      const hadMic = microphone.checked || !!stopCapture;
      microphone.checked = false;
      camera.checked = false;
      stopCapture?.();
      stopCapture = undefined;
      stopCamera();
      if (hadMic) onMicrophoneState?.(false, null);
      if (hadCamera) {
        cameraUnavailable(true);
        reason = message;
        setCameraState("disconnected", message);
      }
      updateStatus();
      return { camera: hadCamera, microphone: hadMic };
    },
    dispose() {
      microphoneRequest += 1;
      cameraRequest += 1;
      cameraEpoch += 1;
      sendClosed = true;
      try { cameraAbort?.abort(); } catch (error) {}
      cameraAbort = null;
      cameraPromise = null;
      camera.checked = false;
      microphone.checked = false;
      const wasActive = cameraState !== "off";
      listeners.abort();
      stopCapture?.();
      stopCapture = undefined;
      stopCamera();
      cameraUnavailable(true);
      reason = undefined;
      // Teardown is not a user toggle: do not notify the settings hook, so a
      // saved settings.camera=true survives reload / remount / page switch.
      if (wasActive) setCameraState("off", "", false);
      updateStatus();
    },
  };
}
