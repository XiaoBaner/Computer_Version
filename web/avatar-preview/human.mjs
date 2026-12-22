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

export function restore(editor, data) {
  let model = starter(editor, data?.male === true);
  for (const section of editor.sections) for (const c of section.controls) {
    const val = data?.[section.id + "." + c.id];
    if (c.kind === "slider" ? Number.isFinite(val) && val >= c.min && val <= c.max :
        c.kind === "choice" ? c.options.some(o => o.id === val) : c.colors.includes(val)) {
      model = c.apply(model, val);
    }
  }
  return editor.normalize(model);
}

// Bound each transfer, including the response body. Only retry transient failures.
export async function loadResource(url, request = fetch) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const abort = new AbortController();
    const timeout = setTimeout(() => abort.abort(), 10000);
    try {
      const res = await request(url, { mode:"same-origin", redirect:"error", signal:abort.signal });
      if (res.ok) return await res.blob();
      if (res.status < 500) break;
    } catch (error) {
      if (attempt) throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
  throw Error("模型素材加载失败");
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
      if (!model.clothes.some(id => editor.allowed.outfit.includes(id))) throw Error("请选择服装");
      try {
        await avatar.setConfig({ ...model, detail:{ ...zeros, ...model.detail } });
      } catch (error) {
        // HumanForge caches promises. Drop rejected entries so another choice can retry.
        for (const cache of [pkg.proxyCache, pkg.textureCache]) {
          for (const [key, task] of cache) task.catch(() => {
            if (cache.get(key) === task) cache.delete(key);
          });
        }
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
      const blink = { half:.55, closed:1 }[pose.eyelid] || 0;
      const mood = { concern:"sad", thoughtful:"thoughtful", relief:"smiling" }[pose.expression] || "smiling";
      avatar.setMood(mood, mood === "smiling" ? .32 : .27, {
        eyeBlinkLeft:blink, eyeBlinkRight:blink,
        jawOpen: pose.mouth === "pressed" ? 0 : opening*.46,
        mouthClose: pose.mouth === "pressed" ? .52 : opening === 0 ? .24 : 0,
        mouthPucker: pose.mouth === "round" ? .28 : 0,
        mouthSmile: pose.mouth === "wide" ? .14 : 0,
      });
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
