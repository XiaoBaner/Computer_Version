import { faces, bindSculpt } from "./sculpt.mjs";
import { articulate, previewSpeech } from "./v4/articulation.mjs";
import { createPerformance, previewExpression } from "./v4/face-performance.mjs";
import { paintPortraitLips } from "./v4/portrait-lips.mjs";
import { paintPortraitEyes, loadPortraitLids } from "./v4/portrait-eyes.mjs";
import { bindPhotoEditor } from "./photo-editor.mjs";
import { RENDER_ERROR_CODES, RenderError, assertFrameVisible, normalizeRenderError } from "./v4/avatar-errors.mjs";

const presets = [
  ["lin", "男生", "./characters/lin.png"],
  ["psyche", "女生", "/assets/avatar/psyche-v1/references/neutral.png"],
  ["tang", "小女孩", "./characters/tang.png"],
  ["he", "小禾", "./characters/he.svg"],
  ["yu", "知屿", "./characters/yu.svg"],
  ["qiu", "秋棠", "./characters/qiu.svg"],
];
const storageKey = "psyche-avatar-preset-v1";
const byId = (id) => document.getElementById(id);
const clamp = (x) => Math.max(-1, Math.min(1, Number(x) || 0));

export function savedPreset(id) {
  return id === "custom" || id === "live2d" || presets.some(([key]) => key === id) ? id : "psyche";
}

export function mouthGap(pose) {
  if (["interrupted","closing","closed","ended"].includes(pose.state)
    || ["closed","pressed"].includes(pose.mouth)) return 0;
  const fallback = { slightly_open: .32, round: .72, wide: 1 }[pose.mouth];
  return Math.max(0, clamp(pose.mouthLevel ?? fallback));
}

const PROBE_POSE = Object.freeze({
  state: "ready", expression: "neutral", mouth: "closed", eyelid: "open",
  gazeX: 0, gazeY: 0, motionLevel: "reduce", natural: false,
});
function frameHasPixels(ctx, width, height) {
  try {
    const data = ctx.getImageData(0, 0, width, height).data;
    for (let i = 3; i < data.length; i += 4) if (data[i] > 0) return true;
    return false;
  } catch (error) { return false; }
}
// B036 (A013): an uninstallable candidate must fail on its first rendered
// frame (thumbnail + probe) before the current portrait is replaced.
export async function verifyCandidateFrame(rig) {
  if (!rig || typeof rig.thumbnail !== "function" || typeof rig.draw !== "function") {
    throw new Error("照片绑定缺少首帧绘制接口。");
  }
  const thumb = document.createElement("canvas");
  thumb.width = thumb.height = 180;
  const tctx = thumb.getContext("2d", { willReadFrequently: true });
  await Promise.resolve(rig.thumbnail(tctx));
  if (!frameHasPixels(tctx, 180, 180)) {
    thumb.width = thumb.height = 1;
    throw new Error("照片绑定缩略图为空白。");
  }
  const probe = document.createElement("canvas");
  probe.width = 270; probe.height = 360;
  const pctx = probe.getContext("2d", { willReadFrequently: true });
  try {
    await Promise.resolve(rig.draw(pctx, PROBE_POSE, 0));
    const painted = frameHasPixels(pctx, probe.width, probe.height);
    if (!painted) throw new Error("照片绑定首帧为空白。");
    return true;
  } finally {
    thumb.width = thumb.height = 1;
    probe.width = probe.height = 1;
  }
}

