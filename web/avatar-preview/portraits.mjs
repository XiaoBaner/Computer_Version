import { faces, bindSculpt } from "./sculpt.mjs";
import { bindPhotoEditor, animateLips } from "./photo-editor.mjs";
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
  return id === "custom" || presets.some(([key]) => key === id) ? id : "psyche";
}

export function mouthGap(pose) {
  if (pose.state === "interrupted") return 0;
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
  const blink = { closed: 0, half: .5, open: 1 }[pose.eyelid] ?? 1;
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
    const browY = 94 - (pose.expression === "attentive" ? 3 : 0)
      - (pose.expression === "clarify" && side === 1 ? 6 : 0);
    c.lineWidth = 3.8;
    c.beginPath();
    c.moveTo(x - side * 10, browY - (concern ? 5 : 0));
    c.quadraticCurveTo(x, browY - (thoughtful ? 2 : 7), x + side * 10, browY);
    c.stroke();
  }
  const opening = mouthGap(pose);
  const smile = concern || thoughtful || pose.mouth === "pressed" ? 1 : soft ? 8 : 5;
  const widthM = pose.mouth === "round" ? 8 : 14 + opening * 2;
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

function thumbnail(item) {
  const { x, y } = item.landmarks;
  const size = item.base === "lin" ? 650 : 780;
  item.c.clearRect(0, 0, 180, 180);
  item.c.drawImage(item.image, x-size/2, y-size*.42, size, size, 0, 0, 180, 180);
}

function paintReal(c, item, pose) {
  const { image, landmarks: f } = item;
  c.save();
  c.drawImage(image, 0, 0);
  if (pose.eyelid === "closed" || pose.eyelid === "half") {
    const half = pose.eyelid === "half";
    const w = (item.base === "lin" ? 31 : 36) * (f.eye || 1);
    for (const sign of [-1, 1]) {
      const x = f.x + sign*f.span/2, y = f.y;
      const shade = c.createLinearGradient(0, y - w*.5, 0, y + w*.4);
      shade.addColorStop(0, f.lid);
      shade.addColorStop(.65, f.lid);
      shade.addColorStop(1, "#88544a");
      c.fillStyle = shade;
      c.beginPath();
      c.moveTo(x-w, y+4);
      c.quadraticCurveTo(x, y-w*1.15, x+w, y+4);
      c.quadraticCurveTo(x, y + (half ? -7 : w*.65), x-w, y+4);
      c.fill();
      c.strokeStyle = "#583c35";
      c.lineWidth = 3.1;
      c.beginPath();
      c.moveTo(x-w, y+4);
      c.quadraticCurveTo(x, y + (half ? -7 : w*.65), x+w, y+4);
      c.stroke();
    }
  }
  animateLips(c, image, f.x, f.mouth, Math.round(f.radius), f.arc, mouthGap(pose));
  c.restore();
}

function paintItem(c, item, pose) {
  if (item.human) item.human.draw(pose, mouthGap(pose));
  else if (item.rig) item.rig.draw(c, pose, mouthGap(pose));
  else if (item.landmarks) paintReal(c, item, pose);
  else paintCharacter(c, item.image, pose);
}

