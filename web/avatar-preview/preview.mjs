import { applyFrame, createReplay } from "./replay.mjs";
import { mountScene } from "./scene.mjs";
import { createConnection } from "./connection.mjs";
import { bindDevices } from "./devices.mjs";
import { createLivePanel } from "./live-panel.mjs";
import { createVisionPanel } from "./vision-panel.mjs";
import { mount as mountSession } from "./live-session.mjs";
import { createMouthRenderer } from "./mouth-renderer.mjs";
import { createReflex, audienceStatus } from "./reflex.mjs";
import { createUserClient } from "./user-ui.mjs";
import { createTechPanel } from "./tech-panel.mjs";

const manifestUrl = new URL("/assets/avatar/manifest.json", location.href);
const sceneUrl = new URL("/assets/scene/manifest.json", location.href);
const characterUrl = new URL("/web/avatar-preview/characters/psyche-v1.json", location.href);
const labels = {
  state: {
    ready: "准备开聊", listening: "倾听", waiting: "留白", preparing: "准备回应",
    speaking: "回应", interrupted: "被打断", closing: "收尾",
  },
  expression: {
    neutral: "自然", attentive: "专注", concern: "克制关切", thoughtful: "思考",
    clarify: "澄清", relief: "轻微舒展", interrupted: "收住",
  },
  eyelid: { open: "睁眼", half: "半闭", closed: "闭眼" },
  mouth: { closed: "闭口", slightly_open: "微开", wide: "宽口", round: "圆口", pressed: "抿唇" },
  scene: { default: "默认", quiet: "安静", practice: "练习" },
  anchor: {
    head: "头部", left_eye: "左眼", right_eye: "右眼",
    left_mouth_corner: "左嘴角", right_mouth_corner: "右嘴角",
  },
};

const controls = {
  state: document.querySelector("#state"),
  expression: document.querySelector("#expression"),
  eyelid: document.querySelector("#eyelid"),
  mouth: document.querySelector("#mouth"),
  scene: document.querySelector("#scene"),
};
const scenario = document.querySelector("#scenario");
const anchors = document.querySelector("#anchors");
const coordinates = document.querySelector("#anchor-coordinates");
const reference = document.querySelector("#reference");
const sheet = document.querySelector("#expression-sheet");
const manualControls = document.querySelector("#manual-controls");
const replayControls = document.querySelector("#replay-controls");
const play = document.querySelector("#play");
const step = document.querySelector("#step");
const reset = document.querySelector("#reset");
const caption = document.querySelector("#caption");
const notice = document.querySelector("#notice");
const progress = document.querySelector("#progress");
const trace = document.querySelector("#trace");
const stage = document.querySelector("#stage");
const stageStatus = document.querySelector("#stage-status");
const assetsStatus = document.querySelector("#assets-status");
const themePreset = document.querySelector("#theme-preset");
const motionPreset = document.querySelector("#motion-preset");
const weatherPreset = document.querySelector("#weather-preset");
const teacherToggle = document.querySelector("#teacher-toggle");
const panelToggle = document.querySelector("#panel-toggle");
const characterThemes = document.querySelector("#character-themes");
const characterDescription = document.querySelector("#character-description");
const characterOpening = document.querySelector("#character-opening");
const characterAppearance = document.querySelector("#character-appearance");
const characterVoice = document.querySelector("#character-voice");
const characterStrategy = document.querySelector("#character-strategy");
const canvas = document.querySelector("#avatar");
const context = canvas.getContext("2d");
const images = new Map();

let manifest;
let cases;
let sceneView;
let view = createReplay();
let cursor = 0;
let mismatches = 0;
let timer = null;
const pageParams = new URLSearchParams(location.search);
let liveMode = document.body.dataset.mode === "live" || pageParams.get("live") === "1"
  || pageParams.get("ui") === "user";
let userClient;
let liveView = { ...createReplay(), mouth: "closed" };
let livePanel;
let techPanel;
let visionPanel;
let liveSession;
let connection;
let devices;
let lastDrawing;
let lastFaceDrawing;
let mouthRenderer;
let ambientEnabled = false;
let blinkTimer;
let reflexTimer;
let nodAnimation;
let affectTimer;
let motionLevel = "full";
let sceneOverride = null;
let reflex;
let frameMeter;
let availableThemes = ["morning", "afternoon", "night"];

