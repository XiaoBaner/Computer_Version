import { articulate } from "./v4/articulation.mjs";
import { expressionCue } from "./v4/face-performance.mjs";

export function figureExpression(pose, opening) {
  const {gap, jaw, round, shape} = articulate(pose, opening);
  const blink = pose.eyeOpen == null ? ({half:.55, closed:1}[pose.eyelid] || 0) : 1-pose.eyeOpen;
  const {smile,brow,asym,knit,accent}=pose.affect || expressionCue(pose.expression);
  const lift=Math.max(0,brow*.47 + accent*.21);
  const pressed=shape==="pressed";
  return {
    eyeBlinkLeft:blink, eyeBlinkRight:blink,
    eyeSquintLeft:Math.max(0,smile)*.18, eyeSquintRight:Math.max(0,smile)*.18,
    browUpLeft:lift, browUpRight:lift+.26*asym,
    browInnerUpLeft:knit*.41, browInnerUpRight:knit*.41,
    jawOpen:gap*.39+jaw*.086, mouthPress:pressed ? .45 : 0,
    mouthClose:pressed ? .52 : gap===0 ? .24 : 0,
    mouthPucker:round*.33, mouthFunnel:round*gap*.24,
    mouthSmile:Math.max(0,smile)*.38 + (shape==="wide" ? gap*.105 : 0),
    mouthFrown:Math.max(0,-smile)*.32,
  };
}

import { HumanAvatar, loadHumanPackage, createHumanEditor, DETAIL_SLIDERS, clothingInfo,
  Scene, WebGLRenderer, PerspectiveCamera, DirectionalLight, HemisphereLight, ACESFilmicToneMapping, TextureLoader,
} from "./forge/runtime.mjs";

export const names = {
  hair:"发型", skin:"肤色", eyes:"眼睛", brows:"眉毛", face:"脸型", nose:"鼻子", mouth:"嘴唇", ears:"耳朵",
  outfit:"服装", hat:"帽子", headwear:"头饰", body:"体型", shoes:"鞋子",
  headWidth:"头宽", headHeight:"头高", headDepth:"头部纵深", faceFat:"脸颊饱满", headOval:"椭圆脸",
  headRound:"圆脸", headSquare:"方脸", headHeart:"心形脸", foreheadHeight:"额头高度", foreheadSlope:"额头倾斜",
  jaw:"下颌宽度", chinWidth:"下巴宽度", chinHeight:"下巴长度", chinProminence:"下巴前突", chinCleft:"下巴凹陷",
  cheekBones:"颧骨高度", cheekVolume:"脸颊厚度", eyeSize:"眼睛大小", eyeOpening:"眼睛开合", eyeSpacing:"眼距",
  eyeHeight:"眼睛高度", eyeTilt:"眼角倾斜", eyeFold:"眼睑褶皱", eyeBags:"下眼睑", browHeight:"眉毛高度",
  browAngle:"眉毛倾斜", browDepth:"眉骨深度", noseWidth:"鼻翼宽度", noseLength:"鼻子长度", noseDepth:"鼻子高度",
  noseBridge:"鼻梁", noseHump:"鼻骨弧度", noseTip:"鼻尖角度", noseTipWidth:"鼻尖宽度", nostrils:"鼻孔",
  noseFlare:"鼻翼外扩", mouthWidth:"嘴唇宽度", mouthHeight:"嘴唇高度", upperLip:"上唇厚度", lowerLip:"下唇厚度",
  cupidsBow:"唇峰", mouthCorners:"嘴角上扬", mouthDepth:"嘴部前突", dimples:"酒窝", earSize:"耳朵大小",
  earAngle:"耳朵角度", earLobe:"耳垂", neckWidth:"脖子宽度", neckLength:"脖子长度", shoulders:"肩宽",
  age:"年龄", weight:"体重", muscle:"肌肉", height:"身高", proportions:"身材比例", chest:"胸廓", waist:"腰围",
  hips:"胯宽", vShape:"肩腰比例", belly:"腹部", buttocks:"臀围", lashes:"睫毛", none:"无",
  long01:"直长发", ponytail01:"马尾", bob01:"斜分短发", bob02:"波波头", braid01:"编发", afro01:"蓬松卷",
  short01:"纹理短发", short02:"碎短发", short03:"侧刘海", short04:"背头", toigo_blunt_bob:"齐短发",
  toigo_blunt_bob_with_bangs:"齐刘海", toigo_curled_under_bob:"内扣短发", toigo_inverted_bob_with_bangs:"斜短发",
  cortu_straight_bangs:"长发刘海", culturalibre_hair_01:"柔顺长发", culturalibre_hair_02:"侧分短发",
  sonntag78_junglebook_hair:"锁骨发", rehmanpolanski_hair_bun_brown:"丸子头",
  porcelain:"瓷白", fair:"白皙", light:"浅杏", beige:"自然", warm:"暖米", olive:"橄榄", tan:"小麦",
  caramel:"焦糖", chestnut:"栗色", mocha:"摩卡", brown:"棕色", deep:"深棕", ebony:"乌木",
  brownlight:"浅棕", green:"绿色", blue:"蓝色", deepblue:"深蓝", lightblue:"浅蓝", bluegreen:"蓝绿", grey:"灰色", ice:"冰蓝",
};