export function bindPortraits({ canvas, render, appearance, onSelect, onRenderError, canRestore }) {
  const list = byId("real-looks");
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
  let previewFrame;
  let motionLevel = "full";
  try { preference = savedPreset(localStorage.getItem(storageKey)); } catch {}

  function setCamera() {
    const base = choices.get(selected).base;
    byId("framing").hidden = !base;
    if (base && base !== "custom") {
      const { height, top } = choices.get(selected).rig?.framing(distance.valueAsNumber) ?? framing(base, distance.valueAsNumber);
      canvas.style.height = height + "%";
      canvas.style.top = top + "%";
      canvas.style.maxWidth = "none";
      canvas.style.bottom = "auto";
    } else {
      for (const prop of ["height", "top", "max-width", "bottom"]) canvas.style.removeProperty(prop);
    }
  }
  distance.addEventListener("input", () => {
    setCamera();
    if (selected === "custom") choices.get(selected).human.zoom(distance.valueAsNumber);
    try { localStorage.setItem(distanceKey, distance.value); } catch {}
  });

  function select(id, save = true, options = {}) {
    const item = choices.get(id);
    if (!item || item.button.disabled) return;
    const previous = selected;
    cancelAnimationFrame(previewFrame);
    choices.get(selected)?.rig?.pause();
    selected = id;
    setCamera();
    canvas.hidden = id === "custom";
    byId("human-stage").hidden = id !== "custom";
    if (id === "custom") item.human.zoom(distance.valueAsNumber);
    preview.hidden = id === "psyche" || (id === "photo" && motionLevel === "off");
    lastPose = undefined;
    if (save) {
      preference = savedPreset(id);
      try {
        if (id !== "photo") localStorage.setItem(storageKey, id);
      } catch {}
    }
    for (const [key, { button }] of choices) button.setAttribute("aria-pressed", String(key === id));
    status.textContent = id === "photo" ? (options.persist === false ? "照片 · 仅本页" : "照片 · 正在保存…") : "当前 · " + item.name;
    canvas.dataset.look = id;
    canvas.setAttribute("aria-label", "数字人普绪喀，形象为" + item.name);
    appearance.textContent = id === "psyche" ? original : id === "photo"
      ? "根据照片生成的动态形象，跟随对话调整口型、视线和表情。" : item.name + (item.base ? " · 写实形象" : " · 动态插画形象");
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
      if (choices.has("photo")) forget();
      if (selected === "photo") select("psyche", false, { persist: false });
      try { onRenderError?.(normalized, { source, fallback: "psyche" }); } catch (callbackError) {}
    } finally {
      handlingRenderError = false;
    }
    return normalized;
  }
  preview.addEventListener("click", () => {
    const item = choices.get(selected);
    if (!item?.image || selected === "psyche") return;
    closeSettings();
    cancelAnimationFrame(previewFrame);
    const c = canvas.getContext("2d");
    const start = performance.now();
    const tick = (now) => {
      const t = (now - start) / (item.rig ? 2950 : 1600);
      lastPose = undefined;
      if (t >= 1 || (item.rig && motionLevel === "off") || ["speaking", "interrupted", "closing"].includes(byId("stage").dataset.state)) {
        render();
        return;
      }
      if (item.rig?.getRenderError?.()) {
        handleActiveRenderError(item.rig.getRenderError(), "photo");
        return;
      }
      if (!item.rig) c.clearRect(0, 0, canvas.width, canvas.height);
      const level = Math.abs(Math.sin(t * Math.PI * 5)) * Math.sin(t * Math.PI);
      try {
        paintItem(c, item, {
          motionLevel,
          mouthLevel: item.rig ? Math.min(1,level*(.95+.4*Math.sin(34*t))+.14*Math.abs(Math.sin(28*t))) : level,
          expression: item.rig && t<.35 ? "attentive" : "relief",
          mouth: item.rig && t>.23 && t<.36 ? "round" : "wide",
          gazeX: item.rig && t>.4 && t<.56 ? .36 : 0,
          eyelid: t > .24 && t < (item.rig ? .29 : .32) ? "closed" : "open",
        });
      } catch (error) {
        cancelAnimationFrame(previewFrame);
        handleActiveRenderError(error, item.rig ? "photo" : "preview");
        return;
      }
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
  remove.addEventListener("click", () => {
    if (selected === "photo") select("psyche");
    forget();
    choose.focus();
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
    if (!event.target.closest(".settings, #portrait-dialog, #sculpt-dialog, #role-popover")) settings.open = false;
  });
  settings.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      settings.open = false;
      settings.querySelector("summary").focus();
    }
  });
  window.addEventListener("pagehide", () => {
    if (selected === "photo") select("psyche", false);
    forget();
  });
  return {
    select(id, save = true, options = {}) { select(id, save, options); },
    selected: () => selected,
    restorePhoto(rig, options = {}) { usePhotoRig(rig, options); },
    photoRig() { return choices.get("photo")?.rig || null; },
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
        handleActiveRenderError(item.rig.getRenderError(), "photo");
        return;
      }
      const key = [selected, pose.expression, pose.eyelid, pose.mouth, mouthGap(pose),
        pose.gazeX, pose.gazeY, pose.eyeExpression, pose.state, pose.motionLevel,
        pose.natural, pose.mouthTone, pose.jawLevel].join("/");
      if (lastPose === key) return;
      lastPose = key;
      if (!item.rig) c.clearRect(0, 0, canvas.width, canvas.height);
      try {
        paintItem(c, item, pose);
      } catch (error) {
        handleActiveRenderError(error, item.rig ? "photo" : "look");
      }
    },
    invalidate() { lastPose = undefined; },
    sculptReset() { sculpt?.reset?.(); lastPose = undefined; },
    sculptRefresh() { sculpt?.refresh?.(); lastPose = undefined; },
  };
}