const THEME_NAMES = { morning: "清晨", afternoon: "午后", night: "夜谈" };
const MOTION_NAMES = { system: "跟随系统", reduce: "减弱", off: "关闭" };
const WEATHER_NAMES = { clear: "晴", cloudy: "阴", rain: "雨" };
const motionQuery = typeof matchMedia === "function"
  ? matchMedia("(prefers-reduced-motion: reduce)")
  : { matches: false, addEventListener() {} };

function syncSystemMotion() {
  document.body.dataset.systemMotion = motionQuery.matches ? "reduce" : "full";
  const preference = document.body.dataset.motion;
  motionLevel = preference === "system" ? document.body.dataset.systemMotion : preference;
  nodAnimation?.cancel();
  reflex?.reset();
  clearTimeout(reflexTimer);
  scheduleBlink();
  if (manifest && reflex) render();
}
function setMotion(value) {
  const selected = Object.hasOwn(MOTION_NAMES, value) ? value : "system";
  document.body.dataset.motion = selected;
  syncSystemMotion();
  if (motionPreset.value !== selected) motionPreset.value = selected;
  try { localStorage.setItem("psyche-avatar-motion", selected); } catch {}
}
function setTheme(theme) {
  const selected = availableThemes.includes(theme) ? theme : availableThemes[0];
  document.body.dataset.theme = selected;
  if (themePreset.value !== selected) themePreset.value = selected;
  try { localStorage.setItem("psyche-avatar-theme", selected); } catch {}
}
function setWeather(value) {
  const selected = Object.hasOwn(WEATHER_NAMES, value) ? value : "clear";
  stage.dataset.weather = selected;
  if (weatherPreset.value !== selected) weatherPreset.value = selected;
  sceneView?.setWeather(selected);
  livePanel?.timeline.config("scene.weather", "天气 · " + WEATHER_NAMES[selected]);
}

function scheduleBlink() {
  clearTimeout(blinkTimer);
  if (!reflex || motionLevel !== "full") return;
  blinkTimer = setTimeout(() => {
    if (!document.hidden && !reflex.hasRecentBlink()) {
      reflex.blink();
      render();
      scheduleReflexExpiry();
    }
    scheduleBlink();
  }, 2600 + Math.random() * 3000);
}

function scheduleReflexExpiry() {
  clearTimeout(reflexTimer);
  const now = performance.now();
  const next = reflex?.nextChange(now);
  if (!Number.isFinite(next)) return;
  reflexTimer = setTimeout(() => {
    render();
    scheduleReflexExpiry();
  }, Math.ceil(next - now));
}

function applyReflex(mark, sourceNow, receivedAt) {
  if (!mark || motionLevel === "off" || document.hidden) return;
  if (mark.actions.includes("nod") && typeof canvas.animate === "function") {
    const angle = motionLevel === "reduce" ? 0.45 : 1.4;
    nodAnimation?.cancel();
    nodAnimation = canvas.animate([
      { rotate: "0deg" }, { rotate: angle + "deg" }, { rotate: "0deg" },
    ], { duration: 320, easing: "ease-out" });
  }
  render();
  scheduleReflexExpiry();
  const current = reflex;
  const captureAge = sourceNow - mark.mark;
  if (captureAge < 0 || captureAge > 1500) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (current === reflex && motionLevel !== "off" && !document.hidden) {
      current.recordPaint(receivedAt - captureAge);
    }
  }));
}

function avatarPose(view) {
  const local = motionLevel !== "off" ? reflex?.pose() : null;
  const listening = ["ready", "listening", "waiting"].includes(view.state);
  return {
    ...view,
    expression: (listening && local?.expression) || view.expression,
    eyelid: local?.eyelid ?? "open",
    gazeX: local?.gazeX ?? 0,
    gazeY: local?.gazeY ?? 0,
  };
}