// DiceBear Avataaars artwork has a 280-unit viewBox. Eyes, brows and lips are
// drawn here instead of baked into the SVG so they follow the existing player.
export function paintCharacter(c, base, pose, thumbnail = false) {
  const { width, height } = c.canvas;
  c.save();
  const scale = thumbnail ? width / 232 : Math.min(height / 280, width / 234);
  c.translate(width / 2, thumbnail ? 0 : height - 280 * scale);
  c.scale(scale, scale);
  c.translate(-140, 0);
  c.drawImage(base, 0, 0, 280, 280);
  function oval(x, y, w, h, color) {
    c.fillStyle = color;
    c.beginPath();
    c.ellipse(x, y, w, h, 0, 0, Math.PI * 2);
    c.fill();
  }
  const concern = pose.expression === "concern";
  const thoughtful = pose.expression === "thoughtful";
  const soft = pose.expression === "relief";
  const blink = pose.eyeOpen ?? { closed: 0, half: .5, open: 1 }[pose.eyelid] ?? 1;
  const ink = "#45342f";
  c.lineCap = "round";
  for (const side of [-1, 1]) {
    const x = 140 + 26 * side;
    const y = 112;
    oval(x + side * 7, 126, 10, 4, soft ? "#ca54423f" : "#ca544224");
    const eyeX = x + clamp(pose.gazeX) * 3;
    const eyeY = y + clamp(pose.gazeY) * 2;
    c.strokeStyle = ink;
    c.lineWidth = 3;
    if (blink) {
      oval(eyeX, eyeY, 5.5, 6.3 * blink, ink);
      oval(eyeX - 1.6, eyeY - 2 * blink, 1.5, 1.5 * blink, "#fffcf1");
    } else {
      c.beginPath();
      c.moveTo(x - 6, y);
      c.quadraticCurveTo(x, y + 3, x + 6, y);
      c.stroke();
    }
    const browY = pose.affect
      ? 94 - 5*pose.affect.brow - (side===1 ? 4*pose.affect.asym : 0) - 3*pose.affect.accent
      : 94 - (pose.expression === "attentive" ? 3 : 0)
      - (pose.expression === "clarify" && side === 1 ? 6 : 0);
    c.lineWidth = 3.8;
    c.beginPath();
    c.moveTo(x - side * 10, browY - (pose.affect ? pose.affect.knit*5 : concern ? 5 : 0));
    c.quadraticCurveTo(x, browY - (thoughtful ? 2 : 7), x + side * 10, browY);
    c.stroke();
  }
  const {shape, gap:opening, width:lipWidth} = articulate(pose, mouthGap(pose));
  const smile = shape==="pressed" ? 1 : pose.affect ? 4+5*pose.affect.smile : concern || thoughtful ? 1 : soft ? 8 : 5;
  const widthM = (shape === "round" ? 11 : 14 + opening * 2) * lipWidth;
  c.lineWidth = 3.4;
  c.strokeStyle = "#85493e";
  c.beginPath();
  c.moveTo(140 - widthM, 151);
  c.quadraticCurveTo(140, 151 + smile - 6 * opening, 140 + widthM, 151);
  if (opening > .02) {
    c.quadraticCurveTo(140, 151 + smile + 26 * opening, 140 - widthM, 151);
    c.fillStyle = "#723636";
    c.fill();
    c.save();
    c.clip();
    oval(140, 156 + 13 * opening, 10, 6, "#e38d80");
    c.restore();
  } else c.stroke();
  c.restore();
}

export function framing(base, value) {
  const t = Math.max(0, Math.min(100, value)) / 100;
  // Preserve a little air above the hair as the shoulders leave the frame.
  const [zoom, hair] = { psyche: [93, .046], lin: [126, .004], tang: [96, .007] }[base];
  const height = 94 + zoom * t;
  return { height, top: Math.max(100 - height, 6 - hair * height) };
}

// V4 shares one portrait frame across desktop and narrow windows. Camera
// distance moves the lips instead of scaling every source image identically.
// Crown rows measured at the first seven opaque pixels in the supplied PNGs.
const crownRow = { psyche: 75, lin: 10, tang: 17 };
export function stageFraming(base, value, rig) {
  const t = Math.max(0, Math.min(100, Number(value) || 0));
  const crown = base === "photo" ? rig?.projection?.crown ?? 68 / 1448 : crownRow[base] / 1448;
  const lip = base === "photo" ? rig?.projection?.lip ?? .346 : faces[base].mouth / 1448;
  const headroom = 10;
  const face = Math.max(.12, Math.min(.60, lip - crown));
  // Waist, default conversation, shoulder. At the default the lip line is
  // 41% down the screen, clear of both long captions and the foreground.
  const target = t <= 72 ? 35.6 + 5.4 * t / 72 : 41 + 6 * (t - 72) / 28;
  const height = (target - headroom) / face;
  const top = headroom - crown * height;
  const bottom = rig?.projection?.bottom;
  if (base === "photo" && bottom > lip && top + bottom * height < 100) {
    // A close crop may contain no torso. Blend only the lower edge that
    // would otherwise cut straight across the scene. Keep the mouth opaque.
    const blend = Math.min(10 / height, (bottom - lip) * .54);
    return { height, top, fadeStart: (bottom - blend) * 100, fadeEnd: bottom * 100 };
  }
  return { height, top };
}