export function makeEditor(pkg) {
  return createHumanEditor(pkg, {
    sections: ["hair","skin","eyes","brows","face","nose","mouth","ears","outfit","hat","headwear","body","shoes"],
    labels: names, exclude:["gender","cupSize","firmness"], optional:{ hair:true },
    detailRange:.8,
    defaults:{ age:.12, asian:.76, african:.08, caucasian:.16, hairColor:"#3d2618", eyes:"brownlight" },
  });
}

export function starter(editor, male) {
  return editor.normalize({
    gender: male ? 1 : 0, skin: male ? "young_asian_male" : "young_asian_female",
    hair: male ? "short02" : "sonntag78_junglebook_hair",
    clothes: male ? ["male_casualsuit05","shoes01"] : ["female_casualsuit01","shoes02"],
  });
}

// Persist choice ids and finite slider values only. Never accept resource paths.
export function recipe(editor, model) {
  const saved = { male: model.gender === 1 };
  for (const section of editor.sections) for (const control of section.controls) {
    saved[section.id + "." + control.id] = control.value(model) ?? null;
  }
  return saved;
}

const UNSAFE_RECIPE_STRING = /(?:^|[\\/])\.\.(?:[\\/]|$)|:\/\/|^(?:https?|file|data|javascript|blob):|^[\\/]|[\\]/i;
const ALLOWED_CLOTHING_SLOTS = ["outfit", "shoes", "hat", "headwear"];

function looksLikeResourcePath(value) {
  return typeof value === "string" && (UNSAFE_RECIPE_STRING.test(value) || /\0/.test(value));
}

/** Refuse to preview a figure without a compliant whitelisted outfit. */
export function figureLoadGate(editor, model) {
  const allowed = new Set();
  for (const slot of ALLOWED_CLOTHING_SLOTS) for (const id of editor.allowed[slot] || []) allowed.add(id);
  const clothes = Array.isArray(model?.clothes) ? model.clothes : [];
  const outfit = clothes.find(id => editor.allowed.outfit.includes(id));
  if (!outfit) return { ok: false, reason: "missing_outfit", outfit: null, unknown: [] };
  const unknown = clothes.filter(id => !allowed.has(id));
  if (unknown.length) return { ok: false, reason: "unknown_clothing", outfit, unknown };
  return { ok: true, reason: null, outfit, unknown: [] };
}

/**
 * Sanitising restore entry. Only local whitelisted options, colors and finite
 * in-range slider values are applied; every other value is explicitly rejected
 * (with a category/count report) and falls back to the starter default. Never
 * touches storage or the network.
 */