function startFrameMeter() {
  if (frameMeter || typeof requestAnimationFrame !== "function") return;
  let frames = 0;
  let started = performance.now();
  const tick = (time) => {
    frames += 1;
    if (time - started >= 2000) {
      livePanel?.timeline.frameRate(frames * 1000 / (time - started));
      frames = 0;
      started = time;
    }
    frameMeter = requestAnimationFrame(tick);
  };
  frameMeter = requestAnimationFrame(tick);
}

function stopFrameMeter() {
  if (frameMeter && typeof cancelAnimationFrame === "function") cancelAnimationFrame(frameMeter);
  frameMeter = undefined;
}

function setStageAffect(value) {
  if (!Number.isFinite(value?.valence)) {
    delete stage.dataset.affect;
    clearTimeout(affectTimer);
    return;
  }
  const tone = value.valence > 0.16 ? "warm" : value.valence < -0.16 ? "cool" : "steady";
  if (stage.dataset.affect !== tone) stage.dataset.affect = tone;
  clearTimeout(affectTimer);
  affectTimer = setTimeout(() => { delete stage.dataset.affect; }, 1500);
}

async function readJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`读取 ${new URL(url, location.href).pathname} 失败（HTTP ${response.status}）`);
  return response.json();
}

async function loadAssets() {
  const paths = new Set([
    ...Object.values(manifest.base_layers),
    ...Object.values(manifest.eyelids),
    ...Object.values(manifest.mouths),
  ]);
  for (const { reference: image, layers, eyelids = {}, mouths = {} } of Object.values(manifest.expressions)) {
    paths.add(image);
    for (const layer of [layers, eyelids, mouths]) {
      for (const path of Object.values(layer)) paths.add(path);
    }
  }
  paths.delete(null);
  if (!paths.size) {
    assetsStatus.textContent = "素材占位 · 可检查锚点与状态";
    return;
  }

  const problems = [];
  await Promise.all([...paths].map(async (path) => {
    try {
      const url = new URL(path, manifestUrl);
      if (url.origin !== location.origin || !url.pathname.startsWith("/assets/avatar/")) {
        throw new Error("请使用角色目录里的素材");
      }
      const image = new Image();
      image.src = url.href;
      await image.decode();
      if (image.naturalWidth !== canvas.width || image.naturalHeight !== canvas.height) {
        throw new Error(`画布为 ${image.naturalWidth}×${image.naturalHeight}`);
      }
      images.set(path, image);
    } catch (error) {
      problems.push(`${path}（${error.message}）`);
    }
  }));

  const loaded = `已载入 ${images.size} 张素材`;
  assetsStatus.textContent = problems.length ? `${loaded} · 检查 ${problems.join("、")}` : loaded;
}

function ellipse(x, y, rx, ry, color) {
  context.beginPath();
  context.ellipse(x, y, rx, ry, 0, 0, 2 * Math.PI);
  context.fillStyle = color;
  context.fill();
}

function line(x1, y1, x2, y2) {
  context.beginPath();
  context.moveTo(x1, y1);
  context.lineTo(x2, y2);
  context.stroke();
}

function drawPlaceholder(pose) {
  const { head, left_eye, right_eye, left_mouth_corner, right_mouth_corner } = manifest.anchors;
  const unit = canvas.width / 480;
  ellipse(head.x, head.y + 218 * unit, 138 * unit, 112 * unit, "#739488");
  ellipse(head.x, head.y + 82 * unit, 21 * unit, 35 * unit, "#ddbea0");
  ellipse(head.x, head.y - 10 * unit, 102 * unit, 122 * unit, "#3b544f");
  ellipse(head.x, head.y + 2 * unit, 87 * unit, 104 * unit, "#efd5b9");
  ellipse(head.x, head.y - 88 * unit, 76 * unit, 29 * unit, "#3b544f");

  const browOffsets = {
    neutral: [0, 0], attentive: [-5, -5], concern: [3, 3], thoughtful: [4, -2],
    clarify: [0, -7], relief: [-2, -2], interrupted: [2, 2],
  };
  context.strokeStyle = "#45534e";
  context.lineWidth = 3 * unit;
  context.lineCap = "round";
  [left_eye, right_eye].forEach((eye, index) => {
    const brow = eye.y + (browOffsets[pose.expression][index] - 19) * unit;
    line(eye.x - 13 * unit, brow, eye.x + 13 * unit, brow);
    const height = { open: 5, half: 2.5, closed: 1.1 }[pose.eyelid];
    ellipse(eye.x, eye.y, 10 * unit, height * unit, "#33423d");
  });

  const x = (left_mouth_corner.x + right_mouth_corner.x) / 2;
  const y = (left_mouth_corner.y + right_mouth_corner.y) / 2;
  const halfWidth = Math.abs(right_mouth_corner.x - left_mouth_corner.x) / 2 || 15 * unit;
  const mouthShape = {
    closed: [0.72, 1.5], slightly_open: [0.65, 4], wide: [1, 6.5],
    round: [0.36, 8], pressed: [0.42, 2.4],
  }[pose.mouth];
  ellipse(x, y, halfWidth * mouthShape[0], mouthShape[1] * unit, "#784a47");
}