function thumbnail(item) {
  const { x, y } = item.landmarks;
  const size = item.base === "lin" ? 650 : 780;
  item.c.clearRect(0, 0, 180, 180);
  item.c.drawImage(item.image, x-size/2, y-size*.42, size, size, 0, 0, 180, 180);
}

// Project the neck and the collar as separate joints. Clip in output space
// before placing each section so its two neighbours share an exact pixel row.
// Upper face, eyelid atlas and lip atlas always share the same rigid frame.
export function portraitJoints(f, h, posture) {
  const { pitch, yaw, roll, breath } = posture;
  const neck = f.chin + f.span*.22, collar = neck + f.span*1.18;
  const dx = f.span*yaw*.8, dy = f.span*pitch*.87, lift = -f.span*.024*breath;
  const a = -dx/(collar-neck), b = (lift-dy)/(collar-neck);
  const torso = -lift/(h-collar);
  const r = roll*.68;
  const upper = Math.round(neck+dy), lower = Math.round(collar+lift);
  // First-order projection of small rotations about the neck. The shirt
  // rises at the clavicle only; the bottom centre remains fixed.
  return [
    { from:0, to:upper, matrix:[1,r,-r,1,dx+r*neck,dy-r*f.x] },
    { from:upper, to:lower, matrix:[1,r,a,1+b,dx-a*neck,dy-r*f.x-b*neck] },
    { from:lower, to:h, matrix:[1,r,0,1+torso,0,-r*f.x-h*torso] },
  ];
}

function paintReal(c, item, pose) {
  const { image, landmarks: f } = item;
  const p=pose.posture;
  const moving=p && (p.pitch || p.yaw || p.roll || p.breath);
  const {width,height}=image;
  const sections=moving ? portraitJoints(f,height,p) : [{from:0,to:height}];
  for (const {from,to,matrix} of sections) {
    c.save();
    if (matrix) {
      c.beginPath();
      c.rect(0,from,width,to-from);
      c.clip();
      c.transform(...matrix);
    }
    c.drawImage(image, 0, 0);
    if (!from) {
      paintPortraitEyes(c, image, f, pose);
      paintPortraitLips(c, image, f, pose, mouthGap(pose));
    }
    c.restore();
  }
}

function paintItem(c, item, pose) {
  if (item.human) item.human.draw(pose, mouthGap(pose));
  else if (item.rig) item.rig.draw(c, pose, mouthGap(pose));
  else if (item.landmarks) paintReal(c, item, pose);
  else paintCharacter(c, item.image, pose);
}

