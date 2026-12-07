// 右侧「微表情识别」面板：本机摄像头画面 + 每帧 CV 判据快照。
//
// 数据来源：startVision 的 onDebug / onObservation / onCalibration / onStats。
// onDebug、onCalibration、onStats 只在本页展示，不进入 wire contract；
// onObservation 的正式字段（t_ms/event/quality/confidence，以及 model_result 的
// labels/model_version）按 contracts/events.v1.json 随 vision.event 上行。
// 分类显示遵循公开分类阈值，对话用的弱候选不在这里显示为已判定。

import { createAffectTrend } from "./affect-trend.mjs";

const QUALITY_LABEL = { good: "好", low: "偏低", unavailable: "不可用" };
// vision/training/labels.json 的八类面部表情标注。
const LABEL_LABEL = {
  neutral: "中性", happiness: "高兴", surprise: "惊讶", sadness: "悲伤",
  anger: "愤怒", disgust: "厌恶", fear: "恐惧", contempt: "轻蔑",
};
const EVENT_LABEL = {
  mouth_motion: "嘴部动作", mouth_pause: "嘴部动作停顿", head_turn: "转头",
  model_result: "表情分类", unavailable: "不可用", brow_flash: "抬眉", smile_onset: "微笑开始",
  lip_press: "抿唇", gaze_aversion: "移开视线", nod: "点头", blink: "眨眼",
};
export const visionEventName = (event) => EVENT_LABEL[event] ?? event;
export const visionQualityName = (quality) => QUALITY_LABEL[quality] ?? quality;
const CLASSIFICATION_MIN_SCORE = 0.5;
const CLASSIFICATION_TTL_MS = 1500;
// 低证据时不给结论：动作直算的效价需要置信度撑腰（见 vision/runtime/emotion/affect.js）。
const AFFECT_MIN_CONFIDENCE = 0.2;
const AFFECT_TRAIL_MAX = 120;
const CAMERA_LABEL = {
  off: "摄像头未开启", starting: "正在打开摄像头…", on: "摄像头已开启",
};
// affect.js 的证据是 blendshape 名；面板给中文，答辩时不用再解释英文。
const EVIDENCE_LABEL = {
  mouthSmile: "嘴角上扬", mouthDimple: "酒窝", cheekSquint: "脸颊收紧",
  browInnerUp: "内眉抬起", mouthFrown: "嘴角下垂", noseSneer: "鼻翼皱起",
  mouthPress: "抿唇", jawOpen: "张口", eyeWide: "睁眼",
  browOuterUp: "外眉抬起", mouthStretch: "嘴角拉伸",
};
const evidenceName = (key) => EVIDENCE_LABEL[key.replace(/(Left|Right)$/, "")] ?? key;