function drawAvatar(pose) {
  const expression = manifest.expressions[pose.expression];
  const layers = { ...manifest.base_layers, ...expression.layers };
  const animated = Boolean(liveMode && mouthRenderer && !anchors.checked && !reference.checked && images.has(layers.head));
  const unit = canvas.width / 480;
  const opening = pose.mouthLevel ?? 0;
  const gazeKey = [Math.round((pose.gazeX ?? 0) * 8), Math.round((pose.gazeY ?? 0) * 8)].join(",");
  const faceDrawing = [pose.expression, pose.eyelid, gazeKey, anchors.checked, reference.checked, images.size].join("/");
  const drawing = [faceDrawing, pose.mouth, animated ? opening : ""].join("/");
  stage.dataset.mouth = pose.mouth;
  stage.dataset.mouthOpening = String(opening);
  if (drawing === lastDrawing) return;
  lastDrawing = drawing;

  const mouthImage = (shape) => images.get(expression.mouths?.[shape] ?? manifest.mouths[shape]);
  if (!animated || faceDrawing !== lastFaceDrawing) {
    context.clearRect(0, 0, canvas.width, canvas.height);
    const referenceImage = reference.checked && images.get(expression.reference);
    if (referenceImage) {
      context.drawImage(referenceImage, 0, 0);
    } else {
      if (!images.has(layers.head)) drawPlaceholder(pose);
      if (pose.eyelid !== "open") delete layers.pupils;
      const eyelid = expression.eyelids?.[pose.eyelid] ?? manifest.eyelids[pose.eyelid];
      const gazeX = pose.gazeX ?? 0;
      const gazeY = pose.gazeY ?? 0;
      for (const [name, path] of [...Object.entries(layers), ["eyelid", eyelid]]) {
        const layer = images.get(path);
        if (!layer) continue;
        if (name === "pupils" && (gazeX !== 0 || gazeY !== 0)) {
          // 瞳孔层按视觉状态做小幅镜像位移；这是反射环唯一直接改变人物像素的地方。
          context.drawImage(layer, Math.round(gazeX * 10 * unit), Math.round(gazeY * 5 * unit));
        } else {
          context.drawImage(layer, 0, 0);
        }
      }
      if (animated) {
        mouthRenderer.rememberFace();
      } else {
        const mouth = mouthImage(pose.mouth);
        if (mouth) context.drawImage(mouth, 0, 0);
      }
    }
    lastFaceDrawing = animated ? faceDrawing : undefined;
  }
  if (animated) mouthRenderer.draw(opening, mouthImage("closed"), mouthImage("wide"), mouthImage(pose.mouth));

  if (!anchors.checked) return;
  for (const { x, y } of Object.values(manifest.anchors)) {
    ellipse(x, y, 4 * unit, 4 * unit, "#fff5d8");
    ellipse(x, y, 2 * unit, 2 * unit, "#276351");
  }
}