export function restoreRecipe(editor, data) {
  const counts = {
    illegal_path: 0, non_finite: 0, out_of_range: 0, unknown_choice: 0,
    unknown_color: 0, unknown_field: 0, invalid_male: 0, missing_outfit: 0, missing_shoes: 0,
  };
  const rejected = [];
  const note = (key, category) => {
    rejected.push({ key, category });
    counts[category] = (counts[category] || 0) + 1;
  };
  const emptyReport = () => ({
    structureVersion: 1, rejected, counts, rejectedCount: 0, fallbackCount: 0,
    outboundCalls: 0, persisted: false, allLocalWhitelist: true, ignored: [],
  });
  if (data === undefined || data === null) {
    const model = editor.normalize(starter(editor, false));
    return { ok: true, reason: null, model, report: emptyReport() };
  }
  if (typeof data !== "object" || Array.isArray(data)) {
    return { ok: false, reason: "invalid_structure", model: null, report: { ...emptyReport(), structureVersion: null } };
  }
  const maleInput = data.male;
  let male = false;
  if (typeof maleInput === "boolean") male = maleInput;
  else if (maleInput !== undefined) note("male", "invalid_male");
  let model = starter(editor, male);
  const controlKeys = new Set(["male"]);
  const accepted = new Set();
  for (const section of editor.sections) for (const c of section.controls) {
    const key = section.id + "." + c.id;
    controlKeys.add(key);
    if (!Object.hasOwn(data, key)) continue;
    const val = data[key];
    if (val === undefined) continue;
    if (val === null) {
      if (c.kind === "choice" && c.options.some(o => o.id === null)) {
        model = c.apply(model, null);
        accepted.add(key);
      }
      continue;
    }
    if (c.kind === "slider") {
      if (typeof val === "string" && looksLikeResourcePath(val)) { note(key, "illegal_path"); continue; }
      if (typeof val !== "number" || !Number.isFinite(val)) { note(key, "non_finite"); continue; }
      if (val < c.min || val > c.max) { note(key, "out_of_range"); continue; }
      model = c.apply(model, val);
      accepted.add(key);
    } else if (c.kind === "choice") {
      if (typeof val === "string" && looksLikeResourcePath(val)) { note(key, "illegal_path"); continue; }
      if (c.options.some(o => o.id === val)) {
        model = c.apply(model, val);
        accepted.add(key);
      } else note(key, "unknown_choice");
    } else if (c.kind === "color") {
      if (typeof val === "string" && looksLikeResourcePath(val)) { note(key, "illegal_path"); continue; }
      const starterColor = c.value(starter(editor, male));
      if (c.colors.includes(val) || (typeof starterColor === "string" && val === starterColor)) {
        model = c.apply(model, val);
        accepted.add(key);
      } else note(key, "unknown_color");
    } else note(key, "unknown_choice");
  }
  for (const [key, value] of Object.entries(data)) {
    if (controlKeys.has(key)) continue;
    if (looksLikeResourcePath(value)) note(key, "illegal_path");
    else note(key, "unknown_field");
  }
  // Clothing is mandatory for preview. Missing / rejected old recipe clothing
  // explicitly falls back to the compliant starter outfit & shoes.
  const starterModel = starter(editor, male);
  const starterOutfit = starterModel.clothes.find(id => editor.allowed.outfit.includes(id));
  const starterShoes = starterModel.clothes.find(id => editor.allowed.shoes.includes(id));
  if (!accepted.has("outfit.style")) counts.missing_outfit += 1;
  if (!accepted.has("shoes.style")) counts.missing_shoes += 1;
  let clothes = (Array.isArray(model.clothes) ? model.clothes : []).filter(Boolean);
  const allowedClothes = new Set(ALLOWED_CLOTHING_SLOTS.flatMap(slot => editor.allowed[slot] || []));
  clothes = clothes.filter(id => allowedClothes.has(id));
  if (!clothes.some(id => editor.allowed.outfit.includes(id)) && starterOutfit) clothes.unshift(starterOutfit);
  if (!clothes.some(id => editor.allowed.shoes.includes(id)) && starterShoes) clothes.push(starterShoes);
  model = editor.normalize({ ...model, clothes });
  let gate = figureLoadGate(editor, model);
  if (!gate.ok) {
    model = editor.normalize({ ...model, clothes: [...starterModel.clothes] });
    counts.fallback_final_reset = (counts.fallback_final_reset || 0) + 1;
    gate = figureLoadGate(editor, model);
  }
  const fallbackCategories = ["illegal_path", "non_finite", "out_of_range", "unknown_choice", "unknown_color", "invalid_male", "missing_outfit", "missing_shoes"];
  const fallbackCount = fallbackCategories.reduce((sum, key) => sum + (counts[key] || 0), 0) + (counts.fallback_final_reset || 0);
  const report = {
    structureVersion: 1, rejected, counts, rejectedCount: rejected.length, fallbackCount,
    outboundCalls: 0, persisted: false, allLocalWhitelist: gate.ok, clothing: gate, ignored: [],
  };
  return { ok: gate.ok, reason: gate.ok ? null : gate.reason, model, report };
}

