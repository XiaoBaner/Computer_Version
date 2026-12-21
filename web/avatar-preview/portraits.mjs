import { drawLids, closure } from "./natural-lids.mjs";
import { faces, bindSculpt } from "./sculpt.mjs";
import { bindPhotoEditor, animateLips } from "./photo-editor.mjs";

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
  const blink = pose.blinkAmount == null ? ({closed:0,half:.5}[pose.eyelid] ?? 1) : 1-pose.blinkAmount;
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
  drawLids(c,item,pose.blinkAmount ?? ({half:.5,closed:1}[pose.eyelid] || 0));
  animateLips(c, image, f.x, f.mouth, Math.round(f.radius), f.arc, mouthGap(pose));
  c.restore();
}

function paintItem(c, item, pose) {
  if (item.human) item.human.draw(pose, mouthGap(pose));
  else if (item.rig) item.rig.draw(c, pose, mouthGap(pose));
  else if (item.landmarks) paintReal(c, item, pose);
  else paintCharacter(c, item.image, pose);
}

export function bindPortraits({ canvas, render, appearance, onSelect }) {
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

  async function attachFace(item) {
    if(item.rig || item.loading || item.failed || !location.pathname.includes("/v4/")) return;
    item.loading=true;
    try {
      const [{createPortrait},{FaceLandmarker},{points}]=await Promise.all([
        import("./portrait-rig.mjs"),import("./forge/models/vision_bundle.mjs"),import("./preset-points.mjs"),
      ]);
      if(choices.get(selected)!==item) return;
      const source=document.createElement("canvas");
      source.width=item.image.naturalWidth; source.height=item.image.naturalHeight;
      source.getContext("2d").drawImage(item.image,0,0);
      item.rig=createPortrait(source,points[item.base],FaceLandmarker,true);
      lastPose=undefined;
      render();
    } catch(err) {
      item.failed=true;
      console.warn("保留基础动画，面部网格未加载",err);
    } finally {item.loading=false;}
  }

  function setCamera() {
    const base = choices.get(selected).base;
    byId("framing").hidden = !base;
    if (base && base !== "custom") {
      const { height, top } = base==="photo" ? choices.get(selected).rig.framing(distance.valueAsNumber) : framing(base, distance.valueAsNumber);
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

  function select(id, save = true) {
    const item = choices.get(id);
    if (!item || item.button.disabled) return;
    const previous = selected;
    cancelAnimationFrame(previewFrame);
    previewFrame=undefined;
    choices.get(selected)?.rig?.pause();
    selected = id;
    const [width,height]=id==="photo" && item.rig?.dimensions ? item.rig.dimensions : [1086,1448];
    if(canvas.width!==width || canvas.height!==height){
      canvas.width=width;canvas.height=height;
    }
    if (item.image && item.landmarks) attachFace(item);
    setCamera();
    canvas.hidden = id === "custom";
    byId("human-stage").hidden = id !== "custom";
    if (id === "custom") item.human.zoom(distance.valueAsNumber);
    preview.hidden = motionLevel === "off" || (id === "psyche" && !onSelect);
    lastPose = undefined;
    if (save) {
      preference = savedPreset(id);
      try {
        if (id !== "photo") localStorage.setItem(storageKey, id);
      } catch {}
    }
    for (const [key, { button }] of choices) button.setAttribute("aria-pressed", String(key === id));
    status.textContent = id === "photo" ? (onSelect ? "照片 · 本机生成" : "照片 · 仅本页") : "当前 · " + item.name;
    canvas.dataset.look = id;
    canvas.setAttribute("aria-label", "数字人普绪喀，形象为" + item.name);
    appearance.textContent = id === "psyche" ? original : id === "photo"
      ? "根据照片生成的动态形象，跟随对话调整口型、视线和表情。" : item.name + (item.base ? " · 写实形象" : " · 动态插画形象");
    render();
    if (onSelect && save) {
      try { onSelect(id, { save }); } catch (error) { console.warn("portrait selection listener failed", error); }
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
  bindSculpt({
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
      if (item.landmarks && id===selected) attachFace(item);
      if (preference === id && selected === "psyche") select(id, false);
    };
    image.onerror = () => { item.button.title = "缩略图加载失败，请刷新重试"; };
    image.src = new URL(path, import.meta.url).href;
  }
  select("psyche", false);
  preview.addEventListener("click", () => {
    const item = choices.get(selected);
    if (!item?.image || (selected==="psyche" && !onSelect)) return;
    closeSettings();
    const panel=byId("custom-dialog");
    if(panel?.open) panel.close();
    cancelAnimationFrame(previewFrame);
    const c = canvas.getContext("2d");
    const start = performance.now();
    const tick = (now) => {
      const t = (now - start) / (item.rig ? 2950 : 1600);
      lastPose = undefined;
      if (t >= 1 || (item.rig && motionLevel === "off") || ["speaking", "interrupted", "closing"].includes(byId("stage").dataset.state)) {
        previewFrame=undefined;
        render();
        return;
      }
      if (!item.rig) c.clearRect(0, 0, canvas.width, canvas.height);
      const level = Math.abs(Math.sin(t * Math.PI * 5)) * Math.sin(t * Math.PI);
      paintItem(c, item, {
        motionLevel,
        mouthLevel: item.rig ? Math.min(1,level*(.95+.4*Math.sin(34*t))+.14*Math.abs(Math.sin(28*t))) : level,
        expression: !item.rig ? "relief" : t<.24 ? "attentive" : t<.49 ? "thoughtful" : t<.73 ? "clarify" : "relief",
        mouth: item.rig && t>.23 && t<.36 ? "round" : "wide",
        gazeX: item.rig && t>.4 && t<.56 ? .36 : 0,
        blinkAmount: closure(t-.21,item.rig ? .085 : .15),
        eyelid: t > .24 && t < (item.rig ? .29 : .32) ? "closed" : "open",
      });
      previewFrame = requestAnimationFrame(tick);
    };
    previewFrame = requestAnimationFrame(tick);
  });
  const remove = byId("remove-photo");
  const choose = byId("choose-photo");
  function forget() {
    const photo = choices.get("photo");
    if (!photo) return;
    photo.rig.dispose();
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
  function usePhotoRig(rig) {
    // Verify a usable frame before discarding a previously selected portrait.
    const thumb = document.createElement("canvas");
    thumb.width = thumb.height = 180;
    rig.thumbnail(thumb.getContext("2d"));
    const item = choices.get("photo") || tile("photo", "我的形象");
    item.rig?.dispose();
    Object.assign(item, { rig, image:rig, base:"photo" });
    item.c.clearRect(0, 0, 180, 180);
    item.c.drawImage(thumb, 0, 0);
    thumb.width = 1;
    remove.hidden = false;
    choose.querySelector("span").textContent = "更换照片";
    select("photo");
    closeSettings();
  }
  bindPhotoEditor(choose, usePhotoRig);
  document.addEventListener("click", (event) => {
    if (!event.target.closest(".settings, #portrait-dialog, #sculpt-dialog")) settings.open = false;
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
    select(id, save = true) { select(id, save); },
    selected: () => selected,
    restorePhoto(rig) { usePhotoRig(rig); },
    photoRig() { return choices.get("photo")?.rig || null; },
    active: () => selected !== "psyche",
    draw(c, pose) {
      if(previewFrame!=null) {
        if(!["speaking","interrupted","closing","interrupting","cancelling"].includes(pose.state)) return;
        cancelAnimationFrame(previewFrame);
        previewFrame=undefined;
        lastPose=undefined;
      }
      const item = choices.get(selected);
      // Images load asynchronously; skip frames until the selected image is ready.
      if (!item || (!item.human && !item.rig && !item.image)) return;
      motionLevel = pose.motionLevel ?? "full";
      if (item.rig) preview.hidden = motionLevel === "off";
      const key = [selected, pose.turn, pose.caption, pose.blinkAmount, pose.expression, pose.eyelid, pose.mouth, mouthGap(pose),
        pose.gazeX, pose.gazeY, pose.eyeExpression, pose.state, pose.motionLevel,
        pose.natural, pose.mouthTone, pose.jawLevel].join("/");
      if (lastPose === key) return;
      lastPose = key;
      if (!item.rig) c.clearRect(0, 0, canvas.width, canvas.height);
      paintItem(c, item, pose);
    },
    invalidate() { lastPose = undefined; },
  };
}