function render() {
  const example = !liveMode && cases.get(scenario.value);
  const displayed = liveMode ? liveView : view;
  const pose = liveMode ? avatarPose(liveView) : example
    ? {
        ...displayed,
        eyelid: "open",
        mouth: displayed.playback ? "slightly_open" : "closed",
      }
    : Object.fromEntries(Object.entries(controls).map(([key, control]) => [key, control.value]));

  manualControls.hidden = liveMode || Boolean(example);
  replayControls.hidden = !example;
  coordinates.hidden = !anchors.checked;
  const previousMouth = stage.dataset.mouth;
  stage.dataset.turn = pose.turn ?? "";
  for (const key of Object.keys(controls)) stage.dataset[key] = pose[key];
  const sceneDuration = liveMode || example ? displayed.transitionMs : 240;
  stage.style.transitionDuration = `${sceneDuration}ms`;
  stage.style.setProperty("--scene-transition", `${sceneDuration}ms`);
  // 用户端可以手动锁定场景；否则跟着对话走：练习场景优先，思考时退到安静，
  // 其余时间回到服务端给的场景。答辩端仍完全跟随会话。
  const sceneId = liveMode
    ? sceneOverride ?? (pose.scene === "practice" ? "practice"
      : ["preparing", "waiting"].includes(pose.state) ? "quiet" : pose.scene)
    : pose.scene;
  stage.dataset.scene = sceneId;
  sceneView?.update(sceneId, sceneDuration);
  const statusText = liveMode
    ? audienceStatus(pose)
    : [labels.state[pose.state], labels.expression[pose.expression], labels.scene[pose.scene]].join(" · ");
  if (stageStatus.textContent !== statusText) stageStatus.textContent = statusText;
  const subtitle = displayed.caption || "等待字幕";
  if (caption.textContent !== subtitle) caption.textContent = subtitle;
  notice.hidden = !displayed.notice;
  if (notice.textContent !== displayed.notice) notice.textContent = displayed.notice;
  drawAvatar(pose);
  if (liveMode && pose.state === "interrupted" && pose.mouth === "closed"
    && previousMouth && previousMouth !== "closed") {
    requestAnimationFrame((frameStartMs) => {
      requestAnimationFrame((tMs) => livePanel.timeline.timing({ type: "mouth-closed", turnId: pose.turn, frameStartMs, tMs }));
    });
  }

  if (example) {
    const total = example.frames.length;
    progress.textContent = mismatches
      ? `${cursor} / ${total} 帧 · ${mismatches} 帧结果不符`
      : `${cursor} / ${total} 帧${cursor === total ? " · 全部符合样例" : ""}`;
    step.disabled = timer !== null || cursor === total;
    play.textContent = timer !== null ? "暂停" : cursor === total ? "重新回放" : "自动回放";
  }
}

function setupLivePanel() {
  if (livePanel) return;
  document.querySelector("#live-controls").hidden = false;
  document.querySelector("#offline-mode").hidden = true;
  document.querySelector("#reference-option").hidden = true;
  document.querySelector("#anchors").closest("label").hidden = true;
  sheet.classList.add("teacher-only");
  document.querySelector("#avatar").setAttribute("aria-label", "数字人普绪喀");
  document.body.dataset.view = "live";
  panelToggle.hidden = false;
  anchors.checked = reference.checked = false;
  visionPanel = createVisionPanel({ onAffect: setStageAffect });
  techPanel = createTechPanel();
  livePanel = createLivePanel({
    labels,
    submit(value) {
      if (connection) return connection.submit(value);
      const text = value.trim();
      if (!text || !liveSession) return false;
      liveSession.interrupt("input_text");
      return liveSession.emit("input.text", { input_id: crypto.randomUUID(), text });
    },
    interrupt: () => liveSession?.interrupt(),
    reconnect: () => connection?.open(),
    setVoice: (value) => liveSession?.setVoice(value),
    setVoiceId: (value) => liveSession?.setVoiceId(value),
    setSceneLock: (value) => liveSession?.setSceneLock(value),
  });
}