export function restore(editor, data) {
  const result = restoreRecipe(editor, data);
  if (!result.ok) {
    throw Object.assign(new Error("旧配方结构不可判定，已拒绝恢复"), { code: "invalid_recipe_structure" });
  }
  return result.model;
}

export function resourceUrlAllowed(url, baseUrl) {
  if (typeof url !== "string" || !url || /[\0\r\n]/.test(url)) return false;
  if (/\\/.test(url)) return false;
  if (/^(?:\/\/)/.test(url)) return false;
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(url) || /%2e%2e/i.test(url)) return false;
  const scheme = url.match(/^([a-z][a-z0-9+.-]*):/i);
  let base;
  try { base = new URL(baseUrl || (typeof location !== "undefined" && location.href) || import.meta.url); }
  catch (error) { return false; }
  if (scheme) {
    const name = scheme[1].toLowerCase();
    if (name !== "http" && name !== "https") return false;
    if (base.protocol !== "http:" && base.protocol !== "https:") return false;
    try { return new URL(url).origin === base.origin; } catch (error) { return false; }
  }
  try {
    const resolved = new URL(url, base);
    if (base.protocol === "http:" || base.protocol === "https:") return resolved.origin === base.origin;
    return resolved.protocol === base.protocol;
  } catch (error) { return false; }
}

export const MODEL_TRANSFER_TIMEOUT_MS = 10000;

function resourceError(message, code, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

// Bound each transfer, including the response body. Only retry transient failures.
export async function loadResource(url, request = fetch, options = {}) {
  const baseUrl = options.baseUrl || (typeof globalThis !== "undefined" ? globalThis.location?.href : undefined);
  if (!resourceUrlAllowed(url, baseUrl)) {
    throw resourceError("模型素材加载失败：非本机白名单资源", "MODEL_FETCH_EXTERNAL");
  }
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Number(options.timeoutMs) : MODEL_TRANSFER_TIMEOUT_MS;
  let reason = resourceError("模型素材加载失败", "MODEL_FETCH_FAILED");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const abort = new AbortController();
    let timeoutError;
    let timer;
    const aborted = new Promise((_, reject) => {
      timeoutError = () => reject(resourceError("模型素材加载失败：超时", "MODEL_FETCH_TIMEOUT", { retryable: true }));
      abort.signal.addEventListener("abort", timeoutError, { once: true });
    });
    aborted.catch(() => {});
    timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const res = await Promise.race([
        request(url, { mode: "same-origin", redirect: "error", signal: abort.signal }),
        aborted,
      ]);
      if (res.ok) return await Promise.race([res.blob(), aborted]);
      if (res.status >= 500) {
        reason = resourceError("模型素材加载失败", "MODEL_FETCH_SERVER", { status: res.status, retryable: true });
        continue;
      }
      throw resourceError("模型素材加载失败", res.status === 404 ? "MODEL_FETCH_NOT_FOUND" : "MODEL_FETCH_REJECTED",
        { status: res.status, retryable: false });
    } catch (error) {
      if (error?.retryable === false) throw error;
      reason = error?.code ? error : resourceError("模型素材加载失败", "MODEL_FETCH_FAILED", { cause: error });
      if (attempt === 1) throw reason;
    } finally {
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", timeoutError);
    }
  }
  throw reason;
}

// HumanForge 的 proxyCache/textureCache 会缓存被拒绝的 Promise。失败时只移除
// 仍指向该失败任务的条目，其他选择可以重新发起请求。
export function dropRejectedCaches(pkg) {
  for (const cache of [pkg?.proxyCache, pkg?.textureCache]) {
    if (!cache || typeof cache.entries !== "function") continue;
    for (const [key, task] of cache) {
      if (!task || typeof task.catch !== "function") continue;
      task.catch(() => {
        if (cache.get(key) === task) cache.delete(key);
      });
    }
  }
}

