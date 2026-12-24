import {bindMoments, showLetter, composeLetter} from "./room-moments.mjs";
import {bindStageActions} from "./stage-actions.mjs";
import {bindKitten} from "./kitten.mjs";
import {bindPosture} from "./posture.mjs";
import {bindWeather} from "./weather-stage.mjs";
import { applyFrame, createReplay } from "./replay.mjs";
import { mountScene } from "./scene.mjs";
import { bindListening } from "./listening.mjs";
import { createConnection } from "./connection.mjs";
import { bindDevices } from "./devices.mjs";
import { createLivePanel } from "./live-panel.mjs";
import { createUserClient } from "./user-ui.mjs";
import { createVisionPanel } from "./vision-panel.mjs";
import { mount as mountSession } from "./live-session.mjs";
import { createMouthRenderer } from "./natural-mouth.mjs";
import { audienceCaption, audienceStatus, composeAvatarPose, createReflex } from "./reflex.mjs";
import { bindAcceptance } from "./acceptance.mjs";
import { bindInspector } from "./inspector.mjs";
import { bindPortraits } from "./portraits.mjs";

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
const motionPreset = document.querySelector("#motion-preset");
const weatherPreset = document.querySelector("#weather-preset");
const cityInput = document.querySelector("#day-city-input");
const teacherToggle = document.querySelector("#teacher-toggle");
const characterDescription = document.querySelector("#character-description");
const characterAppearance = document.querySelector("#character-appearance");
const characterVoice = document.querySelector("#character-voice");
const characterStrategy = document.querySelector("#character-strategy");
const canvas = document.querySelector("#avatar");
const context = canvas.getContext("2d");
const images = new Map();

