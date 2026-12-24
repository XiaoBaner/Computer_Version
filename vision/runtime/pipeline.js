/**
 * 主线程与 Worker 共用的流水线：一帧原始结果 → 零或一条观察值。
 *
 * 抽出来的原因：docs/demo-development-baseline.md §1.1 要求视觉检测在 Web Worker 里做，
 * 而 docs/weekend-modules.md §5 的回调形态与线程无关。两条路径必须产出**完全相同**的事件，
 * 所以判定逻辑只留这一份。
 *
 * 这里还负责"加载期校准"的生命周期：
 *   采样 1.5 s → 产出 52 维个人基线 → 之后持续检测条件漂移（光照/姿态/取景），
 *   漂移持续若干帧就自动重采一次基线（只留内存，不落库）。
 */

import { createSignalTracker, blendshapeMap } from "./signals.js";
import { createCalibration, isDrifted } from "./calibrate.js";

export function isFrameAdmitted(snapshot) {
  return Boolean(snapshot && snapshot.eligible === true && !snapshot.calibrating && !snapshot.stale);
}

export function createPipeline(options = {}) {
  const tracker = createSignalTracker({ thresholds: options.thresholds });

  // M2：加载期校准——复用同一条流水线采样，不额外加载模型
  const calibrationOptions = { durationMs: options.calibrateMs, thresholds: options.thresholds ?? {} };
  let calibration = options.calibrateMs > 0 ? createCalibration(calibrationOptions) : null;
  let calibrationReported = false;
  let calibrationSummary = null;
  // 联调五段：已采样 → 已计算 → 已接纳 → 已送达 → 已采用
  const counters = { sampled: 0, computed: 0, accepted: 0, delivered: 0, adopted: 0 };
  let lastFrameAt = null;
  let lastFrame = null;
  let frameSeq = 0;
  let cameraEpoch = Number.isFinite(options.cameraEpoch) ? options.cameraEpoch : 0;
  const expiredMs = Number.isFinite(options.expiredMs) ? options.expiredMs : 1000;
  // 独立看门狗：完全停帧时不能等下一帧到达才撤销旧状态（05.1.4 / V013）。
  // 计时器与时钟可注入，测试用假钟和假计时器即可精确验证 1000/1001ms 边界。
  const clockNow = typeof options.now === "function"
    ? options.now
    : () => (typeof performance !== "undefined" && typeof performance.now === "function"
      ? performance.now()
      : Date.now());
  function defaultSetTimer(fn, ms) {
    if (typeof setTimeout === "function") {
      const id = setTimeout(fn, ms);
      if (id && typeof id.unref === "function") id.unref();
      return id;
    }
    return null;
  }
  function defaultClearTimer(id) {
    if (typeof clearTimeout === "function") clearTimeout(id);
  }
  const timerSet = typeof options.setTimeout === "function" ? options.setTimeout : defaultSetTimer;
  const timerClear = typeof options.clearTimeout === "function" ? options.clearTimeout : defaultClearTimer;
  const watchdogEnabled = options.watchdog !== false && Number.isFinite(expiredMs) && expiredMs > 0;
  let watchdogTimer = null;
  let watchdogSeenAt = null;
  let watchdogFrameT = null;
  let expiredSinceLastFrame = false;
  let driftStreak = 0;
  const driftFrames = Math.max(1, options.driftFrames ?? 5);
  // 异步模型结果只能引用本代次内曾经满足准入条件的帧；只保留有界历史，
  // 防止旧帧/旧代次结果写进新会话（V010）。
  const frameStates = new Map();
  const maxFrameStates = 128;
  // 兼容旧调用：从未喂过帧、也没有换过代次时允许无帧标识的 model_result；
  // 一旦有过帧、reset 或代次切换，迟到结果必须带可验证的当前帧标识。
  let allowUnframedModelResult = true;

  function rememberFrame(snapshot) {
    frameStates.set(snapshot.frameSeq, snapshot);
    while (frameStates.size > maxFrameStates) {
      const oldest = frameStates.keys().next().value;
      frameStates.delete(oldest);
    }
  }

  function clearWatchdog() {
    if (watchdogTimer !== null) {
      try { timerClear(watchdogTimer); } catch { /* ignore */ }
      watchdogTimer = null;
    }
  }

  function armWatchdog(frameTMs) {
    clearWatchdog();
    if (!watchdogEnabled || expiredSinceLastFrame) return;
    if (calibration && !calibrationReported) return;
    watchdogSeenAt = clockNow();
    watchdogFrameT = frameTMs;
    watchdogTimer = timerSet(fireWatchdog, expiredMs + 1);
    if (watchdogTimer === undefined) watchdogTimer = null;
  }

  function fireWatchdog() {
    watchdogTimer = null;
    if (!watchdogEnabled || expiredSinceLastFrame) return;
    if (calibration && !calibrationReported) return; // 校准期内绝不外发观察
    const now = clockNow();
    const elapsed = watchdogSeenAt === null ? expiredMs + 1 : now - watchdogSeenAt;
    if (elapsed <= expiredMs) {
      // 假钟/系统时钟尚未跨过严格大于 expiredMs 的边界：补一次定时
      watchdogTimer = timerSet(fireWatchdog, expiredMs + 1 - Math.max(0, elapsed));
      if (watchdogTimer === undefined) watchdogTimer = null;
      return;
    }
    tracker.reset();
    expiredSinceLastFrame = true;
    const expiredAt = (watchdogFrameT === null ? 0 : watchdogFrameT) + elapsed;
    lastFrameAt = expiredAt;
    counters.computed += 1;
    const expired = {
      t_ms: expiredAt,
      event: "unavailable",
      quality: "unavailable",
      confidence: 0,
      reasons: ["expired"],
    };
    const base = tracker.debug();
    const snapshot = makeSnapshot(base, {
      cameraEpoch,
      frameSeq,
      t_ms: expiredAt,
      face: false,
      quality: "unavailable",
      reasons: ["expired"],
      calibrating: false,
      stale: false,
      eligible: false,
      driftStreak,
      unavailableReason: "expired",
    });
    lastFrame = snapshot;
    rememberFrame(snapshot);
    if (options.onObservation) { options.onObservation(expired); counters.delivered += 1; }
    if (options.onDebug) options.onDebug(snapshot, expired);
  }

  function driftSample(snapshot) {
    return {
      brightness: snapshot.brightness,
      yawSigned: snapshot.yawSigned,
      faceRatio: snapshot.faceRatio,
    };
  }

  /** 漂移持续 driftFrames 帧 → 重新采一次基线（旧基线先留用，新基线到了再替换） */
  function checkDrift(snapshot) {
    if (!calibration || !calibrationReported || !calibrationSummary) return null;
    // 无脸帧不参与构图漂移统计：缺脸时亮度/脸框/偏航本来就不该和基线比，
    // 否则持续丢脸会被误判成"光照变化"而反复重校。无脸计时由 signal tracker 独立负责。
    if (!snapshot || snapshot.face !== true) {
      driftStreak = 0;
      return null;
    }
    const drift = isDrifted(driftSample(snapshot), calibrationSummary, options.driftThresholds);
    driftStreak = drift.stale ? driftStreak + 1 : 0;
    if (driftStreak < driftFrames) return null;
    driftStreak = 0;
    calibration = createCalibration(calibrationOptions);
    calibrationReported = false;
    calibrationSummary = null;
    options.onCalibrationStale?.(drift.reasons);
    return drift.reasons ?? [];
  }

  function makeSnapshot(base, fields) {
    const reasons = Object.freeze([...(base?.reasons ?? fields.reasons ?? [])]);
    const snapshot = {
      ...base,
      ...fields,
      reasons,
    };
    if (snapshot.face !== true) {
      snapshot.face = false;
      snapshot.gazeX = null;
      snapshot.gazeY = null;
      snapshot.lookingAtCamera = false;
      snapshot.brightness = snapshot.brightness ?? null;
      if (snapshot.faceRatio === undefined) snapshot.faceRatio = 0;
      if (snapshot.centerX === undefined) snapshot.centerX = 0.5;
      if (snapshot.centerY === undefined) snapshot.centerY = 0.5;
    }
    return Object.freeze(snapshot);
  }

  function unavailableReasonFor({ expired, face, reasons, quality }) {
    if (expired) return "expired";
    if (!face) return "no_face";
    if (quality === "low" || quality === "unavailable") return reasons?.[0] ?? "quality";
    return null;
  }

  return {
    /**
     * @param {{t_ms:number, landmarks:object[]|null, blendshapes:object[]|null, brightness:number|null}} frame
     * @returns {{t_ms:number,event:string,quality:string,confidence:number}|null}
     */
    feed(frame) {
      counters.sampled += 1;
      frameSeq += 1;
      allowUnframedModelResult = false;
      clearWatchdog();
      const wasExpired = expiredSinceLastFrame;
      expiredSinceLastFrame = false;
      const gap = lastFrameAt === null ? 0 : frame.t_ms - lastFrameAt;
      lastFrameAt = frame.t_ms;
      // 校准窗口内不对外发事件：此时还没有个人基线，"没动"也可能被判成转头
      const calibratingAtStart = Boolean(calibration && !calibrationReported);
      // 断流/关镜：超过 expiredMs 没有新帧，先作废旧状态并明确报 expired，
      // 不能把"很久没数据"混在"低质"或"无脸"里。
      // 校准期内则绝不外发任何观察（包括 unavailable），但仍把该帧送入校准采样。
      // 看门狗已在外发过同一段断流的 expired 时，恢复帧不再重复报，直接重建成新状态。
      if (gap > expiredMs) {
        tracker.reset();
        if (!calibratingAtStart && !wasExpired) {
          counters.computed += 1;
          const expired = { t_ms: frame.t_ms, event: "unavailable", quality: "unavailable", confidence: 0, reasons: ["expired"] };
          const base = tracker.debug();
          const snapshot = makeSnapshot(base, {
            cameraEpoch,
            frameSeq,
            t_ms: frame.t_ms,
            face: false,
            quality: "unavailable",
            reasons: ["expired"],
            calibrating: false,
            stale: false,
            eligible: true,
            driftStreak,
            unavailableReason: "expired",
          });
          lastFrame = snapshot;
          rememberFrame(snapshot);
          expiredSinceLastFrame = true;
          if (options.onObservation) { options.onObservation(expired); counters.delivered += 1; }
          if (options.onDebug) options.onDebug(snapshot, expired);
          return expired;
        }
      }
      const pushed = tracker.push(frame);
      counters.computed += 1;
      const snapshot = tracker.debug();

      let observation = pushed;
      let staleReasons = null;
      let revocation = null;
      if (calibration && !calibrationReported) {
        calibration.add({
          t_ms: frame.t_ms,
          face: snapshot.face,
          quality: snapshot.quality,
          faceRatio: snapshot.faceRatio,
          brightness: snapshot.brightness,
          yaw: snapshot.yawSigned ?? snapshot.yaw,
          centerX: snapshot.centerX,
          gazeX: snapshot.gazeX,
          // 52 维原值：基线靠它才存在（没有 blendshape 时退化为只做画质校准）
          values: frame.blendshapes ? blendshapeMap(frame.blendshapes) : null,
        });
        if (calibration.done()) {
          calibrationReported = true;
          calibrationSummary = calibration.result();
          // 校准结束：先清掉校准期间的内部状态（否则"校准中已经在转头"会残留），
          // 再应用个人偏航基线。正脸不等于 0 度，这是每个人的差异。
          tracker.reset();
          tracker.setYawBaseline(
            calibrationSummary?.yawBaseline?.signed ??
            calibrationSummary?.baseline?.yaw?.signed ??
            0
          );
          options.onCalibration?.(calibrationSummary);
        }
        // 初始校准帧（包括刚好完成校准的这一帧）一律不准出：
        // 本帧开始仍在校准，下一张有效帧才允许对外。
        observation = null;
      } else if (calibration) {
        staleReasons = checkDrift(snapshot);
        if (staleReasons) {
          // 触发重校的帧本身不产生任何肯定观察；但重校优先撤销已送出的旧状态，
          // 不等待新基线：当帧发出一条协议 unavailable 撤销（05.1.2 / V009）。
          observation = null;
          revocation = {
            t_ms: frame.t_ms,
            event: "unavailable",
            quality: "unavailable",
            confidence: 0,
            reasons: ["recalibration", ...staleReasons],
          };
        }
      }

      // 触发重校后 calibration 已重置，需要从状态重新判断本帧的准入。
      const staleTriggered = Boolean(
        calibration && !calibrationReported && !calibratingAtStart
      );
      const blockedCalibration = calibratingAtStart || staleTriggered;
      const eligible = !blockedCalibration;
      // 校准帧的观察已在上面清空；这里只保留非校准期的观察。
      if (blockedCalibration) observation = null;
      const frameSnapshot = makeSnapshot(snapshot, {
        cameraEpoch,
        frameSeq,
        t_ms: frame.t_ms,
        face: snapshot.face === true,
        quality: snapshot.quality ?? "unavailable",
        calibrating: blockedCalibration,
        stale: staleTriggered,
        eligible,
        driftStreak,
        staleReasons: Object.freeze([...(staleReasons ?? [])]),
        reasons: snapshot.reasons ?? [],
        unavailableReason: unavailableReasonFor({
          expired: false,
          face: snapshot.face === true,
          reasons: snapshot.reasons ?? [],
          quality: snapshot.quality,
        }),
      });
      lastFrame = frameSnapshot;
      rememberFrame(frameSnapshot);

      if (blockedCalibration) {
        if (revocation) {
          // 重校触发帧可以发协议撤销，但绝不发任何肯定观察。
          counters.delivered += 1;
          if (options.onObservation) options.onObservation(revocation);
          if (options.onDebug) options.onDebug(frameSnapshot, revocation);
          armWatchdog(frame.t_ms);
          return revocation;
        }
        // 判据照常回传（页面要显示"校准中"），但不发任何肯定观察
        if (options.onDebug) options.onDebug(frameSnapshot, null);
        armWatchdog(frame.t_ms);
        return null;
      }
      if (observation && observation.quality !== "unavailable") counters.accepted += 1;
      if (observation && options.onObservation) { options.onObservation(observation); counters.delivered += 1; }
      // M4：每帧都回调判据快照（与是否发事件无关），供调试面板展示依据
      if (options.onDebug) options.onDebug(frameSnapshot, observation);
      armWatchdog(frame.t_ms);
      return observation;
    },

    /** 扩类/表情结果：label 与 model_version 的约束见 contracts/events.v1.json */
    pushModelResult(payload) {
      // 校准还没结束就拿到了表情标签：此时还没有个人基线，先不对外发，
      // 否则开局会先冒一条 model_result（neutral），看着像"系统自己判断了情绪"
      if (calibration && !calibrationReported) return null;
      const hasSeq = Boolean(payload && payload.frameSeq !== undefined);
      const hasEpoch = Boolean(payload && payload.cameraEpoch !== undefined);
      // 当前代次永远以 pipeline 为准；旧代次 payload 即使帧序碰巧相同也丢弃。
      if (hasEpoch && payload.cameraEpoch !== cameraEpoch) return null;
      if (!lastFrame) {
        if (!allowUnframedModelResult || hasSeq || hasEpoch) return null;
      } else {
        // 异步结果只能在当前帧仍满足准入条件、且最近一帧质量/人脸合格时落地。
        if (lastFrame.cameraEpoch !== cameraEpoch) return null;
        if (lastFrame.eligible !== true || lastFrame.stale === true) return null;
        if (lastFrame.quality !== "good" || lastFrame.face !== true) return null;
        if (hasSeq) {
          const origin = frameStates.get(payload.frameSeq);
          if (!origin) return null;
          if (origin.cameraEpoch !== cameraEpoch) return null;
          if (origin.eligible !== true || origin.stale === true) return null;
          if (origin.quality !== "good" || origin.face !== true) return null;
        }
      }
      const observation = tracker.pushModelResult(payload);
      if (observation) {
        counters.accepted += 1;
        counters.adopted += 1;
      }
      if (observation && options.onObservation) { options.onObservation(observation); counters.delivered += 1; }
      return observation;
    },

    /** 提前结束校准（例如用户提前关闭摄像头） */
    finishCalibration() {
      if (calibration && !calibrationReported) {
        calibrationReported = true;
        calibration.finish?.();
        calibrationSummary = calibration.result();
        tracker.reset();
        tracker.setYawBaseline(
          calibrationSummary?.yawBaseline?.signed ??
          calibrationSummary?.baseline?.yaw?.signed ??
          0
        );
        options.onCalibration?.(calibrationSummary);
      }
    },

    /** 更新相机代次（重连/换设备时递增）；旧代次的迟到结果不会再通过准入 */
    setCameraEpoch(epoch) {
      if (Number.isFinite(epoch) && epoch !== cameraEpoch) {
        cameraEpoch = epoch;
        // 旧代次的帧、活动状态与基线全部作废；新代次需要重新准入/校准。
        clearWatchdog();
        expiredSinceLastFrame = false;
        tracker.reset();
        lastFrame = null;
        lastFrameAt = null;
        driftStreak = 0;
        frameStates.clear();
        allowUnframedModelResult = false;
        if (options.calibrateMs > 0) {
          calibration = createCalibration(calibrationOptions);
          calibrationReported = false;
          calibrationSummary = null;
        }
      }
      return cameraEpoch;
    },

    get cameraEpoch() {
      return cameraEpoch;
    },

    get lastFrame() {
      return lastFrame;
    },

    /** 五段计数快照（只读副本，联调/测试用） */
    get counters() {
      return { ...counters };
    },

    resetCounters() {
      for (const key of Object.keys(counters)) counters[key] = 0;
    },

    /** 当前的 52 维基线（可能为 null） */
    /** 是否还在校准窗口内（此时不应发任何事件，包括 model_result） */
    get calibrating() {
      return Boolean(calibration && !calibrationReported);
    },

    get baseline() {
      return calibrationSummary?.baseline ?? null;
    },

    /** 偏航基线（只要校准期间看到过脸就有） */
    get yawBaseline() {
      return calibrationSummary?.yawBaseline ?? null;
    },

    /** 最近一帧的判据快照（含准入状态） */
    debug() {
      return lastFrame ?? tracker.debug();
    },

    reset() {
      clearWatchdog();
      expiredSinceLastFrame = false;
      tracker.reset();
      lastFrame = null;
      lastFrameAt = null;
      driftStreak = 0;
      frameStates.clear();
      allowUnframedModelResult = false;
    },

    get state() {
      return tracker.state;
    },
  };
}