const percent = (value) => `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
const fixed = (value, digits = 1) => (Number.isFinite(value) ? value.toFixed(digits) : "—");
const degrees = (yaw) => `${fixed((Math.abs(yaw) * 180) / Math.PI, 1)}°`;

function publicClassification(entry) {
  if ((entry.classification_status !== undefined && entry.classification_status !== "ok") ||
      entry.quality !== "good" ||
      typeof entry.model_version !== "string" || !entry.model_version.trim() ||
      !Array.isArray(entry.labels) || !entry.labels.length) return null;
  let best;
  let tied = false;
  for (const label of entry.labels) {
    if (!label || typeof label.label_id !== "string" || !Object.hasOwn(LABEL_LABEL, label.label_id) ||
        !Number.isFinite(label.score) || label.score < 0 || label.score > 1) return null;
    if (!best || label.score > best.score) {
      best = label;
      tied = false;
    } else if (label.score === best.score && label.label_id !== best.label_id) {
      tied = true;
    }
  }
  return !tied && best.score >= CLASSIFICATION_MIN_SCORE
    ? { name: LABEL_LABEL[best.label_id], score: best.score, version: entry.model_version,
        labels: entry.labels.map((item) => ({ label_id: item.label_id, score: item.score })) } : null;
}

export function createVisionPanel({ onAffect = () => {} } = {}) {
  const panel = document.querySelector("#vision-panel");
  const summary = document.querySelector("#vision-summary");
  const frame = document.querySelector("#camera-frame");
  const placeholder = document.querySelector("#camera-placeholder");
  const metrics = document.querySelector("#vision-metrics");
  const cv = document.querySelector("#vision-cv");
  const eventList = document.querySelector("#vision-events");
  const video = document.querySelector("#observation-video");
  const affectNote = document.querySelector("#affect-note");
  const affectTrail = document.querySelector("#affect-trail");
  const affectDot = document.querySelector("#affect-dot");
  const trend = createAffectTrend();

  let camera = "off";
  let cameraMessage = "";
  let debug = null;
  let stats = null;
  let observation = null;
  let observationAt = 0;
  let calibration = null;
  let modelResult = null;
  let latestModelMs = -1;
  let revokedMs = -1;
  let expiryTimer;
  let pending = false;
  let directAffect;
  let affectTimer;
  let lastAffectMs = -1;
  const trailPoints = [];

  const cells = new Map();
  const cvCells = new Map();

  function row(dl, label, key, { meter = false } = {}) {
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = label;
    dd.textContent = "—";
    let fill;
    let text;
    if (meter) {
      const bar = document.createElement("span");
      bar.className = "meter";
      fill = document.createElement("span");
      // 摄像头未开时 render 可能还没跑过；先给 0 宽度，别让空轨道看起来像满格。
      fill.style.width = "0%";
      bar.append(fill);
      text = document.createElement("b");
      dd.replaceChildren(bar, text);
    }
    dl.append(dt, dd);
    cells.set(key, { dd, fill, text });
    return dd;
  }

  for (const [label, key] of [
    ["识别事件", "event"], ["质量", "quality"], ["置信度", "confidence"],
    ["人脸", "face"], ["画面占比", "ratio"], ["嘴部开合", "mouth"],
    ["头部偏转", "yaw"], ["视线", "gaze"], ["亮度", "brightness"],
    ["表情分类", "emotion"], ["情绪效价", "valence"], ["唤醒度", "arousal"],
    ["效价置信度", "affectConfidence"], ["效价来源", "affectSource"],
    ["主要动作", "affectEvidence"], ["检测帧率", "fps"],
  ]) {
    row(metrics, label, key, { meter: ["confidence", "mouth", "ratio", "arousal", "affectConfidence"].includes(key) });
  }
  for (const [label, key] of [
    ["原始嘴部值", "raw"], ["平滑嘴部值", "smoothed"], ["嘴上阈值", "above"],
    ["跟踪帧数", "frames"], ["窗口内活动占比", "active"], ["人脸中心 X", "center"],
    ["视线 Y", "gazeY"], ["判定原因", "reasons"], ["画面校准", "calibration"],
    ["分类标签", "labels"], ["类别分布", "distribution"], ["模型版本", "model"], ["最近帧时间", "time"],
  ]) {
    const dt = document.createElement("dt");
    const dd = document.createElement("dd");
    dt.textContent = label;
    dd.textContent = "—";
    cv.append(dt, dd);
    cvCells.set(key, { dd });
  }

  function set(key, value, ratio) {
    const cell = cells.get(key);
    if (!cell) return;
    if (cell.fill && ratio !== undefined) {
      cell.fill.style.width = percent(ratio);
      cell.text.textContent = value;
    } else {
      cell.dd.textContent = value;
    }
  }

  function setCv(key, value) {
    const cell = cvCells.get(key);
    if (cell) cell.dd.textContent = value;
  }

  // 没有新快照时把所有格子清回“—”，避免关掉摄像头后仍展示上一帧的判据。
  function resetRows() {
    for (const cell of cells.values()) {
      if (cell.fill) {
        cell.fill.style.width = "0%";
        cell.text.textContent = "—";
      } else {
        cell.dd.textContent = "—";
      }
    }
    for (const cell of cvCells.values()) cell.dd.textContent = "—";
  }

  function clearClassification() {
    clearTimeout(expiryTimer);
    modelResult = null;
  }

  function revokeClassification(capturedMs) {
    // 没有采集时间的本地调试快照也能撤回当前分类，但不能把旧帧重新放行。
    revokedMs = Math.max(revokedMs, capturedMs ?? latestModelMs);
    if (capturedMs !== null && capturedMs < latestModelMs) return false;
    clearClassification();
    return true;
  }

  function renderClassification() {
    const current = camera === "on" && modelResult && performance.now() < modelResult.expiresAt
      ? modelResult : null;
    set("emotion", current ? `${current.name} · ${percent(current.score)}` : camera === "on" ? "未判定" : "—");
    // 效价只认动作直算（affect.js）。标签反推是循环论证，面板上不再用它兜底。
    const affect = directAffect?.value ?? null;
    const weak = Boolean(affect) && affect.confidence < AFFECT_MIN_CONFIDENCE;
    set("valence", affect && !weak
      ? `${affect.valence > 0 ? "+" : ""}${fixed(affect.valence, 2)} · ${
        affect.valence > 0.15 ? "偏积极" : affect.valence < -0.15 ? "偏消极" : "中性"}`
      : affect ? "证据不足" : "—");
    set("arousal", affect ? percent(affect.arousal) : "—", affect?.arousal);
    set("affectConfidence", affect ? percent(affect.confidence) : "—", affect?.confidence ?? 0);
    set("affectSource", affect?.source ?? "—");
    set("affectEvidence", affect?.evidence?.length
      ? affect.evidence.map((item) => `${evidenceName(item.key)} ${fixed(item.contribution, 2)}`).join(" · ")
      : "—");
    renderAffectMap(affect);
    setCv("labels", current?.name ?? "—");
    setCv("distribution", current
      ? current.labels.map((item) => `${LABEL_LABEL[item.label_id] ?? item.label_id} ${percent(item.score)}`).join(" · ")
      : "—");
    setCv("model", current?.version ?? "—");
  }

  function renderAffectMap(affect) {
    if (!affect) {
      trailPoints.length = 0;
      affectTrail.setAttribute("d", "");
      affectDot.hidden = true;
      affectNote.textContent = camera === "on" ? "等待面部动作" : "等待摄像头";
      return;
    }
    const x = 120 + affect.valence * 100;
    const y = 75 - affect.arousal * 60;
    const last = trailPoints.at(-1);
    if (!last || Math.hypot(last[0] - x, last[1] - y) > 0.6) {
      trailPoints.push([x, y]);
      if (trailPoints.length > AFFECT_TRAIL_MAX) trailPoints.shift();
    }
    affectTrail.setAttribute("d", trailPoints
      .map(([px, py], index) => `${index === 0 ? "M" : "L"}${px.toFixed(1)} ${py.toFixed(1)}`)
      .join(" "));
    affectDot.hidden = false;
    affectDot.setAttribute("cx", x.toFixed(1));
    affectDot.setAttribute("cy", y.toFixed(1));
    affectDot.dataset.weak = String(affect.confidence < AFFECT_MIN_CONFIDENCE);
    affectNote.textContent = affect.confidence < AFFECT_MIN_CONFIDENCE
      ? "证据不足 · 面部动作不明显"
      : `${affect.valence > 0 ? "+" : ""}${fixed(affect.valence, 2)} 效价 · ${
        percent(affect.arousal)} 唤醒 · 置信 ${percent(affect.confidence)}`;
  }

  function render() {
    pending = false;
    const snapshot = debug;
    frame.dataset.camera = camera;
    panel.dataset.camera = camera;
    placeholder.textContent = cameraMessage || CAMERA_LABEL[camera] || "摄像头未开启";

    // 1.5 秒内没有新观察就当作“跟踪中”，别把上一次事件一直当成当前事件。
    const fresh = Boolean(observation) && performance.now() - observationAt < 1500;
    const showConfidence = fresh && observation.event !== "model_result";
    if (camera === "on" && snapshot) {
      summary.textContent = snapshot.face && snapshot.quality === "good" ? "摄像头已开启" : "暂时没看清";
    } else if (camera === "on") {
      summary.textContent = "摄像头已开启，正在启动人脸识别…";
    } else {
      summary.textContent = cameraMessage || CAMERA_LABEL[camera] || "摄像头未开启";
    }

    if (!snapshot) {
      resetRows();
      set("face", camera === "on" ? "识别中…" : "—");
      renderClassification();
      return;
    }
    set("event", fresh ? (EVENT_LABEL[observation.event] ?? observation.event)
      : camera === "on" ? "跟踪中" : "未触发");
    set("quality", QUALITY_LABEL[snapshot.quality] ?? snapshot.quality);
    set("confidence", showConfidence ? percent(observation.confidence) : "—",
      showConfidence ? observation.confidence : 0);
    set("face", snapshot.face ? "有" : "无");
    set("ratio", percent(snapshot.faceRatio), snapshot.faceRatio);
    set("mouth", fixed(snapshot.smoothed, 3), snapshot.smoothed);
    set("yaw", degrees(snapshot.yaw));
    set("gaze", snapshot.gazeX === null || snapshot.gazeX === undefined ? "—"
      : `${fixed(snapshot.gazeX, 2)}${snapshot.lookingAtCamera ? " · 看向镜头" : ""}`);
    set("brightness", snapshot.brightness === null || snapshot.brightness === undefined
      ? "—" : Math.round(snapshot.brightness));
    renderClassification();
    set("fps", stats ? `${stats.fps} 帧/秒` : "—");

    setCv("raw", fixed(snapshot.raw, 3));
    setCv("smoothed", fixed(snapshot.smoothed, 3));
    setCv("above", fixed(snapshot.mouthAbove, 3));
    setCv("frames", snapshot.window?.frames ?? "—");
    setCv("active", snapshot.window?.activeRatio === undefined
      ? "—" : percent(snapshot.window.activeRatio));
    setCv("center", fixed(snapshot.centerX, 3));
    setCv("gazeY", snapshot.gazeY === null || snapshot.gazeY === undefined
      ? "—" : fixed(snapshot.gazeY, 2));
    setCv("reasons", snapshot.reasons?.length ? snapshot.reasons.join("、") : "无");
    setCv("time", snapshot.t_ms === undefined ? "—" : `${Math.round(snapshot.t_ms)} ms`);
    if (calibration) {
      const parts = [calibration.verdict ?? (calibration.ok ? "good" : "unavailable")];
      if (calibration.visibility !== undefined) parts.push(`可见度${percent(calibration.visibility)}`);
      if (calibration.guidance?.lighting) parts.push({ ok: "光线正常", dark: "偏暗", bright: "偏亮", unknown: "光线未知" }[calibration.guidance.lighting] ?? calibration.guidance.lighting);
      if (calibration.guidance?.lookAt) parts.push({ center: "位于画面中央", left_of_frame: "偏左", right_of_frame: "偏右" }[calibration.guidance.lookAt] ?? calibration.guidance.lookAt);
      setCv("calibration", parts.join(" · "));
      summary.title = calibration.advice ?? "";
    }
  }

  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(render);
  }

  function appendEvent(entry) {
    const line = document.createElement("li");
    const quality = QUALITY_LABEL[entry.quality] ?? entry.quality;
    const fields = [EVENT_LABEL[entry.event] ?? entry.event, `质量${quality}`];
    if (entry.event !== "model_result") fields.push(`置信度${percent(entry.confidence)}`);
    line.textContent = [...fields, `${Math.round(entry.t_ms)} ms`].join(" · ");
    eventList.append(line);
    while (eventList.children.length > 8) eventList.firstElementChild.remove();
  }

  function setCamera(state = "off", message = "") {
    camera = state;
    cameraMessage = message;
    if (camera !== "on") {
      // 关摄像头等于撤回同意：判据、标签、统计、校准和事件记录一起清空，
      // 重新打开时不能把上次的结果当成当前结果。
      debug = null;
      observation = null;
      clearClassification();
      latestModelMs = -1;
      revokedMs = -1;
      stats = null;
      calibration = null;
      eventList.replaceChildren();
      resetAffect();
      lastAffectMs = -1;
      trend.clear();
      summary.title = "";
    }
    schedule();
  }
  video.addEventListener("camera-state", ({ detail }) => setCamera(detail?.state, detail?.message));

  function resetAffect() {
    clearTimeout(affectTimer);
    if (!directAffect) return;
    directAffect = undefined;
    onAffect(null);
  }

  return {
    show(visible = true) {
      panel.hidden = !visible;
    },
    setCamera,
    resetHistory() {
      trend.clear({ all: true });
    },
    updateAffect(entry) {
      if (camera !== "on" || !Number.isFinite(entry.t_ms) || entry.t_ms <= lastAffectMs) return;
      lastAffectMs = entry.t_ms;
      const value = entry.affect;
      if (entry.quality !== "good" || !Number.isFinite(value?.valence) ||
          !Number.isFinite(value.arousal) || !Number.isFinite(value.confidence)) {
        resetAffect();
      } else {
        directAffect = { value };
        trend.add(value.valence);
        // 低证据不驱动角色反应；面板仍显示“证据不足”和原始位置。
        onAffect(value.confidence >= AFFECT_MIN_CONFIDENCE ? value : null);
        clearTimeout(affectTimer);
        affectTimer = setTimeout(() => { resetAffect(); schedule(); }, CLASSIFICATION_TTL_MS);
      }
      schedule();
    },
    updateDebug(snapshot) {
      // 关掉摄像头后仍可能有一条排队中的回调到达：此时一律不接收，
      // 否则会绕过上面的清空逻辑把旧帧写回面板。
      if (!snapshot || camera !== "on") return;
      const capturedMs = Number.isFinite(snapshot.t_ms) ? Math.round(snapshot.t_ms) : null;
      if (!snapshot.face || snapshot.quality !== "good") {
        if (!revokeClassification(capturedMs)) return;
        resetAffect();
      } else if (capturedMs !== null && capturedMs <= revokedMs) return;
      if (capturedMs === null || !Number.isFinite(debug?.t_ms) || capturedMs >= Math.round(debug.t_ms)) {
        debug = snapshot;
      }
      schedule();
    },
    updateObservation(entry) {
      if (camera !== "on") return;
      if (!Number.isFinite(entry.t_ms) || entry.t_ms < 0) return;
      const capturedMs = Math.round(entry.t_ms);
      if (capturedMs <= revokedMs) return;
      if (entry.event === "unavailable" || entry.quality !== "good") {
        if (!revokeClassification(capturedMs)) return;
        resetAffect();
      } else if (entry.event === "model_result") {
        if (capturedMs <= latestModelMs) return;
        latestModelMs = capturedMs;
        clearClassification();
        const result = (!debug || (debug.face && debug.quality === "good")) && publicClassification(entry);
        if (result) {
          modelResult = { ...result, expiresAt: performance.now() + CLASSIFICATION_TTL_MS };
          expiryTimer = setTimeout(schedule, CLASSIFICATION_TTL_MS);
        }
      }
      observation = entry;
      observationAt = performance.now();
      appendEvent(entry);
      schedule();
    },
    updateStats(next) {
      if (camera !== "on") return;
      stats = next;
      schedule();
    },
    updateCalibration(result) {
      if (camera !== "on") return;
      calibration = result;
      schedule();
    },
    setError(message) {
      cameraMessage = message;
      schedule();
    },
  };
}