export function bindPortraits({ canvas, render, appearance, onSelect, onRenderError, canRestore }) {
  const list = byId("real-looks");
  loadPortraitLids();
  const distance = byId("closeness");
  const distanceKey = "psyche-closeness-v1";
  try {
    const raw = localStorage.getItem(distanceKey);
    if (raw && /^([0-9]{1,2}|100)$/.test(raw)) distance.value = raw;
  } catch {}
  const settings = document.querySelector(".settings");
  if (location.hash === "#looks") settings.open = true;
  const status = byId("look-status");
  const preview = byId("try-look");
  const original = appearance.textContent;
  const choices = new Map();
  let selected = "psyche";
  let lastPose;
  let preference;
  const dialog = byId("custom-dialog");
  let previewFrame, previewStarted = null, revision = 0;
  let perform = createPerformance();
  let motionLevel = "full";
  try { preference = savedPreset(localStorage.getItem(storageKey)); } catch {}

  function setCamera() {
    const { base, rig, human } = choices.get(selected);
    const zoom = distance.valueAsNumber;
    byId("framing").hidden = !base;
    const portrait = base === "live2d" || base === "cubism";
    if (portrait) rig.zoom(zoom);
    if (base === "custom") human.zoom(dialog ? zoom * .58 : zoom);
    if (base && base !== "custom" && !portrait) {
      const { height, top, fadeStart, fadeEnd } = dialog ? stageFraming(base, zoom, rig) : rig?.framing(zoom) ?? framing(base, zoom);
      if (dialog) {
        canvas.style.setProperty("--portrait-height", height + "%");
        canvas.style.setProperty("--portrait-top", top + "%");
        canvas.style.setProperty("--photo-fade-start", (fadeStart ?? 100) + "%");
        canvas.style.setProperty("--photo-fade-end", (fadeEnd ?? 100) + "%");
      }
      canvas.style.height = height + "%";
      canvas.style.top = top + "%";
      canvas.style.maxWidth = "none";
      canvas.style.bottom = "auto";
    } else {
      for (const prop of ["height", "top", "max-width", "bottom", "--portrait-height", "--portrait-top",
        "--photo-fade-start", "--photo-fade-end"])
        canvas.style.removeProperty(prop);
    }
  }
  distance.addEventListener("input", () => {
    setCamera();
    try { localStorage.setItem(distanceKey, distance.value); } catch {}
  });

  function select(id, save = true, options = {}) {
    const item = choices.get(id);
    if (!item || item.button.disabled) return;
    revision++;
    previewStarted = null;
    perform = createPerformance();
    cancelAnimationFrame(previewFrame);
    choices.get(selected)?.rig?.pause();
    selected = id;
    setCamera();
    canvas.hidden = id === "custom";
    byId("human-stage").hidden = id !== "custom";
    preview.hidden = (!dialog && id === "psyche") || Boolean(item.rig && motionLevel === "off");
    lastPose = undefined;
    if (save && id !== "cubism") {
      preference = savedPreset(id);
      try {
        if (id !== "photo") localStorage.setItem(storageKey, id);
      } catch {}
    }
    for (const [key, { button }] of choices) button.setAttribute("aria-pressed", String(key === id));
    status.textContent = id === "photo" ? (options.persist === false ? "照片 · 仅本页" : "照片 · 正在保存…")
      : id === "live2d" ? (options.persist === false ? "动态立绘 · 仅本页" : "动态立绘 · 正在保存…") : "当前 · " + item.name;
    canvas.dataset.look = id;
    canvas.setAttribute("aria-label", "数字人普绪喀，形象为" + item.name);
    appearance.textContent = id === "psyche" ? original : id === "photo"
      ? "根据照片生成的动态形象，跟随对话调整口型、视线和表情。" : id === "live2d"
      ? "根据 2D 图片生成的 动态立绘，跟随对话调整眨眼、口型和呼吸。"
      : id === "cubism" ? "本机 Live2D 模型 · 仅本页使用"
      : item.name + (item.base ? " · 写实形象" : " · 动态插画形象");
    render();
    if (onSelect && save) {
      try { onSelect(id, { save, persist: options.persist !== false }); } catch (error) { console.warn("portrait selection listener failed", error); }
    }
  }

  function tile(id, name, target = list) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.look = id;
    button.setAttribute("aria-pressed", "false");
    const icon = document.createElement("canvas");
    icon.width = icon.height = 180;
    icon.setAttribute("aria-hidden", "true");
    button.append(icon, name);
    button.addEventListener("click", () => {
      select(id);
      if (matchMedia("(max-width: 919px)").matches) settings.open = false;
    });
    target.append(button);
    const item = { button, name, c: icon.getContext("2d") };
    choices.set(id, item);
    return item;
  }

  function closeSettings() {
    settings.open = false;
    settings.querySelector("summary").focus();
  }
  const sculpt = bindSculpt({
    canRestore,
    apply(human, save) {
      const item = choices.get("custom") || tile("custom", "自定义");
      Object.assign(item, { human, base: "custom", image: human });
      human.thumbnail(item.c);
      if (save || (preference === "custom" && selected === "psyche")) select("custom", save);
      if (save) closeSettings();
    },
  });
  for (const [id, name, path] of presets) {
    const item = tile(id, name, faces[id] ? list : byId("drawn-looks"));
    if (faces[id]) Object.assign(item, { base: id, landmarks: faces[id] });
    item.button.disabled = id !== "psyche";
    const image = new Image();
    image.onload = () => {
      item.image = image;
      if (item.landmarks) thumbnail(item);
      else paintCharacter(item.c, image, {}, true);
      item.button.disabled = false;
      if (preference === id && selected === "psyche") select(id, false);
    };
    image.onerror = () => { item.button.title = "缩略图加载失败，请刷新重试"; };
    image.src = new URL(path, import.meta.url).href;
  }
  select("psyche", false);
  let handlingRenderError = false;
  function handleActiveRenderError(error, source = "photo") {
    const normalized = normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
    if (handlingRenderError) return normalized;
    handlingRenderError = true;
    try {
      cancelAnimationFrame(previewFrame);
      if (source === "cubism") {
        if (selected === "cubism") select("psyche", false, {persist:false});
        forgetCubism();
      } else if (source === "live2d") {
        if (choices.has("live2d")) forgetLive2D();
        if (selected === "live2d") select("psyche", false, { persist: false });
      } else {
        if (choices.has("photo")) forget();
        if (selected === "photo") select("psyche", false, { persist: false });
      }
      try { onRenderError?.(normalized, { source, fallback: "psyche" }); } catch (callbackError) {}
    } finally {
      handlingRenderError = false;
    }
    return normalized;
  }
  const modelButton = byId("use-cubism");
  function forgetCubism() {
    const entry = choices.get("cubism");
    choices.delete("cubism");
    entry?.rig?.dispose();
    modelButton?.setAttribute("aria-pressed", "false");
  }
  async function selectCubism(current = () => dialog?.open) {
    if (!modelButton || modelButton.disabled || !current()) return false;
    if (choices.has("cubism")) { select("cubism", true, {persist:false}); return true; }
    const ticket = revision;
    let rig;
    modelButton.disabled = true;
    modelButton.setAttribute("aria-busy","true");
    status.textContent = "正在检查本机 Live2D 模型…";
    try {
      const adapter = await import("./v4/cubism-portrait.mjs");
      if (!await adapter.hasCubismAssets()) throw new Error("未安装本机 Cubism 运行库或模型。单张图片请选「动态立绘」。");
      if (revision !== ticket || !current()) return false;
      rig = await adapter.createCubismPortrait();
      await verifyCandidateFrame(rig);
      if (revision !== ticket || !current()) { rig.dispose(); return false; }
      rig.setErrorHandler(error => {
        if (choices.get("cubism")?.rig !== rig) return;
        if (selected === "cubism") handleActiveRenderError(error,"cubism");
        else forgetCubism();
      });
      choices.set("cubism", {button:modelButton, rig, image:rig, base:"cubism", name:"本机 Live2D 模型"});
      modelButton.disabled = false;
      select("cubism", true, {persist:false});
      return selected === "cubism";
    } catch (error) {
      rig?.dispose();
      if (revision === ticket) status.textContent = error.message || "模型加载失败，已保留当前形象。";
    } finally {
      modelButton.disabled = false;
      modelButton.removeAttribute("aria-busy");
    }
    return false;
  }
  modelButton?.addEventListener("click", () => selectCubism());
  function previewPose(pose, ms) {
    return {...pose, ...previewSpeech(ms), state:"speaking", expression:previewExpression(ms),
      eyelid:ms>960 && ms<1060 ? "closed" : "open", blinkAge:ms-875, blinkDuration:145, gazeX:0, gazeY:0};
  }
  preview.addEventListener("click", () => {
    const item = choices.get(selected);
    if (!item?.image) return;
    closeSettings();
    if (dialog?.open) dialog.close();
    cancelAnimationFrame(previewFrame);
    lastPose = undefined;
    previewStarted = performance.now();
    // V4 already has a frame loop. Keep the original page's preview independent.
    if (dialog) { render(); return; }
    const c = canvas.getContext("2d");
    const tick = now => {
      const ms = now-previewStarted;
      if (ms >= 3000 || ["speaking","interrupted","closing"].includes(byId("stage").dataset.state)) {
        previewStarted = null;
        lastPose = undefined;
        render();
        return;
      }
      if (!item.rig) c.clearRect(0,0,canvas.width,canvas.height);
      try { paintItem(c,item,previewPose({motionLevel},ms)); }
      catch (error) { handleActiveRenderError(error,item.rig ? selected : "preview"); return; }
      previewFrame = requestAnimationFrame(tick);
    };
    previewFrame = requestAnimationFrame(tick);
  });
  const remove = byId("remove-photo");
  const choose = byId("choose-photo");
  function forget() {
    const photo = choices.get("photo");
    if (!photo) return;
    try { photo.rig.dispose(); } catch (error) {}
    photo.c.clearRect(0, 0, 180, 180);
    photo.button.remove();
    choices.delete("photo");
    remove.hidden = true;
    choose.querySelector("span").textContent = "照片生成";
  }
  function forgetLive2D() {
    const item = choices.get("live2d");
    if (!item) return;
    try { item.rig.dispose(); } catch (error) {}
    item.c.clearRect(0, 0, 180, 180);
    item.button.remove();
    choices.delete("live2d");
    const removeLive2D = byId("remove-live2d");
    if (removeLive2D) removeLive2D.hidden = true;
    const chooseLive2D = byId("choose-live2d");
    if (chooseLive2D?.querySelector("span")) chooseLive2D.querySelector("span").textContent = "动态立绘";
  }
  remove.addEventListener("click", () => {
    if (selected === "photo") select("psyche");
    forget();
    choose.focus();
  });
  const removeLive2DButton = byId("remove-live2d");
  const chooseLive2D = byId("choose-live2d");
  removeLive2DButton?.addEventListener("click", () => {
    if (selected === "live2d") select("psyche");
    forgetLive2D();
    chooseLive2D?.focus();
  });
  function usePhotoRig(rig, options = {}) {
    // Verify thumbnail AND main candidate frame in independent targets before
    // touching the trusted old portrait (A027 / spec 2.2 item 6).
    if (!rig || typeof rig.thumbnail !== "function") throw new RenderError(RENDER_ERROR_CODES.RENDER_FAILED);
    const thumb = document.createElement("canvas");
    thumb.width = thumb.height = 180;
    try {
      rig.thumbnail(thumb.getContext("2d", { willReadFrequently: true }));
      assertFrameVisible(thumb, { minRatio: 0.01, code: RENDER_ERROR_CODES.FIRST_FRAME_TRANSPARENT });
      const main = document.createElement("canvas");
      main.width = 271;
      main.height = 362;
      const mainCtx = main.getContext("2d", { willReadFrequently: true });
      if (typeof rig.renderPreview === "function") {
        rig.renderPreview(mainCtx, { eyelid: "open", mouth: "closed", expression: "neutral", state: "ready" });
      } else {
        rig.draw(mainCtx, { state: "ready", expression: "neutral", mouth: "closed", eyelid: "open", motionLevel: "off", natural: false }, 0);
      }
      assertFrameVisible(main, { minRatio: 0.01, code: RENDER_ERROR_CODES.FIRST_FRAME_TRANSPARENT });
      main.width = 1;
      main.height = 1;
    } catch (error) {
      thumb.width = thumb.height = 1;
      throw normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
    }
    const item = choices.get("photo") || tile("photo", "我的形象");
    const oldRig = item.rig;
    if (typeof rig.setErrorHandler === "function") {
      rig.setErrorHandler((error) => {
        if (choices.get("photo")?.rig === rig) handleActiveRenderError(error, "photo");
      });
    }
    try { oldRig?.dispose(); } catch (error) {}
    Object.assign(item, { rig, image: rig, base: "photo" });
    item.c.clearRect(0, 0, 180, 180);
    item.c.drawImage(thumb, 0, 0);
    thumb.width = thumb.height = 1;
    remove.hidden = false;
    choose.querySelector("span").textContent = "更换照片";
    select("photo", true, { persist: options.persist !== false });
    closeSettings();
  }
  function useLive2DRig(rig, options = {}) {
    if (!rig || typeof rig.thumbnail !== "function" || typeof rig.draw !== "function") {
      throw new RenderError(RENDER_ERROR_CODES.RENDER_FAILED);
    }
    const thumb = document.createElement("canvas");
    thumb.width = thumb.height = 180;
    try {
      rig.thumbnail(thumb.getContext("2d", { willReadFrequently: true }));
      assertFrameVisible(thumb, { minRatio: 0.01, code: RENDER_ERROR_CODES.FIRST_FRAME_TRANSPARENT });
      const main = document.createElement("canvas");
      main.width = 271;
      main.height = 362;
      const mainCtx = main.getContext("2d", { willReadFrequently: true });
      if (typeof rig.renderPreview === "function") {
        rig.renderPreview(mainCtx, { eyelid: "open", mouth: "closed", expression: "neutral", state: "ready" });
      } else {
        rig.draw(mainCtx, { state: "ready", expression: "neutral", mouth: "closed", eyelid: "open", motionLevel: "off", natural: false }, 0);
      }
      assertFrameVisible(main, { minRatio: 0.01, code: RENDER_ERROR_CODES.FIRST_FRAME_TRANSPARENT });
      main.width = 1;
      main.height = 1;
    } catch (error) {
      thumb.width = thumb.height = 1;
      throw normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
    }
    const item = choices.get("live2d") || tile("live2d", "动态立绘");
    const oldRig = item.rig;
    if (typeof rig.setErrorHandler === "function") {
      rig.setErrorHandler((error) => {
        if (choices.get("live2d")?.rig === rig) handleActiveRenderError(error, "live2d");
      });
    }
    try { oldRig?.dispose(); } catch (error) {}
    Object.assign(item, { rig, image: rig, base: "live2d", name: "动态立绘" });
    item.c.clearRect(0, 0, 180, 180);
    item.c.drawImage(thumb, 0, 0);
    thumb.width = thumb.height = 1;
    if (removeLive2DButton) removeLive2DButton.hidden = false;
    if (chooseLive2D?.querySelector("span")) chooseLive2D.querySelector("span").textContent = "更换立绘";
    select("live2d", true, { persist: options.persist !== false });
    closeSettings();
  }
  function clearLive2D() {
    if (selected === "live2d") select("psyche", false, { persist: false });
    forgetLive2D();
  }
  // The legacy photo editor calls apply(rig) synchronously; usePhotoRig throws on
  // unverified frames, so guard its caller from replacing the old avatar.
  bindPhotoEditor(choose, (rig) => {
    try { usePhotoRig(rig, { persist: true }); }
    catch (error) {
      try { rig?.dispose?.(); } catch (disposeError) {}
      throw normalizeRenderError(error, RENDER_ERROR_CODES.RENDER_FAILED);
    }
  });
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".settings, #portrait-dialog, #sculpt-dialog, #live2d-wizard, #role-popover")) settings.open = false;
  });
  settings.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      settings.open = false;
      settings.querySelector("summary").focus();
    }
  });
  window.addEventListener("pagehide", () => {
    revision++;
    if (["photo","live2d","cubism"].includes(selected)) select("psyche", false);
    forgetCubism();
    forget();
    forgetLive2D();
  });
  return {
    select(id, save = true, options = {}) { select(id, save, options); },
    selected: () => selected,
    selectCubism,
    restorePhoto(rig, options = {}) { usePhotoRig(rig, options); },
    photoRig() { return choices.get("photo")?.rig || null; },
    restoreLive2D(rig, options = {}) { useLive2DRig(rig, options); },
    live2dRig() { return choices.get("live2d")?.rig || null; },
    clearLive2D() { clearLive2D(); },
    restoreSculpt(recipe) { return sculpt?.loadRecipe ? sculpt.loadRecipe(recipe) : Promise.reject(new Error("3D 编辑器不可用")); },
    reportRenderError(error, source = "photo") { return handleActiveRenderError(error, source); },
    active: () => selected !== "psyche",
    draw(c, pose) {
      const item = choices.get(selected);
      // Images load asynchronously; skip frames until the selected image is ready.
      if (!item || (!item.human && !item.rig && !item.image)) return;
      motionLevel = pose.motionLevel ?? "full";
      if (item.rig) preview.hidden = motionLevel === "off";
      if (item.rig?.getRenderError?.()) {
        handleActiveRenderError(item.rig.getRenderError(), selected);
        return;
      }
      const now = pose.now ?? performance.now();
      if (dialog && previewStarted !== null) {
        const ms = now-previewStarted;
        if (ms >= 3000 || pose.playback || pose.voiceQueued || ["speaking","interrupted","closing","closed"].includes(pose.state)) {
          previewStarted = null;
        } else pose = previewPose(pose,Math.max(0,ms));
      }
      pose = perform(pose, now);
      if (selected !== "live2d" && selected !== "cubism") {
        const key = [selected, pose.expression, pose.eyelid, pose.mouth, mouthGap(pose),
          pose.gazeX, pose.gazeY, pose.eyeExpression, pose.state, pose.motionLevel,
          pose.natural, pose.mouthTone, pose.jawLevel, pose.eyeOpen, ...Object.values(pose.affect),
          ...(item.landmarks||selected==="photo" ? Object.values(pose.posture) : [])].join("/");
        if (lastPose === key) return;
        lastPose = key;
      }
      if (!item.rig) c.clearRect(0, 0, canvas.width, canvas.height);
      try {
        paintItem(c, item, pose);
        return !item.human; // The separate 3D view does not update this canvas.
      } catch (error) {
        handleActiveRenderError(error, item.rig ? (selected) : "look");
      }
    },
    invalidate() { lastPose = undefined; },
    sculptReset() { sculpt?.reset?.(); lastPose = undefined; },
    sculptRefresh() { sculpt?.refresh?.(); lastPose = undefined; },
  };
}