export function mount(bootstrap, send, adapters = {}) {
  devices?.dispose();
  liveSession?.dispose();
  pause();
  liveMode = true;
  let now = adapters.now ?? (() => 0);
  clearTimeout(reflexTimer);
  nodAnimation?.cancel();
  reflex = createReflex({
    onLatency: (mark) => livePanel?.timeline.reflex(mark),
  });
  scheduleBlink();
  setupLivePanel();
  if (teacherToggle.checked) startFrameMeter();
  livePanel.setup(bootstrap, ambientEnabled);
  techPanel?.setup(bootstrap);
  visionPanel.resetHistory();
  visionPanel.show(Boolean(bootstrap.features.vision && navigator.mediaDevices));
  liveView = { ...createReplay(), scene: bootstrap.scene_id, mouth: "closed" };
  liveSession = mountSession(bootstrap, send, {
    createPlayer: adapters.createPlayer,
    onView(next, change) {
      userClient?.view?.(next, change);
      liveView = next;
      // 字幕每 100–200 ms 变一次，只更新字幕节点，不重跑整页渲染。
      if (change === "caption") {
        const text = next.caption || "等待字幕";
        if (caption.textContent !== text) caption.textContent = text;
        return;
      }
      if (change === "mouth") {
        drawAvatar(avatarPose(next));
        return;
      }
      if (!connection) livePanel.connection(next.connected ? "online" : "offline");
      livePanel.view(next, liveSession.getActiveTurn());
      if (next.connected) devices.ready();
      render();
    },
    onEvent(event, result) {
      livePanel.timeline.event("收", event, result);
      techPanel?.event(event, result);
      if (result === "handle" && event.type === "reply.text") livePanel.reply(event.text);
      adapters.onEvent?.(event, result);
    },
    onTiming: (mark) => livePanel.timeline.timing(mark),
  });
  function applyVisionState(entry) {
    const receivedAt = performance.now();
    if (entry.quality === "unavailable" || entry.event === "unavailable") {
      reflex.reset();
      clearTimeout(reflexTimer);
      nodAnimation?.cancel();
      render();
    } else {
      applyReflex(reflex.observe(entry, receivedAt), now(), receivedAt);
    }
    livePanel.timeline.observation(entry);
    techPanel?.observation(entry);
  }
  const startVision = adapters.startVision ?? (async (video, observe, isCurrent, reportState) => {
    const [runtime, clock] = await Promise.all([
      import("/vision/runtime/index.js"), import("/wanghao/web/audio/clock.js"),
    ]);
    now = clock.nowMs;
    const settings = {
      now,
      onError(message) {
        if (isCurrent()) visionPanel.setError(message);
      },
      onDebug(snapshot) {
        if (!isCurrent()) return;
        const receivedAt = performance.now();
        const mark = reflex.debug(snapshot, receivedAt);
        applyReflex(mark, now(), receivedAt);
        if (mark?.actions.includes("mouth_pause")) {
          livePanel.timeline.observation({ quality: "good", event: "mouth_pause" });
        }
        visionPanel.updateDebug(snapshot);
        livePanel.timeline.visionQuality(snapshot?.quality);
      },
      onEmotion(state) {
        if (!isCurrent()) return;
        visionPanel.updateAffect(state);
        applyVisionState(state);
        reportState(state);
      },
      onCalibration(result) { if (isCurrent()) visionPanel.updateCalibration(result); },
      onStats(stats) { if (isCurrent()) visionPanel.updateStats(stats); },
    };
    const models = "/vision/runtime/models";
    const moduleUrl = models + "/vendor/vision_bundle.mjs";
    const local = await fetch(moduleUrl, { method: "HEAD" }).then((response) => response.ok, () => false);
    if (local) {
      try {
        return await runtime.startVision(video, observe, {
          ...settings,
          moduleUrl,
          umdUrlLocal: models + "/vendor/vision_bundle.js",
          wasmRoot: models + "/wasm",
          modelUrl: models + "/face_landmarker.task",
        });
      } catch (error) { if (!isCurrent()) throw error; }
    }
    return runtime.startVision(video, observe, settings);
  });
  devices = bindDevices(bootstrap, liveSession, {
    ...adapters,
    startVision,
    nowMs: () => now(),
    onCameraState(state, message) {
      const note = message || (state === "on" ? "摄像头已开启"
        : state === "starting" ? "正在打开摄像头" : "摄像头已关闭");
      livePanel.timeline.camera(state, note);
      techPanel?.camera(state, note);
      if (state === "off" || state === "error") {
        reflex.reset();
        clearTimeout(reflexTimer);
        nodAnimation?.cancel();
        render();
      }
    },
    onVisionObservation(entry) {
      applyVisionState(entry);
      visionPanel.updateObservation(entry);
    },
  });
  render();
  return liveSession;
}