let manifest;
let cases;
let sceneView;
import {bindSound} from "./sound-room.mjs";
import {bindRoomLayout} from "./room-layout.mjs";
let stageActions, moments, mixer;
let posture;
let removeKitten;
let attentionState="";
let typingAt=-5000;
let listeningUI;
let view = createReplay();
let cursor = 0;
let mismatches = 0;
let timer = null;
const pageParams = new URLSearchParams(location.search);
const userMode = pageParams.get("ui") === "user";
let liveMode = document.body.dataset.mode === "live" || pageParams.get("live") === "1" || userMode;
let liveView = { ...createReplay(), mouth: "closed" };
let livePanel;
let visionPanel;
let liveSession;
let connection;
let userClient;
let devices;
let lastDrawing;
let lastFaceDrawing;
let mouthRenderer;
let portraits;
let ambientEnabled = false;
let blinkTimer;
let reflexTimer;
let nodAnimation;
let affectTimer;
let motionLevel = "full";
let reflex;
let frameMeter;
let characterOpening = "";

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
  if (manifest && cases) render();
}
function setMotion(value) {
  const selected = Object.hasOwn(MOTION_NAMES, value) ? value : "system";
  document.body.dataset.motion = selected;
  syncSystemMotion();
  if (motionPreset.value !== selected) motionPreset.value = selected;
  try { localStorage.setItem("psyche-avatar-motion", selected); } catch {}
}
function setWeather(value) {
  const selected = Object.hasOwn(WEATHER_NAMES, value) ? value : "clear";
  stage.dataset.weather = selected;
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
    if (posture && motionLevel === "full") posture.nod();
    else nodAnimation = canvas.animate([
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
  const pose = composeAvatarPose(view, motionLevel === "off" ? null : reflex?.pose());
  const tracked=stageActions?.pose(pose) ?? pose;
  const eyes=posture?.eyes();
  return eyes ? {...tracked,...eyes} : tracked;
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

const checks = liveMode && !userMode ? bindAcceptance() : null;
function reportTiming(mark) {
  checks?.record(mark);
  livePanel.timeline.timing(mark);
}
const inspector = bindInspector({
  trigger: teacherToggle,
  panel: document.querySelector("#developer-inspector"),
  onVisibilityChange(open) {
    document.body.dataset.teacher = open ? "on" : "off";
    if (open && liveSession) startFrameMeter();
    else stopFrameMeter();
  },
});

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

async function readJson(url, options) {
  const response = await fetch(url, options);
  if (!response.ok) throw new Error(`读取 ${new URL(url, location.href).pathname} 失败（HTTP ${response.status}）`);
  return response.json();
}

async function optionalAsset(url) {
  try {
    return await readJson(url, { signal: AbortSignal.timeout(3000) });
  } catch (error) {
    if (!liveMode) throw error;
    return null;
  }
}

function placeholderManifest(catalog) {
  const empty = (keys) => Object.fromEntries(keys.map((key) => [key, null]));
  return {
    canvas: { width: 480, height: 640 },
    anchors: {
      head: { x: 240, y: 230 }, left_eye: { x: 205, y: 215 }, right_eye: { x: 275, y: 215 },
      left_mouth_corner: { x: 220, y: 275 }, right_mouth_corner: { x: 260, y: 275 },
    },
    base_layers: {}, eyelids: empty(["open", "half", "closed"]),
    mouths: empty(["closed", "slightly_open", "wide", "round", "pressed"]),
    expressions: Object.fromEntries(catalog.types.expression.enum.map((key) => [key, { layers: {} }])),
  };
}

async function loadAssets() {
  const paths = new Set([
    ...Object.values(manifest.base_layers),
    ...Object.values(manifest.eyelids),
    ...Object.values(manifest.mouths),
  ]);
  const primary = new Set(paths);
  for (const { reference: image, layers, eyelids = {}, mouths = {} } of Object.values(manifest.expressions)) {
    paths.add(image);
    for (const layer of [layers, eyelids, mouths]) {
      for (const path of Object.values(layer)) paths.add(path);
    }
  }
  paths.delete(null);
  paths.delete(undefined);
  if (!paths.size) {
    assetsStatus.textContent = "素材占位 · 可检查锚点与状态";
    return;
  }

  const problems = [];
  async function readLayer(path) {
    let timeout;
    try {
      const url = new URL(path, manifestUrl);
      if (url.origin !== location.origin || !url.pathname.startsWith("/assets/avatar/")) {
        throw new Error("请使用角色目录里的素材");
      }
      const image = new Image();
      image.src = url.href;
      let timer;
      try {
        await Promise.race([image.decode(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("加载超时")), 6000);
        })]);
      } finally {
        clearTimeout(timer);
      }
      if (image.naturalWidth !== canvas.width || image.naturalHeight !== canvas.height) {
        throw new Error(`画布为 ${image.naturalWidth}×${image.naturalHeight}`);
      }
      return image;
    } catch (error) {
      problems.push(`${path}（${error.message}）`);
    } finally {
      clearTimeout(timeout);
    }
  }
  // Reserve connections for dialogue and the chosen avatar. Publish the base
  // face as one set so live updates cannot display half-decoded layers.
  async function batch(files) {
    const queue = files.values();
    const decoded = new Map();
    async function worker() {
      for (const path of queue) {
        const image = await readLayer(path);
        if (image) decoded.set(path, image);
      }
    }
    await Promise.all(Array.from({ length: 4 }, worker));
    for (const [path, image] of decoded) images.set(path, image);
    render();
  }
  await batch([...paths].filter(path => primary.has(path)));
  await batch([...paths].filter(path => !primary.has(path)));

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
  if (portraits?.active() && (canvas.dataset.look === "custom" || canvas.dataset.look === "photo" || (!anchors.checked && !reference.checked))) {
    lastDrawing = lastFaceDrawing = undefined;
    stage.dataset.mouth = pose.mouth;
    stage.dataset.mouthOpening = String(pose.mouthLevel ?? 0);
    stage.dataset.eyeExpression = pose.eyeExpression ?? pose.expression;
    stage.dataset.eyelid = pose.eyelid;
    const natural = document.querySelector("#listen-move")?.checked !== false;
    portraits.draw(context, { ...pose, motionLevel, natural });
    return;
  }
  portraits?.invalidate();
  const requested = manifest.expressions[pose.expression];
  const expression = requested.layers.head && !images.has(requested.layers.head)
    ? manifest.expressions.neutral : requested;
  const eyeExpression = pose.eyeExpression ?? pose.expression;
  const eyes = manifest.expressions[eyeExpression] ?? expression;
  const layers = { ...manifest.base_layers, ...expression.layers };
  const animated = Boolean(liveMode && mouthRenderer && !anchors.checked && !reference.checked && images.has(layers.head));
  const unit = canvas.width / 480;
  const opening = pose.mouthLevel ?? 0;
  const gazeX = Math.round((pose.gazeX ?? 0) * 3 * unit);
  const gazeY = pose.state==="closing" ? Math.round((pose.gazeY ?? 0)*6*unit)/4
    : Math.round((pose.gazeY ?? 0) * 1.5 * unit);
  const faceDrawing = [pose.expression, eyeExpression, pose.eyelid, gazeX, gazeY,
    anchors.checked, reference.checked, images.size].join("/");
  const drawing = [faceDrawing, pose.mouth, animated ? [opening,pose.mouthTone,pose.jawLevel] : ""].join("/");
  stage.dataset.mouth = pose.mouth;
  stage.dataset.mouthOpening = String(opening);
  stage.dataset.eyeExpression = eyeExpression;
  stage.dataset.eyelid = pose.eyelid;
  if (drawing === lastDrawing) return;
  stage.dataset.gaze = gazeX + "," + gazeY;
  lastDrawing = drawing;

  if (!images.has(layers.head) && !anchors.checked && !reference.checked) {
    context.clearRect(0, 0, canvas.width, canvas.height);
    drawPlaceholder(pose);
    return;
  }

  const mouthImage = (shape) => images.get(expression.mouths?.[shape] ?? manifest.mouths[shape]);
  if (!animated || faceDrawing !== lastFaceDrawing) {
    context.clearRect(0, 0, canvas.width, canvas.height);
    const referenceImage = reference.checked && images.get(expression.reference);
    if (referenceImage) {
      context.drawImage(referenceImage, 0, 0);
    } else {
      if (!images.has(layers.head)) drawPlaceholder(pose);
      const { pupils = manifest.base_layers.pupils } = eyes.layers;
      layers.pupils = pose.eyelid === "open" ? pupils : null;
      const eyelid = eyes.eyelids?.[pose.eyelid] ?? manifest.eyelids[pose.eyelid];
      for (const [name, path] of [...Object.entries(layers), ["eyelid", eyelid]]) {
        const layer = images.get(path);
        if (!layer) continue;
        if (name === "pupils" && (gazeX !== 0 || gazeY !== 0)) {
          context.drawImage(layer, gazeX, gazeY);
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
  if (animated) mouthRenderer.draw(opening, mouthImage("closed"), mouthImage("wide"), mouthImage(pose.mouth), pose.mouthTone, pose.jawLevel);
  posture?.refresh();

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
  if (stageActions && attentionState!==pose.state) {
    const was=attentionState;
    attentionState=pose.state;
    if (posture && document.querySelector("#listen-move").checked &&
        ["waiting","preparing"].includes(pose.state) && !["waiting","preparing"].includes(was)) {
      stageActions.attend(Math.random()<.5?-.42:.42,.28,520);
    } else if (!["waiting","preparing"].includes(pose.state)) stageActions.attend(0,0,0);
  }
  listeningUI?.update(pose.state, motionLevel);
  for (const key of Object.keys(controls)) stage.dataset[key] = pose[key];
  const sceneDuration = liveMode || example ? displayed.transitionMs : 240;
  stage.style.transitionDuration = `${sceneDuration}ms`;
  stage.style.setProperty("--scene-transition", `${sceneDuration}ms`);
  sceneView?.update(pose.scene, sceneDuration);
  const statusText = liveMode
    ? audienceStatus(pose)
    : [labels.state[pose.state], labels.expression[pose.expression], labels.scene[pose.scene]].join(" · ");
  if (stageStatus.textContent !== statusText) stageStatus.textContent = statusText;
  const subtitle = liveMode
    ? audienceCaption(displayed, characterOpening)
    : displayed.caption || "等待字幕";
  if (liveMode) renderSubtitle(displayed, subtitle);
  else if (caption.textContent !== subtitle) caption.textContent = subtitle;
  notice.hidden = !displayed.notice;
  if (notice.textContent !== displayed.notice) notice.textContent = displayed.notice;
  drawAvatar(pose);
  if (liveMode && pose.state === "interrupted" && pose.mouth === "closed"
    && previousMouth && previousMouth !== "closed") {
    requestAnimationFrame((frameStartMs) => {
      requestAnimationFrame((tMs) => reportTiming({ type: "mouth-closed", turnId: pose.turn, frameStartMs, tMs }));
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

let scrollBox, jump, lastLines, lastSubtitle, followText = true;
function setupConversationLayout() {
  const get = selector => document.querySelector(selector);
  scrollBox = document.createElement("div");
  scrollBox.className = "dialog-scroll";
  scrollBox.tabIndex = 0;
  scrollBox.setAttribute("aria-label", "对话正文与记录");
  scrollBox.setAttribute("role", "region");
  get(".conversation-panel").prepend(scrollBox);
  if (userMode) get(".header-actions").append(get("#end-session"));
  scrollBox.append(get(".conversation-messages"), get("#conversation-history"), get("#user-tools"), get("#memory-manager"));
  jump = document.createElement("button");
  jump.type = "button";
  jump.className = "latest-line";
  jump.textContent = "回到最新 ↓";
  jump.hidden = true;
  get(".conversation-panel").append(jump);
  jump.onclick = () => {
    scrollBox.scrollTop = scrollBox.scrollHeight;
    jump.hidden = true;
    followText = true;
  };
  scrollBox.addEventListener("scroll", () => {
    followText = scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight < 24;
    jump.hidden = followText;
  });
  get("#memory-toggle").addEventListener("click", () => requestAnimationFrame(() => {
    const panel = get("#memory-manager");
    if (!panel.hidden) panel.scrollIntoView({block:"nearest"});
  }));
  const viewport = window.visualViewport;
  if (viewport) {
    const resize = () => {
      document.body.classList.toggle("keyboard-open", viewport.scale === 1 && viewport.height < window.innerHeight - 100); if (viewport.scale === 1) document.body.style.setProperty("--available", viewport.height + "px");
    };
    viewport.addEventListener("resize", resize);
    resize();
  }
}

function renderSubtitle(view, text) {
  const lines = view.replyProgress?.interrupted ? null : view.replyProgress?.lines;
  if (lastLines === lines && lastSubtitle === text) return;
  lastLines = lines;
  lastSubtitle = text;
  if (!lines?.length) caption.textContent = text;
  else {
    const fragment = document.createDocumentFragment();
    for (const [index, line] of lines.entries()) {
      if (index) fragment.append("\n");
      const span = document.createElement(line.status === "started" ? "mark" : "span");
      span.textContent = line.text;
      span.dataset.playback = line.status;
      fragment.append(span);
    }
    caption.replaceChildren(fragment);
  }
  if (scrollBox && followText && !scrollBox.querySelector("details[open], #memory-manager:not([hidden])")) {
    scrollBox.scrollTop = scrollBox.scrollHeight;
  }
}


function setupLivePanel() {
  if (livePanel) return;
  document.querySelector("#live-controls").hidden = false;
  document.querySelector("#live-settings").hidden = false;
  document.querySelector("#offline-controls").hidden = true;
  document.querySelector("#avatar").setAttribute("aria-label", "数字人普绪喀");
  document.body.dataset.view = "live";
  setupConversationLayout();
  teacherToggle.hidden = userMode;
  document.querySelector("#user-page-link").hidden = userMode;
  if (userMode) {
    document.body.dataset.interface = "user";
    document.title = "和普绪喀聊聊";
    const draft = document.querySelector("#conversation-input");
    const starters = document.createElement("div");
    starters.className = "chat-starters";
    starters.setAttribute("role", "group");
    starters.setAttribute("aria-label", "选一句开场白，可编辑后发送");
    for (const [label, text] of [
      ["聊件小事", "今天有件小事，我一直想跟人说说。"],
      ["问我个有趣的问题", "能问我一个轻松又有点意想不到的问题吗？"],
      ["先听我说", "我想先说一会儿，等我说完再给建议，好吗？"],
    ]) {
      const choice = document.createElement("button");
      choice.type = "button";
      choice.textContent = label;
      choice.onclick = () => {
        if (!draft.value) draft.value = text;
        draft.dispatchEvent(new Event("input", { bubbles: true }));
        draft.focus();
      };
      starters.append(choice);
    }
    document.querySelector(".conversation-messages").append(starters);
    draft.addEventListener("input", () => { starters.hidden = Boolean(draft.value); });
    const firstTurn = () => starters.remove();
    draft.form.addEventListener("submit", firstTurn, { once: true });
    document.querySelector("#end-session").addEventListener("click", firstTurn, { once: true });
    userClient = createUserClient({
      onEnd(turns) {
        dispose();
        const lines = moments?.finish(turns) ?? composeLetter({ turns, note: "" });

        liveView = {
          ...createReplay(), scene: liveView.scene, state: "closing",
          caption: "对话已结束。", mouth: "closed", mouthLevel: 0,
        };
        // Disconnect devices immediately. Only the local letter waits for the glance.
        const animate=posture?.farewell();
        const reveal=()=>showLetter(lines, turns);
        const ready = animate ? new Promise(resolve => setTimeout(resolve,1930)) : Promise.resolve();
        livePanel.connection("ended", "对话已结束");
        render();
        return ready.then(reveal);
      },
    });
  }
  anchors.checked = reference.checked = false;
  visionPanel = createVisionPanel({ onAffect: setStageAffect });
  livePanel = createLivePanel({
    labels,
    userMode,
    submit(value) {
      if (connection) return connection.submit(value);
      const text = value.trim();
      if (!text || !liveSession) return false;
      return liveSession.emit("input.text", { input_id: crypto.randomUUID(), text });
    },
    interrupt: () => liveSession?.interrupt("barge_in", undefined, "手动"),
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
  let now = adapters.now ?? (() => performance.now());
  clearTimeout(reflexTimer);
  nodAnimation?.cancel();
  reflex = createReflex({
    onLatency: (mark) => livePanel?.timeline.reflex(mark),
  });
  scheduleBlink();
  setupLivePanel();
  if (inspector.isOpen()) startFrameMeter();
  userClient?.begin(bootstrap);
  livePanel.setup(bootstrap, ambientEnabled);
  visionPanel.resetHistory();
  visionPanel.show(Boolean(bootstrap.features.vision && navigator.mediaDevices));
  liveView = { ...createReplay(), scene: bootstrap.scene_id, mouth: "closed" };
  checks?.resetSession();
  liveSession = mountSession(bootstrap, send, {
    onAudit: checks?.record,
    createPlayer: adapters.createPlayer,
    // 用户此刻的倾听表情随字幕入队，绑定到该句；播放开始时才切过去。
    // 关闭动效或页面不可见时不提供，回退到语调基线。
    expressionFor: () => (motionLevel !== "off" && !document.hidden
      ? reflex?.pose().expression ?? null
      : null),
    onView(next, change) {
      liveView = next;
      if (change !== "mouth") moments?.playback(Boolean(next.playback));
      if (change === "mouth") {
        drawAvatar(avatarPose(next));
        return;
      }
      if (!connection) livePanel.connection(next.connected ? "online" : "offline");
      livePanel.view(next, liveSession.getActiveTurn());
      userClient?.view(next);
      if (next.connected) devices.ready();
      render();
    },
    onEvent(event, result) {
      if (!userMode) livePanel.timeline.event("收", event, result);
      if (result === "handle" && event.type === "reply.text") livePanel.reply(event.text);
      userClient?.observe(event, result);
      if (result === "handle" && event.type === "transcript" && event.text) document.querySelector(".chat-starters")?.remove();
      if (result === "handle" && event.type === "transcript") posture?.heard(event.is_final);
      if (result === "handle" && event.type === "transcript" && event.is_final) listeningUI?.input(event.text);
      adapters.onEvent?.(event, result);
    },
    onTiming: reportTiming,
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
  }
  const startVision = adapters.startVision ?? (async (video, observe, isCurrent, reportState, control = {}) => {
    const [runtime, clock, assets] = await Promise.all([
      import("/vision/runtime/index.js"), import("/web/audio/clock.js"),
      import("/vision/runtime/local-assets.js"),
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
        stageActions?.face(snapshot);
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
    const paths = assets.localAssetPaths();
    const probe = await assets.probeLocalAssets(fetch, {
      modelsRoot: assets.DEFAULT_LOCAL_MODELS_ROOT,
      verifyGet: true,
    });
    if (!probe.ok) {
      throw new assets.VisionModelMissingError(probe.missingFiles, "本地视觉资源探测失败");
    }
    return runtime.startVision(video, observe, {
      ...settings,
      localOnly: true,
      umdUrlRemote: null,
      moduleUrl: paths.moduleUrl,
      umdUrlLocal: paths.umdUrlLocal,
      wasmRoot: paths.wasmRoot,
      modelUrl: paths.modelUrl,
    }, { signal: control?.signal, cameraEpoch: control?.cameraEpoch });
  });
  devices = bindDevices(bootstrap, liveSession, {
    ...adapters,
    startVision,
    nowMs: () => now(),
    onCameraState(state, message) {
      stageActions?.camera(state === "on" || state === "starting");
      livePanel.timeline.camera(state, message || (state === "on" ? "摄像头已开启"
        : state === "starting" ? "正在打开摄像头" : "摄像头已关闭"));
      if (state === "off" || state === "error") {
        stageActions?.face(null);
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
  removeKitten?.();
  removeKitten = undefined;
  mixer?.finish();
  posture?.stop();
  listeningUI?.reset();
  stageActions?.clear();
  devices?.dispose();
  devices = undefined;
  connection?.dispose();
  connection = undefined;
  clearTimeout(blinkTimer);
  clearTimeout(reflexTimer);
  nodAnimation?.cancel();
  reflex = undefined;
  setStageAffect(null);
  stopFrameMeter();
  liveSession?.dispose();
  liveSession = undefined;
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
    optionalAsset(manifestUrl),
    optionalAsset(sceneUrl),
    optionalAsset(characterUrl),
  ]);
  if (liveMode) setupLivePanel();
  manifest = assets ?? placeholderManifest(catalog);
  document.querySelector("#character-name").textContent = character?.name ?? "普绪喀";
  characterDescription.textContent = character?.personality ?? "";
  characterOpening = character?.opening ?? "";
  characterAppearance.textContent = character?.appearance ?? "";
  characterVoice.textContent = character?.voice ?? "";
  characterStrategy.textContent = character?.strategy ?? "";
  document.body.dataset.characterVoice = character?.voice_id ?? "";

  syncSystemMotion();
  if (typeof motionQuery.addEventListener === "function") motionQuery.addEventListener("change", syncSystemMotion);
  else motionQuery.addListener?.(syncSystemMotion);
  try { setMotion(localStorage.getItem("psyche-avatar-motion") || "system"); } catch { setMotion("system"); }

  motionPreset.addEventListener("change", () => setMotion(motionPreset.value));

  cases = new Map(examples.map((example) => [example.id, example]));
  if (scenes) sceneView = mountScene({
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
  bindWeather(stage, cityInput, weatherPreset, setWeather);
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
  portraits = bindPortraits({ canvas, render, appearance: characterAppearance });
  // 自然姿态/动效偏好对照片数字人同样生效；静态联调页没有 live 层的监听。
  document.querySelector("#listen-move")?.addEventListener("change", render);
  render();
  await loadAssets();
  if (liveMode) {
    // Standalone studies mount their own controls. Only the project page loads this mixer.
    if (document.querySelector("#sound-entry[hidden]") && document.querySelector("#sound-panel")) {
      bindRoomLayout(userMode);
      mixer = bindSound(stage,(enabled,message)=>{
        ambientEnabled=enabled;
        livePanel?.timeline.config("scene.ambient",message);
      });
    }
    stageActions = bindStageActions(stage, () => {
      if (liveView && !anchors.checked && !reference.checked) drawAvatar(avatarPose(liveView));
    }, () => motionLevel);
    if (document.querySelector("#sound-panel")) removeKitten = bindKitten(stage, () => motionLevel);
    moments = bindMoments(stage, stageActions, () => motionLevel, () => {
      if (!reflex || reflex.hasRecentBlink()) return;
      reflex.blink();
      render();
      scheduleReflexExpiry();
    }, mixer);
    posture = bindPosture(canvas, stage, () => {
      if(liveView && !anchors.checked && !reference.checked)drawAvatar(avatarPose(liveView));
    });
    if (posture) {
      const natural=document.querySelector("#listen-move");
      function portraitControl(){
        const active=natural.checked && motionLevel==="full";
        canvas.tabIndex=active?0:-1;
        canvas.setAttribute("role",active?"button":"img");
        canvas.setAttribute("aria-label",active?"和普绪喀打招呼":"数字人普绪喀");
      }
      portraitControl();
      natural.addEventListener("change",portraitControl);
      motionPreset.addEventListener("change",portraitControl);
      document.querySelector("#conversation-input").addEventListener("input",event=>{
        const t=performance.now();
        if (!event.target.value||!natural.checked||t-typingAt<6500||liveView.state!=="ready") return;
        typingAt=t;
        stageActions.attend(-.12,.63,620);
      });
      canvas.addEventListener("keydown",event=>{
        if(natural.checked && ["Enter"," "].includes(event.key))stageActions.center();
      });
    }
    listeningUI = bindListening(stage, key =>
      stage.dispatchEvent(new CustomEvent("choose-photo", { detail: key })));
  }
  render();
  if (liveMode) {
    let memoryView;
    const startCapture = async (options) => {
      const audio = await import("/web/audio/index.js");
      return audio.startCapture(options);
    };
    connection = createConnection({
      catalog,
      mount(data, send) {
        if (data.features.memory) {
          memoryView ??= import("/static/memories.js")
            .then(({ bindMemories }) => bindMemories(document.querySelector("#memory-manager"), { reveal: false }))
            .catch(() => null);
          memoryView.then((view) => view?.refresh());
        }
        return mount(data, send, {
          startCapture,
          onEvent(event, result) {
            if (result === "handle" && event.type.startsWith("memory.")) {
              if (event.type === "memory.propose") livePanel.openMemory();
              memoryView?.then((view) => view?.apply(event));
            }
          },
        });
      },
      onStatus: (state, message) => livePanel.connection(state, message),
      onSend(event) {
        if (event.type === "input.text") listeningUI?.input(event.text);
        if (!userMode) livePanel.timeline.event("发", event);
      },
      onUnconfirmed: (texts) => livePanel.recoverDraft(texts),
    });
    if(userMode)posture?.greet();
    if (pageParams.get("acceptance") === "1") checks?.open();
    connection.open();
    window.addEventListener("pagehide", dispose, { once: true });
  }
}

try {
  await initialize();
} catch (error) {
  assetsStatus.textContent = `预览加载失败 · ${error.message}`;
  notice.textContent = "页面暂时无法加载，请刷新重试。";
  notice.hidden = false;
  console.error(error);
}
