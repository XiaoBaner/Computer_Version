(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const stage = $('stage'), bg = $('bg'), grade = $('grade'), rays = $('rays'), dust = $('dust');
  const canvas = $('fx'), ctx = canvas.getContext('2d');
  const avatar = $('avatar'), avatarWrap = $('avatar-wrap');
  const cursorLight = $('cursor-light');
  const flowCurrent = $('flow-current'), flowPrev = $('flow-prev'), flowBar = $('flow-bar'), flowMeta = $('flow-meta');
  const toast = $('toast'), toastTitle = $('toast-title'), toastText = $('toast-text');
  const W = 1600, H = 900;
  const params = new URLSearchParams(location.search);
  // /user -> 用户界面（隐藏技术参数/HUD）；/demo、/v4 与直接打开 -> 答辩界面（显示技术面板）。
  const uiMode = (params.get('ui') === 'user' || params.get('mode') === 'user') ? 'user' : 'defense';
  if (stage) stage.dataset.ui = uiMode;
  const OS_REDUCED = matchMedia('(prefers-reduced-motion: reduce)');
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } },
    set(k, v) {
      try {
        const out = (k === SETTINGS_KEY && v && typeof v === 'object' && !Array.isArray(v))
          ? Object.assign({}, v, { version: 2 }) : v;
        localStorage.setItem(k, JSON.stringify(out));
      } catch (e) {}
    },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  const SETTINGS_KEY = 'psyche.live.settings.v1', DISC_KEY = 'psyche.live.discovered.v1', WIN_KEY = 'psyche.live.windows.v1';
  const SETTINGS_DEFAULTS = {
    motion: 'full', hud: false, voice: null, char: params.get('char') === 'lin' ? 'lin' : 'psyche',
    masterVolume: 100, voiceVolume: 100, ambientVolume: 60, musicVolume: 50,
    ambientEnabled: true, musicEnabled: true,
    subtitleSize: 30, subtitleOpacity: 100, immersive: false, autoListen: false, camera: false,
  };
  function sanitizePersistedSettings(raw) {
    const out = Object.assign({}, SETTINGS_DEFAULTS);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    const clampNum = (key, min, max) => {
      const n = Number(raw[key]);
      if (raw[key] !== undefined && raw[key] !== null && Number.isFinite(n)) out[key] = Math.max(min, Math.min(max, n));
    };
    clampNum('masterVolume', 0, 100); clampNum('voiceVolume', 0, 100);
    clampNum('ambientVolume', 0, 100); clampNum('musicVolume', 0, 100);
    clampNum('subtitleSize', 22, 48); clampNum('subtitleOpacity', 40, 100);
    if (raw.motion === 'full' || raw.motion === 'reduce') out.motion = raw.motion;
    if (typeof raw.hud === 'boolean' && uiMode === 'defense') out.hud = raw.hud;
    if (['psyche', 'lin', 'tang', 'he', 'yu', 'qiu', 'custom'].includes(raw.char)) out.char = raw.char;
    if (raw.voice && typeof raw.voice === 'object' && !Array.isArray(raw.voice)) {
      const clean = {};
      for (const [roleId, videoId] of Object.entries(raw.voice)) {
        if (['psyche', 'lin', 'tang', 'he', 'yu', 'qiu', 'custom'].includes(roleId)
            && typeof videoId === 'string' && videoId.length > 0 && videoId.length <= 16) clean[roleId] = videoId;
      }
      out.voice = Object.keys(clean).length ? clean : null;
    }
    for (const key of ['ambientEnabled', 'musicEnabled', 'immersive']) {
      if (typeof raw[key] === 'boolean') out[key] = raw[key];
    }
    // Device permissions are never restored from legacy records: only an
    // explicit v2 preference may carry camera/autoListen=true.
    const v2 = raw.version === 2;
    for (const key of ['camera', 'autoListen']) {
      if (raw[key] === false) out[key] = false;
      else if (raw[key] === true && v2) out[key] = true;
    }
    return out;
  }
  const settings = sanitizePersistedSettings(store.get(SETTINGS_KEY, {}));
  function applyUiSettings() {
    stage.style.setProperty('--caption-size', Number(settings.subtitleSize ?? 30) + 'px');
    stage.style.setProperty('--caption-opacity', String(Math.max(0, Math.min(1, Number(settings.subtitleOpacity ?? 100) / 100))));
    stage.classList.toggle('immersive', !!settings.immersive);
    const exit = $('immersive-exit');
    if (exit) exit.hidden = !settings.immersive;
    if (window.__psycheApplySettings) { try { window.__psycheApplySettings(Object.assign({}, settings)); } catch (e) {} }
  }
  function leaveImmersive() {
    if (!settings.immersive) return false;
    settings.immersive = false; store.set(SETTINGS_KEY, settings);
    applyUiSettings();
    if (!$('settings-window').hidden) renderSettings();
    return true;
  }
  const ROLES = {
    psyche: { name: '普绪喀', tag: '女声 · 写实', avatar: 'psyche', voices: 'female', kind: 'photo', note: '温和、尊重边界、不评判' },
    lin: { name: '林', tag: '男声 · 写实', avatar: 'lin', voices: 'male', kind: 'photo', note: '沉稳、话不多但认真听' },
    tang: { name: '小棠', tag: '小女孩 · 女声', avatar: 'tang', voices: 'female', kind: 'photo', note: '好奇、直率、爱问为什么' },
    he: { name: '小禾', tag: '插画角色 · 不限音色', avatar: 'he', voices: 'all', kind: 'illustration', note: '插画形象，可使用全部可用音色' },
    yu: { name: '知屿', tag: '插画角色 · 不限音色', avatar: 'yu', voices: 'all', kind: 'illustration', note: '插画形象，可使用全部可用音色' },
    qiu: { name: '秋棠', tag: '插画角色 · 不限音色', avatar: 'qiu', voices: 'all', kind: 'illustration', note: '插画形象，可使用全部可用音色' },
    custom: { name: '自定义形象', tag: '照片 / 3D · 不限音色', avatar: 'psyche', voices: 'all', kind: 'photo', note: '照片生成的动态形象或 3D 捏脸，可使用全部可用音色' }
  };
  const ROLE_IDS = Object.keys(ROLES).filter((id) => id !== 'custom');
  const roleOf = (id) => ROLES[id] || ROLES.psyche;
  const currentRoleId = () => (ROLES[settings.char] ? settings.char : 'psyche');
  function applyRole(id, opts = {}) {
    if (ROLES[id]) {
      if (!opts.initial) stopVoicePreview('role-change');
    }
    if (!ROLES[id]) id = 'psyche';
    settings.char = id; store.set(SETTINGS_KEY, settings);
    const role = ROLES[id];
    if (avatar && avatar.tagName === 'IMG') { const url = assetUrl('avatar', role.avatar); if (url) avatar.src = url; }
    stage.dataset.role = id; stage.dataset.avatarKind = role.kind;
    if (opts.customKind) stage.dataset.customKind = opts.customKind;
    {
      const inputEl = $('v4-input');
      if (inputEl) inputEl.setAttribute('aria-label', '给' + role.name + '发消息');
      if (avatar && avatar.tagName === 'CANVAS') avatar.setAttribute('aria-label', role.name);
    }
    if (!stage.classList.contains('live') && flowMeta) flowMeta.textContent = flowMeta.textContent.replace(/^[^·]+ ·/, role.name + ' ·');
    if (window.__psycheOnRole) { try { window.__psycheOnRole(id, role, opts); } catch (e) {} }
    if (!$('voice-popover').hidden) renderVoicePopover();
    if (window.__psycheRenderRolePopover) { try { window.__psycheRenderRolePopover(); } catch (e) {} }
    if (avatarWrap && !opts.initial) { avatarWrap.classList.remove('role-swap'); void avatarWrap.offsetWidth; avatarWrap.classList.add('role-swap'); }
  }
  let reduceOverride = settings.motion === 'reduce';
  const reduced = { get matches() { return reduceOverride || OS_REDUCED.matches; } };
  let lowPower = false;
  const ASSETS = window.ASSET_MANIFEST || { bg: {}, thumbs: {}, avatar: {}, objects: {} };
  const assetUrl = (kind, key) => { const a = (ASSETS[kind] || {})[key]; return a ? './' + a.url : ''; };
  const assetBytes = (kind, key) => { const a = (ASSETS[kind] || {})[key]; return a ? a.bytes : 0; };
  let viewSx = 1, viewSy = 1;
  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const dpr = lowPower ? 1 : Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(320, Math.round(rect.width * dpr)), h = Math.max(180, Math.round(rect.height * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    viewSx = canvas.width / W; viewSy = canvas.height / H;
  }
  const imgCache = new Map();
  function loadImage(url) {
    if (!url) return Promise.reject(new Error('empty asset url'));
    if (imgCache.has(url)) { const e = imgCache.get(url); e.used = performance.now(); return e.promise; }
    const t0 = performance.now();
    const img = new Image(); img.decoding = 'async';
    const entry = { img, used: performance.now(), promise: null, pending: true };
    entry.promise = new Promise((resolve, reject) => {
      img.onload = () => {
        const done = () => { entry.pending = false; resolve({ img, decodeMs: +(performance.now() - t0).toFixed(1) }); };
        if (img.decode) img.decode().then(done, () => { entry.pending = false; imgCache.delete(url); reject(new Error('image decode failed: ' + url)); });
        else done();
      };
      img.onerror = () => { entry.pending = false; imgCache.delete(url); reject(new Error('image load failed: ' + url)); };
      img.src = url;
    });
    imgCache.set(url, entry);
    return entry.promise;
  }
  function releaseImages(keep) {
    for (const [url, e] of [...imgCache]) {
      // Never abort an image that is still loading/decoding: a rapid scene
      // switch must let its own request settle and be judged by generation.
      if (e.pending) continue;
      if (!keep.has(url)) { try { e.img.src = ''; } catch (err) {} imgCache.delete(url); }
    }
  }
  const META = '普绪喀 · 字幕流预览 · 第 2 句';
  const SCENES = {
    lake: {
      pos: '50% 50%', dark: false,
      grade: 'grade-lake', prev: '你好。', text: '今天想从哪件事聊起？', meta: META,
      title: '✦ 发现了木屋的灯', body: '它能让湖面换一种温度。', hotName: 'lake.lamp', fx: 'lake',
      gl: true, clouds: true, pass: 'clouds', rays: true, dust: true,
      hot: { x: .834, y: .742, r: 60 }
    },
    room: {
      pos: '50% 55%', dark: false,
      grade: 'grade-room', prev: '你好。', text: '今天想从哪件事聊起？', meta: META,
      title: '✦ 发现了客厅的台灯', body: '灯光亮起来，房间会暖一点。', hotName: 'room.lamp', fx: 'room',
      gl: false, clouds: false, pass: 'dust', rays: true, dust: true,
      hot: { x: .330, y: .440, r: 72 }
    },
    rainy: {
      pos: '50% 50%', dark: true,
      grade: 'grade-rainy', prev: '晚上好。', text: '雨还在下，慢慢说，我在听。', meta: META,
      title: '✦ 发现了窗上的雨滴', body: '点一下玻璃，雨滴会顺着往下走。', hotName: 'rainy.glass', fx: 'rainy', kind: 'glass',
      gl: false, clouds: false, pass: 'fog', rays: false, dust: false,
      hot: { x: .300, y: .450, r: 130 }
    },
    urban: {
      pos: '50% 68%', dark: true,
      grade: 'grade-urban', prev: '下班路上风有点冷。', text: '我陪你走到路口。', meta: META,
      title: '✦ 发现了街角的橱窗', body: '橱窗的灯亮着，雪落得很轻。', hotName: 'urban.shop', fx: 'urban',
      gl: false, clouds: false, pass: 'snow', rays: false, dust: false,
      hot: { x: .870, y: .440, r: 90 }
    },
    dian: {
      pos: '50% 50%', dark: false,
      grade: 'grade-dian', prev: '你听，风从水面来。', text: '滇池今天很亮，像一块玻璃。', meta: META,
      title: '✦ 游船的灯亮了', body: '湖面又多了一点暖色。', hotName: 'dian.boat', fx: 'dian',
      gl: true, clouds: true, pass: 'clouds', rays: true, dust: true,
      hot: { x: .925, y: .420, r: 60 }, glow: { x: .925, y: .420, r: 150, rgb: [255, 196, 120], a: .5 }
    },
    forest: {
      pos: '50% 50%', dark: false,
      grade: 'grade-forest', prev: '早上的林子很安静。', text: '光从树叶缝里落下来了。', meta: META,
      title: '✦ 林间的光斑亮了', body: '金子一样的光落在了树干上。', hotName: 'forest.light', fx: 'forest',
      gl: false, clouds: false, pass: 'leaves', rays: true, dust: false,
      hot: { x: .270, y: .360, r: 85 }, glow: { x: .270, y: .360, r: 340, rgb: [255, 214, 140], a: .42 }
    },
    hills: {
      pos: '50% 50%', dark: false,
      grade: 'grade-hills', prev: '云压得很低。', text: '等风把云吹开一点吧。', meta: META,
      title: '✦ 云缝里的阳光亮了', body: '光落在山脊上，云还在走。', hotName: 'hills.sun', fx: 'hills',
      gl: true, clouds: true, pass: 'clouds', rays: true, dust: true,
      hot: { x: .770, y: .360, r: 90 }, glow: { x: .770, y: .360, r: 320, rgb: [255, 200, 110], a: .52 }
    },
    fog: {
      pos: '50% 50%', dark: true,
      grade: 'grade-fog', prev: '雾还没散。', text: '你听，林子深处有光。', meta: META,
      title: '✦ 雾里透出一点光', body: '雾慢慢散开了一条缝。', hotName: 'fog.light', fx: 'fog',
      gl: false, clouds: false, pass: 'fog', rays: true, dust: false,
      hot: { x: .710, y: .370, r: 110 }, glow: { x: .710, y: .370, r: 300, rgb: [232, 244, 232], a: .38 }
    },
    dawn: {
      pos: '50% 50%', dark: false,
      grade: 'grade-dawn', prev: '天刚亮。', text: '晨雾还挂在田野上。', meta: META,
      title: '✦ 晨光漫过了山脊', body: '雾被染成了金色。', hotName: 'dawn.sun', fx: 'dawn',
      gl: false, clouds: false, pass: 'warm', rays: true, dust: false,
      hot: { x: .265, y: .360, r: 85 }, glow: { x: .265, y: .360, r: 360, rgb: [255, 190, 100], a: .5 }
    },
    sunset: {
      pos: '50% 50%', dark: false,
      grade: 'grade-sunset', prev: '天色慢慢暗下来了。', text: '今天也辛苦你了。', meta: META,
      title: '✦ 晚霞更浓了一些', body: '天边像被谁点了一盏灯。', hotName: 'sunset.glow', fx: 'sunset',
      gl: false, clouds: false, pass: 'warm', rays: true, dust: false,
      hot: { x: .840, y: .780, r: 110 }, glow: { x: .840, y: .780, r: 360, rgb: [255, 140, 80], a: .42 }
    },
    night: {
      pos: '50% 50%', dark: true,
      grade: 'grade-night', prev: '夜深了。', text: '星星很多，慢慢说。', meta: META,
      title: '✦ 一颗流星划过夜空', body: '快许个愿吧。', hotName: 'night.star', fx: 'night', kind: 'meteor',
      gl: false, clouds: false, pass: 'meteors', rays: false, dust: false,
      hot: { x: .220, y: .260, r: 75 }
    },
    city: {
      pos: '50% 50%', dark: false,
      grade: 'grade-city', prev: '城市在慢慢亮起来。', text: '每一扇窗里都有人。', meta: META,
      title: '✦ 高楼的灯亮了', body: '城市又多了一点暖色。', hotName: 'city.tower', fx: 'city',
      gl: true, clouds: true, pass: 'clouds', rays: true, dust: false,
      hot: { x: .886, y: .203, r: 65 }, glow: { x: .886, y: .203, r: 170, rgb: [255, 204, 140], a: .5 }
    },
    rain: {
      pos: '50% 50%', dark: true,
      grade: 'grade-rain', prev: '雨下得有点大。', text: '路上的人都走得很快。', meta: META,
      title: '✦ 车灯在雨里亮了起来', body: '雨水把红色拉成了一条街的光。', hotName: 'rain.car', fx: 'rain',
      gl: false, clouds: false, pass: 'fog', rays: false, dust: false,
      hot: { x: .860, y: .535, r: 85 }, glow: { x: .860, y: .535, r: 180, rgb: [255, 130, 70], a: .48 }
    },
    snow: {
      pos: '50% 50%', dark: true,
      grade: 'grade-snow', prev: '窗外结霜了。', text: '玻璃上开出了一片森林。', meta: META,
      title: '✦ 霜花亮了一下', body: '冰晶在光里闪了闪。', hotName: 'snow.frost', fx: 'snow', kind: 'frost',
      gl: false, clouds: false, pass: 'snow', rays: true, dust: false,
      hot: { x: .300, y: .420, r: 130 }, glow: { x: .300, y: .420, r: 360, rgb: [210, 236, 255], a: .32 }
    }
  };
  const keys = Object.keys(SCENES);
  for (const k of Object.keys(SCENES)) SCENES[k].hot = null;
  let sceneKey = SCENES[params.get('scene')] ? params.get('scene') : 'lake';
  let lampOn = params.get('lamp') === '1';
  const discovered = new Set(store.get(DISC_KEY, []));
  if (params.get('reset') === '1') { discovered.clear(); store.set(DISC_KEY, []); }
  const persistDiscoveries = () => store.set(DISC_KEY, [...discovered]);
  let toastTimer = 0;
  const pointer = { x: W / 2, y: H / 2, inside: false, nx: 0, ny: 0 };
  const smooth = { x: W / 2, y: H / 2, nx: 0, ny: 0 };
  let ripples = [], birds = [], flakes = [], drops = [], puffs = [], sparkles = [], motes = [], stars = [], leaves = [], meteors = [], passDust = [], passBirds = [], passDrops = [];
  let birdTimer = 3.5, meteorTimer = 5, last = performance.now(), nowMs = last;
  let flowChars = [], flowStart = 0, flowDur = 9000, litCount = -1;
  let boatWakeUntil = 0, gullScatterUntil = 0, nightGlowUntil = 0, bokehBoostUntil = 0, hillCarStart = 0, taxiTimeOffset = 2.4, snowBreathUntil = 0, dewGlowUntil = 0, leafBursts = [];
  const taxiImg = new Image(); let taxiReady = false; taxiImg.onload = () => { taxiReady = true; }; taxiImg.src = assetUrl('objects', 'taxi');

  // drifting cloud layer: sprites are generated from soft fractal noise, then masked to the
  // photo's own sky/cloud pixels so they only ever appear in the sky, never over rock or trees
  const CW = 800, CH = 450;
  const cloudCv = document.createElement('canvas'); cloudCv.width = CW; cloudCv.height = CH;
  const cloudCtx = cloudCv.getContext('2d');
  let maskCv = null, maskReady = false;
  function mulberry32(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function sstep(a, b, x) { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); }
  function cloudSprite(w, h, seed) {
    const rnd = mulberry32(seed), P = 48, grid = new Float32Array(P * P);
    for (let i = 0; i < grid.length; i++) grid[i] = rnd();
    function noise(x, y) {
      x = ((x % P) + P) % P; y = ((y % P) + P) % P;
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = sstep(0, 1, x - x0), fy = sstep(0, 1, y - y0);
      const x1 = (x0 + 1) % P, y1 = (y0 + 1) % P;
      const a = grid[y0 * P + x0], b = grid[y0 * P + x1], c = grid[y1 * P + x0], d = grid[y1 * P + x1];
      return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
    }
    function fbm(x, y) { let v = 0, amp = .55, f = 1; for (let o = 0; o < 5; o++) { v += amp * noise(x * f, y * f); f *= 2.03; amp *= .5; } return v; }
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const c = cv.getContext('2d'), img = c.createImageData(w, h), d = img.data, ox = rnd() * 40, oy = rnd() * 40;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const nx = (x / w) * 2 - 1, ny = (y / h) * 2 - 1;
      const fall = Math.max(0, 1 - Math.sqrt((nx * .82) ** 2 + ((ny - .02) / .80) ** 2));
      const n = fbm(nx * 2.2 + ox, ny * 2.8 + oy);
      const dens = Math.pow(n, 1.25) * 1.02 + fall * .62;
      const edge = (1 - sstep(.78, 1, Math.abs(nx))) * (1 - sstep(.78, 1, Math.abs(ny)));
      const a = sstep(.47, .88, dens) * sstep(0, .24, fall) * edge;
      const top = sstep(-.7, .6, ny);
      const i = (y * w + x) * 4;
      d[i] = Math.round(235 + 15 * top); d[i + 1] = Math.round(231 + 15 * top); d[i + 2] = Math.round(225 + 17 * top); d[i + 3] = Math.round(a * 255);
    }
    c.putImageData(img, 0, 0); return cv;
  }
  function tintSprite(sp, color) {
    const c = document.createElement('canvas'); c.width = sp.width; c.height = sp.height;
    const x = c.getContext('2d'); x.drawImage(sp, 0, 0);
    x.globalCompositeOperation = 'source-in'; x.fillStyle = color; x.fillRect(0, 0, c.width, c.height);
    return c;
  }
  const cloudSprites = [cloudSprite(480, 220, 11), cloudSprite(520, 240, 29), cloudSprite(420, 200, 47)];
  const clouds = [
    { s: 0, x: -80, y: 50, sc: 1.55, v: 14, a: .92, ph: 0 },
    { s: 1, x: 430, y: 20, sc: 1.25, v: 9, a: .78, ph: 1.3 },
    { s: 2, x: 1080, y: 10, sc: 1.45, v: 19, a: .88, ph: 2.1 },
    { s: 1, x: 170, y: 160, sc: 1.85, v: 6, a: .62, ph: 3.4 },
    { s: 2, x: 760, y: 90, sc: 1.15, v: 11, a: .66, ph: 4.2 },
    { s: 0, x: 60, y: 292, sc: 1.3, v: 12, a: .50, ph: 5.1 }
  ];
  // a soft cloud bank that streams left -> right across the whole scene, passing behind the
  // digital human (the avatar layer sits above the canvas) and looping forever
  const passSprites = [cloudSprite(880, 280, 61), cloudSprite(760, 240, 83)];
  const passSpritesWarm = passSprites.map((s) => tintSprite(s, 'rgb(255,206,176)'));
  const passSpritesCool = passSprites.map((s) => tintSprite(s, 'rgb(206,224,232)'));
  const passClouds = [
    { sp: 0, x: -1190, y: 206, sc: 1.20, v: 54, a: .44, ph: 0.0 },
    { sp: 1, x: -460, y: 184, sc: 1.40, v: 54, a: .40, ph: 1.4 },
    { sp: 0, x: 274, y: 226, sc: 1.16, v: 54, a: .36, ph: 2.7 },
    { sp: 1, x: 1006, y: 196, sc: 1.32, v: 54, a: .42, ph: 4.0 }
  ];
  const PASS_STYLE = {
    clouds: { sprites: passSprites, a: 1, v: 1 },
    warm: { sprites: passSpritesWarm, a: .82, v: 1 },
    fog: { sprites: passSpritesCool, a: .55, v: .55 },
    snow: { sprites: passSpritesCool, a: .42, v: 1.05 }
  };
  function buildSkyMask(img) {
    try {
      if (!maskCv) { maskCv = document.createElement('canvas'); maskCv.width = 400; maskCv.height = 225; }
      const m = maskCv.getContext('2d'); m.clearRect(0, 0, 400, 225);
      const s = Math.max(400 / img.naturalWidth, 225 / img.naturalHeight);
      const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
      m.drawImage(img, (400 - dw) / 2, (225 - dh) / 2, dw, dh);
      const id = m.getImageData(0, 0, 400, 225), d = id.data, w = 400, h = 225;
      for (let y = 0; y < h; y++) {
        const vfade = 1 - sstep(.55, .67, y / h);
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4, r = d[i], g = d[i + 1], b = d[i + 2];
          const luma = .299 * r + .587 * g + .114 * b, mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          const sat = (mx - mn) / (mx + 1);
          const a = sstep(150, 200, luma) * (1 - sstep(.16, .42, sat)) * vfade;
          d[i] = 255; d[i + 1] = 255; d[i + 2] = 255; d[i + 3] = Math.round(a * 255);
        }
      }
      m.putImageData(id, 0, 0); maskReady = true;
    } catch (err) { maskReady = false; }
  }
  // WebGL background for sky scenes: the photo's own clouds flow slowly.
  // Pixels inside the cloud mask are displaced by a scrolling fractal-noise field, everything
  // else stays exactly on the photo; falls back to the plain <img> if WebGL is unavailable.
  const bgFx = $('bg-fx');
  let gl = null, glProg = null, glTex = null, glMask = null, glLoc = null, fxReady = false, texCanvas = null, glMaskCv = null;
  const FX_VS = 'attribute vec2 aPos; varying vec2 vUv; void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }';
  const FX_FS = [
    'precision mediump float;',
    'varying vec2 vUv; uniform sampler2D uTex; uniform sampler2D uMask; uniform float uTime;',
    'float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123); }',
    'float noise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);',
    '  float a = hash(i), b = hash(i + vec2(1.0, 0.0)), c = hash(i + vec2(0.0, 1.0)), d = hash(i + vec2(1.0, 1.0));',
    '  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y); }',
    'void main(){',
    '  vec2 uv = vUv;',
    '  float m = texture2D(uMask, uv).a;',
    '  vec2 p = vec2(uv.x * 2.1 - uTime * 0.040, uv.y * 1.9);',
    '  float n1 = noise(p * 1.7 + 3.1);',
    '  float n2 = noise(p * 3.3 + 9.7);',
    '  float n3 = noise(p * 6.9 + 17.3);',
    '  float flow = (n1 * 0.55 + n2 * 0.30 + n3 * 0.15) - 0.5;',
    '  float wave = sin(uv.y * 21.0 + uTime * 0.50) * 0.20 + sin(uv.y * 36.0 - uTime * 0.34 + uv.x * 6.5) * 0.12;',
    '  float dx = (flow * 2.1 + wave) * m;',
    '  vec2 suv = vec2(uv.x + dx * (34.0 / 1600.0), uv.y);',
    '  gl_FragColor = vec4(texture2D(uTex, suv).rgb, 1.0);',
    '}'
  ].join('\n');
  function initGl() {
    if (gl) return true;
    try {
      gl = bgFx.getContext('webgl', { alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false });
      if (!gl) return false;
      const sh = (type, src) => { const o = gl.createShader(type); gl.shaderSource(o, src); gl.compileShader(o); return gl.getShaderParameter(o, gl.COMPILE_STATUS) ? o : null; };
      const vs = sh(gl.VERTEX_SHADER, FX_VS), fs = sh(gl.FRAGMENT_SHADER, FX_FS);
      if (!vs || !fs) { gl = null; return false; }
      const pr = gl.createProgram(); gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr);
      if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) { gl = null; return false; }
      gl.useProgram(pr); glProg = pr;
      const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(pr, 'aPos'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      const mkt = (unit) => {
        const tx = gl.createTexture(); gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tx);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        return tx;
      };
      glTex = mkt(0); glMask = mkt(1);
      glLoc = { tex: gl.getUniformLocation(pr, 'uTex'), mask: gl.getUniformLocation(pr, 'uMask'), time: gl.getUniformLocation(pr, 'uTime') };
      gl.uniform1i(glLoc.tex, 0); gl.uniform1i(glLoc.mask, 1);
      return true;
    } catch (err) { gl = null; return false; }
  }
  function uploadLakeTexture(img) {
    fxReady = false; stage.classList.remove('fx-ready');
    if (params.get('gl') === '0' || !initGl() || !maskReady) return false;
    try {
      if (!texCanvas) { texCanvas = document.createElement('canvas'); texCanvas.width = W; texCanvas.height = H; }
      const tc = texCanvas.getContext('2d'); tc.clearRect(0, 0, W, H);
      const s = Math.max(W / img.naturalWidth, H / img.naturalHeight);
      const dw = img.naturalWidth * s, dh = img.naturalHeight * s;
      tc.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, glTex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, texCanvas);
      if (!glMaskCv) { glMaskCv = document.createElement('canvas'); glMaskCv.width = 400; glMaskCv.height = 225; }
      const mc = glMaskCv.getContext('2d'); mc.clearRect(0, 0, 400, 225);
      mc.filter = 'blur(2.5px)'; mc.drawImage(maskCv, 0, 0); mc.filter = 'none';
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, glMask);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, glMaskCv);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.viewport(0, 0, W, H);
      fxReady = true; stage.classList.add('fx-ready');
      return true;
    } catch (err) { fxReady = false; stage.classList.remove('fx-ready'); return false; }
  }
  function renderBgFx(t) {
    if (!fxReady || !gl) return;
    gl.useProgram(glProg);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, glTex);
    gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, glMask);
    gl.uniform1f(glLoc.time, t);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  }
  function drawPassingClouds(t, dt, styleName) {
    if (params.get('pass') === '0') return;
    const st = PASS_STYLE[styleName] || PASS_STYLE.clouds;
    ctx.save();
    ctx.globalCompositeOperation = 'screen';
    for (const c of passClouds) {
      const sp = st.sprites[c.sp], w = sp.width * c.sc, h = sp.height * c.sc;
      c.x += c.v * st.v * dt;
      if (c.x > W + 140) c.x = -w - 140;
      ctx.globalAlpha = c.a * st.a;
      ctx.drawImage(sp, c.x, c.y + Math.sin(t * .21 + c.ph) * 7, w, h);
    }
    ctx.restore();
  }
  function drawClouds(t, dt) {
    if (!maskReady || params.get('clouds') === '0') return;
    cloudCtx.setTransform(1, 0, 0, 1, 0, 0);
    cloudCtx.globalCompositeOperation = 'source-over';
    cloudCtx.clearRect(0, 0, CW, CH);
    for (const c of clouds) {
      const sp = cloudSprites[c.s], w = sp.width * c.sc, h = sp.height * c.sc;
      c.x += c.v * dt;
      if (c.x > W + 60) c.x = -w - 60;
      cloudCtx.globalAlpha = c.a;
      cloudCtx.drawImage(sp, c.x / 2, (c.y + Math.sin(t * .17 + c.ph) * 5) / 2, w / 2, h / 2);
    }
    cloudCtx.globalAlpha = 1;
    cloudCtx.globalCompositeOperation = 'destination-in';
    cloudCtx.filter = 'blur(3px)';
    cloudCtx.drawImage(maskCv, 0, 0, CW, CH);
    cloudCtx.filter = 'none';
    cloudCtx.globalCompositeOperation = 'source-over';
    ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.globalAlpha = 1; ctx.drawImage(cloudCv, 0, 0, W, H); ctx.restore();
  }

  function fit() {
    // Narrow viewports use a real responsive layout instead of shrinking the
    // whole 1600x900 artboard down to an unreadable strip.
    const mobile = window.innerWidth <= 640;
    stage.classList.toggle('mobile', mobile);
    if (mobile) {
      stage.style.transform = 'none';
      stage.style.setProperty('--ui-scale', '1');
      stage.style.setProperty('--hit-min', '44px');
    } else {
      const s = Math.min(window.innerWidth / W, window.innerHeight / H);
      stage.style.transform = 'translate(-50%, -50%) scale(' + s + ')';
      stage.style.setProperty('--ui-scale', String(s));
      stage.style.setProperty('--hit-min', Math.max(44, Math.ceil(44 / Math.max(0.5, s))) + 'px');
    }
    resizeCanvas();
  }
  addEventListener('resize', fit); fit();
  if (window.ResizeObserver) new ResizeObserver(() => resizeCanvas()).observe(stage);
  (function watchDpr() {
    const mq = matchMedia('(resolution: ' + (window.devicePixelRatio || 1) + 'dppx)');
    const onChange = () => { resizeCanvas(); watchDpr(); };
    if (mq.addEventListener) mq.addEventListener('change', onChange, { once: true });
  })();

  function rand(a, b) { return a + Math.random() * (b - a); }
  const LEAF_COLS = ['166,194,88', '214,186,92', '100,146,70', '190,164,72'];
  function resetParticles(kind) {
    ripples = []; birds = []; flakes = []; drops = []; puffs = []; sparkles = []; motes = []; stars = []; leaves = []; meteors = []; passDust = []; passBirds = []; passDrops = [];
    birdTimer = rand(3, 7); meteorTimer = rand(4, 8);
    if (kind === 'lake') {
      for (let i = 0; i < 90; i++) sparkles.push({ x: rand(10, 1060), y: rand(520, 840), ph: rand(0, 6.28), sp: rand(.4, 1.4), size: rand(.7, 1.9), drift: rand(-4, 4) });
      for (let i = 0; i < 26; i++) motes.push({ x: rand(0, W), y: rand(120, 700), vx: rand(-4, 4), vy: rand(-6, 2), ph: rand(0, 6.28), r: rand(.7, 1.9) });
    } else if (kind === 'room') {
      for (let i = 0; i < 34; i++) motes.push({ x: rand(600, 1600), y: rand(80, 760), vx: rand(-5, 5), vy: rand(-7, 2), ph: rand(0, 6.28), r: rand(.8, 2.2) });
      for (let i = 0; i < 38; i++) passDust.push({ x: rand(-60, W), y: rand(100, 680), v: rand(14, 36), ph: rand(0, 6.28), sway: rand(4, 14), r: rand(.9, 2.2), a: rand(.18, .34) });
    } else if (kind === 'rainy') {
      for (let i = 0; i < 150; i++) drops.push({ x: rand(0, 960), y: rand(0, H), len: rand(10, 30), speed: rand(520, 980), a: rand(.06, .22), drift: rand(-40, -10) });
      for (let i = 0; i < 22; i++) motes.push({ x: rand(0, 960), y: rand(0, H), vx: rand(-8, -2), vy: rand(20, 55), ph: rand(0, 6.28), r: rand(1, 2.3) });
      for (let i = 0; i < 10; i++) passDrops.push({ x: rand(60, W - 60), y: rand(-H, H), speed: rand(28, 72), len: rand(50, 130), ph: rand(0, 6.28) });
    } else if (kind === 'rain') {
      for (let i = 0; i < 190; i++) drops.push({ x: rand(-40, W + 40), y: rand(0, H), len: rand(12, 34), speed: rand(620, 1050), a: rand(.07, .24), drift: rand(-80, -36) });
      for (let i = 0; i < 54; i++) sparkles.push({ x: rand(20, W - 20), y: rand(620, 860), ph: rand(0, 6.28), sp: rand(.5, 1.6), size: rand(.8, 2.0) });
      for (let i = 0; i < 16; i++) motes.push({ x: rand(0, W), y: rand(0, H), vx: rand(-10, -2), vy: rand(20, 55), ph: rand(0, 6.28), r: rand(1, 2.2) });
    } else if (kind === 'urban') {
      for (let i = 0; i < 150; i++) flakes.push({ x: rand(-40, W), y: rand(-20, H), r: rand(.8, 2.8), speed: rand(22, 62), ph: rand(0, 6.28), drift: rand(-10, 10) });
      for (let i = 0; i < 16; i++) motes.push({ x: rand(0, W), y: rand(0, H), vx: rand(-3, 3), vy: rand(-4, 2), ph: rand(0, 6.28), r: rand(.8, 2.0) });
    } else if (kind === 'snow') {
      for (let i = 0; i < 150; i++) flakes.push({ x: rand(-40, W), y: rand(-20, H), r: rand(.8, 3.0), speed: rand(18, 55), ph: rand(0, 6.28), drift: rand(-12, 12) });
      for (let i = 0; i < 110; i++) sparkles.push({ x: rand(20, 1120), y: rand(120, 850), ph: rand(0, 6.28), sp: rand(.5, 1.8), size: rand(.7, 1.8) });
      for (let i = 0; i < 20; i++) motes.push({ x: rand(0, W), y: rand(0, H), vx: rand(-4, 4), vy: rand(-4, 4), ph: rand(0, 6.28), r: rand(.8, 1.9) });
    } else if (kind === 'dian') {
      for (let i = 0; i < 130; i++) sparkles.push({ x: rand(20, 1580), y: rand(560, 860), ph: rand(0, 6.28), sp: rand(.4, 1.4), size: rand(.7, 1.9), drift: rand(-5, 5) });
      for (let i = 0; i < 22; i++) motes.push({ x: rand(0, W), y: rand(80, 620), vx: rand(-4, 4), vy: rand(-6, 2), ph: rand(0, 6.28), r: rand(.7, 1.8) });
      for (let i = 0; i < 9; i++) passBirds.push({ x: rand(-200, W + 200), y: rand(320, 560), v: rand(34, 58), ph: rand(0, 6.28), fl: rand(6, 10), size: rand(8, 13), bob: rand(8, 18) });
    } else if (kind === 'forest') {
      for (let i = 0; i < 46; i++) motes.push({ x: rand(160, 1400), y: rand(80, 720), vx: rand(-4, 4), vy: rand(-5, 3), ph: rand(0, 6.28), r: rand(.8, 2.2) });
      for (let i = 0; i < 14; i++) leaves.push({ x: rand(120, 1480), y: rand(-40, H * .7), vx: rand(-14, 10), vy: rand(18, 42), ph: rand(0, 6.28), r: rand(3, 5.5), rot: rand(0, 6.28), vr: rand(-1.2, 1.2), col: LEAF_COLS[(Math.random() * LEAF_COLS.length) | 0] });
      for (let i = 0; i < 34; i++) passDust.push({ x: rand(-60, W), y: rand(140, 600), v: rand(22, 54), ph: rand(0, 6.28), sway: rand(8, 22), r: rand(2.4, 4.8), a: rand(.3, .62), rot: rand(0, 6.28), col: LEAF_COLS[(Math.random() * LEAF_COLS.length) | 0] });
    } else if (kind === 'hills') {
      for (let i = 0; i < 30; i++) motes.push({ x: rand(0, W), y: rand(100, 620), vx: rand(-4, 4), vy: rand(-5, 2), ph: rand(0, 6.28), r: rand(.7, 1.9) });
    } else if (kind === 'fog') {
      for (let i = 0; i < 26; i++) motes.push({ x: rand(0, W), y: rand(150, 700), vx: rand(-4, 4), vy: rand(-3, 3), ph: rand(0, 6.28), r: rand(.7, 1.9) });
    } else if (kind === 'dawn') {
      for (let i = 0; i < 26; i++) motes.push({ x: rand(0, W), y: rand(120, 650), vx: rand(-4, 4), vy: rand(-4, 2), ph: rand(0, 6.28), r: rand(.7, 2.0) });
    } else if (kind === 'sunset') {
      for (let i = 0; i < 26; i++) motes.push({ x: rand(0, W), y: rand(120, 650), vx: rand(-4, 4), vy: rand(-4, 2), ph: rand(0, 6.28), r: rand(.7, 2.0) });
      for (let i = 0; i < 10; i++) passBirds.push({ x: rand(-100, W + 100), y: rand(260, 520), v: rand(-52, -32), ph: rand(0, 6.28), fl: rand(6, 10), size: rand(9, 14), bob: rand(6, 14) });
    } else if (kind === 'night') {
      for (let i = 0; i < 170; i++) stars.push({ x: rand(0, W), y: rand(0, H * .92), r: rand(.5, 1.7) * (Math.random() < .08 ? 1.6 : 1), ph: rand(0, 6.28), sp: rand(.5, 2.2) });
      for (let i = 0; i < 22; i++) motes.push({ x: rand(40, W - 40), y: rand(540, 860), vx: rand(-12, 12), vy: rand(-8, 8), ph: rand(0, 6.28), r: rand(1.2, 2.4) });
    } else if (kind === 'city') {
      for (let i = 0; i < 70; i++) sparkles.push({ x: rand(20, W - 20), y: rand(380, 820), ph: rand(0, 6.28), sp: rand(.4, 1.8), size: rand(.6, 1.6) });
      for (let i = 0; i < 16; i++) motes.push({ x: rand(0, W), y: rand(0, H), vx: rand(-3, 3), vy: rand(-4, 2), ph: rand(0, 6.28), r: rand(.8, 1.9) });
      for (let i = 0; i < 8; i++) passBirds.push({ x: rand(-200, W + 200), y: rand(120, 340), v: rand(30, 52), ph: rand(0, 6.28), fl: rand(6, 10), size: rand(8, 12), bob: rand(5, 12) });
    }
    if (lowPower) reduceParticles();
  }

  let sceneRequestSeq = 0, sceneLoadingKey = '', sceneLastError = '';
  function setDemoFlowText(key, cfg) {
    flowPrev.textContent = cfg.prev;
    flowMeta.textContent = cfg.meta.replace('普绪喀', roleOf(currentRoleId()).name);
    flowCurrent.replaceChildren(...Array.from(cfg.text).map((ch) => {
      const s = document.createElement('span'); s.className = 'ch'; s.textContent = ch; return s;
    }));
    flowChars = [...flowCurrent.children];
    flowStart = performance.now(); litCount = -1;
  }
  function commitScene(key, cfg, bgUrl, img, decodeMs, loadStart, opts) {
    sceneKey = key;
    sceneLoadingKey = '';
    sceneLastError = '';
    stage.dataset.scene = key;
    delete stage.dataset.sceneError;
    stage.dataset.bgLoading = '';
    stage.classList.remove('lit');
    lampOn = opts.lit !== undefined ? !!opts.lit : false;
    if (lampOn) stage.classList.add('lit');
    for (const el of [$('brand-pill'), $('menu-pill'), $('state-chip'), $('dock')]) el.classList.toggle('dark', !!cfg.dark);
    resetParticles(cfg.fx);
    rays.style.display = cfg.rays === false ? 'none' : 'block';
    dust.style.display = cfg.dust === false ? 'none' : 'block';
    bg.src = bgUrl; bg.style.objectPosition = cfg.pos; bg.style.opacity = 1;
    updateGlowVars(cfg);
    if (cfg.gl || cfg.clouds) buildSkyMask(img); else maskReady = false;
    if (cfg.gl) uploadLakeTexture(img); else { fxReady = false; stage.classList.remove('fx-ready'); }
    perfLog(key, { bytes: assetBytes('bg', key), decodeMs, loadMs: +(performance.now() - loadStart).toFixed(1) });
    schedulePreload(key);
    // Live session owns the caption/flow DOM; scene switches must never reset
    // reviewed subtitles, draft or role text. Demo/preview mode keeps demo copy.
    if (!window.__psycheLiveVoices) setDemoFlowText(key, cfg);
    buildObjectLayer(key);
    syncSceneSpatial(key);
    hideNote();
    if (window.__psycheSceneLife) { try { window.__psycheSceneLife.setScene(key); } catch (e) {} }
    lastObjectId = '';
    try { window.__psycheOnSceneContext?.(); } catch (e) {}
    window.__psycheTelemetry?.log('scene', 'switch', { scene: key, name: SCENE_NAMES[key] || key, lamp: lampOn });
    window.__psycheTelemetry?.setScene({ scene: key, name: SCENE_NAMES[key] || key, lamp: lampOn });
    if (opts.toast) showToast(cfg);
  }
  function updateGlowVars(cfg) {
    try {
      const glow = cfg.glow; const el = $('stage');
      if (glow) el.style.setProperty('--hot-rgb', (glow.rgb || []).join(','));
    } catch (e) {}
  }
  function setScene(key, opts = {}) {
    if (!SCENES[key]) key = 'lake';
    const gen = ++sceneRequestSeq;
    const cfg = SCENES[key];
    const bgUrl = assetUrl('bg', key);
    sceneLoadingKey = key;
    stage.dataset.bgLoading = key;
    const loadStart = performance.now();
    loadImage(bgUrl).then(({ img, decodeMs }) => {
      if (gen !== sceneRequestSeq) return;
      commitScene(key, cfg, bgUrl, img, decodeMs, loadStart, opts);
    }).catch((err) => {
      if (gen !== sceneRequestSeq) return;
      sceneLoadingKey = '';
      stage.dataset.bgLoading = '';
      sceneLastError = '背景加载失败，仍用原场景';
      stage.dataset.sceneError = sceneLastError;
      console.warn('[psyche] background failed: ' + key, err);
      showToast({ title: sceneLastError, body: '请检查网络后重试；当前仍保持在「' + (SCENE_NAMES[sceneKey] || sceneKey) + '」。' });
    });
  }
  window.__psycheBgState = () => ({ scene: sceneKey, loading: sceneLoadingKey, error: sceneLastError, seq: sceneRequestSeq });

  function showToast(cfg) {
    toastTitle.textContent = cfg.title;
    toastText.textContent = cfg.body;
    toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('show'), 3200);
  }

  function lampHot() {
    const cfg = SCENES[sceneKey];
    if (!cfg.hot) return null;
    return { x: cfg.hot.x * W, y: cfg.hot.y * H, r: cfg.hot.r, name: cfg.hotName };
  }

  function toggleHot() {
    const cfg = SCENES[sceneKey];
    lampOn = !lampOn;
    stage.classList.toggle('lit', lampOn);
    if (cfg.hotName && !discovered.has(cfg.hotName)) {
      discovered.add(cfg.hotName);
      persistDiscoveries();
      showToast(cfg);
    }
  }
  function burst(x, y, n) {
    for (let i = 0; i < n; i++) puffs.push({ x: x + rand(-16, 16), y: y + rand(-12, 12), vx: rand(-70, 70), vy: rand(-110, -10), r: rand(1, 2.8), start: nowMs, life: rand(600, 1400) });
  }
  function discoverOnce(key, title, body) {
    if (discovered.has(key)) return;
    discovered.add(key);
    persistDiscoveries();
    showToast(title ? { title, body } : SCENES[sceneKey]);
    syncDiscoveredUI();
  }

  function localPoint(e) {
    const rect = stage.getBoundingClientRect();
    return { x: (e.clientX - rect.left) / rect.width * W, y: (e.clientY - rect.top) / rect.height * H };
  }

  stage.addEventListener('pointermove', (e) => {
    const p = localPoint(e);
    pointer.x = p.x; pointer.y = p.y; pointer.inside = true;
    pointer.nx = Math.max(-1, Math.min(1, (p.x / W - .5) * 2));
    pointer.ny = Math.max(-1, Math.min(1, (p.y / H - .5) * 2));
    const hot = lampHot();
    stage.style.cursor = hot && Math.hypot(p.x - hot.x, p.y - hot.y) < hot.r * 1.4 ? 'pointer' : 'default';
  });
  stage.addEventListener('pointerleave', () => { pointer.inside = false; stage.style.cursor = 'default'; });
  stage.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    if (e.target.closest && e.target.closest('.flow,.dock,.top,.time-card,.state-chip,.toast,.popover,.float-win,.note-card,.life-object,#object-layer')) return;
    const p = localPoint(e);
    const cfg = SCENES[sceneKey];
    const hot = lampHot();
    const inHot = hot && Math.hypot(p.x - hot.x, p.y - hot.y) < hot.r * 1.35;
    if (sceneKey === 'night') {
      if (p.y < 0.80 * H) {
        spawnMeteor(); if (Math.random() < .7) spawnMeteor();
        discoverOnce(cfg.hotName);
      }
      return;
    }
    if (inHot) {
      if (cfg.kind === 'glass') {
        ripples.push({ x: p.x, y: p.y, start: nowMs, life: 1700, cool: true });
        discoverOnce(cfg.hotName);
      } else if (cfg.kind === 'frost') {
        lampOn = true; stage.classList.add('lit');
        burst(p.x, p.y, 34);
        discoverOnce(cfg.hotName);
      } else toggleHot();
      return;
    }
    if (sceneKey === 'lake' && p.y > 0.63 * H && p.x < 0.70 * W) {
      ripples.push({ x: p.x, y: p.y, start: nowMs, life: 2400 }, { x: p.x + 6, y: p.y + 4, start: nowMs + 240, life: 2100 });
      discoverOnce('lake.water', '✦ 湖水被点了一下', '涟漪会把灯光轻轻推远。');
    } else if (sceneKey === 'dian' && p.y > 0.58 * H) {
      ripples.push({ x: p.x, y: p.y, start: nowMs, life: 2300 }, { x: p.x + 6, y: p.y + 4, start: nowMs + 220, life: 2000 });
      discoverOnce('dian.water', '✦ 滇池的水面被点了一下', '涟漪慢慢荡开了。');
    } else if (sceneKey === 'rainy' && p.x < 0.60 * W) {
      ripples.push({ x: p.x, y: p.y, start: nowMs, life: 1700, cool: true });
      discoverOnce(cfg.hotName);
    } else if (sceneKey === 'urban' && p.y > 0.72 * H) {
      for (let i = 0; i < 26; i++) puffs.push({ x: p.x + rand(-14, 14), y: p.y + rand(-8, 8), vx: rand(-60, 60), vy: rand(-120, -30), r: rand(1, 2.6), start: nowMs, life: rand(600, 1300), snow: true });
      discoverOnce('urban.snow', '✦ 雪被踩了一下', '雪粉轻轻地扬起来，又落回去。');
    } else if (sceneKey === 'snow' && p.x < 0.78 * W && p.y > 0.2 * H) {
      lampOn = true; stage.classList.add('lit');
      burst(p.x, p.y, 26);
      discoverOnce(cfg.hotName);
    } else if (sceneKey === 'rain' && p.y > 0.70 * H) {
      ripples.push({ x: p.x, y: p.y, start: nowMs, life: 1500, cool: true });
    }
  });

  // caption flow animation: warm light travels across the current sentence with the progress bar
  function drawFlow(t) {
    if (stage.classList.contains('live')) return;
    const span = flowChars.length;
    if (!span) return;
    const p = ((t - flowStart) % flowDur) / flowDur;
    flowBar.style.width = (p * 100).toFixed(2) + '%';
    const n = Math.floor(p * span);
    if (n === litCount) return;
    litCount = n;
    flowChars.forEach((ch, i) => ch.classList.toggle('on', i < n));
  }

  function drawRipples() {
    for (let i = ripples.length - 1; i >= 0; i--) {
      const r = ripples[i], p = (nowMs - r.start) / r.life;
      if (p >= 1) { ripples.splice(i, 1); continue; }
      if (p < 0) continue;
      const maxR = r.cool ? 150 : 250, squash = r.cool ? .72 : .32;
      if (p < .22) {
        const a = (1 - p / .22) * .38, g = ctx.createRadialGradient(r.x, r.y, 0, r.x, r.y, 46);
        g.addColorStop(0, r.cool ? `rgba(220,240,252,${a})` : `rgba(240,250,255,${a})`); g.addColorStop(1, 'rgba(240,250,255,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(r.x, r.y, 46, 46 * squash, 0, 0, Math.PI * 2); ctx.fill();
      }
      for (let k = 0; k < 4; k++) {
        const q = p - k * .09;
        if (q <= 0) continue;
        const rx = maxR * q, ry = rx * squash;
        ctx.beginPath();
        ctx.ellipse(r.x, r.y, rx, ry, 0, 0, Math.PI * 2);
        ctx.strokeStyle = r.cool ? `rgba(214,238,252,${(1 - q) ** 1.4 * .72})` : `rgba(244,251,255,${(1 - q) ** 1.4 * .82})`;
        ctx.lineWidth = 1.2 + (1 - q) * 1.6;
        ctx.stroke();
        ctx.beginPath();
        ctx.ellipse(r.x, r.y, rx, ry, 0, Math.PI * 1.08, Math.PI * 1.92);
        ctx.strokeStyle = `rgba(255,255,255,${(1 - q) ** 2 * .7})`;
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    }
  }

  // shared helpers for the 14 scenes
  function mistBlobs(t, blobs, color) {
    ctx.save(); ctx.globalCompositeOperation = 'screen';
    for (const b of blobs) {
      const cx = ((((b.x + t * b.v) % 1.3) + 1.3) % 1.3) * W, cy = b.y * H;
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, b.r);
      g.addColorStop(0, `rgba(${color},${b.a})`); g.addColorStop(.55, `rgba(${color},${b.a * .45})`); g.addColorStop(1, `rgba(${color},0)`);
      ctx.fillStyle = g; ctx.fillRect(cx - b.r, cy - b.r, b.r * 2, b.r * 2);
    }
    ctx.restore();
  }
  const objOn = (id) => { const e = objectEls.get(id); return !!(e && e.classList.contains('on')); };
  const objHover = (id) => { const e = objectEls.get(id); return !!(e && (e.classList.contains('is-hover') || e.matches(':hover'))); };
  function objCenter(def) {
    const h = def.hitArea;
    if (h && h.type === 'ellipse') return { x: h.cx * W, y: h.cy * H };
    if (h && h.type === 'rect') return { x: (h.x + h.w / 2) * W, y: (h.y + h.h / 2) * H };
    return { x: def.anchor.x * W, y: def.anchor.y * H };
  }
  function pulseEl(el, ms = 850) { el.classList.remove('is-pulse'); void el.offsetWidth; el.classList.add('is-pulse'); clearTimeout(el._pulse); el._pulse = setTimeout(() => el.classList.remove('is-pulse'), ms); }
  function breezeEl(el, ms = 2900) { el.classList.add('is-breeze'); clearTimeout(el._breeze); el._breeze = setTimeout(() => el.classList.remove('is-breeze'), ms); }
  function spawnBirdsFrom(x, y, n, speed, vy) {
    for (let i = 0; i < n; i++) birds.push({ x: x + rand(-30, 30), y: y + rand(-16, 16), speed: speed + rand(-12, 12), vy: vy + rand(-8, 8), ph: rand(0, 6.28), fl: rand(8, 13), size: rand(8, 12) });
  }
  function updateBirds(t, dt, opt) {
    birdTimer -= dt;
    if (birdTimer <= 0 && !reduced.matches) {
      birdTimer = rand(opt.gap[0], opt.gap[1]);
      const n = opt.count || (Math.random() < .5 ? 2 : 3);
      const dir = opt.dir || 1, baseY = rand(opt.y[0], opt.y[1]), speed = rand(opt.speed[0], opt.speed[1]) * dir;
      for (let i = 0; i < n; i++) birds.push({ x: dir > 0 ? -80 - i * 36 : W + 80 + i * 36, y: baseY + i * 18 + rand(-8, 8), speed, ph: rand(0, 6.28), fl: rand(6, 10), size: rand(opt.size[0], opt.size[1]) });
    }
    for (let i = birds.length - 1; i >= 0; i--) {
      const b = birds[i]; b.x += b.speed * dt; if (b.vy) b.y += b.vy * dt;
      if ((b.speed >= 0 && b.x > W + 100) || (b.speed < 0 && b.x < -100) || (b.vy && b.y < -80)) { birds.splice(i, 1); continue; }
      const flap = Math.sin(t * b.fl + b.ph) * .5 + .5;
      ctx.beginPath();
      ctx.moveTo(b.x - b.size, b.y + (1 - flap) * 4);
      ctx.quadraticCurveTo(b.x - b.size * .4, b.y - 5 * flap, b.x, b.y);
      ctx.quadraticCurveTo(b.x + b.size * .4, b.y - 5 * flap, b.x + b.size, b.y + (1 - flap) * 4);
      ctx.strokeStyle = opt.color; ctx.lineWidth = opt.lw || 1.5; ctx.lineCap = 'round'; ctx.stroke();
    }
  }
  function updateMotes(t, dt, rgb, alpha, xMin = 0, xMax = W, yMin = 40, yMax = H - 40) {
    for (const m of motes) {
      m.x += m.vx * dt; m.y += m.vy * dt;
      if (m.x < xMin - 20) m.x = xMax + 20; if (m.x > xMax + 20) m.x = xMin - 20;
      if (m.y < yMin) m.y = yMax; if (m.y > yMax) m.y = yMin;
      const a = alpha + alpha * .9 * Math.sin(t * 1.25 + m.ph);
      if (a <= .015) continue;
      ctx.fillStyle = `rgba(${rgb},${a})`;
      ctx.beginPath(); ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2); ctx.fill();
    }
  }
  function drawPassDust(t, dt, kind) {
    if (params.get('pass') === '0') return;
    for (const p of passDust) {
      p.x += p.v * dt;
      if (p.x > W + 30) p.x = -30;
      const y = p.y + Math.sin(t * .9 + p.ph) * p.sway;
      if (kind === 'forest') {
        ctx.save(); ctx.translate(p.x, y); ctx.rotate(Math.sin(t * 1.1 + p.ph) * .9 + p.rot);
        ctx.fillStyle = `rgba(${p.col},${p.a})`;
        ctx.beginPath(); ctx.ellipse(0, 0, p.r * 1.9, p.r * .8, 0, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
      } else {
        const a = p.a * (.6 + .4 * Math.sin(t * 1.3 + p.ph));
        if (a <= .02) continue;
        ctx.fillStyle = `rgba(255,240,212,${a})`;
        ctx.beginPath(); ctx.arc(p.x, y, p.r, 0, Math.PI * 2); ctx.fill();
      }
    }
  }
  function drawPassFlock(t, dt) {
    if (params.get('pass') === '0') return;
    const kind = sceneKey;
    for (const b of passBirds) {
      b.x += b.v * dt;
      if (b.v > 0 && b.x > W + 90) b.x = -90; else if (b.v < 0 && b.x < -90) b.x = W + 90;
      const y = b.y + Math.sin(t * .7 + b.ph) * b.bob;
      const flap = Math.sin(t * b.fl + b.ph) * .5 + .5;
      if (kind === 'dian') {
        ctx.strokeStyle = 'rgba(250,250,248,.92)'; ctx.lineWidth = 2.4; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(b.x - b.size, y + (1 - flap) * 5); ctx.quadraticCurveTo(b.x - b.size * .4, y - 6 * flap, b.x, y); ctx.quadraticCurveTo(b.x + b.size * .4, y - 6 * flap, b.x + b.size, y + (1 - flap) * 5); ctx.stroke();
        ctx.strokeStyle = 'rgba(90,110,120,.32)'; ctx.lineWidth = 1; ctx.stroke();
      } else {
        ctx.strokeStyle = kind === 'sunset' ? 'rgba(28,14,18,.72)' : 'rgba(38,46,66,.6)'; ctx.lineWidth = 1.6; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(b.x - b.size, y + (1 - flap) * 4); ctx.quadraticCurveTo(b.x - b.size * .4, y - 5 * flap, b.x, y); ctx.quadraticCurveTo(b.x + b.size * .4, y - 5 * flap, b.x + b.size, y + (1 - flap) * 4); ctx.stroke();
      }
    }
  }
  function drawPassDrops(t, dt) {
    if (params.get('pass') === '0') return;
    ctx.save();
    for (const d of passDrops) {
      d.y += d.speed * dt;
      if (d.y > H + 80) { d.y = -80; d.x = rand(80, W - 80); }
      const x = d.x + Math.sin(t * .8 + d.ph) * 6;
      const g = ctx.createLinearGradient(x, d.y - d.len, x, d.y);
      g.addColorStop(0, 'rgba(220,238,250,0)'); g.addColorStop(1, 'rgba(232,244,252,.30)');
      ctx.strokeStyle = g; ctx.lineWidth = 3; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(x, d.y - d.len); ctx.lineTo(x, d.y); ctx.stroke();
      const rg = ctx.createRadialGradient(x, d.y, 0, x, d.y, 16);
      rg.addColorStop(0, 'rgba(240,249,255,.55)'); rg.addColorStop(1, 'rgba(240,249,255,0)');
      ctx.fillStyle = rg; ctx.beginPath(); ctx.arc(x, d.y, 16, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }
  function drawPassLight(t, dt) {
    if (params.get('pass') === '0') return;
    const cyc = (t * .10) % 1;
    const x = -180 + cyc * (W + 360), y = 704 - cyc * 26;
    ctx.save(); ctx.globalCompositeOperation = 'screen';
    const g = ctx.createRadialGradient(x, y, 0, x, y, 300);
    g.addColorStop(0, 'rgba(255,236,200,.18)'); g.addColorStop(.42, 'rgba(255,214,160,.07)'); g.addColorStop(1, 'rgba(255,214,160,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(x, y, 300, 82, 0, 0, Math.PI * 2); ctx.fill();
    for (let i = 0; i < 5; i++) {
      const gx = x - 90 + i * 46, gy = y + 46 + (i % 2) * 16;
      const rg = ctx.createRadialGradient(gx, gy, 0, gx, gy, 34);
      rg.addColorStop(0, 'rgba(255,190,120,.10)'); rg.addColorStop(1, 'rgba(255,190,120,0)');
      ctx.fillStyle = rg; ctx.beginPath(); ctx.ellipse(gx, gy, 36, 8, 0, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }
  function drawGlow(t) {
    const cfg = SCENES[sceneKey];
    if (!lampOn || !cfg.glow) return;
    const gx = cfg.glow.x * W, gy = cfg.glow.y * H, gr = cfg.glow.r, c = cfg.glow.rgb;
    const fl = .88 + .12 * Math.sin(t * 1.4);
    const g = ctx.createRadialGradient(gx, gy, 0, gx, gy, gr);
    g.addColorStop(0, `rgba(${c[0]},${c[1]},${c[2]},${cfg.glow.a * fl})`);
    g.addColorStop(.4, `rgba(${c[0]},${c[1]},${c[2]},${cfg.glow.a * .45 * fl})`);
    g.addColorStop(1, `rgba(${c[0]},${c[1]},${c[2]},0)`);
    ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(gx, gy, gr, 0, Math.PI * 2); ctx.fill(); ctx.restore();
  }
  function spawnMeteor(x, y) {
    if (x === undefined) { x = rand(0.04, 0.70) * W; y = rand(0.04, 0.32) * H; }
    const ang = rand(0.30, 0.48), sp = rand(520, 760);
    meteors.push({ x, y, vx: Math.cos(ang) * sp, vy: Math.sin(ang) * sp, len: rand(150, 230), start: nowMs, life: rand(900, 1300) });
  }
  function drawMeteors(t, dt) {
    meteorTimer -= dt;
    if (meteorTimer <= 0 && !reduced.matches) { meteorTimer = rand(5, 9); spawnMeteor(); }
    for (let i = meteors.length - 1; i >= 0; i--) {
      const m = meteors[i], p = (nowMs - m.start) / m.life;
      if (p >= 1) { meteors.splice(i, 1); continue; }
      const el = (nowMs - m.start) / 1000, norm = Math.hypot(m.vx, m.vy);
      const dx = m.vx / norm, dy = m.vy / norm, hx = m.x + m.vx * el, hy = m.y + m.vy * el;
      const tx = hx - dx * m.len, ty = hy - dy * m.len;
      const g = ctx.createLinearGradient(hx, hy, tx, ty);
      g.addColorStop(0, `rgba(255,252,240,${(1 - p) * .95})`); g.addColorStop(.25, `rgba(210,225,255,${(1 - p) * .55})`); g.addColorStop(1, 'rgba(200,220,255,0)');
      ctx.strokeStyle = g; ctx.lineWidth = 2.2; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(hx, hy); ctx.lineTo(tx, ty); ctx.stroke();
      const hg = ctx.createRadialGradient(hx, hy, 0, hx, hy, 14);
      hg.addColorStop(0, `rgba(255,255,245,${(1 - p) * .9})`); hg.addColorStop(1, 'rgba(255,255,245,0)');
      ctx.fillStyle = hg; ctx.beginPath(); ctx.arc(hx, hy, 14, 0, Math.PI * 2); ctx.fill();
    }
  }

  function drawLake(t, dt) {
    drawClouds(t, dt);
    drawPassingClouds(t, dt, 'clouds');
    // drifting mist
    ctx.save(); ctx.globalCompositeOperation = 'screen';
    for (let i = 0; i < 4; i++) {
      const cx = ((i * .27 + t * .008 * (i % 2 ? 1 : -1)) % 1.25 + 1.25) % 1.25 * W;
      const cy = H * (.37 + i * .045);
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, 440);
      g.addColorStop(0, 'rgba(238,246,246,0.085)'); g.addColorStop(.55, 'rgba(238,246,246,0.04)'); g.addColorStop(1, 'rgba(238,246,246,0)');
      ctx.fillStyle = g; ctx.fillRect(cx - 460, cy - 460, 920, 920);
    }
    // water shimmer
    for (const s of sparkles) {
      s.x += s.drift * dt * .12;
      if (s.x < 0) s.x = 1060; if (s.x > 1060) s.x = 0;
      const a = Math.max(0, Math.sin(t * s.sp + s.ph)) ** 3;
      if (a < .04) continue;
      ctx.fillStyle = (lampOn && s.x > 1150) ? `rgba(255,220,160,${a * .7})` : `rgba(255,255,255,${a * .62})`;
      ctx.beginPath(); ctx.ellipse(s.x, s.y, s.size * 1.6, s.size * .65, 0, 0, Math.PI * 2); ctx.fill();
    }
    // warm reflection column when the boathouse lamp is on
    if (lampOn) {
      const bx = .622 * W, by = .755 * H;
      for (let i = 0; i < 14; i++) {
        const yy = by + i * 9;
        const w = 46 - i * 2.2, a = (.12 + .10 * Math.sin(t * 1.6 + i * .7)) * (1 - i / 17);
        if (a <= 0) continue;
        const g = ctx.createRadialGradient(bx, yy, 0, bx, yy, w);
        g.addColorStop(0, `rgba(255,205,130,${a})`); g.addColorStop(1, 'rgba(255,205,130,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(bx, yy, w, 5.5, 0, 0, Math.PI * 2); ctx.fill();
      }
    }
    // occasional birds
    birdTimer -= dt;
    if (birdTimer <= 0 && !reduced.matches) {
      birdTimer = rand(11, 19);
      const n = Math.random() < .5 ? 2 : 3, baseY = rand(120, 260), speed = rand(38, 62);
      for (let i = 0; i < n; i++) birds.push({ x: -80 - i * 34, y: baseY + i * 18 + rand(-8, 8), speed, ph: rand(0, 6.28), fl: rand(7, 10), size: rand(9, 14) });
    }
    for (let i = birds.length - 1; i >= 0; i--) {
      const b = birds[i]; b.x += b.speed * dt;
      if (b.x > W + 80) { birds.splice(i, 1); continue; }
      const flap = Math.sin(t * b.fl + b.ph) * .5 + .5;
      ctx.beginPath();
      ctx.moveTo(b.x - b.size, b.y + (1 - flap) * 4);
      ctx.quadraticCurveTo(b.x - b.size * .4, b.y - 5 * flap, b.x, b.y);
      ctx.quadraticCurveTo(b.x + b.size * .4, b.y - 5 * flap, b.x + b.size, b.y + (1 - flap) * 4);
      ctx.strokeStyle = 'rgba(42,58,60,.62)'; ctx.lineWidth = 1.5; ctx.lineCap = 'round'; ctx.stroke();
    }
    ctx.restore();
    updateMotes(t, dt, '255,246,226', .18, 0, W, 40, H - 40);
  }

  function drawRoom(t, dt) {
    drawPassDust(t, dt, 'room');
    for (const m of motes) {
      m.x += m.vx * dt; m.y += m.vy * dt;
      if (m.x < 540) m.x = W; if (m.x > W + 10) m.x = 540;
      if (m.y < 40) m.y = H - 60; if (m.y > H - 60) m.y = 40;
      ctx.fillStyle = `rgba(255,246,226,${.14 + .14 * Math.sin(t * 1.1 + m.ph)})`;
      ctx.beginPath(); ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2); ctx.fill();
    }
  }

  function drawRainy(t, dt) {
    drawPassDrops(t, dt);
    const bkBoost = nowMs < bokehBoostUntil ? 2.1 : 1;
    ctx.save();
    for (const d of drops) {
      d.y += d.speed * dt; d.x += d.drift * dt;
      if (d.y > H + 20) { d.y = -30; d.x = rand(0, 980); }
      ctx.beginPath(); ctx.moveTo(d.x, d.y); ctx.lineTo(d.x + d.drift * .025, d.y + d.len);
      ctx.strokeStyle = `rgba(205,226,240,${d.a})`; ctx.lineWidth = 1.1; ctx.stroke();
    }
    // soft window glass droplets with slow fall
    for (const m of motes) {
      m.y += m.vy * dt; m.x += m.vx * dt;
      if (m.y > H + 10) { m.y = -10; m.x = rand(0, 960); }
      const g = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, m.r * 4.5);
      g.addColorStop(0, 'rgba(230,244,252,.20)'); g.addColorStop(.5, 'rgba(210,232,244,.08)'); g.addColorStop(1, 'rgba(210,232,244,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(m.x, m.y, m.r * 4.5, 0, Math.PI * 2); ctx.fill();
    }
    // bokeh lights breathing softly
    const bk = [[.20, .53, '255,150,170', .07], [.33, .64, '255,150,170', .06], [.13, .68, '120,180,255', .06], [.42, .47, '120,180,255', .05]];
    for (let i = 0; i < bk.length; i++) {
      const b = bk[i], k = b[3] * (.65 + .35 * Math.sin(t * .7 + i * 1.9)) * bkBoost;
      const g = ctx.createRadialGradient(b[0] * W, b[1] * H, 0, b[0] * W, b[1] * H, 190);
      g.addColorStop(0, `rgba(${b[2]},${k})`); g.addColorStop(1, `rgba(${b[2]},0)`);
      ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(b[0] * W, b[1] * H, 190, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
    if (objHover('rainy.glass')) {
      const rg = ctx.createLinearGradient(90, 110, 560, 620);
      rg.addColorStop(0, 'rgba(200,228,255,0)'); rg.addColorStop(.45, 'rgba(200,228,255,.11)'); rg.addColorStop(1, 'rgba(200,228,255,0)');
      ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.fillStyle = rg; ctx.fillRect(60, 100, 640, 640); ctx.restore();
    }
    ctx.restore();
  }

  function personSilhouette(x, y, s, phase, alpha) {
    // a small walking figure with umbrella; lit only by the street, feet at (x, y)
    ctx.save(); ctx.globalAlpha = alpha; ctx.translate(x, y);
    const stride = Math.sin(phase) * .45;
    ctx.fillStyle = 'rgba(4,6,12,.45)'; ctx.beginPath(); ctx.ellipse(0, 2, 16 * s, 4 * s, 0, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = '#0c1018'; ctx.lineCap = 'round'; ctx.lineWidth = 5.5 * s;
    ctx.beginPath(); ctx.moveTo(-2 * s, -28 * s); ctx.lineTo((-8 - stride * 12) * s, -2 * s); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(3 * s, -28 * s); ctx.lineTo((8 + stride * 12) * s, -2 * s); ctx.stroke();
    ctx.fillStyle = '#111722'; ctx.beginPath();
    ctx.moveTo(-10 * s, -62 * s); ctx.quadraticCurveTo(0, -68 * s, 10 * s, -62 * s);
    ctx.lineTo(14 * s, -26 * s); ctx.quadraticCurveTo(0, -22 * s, -14 * s, -26 * s); ctx.closePath(); ctx.fill();
    ctx.fillStyle = '#141a22'; ctx.beginPath(); ctx.arc(0, -70 * s, 7.5 * s, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#0d121a'; ctx.beginPath(); ctx.moveTo(-30 * s, -84 * s); ctx.quadraticCurveTo(0, -112 * s, 30 * s, -84 * s); ctx.quadraticCurveTo(0, -90 * s, -30 * s, -84 * s); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = 'rgba(255,190,130,.35)'; ctx.lineWidth = 1.4 * s; ctx.beginPath(); ctx.moveTo(10 * s, -100 * s); ctx.quadraticCurveTo(24 * s, -96 * s, 30 * s, -84 * s); ctx.stroke();
    ctx.strokeStyle = '#1a1f28'; ctx.lineWidth = 2 * s; ctx.beginPath(); ctx.moveTo(0, -86 * s); ctx.lineTo(2 * s, -52 * s); ctx.stroke();
    ctx.restore();
  }
  function drawUrbanTaxi(t, dt) {
    // the real taxi (cut out of the street photo) loops: pulls in from the right lane, stops,
    // a passenger steps out with an umbrella, then it accelerates away behind the digital human
    if (!taxiReady) return;
    const CYCLE = 23, p = (((t + taxiTimeOffset) % CYCLE) + CYCLE) % CYCLE;
    const SX = 1206, SY = 588, W0 = taxiImg.width, H0 = taxiImg.height;
    let x = SX, y = SY, sc = 1, alpha = 1, brake = 0, door = 0, passengerT = -1, vis = true, blink = 0;
    if (p < 5.4) {
      const q = p / 5.4, e = 1 - Math.pow(1 - q, 3);
      x = 1660 + (SX - 1660) * e; y = 508 + (SY - 508) * e; sc = .76 + (1 - .76) * e;
      brake = Math.min(1, Math.max(0, (p - 2.8) / 2.0)); blink = 1;
    } else if (p < 12.6) {
      x = SX; y = SY + Math.sin(t * 17) * .5; sc = 1; brake = 1;
      const sp = p - 5.4;
      door = Math.min(1, sp / .45) * (1 - Math.min(1, Math.max(0, (sp - 4.9) / .8)));
      if (sp > .6 && sp < 5.9) passengerT = (sp - .6) / 5.3;
    } else if (p < 18.0) {
      const q = (p - 12.6) / 5.4, e = q * q;
      x = SX - e * 560; y = SY + e * 92; sc = 1 + e * .16;
      alpha = 1 - Math.min(1, Math.max(0, (q - .55) / .3));
      blink = 1; if (alpha <= .01) vis = false;
    } else vis = false;
    if (!vis) return;
    const w = 240 * sc, h = 190 * sc, cx = x + w * .5, bottom = y + h;
    ctx.save(); ctx.globalAlpha = alpha;
    // contact shadow
    let g = ctx.createRadialGradient(cx, bottom - 6 * sc, 0, cx, bottom - 6 * sc, 130 * sc);
    g.addColorStop(0, 'rgba(2,4,10,.62)'); g.addColorStop(.6, 'rgba(2,4,10,.28)'); g.addColorStop(1, 'rgba(2,4,10,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(cx, bottom - 4 * sc, 128 * sc, 20 * sc, 0, 0, Math.PI * 2); ctx.fill();
    // wet-road reflection under the taxi
    ctx.save(); ctx.globalCompositeOperation = 'screen';
    g = ctx.createRadialGradient(cx, bottom + 10 * sc, 0, cx, bottom + 10 * sc, 130 * sc);
    g.addColorStop(0, 'rgba(255,196,150,.16)'); g.addColorStop(.5, 'rgba(110,170,190,.08)'); g.addColorStop(1, 'rgba(120,160,190,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(cx, bottom + 12 * sc, 125 * sc, 24 * sc, 0, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    // the real taxi cut out of the photo
    ctx.drawImage(taxiImg, x, y, w, h);
    // headlights, light pool on the wet road, amber turn signal
    ctx.save(); ctx.globalCompositeOperation = 'screen';
    for (const L of [[25, 108], [168, 108]]) {
      const lx = x + L[0] * sc, ly = y + L[1] * sc, k = .30 + .12 * Math.sin(t * 2.2 + L[0]);
      g = ctx.createRadialGradient(lx, ly, 0, lx, ly, 46 * sc);
      g.addColorStop(0, `rgba(255,240,200,${k})`); g.addColorStop(.4, `rgba(255,224,170,${k * .45})`); g.addColorStop(1, 'rgba(255,224,170,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(lx, ly, 46 * sc, 0, Math.PI * 2); ctx.fill();
    }
    const px = cx - 26 * sc, py = bottom + 26 * sc;
    g = ctx.createRadialGradient(px, py, 0, px, py, 190 * sc);
    g.addColorStop(0, `rgba(255,236,200,${.12 + .05 * brake})`); g.addColorStop(.5, `rgba(255,220,170,${.05 + .03 * brake})`); g.addColorStop(1, 'rgba(255,220,170,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(px, py, 190 * sc, 44 * sc, 0, 0, Math.PI * 2); ctx.fill();
    if (blink && Math.sin(t * 8.5) > .2) {
      const tx = x + 14 * sc, ty = y + 118 * sc;
      g = ctx.createRadialGradient(tx, ty, 0, tx, ty, 26 * sc);
      g.addColorStop(0, 'rgba(255,176,80,.55)'); g.addColorStop(1, 'rgba(255,176,80,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(tx, ty, 26 * sc, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
    // open door warm light + passenger stepping out with an umbrella
    if (door > .01) {
      const dx = x + 198 * sc, dy = y + 118 * sc;
      ctx.save(); ctx.globalCompositeOperation = 'screen';
      g = ctx.createRadialGradient(dx, dy, 0, dx, dy, 44 * sc);
      g.addColorStop(0, `rgba(255,206,140,${.42 * door})`); g.addColorStop(.5, `rgba(255,190,120,${.18 * door})`); g.addColorStop(1, 'rgba(255,190,120,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(dx, dy, 44 * sc, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
    if (passengerT >= 0) {
      const q = Math.min(1, Math.max(0, passengerT)), e = q * q * (3 - 2 * q);
      const sx = x + 204 * sc, sy = y + 164 * sc, ex = x + 320 * sc, ey = y + 186 * sc;
      const pa = Math.min(1, q / .12) * (1 - Math.min(1, Math.max(0, (q - .82) / .18)));
      personSilhouette(sx + (ex - sx) * e, sy + (ey - sy) * e, .92, q * 18, pa);
    }
    ctx.restore();
  }
  function drawUrban(t, dt) {
    drawPassingClouds(t, dt, 'snow');
    // snow
    for (const f of flakes) {
      f.y += f.speed * dt; f.x += (f.drift + Math.sin(t * .7 + f.ph) * 12) * dt;
      if (f.y > H + 10) { f.y = -10; f.x = rand(-40, W); }
      if (f.x < -40) f.x = W + 40; if (f.x > W + 40) f.x = -40;
      ctx.fillStyle = `rgba(255,255,255,${.35 + .35 * Math.sin(t * .9 + f.ph) ** 2})`;
      ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2); ctx.fill();
    }
    // occasional passing headlights / tail light sweep on the wet road
    const cycle = (t * .055) % 1;
    if (cycle < .6) {
      const p = cycle / .6;
      const x = -100 + p * 900, y = 660 - p * 30;
      const g = ctx.createRadialGradient(x, y, 0, x, y, 240);
      g.addColorStop(0, 'rgba(255,240,200,.14)'); g.addColorStop(.4, 'rgba(255,220,160,.06)'); g.addColorStop(1, 'rgba(255,220,160,0)');
      ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(x, y, 240, 70, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
    // snow puffs
    for (let i = puffs.length - 1; i >= 0; i--) {
      const p = puffs[i], age = (nowMs - p.start) / p.life;
      if (age >= 1) { puffs.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt; p.vy += 170 * dt;
      ctx.fillStyle = `rgba(255,255,255,${(1 - age) * .55})`;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill();
    }
    if (objOn('urban.sign')) {
      const sx = .72 * W, sy = .51 * H, k = .55 + .3 * Math.sin(t * 7.5);
      ctx.save(); ctx.globalCompositeOperation = 'screen';
      const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, 60);
      g.addColorStop(0, `rgba(255,196,90,${Math.min(.85, .35 + .32 * k)})`); g.addColorStop(.45, `rgba(255,170,70,${.14 + .10 * k})`); g.addColorStop(1, 'rgba(255,170,70,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(sx, sy, 60, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = `rgba(255,230,170,${.35 + .35 * k})`; ctx.beginPath(); ctx.arc(sx, sy, 5, 0, Math.PI * 2); ctx.fill();
      ctx.restore();
    }
    drawUrbanTaxi(t, dt);
    updateMotes(t, dt, '255,240,214', .10, 0, W, 0, H);
  }

  function drawDian(t, dt) {
    drawClouds(t, dt);
    drawPassFlock(t, dt);
    mistBlobs(t, [{ x: .12, y: .56, r: 360, v: .006, a: .06 }, { x: .42, y: .60, r: 420, v: -.005, a: .05 }, { x: .68, y: .56, r: 380, v: .007, a: .055 }], '236,244,248');
    for (const s of sparkles) {
      s.x += s.drift * dt * .15;
      if (s.x < 10) s.x = W - 10; if (s.x > W - 10) s.x = 10;
      const a = Math.max(0, Math.sin(t * s.sp + s.ph)) ** 3;
      if (a < .05) continue;
      ctx.fillStyle = (lampOn && Math.abs(s.x - 1480) < 220) ? `rgba(255,225,170,${a * .7})` : `rgba(255,255,255,${a * .6})`;
      ctx.beginPath(); ctx.ellipse(s.x, s.y, s.size * 1.7, s.size * .6, 0, 0, Math.PI * 2); ctx.fill();
    }
    updateBirds(t, dt, { gap: [9, 15], y: [130, 300], speed: [36, 58], size: [8, 13], color: 'rgba(250,250,250,.88)', lw: 1.6 });
    if (lampOn) {
      const bx = 1480, by = 640;
      for (let i = 0; i < 10; i++) {
        const yy = by + i * 9, w = 42 - i * 2.4, a = (.10 + .08 * Math.sin(t * 1.5 + i * .7)) * (1 - i / 13);
        if (a <= 0) continue;
        const g = ctx.createRadialGradient(bx, yy, 0, bx, yy, w);
        g.addColorStop(0, `rgba(255,205,130,${a})`); g.addColorStop(1, 'rgba(255,205,130,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(bx, yy, w, 5, 0, 0, Math.PI * 2); ctx.fill();
      }
    }
  }

  function drawForest(t, dt) {
    ctx.save(); ctx.globalCompositeOperation = 'screen';
    const a = .10 + .04 * Math.sin(t * .5) + (lampOn ? .08 : 0);
    const g = ctx.createRadialGradient(.20 * W, .08 * H, 0, .20 * W, .08 * H, 520);
    g.addColorStop(0, `rgba(255,222,150,${a})`); g.addColorStop(.5, `rgba(255,214,140,${a * .45})`); g.addColorStop(1, 'rgba(255,214,140,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 900, 700); ctx.restore();
    drawPassDust(t, dt, 'forest');
    updateMotes(t, dt, '255,236,190', .16, 160, 1400, 80, 720);
    for (const l of leaves) {
      l.x += (l.vx + Math.sin(t * .9 + l.ph) * 16) * dt; l.y += l.vy * dt; l.rot += l.vr * dt;
      if (l.y > H + 30) { l.y = -30; l.x = rand(120, 1480); }
      if (l.x < 60) l.x = 1500; if (l.x > 1540) l.x = 60;
      ctx.save(); ctx.translate(l.x, l.y); ctx.rotate(l.rot + Math.sin(t * 1.2 + l.ph) * .5);
      ctx.fillStyle = `rgba(${l.col},.78)`; ctx.beginPath(); ctx.ellipse(0, 0, l.r * 1.8, l.r * .75, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
    for (let bi = leafBursts.length - 1; bi >= 0; bi--) {
      const b = leafBursts[bi], age = (nowMs - b.start) / 1000;
      if (age > 2.6) { leafBursts.splice(bi, 1); continue; }
      for (let i = 0; i < 16; i++) {
        const ang = i * .41 + b.start * .001, r = 30 + age * (46 + (i % 4) * 14);
        const x = b.x + Math.cos(ang) * r * (1.4 - age * .2), y = b.y + Math.sin(ang) * r * .55 - age * (26 + (i % 3) * 10) + age * age * 14;
        const a = Math.max(0, 1 - age / 2.6) * .85;
        ctx.save(); ctx.translate(x, y); ctx.rotate(age * (2.4 + (i % 5) * .5) + i);
        ctx.fillStyle = `rgba(${LEAF_COLS[i % LEAF_COLS.length]},${a})`;
        ctx.beginPath(); ctx.ellipse(0, 0, 5.2, 2.2, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
      }
    }
  }

  function drawHills(t, dt) {
    drawClouds(t, dt);
    drawPassingClouds(t, dt, 'clouds');
    mistBlobs(t, [{ x: .08, y: .40, r: 430, v: .006, a: .085 }, { x: .34, y: .44, r: 460, v: -.004, a: .07 }, { x: .60, y: .42, r: 400, v: .007, a: .065 }, { x: .80, y: .46, r: 380, v: -.005, a: .06 }], '232,240,244');
    updateMotes(t, dt, '255,244,220', .12, 0, W, 80, 600);
    updateBirds(t, dt, { gap: [10, 18], y: [100, 260], speed: [30, 52], size: [8, 12], color: 'rgba(36,42,48,.55)' });
    // a small car light sliding down the winding mountain road (ambient loop + click trigger)
    const road = [[.99, .84], [.95, .852], [.90, .866], [.84, .884], [.78, .905], [.73, .935], [.69, .975]];
    const drive = (startMs) => {
      const age = (nowMs - startMs) / 1000; if (age < 0 || age > 10) return;
      const q = age / 10, seg = q * (road.length - 1), i = Math.min(road.length - 2, Math.floor(seg)), f = seg - i;
      const x = (road[i][0] + (road[i + 1][0] - road[i][0]) * f) * W, y = (road[i][1] + (road[i + 1][1] - road[i][1]) * f) * H;
      const k = Math.sin(Math.PI * Math.min(1, q * 1.15)) * .78 + .08;
      const g = ctx.createRadialGradient(x, y, 0, x, y, 34);
      g.addColorStop(0, `rgba(255,232,180,${.75 * k})`); g.addColorStop(.4, `rgba(255,214,150,${.32 * k})`); g.addColorStop(1, 'rgba(255,214,150,0)');
      ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(x, y, 34, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = `rgba(255,246,220,${.9 * k})`; ctx.beginPath(); ctx.arc(x, y, 2.4, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    };
    if (hillCarStart && nowMs - hillCarStart < 10000) drive(hillCarStart);
    else if (t % 27 < 10) drive(nowMs - (t % 27) * 1000);
  }

  function drawFog(t, dt) {
    drawPassingClouds(t, dt, 'fog');
    mistBlobs(t, [{ x: .52, y: .34, r: 420, v: .006, a: .10 }, { x: .76, y: .40, r: 400, v: -.005, a: .12 }, { x: .20, y: .50, r: 440, v: .004, a: .07 }, { x: .62, y: .58, r: 460, v: -.006, a: .075 }, { x: .90, y: .62, r: 380, v: .005, a: .06 }], '214,232,224');
    updateMotes(t, dt, '226,240,228', .12, 0, W, 150, 760);
  }

  function drawDawn(t, dt) {
    ctx.save(); ctx.globalCompositeOperation = 'screen';
    const sx = .265 * W, sy = .36 * H;
    const a = .13 + .04 * Math.sin(t * .55) + (lampOn ? .10 : 0);
    const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, 460);
    g.addColorStop(0, `rgba(255,214,150,${a})`); g.addColorStop(.4, `rgba(255,200,120,${a * .5})`); g.addColorStop(1, 'rgba(255,200,120,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(sx, sy, 460, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    drawPassingClouds(t, dt, 'warm');
    mistBlobs(t, [{ x: .10, y: .52, r: 420, v: .005, a: .08 }, { x: .38, y: .56, r: 460, v: -.004, a: .07 }, { x: .66, y: .54, r: 420, v: .006, a: .06 }, { x: .90, y: .58, r: 380, v: -.005, a: .055 }], '255,224,190');
    updateMotes(t, dt, '255,230,190', .14, 0, W, 120, 650);
    updateBirds(t, dt, { gap: [10, 17], y: [180, 360], speed: [32, 50], size: [8, 12], color: 'rgba(34,22,22,.62)' });
  }

  function drawSunset(t, dt) {
    drawPassingClouds(t, dt, 'warm');
    drawPassFlock(t, dt);
    ctx.save(); ctx.globalCompositeOperation = 'screen';
    const a = .10 + .04 * Math.sin(t * .45) + (lampOn ? .10 : 0);
    const g = ctx.createRadialGradient(.50 * W, .74 * H, 0, .50 * W, .74 * H, 620);
    g.addColorStop(0, `rgba(255,170,96,${a})`); g.addColorStop(.5, `rgba(255,130,80,${a * .4})`); g.addColorStop(1, 'rgba(255,120,70,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); ctx.restore();
    updateMotes(t, dt, '255,214,170', .12, 0, W, 120, 660);
    updateBirds(t, dt, { gap: [12, 20], y: [220, 380], speed: [34, 54], size: [8, 12], color: 'rgba(30,16,20,.68)' });
  }

  function drawNight(t, dt) {
    for (const s of stars) {
      const a = .28 + .62 * Math.pow(.5 + .5 * Math.sin(t * s.sp + s.ph), 2);
      ctx.fillStyle = `rgba(232,238,255,${a})`;
      ctx.beginPath(); ctx.arc(s.x, s.y, s.r, 0, Math.PI * 2); ctx.fill();
    }
    const glowK = nowMs < nightGlowUntil ? 1.9 : 1;
    for (const m of motes) {
      m.x += m.vx * dt; m.y += m.vy * dt;
      if (m.x < 20) m.x = W - 20; if (m.x > W - 20) m.x = 20;
      if (m.y < 500) m.y = 860; if (m.y > 880) m.y = 500;
      const a = Math.min(1, (.25 + .45 * Math.pow(.5 + .5 * Math.sin(t * 1.6 + m.ph), 2)) * (glowK > 1 ? 1.5 : 1));
      const g = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, m.r * 6 * glowK);
      g.addColorStop(0, `rgba(255,228,150,${a})`); g.addColorStop(.35, `rgba(255,220,130,${a * .4})`); g.addColorStop(1, 'rgba(255,220,130,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(m.x, m.y, m.r * 6 * glowK, 0, Math.PI * 2); ctx.fill();
    }
    drawMeteors(t, dt);
  }

  function drawCity(t, dt) {
    drawClouds(t, dt);
    drawPassFlock(t, dt);
    const winOn = objOn('city.windows');
    for (const s of sparkles) {
      const inCluster = s.x > .68 * W && s.x < .93 * W && s.y > .38 * H && s.y < .74 * H;
      const a = Math.pow(Math.max(0, Math.sin(t * s.sp + s.ph)), 3) * (winOn && inCluster ? 1.05 : .55);
      if (a < .04) continue;
      ctx.fillStyle = `rgba(255,238,206,${Math.min(1, a)})`;
      ctx.beginPath(); ctx.ellipse(s.x, s.y, s.size * 1.8, s.size * .7, 0, 0, Math.PI * 2); ctx.fill();
    }
    if (winOn) {
      ctx.save(); ctx.globalCompositeOperation = 'screen';
      const spots = [[.73, .48, '255,214,150'], [.76, .55, '255,226,170'], [.80, .50, '255,208,140'], [.83, .60, '255,230,180'], [.77, .65, '255,206,140'], [.86, .52, '255,220,160'], [.81, .44, '255,214,150']];
      for (let i = 0; i < spots.length; i++) {
        const k = .22 + .14 * Math.sin(t * 1.3 + i * 1.7);
        const g = ctx.createRadialGradient(spots[i][0] * W, spots[i][1] * H, 0, spots[i][0] * W, spots[i][1] * H, 34);
        g.addColorStop(0, `rgba(${spots[i][2]},${k})`); g.addColorStop(1, `rgba(${spots[i][2]},0)`);
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(spots[i][0] * W, spots[i][1] * H, 34, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = `rgba(255,236,196,${k * 1.5})`; ctx.fillRect(spots[i][0] * W - 5, spots[i][1] * H - 3, 10, 6);
      }
      ctx.restore();
    }
    updateMotes(t, dt, '255,242,222', .10, 0, W, 80, 760);
  }

  function drawRain(t, dt) {
    drawPassLight(t, dt);
    ctx.save();
    for (const d of drops) {
      d.y += d.speed * dt; d.x += d.drift * dt;
      if (d.y > H + 30) { d.y = -40; d.x = rand(-40, W + 60); }
      if (d.x < -80) d.x = W + 60;
      ctx.beginPath(); ctx.moveTo(d.x, d.y); ctx.lineTo(d.x + d.drift * .028, d.y + d.len);
      ctx.strokeStyle = `rgba(210,226,238,${d.a})`; ctx.lineWidth = 1.1; ctx.stroke();
    }
    ctx.restore();
    // wet road shimmer
    for (const s of sparkles) {
      const a = Math.pow(Math.max(0, Math.sin(t * s.sp + s.ph)), 2) * .5;
      if (a < .05) continue;
      ctx.fillStyle = (lampOn && s.x > 1150) ? `rgba(255,170,100,${a})` : `rgba(255,214,170,${a * .55})`;
      ctx.beginPath(); ctx.ellipse(s.x, s.y, s.size * 3.2, s.size * .7, 0, 0, Math.PI * 2); ctx.fill();
    }
    // bokeh pulse
    const bk = [[.20, .19, '255,160,90', .10], [.82, .17, '255,140,90', .09], [.33, .27, '120,190,255', .07], [.62, .27, '255,190,110', .07]];
    for (let i = 0; i < bk.length; i++) {
      const b = bk[i], k = b[3] * (.62 + .38 * Math.sin(t * .8 + i * 1.7));
      const g = ctx.createRadialGradient(b[0] * W, b[1] * H, 0, b[0] * W, b[1] * H, 150);
      g.addColorStop(0, `rgba(${b[2]},${k})`); g.addColorStop(1, `rgba(${b[2]},0)`);
      ctx.save(); ctx.globalCompositeOperation = 'screen'; ctx.fillStyle = g; ctx.beginPath(); ctx.arc(b[0] * W, b[1] * H, 150, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
    for (const m of motes) {
      m.y += m.vy * dt; m.x += m.vx * dt;
      if (m.y > H + 10) { m.y = -10; m.x = rand(0, W); }
      const g = ctx.createRadialGradient(m.x, m.y, 0, m.x, m.y, m.r * 4.5);
      g.addColorStop(0, 'rgba(230,240,250,.16)'); g.addColorStop(1, 'rgba(220,236,248,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(m.x, m.y, m.r * 4.5, 0, Math.PI * 2); ctx.fill();
    }
  }

  function drawSnow(t, dt) {
    drawPassingClouds(t, dt, 'snow');
    if (nowMs < snowBreathUntil) {
      const age = Math.max(0, 1 - (snowBreathUntil - nowMs) / 3600);
      const a = Math.sin(Math.PI * Math.min(1, age * 1.1)) * .34;
      const cx = .78 * W, cy = .45 * H, rx = 92 + age * 60, ry = 132 + age * 70;
      ctx.save(); ctx.globalCompositeOperation = 'screen';
      const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, Math.max(rx, ry));
      g.addColorStop(0, `rgba(226,240,252,${a})`); g.addColorStop(.6, `rgba(214,232,248,${a * .5})`); g.addColorStop(1, 'rgba(214,232,248,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2); ctx.fill(); ctx.restore();
    }
    for (const f of flakes) {
      f.y += f.speed * dt; f.x += (f.drift + Math.sin(t * .6 + f.ph) * 10) * dt;
      if (f.y > H + 10) { f.y = -10; f.x = rand(-40, W); }
      if (f.x < -40) f.x = W + 40; if (f.x > W + 40) f.x = -40;
      ctx.fillStyle = `rgba(246,250,255,${.32 + .34 * Math.sin(t * .8 + f.ph) ** 2})`;
      ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2); ctx.fill();
    }
    for (const s of sparkles) {
      const a = Math.pow(Math.max(0, Math.sin(t * s.sp + s.ph)), 3) * (lampOn ? .95 : .6);
      if (a < .05) continue;
      ctx.fillStyle = (lampOn && s.size > 1.15) ? `rgba(255,236,200,${a})` : `rgba(228,244,255,${a})`;
      ctx.beginPath(); ctx.ellipse(s.x, s.y, s.size * 1.6, s.size * .62, 0, 0, Math.PI * 2); ctx.fill();
    }
    for (let i = puffs.length - 1; i >= 0; i--) {
      const p = puffs[i], age = (nowMs - p.start) / p.life;
      if (age >= 1) { puffs.splice(i, 1); continue; }
      p.x += p.vx * dt; p.y += p.vy * dt; p.vy += 60 * dt;
      ctx.fillStyle = `rgba(236,246,255,${(1 - age) * .8})`;
      ctx.beginPath(); ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2); ctx.fill();
    }
    updateMotes(t, dt, '255,246,230', .10, 0, W, 40, H - 40);
  }

  // =====================================================================
  // v4 — performance monitor / visibility pause / adaptive quality
  // =====================================================================
  const perf = { navStart: performance.now(), firstFrameMs: 0, frames: 0, lastTs: 0, dts: [], winStart: 0, winFrames: 0, sceneLog: {}, slowSince: 0, fps: 0, lowPower: false };
  function perfLog(scene, info) {
    perf.sceneLog[scene] = Object.assign({ bytes: assetBytes('bg', scene), at: Math.round(performance.now()) }, info || {});
  }
  function reduceParticles() {
    const even = (a) => a.filter((_, i) => i % 2 === 0);
    sparkles = even(sparkles); motes = even(motes); stars = even(stars); leaves = even(leaves);
    passDust = even(passDust); flakes = even(flakes); drops = even(drops); passBirds = even(passBirds); passDrops = even(passDrops);
    if (clouds.length > 4) clouds.length = 4;
  }
  function perfSample(ts) {
    if (!perf.firstFrameMs) perf.firstFrameMs = +(performance.now() - perf.navStart).toFixed(1);
    const dt = perf.lastTs ? ts - perf.lastTs : 16.7; perf.lastTs = ts;
    if (dt > 0 && dt < 400) { perf.dts.push(dt); if (perf.dts.length > 900) perf.dts.shift(); }
    perf.frames++;
    if (!perf.winStart) { perf.winStart = ts; perf.winFrames = 0; }
    perf.winFrames++;
    const span = ts - perf.winStart;
    if (span >= 1000) {
      perf.fps = +(perf.winFrames * 1000 / span).toFixed(1); perf.winStart = ts; perf.winFrames = 0;
      if (hudShown()) updatePerfHud();
      if (!lowPower && !reduced.matches && perf.frames > 90) {
        if (perf.fps < 42) {
          if (!perf.slowSince) perf.slowSince = ts;
          else if (ts - perf.slowSince > 2500) {
            lowPower = true; perf.lowPower = true; resizeCanvas(); reduceParticles();
            if (sceneKey === 'room') buildObjectLayer('room');
            if (hudShown()) updatePerfHud();
          }
        } else perf.slowSince = 0;
      }
    }
  }
  function perfSnapshot() {
    const d = perf.dts.slice(-600).sort((a, b) => a - b);
    const avg = d.reduce((a, b) => a + b, 0) / (d.length || 1);
    const p95 = d[Math.min(d.length - 1, Math.floor(d.length * .95))] || 0;
    const mem = performance.memory ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : null;
    return { fps: +(1000 / avg).toFixed(1), p95FrameMs: +p95.toFixed(2), samples: d.length, firstFrameMs: +perf.firstFrameMs.toFixed(1), heapMB: mem, lowPower, canvas: { w: canvas.width, h: canvas.height, dpr: +(window.devicePixelRatio || 1).toFixed(2) }, scene: sceneKey, scenes: perf.sceneLog, objects: activeObjects.map((o) => o.id) };
  }
  function updatePerfHud() {
    const s = perfSnapshot();
    $('perf-hud').textContent = 'FPS ' + s.fps + '  P95 ' + s.p95FrameMs + 'ms\n首帧 ' + s.firstFrameMs + 'ms  堆 ' + (s.heapMB == null ? 'n/a' : s.heapMB + 'MB') + '\n画布 ' + s.canvas.w + '×' + s.canvas.h + '  DPR ' + s.canvas.dpr + (s.lowPower ? '  低功耗' : '');
  }
  let hudOverride = null;
  // 答辩界面默认显示性能 HUD；用户界面始终隐藏技术参数。
  function hudShown() { return uiMode === 'user' ? false : (hudOverride === null ? true : hudOverride); }
  function refreshHud() {
    const el = $('perf-hud'); if (!el) return;
    const show = hudShown(); el.hidden = !show; if (show) updatePerfHud();
  }
  let rafId = 0;
  function startLoop() { if (rafId || document.hidden) return; last = performance.now(); perf.lastTs = 0; rafId = requestAnimationFrame(frame); }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      cancelAnimationFrame(rafId); rafId = 0;
      if (catMotion) catMotion.pause();
    } else {
      startLoop();
      if (catMotion) catMotion.resume();
    }
  });
  let preloadTimer = 0;
  function schedulePreload(key) {
    clearTimeout(preloadTimer);
    const next = keys[(keys.indexOf(key) + 1) % keys.length];
    preloadTimer = setTimeout(() => {
      if (document.hidden) return;
      const cur = assetUrl('bg', sceneKey), nxt = assetUrl('bg', next);
      if (nxt) loadImage(nxt).catch(() => {});
      const keep = new Set([cur, nxt].filter(Boolean));
      for (const kind of ['psyche', 'lin']) { const u = assetUrl('avatar', kind); if (u) keep.add(u); }
      releaseImages(keep);
    }, 700);
  }

  // =====================================================================
  // v4 — scene object layer, unified hit-test, discovery persistence
  // =====================================================================
  const SCENE_NAMES = { dian: '滇池西山', lake: '湖畔木屋', forest: '林间小径', hills: '云雾山谷', room: '阳光客厅', city: '城市天际线', dawn: '晨光田野', sunset: '落日余晖', night: '繁星夜空', urban: '蓝调街景', fog: '雾林', rain: '雨中街道', rainy: '雨夜灯影', snow: '霜雪窗景' };
  const VOICE_CATALOG = { female: [['B', '小红'], ['01', '小卡'], ['13', '小优']], male: [['ao', '小奥'], ['lin', '小林']] };
  const OBJ_MANIFEST = window.SCENE_OBJECTS || {};
  const SURFACES = window.SCENE_SURFACES || {};
  const MANIFESTS = window.SCENE_MANIFEST || {};
  let lastObjectId = '';
  const objLayer = $('object-layer'), noteCard = $('note-card');
  const debugOn = uiMode === 'defense' && (params.get('debug') === 'objects' || params.get('debug') === '1');
  let debugCv = null, debugDrawnKey = '';
  let activeObjects = [], objectEls = new Map(), noteTimer = 0, catMotion = null;

  function svgCurtain() {
    return '<svg viewBox="0 0 180 548" preserveAspectRatio="none" aria-hidden="true">'
      + '<defs>'
      + '<linearGradient id="v4cur1" x1="0" y1="0" x2="1" y2="0"><stop stop-color="rgba(255,250,240,.88)"/><stop offset=".5" stop-color="rgba(246,236,220,.64)"/><stop offset="1" stop-color="rgba(214,196,170,.40)"/></linearGradient>'
      + '<linearGradient id="v4cur2" x1="0" y1="0" x2="1" y2="0"><stop stop-color="rgba(214,196,170,.38)"/><stop offset=".55" stop-color="rgba(255,248,236,.76)"/><stop offset="1" stop-color="rgba(232,216,194,.50)"/></linearGradient>'
      + '<linearGradient id="v4rod" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#6a4a32"/><stop offset="1" stop-color="#2e1f15"/></linearGradient>'
      + '<linearGradient id="v4cfade" x1="0" y1="0" x2="0" y2="1"><stop stop-color="rgba(255,255,255,0)"/><stop offset=".88" stop-color="rgba(255,255,255,0)"/><stop offset="1" stop-color="rgba(40,30,20,.24)"/></linearGradient>'
      + '</defs>'
      + '<rect x="0" y="2" width="180" height="7" rx="3.5" fill="url(#v4rod)"/>'
      + '<path d="M6 9 C4 180 10 360 4 532 L44 538 C38 360 42 180 48 9 Z" fill="url(#v4cur1)"/>'
      + '<path d="M38 9 C34 190 46 360 36 534 L84 540 C76 360 80 180 86 9 Z" fill="url(#v4cur2)"/>'
      + '<path d="M76 9 C70 180 84 370 74 536 L120 540 C110 360 116 180 122 9 Z" fill="url(#v4cur1)"/>'
      + '<path d="M112 9 C106 190 122 360 110 534 L154 538 C146 360 150 180 158 9 Z" fill="url(#v4cur2)"/>'
      + '<path d="M148 9 C142 180 158 370 146 532 L176 536 C172 360 176 180 178 9 Z" fill="url(#v4cur1)"/>'
      + '<rect x="0" y="0" width="180" height="548" fill="url(#v4cfade)"/>'
      + '</svg>';
  }
  function svgMemo() {
    return '<svg viewBox="0 0 78 86" aria-hidden="true">'
      + '<defs><linearGradient id="v4memo" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#fff0b8"/><stop offset=".55" stop-color="#ffe49a"/><stop offset="1" stop-color="#f3c877"/></linearGradient>'
      + '<linearGradient id="v4tape" x1="0" y1="0" x2="1" y2="0"><stop stop-color="rgba(255,255,255,.6)"/><stop offset="1" stop-color="rgba(230,220,190,.5)"/></linearGradient></defs>'
      + '<g class="memo-paper">'
      + '<rect x="10" y="13" width="60" height="64" rx="2" transform="rotate(-3 39 44)" fill="rgba(60,40,20,.28)"/>'
      + '<rect x="8" y="10" width="62" height="66" rx="2" transform="rotate(-3 39 44)" fill="url(#v4memo)"/>'
      + '<rect x="24" y="4" width="34" height="12" rx="1.5" transform="rotate(-3 41 10)" fill="url(#v4tape)"/>'
      + '<g transform="rotate(-3 39 44)" stroke="rgba(120,84,44,.55)" stroke-width="1.8" stroke-linecap="round" fill="none">'
      + '<path d="M20 36 H54"/><path d="M20 45 H50"/><path d="M20 54 H42"/>'
      + '<path d="M48 63 l10 -6 2.4 4 -10 6z" fill="rgba(90,120,95,.78)" stroke="none"/></g></g></svg>';
  }
  function svgCup() {
    return '<svg viewBox="0 0 120 116" aria-hidden="true">'
      + '<defs><linearGradient id="v4cup" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#a9beb0"/><stop offset=".3" stop-color="#e9f0dc"/><stop offset=".65" stop-color="#b8c8b6"/><stop offset="1" stop-color="#6f8675"/></linearGradient>'
      + '<radialGradient id="v4tea" cx=".45" cy=".45" r=".6"><stop stop-color="#d79a55"/><stop offset="1" stop-color="#7a3f1c"/></radialGradient>'
      + '<linearGradient id="v4saucer" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#d9e4d2"/><stop offset="1" stop-color="#8c9d8f"/></linearGradient></defs>'
      + '<ellipse cx="58" cy="99" rx="50" ry="10" fill="rgba(40,22,10,.32)"/>'
      + '<ellipse cx="58" cy="94" rx="49" ry="11" fill="url(#v4saucer)"/>'
      + '<ellipse cx="58" cy="92" rx="42" ry="8.4" fill="#eef2e2"/>'
      + '<ellipse cx="58" cy="91.5" rx="36" ry="6.2" fill="#cdd8c8"/>'
      + '<path d="M88 46 C109 42 112 66 90 70" fill="none" stroke="url(#v4cup)" stroke-width="7" stroke-linecap="round"/>'
      + '<path d="M28 42 C29 68 38 86 58 87 C78 86 87 68 88 42 Z" fill="url(#v4cup)"/>'
      + '<path d="M30 44 C34 62 40 72 50 78" fill="none" stroke="rgba(255,255,255,.55)" stroke-width="3" stroke-linecap="round"/>'
      + '<ellipse cx="58" cy="42" rx="30" ry="8.2" fill="#f7f4e6"/>'
      + '<ellipse cx="58" cy="43" rx="26.5" ry="6.4" fill="#8a5a32"/>'
      + '<ellipse cx="58" cy="43.6" rx="23" ry="5.1" fill="url(#v4tea)"/>'
      + '<path d="M40 43 Q52 39 70 42" fill="none" stroke="rgba(255,230,190,.65)" stroke-width="1.4" stroke-linecap="round"/>'
      + '</svg>';
  }
  function svgSteam() {
    return '<span class="steam" aria-hidden="true"><svg viewBox="0 0 80 80"><path class="s1" d="M32 70 C22 54 42 46 31 28 C25 18 36 12 34 4"/><path class="s2" d="M48 72 C40 58 58 50 49 34 C44 25 54 20 52 12"/><path class="s3" d="M62 74 C56 62 70 55 63 42"/></svg></span>';
  }
  function svgTurntable() {
    return '<svg viewBox="0 0 152 82" aria-hidden="true">'
      + '<defs>'
      + '<linearGradient id="v4ttw" x1="0" y1="0" x2=".2" y2="1"><stop stop-color="#8a5a3a"/><stop offset=".35" stop-color="#6b4128"/><stop offset="1" stop-color="#3c2114"/></linearGradient>'
      + '<linearGradient id="v4ttt" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#2f2a28"/><stop offset="1" stop-color="#151312"/></linearGradient>'
      + '<radialGradient id="v4ttd" cx=".5" cy=".5" r=".5"><stop offset="0" stop-color="#2b2a2c"/><stop offset=".55" stop-color="#131315"/><stop offset=".72" stop-color="#2a2826"/><stop offset=".85" stop-color="#0c0c0e"/><stop offset="1" stop-color="#1c1b1c"/></radialGradient>'
      + '<radialGradient id="v4ttl" cx=".5" cy=".5" r=".5"><stop stop-color="#d58b55"/><stop offset="1" stop-color="#8f4b2c"/></radialGradient>'
      + '<linearGradient id="v4ttb" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#f7dea0"/><stop offset=".5" stop-color="#b98a45"/><stop offset="1" stop-color="#6d4a1f"/></linearGradient>'
      + '</defs>'
      + '<rect x="4" y="14" width="144" height="60" rx="7" fill="url(#v4ttw)"/>'
      + '<rect x="8" y="17" width="136" height="46" rx="4" fill="url(#v4ttt)"/>'
      + '<rect x="8" y="17" width="136" height="46" rx="4" fill="none" stroke="rgba(255,220,180,.18)" stroke-width="1"/>'
      + '<rect x="14" y="72" width="16" height="6" rx="3" fill="#1c1310"/><rect x="122" y="72" width="16" height="6" rx="3" fill="#1c1310"/>'
      + '<ellipse class="tt-halo" cx="72" cy="40" rx="64" ry="37" fill="rgba(255,200,130,0)"/>'
      + '<circle cx="62" cy="40" r="26" fill="#0d0c0d"/>'
      + '<g class="disc">'
      + '<circle cx="62" cy="40" r="24" fill="url(#v4ttd)"/>'
      + '<circle cx="62" cy="40" r="23.2" fill="none" stroke="rgba(255,255,255,.08)" stroke-width=".6"/>'
      + '<circle cx="62" cy="40" r="20" fill="none" stroke="rgba(255,255,255,.06)" stroke-width=".5"/>'
      + '<circle cx="62" cy="40" r="16.5" fill="none" stroke="rgba(255,255,255,.05)" stroke-width=".5"/>'
      + '<path d="M62 40 L47 30 A24 24 0 0 1 61 16 Z" fill="rgba(255,240,220,.09)"/>'
      + '<path d="M62 40 L77 50 A24 24 0 0 1 63 64 Z" fill="rgba(255,240,220,.05)"/>'
      + '<circle cx="62" cy="40" r="8.2" fill="url(#v4ttl)"/>'
      + '<circle cx="62" cy="40" r="2.1" fill="#f5e6c4"/><circle cx="62" cy="40" r=".9" fill="#2a1c12"/>'
      + '</g>'
      + '<circle cx="124" cy="27" r="6.2" fill="url(#v4ttb)"/><circle cx="124" cy="27" r="2.4" fill="#3a2a1c"/>'
      + '<g class="tonearm"><path d="M124 27 L102 39 L86 44" fill="none" stroke="url(#v4ttb)" stroke-width="2.6" stroke-linecap="round"/><rect x="80" y="41" width="9" height="6" rx="1.6" transform="rotate(18 84 44)" fill="#2b2a2c"/></g>'
      + '<circle cx="134" cy="54" r="4.6" fill="url(#v4ttb)"/><circle cx="134" cy="54" r="1.4" fill="#2a1c12"/>'
      + '<circle class="tt-led" cx="20" cy="53" r="1.8" fill="#59331f"/>'
      + '</svg>';
  }
  function svgBoat() {
    return '<svg viewBox="0 0 140 64" aria-hidden="true">'
      + '<defs><linearGradient id="v4boat" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#9a6a45"/><stop offset=".5" stop-color="#6e4529"/><stop offset="1" stop-color="#3a2214"/></linearGradient>'
      + '<linearGradient id="v4boatIn" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#c9a074"/><stop offset="1" stop-color="#7a5233"/></linearGradient></defs>'
      + '<ellipse cx="70" cy="55" rx="56" ry="6" fill="rgba(8,20,22,.35)"/>'
      + '<path d="M8 36 Q70 62 132 36 L120 30 Q70 42 20 30 Z" fill="url(#v4boat)"/>'
      + '<path d="M20 30 Q70 42 120 30 L114 24 Q70 32 26 24 Z" fill="url(#v4boatIn)"/>'
      + '<path d="M14 35 Q70 52 126 35" fill="none" stroke="rgba(255,235,200,.32)" stroke-width="1.3"/>'
      + '<path d="M30 30 L34 34 M50 34 L52 38 M70 36 L70 41 M90 34 L88 38 M110 30 L106 34" stroke="rgba(40,22,10,.45)" stroke-width="1.1"/>'
      + '<path d="M114 12 L42 47" stroke="#8a6a48" stroke-width="3" stroke-linecap="round"/>'
      + '<ellipse cx="114" cy="12" rx="7" ry="3" fill="#a17c56" transform="rotate(-25 114 12)"/>'
      + '</svg>';
  }
  function svgReeds(dark) {
    const id = dark ? 'v4reedD' : 'v4reedG';
    const c1 = dark ? '#1a1016' : '#3d5a2c', c2 = dark ? '#33202a' : '#8fa85a';
    const head = dark ? '#120a0e' : '#6b4a2c';
    return '<svg viewBox="0 0 120 160" preserveAspectRatio="none" aria-hidden="true">'
      + '<defs><linearGradient id="' + id + '" x1="0" y1="1" x2="0" y2="0"><stop stop-color="' + c1 + '"/><stop offset="1" stop-color="' + c2 + '"/></linearGradient></defs>'
      + '<g fill="none" stroke="url(#' + id + ')" stroke-linecap="round">'
      + '<path d="M18 160 C14 118 24 84 12 40" stroke-width="3"/><path d="M34 160 C32 110 46 78 40 20" stroke-width="3.4"/>'
      + '<path d="M52 160 C52 120 62 92 70 54" stroke-width="2.8"/><path d="M70 160 C66 128 82 100 92 70" stroke-width="3"/>'
      + '<path d="M88 160 C88 132 100 112 112 88" stroke-width="2.4"/>'
      + '<path d="M8 160 C4 136 10 120 2 104 M44 160 C42 140 54 128 50 112 M78 160 C76 144 90 134 86 120" stroke-width="2"/></g>'
      + '<g fill="' + head + '"><rect x="34" y="12" width="10" height="30" rx="5" transform="rotate(4 39 27)"/><rect x="10" y="34" width="9" height="26" rx="4.5" transform="rotate(-6 14 47)"/><rect x="66" y="48" width="8" height="24" rx="4" transform="rotate(8 70 60)"/></g>'
      + '</svg>';
  }
  function svgFerns() {
    let s = '<svg viewBox="0 0 150 140" aria-hidden="true"><defs><linearGradient id="v4fern" x1="0" y1="1" x2="0" y2="0"><stop stop-color="#2f4a22"/><stop offset="1" stop-color="#7fa24e"/></linearGradient></defs><g fill="none" stroke="url(#v4fern)" stroke-linecap="round">';
    const arcs = ['M78 140 C78 100 64 70 30 46', 'M78 140 C80 96 92 62 122 36', 'M76 140 C72 108 50 88 18 78', 'M80 140 C88 106 104 86 134 72', 'M78 140 C76 100 74 66 70 22'];
    for (const d of arcs) s += '<path d="' + d + '" stroke-width="2.6"/>';
    s += '</g><g fill="#6f9346">';
    const leaves = [[70,112,-55],[66,98,-60],[58,84,-65],[48,70,-70],[38,58,-75],[86,110,55],[90,95,55],[98,80,50],[108,66,42],[118,54,35],[60,110,-30],[46,98,-25],[32,88,-20],[88,112,30],[102,100,25],[116,88,20],[72,94,0],[72,76,0],[71,58,0],[70,40,0]];
    for (const [x, y, r] of leaves) s += '<ellipse cx="' + x + '" cy="' + y + '" rx="9" ry="3.2" transform="rotate(' + r + ' ' + x + ' ' + y + ')"/>';
    return s + '</g></svg>';
  }
  function svgMist() {
    return '<svg viewBox="0 0 330 112" aria-hidden="true">'
      + '<defs><filter id="v4mistB" x="-30%" y="-60%" width="160%" height="220%"><feGaussianBlur stdDeviation="13"/></filter>'
      + '<linearGradient id="v4mistG" x1="0" y1="0" x2="0" y2="1"><stop stop-color="#f4f8fb" stop-opacity=".86"/><stop offset="1" stop-color="#c9d3dc" stop-opacity=".36"/></linearGradient></defs>'
      + '<g filter="url(#v4mistB)" fill="url(#v4mistG)"><ellipse cx="96" cy="62" rx="88" ry="26"/><ellipse cx="180" cy="50" rx="98" ry="30"/><ellipse cx="256" cy="66" rx="70" ry="22"/><ellipse cx="150" cy="74" rx="120" ry="20" opacity=".7"/></g>'
      + '</svg>';
  }
  function artHtml(def) {
    switch (def.art) {
      case 'cat': return '<img class="cat-img" alt="" draggable="false" src="' + assetUrl('objects', 'cat') + '"><canvas class="cat-gl" width="600" height="300" aria-hidden="true"></canvas>';
      case 'curtain': return svgCurtain();
      case 'memo': return svgMemo();
      case 'cup': return svgCup();
      case 'turntable': return svgTurntable();
      case 'boat': return svgBoat();
      case 'reeds': return svgReeds(false);
      case 'reeds-dark': return svgReeds(true);
      case 'ferns': return svgFerns();
      case 'mist': return svgMist();
      case 'hotspot': return '';
    }
    if (def.art && def.art.indexOf('obj:') === 0) return '<img class="art-img" alt="" draggable="false" src="' + assetUrl('objects', def.art.slice(4)) + '">';
    return '';
  }
  function drawObjectDebug() {
    if (!debugOn) return;
    if (!debugCv) {
      debugCv = document.createElement('canvas'); debugCv.id = 'debug-canvas'; debugCv.width = W; debugCv.height = H;
      debugCv.style.cssText = 'position:absolute;inset:0;width:1600px;height:900px;z-index:38;pointer-events:none';
      stage.insertBefore(debugCv, $('flow'));
    }
    const c = debugCv.getContext('2d'); c.clearRect(0, 0, W, H); c.font = '12px Consolas, monospace'; c.textBaseline = 'alphabetic';
    const surf = SURFACES[sceneKey] || {};
    for (const [id, sf] of Object.entries(surf)) {
      const x = sf.anchor.x * W, y = sf.anchor.y * H;
      c.strokeStyle = 'rgba(90,220,255,.92)'; c.lineWidth = 1.4; c.beginPath(); c.moveTo(x - 12, y); c.lineTo(x + 12, y); c.moveTo(x, y - 12); c.lineTo(x, y + 12); c.stroke();
      const t = 'surface ' + id; const tw = c.measureText(t).width;
      c.fillStyle = 'rgba(6,14,22,.78)'; c.fillRect(x + 14, y - 14, tw + 10, 18); c.fillStyle = '#9fe8ff'; c.fillText(t, x + 19, y - 1);
    }
    for (const def of activeObjects) {
      const h = def.hitArea;
      c.strokeStyle = 'rgba(255,214,120,.95)'; c.lineWidth = 1.6; c.setLineDash([5, 4]);
      if (h && h.type === 'ellipse') { c.beginPath(); c.ellipse(h.cx * W, h.cy * H, h.rx * W, h.ry * H, 0, 0, Math.PI * 2); c.stroke(); }
      else if (h && h.type === 'rect') { c.strokeRect(h.x * W, h.y * H, h.w * W, h.h * H); }
      c.setLineDash([]);
      const ax = def.anchor.x * W, ay = def.anchor.y * H;
      c.fillStyle = '#ffd36e'; c.beginPath(); c.arc(ax, ay, 4.5, 0, Math.PI * 2); c.fill(); c.strokeStyle = '#2b1c0a'; c.lineWidth = 1; c.stroke();
      const label = def.id + '  z' + def.zIndex + '  anchor(' + def.anchor.x.toFixed(3) + ',' + def.anchor.y.toFixed(3) + ')  ' + def.surfaceId;
      const tw = c.measureText(label).width + 10; let lx = ax + 10, ly = ay - 12;
      if (lx + tw > W) lx = ax - tw - 10; if (ly < 24) ly = ay + 16;
      c.fillStyle = 'rgba(10,12,10,.8)'; c.fillRect(lx, ly - 13, tw, 18); c.fillStyle = '#ffe3a3'; c.fillText(label, lx + 5, ly);
    }
    const manifest = MANIFESTS[sceneKey];
    if (manifest) {
      const rect = (region, stroke, label) => {
        if (!region) return;
        c.save(); c.strokeStyle = stroke; c.lineWidth = 1.8; c.setLineDash([8, 5]);
        c.strokeRect(region.x * W, region.y * H, region.w * W, region.h * H);
        c.setLineDash([]); c.font = 'bold 12px Consolas, monospace';
        const tw = c.measureText(label).width + 10;
        c.fillStyle = 'rgba(6,14,22,.78)'; c.fillRect(region.x * W + 4, region.y * H + 4, tw, 17);
        c.fillStyle = stroke; c.fillText(label, region.x * W + 9, region.y * H + 17);
        c.restore();
      };
      rect(manifest.characterSafeRegion, 'rgba(130,255,170,.95)', 'characterSafeRegion');
      const sub = manifest.subtitleRegion;
      if (sub) rect({ x: sub.x - sub.w / 2, y: sub.y, w: sub.w, h: sub.h }, 'rgba(140,220,255,.95)', 'subtitleRegion');
      const dock = manifest.dockRegion;
      if (dock) rect({ x: dock.x - dock.w / 2, y: dock.y, w: dock.w, h: dock.h }, 'rgba(200,200,210,.75)', 'dockRegion');
      const surf = manifest.deskSurface;
      if (surf) rect({ x: surf.x, y: surf.y, w: surf.w, h: surf.h }, 'rgba(255,180,110,.95)', 'deskSurface');
      c.fillStyle = 'rgba(255,230,180,.9)'; c.font = '11px Consolas, monospace';
      c.fillText('occlusion: ' + manifest.occlusionOrder.join(' → '), 18, 22);
    }
    const hot = lampHot();
    if (hot) { c.strokeStyle = 'rgba(255,120,90,.9)'; c.setLineDash([4, 4]); c.beginPath(); c.arc(hot.x, hot.y, hot.r, 0, Math.PI * 2); c.stroke(); c.setLineDash([]); }
  }
  function anchorOffset(def) {
    const mode = def.anchorMode || 'bottom';
    if (mode === 'center') return [def.size.w / 2, def.size.h / 2];
    if (mode === 'top') return [def.size.w / 2, 0];
    return [def.size.w / 2, def.size.h];
  }
  function pointInObject(def, nx, ny) {
    const h = def.hitArea; if (!h) return false;
    if (h.type === 'ellipse') { const dx = (nx - h.cx) / h.rx, dy = (ny - h.cy) / h.ry; return dx * dx + dy * dy <= 1; }
    if (h.type === 'rect') return nx >= h.x && nx <= h.x + h.w && ny >= h.y && ny <= h.y + h.h;
    return false;
  }
  function hitTest(nx, ny) {
    const list = activeObjects.slice().sort((a, b) => (b.zIndex || 0) - (a.zIndex || 0));
    for (const def of list) { if (def.interactive !== false && pointInObject(def, nx, ny)) return def.id; }
    const h = lampHot();
    if (h && Math.hypot(nx * W - h.x, ny * H - h.y) <= h.r) return h.name;
    return null;
  }
  function buildObjectLayer(key) {
    if (catMotion) { try { catMotion.stop(); } catch (e) {} catMotion = null; }
    hideNote(); objLayer.innerHTML = ''; activeObjects = []; objectEls = new Map();
    const list = (OBJ_MANIFEST[key] || []).slice().sort((a, b) => (a.zIndex || 0) - (b.zIndex || 0));
    for (const def of list) {
      const el = document.createElement(def.interactive === false ? 'div' : 'button');
      if (def.interactive !== false) {
        el.type = 'button'; el.title = def.label || '';
        el.setAttribute('aria-label', def.aria || def.label || '');
        if (def.click === 'toggle-lamp' || def.click === 'toggle-record') el.setAttribute('aria-pressed', 'false');
      }
      el.className = 'life-object' + (def.interactive === false ? ' prop' : '');
      el.dataset.id = def.id;
      const [ox, oy] = anchorOffset(def);
      el.style.left = (def.anchor.x * W - ox) + 'px';
      el.style.top = (def.anchor.y * H - oy) + 'px';
      el.style.width = def.size.w + 'px';
      el.style.height = def.size.h + 'px';
      el.style.zIndex = String(def.zIndex || 1);
      el.style.setProperty('--par-x', ((def.parallax && def.parallax.x) || 2) + 'px');
      el.style.setProperty('--par-y', ((def.parallax && def.parallax.y) || 1) + 'px');
      el.style.setProperty('--glow', def.edgeGlow || '255,214,150');
      el.innerHTML = '<span class="obj-par"><span class="obj-art art-' + String(def.art || 'img').replace(':', '-') + '">' + artHtml(def) + '</span><span class="obj-halo" aria-hidden="true"></span><span class="obj-glow" aria-hidden="true"></span></span>' + (def.art === 'cup' ? svgSteam() : '');
      if (def.interactive !== false) {
        el.addEventListener('pointerdown', (e) => e.stopPropagation());
        el.addEventListener('click', (e) => { e.stopPropagation(); activateObject(def, el); });
        el.addEventListener('pointerenter', () => { el.classList.add('is-hover'); if (window.__psycheSceneLife) window.__psycheSceneLife.objectHover(def); if (def.id === 'room.cat' && catMotion) catMotion.hover(true); });
        el.addEventListener('pointerleave', () => { el.classList.remove('is-hover'); if (def.id === 'room.cat' && catMotion) catMotion.hover(false); });
        el.addEventListener('focus', () => { el.classList.add('is-hover'); if (window.__psycheSceneLife) window.__psycheSceneLife.objectHover(def); if (def.id === 'room.cat' && catMotion) catMotion.hover(true); });
        el.addEventListener('blur', () => { el.classList.remove('is-hover'); if (def.id === 'room.cat' && catMotion) catMotion.hover(false); });
        if (discovered.has(def.discoveryKey)) el.classList.add('discovered');
      }
      objLayer.appendChild(el); activeObjects.push(def); objectEls.set(def.id, el);
    }
    if (key === 'room') initRoomObjects();
    drawObjectDebug();
    if (hudShown()) updatePerfHud();
  }
  function activateObject(def, el) {
    lastObjectId = def.id;
    switch (def.click) {
      case 'toggle-lamp': {
        lampOn = !lampOn; stage.classList.toggle('lit', lampOn);
        el.classList.toggle('on', lampOn); el.setAttribute('aria-pressed', String(lampOn));
        break;
      }
      case 'steam-boost': {
        el.classList.add('is-boost'); clearTimeout(el._boost);
        el._boost = setTimeout(() => el.classList.remove('is-boost'), 4600);
        break;
      }
      case 'toggle-record': {
        const on = !el.classList.contains('playing');
        el.classList.toggle('playing', on); el.setAttribute('aria-pressed', String(on));
        break;
      }
      case 'note': toggleNote(el); break;
      case 'breeze': case 'breeze-mist': {
        breezeEl(el);
        if (def.id === 'hills.cloud') hillCarStart = hillCarStart; // no-op keep
        pulseEl(el);
        break;
      }
      case 'stretch': {
        if (catMotion) catMotion.click();
        el.classList.remove('is-petted'); void el.offsetWidth; el.classList.add('is-petted');
        setTimeout(() => el.classList.remove('is-petted'), 1400);
        break;
      }
      case 'boat': {
        const c = objCenter(def); boatWakeUntil = nowMs + 4200;
        ripples.push({ x: c.x + 12, y: c.y + 24, start: nowMs, life: 2200 }, { x: c.x - 16, y: c.y + 30, start: nowMs + 200, life: 2000 });
        pulseEl(el, 1400); break;
      }
      case 'gulls': {
        gullScatterUntil = nowMs + 2800;
        spawnBirdsFrom(.86 * W, .69 * H, 6, -46, -44);
        pulseEl(el); break;
      }
      case 'leaf-swirl': {
        leafBursts.push({ x: .14 * W, y: .72 * H, start: nowMs }); pulseEl(el); break;
      }
      case 'dew': {
        dewGlowUntil = nowMs + 3000;
        ripples.push({ x: .215 * W, y: .44 * H + 70, start: nowMs, life: 1300, cool: true });
        pulseEl(el); break;
      }
      case 'tree-birds': {
        if (def.id === 'sunset.trees') spawnBirdsFrom(.20 * W, .80 * H, 6, -64, -44);
        else spawnBirdsFrom(.16 * W, .56 * H, 5, 66, -46);
        pulseEl(el); break;
      }
      case 'fireflies': { nightGlowUntil = nowMs + 5600; pulseEl(el); break; }
      case 'city-windows': case 'sign': {
        const on = !el.classList.contains('on'); el.classList.toggle('on', on); el.setAttribute('aria-pressed', String(on));
        pulseEl(el); break;
      }
      case 'taxi': {
        const cyc = 23, cur = ((nowMs / 1000) + taxiTimeOffset) % cyc;
        taxiTimeOffset = ((cyc - cur) % cyc) + 0.02;
        pulseEl(el); break;
      }
      case 'glass-ripple': {
        const c = objCenter(def);
        ripples.push({ x: c.x + rand(-40, 40), y: c.y + rand(-50, 50), start: nowMs, life: 1700, cool: true });
        pulseEl(el); break;
      }
      case 'bokeh': { bokehBoostUntil = nowMs + 4200; pulseEl(el); break; }
      case 'umbrella': {
        ripples.push({ x: .10 * W, y: .52 * H, start: nowMs, life: 1300, cool: true });
        pulseEl(el); break;
      }
      case 'puddle': {
        ripples.push({ x: .18 * W + rand(-20, 20), y: .78 * H + rand(-8, 8), start: nowMs, life: 1900, cool: true }, { x: .18 * W + rand(-40, 40), y: .78 * H + rand(-10, 10), start: nowMs + 200, life: 1700, cool: true });
        pulseEl(el); break;
      }
      case 'breath': { snowBreathUntil = nowMs + 3600; pulseEl(el); break; }
      case 'frost': {
        lampOn = true; stage.classList.add('lit');
        const c = objCenter(def); burst(c.x, c.y, 34); pulseEl(el); break;
      }
      case 'hill-car': { hillCarStart = nowMs; pulseEl(el); break; }
      case 'meteor': { spawnMeteor(); spawnMeteor(); pulseEl(el); break; }
    }
    if (window.__psycheSceneLife) { try { window.__psycheSceneLife.objectClick(def, el); } catch (e) {} }
    window.__psycheTelemetry?.log('object', 'click', { scene: sceneKey, id: def.id, click: def.click || '', discovered: !!def.discoveryKey });
    if (def.discoveryKey) {
      discoverOnce(def.discoveryKey, def.toast && def.toast.title, def.toast && def.toast.body);
      if (discovered.has(def.discoveryKey)) el.classList.add('discovered');
    }
  }
  function syncDiscoveredUI() {
    for (const def of activeObjects) { const el = objectEls.get(def.id); if (el && def.discoveryKey && discovered.has(def.discoveryKey)) el.classList.add('discovered'); }
    if (!$('profile-window').hidden) renderProfile();
  }
  function toggleNote(el) {
    const show = noteCard.hidden;
    if (!show) { hideNote(); el.setAttribute('aria-expanded', 'false'); return; }
    noteCard.innerHTML = '今天也慢慢来。<br>光会落在该落的地方。<small>—— 写给自己</small>';
    noteCard.hidden = false; el.setAttribute('aria-expanded', 'true');
    clearTimeout(noteTimer); noteTimer = setTimeout(() => { hideNote(); const b = objectEls.get('room.memo'); if (b) b.setAttribute('aria-expanded', 'false'); }, 6500);
  }
  function hideNote() {
    if (!noteCard) return;
    noteCard.hidden = true; clearTimeout(noteTimer);
    const b = objectEls.get('room.memo'); if (b) b.setAttribute('aria-expanded', 'false');
  }
  // ------------------------------------------------------------ central desk layer (SceneManifest)
  function syncSceneSpatial(key) {
    const manifest = MANIFESTS[key];
    const desk = $('desk-layer');
    const hasDesk = !!(manifest && manifest.deskSurface);
    if (desk) desk.hidden = !hasDesk;
    stage.dataset.desk = hasDesk ? 'on' : 'off';
    if (manifest && manifest.characterSafeRegion) {
      const safe = manifest.characterSafeRegion;
      avatarWrap.style.setProperty('--safe-x', safe.x.toFixed(3));
      avatarWrap.style.setProperty('--safe-y', safe.y.toFixed(3));
      avatarWrap.style.setProperty('--safe-w', safe.w.toFixed(3));
      avatarWrap.style.setProperty('--safe-h', safe.h.toFixed(3));
    }
  }
  const DESK_DEFS = {
    memo: { id: 'desk.memo', scene: 'desk', interactive: true, label: '桌面便签', anchor: { x: .351, y: .707 }, surfaceId: 'desk-surface' },
    tea: { id: 'desk.tea', scene: 'desk', interactive: true, label: '桌上的茶杯', anchor: { x: .426, y: .713 }, surfaceId: 'desk-surface' },
    record: { id: 'desk.record', scene: 'desk', interactive: true, label: '桌上的唱片机', anchor: { x: .537, y: .668 }, surfaceId: 'desk-surface' },
    envelope: { id: 'desk.envelope', scene: 'desk', interactive: true, label: '封好的回信', anchor: { x: .648, y: .713 }, surfaceId: 'desk-surface' },
  };
  let memoDialog = null;
  function openMemoDialog() {
    if (!memoDialog) {
      memoDialog = document.createElement('dialog');
      memoDialog.id = 'memo-dialog';
      memoDialog.setAttribute('aria-labelledby', 'memo-title');
      memoDialog.innerHTML = '<form method="dialog" autocomplete="off"><h3 id="memo-title">给自己留句话</h3>'
        + '<textarea maxlength="80" rows="2" placeholder="写一件想记住的小事…" aria-label="便签内容"></textarea>'
        + '<label><input type="checkbox"> 写进结束时的回信</label>'
        + '<small>仅本次页面可见，不发送给数字人；结束时随回信一起收好。</small>'
        + '<div class="memo-row"><button type="button" data-memo-clear>清空</button><button type="button" data-memo-cancel>取消</button><button type="submit" class="primary">放回桌上</button></div></form>';
      document.body.append(memoDialog);
      const form = memoDialog.querySelector('form');
      const field = memoDialog.querySelector('textarea');
      const check = memoDialog.querySelector('input[type="checkbox"]');
      const close = () => { if (memoDialog.open) memoDialog.close(); };
      memoDialog.querySelector('[data-memo-cancel]').onclick = close;
      memoDialog.querySelector('[data-memo-clear]').onclick = () => { field.value = ''; check.checked = false; field.focus(); };
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const text = field.value.trim();
        window.__psycheSceneLife?.setNote(text, check.checked);
        const memoBtn = objectEls.get('desk.memo') || document.querySelector('#desk-layer [data-desk="memo"]');
        if (memoBtn) memoBtn.classList.toggle('has-note', !!text);
        const envBtn = document.querySelector('#desk-layer [data-desk="envelope"]');
        if (envBtn) envBtn.classList.toggle('has-letter', !!text);
        close();
        showToast({ title: text ? '便签已放好' : '便签已清空', body: text ? (check.checked ? '这段话会写进结束时的回信。' : '便签留在桌上的原处。') : '桌面又恢复干净了。' });
        window.__psycheTelemetry?.log('object', 'memo-saved', { scene: sceneKey, chars: text.length, include: check.checked });
      });
      memoDialog.addEventListener('click', (e) => { if (e.target === memoDialog) close(); });
    }
    const flags = (window.__psycheSceneLife && window.__psycheSceneLife.state ? window.__psycheSceneLife.state().flags : {}) || {};
    const field = memoDialog.querySelector('textarea');
    const check = memoDialog.querySelector('input[type="checkbox"]');
    field.value = flags.note || '';
    check.checked = !!flags.includeNote;
    memoDialog.showModal();
    field.focus();
  }
  function activateDesk(key, btn, def) {
    lastObjectId = def.id;
    if (key === 'memo') {
      openMemoDialog();
      window.__psycheTelemetry?.log('object', 'click', { scene: sceneKey, id: def.id, click: 'desk.memo' });
      return;
    }
    if (key === 'tea') {
      btn.classList.remove('is-hot'); void btn.offsetWidth; btn.classList.add('is-hot');
      clearTimeout(btn._heat);
      btn._heat = setTimeout(() => btn.classList.remove('is-hot'), 4600);
    } else if (key === 'record') {
      const on = !btn.classList.contains('playing');
      btn.classList.toggle('playing', on);
      btn.setAttribute('aria-pressed', String(on));
    } else if (key === 'envelope') {
      btn.classList.add('has-letter');
    }
    if (window.__psycheSceneLife) {
      try { window.__psycheSceneLife.objectClick(def, btn); } catch (e) {}
    }
    window.__psycheTelemetry?.log('object', 'click', { scene: sceneKey, id: def.id, click: 'desk.' + key });
    if (key === 'envelope') {
      setTimeout(() => { try { window.__psycheSceneLife?.previewLetter?.(); } catch (e) {} }, 90);
    }
  }
  function initDeskLayer() {
    const layer = $('desk-layer');
    if (!layer) return;
    layer.querySelectorAll('.desk-item').forEach((btn) => {
      const key = btn.dataset.desk;
      const def = DESK_DEFS[key];
      if (!def) return;
      btn.addEventListener('pointerdown', (e) => e.stopPropagation());
      btn.addEventListener('click', (e) => { e.stopPropagation(); activateDesk(key, btn, def); });
    });
  }
  function initRoomObjects() {
    const catEl = objectEls.get('room.cat');
    if (!catEl) return;
    const img = catEl.querySelector('.cat-img');
    const boot = () => {
      if (sceneKey !== 'room' || reduced.matches) { catEl.classList.add('cat-static'); return; }
      let m = null;
      try { m = startCatMotion(catEl, img); } catch (e) { m = null; }
      if (m) catMotion = m; else catEl.classList.add('cat-static');
    };
    if (img.decode) img.decode().then(boot, boot); else img.onload = boot;
  }
  // WebGL warp adapted from web/avatar-preview/kitten.mjs: breath, ear turns, head lift, tail
  function startCatMotion(el, img) {
    const cv = el.querySelector('.cat-gl'); if (!cv) return null;
    const gl = cv.getContext('webgl', { alpha: true, premultipliedAlpha: true, antialias: true });
    if (!gl) return null;
    const program = gl.createProgram();
    function shader(type, code) {
      const sh = gl.createShader(type); gl.shaderSource(sh, code); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(sh));
      gl.attachShader(program, sh);
    }
    shader(gl.VERTEX_SHADER, 'attribute vec2 a; varying vec2 uv; uniform vec4 pose; uniform float tail;\n'
      + 'mat2 rotate(float t){return mat2(cos(t),sin(t),-sin(t),cos(t));}\n'
      + 'float soft(vec2 v){return 1.-smoothstep(0.,1.,dot(v,v));}\n'
      + 'void main(){ uv=a; vec2 p=a*vec2(2.,1.);\n'
      + ' float rib=soft((p-vec2(.63,.25))/vec2(.72,.63)); float z=sqrt(max(0.,rib));\n'
      + ' p.y-=.032*pose.x*rib; p.x-=.009*pose.x*rib;\n'
      + ' vec2 ear=p-vec2(1.32,.40); float w=smoothstep(.0,.22,-ear.y)*(1.-smoothstep(.13,.28,abs(ear.x)));\n'
      + ' p+=w*(rotate(-.29*pose.y)*ear-ear);\n'
      + ' vec2 farEar=p-vec2(1.76,.52); w=smoothstep(.0,.17,-farEar.y)*smoothstep(1.63,1.88,p.x);\n'
      + ' p+=w*(rotate(.24*pose.z)*farEar-farEar);\n'
      + ' float head=smoothstep(.89,1.32,p.x)*(1.-smoothstep(.67,.88,p.y)); vec2 neck=p-vec2(1.16,.69);\n'
      + ' p+=head*(rotate(-.080*pose.w)*neck-neck+vec2(-.025,-.012)*pose.w);\n'
      + ' float tip=soft((p-vec2(1.05,.84))/vec2(.5,.16)); p+=vec2(.022,-.033)*tail*tip;\n'
      + ' vec2 position=(p-vec2(1.,.5))*(1.+.008*z*pose.x); gl_Position=vec4(position*vec2(1.,-2.),0.,1.); }');
    shader(gl.FRAGMENT_SHADER, 'precision mediump float; varying vec2 uv; uniform sampler2D coat;\nvoid main(){gl_FragColor=texture2D(coat,uv);}');
    gl.linkProgram(program); if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error('cat link');
    gl.useProgram(program);
    const verts = [];
    for (let j = 0; j < 48; j++) {
      if (j) verts.push(1, j / 48, 0, j / 48);
      for (let i = 0; i <= 96; i++) verts.push(i / 96, j / 48, i / 96, (j + 1) / 48);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(verts), gl.STATIC_DRAW);
    const a = gl.getAttribLocation(program, 'a');
    gl.enableVertexAttribArray(a); gl.vertexAttribPointer(a, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    for (const d of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, d, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    const pose = gl.getUniformLocation(program, 'pose'), tail = gl.getUniformLocation(program, 'tail');
    let touched = -10000, hoverAt = -10000, frame = 0, last = -100, ready = false, stopped = false;
    const beat = (x, w) => Math.exp(-(x * x) / (w * w));
    function loop(t) {
      if (stopped || document.hidden || sceneKey !== 'room' || reduced.matches) { frame = 0; return; }
      frame = requestAnimationFrame(loop);
      if (t - last < 30) return; last = t;
      const now = performance.now(), u = (now - touched) / 1000, hu = (now - hoverAt) / 1000, clock = t / 1000;
      const phase = (clock + .14 * Math.sin(clock * 1.3)) % 3.5 / 3.5;
      const breath = .5 - .5 * Math.cos(Math.PI * Math.min(2, phase < .4 ? phase / .4 : 1 + (phase - .4) / .56));
      const twitch = beat(clock % 8.7 - 2.4, .104) + .4 * beat(clock % 8.7 - 2.71, .085);
      const near = Math.min(1, twitch + .95 * beat(u - .23, .094) + .53 * beat(u - .5, .088) + .85 * beat(hu - .2, .12));
      const far = Math.min(1, .83 * beat(u - .39, .108) + .76 * beat(clock % 11.4 - 5.1, .13) + .6 * beat(hu - .28, .14));
      const lift = beat(u - .84, u < .84 ? .34 : .56);
      gl.uniform4f(pose, breath, near, far, lift);
      gl.uniform1f(tail, .6 * beat(clock % 13 - 7, .36) + beat(u - 1.31, .28));
      gl.clear(gl.COLOR_BUFFER_BIT); gl.drawArrays(gl.TRIANGLE_STRIP, 0, verts.length / 2);
    }
    function start() { if (stopped || !ready || frame || document.hidden || sceneKey !== 'room' || reduced.matches) return; last = -100; frame = requestAnimationFrame(loop); }
    img.decode().then(() => {
      if (stopped) return;
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      img.style.opacity = '0'; cv.classList.add('on'); ready = true; start();
    }).catch(() => { el.classList.add('cat-static'); });
    cv.addEventListener('webglcontextlost', () => { ready = false; cancelAnimationFrame(frame); frame = 0; img.style.opacity = '1'; cv.classList.remove('on'); el.classList.add('cat-static'); });
    return {
      click() { touched = performance.now(); start(); },
      hover(on) { hoverAt = on ? performance.now() : -10000; },
      pause() { cancelAnimationFrame(frame); frame = 0; },
      resume() { start(); },
      stop() { stopped = true; cancelAnimationFrame(frame); frame = 0; }
    };
  }
  function refreshDiscovery() { persistDiscoveries(); syncDiscoveredUI(); if (!$('profile-window').hidden) renderProfile(); }

  // =====================================================================
  // v4 — top menu popovers, draggable Liquid Glass windows, settings
  // =====================================================================
  const bgPop = $('bg-popover'), voicePop = $('voice-popover'), endPop = $('end-popover');
  const historyPop = $('history-popover');
  const settingsWin = $('settings-window'), profileWin = $('profile-window');
  const winState = store.get(WIN_KEY, {});
  const escapeHtml = (value) => String(value == null ? '' : value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const popovers = () => [bgPop, voicePop, endPop, historyPop].filter(Boolean);
  const layerStack = [];
  let layerZ = 66;
  function pushLayer(el) {
    if (!el) return;
    const index = layerStack.indexOf(el);
    if (index >= 0) layerStack.splice(index, 1);
    layerStack.push(el);
    layerZ = Math.min(120, Math.max(layerZ + 1, 67));
    try { el.style.zIndex = String(layerZ); } catch (e) {}
  }
  function dropLayer(el) {
    const index = layerStack.indexOf(el);
    if (index >= 0) layerStack.splice(index, 1);
  }
  function topLayer() {
    while (layerStack.length) {
      const el = layerStack[layerStack.length - 1];
      if (el && el.isConnected && !el.hidden) return el;
      layerStack.pop();
    }
    return null;
  }
  function closeLayer(el) {
    if (!el) return false;
    if (el.id === 'settings-window') { closeWindow(el); return true; }
    if (el.id === 'profile-window') { closeWindow(el); return true; }
    if (el.id === 'device-help') {
      if (typeof window.__psycheCloseDeviceHelp === 'function') { window.__psycheCloseDeviceHelp(); return true; }
      const trigger = el.__trigger || null; el.hidden = true; el.__trigger = null; dropLayer(el); restoreFocus(trigger); return true;
    }
    if (el.id === 'role-popover') {
      if (typeof window.__psycheCloseRolePopover === 'function') { window.__psycheCloseRolePopover(); return true; }
      el.hidden = true; dropLayer(el); return true;
    }
    if (el.id === 'mode-popover') {
      if (typeof window.__psycheCloseModePopover === 'function') { window.__psycheCloseModePopover(); return true; }
      el.hidden = true; dropLayer(el); return true;
    }
    if (popovers().includes(el)) {
      const trigger = el.__trigger || null;
      if (el === voicePop) stopVoicePreview('panel-close');
      el.hidden = true; el.__trigger = null; dropLayer(el); restoreFocus(trigger); return true;
    }
    el.hidden = true; dropLayer(el); return true;
  }
  window.__psycheLayerOpened = pushLayer;
  window.__psycheLayerClosed = dropLayer;
  function hidePopovers(except) {
    for (const p of popovers()) {
      if (p === except) continue;
      const wasOpen = p && !p.hidden;
      if (p === voicePop && wasOpen) stopVoicePreview('panel-close');
      if (p) { p.hidden = true; dropLayer(p); }
      if (wasOpen && p.__trigger) { restoreFocus(p.__trigger); p.__trigger = null; }
    }
    const help = document.getElementById('device-help');
    if (help && !help.hidden) {
      const trigger = help.__trigger || null;
      help.hidden = true; help.__trigger = null; dropLayer(help); restoreFocus(trigger);
    }
  }
  function restoreFocus(trigger) {
    if (!trigger || typeof trigger.focus !== 'function') return;
    try { if (!trigger.isConnected) return; trigger.focus({ preventScroll: true }); } catch (e) {}
  }
  function togglePopover(pop) {
    const show = pop.hidden;
    if (!show) {
      const trigger = pop.__trigger || null;
      if (pop === voicePop) stopVoicePreview('panel-close');
      hidePopovers(pop); pop.hidden = true; dropLayer(pop);
      restoreFocus(trigger);
      return;
    }
    const trigger = document.activeElement;
    hidePopovers(pop); pop.hidden = false; pop.__trigger = trigger; pushLayer(pop);
    if (pop === bgPop) renderBgPopover(); else if (pop === voicePop) renderVoicePopover();
    else if (pop === historyPop) renderHistoryPopover(); else renderEndPopover();
    if (!pop.hasAttribute('tabindex')) pop.setAttribute('tabindex', '-1');
    try { pop.focus({ preventScroll: true }); } catch (e) {}
  }
  function renderHistoryPopover() {
    if (!historyPop) return;
    const items = window.__psycheConversation ? window.__psycheConversation() : null;
    let html = '<h3>对话记录 <span class="sub" style="font-weight:400;margin-left:6px">本次会话</span></h3>';
    if (!Array.isArray(items) || !items.length) {
      html += '<div class="history-empty">' + (window.__psycheConversation
        ? '还没有对话记录，先说一句话吧。'
        : '本地交互原型未连接会话，暂无真实对话记录。') + '</div>';
    } else {
      html += '<div class="history-list">';
      for (const item of items) {
        const user = item.role === 'user';
        // 03.4: attribution is frozen per turn; legacy entries without a
        // snapshot are shown as the neutral "助手", never the current role.
        const speaker = user ? '你' : (item.roleName || '助手');
        const roleAttr = user ? '' : ' data-role-id="' + escapeHtml(item.roleId || '') + '"';
        html += '<div class="history-item ' + (user ? 'user' : 'assistant') + '"' + roleAttr + '><b>' + escapeHtml(speaker) + '</b><p>' + escapeHtml(item.text) + '</p></div>';
      }
      html += '</div>';
    }
    historyPop.innerHTML = html;
  }
  window.__psycheRenderHistory = () => { if (historyPop && !historyPop.hidden) renderHistoryPopover(); };
  function renderBgPopover() {
    let html = '<h3>选择背景 <span class="sub" style="font-weight:400;margin-left:6px">14 个实拍场景 · 当前：' + (SCENE_NAMES[sceneKey] || sceneKey) + '</span></h3><div class="bg-grid">';
    for (const k of keys) {
      const thumb = assetUrl('thumbs', k) || assetUrl('bg', k);
      html += '<button type="button" class="bg-item' + (k === sceneKey ? ' active' : '') + '" data-bg="' + k + '" aria-label="切换到' + (SCENE_NAMES[k] || k) + '"><img src="' + thumb + '" alt="" loading="lazy"><b>' + (SCENE_NAMES[k] || k) + '</b></button>';
    }
    html += '</div><button type="button" class="bg-scenery-btn" id="bg-open-scenery">手动场景 / 当地时间 / 原房间…</button>';
    bgPop.innerHTML = html;
    bgPop.querySelectorAll('[data-bg]').forEach((b) => b.addEventListener('click', () => {
      const k = b.dataset.bg; hidePopovers(); if (k !== sceneKey || window.__psycheBgState?.().loading) setScene(k); else renderBgPopover();
    }));
    bgPop.querySelector('#bg-open-scenery')?.addEventListener('click', () => {
      hidePopovers();
      if (window.__psycheOpenScenery) window.__psycheOpenScenery();
      else if (window.__psycheToast) window.__psycheToast({ title: '场景与环境建议', body: '配景模块尚未加载完成，请稍后重试。' });
    });
  }
  function roleVoiceRule(group) {
    return group === 'male' ? '男角色可选：小奥 / 小林' : group === 'all' ? '该角色可使用全部可用音色' : '女角色可选：小红 / 小卡 / 小优';
  }
  function voiceUnavailableReason(reason) {
    return reason === 'not_deployed' ? '服务端未部署'
      : reason === 'server_unhealthy' ? '语音服务未就绪'
      : reason === 'unavailable' ? '未通过服务端自检' : '当前不可用';
  }
  function voiceList() {
    const id = currentRoleId(), group = roleOf(id).voices;
    if (window.__psycheLiveVoices) return window.__psycheLiveVoices.list(id, group) || [];
    if (group === 'male') return VOICE_CATALOG.male;
    if (group === 'all') return [...VOICE_CATALOG.female, ...VOICE_CATALOG.male];
    return VOICE_CATALOG.female;
  }
  function currentVoice() {
    const list = voiceList(); const v = settings.voice && settings.voice[settings.char];
    if (!list.length) return null;
    const live = window.__psycheLiveVoices;
    if (live) {
      const pref = typeof live.preference === 'function' ? live.preference() : null;
      if (pref && pref.unavailable) return null;
      const cur = typeof live.current === 'function' ? live.current() : null;
      if (list.some((x) => x[0] === cur)) return cur;
      if (pref && pref.ready) return null;
    }
    return list.some((x) => x[0] === v) ? v : list[0][0];
  }
  let previewAudio = null, previewUrl = null, previewController = null, previewGeneration = 0;
  function stopVoicePreview(reason = 'stop') {
    try {
      if (window.__psycheVoicePreview && typeof window.__psycheVoicePreview.stop === 'function') {
        window.__psycheVoicePreview.stop(reason);
      }
    } catch (e) {}
    previewGeneration += 1;
    if (previewController) {
      try { previewController.abort(); } catch (e) {}
      previewController = null;
    }
    if (previewAudio) { try { previewAudio.pause(); } catch (e) {} previewAudio = null; }
    if (previewUrl) { try { URL.revokeObjectURL(previewUrl); } catch (e) {} previewUrl = null; }
  }
  async function playVoicePreview(id, name, button) {
    if (window.__psycheVoicePreview && typeof window.__psycheVoicePreview.play === 'function') {
      try { return await window.__psycheVoicePreview.play(id, name); }
      catch (e) { return { ok: false, stale: false }; }
    }
    const status = voicePop.querySelector('[data-preview-status]');
    stopVoicePreview('superseded');
    if (!window.__psycheLiveVoices) {
      if (status) status.textContent = '试听不可用：未连接后端，本地原型不会伪造播放。';
      return;
    }
    const generation = previewGeneration;
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    previewController = controller;
    if (button) { button.disabled = true; button.textContent = '生成中…'; }
    if (status) status.textContent = '正在调用真实 TTS 生成「' + name + '」试听…';
    try {
      const response = await fetch('/api/voices/' + encodeURIComponent(id) + '/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        signal: controller ? controller.signal : undefined,
      });
      if (generation !== previewGeneration) return;
      if (!response.ok) {
        let message = '当前语音服务暂不可用。';
        try { const data = await response.json(); message = (data.error && data.error.message) || message; } catch (e) {}
        if (status) status.textContent = '试听失败：' + message;
        return;
      }
      const blob = await response.blob();
      if (generation !== previewGeneration) return;
      previewUrl = URL.createObjectURL(blob);
      previewAudio = new Audio(previewUrl);
      await previewAudio.play();
      if (generation !== previewGeneration) {
        try { previewAudio.pause(); } catch (e) {}
        return;
      }
      if (status) status.textContent = '正在试听：' + name + '（真实 TTS）';
      previewAudio.addEventListener('ended', () => { if (generation === previewGeneration && status) status.textContent = '试听结束：' + name; });
    } catch (error) {
      if (generation === previewGeneration && status) {
        status.textContent = error && error.name === 'AbortError'
          ? '试听已取消'
          : '试听失败：浏览器未能播放语音或网络不可用。';
      }
    } finally {
      if (previewController === controller) previewController = null;
      if (button) { button.disabled = false; button.textContent = '试听'; }
    }
  }
  function renderVoicePopover() {
    stopVoicePreview('render');
    const list = voiceList(), cur = currentVoice(), live = window.__psycheLiveVoices;
    const role = roleOf(currentRoleId());
    const hint = live ? '音色来自会话后端 · 真实 TTS' : '原型仅切换选择状态，未接入 TTS 播放';
    let html = '<h3>角色与音色 <span class="sub" style="font-weight:400;margin-left:6px">' + hint + '</span></h3>';
    html += '<div class="voice-current"><span><b>' + role.name + '</b> · ' + role.tag + '</span><button type="button" data-open-role>切换角色</button></div>';
    const rule = roleVoiceRule(role.voices);
    html += '<div class="sub" style="margin-bottom:4px">' + rule + (live ? ' · 只显示后端清单里真实可用的音色' : '') + '</div>';
    const catalog = live && typeof live.catalog === 'function' ? live.catalog(role.voices) : [];
    const unavailable = catalog.filter((entry) => !entry.available && !list.some((x) => x[0] === entry.id));
    const pref = live && typeof live.preference === 'function' ? live.preference() : null;
    const reject = live && typeof live.rejection === 'function' ? live.rejection() : null;
    if (!list.length) {
      html += '<div class="sub" data-voice-note data-voice-state="empty">' + role.name + '暂时只能用文字回复。该角色在当前音色清单中暂无可用音色，不会用其它角色的声音代替。</div>';
    } else if (pref && pref.unavailable) {
      html += '<div class="sub" data-voice-note data-voice-state="stale">上次的音色暂不可用，请重新选择音色；仍可继续文字聊天。</div>';
      html += '<div class="voice-row voice-lines">';
      for (const [id, name] of list) html += '<div class="voice-line"><button type="button" class="voice-item" data-voice="' + id + '" aria-pressed="false">' + name + '</button><button type="button" class="voice-preview" data-preview="' + id + '"' + (live ? '' : ' disabled title="需连接真实后端"') + '>试听</button></div>';
      html += '</div><div class="sub voice-preview-status" data-preview-status role="status"></div>';
    } else {
      html += '<div class="voice-row voice-lines">';
      for (const [id, name] of list) html += '<div class="voice-line"><button type="button" class="voice-item" data-voice="' + id + '" aria-pressed="' + (id === cur) + '">' + name + '</button><button type="button" class="voice-preview" data-preview="' + id + '"' + (live ? '' : ' disabled title="需连接真实后端"') + '>试听</button></div>';
      html += '</div>';
      if (reject) {
        html += '<div class="sub" data-voice-note data-voice-state="rejected">' + escapeHtml(reject.note || '音色未能生效，已恢复上次可用的配置。') + '</div>';
      } else {
        html += '<div class="sub" data-voice-note data-voice-state="ok">当前音色：' + ((list.find((x) => x[0] === cur) || list[0])[1]) + '</div>';
      }
      html += '<div class="sub voice-preview-status" data-preview-status role="status"></div>';
    }
    if (unavailable.length) {
      html += '<div class="voice-row voice-lines voice-unavailable">';
      for (const entry of unavailable) html += '<div class="voice-line"><button type="button" class="voice-item" disabled aria-disabled="true" data-voice-unavailable="' + entry.id + '" title="' + voiceUnavailableReason(entry.reason) + '">' + (entry.name || entry.id) + ' · 不可用</button><span class="sub">' + voiceUnavailableReason(entry.reason) + '</span></div>';
      html += '</div>';
    }
    voicePop.innerHTML = html;
    const openBtn = voicePop.querySelector('[data-open-role]');
    if (openBtn) openBtn.addEventListener('click', () => { stopVoicePreview('role-change'); voicePop.hidden = true; if (window.__psycheOpenRole) window.__psycheOpenRole(); });
    voicePop.querySelectorAll('[data-voice]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.voice;
      // Ask the live bridge first; only persist the explicit choice for a voice
      // that is actually in the current allowed list.  The bridge snapshots the
      // previous stored preference so a server rejection can restore it.
      if (live && live.select) {
        const accepted = live.select(id);
        if (accepted === false) { renderVoicePopover(); return; }
      }
      settings.voice = Object.assign({}, settings.voice, { [settings.char]: id }); store.set(SETTINGS_KEY, settings);
      renderVoicePopover();
    }));
    voicePop.querySelectorAll('[data-preview]').forEach((b) => b.addEventListener('click', () => {
      const id = b.dataset.preview;
      const entry = list.find((x) => x[0] === id);
      playVoicePreview(id, entry ? entry[1] : id, b);
    }));
  }
  function renderEndPopover() {
    endPop.innerHTML = '<h3>结束对话</h3><div style="font-size:12.5px;line-height:1.7;opacity:.9;position:relative">当前是本地交互原型，未连接真实会话，因此不会结束任何会话或上传任何数据。</div><div class="row"><button type="button" data-end-ok>知道了</button></div>';
    endPop.querySelector('[data-end-ok]').addEventListener('click', () => { endPop.hidden = true; });
  }
  function allDiscoverables() {
    const rows = [];
    for (const [scene, list] of Object.entries(OBJ_MANIFEST)) for (const o of list) if (o.interactive !== false && o.discoveryKey) rows.push({ scene, key: o.discoveryKey, label: o.label || o.id });
    for (const [scene, h] of Object.entries(window.SCENE_HOTSPOTS || {})) rows.push({ scene, key: h.discoveryKey, label: h.label });
    return rows;
  }
  function renderProfile() {
    const rows = allDiscoverables(), found = rows.filter((r) => discovered.has(r.key)).length;
    // Keep each id unique: the discovered list is refreshed in place and
    // #profile-letter / #profile-memory are only inserted once as siblings.
    let discoveredHtml = '<div style="margin-bottom:8px">已发现 <b>' + found + '</b> / ' + rows.length + ' 个场景物件</div><div class="disc-list">';
    for (const r of rows) {
      const ok = discovered.has(r.key);
      discoveredHtml += '<div class="disc-row' + (ok ? ' found' : '') + '"><span>' + (SCENE_NAMES[r.scene] || r.scene) + ' · ' + r.label + '</span><em>' + (ok ? '已发现' : '未发现') + '</em></div>';
    }
    discoveredHtml += '</div><div class="sub">发现记录仅保存在本机浏览器（localStorage），重复点击不会重复提示。</div>';
    const existing = profileWin.querySelector('#profile-discovered');
    if (existing) {
      existing.innerHTML = discoveredHtml;
    } else {
      profileWin.innerHTML = '<div class="win-head" data-win-head><b>我的档案</b><button type="button" data-win-pin aria-pressed="false" title="固定位置">钉</button><button type="button" data-win-close title="关闭">×</button></div>'
        + '<div class="win-body"><div id="profile-discovered">' + discoveredHtml + '</div><div id="profile-letter"></div><div id="profile-memory"></div><div id="profile-archives"></div></div>';
      bindWindow(profileWin, 'profile', { x: 1188, y: 126 });
    }
    let letterHost = profileWin.querySelector('#profile-letter');
    if (!letterHost) {
      const bodyEl = profileWin.querySelector('.win-body');
      if (bodyEl) { letterHost = document.createElement('div'); letterHost.id = 'profile-letter'; bodyEl.prepend(letterHost); }
    }
    if (letterHost) {
      const entries = (window.__psycheSceneLife && window.__psycheSceneLife.storedLetterInfo)
        ? window.__psycheSceneLife.storedLetterInfo() : [];
      let html = '';
      for (const entry of entries) {
        html += '<div class="set-row letter-entry" data-letter-entry="' + entry.kind + '"><span>' + entry.label + ' · ' + Number(entry.turns || 0) + ' 次分享</span><span class="letter-actions"><button type="button" data-open-stored-letter="' + entry.kind + '">查看回信</button><button type="button" data-clear-letter="' + entry.kind + '">清除回信</button></span></div>';
      }
      letterHost.innerHTML = html;
      letterHost.querySelectorAll('[data-open-stored-letter]').forEach((btn) => btn.addEventListener('click', () => {
        if (window.__psycheSceneLife) window.__psycheSceneLife.showStoredLetter(btn.dataset.openStoredLetter);
      }));
      letterHost.querySelectorAll('[data-clear-letter]').forEach((btn) => btn.addEventListener('click', () => {
        const kind = btn.dataset.clearLetter;
        const existing = letterHost.querySelector('[data-letter-confirm]');
        if (existing) existing.remove();
        const row = document.createElement('div');
        row.className = 'set-row letter-confirm';
        row.setAttribute('data-letter-confirm', kind);
        row.innerHTML = '<span>确认清除这封回信？只删除本机保存的回信，不影响桌面便签或服务端记忆。</span><span class="letter-actions"><button type="button" data-clear-letter-cancel>取消</button><button type="button" data-clear-letter-confirm="' + kind + '">确认清除</button></span>';
        btn.closest('.letter-entry').after(row);
        row.querySelector('[data-clear-letter-cancel]').addEventListener('click', () => row.remove());
        row.querySelector('[data-clear-letter-confirm]').addEventListener('click', () => {
          let ok = false;
          try { ok = window.__psycheSceneLife?.clearStoredLetter?.(kind) === true; } catch (e) { ok = false; }
          if (!ok) showToast({ title: '清除失败，请重试', body: '本机存储暂不可用，这封回信仍然保留。' });
          renderProfile();
        });
      }));
    }
  }
  function renderSettings() {
    const s = perfSnapshot();
    const range = (key, label, min, max, unit) =>
      '<div class="set-row set-range"><span>' + label + '</span><input type="range" data-setting="' + key + '" data-unit="' + unit + '" min="' + min + '" max="' + max + '" value="' + Number(settings[key] ?? 0) + '" aria-label="' + label + '"><em data-setting-val="' + key + '">' + Number(settings[key] ?? 0) + unit + '</em></div>';
    const toggle = (key, label) =>
      '<div class="set-row"><span>' + label + '</span><button type="button" data-toggle="' + key + '" aria-pressed="' + (!!settings[key]) + '">' + (settings[key] ? '已开启' : '已关闭') + '</button></div>';
    let html = '<div class="win-head" data-win-head><b>设置</b><button type="button" data-win-pin aria-pressed="false" title="固定位置">钉</button><button type="button" data-win-close title="关闭">×</button></div><div class="win-body">';
    html += '<div class="set-section"><b>音量</b>' + toggle('ambientEnabled', '环境声') + toggle('musicEnabled', '背景音乐') + range('masterVolume', '主音量', 0, 100, '%') + range('voiceVolume', '人声音量', 0, 100, '%') + range('ambientVolume', '环境音量', 0, 100, '%') + range('musicVolume', '背景音乐音量', 0, 100, '%') + '</div>';
    html += '<div class="set-section"><b>字幕</b>' + range('subtitleSize', '字幕字号', 22, 48, 'px') + range('subtitleOpacity', '字幕透明度', 40, 100, '%') + '</div>';
    const cw = window.__psycheClockWeather;
    const cwState = cw && cw.state ? cw.state() : null;
    let savedCity = '';
    try { savedCity = localStorage.getItem('psyche-display-city') || ''; } catch (e) {}
    const cityPlaceholder = cwState && cwState.coords ? '当前位置' : '昆明';
    const weatherInfo = cw && cw.info ? cw.info() : '按城市查询实时天气与当地时间 · Open-Meteo';
    html += '<div class="set-section"><b>时间与天气</b>';
    html += '<div class="set-row"><span>显示城市</span><span class="city-edit"><input type="text" id="setting-city" maxlength="12" placeholder="' + escapeHtml(cityPlaceholder) + '" value="' + escapeHtml(savedCity) + '" aria-label="显示城市"><button type="button" data-locate-city>使用当前位置</button></span></div>';
    html += '<div class="sub" data-weather-info role="status">' + escapeHtml(weatherInfo || '按城市查询实时天气与当地时间 · Open-Meteo') + '</div></div>';
    html += '<div class="set-section"><b>交互与设备</b>';
    html += '<div class="set-row"><span>动效</span><span><button type="button" data-motion="full" aria-pressed="' + (settings.motion !== 'reduce') + '">标准</button> <button type="button" data-motion="reduce" aria-pressed="' + (settings.motion === 'reduce') + '">减少</button></span></div>';
    if (uiMode === 'defense') html += '<div class="set-row"><span>性能 HUD（快捷键 P）</span><button type="button" data-hud aria-pressed="' + hudShown() + '">' + (hudShown() ? '已显示' : '隐藏') + '</button></div>';
    const bootFeatures = window.__psycheBootFeatures;
    const cameraSetting = bootFeatures && bootFeatures.vision === false
      ? '<div class="set-row"><span>摄像头视觉开关</span><span class="sub">后端未启用视觉（features.vision=false）</span></div>'
      : toggle('camera', '摄像头视觉开关');
    html += toggle('immersive', '沉浸模式') + toggle('autoListen', '自动监听（播报时静音麦克风，结束后恢复）') + cameraSetting;
    html += '<div class="sub" data-mode-note>' + (settings.autoListen ? '麦克风模式：自动监听' : '麦克风模式：手动') + ' · 当前模式可在麦克风按钮上查看</div>';
    html += '</div>';
    html += '<div class="set-section" data-device-section><b>功能状态</b>';
    const matrix = typeof window.__psycheDeviceStatus === 'function' ? window.__psycheDeviceStatus() : null;
    if (matrix) {
      for (const kind of ['mic', 'cam', 'speak']) {
        const entry = matrix[kind];
        if (!entry) continue;
        html += '<div class="set-row device-row" data-device-setting="' + kind + '" data-device-available="' + String(!!entry.available) + '">'
          + '<span class="device-row-main"><span class="device-row-title">' + escapeHtml(entry.title) + ' · <b data-device-label>' + escapeHtml(entry.label) + '</b></span>'
          + '<small class="sub" data-device-reason' + (entry.available ? ' hidden' : '') + '>' + escapeHtml(entry.reason || '') + '</small></span>'
          + '<span class="device-row-actions"><span class="sub" data-device-state>' + (entry.available ? '可用' : '不可用') + '</span>'
          + '<button type="button" data-device-recheck="' + kind + '">重新检查</button></span></div>';
      }
    } else {
      html += '<div class="sub">功能状态将在连接真实会话后显示。</div>';
    }
    html += '</div>';
    html += '<div class="set-row"><span>发现记录</span><button type="button" data-reset-disc>清除（' + discovered.size + '）</button></div>';
    html += '<div class="set-row"><span>窗口位置</span><button type="button" data-reset-win>重置</button></div>';
    if (uiMode === 'defense') html += '<div class="set-row"><span>资源</span><span class="sub">本场景 ' + (assetBytes('bg', sceneKey) / 1024).toFixed(0) + ' KB · 画布 ' + s.canvas.w + '×' + s.canvas.h + ' · DPR ' + s.canvas.dpr + '</span></div>';
    html += '<div class="sub" style="margin-top:8px">设置与发现记录保存在本机浏览器；音量与字幕设置在下次打开时继续生效。</div></div>';
    settingsWin.innerHTML = html;
    bindWindow(settingsWin, 'settings', { x: 1188, y: 126 });
    settingsWin.querySelectorAll('[data-setting]').forEach((input) => input.addEventListener('input', () => {
      const key = input.dataset.setting;
      settings[key] = Number(input.value); store.set(SETTINGS_KEY, settings);
      const val = settingsWin.querySelector('[data-setting-val="' + key + '"]');
      if (val) val.textContent = settings[key] + (input.dataset.unit || '');
      applyUiSettings();
    }));
    settingsWin.querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', () => {
      const key = b.dataset.toggle;
      settings[key] = !settings[key]; store.set(SETTINGS_KEY, settings);
      applyUiSettings(); renderSettings();
    }));
    settingsWin.querySelectorAll('[data-device-recheck]').forEach((b) => b.addEventListener('click', async () => {
      const kind = b.dataset.deviceRecheck;
      if (typeof window.__psycheRecheckDevices !== 'function') return;
      b.disabled = true; b.textContent = '检查中…';
      try { await window.__psycheRecheckDevices(kind); } catch (e) {}
      if (!document.getElementById('settings-window')?.hidden) renderSettings();
    }));
    settingsWin.querySelectorAll('[data-motion]').forEach((b) => b.addEventListener('click', () => {
      settings.motion = b.dataset.motion; store.set(SETTINGS_KEY, settings);
      reduceOverride = settings.motion === 'reduce';
      stage.classList.toggle('reduce-motion', reduceOverride);
      applyUiSettings();
      if (sceneKey === 'room') buildObjectLayer('room');
      renderSettings();
    }));
    settingsWin.querySelector('[data-hud]')?.addEventListener('click', () => {
      if (uiMode !== 'defense') return;
      hudOverride = !hudShown(); settings.hud = hudOverride; store.set(SETTINGS_KEY, settings);
      refreshHud();
      renderSettings();
    });
    settingsWin.querySelector('[data-reset-disc]').addEventListener('click', () => {
      discovered.clear(); store.set(DISC_KEY, []); syncDiscoveredUI(); renderSettings();
      showToast({ title: '已清除发现记录', body: '下次点击物件会重新出现发现提示。' });
    });
    settingsWin.querySelector('[data-reset-win]').addEventListener('click', () => {
      store.del(WIN_KEY); for (const k of Object.keys(winState)) delete winState[k];
      placeWindow(settingsWin, 'settings', { x: 1188, y: 126 }); placeWindow(profileWin, 'profile', { x: 1188, y: 126 });
    });
    const cityInput = settingsWin.querySelector('#setting-city');
    const applyCity = async () => {
      if (!cw || !cityInput) return;
      const name = cityInput.value.trim();
      if (!name) { cityInput.value = ''; }
      await cw.setCity(name);
      renderSettings();
    };
    cityInput?.addEventListener('change', applyCity);
    cityInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyCity(); } });
    const locateBtn = settingsWin.querySelector('[data-locate-city]');
    locateBtn?.addEventListener('click', async () => {
      if (!cw) return;
      locateBtn.disabled = true; locateBtn.textContent = '定位中…';
      const result = await cw.locate();
      renderSettings();
      if (!result.ok) showToast({ title: '无法使用当前位置', body: result.message });
    });
  }
  window.__psycheWeatherChanged = () => {
    if (settingsWin.hidden) return;
    if (document.activeElement && document.activeElement.id === 'setting-city') return;
    renderSettings();
  };
  function placeWindow(win, key, def) {
    const st = winState[key] || {};
    win.style.left = (st.x != null ? st.x : def.x) + 'px';
    win.style.top = (st.y != null ? st.y : def.y) + 'px';
    win.dataset.pinned = st.pinned ? '1' : '0';
    const pin = win.querySelector('[data-win-pin]'); if (pin) pin.setAttribute('aria-pressed', st.pinned ? 'true' : 'false');
  }
  function bindWindow(win, key, def) {
    placeWindow(win, key, def);
    const head = win.querySelector('[data-win-head]'); if (!head || head.dataset.bound) return;
    head.dataset.bound = '1';
    const pin = head.querySelector('[data-win-pin]'), close = head.querySelector('[data-win-close]');
    pin.addEventListener('click', () => { winState[key] = Object.assign({}, winState[key], { pinned: !(winState[key] && winState[key].pinned) }); store.set(WIN_KEY, winState); placeWindow(win, key, def); });
    close.addEventListener('click', () => { closeWindow(win); });
    let drag = null;
    head.addEventListener('pointerdown', (e) => {
      if (stage.classList.contains('mobile')) return;
      if (e.target.closest('button') || win.dataset.pinned === '1') return;
      drag = { id: e.pointerId, sx: e.clientX, sy: e.clientY, left: parseFloat(win.style.left) || 0, top: parseFloat(win.style.top) || 0 };
      if (head.setPointerCapture) head.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    head.addEventListener('pointermove', (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      const sr = stage.getBoundingClientRect(), sc = sr.width / W;
      let nx = drag.left + (e.clientX - drag.sx) / sc, ny = drag.top + (e.clientY - drag.sy) / sc;
      nx = Math.max(8, Math.min(W - win.offsetWidth - 8, nx)); ny = Math.max(88, Math.min(H - 90, ny));
      win.style.left = nx + 'px'; win.style.top = ny + 'px';
    });
    const end = (e) => {
      if (!drag) return; drag = null;
      winState[key] = Object.assign({}, winState[key], { x: parseFloat(win.style.left) || 0, y: parseFloat(win.style.top) || 0 });
      store.set(WIN_KEY, winState);
    };
    head.addEventListener('pointerup', end); head.addEventListener('pointercancel', end);
  }
  function openWindow(win, render) {
    const trigger = document.activeElement;
    hidePopovers(); const help = document.getElementById('device-help'); if (help) help.hidden = true;
    const other = win === settingsWin ? profileWin : settingsWin; other.hidden = true;
    win.__trigger = trigger;
    win.hidden = false; render();
    pushLayer(win);
    if (!win.hasAttribute('tabindex')) win.setAttribute('tabindex', '-1');
    try { win.focus({ preventScroll: true }); } catch (e) {}
  }
  function closeWindow(win) {
    const trigger = win.__trigger || null;
    win.hidden = true; win.__trigger = null; dropLayer(win); restoreFocus(trigger);
  }
  // B031: subtitle auto-follow, review scroll preservation and "回到最新".
  const flowEl = $('flow');
  let flowPinned = true;
  let flowLatestBtn = null;
  function ensureFlowLatestButton() {
    if (flowLatestBtn) return flowLatestBtn;
    flowLatestBtn = document.createElement('button');
    flowLatestBtn.type = 'button';
    flowLatestBtn.id = 'flow-latest';
    flowLatestBtn.className = 'flow-latest';
    flowLatestBtn.hidden = true;
    flowLatestBtn.textContent = '回到最新';
    flowLatestBtn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      window.__psycheFlowToLatest?.();
    });
    flowEl.appendChild(flowLatestBtn);
    return flowLatestBtn;
  }
  function flowAtBottom() { return flowEl.scrollHeight - flowEl.scrollTop - flowEl.clientHeight <= 6; }
  function updateFlowLatest() {
    const btn = ensureFlowLatestButton();
    const overflow = flowEl.scrollHeight > flowEl.clientHeight + 1;
    btn.hidden = !(overflow && !flowPinned);
  }
  function syncFlowFollow(force = false) {
    if (force) flowPinned = true;
    if (flowPinned) flowEl.scrollTop = flowEl.scrollHeight;
    updateFlowLatest();
  }
  window.__psycheFlowAfterRender = () => {
    requestAnimationFrame(() => {
      if (flowPinned && flowEl.scrollHeight > flowEl.clientHeight) flowEl.scrollTop = flowEl.scrollHeight;
      updateFlowLatest();
    });
  };
  window.__psycheFlowReset = () => syncFlowFollow(true);
  window.__psycheFlowToLatest = () => {
    flowPinned = true;
    flowEl.scrollTop = flowEl.scrollHeight;
    updateFlowLatest();
  };
  window.__psycheFlowState = () => ({
    pinned: flowPinned, atBottom: flowAtBottom(),
    overflow: flowEl.scrollHeight > flowEl.clientHeight + 1,
    scrollTop: flowEl.scrollTop, scrollHeight: flowEl.scrollHeight, clientHeight: flowEl.clientHeight,
    latestVisible: !!(flowLatestBtn && !flowLatestBtn.hidden),
  });
  flowEl.addEventListener('scroll', () => { flowPinned = flowAtBottom(); updateFlowLatest(); });

  function wireMenu() {
    const bind = (id, fn) => {
      const el = $(id); if (!el) return;
      const invoke = () => { try { el.focus({ preventScroll: true }); } catch (e) {} fn(); };
      el.addEventListener('click', (e) => { e.stopPropagation(); invoke(); });
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); invoke(); } });
    };
    bind('bg-switch', () => togglePopover(bgPop));
    bind('menu-voice', () => togglePopover(voicePop));
    bind('menu-end', () => togglePopover(endPop));
    bind('menu-settings', () => {
      const opening = settingsWin.hidden; hidePopovers();
      if (opening) openWindow(settingsWin, renderSettings); else closeWindow(settingsWin);
    });
    bind('menu-profile', () => {
      const opening = profileWin.hidden; hidePopovers();
      if (opening) openWindow(profileWin, renderProfile); else closeWindow(profileWin);
    });
    const historyBtn = $('v4-history');
    if (historyBtn) historyBtn.addEventListener('click', (e) => { e.stopPropagation(); try { historyBtn.focus({ preventScroll: true }); } catch (err) {} togglePopover(historyPop); });
    const menuToggle = $('menu-toggle'), menuPill = $('menu-pill');
    if (menuToggle && menuPill) {
      const setMenu = (open) => {
        menuPill.classList.toggle('open', !!open);
        menuToggle.setAttribute('aria-expanded', String(!!open));
      };
      menuToggle.addEventListener('click', (e) => { e.stopPropagation(); setMenu(!menuPill.classList.contains('open')); });
      menuPill.querySelectorAll('.it').forEach((it) => it.addEventListener('click', () => setMenu(false)));
      document.addEventListener('pointerdown', (e) => {
        if (!e.target.closest || !e.target.closest('.top')) setMenu(false);
      });
      document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });
    }
    document.addEventListener('pointerdown', (e) => {
      if (!e.target.closest || (!e.target.closest('.popover') && !e.target.closest('.top') && !e.target.closest('.float-win') && !e.target.closest('.note-card') && !e.target.closest('#v4-history'))) hidePopovers();
    });
    $('immersive-exit')?.addEventListener('click', leaveImmersive);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        // Native modal dialogs own their own Esc cancellation; never close an
        // underlying layer in the same keypress.
        if (document.querySelector('dialog[open]')) return;
        const layer = topLayer();
        if (layer) { e.preventDefault(); e.stopImmediatePropagation(); closeLayer(layer); return; }
        if (leaveImmersive()) return;
        setMenu(false);
        hidePopovers(); hideNote();
      }
      if ((e.key === 'p' || e.key === 'P') && uiMode === 'defense' && !e.target.closest('input,textarea')) {
        hudOverride = !hudShown(); settings.hud = hudOverride; store.set(SETTINGS_KEY, settings);
        refreshHud();
        if (!settingsWin.hidden) renderSettings();
      }
    }, true);
  }
  // Keyboard: keep Tab inside an open dialog/popover and never let focus leak
  // behind it; Escape/close buttons always provide an exit.
  const DIALOG_SELECTORS = ['#role-popover', '#mode-popover', '#device-help', '#bg-popover', '#voice-popover', '#history-popover', '#end-popover', '#settings-window', '#profile-window'];
  function openDialogPanel() {
    for (const sel of DIALOG_SELECTORS) {
      const el = document.querySelector(sel);
      if (!el || el.hidden) continue;
      const st = getComputedStyle(el);
      if (st.display !== 'none' && st.visibility !== 'hidden') return el;
    }
    return null;
  }
  function focusableIn(root) {
    return Array.from(root.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'))
      .filter((el) => !el.disabled && !el.hidden && el.tabIndex >= 0 && getComputedStyle(el).display !== 'none' && getComputedStyle(el).visibility !== 'hidden');
  }
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const panel = openDialogPanel();
    if (!panel) return;
    const list = focusableIn(panel);
    if (!list.length) { e.preventDefault(); panel.focus({ preventScroll: true }); return; }
    const active = document.activeElement;
    const inside = panel.contains(active);
    if (!inside) { e.preventDefault(); list[e.shiftKey ? list.length - 1 : 0].focus({ preventScroll: true }); return; }
    const index = list.indexOf(active);
    if (index < 0) { e.preventDefault(); list[0].focus({ preventScroll: true }); return; }
    if (!e.shiftKey && index === list.length - 1) { e.preventDefault(); list[0].focus({ preventScroll: true }); }
    else if (e.shiftKey && index === 0) { e.preventDefault(); list[list.length - 1].focus({ preventScroll: true }); }
  }, true);
  refreshHud();
  stage.classList.toggle('reduce-motion', reduceOverride);
  wireMenu();
  window.__psycheToast = showToast;
  window.__psycheStopPreview = (reason) => stopVoicePreview(reason || 'stop');
  window.__psycheRenderSettings = () => { if (settingsWin && !settingsWin.hidden) renderSettings(); };
  window.__psycheRenderProfile = () => { if (profileWin && !profileWin.hidden) renderProfile(); };
  window.__psycheChar = () => currentRoleId();
  window.__psycheRoles = ROLES;
  window.__psycheRoleIds = ROLE_IDS;
  window.__psycheRole = () => currentRoleId();
  window.__psycheRoleName = () => roleOf(currentRoleId()).name;
  window.__psycheRoleGroup = (id) => roleOf(id || currentRoleId()).voices;
  window.__psycheSetRole = applyRole;
  window.__psycheSetCameraState = (on) => {
    const want = !!on;
    if (settings.camera === want) return;
    settings.camera = want; store.set(SETTINGS_KEY, settings);
    if (!settingsWin.hidden) renderSettings();
  };
  window.__psycheAssetUrl = assetUrl;
  window.__psyche = {
    version: 4,
    hitTest,
    objects: () => activeObjects.map((o) => ({ id: o.id, label: o.label, interactive: o.interactive !== false, surfaceId: o.surfaceId, hitArea: o.hitArea, anchor: o.anchor, size: o.size })),
    discovered: () => [...discovered],
    resetDiscoveries: () => { discovered.clear(); store.set(DISC_KEY, []); syncDiscoveredUI(); },
    perf: perfSnapshot,
    scenes: () => keys.slice(),
    scene: () => sceneKey,
    sceneName: () => SCENE_NAMES[sceneKey] || sceneKey,
    setScene: (k) => setScene(k),
    surfaces: () => SURFACES[sceneKey] || {},
    lastObject: () => lastObjectId,
    manifest: (key) => MANIFESTS[key || sceneKey] || null,
    manifests: () => MANIFESTS,
    initDesk: () => initDeskLayer()
  };
  window.__psychePerf = perfSnapshot;

  function frame(ts) {
    const t = ts / 1000, dt = Math.min(.05, (ts - last) / 1000); last = ts; nowMs = ts;
    ctx.setTransform(viewSx, 0, 0, viewSy, 0, 0);
    ctx.clearRect(0, 0, W, H);
    perfSample(ts);
    const k = pointer.inside && !reduced.matches ? .07 : .02;
    smooth.nx += (pointer.nx - smooth.nx) * k;
    smooth.ny += (pointer.ny - smooth.ny) * k;
    const bgT = `scale(1.05) translate3d(${(-smooth.nx * 8).toFixed(2)}px, ${(-smooth.ny * 5).toFixed(2)}px, 0)`;
    bg.style.transform = bgT; bgFx.style.transform = bgT;
    const cfg = SCENES[sceneKey];
    if (cfg.gl) renderBgFx(t);
    avatarWrap.style.transform = `translateX(-50%) translate3d(${(smooth.nx * 3).toFixed(2)}px, ${(smooth.ny * 2).toFixed(2)}px, 0)`;
    objLayer.style.setProperty('--px', smooth.nx.toFixed(3)); objLayer.style.setProperty('--py', smooth.ny.toFixed(3));
    if (pointer.inside) {
      smooth.x += (pointer.x - smooth.x) * .12; smooth.y += (pointer.y - smooth.y) * .12;
      cursorLight.style.opacity = reduced.matches ? '0' : '1';
      cursorLight.style.transform = `translate(${smooth.x.toFixed(1)}px, ${smooth.y.toFixed(1)}px)`;
    } else cursorLight.style.opacity = '0';

    // hover halo around the movable real object (no button, no label)
    const hot = lampHot();
    if (hot && pointer.inside && Math.hypot(pointer.x - hot.x, pointer.y - hot.y) < hot.r * 1.9) {
      const hc = cfg.glow ? cfg.glow.rgb.join(',') : '255,214,150';
      const g = ctx.createRadialGradient(hot.x, hot.y, 0, hot.x, hot.y, hot.r * 2.4);
      g.addColorStop(0, `rgba(${hc},${lampOn ? .12 : .18})`); g.addColorStop(1, `rgba(${hc},0)`);
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(hot.x, hot.y, hot.r * 2.4, 0, Math.PI * 2); ctx.fill();
    }

    switch (cfg.fx) {
      case 'lake': drawLake(t, dt); break;
      case 'room': drawRoom(t, dt); break;
      case 'rainy': drawRainy(t, dt); break;
      case 'urban': drawUrban(t, dt); break;
      case 'dian': drawDian(t, dt); break;
      case 'forest': drawForest(t, dt); break;
      case 'hills': drawHills(t, dt); break;
      case 'fog': drawFog(t, dt); break;
      case 'dawn': drawDawn(t, dt); break;
      case 'sunset': drawSunset(t, dt); break;
      case 'night': drawNight(t, dt); break;
      case 'city': drawCity(t, dt); break;
      case 'rain': drawRain(t, dt); break;
      case 'snow': drawSnow(t, dt); break;
    }
    drawGlow(t);
    drawRipples();
    drawFlow(ts);
    rafId = requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------ defense panel (答辩界面)
  function setupDefensePanel() {
    const panel = $('defense-panel'), body = $('defense-body');
    if (!panel || !body) return;
    if (uiMode !== 'defense') { panel.hidden = true; return; }
    panel.hidden = false;
    let lastHtml = '';
    const fmt = (value) => (value == null || value === '' ? '—' : String(value));
    const clock = (at) => {
      try {
        const d = new Date(at);
        return d.toLocaleTimeString('zh-CN', { hour12: false }) + '.' + String(d.getMilliseconds()).padStart(3, '0');
      } catch (e) { return String(at); }
    };
    function renderDefense() {
      if (document.hidden) return;
      const tel = window.__psycheTelemetry;
      const snap = tel && tel.snapshot ? tel.snapshot() : { events: [], turns: [], vision: {}, scene: {}, audio: {}, model: {} };
      const s = perfSnapshot();
      const life = window.__psycheSceneLife;
      const lifeState = life && life.state ? life.state() : {};
      const profile = life && life.profile ? life.profile() : {};
      const mix = life && life.mix ? life.mix() : {};
      const current = window.__psycheGetSettings ? window.__psycheGetSettings() : settings;
      const v = snap.vision || {};
      const vState = v.state || {};
      const vDebug = v.debug || {};
      const vObs = v.lastObservation || {};
      const spatial = (window.SCENE_MANIFEST && window.SCENE_MANIFEST[sceneKey]) || null;
      const safe = spatial && spatial.characterSafeRegion;
      const desk = spatial && spatial.deskSurface;
      const rows = [];
      rows.push('<section><h4>视觉算法</h4>'
        + '<div>MediaPipe FaceLandmarker 468 点 · 本机表情/行为规则</div>'
        + '<div>摄像头 <b>' + escapeHtml(fmt(v.cameraState)) + '</b> · 质量 ' + escapeHtml(fmt(vState.quality || vDebug.quality)) + ' · 事件 ' + escapeHtml(fmt(vState.event || vObs.event)) + '</div>'
        + '<div>置信度 ' + escapeHtml(fmt(vState.confidence ?? vObs.confidence)) + ' · 帧率 ' + escapeHtml(fmt(v.fps)) + ' FPS · ' + escapeHtml(fmt(v.delegate)) + (v.useWorker ? ' · Worker' : v.useWorker === false ? ' · 主线程' : '') + '</div>'
        + '<div>校准 ' + (v.calibrated ? '已完成' : '—') + ' · 人脸 ' + escapeHtml(fmt(vDebug.face)) + ' · 亮度 ' + escapeHtml(fmt(vDebug.brightness)) + ' · 偏转 ' + escapeHtml(fmt(vDebug.yaw)) + '</div>'
        + (v.lastError ? '<div class="def-warn">视觉提示：' + escapeHtml(v.lastError) + '</div>' : '')
        + '</section>');
      rows.push('<section><h4>场景状态</h4>'
        + '<div>场景 <b>' + escapeHtml(SCENE_NAMES[sceneKey] || sceneKey) + '</b> · 角色 ' + escapeHtml(window.__psycheRoleName ? window.__psycheRoleName() : '—') + ' · 物件 ' + activeObjects.length + '（可交互 ' + activeObjects.filter((o) => o.interactive !== false).length + '）</div>'
        + '<div>characterSafeRegion ' + (safe ? escapeHtml(JSON.stringify(safe)) : '—') + '</div>'
        + '<div>deskSurface ' + (desk ? escapeHtml(JSON.stringify(desk)) : '—') + '</div>'
        + '<div>环境 ' + escapeHtml(fmt(profile.ambience)) + ' · 风 ' + escapeHtml(fmt(mix.windGain)) + ' · 音乐 ' + escapeHtml(fmt(mix.musicGain)) + ' · Duck ' + escapeHtml(fmt(mix.ducking)) + ' · 音频引擎 ' + escapeHtml(fmt(lifeState.engineState)) + '</div>'
        + '<div>已发现 ' + discovered.size + ' 个物件 · 播报 ' + (current.voiceEnabled === false ? '关' : (snap.audio && snap.audio.speechOn ? '开' : '关')) + ' · 音色 ' + escapeHtml(fmt((snap.audio && snap.audio.voiceId) || '—')) + '</div>'
        + '</section>');
      const turns = snap.turns || [];
      let turnHtml = '<section><h4>TTS / 轮次时延（客户端观测）</h4>';
      if (!turns.length) turnHtml += '<div class="def-muted">等待对话…</div>';
      for (const rec of turns.slice(0, 4)) {
        const l = rec.latency || {};
        turnHtml += '<div class="def-turn"><b>' + escapeHtml(String(rec.turnId || '').slice(0, 8)) + '</b> ' + escapeHtml(rec.errorCode || 'OK')
          + '<span>提交→首字 ' + escapeHtml(fmt(l.submitToFirstDelta)) + 'ms · 文本→首音频 ' + escapeHtml(fmt(l.firstTextToFirstAudio)) + 'ms · 音频→播放 ' + escapeHtml(fmt(l.firstAudioToPlayback)) + 'ms · 总 ' + escapeHtml(fmt(l.totalMs)) + 'ms</span></div>';
      }
      turnHtml += '<div class="def-muted">服务端 turn_timing 日志含 sceneId/voiceId/firstAudioAt/errorCode，与客户端观测互补。</div></section>';
      rows.push(turnHtml);
      rows.push('<section><h4>性能</h4><div>' + escapeHtml(s.fps) + ' FPS · P95 帧 ' + escapeHtml(s.p95FrameMs) + 'ms · 首帧 ' + escapeHtml(s.firstFrameMs) + 'ms · 堆 ' + escapeHtml(fmt(s.heapMB)) + 'MB · 画布 ' + s.canvas.w + '×' + s.canvas.h + ' · DPR ' + s.canvas.dpr + '</div></section>');
      const ready = window.__psycheReadiness;
      const build = window.__psycheBuild;
      if (ready) {
        let readyHtml = '<section><h4>服务就绪 / 构建</h4><div>build '
          + escapeHtml(fmt(build && build.commit ? String(build.commit).slice(0, 12) : '—'))
          + ' · 前端 ' + escapeHtml(fmt(build && build.frontend_hash))
          + ' · <b>' + escapeHtml(ready.ready ? '全部必要项就绪' : '存在未就绪项') + '</b></div>';
        for (const [name, item] of Object.entries(ready.components || {})) {
          readyHtml += '<div>' + escapeHtml(name) + ' <b>' + escapeHtml(fmt(item.state || (item.ready ? 'ready' : 'unavailable')))
            + '</b>' + (item.reason ? ' · ' + escapeHtml(String(item.reason)) : '') + '</div>';
        }
        readyHtml += '<div>可用音色 ' + escapeHtml((ready.voices || []).map((v) => v.id).join(' / ') || '无') + '</div></section>';
        rows.push(readyHtml);
      }
      let logHtml = '<section><h4>事件日志</h4><div class="def-log">';
      const events = (snap.events || []).slice(-16).reverse();
      if (!events.length) logHtml += '<div class="def-muted">暂无事件</div>';
      for (const ev of events) {
        const rest = Object.assign({}, ev); delete rest.at; delete rest.source; delete rest.type;
        let text = '';
        try { text = JSON.stringify(rest); } catch (e) { text = ''; }
        if (text.length > 110) text = text.slice(0, 107) + '…';
        logHtml += '<div><time>' + escapeHtml(clock(ev.at)) + '</time> <b>' + escapeHtml(ev.source + '.' + ev.type) + '</b> ' + escapeHtml(text) + '</div>';
      }
      logHtml += '</div></section>';
      rows.push(logHtml);
      const html = rows.join('');
      if (html !== lastHtml) { lastHtml = html; body.innerHTML = html; }
      window.__psycheDefense = {
        mode: uiMode, scene: sceneKey, vision: v, turns, events: snap.events,
        perf: s, spatial: spatial ? { characterSafeRegion: safe, deskSurface: desk } : null,
        readiness: ready || null, build: build || null,
      };
    }
    renderDefense();
    setInterval(renderDefense, 500);
    window.__psycheRenderDefense = renderDefense;
  }
  setupDefensePanel();
  initDeskLayer();

  // initial
  if (uiMode === 'defense' || uiMode === 'user') {
    document.body.dataset.interface = uiMode;
    window.__psycheUiMode = uiMode;
  }
  applyRole(currentRoleId(), { initial: true });
  applyUiSettings();
  window.__psycheGetSettings = () => Object.assign({}, settings);
  window.__psycheRenderVoicePopover = () => { if (voicePop && !voicePop.hidden) renderVoicePopover(); };
  window.__psycheRestoreVoicePreference = (roleId, had, value) => {
    const next = Object.assign({}, settings.voice || {});
    if (had) next[roleId] = value; else delete next[roleId];
    settings.voice = next;
    try { store.set(SETTINGS_KEY, settings); } catch (e) {}
    if (voicePop && !voicePop.hidden) renderVoicePopover();
  };
  const initial = sceneKey;
  setScene(initial, { lit: params.get('lamp') === '1' });
  if (params.get('lamp') === '1' || params.get('toast') === '1') {
    const cfg = SCENES[initial];
    if (params.get('toast') === '1') showToast(cfg);
  }
  startLoop();
})();