export function applyEvent(event) {
  liveSession?.applyEvent(event);
}

export function dispose() {
  connection?.dispose();
  connection = undefined;
  clearTimeout(blinkTimer);
  clearTimeout(reflexTimer);
  nodAnimation?.cancel();
  reflex = undefined;
  setStageAffect(null);
  stopFrameMeter();
  devices?.dispose();
  liveSession?.dispose();
  const ambient = document.querySelector("#ambient");
  ambient.checked = false;
  ambient.dispatchEvent(new Event("change"));
}

function pause() {
  clearInterval(timer);
  timer = null;
}

function restart() {
  pause();
  view = createReplay();
  cursor = 0;
  mismatches = 0;
  trace.replaceChildren();
  render();
}

function stepFrame() {
  const example = cases.get(scenario.value);
  const frame = example.frames[cursor];
  if (!frame) return;
  const result = applyFrame(view, frame);
  const row = document.createElement("li");
  const message = frame.message;
  const parts = [frame.from, message.type, message.turn_id, message.state, result].filter(Boolean);
  row.textContent = parts.join(" · ");
  if (result !== frame.expect) {
    row.className = "mismatch";
    row.textContent += `（预期 ${frame.expect}）`;
    mismatches += 1;
  }
  trace.append(row);
  trace.scrollTop = trace.scrollHeight;
  cursor += 1;
  if (cursor === example.frames.length) pause();
  render();
}