export async function openStudio() {
  const root = new URL("./forge/human", import.meta.url).href;
  const textures = new TextureLoader();
  const pkg = await loadHumanPackage(root, {
    fetch: async url => (await loadResource(url)).arrayBuffer(),
    async loadTexture(url) {
      const objectURL = URL.createObjectURL(await loadResource(url));
      try { return await textures.loadAsync(objectURL); }
      finally { URL.revokeObjectURL(objectURL); }
    },
  });
  const renderer = new WebGLRenderer({ alpha:true, antialias:true, preserveDrawingBuffer:false });
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.02;
  const scene = new Scene();
  const lamp = (color, power, x, y, z) => {
    const light = new DirectionalLight(color, power);
    light.position.set(x, y, z);
    scene.add(light);
  };
  lamp("#fff4e8", 1.85, -2, 3, 4);
  lamp("#fff8ff", .85, 3, 1, 3);
  lamp("#fff1db", 1.4, 2, 3, -3);
  scene.add(new HemisphereLight("#fffbf6", "#d7c4b4", 1.35));
  const camera = new PerspectiveCamera(24, 1, .03, 30);
  const editor = makeEditor(pkg);
  const zeros = Object.fromEntries(DETAIL_SLIDERS.map(s => [s.id, 0]));

  function createFigure() {
    const avatar = new HumanAvatar(pkg);
    avatar.textureSize = "1k";
    avatar.normalMaps = false;
    let metrics, last;
    async function load(model) {
      const ticket = last = {};
      const clothingGate = figureLoadGate(editor, model);
      if (!clothingGate.ok) throw Error(clothingGate.reason === "missing_outfit" ? "请选择服装" : "服装不在本机白名单");
      try {
        await avatar.setConfig({ ...model, detail:{ ...zeros, ...model.detail } });
      } catch (error) {
        dropRejectedCaches(pkg);
        throw error;
      }
      if (ticket !== last) return;
      metrics = avatar.metrics();
      // Relax the bind pose at the shoulders. The runtime rebinds on every reshape.
      for (const arm of avatar.bones.filter(b => /:(Left|Right)Arm$/.test(b.name))) {
        const side = Math.sign(arm.matrixWorld.elements[12]);
        const world = arm.quaternion.clone();
        arm.getWorldQuaternion(world);
        const down = arm.quaternion.clone().setFromAxisAngle({ x:0, y:0, z:1 }, -side*.55);
        const parent = arm.parent.getWorldQuaternion(arm.quaternion.clone());
        arm.quaternion.copy(parent.invert().multiply(down).multiply(world));
      }
      metrics.margin = model.clothes.some(c => editor.allowed.hat.includes(c)) || model.hair === "afro01" ? .045 : 0;
    }
    function show(c, { full = false, yaw = 0, zoom = 72, pose = {}, opening = 0 } = {}) {
      if (!metrics) return;
      avatar.setMood("smiling", 0, figureExpression(pose,opening));
      const { width, height } = c.canvas;
      if (renderer.domElement.width !== width || renderer.domElement.height !== height) renderer.setSize(width, height, false);
      camera.aspect = width/height;
      camera.updateProjectionMatrix();
      const h = full ? metrics.height*1.13 : .62 - .00265*zoom + metrics.margin;
      const target = full ? metrics.height*.485 : metrics.headY - .076 + (.42 - h)/2 + metrics.margin;
      const d = h / (2 * Math.tan(camera.fov * Math.PI/360));
      camera.position.set(Math.sin(yaw)*d, target + .03*d, Math.cos(yaw)*d);
      camera.lookAt(0, target, 0);
      scene.add(avatar.group);
      renderer.render(scene, camera);
      scene.remove(avatar.group);
      c.clearRect(0, 0, width, height);
      c.drawImage(renderer.domElement, 0, 0);
    }
    return { load, show, dispose:()=>avatar.dispose() };
  }
  function tintable(model, slot) {
    return pkg.manifest.proxies.some(p => p.tintable && p.kind === "clothes" && model.clothes.includes(p.id) && clothingInfo(p.id).slot === slot);
  }
  const rank = (id, sex) => Number(clothingInfo(id).fit === sex);
  return { editor, createFigure, tintable, rank };
}