async function initialize() {
  const [catalog, examples, assets, scenes, character] = await Promise.all([
    readJson("/contracts/events.v1.json"),
    readJson("/contracts/examples.v1.json"),
    readJson(manifestUrl),
    readJson(sceneUrl),
    readJson(characterUrl),
  ]);
  // 先拿到素材清单，再创建用户端：恢复场景/氛围会触发渲染，manifest 不能还是空的。
  manifest = assets;
  userClient = createUserClient();
  if (!userClient) {
    const link = document.querySelector("#interface-switch");
    if (link) {
      link.href = "/user";
      link.textContent = "用户版";
    }
  }
  if (liveMode) setupLivePanel();
  document.querySelector("#character-name").textContent = character.name;
  characterDescription.textContent = character.personality;
  characterOpening.textContent = character.opening;
  characterAppearance.textContent = character.appearance;
  characterVoice.textContent = character.voice;
  characterStrategy.textContent = character.strategy;
  document.body.dataset.characterVoice = character.voice_id ?? "";

  // 角色卡真正决定可选主题；不再在代码里写死三选一。
  const requestedThemes = Array.isArray(character.themes) && character.themes.length
    ? character.themes.filter((name) => Object.hasOwn(THEME_NAMES, name))
    : Object.keys(THEME_NAMES);
  availableThemes = requestedThemes.length ? requestedThemes : Object.keys(THEME_NAMES);
  themePreset.replaceChildren(...availableThemes.map((name) => new Option(THEME_NAMES[name], name)));
  characterThemes.textContent = availableThemes.map((name) => THEME_NAMES[name]).join("、");

  syncSystemMotion();
  if (typeof motionQuery.addEventListener === "function") motionQuery.addEventListener("change", syncSystemMotion);
  else motionQuery.addListener?.(syncSystemMotion);
  try { setTheme(localStorage.getItem("psyche-avatar-theme") || availableThemes[0]); } catch { setTheme(availableThemes[0]); }
  try { setMotion(localStorage.getItem("psyche-avatar-motion") || "system"); } catch { setMotion("system"); }
  setWeather("clear");
  themePreset.addEventListener("change", () => setTheme(themePreset.value));
  motionPreset.addEventListener("change", () => setMotion(motionPreset.value));
  weatherPreset.addEventListener("change", () => setWeather(weatherPreset.value));
  teacherToggle.addEventListener("change", () => {
    const enabled = teacherToggle.checked;
    document.body.dataset.teacher = enabled ? "on" : "off";
    if (enabled && liveSession) startFrameMeter();
    else stopFrameMeter();
    livePanel?.timeline.config("view.teacher", enabled ? "讲解模式已开启" : "讲解模式已关闭");
  });
  panelToggle.addEventListener("click", () => {
    const collapsed = document.body.dataset.panel !== "collapsed";
    document.body.dataset.panel = collapsed ? "collapsed" : "open";
    panelToggle.textContent = collapsed ? "展开对话" : "收起对话";
    panelToggle.setAttribute("aria-expanded", String(!collapsed));
  });
  cases = new Map(examples.map((example) => [example.id, example]));
  sceneView = mountScene({
    room: stage.querySelector(".stage-room"),
    toggle: document.querySelector("#ambient"),
    ambientPreset: document.querySelector("#ambient-preset"),
    ambientVolume: document.querySelector("#ambient-volume"),
    status: document.querySelector("#ambient-status"),
    config: scenes,
    manifestUrl: sceneUrl,
    onAmbientChange(enabled, message) {
      ambientEnabled = enabled;
      livePanel?.timeline.config("scene.ambient", message);
    },
  });
  if (manifest.expression_sheet) {
    sheet.href = new URL(manifest.expression_sheet, manifestUrl).href;
    sheet.hidden = false;
  }
  canvas.width = manifest.canvas.width;
  canvas.height = manifest.canvas.height;
  mouthRenderer = createMouthRenderer(context, manifest.mouth_motion);
  for (const [name, { x, y }] of Object.entries(manifest.anchors)) {
    const row = document.createElement("div");
    const term = document.createElement("dt");
    const value = document.createElement("dd");
    term.textContent = labels.anchor[name] ?? name;
    value.textContent = `(${x}, ${y})`;
    row.append(term, value);
    coordinates.append(row);
  }

  const values = {
    state: catalog.types.turn_state.enum,
    expression: catalog.types.expression.enum,
    eyelid: Object.keys(manifest.eyelids),
    mouth: Object.keys(manifest.mouths),
    scene: catalog.types.scene.enum,
  };
  for (const [name, control] of Object.entries(controls)) {
    for (const value of values[name]) control.add(new Option(`${labels[name][value]} · ${value}`, value));
    control.addEventListener("change", render);
    control.disabled = false;
  }
  for (const example of cases.values()) scenario.add(new Option(example.title, example.id));
  scenario.addEventListener("change", restart);
  scenario.disabled = false;
  anchors.addEventListener("change", render);
  reference.addEventListener("change", render);
  step.addEventListener("click", stepFrame);
  reset.addEventListener("click", restart);
  play.addEventListener("click", () => {
    if (timer !== null) {
      pause();
      render();
      return;
    }
    if (cursor === cases.get(scenario.value).frames.length) restart();
    timer = setInterval(stepFrame, 380);
    stepFrame();
  });
  render();
  await loadAssets();
  render();
  if (liveMode) {
    let memoryView;
    const startCapture = async (options) => {
      const audio = await import("/wanghao/web/audio/index.js");
      return audio.startCapture(options);
    };
    connection = createConnection({
      catalog,
      mount(data, send) {
        if (data.features.memory) {
          memoryView ??= import("/static/memories.js")
            .then(({bindMemories}) => bindMemories(document.querySelector("#memory-manager")))
            .catch(() => null);
          memoryView.then((view) => view?.refresh());
        }
        return mount(data, send, {
          startCapture,
          onEvent(event, result) {
            userClient?.observe(event, result);
            if (result === "handle" && event.type.startsWith("memory.")) {
              memoryView?.then((view) => view?.apply(event));
            }
          },
        });
      },
      onStatus: (state, message) => livePanel.connection(state, message),
      onSend: (event) => livePanel.timeline.event("发", event),
      onUnconfirmed: (texts) => livePanel.recoverDraft(texts),
    });
    connection.open();
    window.addEventListener("pagehide", dispose, { once: true });
  }
}

// 用户端“情境”面板只改呈现，不碰会话协议。
window.addEventListener("psyche-scene", (event) => {
  sceneOverride = event.detail?.scene ?? null;
  if (liveMode) render();
});

try {
  await initialize();
} catch (error) {
  assetsStatus.textContent = `预览加载失败 · ${error.message}`;
  notice.textContent = "页面暂时无法加载，请刷新重试。";
  notice.hidden = false;
  console.error(error);
}
