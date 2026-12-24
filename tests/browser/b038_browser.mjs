// B038 acceptance: real Chrome/CDP against the production Flask app + v4 page.
// Covers all P0 in B038: A027 (BROWSER), A028 (BROWSER), A032 (BROWSER).
//
// Fixtures/injections (explicitly bounded):
//   * The isolated copy has no MediaPipe model files: b038_server.py serves a
//     deterministic b038_vision_stub.mjs on the real vision_bundle.mjs route
//     and /ready reports photo_avatar ready. Wizard/analyze/matte/portrait-rig
//     /storage/restore are the real product modules.
//   * Faults injected in-page: WebGL2 getContext->null, real
//     WEBGL_lose_context.loseContext()/restoreContext(), drawElements no-op
//     (transparent first frame), IDBObjectStore.put quota DOMException,
//     localStorage meta-key QuotaExceededError.
//
// Development verification reduced runs (authorized 2026-12-24):
//   A027 runs=5 -> 5 distinct fault/recovery branches (no reduction)
//   A028 runs=5 -> 3 distinct operations (preview+cancel, page-only, explicit save)
//   A032 runs=5 -> 4 distinct branches (primary full, fallback full, both full+refresh,
//        both full+retry). Original cases/avatar.tsv runs column unchanged.
//
// Usage: node tests/browser/b038_browser.mjs [--case=A027,A028,A032] [--out=file]
//        [--shots=dir] [--root=dir] [--chrome=path] [--runtime=dir]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const root = resolve(args.root || join(here, "..", ".."));
const runtimeRoot = resolve(args.runtime || process.env.PSYCHE_B038_RUNTIME || join(tmpdir(), "psyche-b038-runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const PLAN = { A027: 5, A028: 3, A032: 4 };
const SHOT_ALLOW = new Set(["A027-run3-context-lost-fallback", "A032-run3-both-full-page-only"]);
const cases = args.case ? args.case.split(",").map((s) => s.trim()) : Object.keys(PLAN);
const selectedRuns = args.run ? args.run.split(",").map(Number) : null;
const totalPlanned = cases.reduce((sum, name) => sum + (selectedRuns ? selectedRuns.length : PLAN[name]), 0);
const neutralPhoto = join(root, "assets", "avatar", "psyche-v1", "references", "neutral.png");

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b038_server.py")), "缺少 b038_server.py");
assert.ok(existsSync(neutralPhoto), "缺少合成/虚构人像测试素材 neutral.png");

async function waitFor(check, label, timeout = 12000, interval = 40) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) { last = String(error && error.message || error); }
    await sleep(interval);
  }
  throw new Error("Timed out waiting for " + label + " (last=" + JSON.stringify(last) + ")");
}

async function openCdp(endpoint) {
  const ws = new WebSocket(endpoint);
  await once(ws, "open");
  let sequence = 0;
  const pending = new Map();
  ws.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(data);
    const callback = pending.get(packet.id);
    if (callback) callback(packet);
  });
  return {
    call(method, params = {}) {
      return new Promise((resolveCall, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("DevTools request timed out: " + method));
        }, 60000);
        pending.set(id, ({ result, error }) => {
          clearTimeout(timer);
          pending.delete(id);
          if (error) reject(new Error(error.message));
          else resolveCall(result);
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    close: () => ws.close(),
  };
}

function installObserver() {
  const R = window.__b038 = {
    fetches: [], wsSent: [], beacons: [], xhr: [], console: [], storageWrites: [], idbLog: [], downloads: [], urlCreates: [],
    webgl: [], errors: [], filenameMarker: "", getContextOverride: null, resetAt: performance.now(),
    storageBlock: false, storageBlockKey: null, idbFailPut: false,
    env: { ua: navigator.userAgent, dpr: window.devicePixelRatio, w: window.innerWidth, h: window.innerHeight },
  };
  if (window.__b038IdbFailPut) R.idbFailPut = true;
  if (window.__b038StorageBlockKey) { R.storageBlock = true; R.storageBlockKey = window.__b038StorageBlockKey; }
  if (window.__b038WebglNull) R.getContextOverride = "null";
  R.scanSensitive = function (text) {
    const s = String(text == null ? "" : text);
    return {
      image: /data:image\//i.test(s) || /iVBORw0KGgo/.test(s) || /base64,[A-Za-z0-9+/]{200,}/.test(s),
      features: /"transparentAsset"|"rigManifest"|"landmarks"|"anchors"|"recipe"/.test(s),
      filename: !!(R.filenameMarker && s.includes(R.filenameMarker)),
    };
  };
  R.resetLedger = function (marker) {
    if (marker !== undefined) R.filenameMarker = String(marker || "");
    R.resetAt = performance.now();
    for (const key of ["fetches", "wsSent", "beacons", "xhr", "console", "storageWrites", "idbLog", "downloads", "urlCreates", "errors"]) R[key].length = 0;
    return true;
  };
  R.setWebGL2Null = function (on) { R.getContextOverride = on ? "null" : null; return R.getContextOverride; };
  R.setDrawNoop = function (on) {
    if (!window.WebGL2RenderingContext) return false;
    if (!R._origDrawElements) R._origDrawElements = WebGL2RenderingContext.prototype.drawElements;
    WebGL2RenderingContext.prototype.drawElements = on ? function () {} : R._origDrawElements;
    return true;
  };
  R.webglState = function () {
    return R.webgl.map((item, index) => ({
      index, lost: Boolean(item.ctx && item.ctx.isContextLost && item.ctx.isContextLost()),
      size: [item.canvas.width, item.canvas.height], at: item.at, lostByTest: Boolean(item.lostByTest),
    }));
  };
  R.loseLastWebGL = function () {
    const candidates = R.webgl.filter((item) => item.ctx && !(item.ctx.isContextLost && item.ctx.isContextLost()));
    const item = candidates[candidates.length - 1] || R.webgl[R.webgl.length - 1];
    if (!item) return { ok: false, reason: "no-context", count: R.webgl.length };
    const ext = item.ext || (item.ext = item.ctx.getExtension("WEBGL_lose_context"));
    if (!ext) return { ok: false, reason: "no-ext", count: R.webgl.length };
    item.lostByTest = true;
    try { ext.loseContext(); } catch (error) { return { ok: false, reason: String(error), count: R.webgl.length }; }
    return { ok: true, index: R.webgl.indexOf(item), count: R.webgl.length };
  };
  R.restoreLastWebGL = function () {
    const item = [...R.webgl].reverse().find((entry) => entry.lostByTest) || R.webgl[R.webgl.length - 1];
    if (!item) return { ok: false, reason: "no-context" };
    const ext = item.ext || (item.ext = item.ctx.getExtension("WEBGL_lose_context"));
    if (!ext) return { ok: false, reason: "no-ext" };
    try { ext.restoreContext(); } catch (error) { return { ok: false, reason: String(error) }; }
    return { ok: true, index: R.webgl.indexOf(item) };
  };

  // ---- fetch / beacon / WebSocket outbound ledger ----
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = (init && init.method) || (input && input.method) || "GET";
    let body = "";
    try {
      if (init && typeof init.body === "string") body = init.body;
      else if (init && init.body != null) body = "[body:" + Object.prototype.toString.call(init.body) + "]";
    } catch (error) { body = "[unreadable]"; }
    R.fetches.push({ url: String(url), method, body: body.slice(0, 500), bodyLen: body.length, at: performance.now(), scan: R.scanSensitive(String(url) + " " + body) });
    return origFetch.apply(this, arguments);
  };
  if (navigator.sendBeacon) {
    const origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      let text = "";
      try { text = typeof data === "string" ? data : String(data); } catch (error) {}
      R.beacons.push({ url: String(url), len: text.length, scan: R.scanSensitive(String(url) + " " + text) });
      return origBeacon(url, data);
    };
  }
  try {
    const origOpen = XMLHttpRequest.prototype.open;
    const origXhrSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__b038Method = String(method || "GET");
      this.__b038Url = String(url || "");
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (body) {
      let text = "";
      try { text = typeof body === "string" ? body : (body == null ? "" : "[body:" + Object.prototype.toString.call(body) + "]"); } catch (error) {}
      R.xhr.push({ url: this.__b038Url || "", method: this.__b038Method || "GET", len: text.length, snippet: text.slice(0, 300), at: performance.now(), scan: R.scanSensitive((this.__b038Url || "") + " " + text) });
      return origXhrSend.call(this, body);
    };
  } catch (error) { R.errors.push("xhr-wrap:" + String(error)); }
  try {
    const OrigWS = window.WebSocket;
    const nativeSend = OrigWS.prototype.send;
    function WrappedWS(...wsArgs) {
      const sock = new OrigWS(...wsArgs);
      sock.send = function (payload) {
        const text = typeof payload === "string" ? payload : String(payload);
        R.wsSent.push({ at: performance.now(), len: text.length, snippet: text.slice(0, 400), scan: R.scanSensitive(text) });
        return nativeSend.call(sock, payload);
      };
      return sock;
    }
    WrappedWS.CONNECTING = OrigWS.CONNECTING; WrappedWS.OPEN = OrigWS.OPEN; WrappedWS.CLOSING = OrigWS.CLOSING; WrappedWS.CLOSED = OrigWS.CLOSED;
    WrappedWS.prototype = OrigWS.prototype;
    window.WebSocket = WrappedWS;
  } catch (error) { R.errors.push("ws-wrap:" + String(error)); }

  // ---- console capture (debug-log leak detection) ----
  for (const level of ["log", "info", "warn", "error", "debug"]) {
    const orig = console[level] ? console[level].bind(console) : () => {};
    console[level] = function (...items) {
      let text = "";
      try {
        text = items.map((item) => {
          if (item instanceof Error) return item.name + ":" + item.message;
          if (typeof item === "string") return item;
          try { return JSON.stringify(item); } catch (error) { return String(item); }
        }).join(" ").slice(0, 1200);
      } catch (error) { text = "[unloggable]"; }
      if (R.console.length < 300) R.console.push({ level, at: performance.now(), text: text.slice(0, 800), len: text.length, scan: R.scanSensitive(text) });
      if (level === "error" || level === "warn") { try { orig(...items); } catch (error) {} }
    };
  }

  // ---- local storage writes + quota fault ----
  try {
    const proto = Storage.prototype;
    const origSet = proto.setItem;
    proto.setItem = function (key, value) {
      const text = String(value);
      if (R.storageWrites.length < 400) R.storageWrites.push({ key: String(key), len: text.length, at: performance.now(), scan: R.scanSensitive(String(key) + " " + text) });
      if ((R.storageBlock && R.storageBlockKey && String(key) === R.storageBlockKey) || (window.__b038StorageBlockKey && String(key) === window.__b038StorageBlockKey)) {
        throw new DOMException("simulated fallback quota full", "QuotaExceededError");
      }
      return origSet.call(this, key, value);
    };
  } catch (error) { R.errors.push("storage-wrap:" + String(error)); }

  // ---- IDB put ledger + quota fault ----
  try {
    const origPut = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, ...rest) {
      if (R.idbFailPut || window.__b038IdbFailPut) throw new DOMException("simulated primary quota full", "QuotaExceededError");
      if (R.idbLog.length < 100 && value && typeof value === "object") {
        R.idbLog.push({
          store: this.name, avatarId: value.avatarId || null, keys: Object.keys(value).sort(), at: performance.now(),
          hasTransparent: typeof value.transparentAsset === "string" && value.transparentAsset.length > 0,
          hasLandmarks: Array.isArray(value.landmarks && value.landmarks.points) && value.landmarks.points.length >= 468,
          filenameHit: !!(R.filenameMarker && JSON.stringify({ ...value, transparentAsset: "", previewImage: "", sourceImage: "" }).includes(R.filenameMarker)),
        });
      }
      return origPut.call(this, value, ...rest);
    };
  } catch (error) { R.errors.push("idb-wrap:" + String(error)); }

  // ---- WebGL2 context ledger + fault switches ----
  try {
    const origGet = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
      if ((type === "webgl2" || type === "experimental-webgl2") && (R.getContextOverride === "null" || window.__b038WebglNull === true)) return null;
      const ctx = origGet.call(this, type, ...rest);
      if (ctx && (type === "webgl2" || type === "experimental-webgl2")) {
        let ext = null;
        try { ext = ctx.getExtension("WEBGL_lose_context"); } catch (error) {}
        R.webgl.push({ canvas: this, ctx, ext, at: performance.now(), lostByTest: false });
      }
      return ctx;
    };
  } catch (error) { R.errors.push("webgl-wrap:" + String(error)); }

  // ---- automatic download detection ----
  try {
    const origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (this.hasAttribute && this.hasAttribute("download")) {
        R.downloads.push({ download: this.download || "", href: String(this.href || "").slice(0, 120), at: performance.now() });
      }
      return origClick.apply(this, arguments);
    };
  } catch (error) { R.errors.push("anchor-wrap:" + String(error)); }

  window.addEventListener("error", (event) => { if (R.errors.length < 100) R.errors.push(String(event.message || event.error || event)); });
  window.addEventListener("unhandledrejection", (event) => { if (R.errors.length < 100) R.errors.push("rejection: " + String(event.reason && (event.reason.message || event.reason) || event.reason)); });
}

let cdp;
let evaluate;
async function setViewport(width = 1600, height = 900) {
  await cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
}
async function screenshot(label) {
  if (!shotsDir || !SHOT_ALLOW.has(label)) return null;
  const reply = await cdp.call("Page.captureScreenshot", { format: "jpeg", quality: 72 });
  const path = join(shotsDir, label + ".jpg");
  await writeFile(path, Buffer.from(reply.data, "base64"));
  return path;
}
async function clickSelector(selector) {
  const info = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'missing' };
    if (el.disabled) return { ok: false, reason: 'disabled' };
    const style = getComputedStyle(el);
    if (el.hidden || style.display === 'none' || style.visibility === 'hidden') return { ok: false, reason: 'hidden' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'zero-rect' };
    return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.equal(info.ok, true, "clickable " + selector + ": " + JSON.stringify(info));
  const common = { x: info.x, y: info.y, button: "left", clickCount: 1, pointerType: "mouse" };
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y });
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", ...common });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...common });
  return info;
}

async function startServer(baseDir) {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b038_server.py")], {
    cwd: root, env: { ...process.env, PSYCHE_B029_TMP: baseDir, PSYCHE_B030_TMP: baseDir },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let serverErr = "";
  let serverDataDir = null;
  server.stderr.on("data", (chunk) => { serverErr += String(chunk); });
  const startTimer = setTimeout(() => { serverErr += "\n[server start timeout]"; server.kill(); }, 25000);
  const port = await new Promise((resolvePort, reject) => {
    let buffer = "";
    server.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const tmpMatch = buffer.match(/^TMP (.+)$/m);
      if (tmpMatch) serverDataDir = tmpMatch[1].trim();
      const match = buffer.match(/^PORT (\d+)$/m);
      if (match) resolvePort(Number(match[1]));
    });
    server.once("exit", (code) => reject(new Error("fixture server exited " + code + "\n" + serverErr)));
  });
  clearTimeout(startTimer);
  const origin = "http://127.0.0.1:" + port;
  return {
    origin, server,
    async stop() {
      try { server.kill(); } catch (error) {}
      await sleep(80);
      try { server.kill("SIGKILL"); } catch (error) {}
      if (serverDataDir) await rm(serverDataDir, { recursive: true, force: true }).catch(() => {});
    },
    async stats() {
      const response = await fetch(origin + "/__test/stats");
      assert.equal(response.status, 200, "fixture stats status");
      return response.json();
    },
  };
}

async function resetClient(server) {
  await cdp.call("Page.navigate", { url: server.origin + "/health" });
  await sleep(180);
  await evaluate(`(async () => {
    try { localStorage.clear(); sessionStorage.clear(); } catch (error) {}
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      try {
        const req = indexedDB.deleteDatabase('psyche-avatars-v1');
        req.onsuccess = req.onerror = req.onblocked = finish;
      } catch (error) { finish(); }
      setTimeout(finish, 1500);
    });
    return true;
  })()`);
}

async function loadApp(server) {
  await cdp.call("Page.navigate", { url: server.origin + "/user" });
  await waitFor(() => evaluate(`(() => {
    const a = document.getElementById('avatar');
    return !!(window.__psycheAvatar && window.__psycheOpenCustom && a && a.dataset.look === 'psyche' && document.querySelector('#choose-photo'));
  })()`), "app shell + avatar init", 15000);
  await sleep(350);
}

async function openCustomUi() {
  const open = await evaluate("!!document.getElementById('custom-dialog')?.open");
  if (!open) {
    if (await evaluate("document.getElementById('role-popover')?.hidden !== false")) await clickSelector("#menu-role");
    await waitFor(() => evaluate("!!document.querySelector('#role-custom-open')"), "role popover custom entry", 5000);
    await clickSelector("#role-custom-open");
  }
  await waitFor(() => evaluate("document.getElementById('custom-dialog')?.open === true"), "custom dialog open", 5000);
  await ensureSettingsOpen();
  await sleep(120);
}
async function ensureSettingsOpen() {
  await evaluate("(() => { const d=document.querySelector('#custom-dialog .settings'); if (d && !d.open) d.open = true; return true; })()");
  await sleep(80);
}
async function openWizard() {
  await openCustomUi();
  await ensureSettingsOpen();
  await clickSelector("#choose-photo");
  await waitFor(() => evaluate("!!(document.querySelector('#photo-wizard') && document.querySelector('#photo-wizard').open && document.querySelector('#photo-wizard [data-pw-input]'))"), "photo wizard open", 8000);
}
async function uploadWizardPhoto(photoPath) {
  const res = await cdp.call("Runtime.evaluate", { expression: "document.querySelector('#photo-wizard [data-pw-input]')", returnByValue: false });
  assert.ok(res.result && res.result.objectId, "wizard file input objectId");
  await cdp.call("DOM.setFileInputFiles", { files: [photoPath], objectId: res.result.objectId });
  await waitFor(() => evaluate(`(() => {
    const n = document.querySelector('#photo-wizard [data-pw-file-note]');
    return n && n.textContent.includes('已选择') && n.dataset.error !== 'true';
  })()`), "photo picked", 8000);
  await sleep(120);
}
async function consentWizard() {
  await evaluate(`(() => {
    const c = document.querySelector('#photo-wizard [data-pw-consent]');
    if (!c.checked) { c.checked = true; c.dispatchEvent(new Event('change', { bubbles: true })); }
    return c.checked;
  })()`);
  await sleep(80);
}
async function wizardState() {
  return evaluate(`(() => {
    const d = document.querySelector('#photo-wizard');
    if (!d) return { exists: false };
    const q = (s) => d.querySelector(s);
    const text = (s) => { const el = q(s); return el ? (el.textContent || '').trim() : null; };
    const hidden = (s) => { const el = q(s); return el ? !!el.hidden : null; };
    const panels = Object.fromEntries([...d.querySelectorAll('[data-pw-panel]')].map((p) => [p.dataset.pwPanel, !p.hidden]));
    return {
      exists: true, open: !!d.open, panels,
      title: text('[data-pw-result-title]'), message: text('[data-pw-result-msg]'),
      resultError: q('[data-pw-result-msg]')?.dataset.error || null,
      errorCode: q('[data-pw-result-msg]')?.dataset.errorCode || null,
      applyHidden: hidden('[data-pw-apply]'), pageOnlyHidden: hidden('[data-pw-page-only]'), renderRetryHidden: hidden('[data-pw-render-retry]'),
      fileNote: text('[data-pw-file-note]'), modelText: text('[data-pw-models]'), quality: text('[data-pw-quality]'),
      renderError: d.dataset.renderError || null, autoRetries: d.dataset.autoRetries || null, renderRetries: d.dataset.renderRetries || null,
      steps: Object.fromEntries([...d.querySelectorAll('[data-pw-result-steps] li')].map((li) => [li.querySelector('b')?.textContent || '', (li.className || '').replace('pw-step ', '')])),
    };
  })()`);
}
async function waitWizardResult(timeout = 20000) {
  return waitFor(async () => {
    const state = await wizardState();
    if (!state.exists || !state.panels?.result) return null;
    const ready = state.applyHidden === false || state.renderRetryHidden === false || state.resultError === 'true';
    return ready && state.title ? state : null;
  }, "wizard detection result", timeout);
}
async function waitWizardClosed(timeout = 10000) {
  return waitFor(() => evaluate("(() => { const d = document.querySelector('#photo-wizard'); return !d || !d.open; })()"), "wizard closed", timeout);
}
async function canvasPreviewStats(selector = "#pw-canvas") {
  return evaluate(`(() => {
    const c = document.querySelector(${JSON.stringify(selector)});
    if (!c) return { exists: false };
    const ctx = c.getContext('2d');
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let nonzero = 0, sum = 0;
    for (let i = 0; i < data.length; i += 4) { if (data[i + 3] > 8) { nonzero += 1; sum += data[i] + data[i + 1] + data[i + 2]; } }
    return { exists: true, w: c.width, h: c.height, nonzeroRatio: nonzero / (c.width * c.height), meanRGB: nonzero ? sum / (nonzero * 3) : 0 };
  })()`);
}
async function avatarCanvasStats() {
  return evaluate(`(() => {
    const c = document.getElementById('avatar');
    if (!c) return { exists: false };
    const r = c.getBoundingClientRect();
    const ctx = c.getContext('2d');
    const w = c.width, h = c.height;
    const data = ctx.getImageData(0, 0, w, h).data;
    let opaque = 0, total = 0;
    for (let y = 0; y < h; y += 8) for (let x = 0; x < w; x += 8) { total += 1; if (data[(y * w + x) * 4 + 3] > 16) opaque += 1; }
    return { exists: true, look: c.dataset.look || '', hidden: !!c.hidden, rect: { w: Math.round(r.width), h: Math.round(r.height) }, opaqueRatio: total ? opaque / total : 0, styleDisplay: getComputedStyle(c).display };
  })()`);
}
async function customState() {
  return evaluate(`(() => {
    const ctl = window.__psycheAvatar;
    const el = (id) => document.getElementById(id);
    const text = (id) => { const node = el(id); return node ? (node.textContent || '').trim() : null; };
    const vis = (id) => { const node = el(id); if (!node) return false; const st = getComputedStyle(node); const r = node.getBoundingClientRect(); return !node.hidden && st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0 && r.height > 0; };
    const dataset = (id) => { const node = el(id); return node ? { ...node.dataset } : null; };
    const avatar = el('avatar');
    const dialog = el('custom-dialog');
    return {
      role: window.__psycheRole ? window.__psycheRole() : null,
      look: avatar ? avatar.dataset.look || null : null,
      lookStatus: text('look-status'), lookStatusData: dataset('look-status'),
      renderError: { exists: !!el('avatar-render-error'), visible: vis('avatar-render-error'), text: text('avatar-render-error'), data: dataset('avatar-render-error') },
      renderRetryVisible: vis('avatar-render-retry'),
      storageStatus: { visible: vis('avatar-storage-status'), text: text('avatar-storage-status'), data: dataset('avatar-storage-status') },
      saveRetryVisible: vis('avatar-save-retry'),
      storageState: ctl && ctl.storageState ? ctl.storageState() : null,
      renderState: ctl && ctl.renderState ? ctl.renderState() : null,
      restoreFailure: ctl && ctl.restoreFailure ? ctl.restoreFailure() : null,
      toast: { visible: vis('toast'), title: text('toast-title'), body: text('toast-text') },
      customOpen: !!(dialog && dialog.open),
      settingsOpen: !!(dialog && dialog.querySelector('.settings') && dialog.querySelector('.settings').open),
      savedCards: [...document.querySelectorAll('#saved-grid .saved-card')].map((card) => ({
        label: card.querySelector('b')?.textContent || '', buttons: [...card.querySelectorAll('button')].map((b) => b.textContent),
      })),
      errors: (window.__b038 && window.__b038.errors || []).slice(),
    };
  })()`);
}
async function storeSnapshot() {
  return evaluate(`(async () => {
    const m = await import('/web/avatar-preview/v4/avatar-store.mjs');
    const raw = await m.readAvatarStore({ migrate: false });
    const metaRaw = localStorage.getItem(m.AVATAR_STORE_KEYS.meta);
    let meta = null;
    try { meta = metaRaw ? JSON.parse(metaRaw) : null; } catch (error) {}
    return {
      keys: m.AVATAR_STORE_KEYS,
      list: raw.list.map((r) => ({ avatarId: r.avatarId, source: r.source, label: r.label, version: r.version })),
      entries: raw.entries, counts: raw.counts,
      current: localStorage.getItem(m.AVATAR_STORE_KEYS.current),
      meta: meta ? { records: Object.keys(meta.records || {}), tombstones: Object.keys(meta.tombstones || {}) } : null,
      metaLen: metaRaw ? metaRaw.length : 0,
      metaFlags: window.__b038 ? window.__b038.scanSensitive(metaRaw || '') : null,
    };
  })()`);
}
async function idbSnapshot(marker = "") {
  return evaluate(`(async () => {
    const marker = ${JSON.stringify(marker)};
    const req = indexedDB.open('psyche-avatars-v1', 1);
    const db = await new Promise((resolve) => { req.onsuccess = () => resolve(req.result); req.onerror = () => resolve(null); req.onblocked = () => resolve(null); });
    if (!db) return { available: false, count: 0, ids: [], rows: [] };
    const rows = await new Promise((resolve) => {
      try {
        const tx = db.transaction('avatars', 'readonly');
        const q = tx.objectStore('avatars').getAll();
        q.onsuccess = () => resolve(q.result || []); q.onerror = () => resolve([]);
      } catch (error) { resolve([]); }
    });
    db.close();
    return {
      available: true, count: rows.length, ids: rows.map((r) => r.avatarId),
      rows: rows.map((r) => ({
        avatarId: r.avatarId, source: r.source, keys: Object.keys(r).sort(),
        hasTransparent: typeof r.transparentAsset === 'string' && r.transparentAsset.length > 0,
        hasLandmarks: Array.isArray(r.landmarks?.points) && r.landmarks.points.length >= 468,
        markerHit: marker ? JSON.stringify({ ...r, transparentAsset: '', previewImage: '', sourceImage: '' }).includes(marker) : false,
      })),
    };
  })()`);
}
async function ledger() {
  return evaluate(`(() => {
    const R = window.__b038 || {};
    const copy = (list) => (list || []).map((x) => ({ ...x }));
    const scans = (list) => (list || []).reduce((acc, item) => {
      const s = item.scan || {};
      acc.image += s.image ? 1 : 0; acc.features += s.features ? 1 : 0; acc.filename += s.filename ? 1 : 0;
      return acc;
    }, { image: 0, features: 0, filename: 0 });
    const fetches = copy(R.fetches), wsSent = copy(R.wsSent), beacons = copy(R.beacons), storageWrites = copy(R.storageWrites), idbLog = copy(R.idbLog), consoleLogs = copy(R.console), downloads = copy(R.downloads);
    const xhr = copy(R.xhr);
    const resourceEntries = (performance.getEntriesByType ? performance.getEntriesByType("resource") : [])
      .filter((entry) => entry.startTime + 1 >= (R.resetAt || 0))
      .filter((entry) => /^https?:/i.test(entry.name))
      .map((entry) => ({ name: entry.name, initiatorType: entry.initiatorType || "", startTime: Math.round(entry.startTime), transferSize: entry.transferSize || 0, scan: R.scanSensitive(entry.name) }));
    const categoryOf = (name) => {
      const bare = String(name).split("?")[0].toLowerCase();
      if (bare.includes("/forge/models/")) return "photo_model_asset";
      if (bare.includes("/assets/")) return "avatar_or_scene_asset";
      if (bare.includes("/api/") || bare.endsWith("/ready")) return "same_origin_api";
      if (bare.endsWith(".mjs") || bare.endsWith(".js")) return "same_origin_script";
      if ([".png", ".jpg", ".jpeg", ".webp", ".svg", ".css"].some((ext) => bare.endsWith(ext))) return "same_origin_static";
      return "other";
    };
    const resourceCategories = {};
    for (const entry of resourceEntries) { const key = categoryOf(entry.name); resourceCategories[key] = (resourceCategories[key] || 0) + 1; }
    return {
      counts: { fetch: fetches.length, wsSent: wsSent.length, beacon: beacons.length, xhr: xhr.length, storageWrites: storageWrites.length, idbPuts: idbLog.length, console: consoleLogs.length, downloads: downloads.length, resourceRequests: resourceEntries.length },
      scans: {
        fetch: scans(fetches), wsSent: scans(wsSent), beacon: scans(beacons), xhr: scans(xhr), resources: scans(resourceEntries), storageWrites: scans(storageWrites), console: scans(consoleLogs),
      },
      resourceCategories, resourceUrls: resourceEntries.map((x) => categoryOf(x.name) + " " + x.name.split("?")[0]),
      fetchUrls: fetches.map((x) => x.method + " " + x.url),
      wsSnippets: wsSent.map((x) => x.snippet.slice(0, 180)),
      storageKeys: storageWrites.map((x) => x.key + ":" + x.len),
      idbPuts: idbLog,
      console: consoleLogs.map((x) => x.level + ":" + x.text.slice(0, 120)),
      downloads,
      errors: copy(R.errors),
      filenameMarker: R.filenameMarker || "",
    };
  })()`);
}
async function telemetrySnapshot() {
  return evaluate(`(() => { try { return window.__psycheTelemetry && window.__psycheTelemetry.snapshot ? window.__psycheTelemetry.snapshot() : null; } catch (error) { return { error: String(error) }; } })()`);
}
function nodeScanSensitive(value, marker) {
  const s = typeof value === "string" ? value : JSON.stringify(value ?? null);
  return {
    image: /data:image\//i.test(s) || /iVBORw0KGgo/.test(s) || /base64,[A-Za-z0-9+/]{200,}/.test(s),
    features: /"transparentAsset"|"rigManifest"|"landmarks"|"anchors"|"recipe"/.test(s),
    filename: !!(marker && s.includes(marker)),
  };
}
function assertCleanScans(ledgerData, marker, label) {
  for (const [kind, scan] of Object.entries(ledgerData.scans || {})) {
    assert.equal(scan.image, 0, label + ": " + kind + " leaked image/base64");
    assert.equal(scan.filename, 0, label + ": " + kind + " leaked filename marker");
    if (kind !== "storageWrites") assert.equal(scan.features, 0, label + ": " + kind + " leaked features/recipe tokens");
  }
  assert.equal(ledgerData.downloads.length, 0, label + ": unexpected automatic export/download");
  const text = JSON.stringify(ledgerData.fetchUrls);
  assert.equal(text.includes(marker), false, label + ": filename marker in fetch URL");
  assert.equal(marker && JSON.stringify(ledgerData.storageKeys).includes(marker), false, label + ": filename marker in storage key");
}
async function statusWithCode(page, code) {
  return page.lookStatusData?.errorCode === code || page.renderError?.data?.errorCode === code || page.renderState?.code === code || page.storageState?.errorCode === code;
}

async function makeMarkerPhoto(caseName, run, tag = "") {
  const name = `synthetic-secret-${caseName.toLowerCase()}-r${run}${tag}.png`;
  const path = join(runtimeRoot, name);
  await copyFile(neutralPhoto, path);
  const marker = name.replace(/\.png$/, "");
  await evaluate(`window.__b038.resetLedger(${JSON.stringify(marker)}); true`);
  return { marker, path, name };
}

async function savePhotoThroughWizard(photo, { persist = true } = {}) {
  await openWizard();
  await uploadWizardPhoto(photo.path);
  await consentWizard();
  await clickSelector("#photo-wizard [data-pw-start]");
  const result = await waitWizardResult(24000);
  assert.equal(result.errorCode, null, "detection should succeed: " + JSON.stringify(result));
  assert.equal(result.applyHidden, false, "apply button visible after detection: " + JSON.stringify(result));
  assert.equal(result.pageOnlyHidden, false, "page-only button visible after detection");
  await clickSelector(persist ? "#photo-wizard [data-pw-apply]" : "#photo-wizard [data-pw-page-only]");
  await waitWizardClosed(12000);
  await sleep(250);
  return result;
}

function summarizeWizard(state) {
  return { title: state.title, errorCode: state.errorCode, message: state.message, applyHidden: state.applyHidden, pageOnlyHidden: state.pageOnlyHidden, renderRetryHidden: state.renderRetryHidden, renderError: state.renderError, autoRetries: state.autoRetries, renderRetries: state.renderRetries, steps: state.steps };
}

// ------------------------------------------------------------------ A027 runs
async function caseA027(run, baseDir) {
  const server = await startServer(baseDir);
  let extraScriptId = null;
  try {
    await resetClient(server);
    await loadApp(server);
    const photo = await makeMarkerPhoto("A027", run);
    if (run === 1) {
      // WebGL2 missing while opening the wizard; restore and retry succeeds.
      const before = await customState();
      assert.equal(before.look, "psyche", "existing usable built-in avatar before fault");
      const avatarBefore = await avatarCanvasStats();
      assert.ok(avatarBefore.opaqueRatio > 0.01, "built-in avatar visibly rendered before fault: " + JSON.stringify(avatarBefore));
      await openWizard();
      await uploadWizardPhoto(photo.path);
      await consentWizard();
      await evaluate("window.__b038.setWebGL2Null(true); true");
      await clickSelector("#photo-wizard [data-pw-start]");
      const failed = await waitWizardResult(12000);
      assert.equal(failed.resultError, "true", "WebGL2 missing fails detection");
      assert.equal(failed.errorCode, "webgl2_unavailable", "error enum: " + JSON.stringify(failed));
      assert.match(failed.message, /硬件加速|WebGL2/);
      assert.match(failed.message, /内置角色/, "alternative offered: " + failed.message);
      assert.equal(failed.applyHidden, true, "cannot apply/save failed detection");
      assert.equal(failed.pageOnlyHidden, true);
      assert.equal(failed.renderRetryHidden, false, "explicit retry entry offered");
      assert.equal(failed.renderError, "webgl2_unavailable");
      assert.equal(failed.autoRetries, "0");
      assert.equal(failed.renderRetries, "0");
      await sleep(450);
      const still = await wizardState();
      assert.equal(still.renderRetries, "0", "no auto retry loop");
      const midCustom = await customState();
      assert.equal(midCustom.look, "psyche", "trusted old avatar retained");
      const midIdb = await idbSnapshot(photo.marker);
      assert.equal(midIdb.count, 0, "failed detection wrote no archive");
      const avatarMid = await avatarCanvasStats();
      assert.ok(avatarMid.opaqueRatio > 0.01, "old avatar still visible (no blank screen): " + JSON.stringify(avatarMid));
      // Restore WebGL2 and use the explicit retry.
      await evaluate("window.__b038.setWebGL2Null(false); true");
      await clickSelector("#photo-wizard [data-pw-render-retry]");
      const ok = await waitWizardResult(24000);
      assert.equal(ok.errorCode, null, "retry after restoring WebGL2 succeeds: " + JSON.stringify(ok));
      assert.equal(ok.applyHidden, false);
      assert.equal(ok.renderRetries, "1", "user retry counted once");
      await clickSelector("#photo-wizard [data-pw-apply]");
      await waitWizardClosed(12000);
      await sleep(300);
      const final = await customState();
      assert.equal(final.look, "photo", "photo recovered after retry");
      assert.equal(final.storageState?.ok, true, "saved after retry: " + JSON.stringify(final.storageState));
      assert.equal(final.errors.length, 0, "no page errors: " + JSON.stringify(final.errors));
      return {
        variant: "run1: wizard WebGL2 缺失→报错并提示内置角色/保留旧形象→恢复 WebGL2 后显式重试成功",
        renderErrorEnum: failed.errorCode, autoRetries: 0, userRetries: 1,
        fallbackTarget: "psyche(ui retained)", oldAvatarVisible: avatarMid.opaqueRatio > 0.01,
        reusedTitle: ok.title, savedMode: final.storageState.mode, message: failed.message,
      };
    }
    if (run === 2) {
      // WebGL2 missing at page load with a saved photo: explicit fallback + archive preserved; retry restores.
      await savePhotoThroughWizard(photo, { persist: true });
      const saved = await customState();
      assert.equal(saved.look, "photo");
      const savedId = saved.storageState?.avatarId;
      assert.ok(savedId, "saved photo avatarId");
      const beforeIdb = await idbSnapshot(photo.marker);
      assert.equal(beforeIdb.count, 1);
      const addWebgl = await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: "window.__b038WebglNull = true;" });
      extraScriptId = addWebgl.identifier;
      await cdp.call("Page.reload", { ignoreCache: true });
      await waitFor(() => evaluate(`(() => {
        const c = window.__psycheAvatar;
        return !!(c && c.renderState && c.renderState().code === 'webgl2_unavailable');
      })()`), "restore failure state visible", 12000);
      await sleep(350);
      const fallback = await customState();
      assert.equal(fallback.renderState.code, "webgl2_unavailable", "restore failure enum: " + JSON.stringify(fallback.renderState));
      assert.equal(fallback.renderState.fallbackTarget, "psyche", "explicit fallback target");
      assert.equal(fallback.renderState.visible, true, "fallback visible state recorded");
      assert.equal(fallback.renderState.autoRetries, 0, "no auto retry loop");
      assert.equal(fallback.look, "psyche", "clearly fell back to built-in: " + JSON.stringify(fallback));
      assert.match(fallback.lookStatus, /webgl2_unavailable|内置角色/i);
      assert.equal(fallback.renderError.text.includes("内置角色"), true, "render error message names alternative: " + fallback.renderError.text);
      assert.equal(await evaluate("document.getElementById('avatar-render-error')?.hidden === false"), true, "render error element shown (not hidden)");
      assert.equal(fallback.toast.visible, true, "fallback toast visible");
      assert.match(fallback.toast.title, /照片形象恢复失败|webgl2_unavailable/);
      const avatarFb = await avatarCanvasStats();
      assert.ok(avatarFb.opaqueRatio > 0.01, "built-in avatar visibly rendered after fallback: " + JSON.stringify(avatarFb));
      const idbFb = await idbSnapshot(photo.marker);
      assert.equal(idbFb.count, 1, "saved archive preserved after failed restore");
      const storeFb = await storeSnapshot();
      assert.equal(storeFb.current, savedId, "saved pointer retained for retry");
      // Open custom dialog: visible error text + retry offered; then restore WebGL2 and retry.
      await openCustomUi();
      const dialogState = await customState();
      assert.equal(dialogState.renderError.visible, true, "visible render error text in custom dialog");
      assert.match(dialogState.renderError.text, /内置角色|psyche/);
      assert.equal(dialogState.renderRetryVisible, true, "visible retry control shown on fallback");
      await evaluate("window.__b038WebglNull = false; window.__b038.setWebGL2Null(false); true");
      try { await cdp.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: extraScriptId }); } catch (error) {}
      extraScriptId = null;
      await clickSelector("#avatar-render-retry");
      await waitFor(() => evaluate(`(() => { const c = window.__psycheAvatar; const s = c && c.renderState ? c.renderState() : null; return !!(s && s.code === null && document.getElementById('avatar')?.dataset.look === 'photo'); })()`), "photo restored after retry", 15000);
      await sleep(250);
      const recovered = await customState();
      assert.equal(recovered.renderError.visible, false, "error UI cleared after recovery");
      assert.match(recovered.lookStatus, /本机保存/);
      assert.equal(recovered.renderState.retryCount, 1, "explicit recovery retry counted");
      assert.equal(recovered.errors.length, 0, "no page errors: " + JSON.stringify(recovered.errors));
      return {
        variant: "run2: 载入时 WebGL2 缺失→明确回退内置角色并保留档案→恢复后点击重试恢复照片",
        restoreFailure: fallback.restoreState, renderErrorEnum: fallback.renderState.code, fallbackTarget: fallback.renderState.fallbackTarget,
        fallbackLook: fallback.look, archiveCount: idbFb.count, retryCount: recovered.renderState.retryCount,
      };
    }
    if (run === 3) {
      // Context lost on an active saved photo during preview switching; explicit fallback + archive kept; restore context & retry.
      await savePhotoThroughWizard(photo, { persist: true });
      const saved = await customState();
      assert.equal(saved.look, "photo");
      const savedId = saved.storageState.avatarId;
      await ensureSettingsOpen();
      const tryVisible = await evaluate("(() => { const b=document.getElementById('try-look'); return !!(b && !b.hidden); })()");
      assert.equal(tryVisible, true, "preview action available for active photo");
      await clickSelector("#try-look");
      await sleep(120);
      const lost = await evaluate("window.__b038.loseLastWebGL()");
      assert.equal(lost.ok, true, "real WEBGL_lose_context.loseContext invoked: " + JSON.stringify(lost));
      await waitFor(() => evaluate("window.__psycheAvatar?.renderState?.().code === 'webgl_context_lost'"), "context lost error state", 8000);
      await sleep(350);
      const failed = await customState();
      assert.equal(failed.renderState.code, "webgl_context_lost", "context-lost enum: " + JSON.stringify(failed.renderState));
      assert.equal(failed.renderState.fallbackTarget, "psyche");
      assert.equal(failed.renderState.autoRetries, 0, "no infinite auto retry");
      assert.equal(failed.look, "psyche", "explicitly fell back to built-in: " + JSON.stringify(failed));
      assert.equal(failed.renderError.visible, true, "visible render error");
      assert.match(failed.renderError.text, /webgl_context_lost|内置角色/);
      const avatarFb = await avatarCanvasStats();
      assert.ok(avatarFb.opaqueRatio > 0.01, "built-in avatar rendered after fallback: " + JSON.stringify(avatarFb));
      const shot = await screenshot("A027-run3-context-lost-fallback");
      const idbMid = await idbSnapshot(photo.marker);
      assert.equal(idbMid.count, 1, "archive preserved on context loss");
      const storeMid = await storeSnapshot();
      assert.equal(storeMid.current, savedId, "current pointer preserved");
      const wgl = await evaluate("window.__b038.webglState()");
      assert.ok(wgl.some((x) => x.lost === true), "real WebGL context is lost: " + JSON.stringify(wgl));
      await sleep(500);
      const wgl2 = await evaluate("window.__b038.webglState()");
      assert.equal(wgl2.length, wgl.length, "no automatic context/renderer retry loop");
      // Restore context through the real extension and use visible retry.
      const restored = await evaluate("window.__b038.restoreLastWebGL()");
      assert.equal(restored.ok, true, "restoreContext invoked");
      await waitFor(() => evaluate("window.__b038.webglState().some((x) => x.lostByTest && x.lost === false)"), "webgl context restored", 5000);
      await openCustomUi();
      assert.equal((await customState()).renderRetryVisible, true, "retry control visible after context loss");
      await clickSelector("#avatar-render-retry");
      await waitFor(() => evaluate("(() => { const c=window.__psycheAvatar; return !!(c && c.renderState().code === null && document.getElementById('avatar')?.dataset.look === 'photo'); })()"), "photo restored after context restore", 15000);
      await sleep(300);
      const recovered = await customState();
      assert.equal(recovered.renderError.visible, false);
      assert.match(recovered.lookStatus, /本机保存/);
      assert.equal(recovered.renderState.retryCount, 1);
      const avatarBack = await avatarCanvasStats();
      assert.ok(avatarBack.opaqueRatio > 0.01, "photo visibly rendered again: " + JSON.stringify(avatarBack));
      assert.equal(recovered.errors.length, 0, "no page errors: " + JSON.stringify(recovered.errors));
      return {
        variant: "run3: 活动照片预览时真实上下文丢失→明确回退内置角色且不自动重试→恢复上下文后重试恢复",
        renderErrorEnum: failed.renderState.code, fallbackTarget: failed.renderState.fallbackTarget, autoRetries: 0,
        retryCount: recovered.renderState.retryCount, archiveBeforeAfter: [idbMid.count, (await idbSnapshot(photo.marker)).count],
        webgl: await evaluate("window.__b038.webglState()"), screenshots: { fallback: shot },
      };
    }
    if (run === 4) {
      // First frame transparent during detection.
      const before = await customState();
      assert.equal(before.look, "psyche");
      const avatarPre = await avatarCanvasStats();
      assert.ok(avatarPre.opaqueRatio > 0.01, "built-in avatar visible before detection fault: " + JSON.stringify(avatarPre));
      await openWizard();
      await uploadWizardPhoto(photo.path);
      await consentWizard();
      await evaluate("window.__b038.setDrawNoop(true); true");
      await clickSelector("#photo-wizard [data-pw-start]");
      const failed = await waitWizardResult(20000);
      assert.equal(failed.resultError, "true", "transparent first frame rejected: " + JSON.stringify(failed));
      assert.equal(failed.errorCode, "first_frame_transparent", "transparent frame enum: " + JSON.stringify(failed));
      assert.match(failed.message, /全透明|首帧为空|内置角色/);
      assert.equal(failed.applyHidden, true, "cannot save unrendered candidate");
      assert.equal(failed.pageOnlyHidden, true);
      assert.equal(failed.renderRetryHidden, false);
      assert.equal(failed.renderError, "first_frame_transparent");
      assert.equal(failed.autoRetries, "0");
      assert.equal(failed.renderRetries, "0");
      await sleep(350);
      assert.equal((await wizardState()).renderRetries, "0", "no auto retry loop");
      const mid = await customState();
      assert.equal(mid.look, "psyche", "trusted old avatar retained");
      assert.equal((await idbSnapshot(photo.marker)).count, 0, "no archive written");
      const avatarMid = await avatarCanvasStats();
      assert.ok(avatarMid.opaqueRatio > 0.01, "old avatar still visible (pre=" + JSON.stringify(avatarPre) + "): " + JSON.stringify(avatarMid));
      await evaluate("window.__b038.setDrawNoop(false); true");
      await clickSelector("#photo-wizard [data-pw-render-retry]");
      const ok = await waitWizardResult(24000);
      assert.equal(ok.errorCode, null, "retry after restoring rendering succeeds: " + JSON.stringify(ok));
      assert.equal(ok.renderRetries, "1");
      await clickSelector("#photo-wizard [data-pw-apply]");
      await waitWizardClosed(12000);
      await sleep(300);
      const final = await customState();
      assert.equal(final.look, "photo");
      assert.equal(final.storageState?.ok, true);
      assert.equal(final.errors.length, 0);
      return { variant: "run4: 首帧透明（检测阶段）→报错并保留旧形象/不保存→恢复渲染后重试成功", renderErrorEnum: failed.errorCode, autoRetries: 0, userRetries: 1, fallbackTarget: "psyche(ui retained)", steps: failed.steps, savedMode: final.storageState.mode };
    }
    // run 5: first frame transparent at apply/preview stage (usePhotoRig frame validation)
    const before = await customState();
    assert.equal(before.look, "psyche");
    await openWizard();
    await uploadWizardPhoto(photo.path);
    await consentWizard();
    await clickSelector("#photo-wizard [data-pw-start]");
    const detected = await waitWizardResult(24000);
    assert.equal(detected.errorCode, null, "detection normal before apply-time fault: " + JSON.stringify(detected));
    await evaluate("window.__b038.setDrawNoop(true); true");
    await clickSelector("#photo-wizard [data-pw-apply]");
    const failed = await waitFor(async () => {
      const s = await wizardState();
      return s.errorCode === "first_frame_transparent" ? s : null;
    }, "apply-time transparent frame error", 8000);
    assert.equal(failed.title, "应用形象失败");
    assert.equal(failed.resultError, "true");
    assert.match(failed.message, /全透明|首帧为空|内置角色/);
    assert.equal(failed.applyHidden, true, "failed apply hides save buttons");
    assert.equal(failed.pageOnlyHidden, true);
    assert.equal(failed.renderRetryHidden, false, "retry entry offered");
    assert.equal(failed.renderError, "first_frame_transparent");
    assert.equal(failed.autoRetries, "0");
    const mid = await customState();
    assert.equal(mid.look, "psyche", "old trusted avatar retained after candidate apply failure");
    assert.equal(mid.storageState, null, "candidate not marked saved");
    assert.equal(mid.restoreFailure, null);
    assert.equal((await idbSnapshot(photo.marker)).count, 0);
    const midStore = await storeSnapshot();
    assert.equal(midStore.current, null);
    const avatarMid = await avatarCanvasStats();
    assert.ok(avatarMid.opaqueRatio > 0.01, "old avatar visible: " + JSON.stringify(avatarMid));
    await evaluate("window.__b038.setDrawNoop(false); true");
    await clickSelector("#photo-wizard [data-pw-render-retry]");
    const ok = await waitWizardResult(24000);
    assert.equal(ok.errorCode, null, "retry re-detect succeeds: " + JSON.stringify(ok));
    assert.equal(ok.renderRetries, "1");
    await clickSelector("#photo-wizard [data-pw-apply]");
    await waitWizardClosed(12000);
    await sleep(300);
    const final = await customState();
    assert.equal(final.look, "photo");
    assert.equal(final.storageState?.ok, true);
    assert.equal(final.errors.length, 0, "no page errors: " + JSON.stringify(final.errors));
    return { variant: "run5: 首帧透明（应用/预览阶段 usePhotoRig 校验）→不替换旧形象/不保存→重试成功", renderErrorEnum: failed.errorCode, autoRetries: 0, userRetries: 1, oldLookAfterThrow: mid.look, savedMode: final.storageState.mode };
  } finally {
    if (extraScriptId) { try { await cdp.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: extraScriptId }); } catch (error) {} }
    await server.stop();
  }
}

// ------------------------------------------------------------------ A028 runs
async function runA028Operation(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await resetClient(server);
    await loadApp(server);
    const photo = await makeMarkerPhoto("A028", run);
    await openCustomUi();
    if (run === 1) {
      await openWizard();
      await evaluate(`window.__b038.resetLedger(${JSON.stringify(photo.marker)}); true`);
      await uploadWizardPhoto(photo.path);
      const preview = await canvasPreviewStats("#pw-canvas");
      assert.equal(preview.exists, true);
      assert.ok(preview.nonzeroRatio > 0.05, "wizard preview actually rendered imported photo: " + JSON.stringify(preview));
      const uiNote = await evaluate("document.querySelector('#photo-wizard [data-pw-file-note]').textContent");
      assert.ok(uiNote.includes(photo.name), "filename shown only in local UI while choosing");
      await clickSelector("#photo-wizard [data-pw-close]");
      await waitWizardClosed(5000);
      await sleep(250);
      const led = await ledger();
      assertCleanScans(led, photo.marker, "A028 cancel");
      for (const [kind, count] of Object.entries(led.counts)) {
        if (kind === "fetch") continue;
        assert.equal(count, 0, "preview/cancel should not write/export/log (" + kind + "): " + JSON.stringify(led.counts));
      }
      const idb = await idbSnapshot(photo.marker);
      assert.equal(idb.count, 0, "cancel wrote no archive");
      const store = await storeSnapshot();
      assert.equal(store.list.length, 0);
      assert.equal(store.current, null);
      assert.equal(led.scans.storageWrites.filename, 0);
      const tele = await telemetrySnapshot();
      const teleScan = nodeScanSensitive(tele, photo.marker);
      assert.deepEqual(teleScan, { image: false, features: false, filename: false }, "telemetry clean after cancel: " + JSON.stringify(teleScan));
      const rawLocal = await evaluate(`(() => { const out={}; for (let i=0;i<localStorage.length;i+=1){ const k=localStorage.key(i); out[k]=localStorage.getItem(k); } return out; })()`);
      assert.deepEqual(nodeScanSensitive(rawLocal, photo.marker), { image: false, features: false, filename: false });
      const page = await customState();
      assert.equal(page.errors.length, 0, "no page errors: " + JSON.stringify(page.errors));
      return {
        variant: "run1: 导入并预览后取消", previewNonzero: +preview.nonzeroRatio.toFixed(3), ledgerCounts: led.counts, resourceCategories: led.resourceCategories, resourceUrls: led.resourceUrls, scans: led.scans,
        archiveCount: idb.count, storageList: store.list.length, telemetryClean: true, autoDownload: 0,
        note: "获取模型清单/脚本请求仅同源 GET；无图像/特征/配方/文件名出站",
      };
    }
    if (run === 2) {
      await openWizard();
      await evaluate(`window.__b038.resetLedger(${JSON.stringify(photo.marker)}); true`);
      await uploadWizardPhoto(photo.path);
      await consentWizard();
      await clickSelector("#photo-wizard [data-pw-start]");
      const result = await waitWizardResult(24000);
      assert.equal(result.errorCode, null, "page-only detection success: " + JSON.stringify(result));
      assert.equal(result.pageOnlyHidden, false);
      await clickSelector("#photo-wizard [data-pw-page-only]");
      await waitWizardClosed(12000);
      await sleep(300);
      const page = await customState();
      assert.equal(page.look, "photo", "page-only candidate visible in page");
      assert.equal(page.storageState?.mode, "page");
      assert.equal(page.storageState?.saved, false, "page-only not marked saved");
      assert.match(page.lookStatus, /仅本页/);
      assert.match(page.storageStatus.text, /仅在本页|仅本页/);
      assert.equal(page.storageStatus.data.saved, "false");
      const idb = await idbSnapshot(photo.marker);
      assert.equal(idb.count, 0, "page-only wrote no archive");
      const store = await storeSnapshot();
      assert.equal(store.list.length, 0, "no new archive in list");
      assert.equal(store.current, null, "no default pointer persisted");
      assert.equal(store.meta ? store.meta.records.length : 0, 0);
      const led = await ledger();
      assertCleanScans(led, photo.marker, "A028 page-only");
      assert.equal(led.counts.downloads, 0, "no automatic export");
      assert.equal(led.counts.idbPuts, 0, "page-only performed no IDB write: " + JSON.stringify(led.idbPuts));
      const storeKeys = store.keys;
      const metaWritten = led.storageKeys.some((entry) => entry.startsWith(storeKeys.meta + ":"));
      assert.equal(metaWritten, false, "page-only wrote no avatar archive metadata: " + JSON.stringify(led.storageKeys));
      const pointerWritten = led.storageKeys.some((entry) => entry.startsWith(storeKeys.current + ":"));
      assert.equal(pointerWritten, false, "page-only wrote no default avatar pointer: " + JSON.stringify(led.storageKeys));
      for (const kind of ["fetch", "wsSent", "beacon"]) {
        assert.equal(led.scans[kind].image, 0);
        assert.equal(led.scans[kind].features, 0);
        assert.equal(led.scans[kind].filename, 0);
      }
      const tele = await telemetrySnapshot();
      assert.deepEqual(nodeScanSensitive(tele, photo.marker), { image: false, features: false, filename: false });
      const avatar = await avatarCanvasStats();
      assert.ok(avatar.opaqueRatio > 0.01, "page-only photo visibly rendered: " + JSON.stringify(avatar));
      const stats = await server.stats();
      assert.equal(stats.requests.some((r) => r.path.includes(photo.marker)), false, "server never received filename");
      assert.equal(stats.requests.some((r) => r.method !== "GET" && r.path.startsWith("/api/avatars")), false, "no avatar upload endpoint");
      assert.equal(page.errors.length, 0, "no page errors: " + JSON.stringify(page.errors));
      return {
        variant: "run2: 仅本页使用", storageMode: page.storageState.mode, saved: page.storageState.saved,
        archiveCount: idb.count, storageList: 0, pointer: null, ledgerCounts: led.counts, resourceCategories: led.resourceCategories, resourceUrls: led.resourceUrls, scans: led.scans,
        fetchCategories: [...new Set(led.fetchUrls.map((x) => x.split(" ")[1].split("?")[0].replace(/\/web\/avatar-preview\/.*/, "/web/avatar-preview/*")))],
        telemetryClean: true, autoDownload: 0,
      };
    }
    // run 3: explicit save
    await openWizard();
    await evaluate(`window.__b038.resetLedger(${JSON.stringify(photo.marker)}); true`);
    await uploadWizardPhoto(photo.path);
    await consentWizard();
    await clickSelector("#photo-wizard [data-pw-start]");
    const result = await waitWizardResult(24000);
    assert.equal(result.errorCode, null, "explicit save detection success: " + JSON.stringify(result));
    await clickSelector("#photo-wizard [data-pw-apply]");
    await waitWizardClosed(12000);
    await sleep(350);
    const page = await customState();
    assert.equal(page.look, "photo");
    assert.equal(page.storageState?.ok, true, "explicit save verified: " + JSON.stringify(page.storageState));
    assert.equal(page.storageState?.mode, "idb");
    assert.equal(page.storageState?.verified, true);
    assert.match(page.lookStatus, /本机保存/);
    assert.equal(page.storageStatus.data.saved, "true");
    const idb = await idbSnapshot(photo.marker);
    assert.equal(idb.count, 1, "exactly one local archive written");
    assert.equal(idb.rows[0].source, "photo");
    assert.equal(idb.rows[0].hasTransparent, true);
    assert.equal(idb.rows[0].hasLandmarks, true);
    assert.equal(idb.rows[0].markerHit, false, "filename not stored in archive record");
    assert.equal(idb.rows[0].keys.some((k) => /filename|fileName|file$/.test(k)), false, "no filename field in record");
    const store = await storeSnapshot();
    assert.equal(store.current, idb.ids[0], "default pointer persisted locally");
    assert.equal(store.list.length, 1);
    assert.equal(store.meta ? store.meta.records.length : 0, 0, "primary store used; local fallback index empty");
    assert.deepEqual(store.metaFlags, { image: false, features: false, filename: false }, "fallback meta has no image/features/filename");
    const led = await ledger();
    assertCleanScans(led, photo.marker, "A028 explicit save");
    assert.equal(led.counts.downloads, 0, "explicit save did not auto-export");
    assert.equal(led.counts.idbPuts, 1, "one local IDB put: " + JSON.stringify(led.idbPuts));
    assert.equal(led.counts.beacon, 0, "no beacon outbound");
    for (const kind of ["fetch", "wsSent"]) {
      assert.equal(led.scans[kind].image, 0, kind + " image leak");
      assert.equal(led.scans[kind].features, 0, kind + " features leak");
      assert.equal(led.scans[kind].filename, 0, kind + " filename leak");
    }
    // storage writes after detection: only the local pointer key (no image/features/filename).
    assert.equal(led.scans.storageWrites.image, 0);
    assert.equal(led.scans.storageWrites.filename, 0);
    assert.equal(led.scans.console.image + led.scans.console.filename + led.scans.console.features, 0, "console/debug logs carry no photo data");
    const tele = await telemetrySnapshot();
    assert.deepEqual(nodeScanSensitive(tele, photo.marker), { image: false, features: false, filename: false });
    const stats = await server.stats();
    assert.equal(stats.requests.some((r) => JSON.stringify(r).includes(photo.marker)), false, "server never received filename");
    assert.equal(stats.requests.some((r) => r.path.includes("/api/avatars")), false, "no avatar upload endpoint called");
    assert.equal(page.errors.length, 0, "no page errors: " + JSON.stringify(page.errors));
    return {
      variant: "run3: 明确保存（仅本机）", storageMode: page.storageState.mode, saved: page.storageState.saved, verified: page.storageState.verified,
      archiveCount: idb.count, pointer: store.current === idb.ids[0], ledgerCounts: led.counts, resourceCategories: led.resourceCategories, resourceUrls: led.resourceUrls, scans: led.scans, idbRecord: { keys: idb.rows[0].keys, hasTransparent: idb.rows[0].hasTransparent, hasLandmarks: idb.rows[0].hasLandmarks, markerHit: idb.rows[0].markerHit },
      fetchUrls: led.fetchUrls, storageWriteKeys: led.storageKeys, consoleLogs: led.console, telemetryClean: true, autoDownload: 0,
    };
  } finally { await server.stop(); }
}
async function caseA028(run, baseDir) {
  const out = await runA028Operation(run, baseDir);
  return out;
}

// ------------------------------------------------------------------ A032 runs
async function caseA032(run, baseDir) {
  const server = await startServer(baseDir);
  let persistentScriptId = null;
  try {
    await resetClient(server);
    await loadApp(server);
    const photo = await makeMarkerPhoto("A032", run);
    // Existing valid avatar saved normally first.
    await savePhotoThroughWizard(photo, { persist: true });
    const oldState = await customState();
    assert.equal(oldState.look, "photo", "existing legal avatar active");
    assert.equal(oldState.storageState?.ok, true, "existing legal avatar saved");
    const oldId = oldState.storageState.avatarId;
    const oldIdb = await idbSnapshot(photo.marker);
    assert.equal(oldIdb.count, 1);
    const store0 = await storeSnapshot();
    const metaKey = store0.keys.meta;
    const oldAvatarBefore = await avatarCanvasStats();

    if (run === 1) {
      // Primary store write full; local fallback available.
      await evaluate("window.__b038.idbFailPut = true; true");
      const newResult = await savePhotoThroughWizard(photo, { persist: true });
      const after = await customState();
      assert.equal(after.look, "photo");
      assert.equal(after.storageState?.ok, true, "fallback save must be verified and reported: " + JSON.stringify(after.storageState));
      assert.equal(after.storageState?.mode, "local", "mode local fallback");
      assert.equal(after.storageState?.verified, true, "readback verified");
      assert.equal(after.storageState?.errors?.idb, "quota_exceeded", "primary error code recorded: " + JSON.stringify(after.storageState));
      assert.match(after.lookStatus, /回退存储/);
      assert.match(after.lookStatus, /本机保存/);
      assert.equal(after.lookStatusData.saved, "true");
      assert.equal(after.storageStatus.data.mode, "local");
      assert.equal(after.storageStatus.data.verified, "true");
      assert.equal(after.storageStatus.data.saved, "true");
      assert.equal(after.storageStatus.data.errorCode, "");
      const newId = after.storageState.avatarId;
      assert.notEqual(newId, oldId);
      assert.deepEqual(after.storageState.counts.before, { idb: 1, local: 0, tombstones: 0 });
      assert.deepEqual(after.storageState.counts.after, { idb: 1, local: 1, tombstones: 0 });
      const idb1 = await idbSnapshot(photo.marker);
      assert.deepEqual(idb1.ids, [oldId], "primary unchanged with old archive");
      const store1 = await storeSnapshot();
      assert.ok(store1.list.some((x) => x.avatarId === oldId), "old archive still listed");
      assert.ok(store1.list.some((x) => x.avatarId === newId), "new archive listed from fallback");
      assert.deepEqual(store1.meta?.records || [], [newId], "fallback holds only the new candidate");
      assert.equal(store1.current, newId);
      // Refresh while primary is still full (persistent fault flag).
      const addIdbFail = await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: "window.__b038IdbFailPut = true;" });
      persistentScriptId = addIdbFail.identifier;
      await cdp.call("Page.reload", { ignoreCache: true });
      await waitFor(() => evaluate("!!(window.__psycheAvatar && document.getElementById('avatar')?.dataset.look === 'photo')"), "new candidate restored from fallback after reload", 15000);
      await sleep(350);
      const reloaded = await customState();
      assert.equal(reloaded.look, "photo", "fallback-saved candidate restored after reload");
      assert.match(reloaded.lookStatus, /本机保存/);
      const store2 = await storeSnapshot();
      assert.equal(store2.current, newId, "pointer survived reload");
      assert.ok(store2.list.some((x) => x.avatarId === oldId), "old archive still recoverable after reload");
      assert.ok(store2.list.some((x) => x.avatarId === newId), "new archive readable after reload");
      // Old archive recoverable: open custom and click the old card's restore button.
      await openCustomUi();
      const cards = (await customState()).savedCards;
      assert.equal(cards.length, 2, "both archives shown: " + JSON.stringify(cards));
      // Records are sorted newest first: new candidate is first, old archive second.
      await evaluate("document.querySelectorAll('#saved-grid .saved-card')[1].querySelector('button').click(); true");
      await waitFor(() => evaluate(`window.__psycheAvatar?.storageState?.()?.avatarId === ${JSON.stringify(oldId)} || document.getElementById('avatar')?.dataset.look === 'photo'`), "old archive restore", 12000);
      await sleep(300);
      const storeOld = await storeSnapshot();
      assert.equal(storeOld.current, oldId, "old archive restored as current");
      assert.ok(storeOld.list.some((x) => x.avatarId === oldId) && storeOld.list.some((x) => x.avatarId === newId), "both archives preserved");
      await evaluate("window.__b038IdbFailPut = false; true").catch(() => {});
      const errors = (await customState()).errors;
      assert.equal(errors.length, 0, "no page errors: " + JSON.stringify(errors));
      return {
        variant: "run1: 主库写满→回退存储回读校验后提示已保存→刷新恢复新候选→旧档仍可恢复",
        mode: after.storageState.mode, primaryError: after.storageState.errors.idb,
        counts: after.storageState.counts, newId, oldId, reloadedLook: reloaded.look, restoredOldPointer: storeOld.current === oldId,
        archiveCountsAfter: storeOld.counts, screenshot: null,
      };
    }
    if (run === 2) {
      // Fallback storage full; primary store works.
      await evaluate(`window.__b038.storageBlockKey = ${JSON.stringify(metaKey)}; window.__b038.storageBlock = true; true`);
      const newResult = await savePhotoThroughWizard(photo, { persist: true });
      const after = await customState();
      assert.equal(after.look, "photo");
      assert.equal(after.storageState?.ok, true, "primary save verified despite fallback full: " + JSON.stringify(after.storageState));
      assert.equal(after.storageState?.mode, "idb");
      assert.equal(after.storageState?.verified, true);
      assert.match(after.lookStatus, /主库/);
      assert.match(after.lookStatus, /本机保存/);
      assert.equal(after.lookStatusData.saved, "true");
      assert.equal(after.storageStatus.data.mode, "idb");
      assert.equal(after.storageStatus.data.saved, "true");
      assert.equal(after.storageStatus.data.verified, "true");
      const newId = after.storageState.avatarId;
      assert.notEqual(newId, oldId);
      assert.deepEqual(after.storageState.counts.before, { idb: 1, local: 0, tombstones: 0 });
      assert.deepEqual(after.storageState.counts.after, { idb: 2, local: 0, tombstones: 0 });
      const idb1 = await idbSnapshot(photo.marker);
      assert.equal(idb1.count, 2);
      assert.ok(idb1.ids.includes(oldId) && idb1.ids.includes(newId));
      const store1 = await storeSnapshot();
      assert.equal(store1.current, newId);
      assert.equal(store1.list.length, 2);
      // Reload with fallback still blocked (persist script) to prove primary restore works alone.
      const addStorageBlock = await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: `window.__b038StorageBlockKey = ${JSON.stringify(metaKey)};` });
      persistentScriptId = addStorageBlock.identifier;
      await cdp.call("Page.reload", { ignoreCache: true });
      await waitFor(() => evaluate("!!(window.__psycheAvatar && document.getElementById('avatar')?.dataset.look === 'photo')"), "photo restored from primary after reload", 15000);
      await sleep(300);
      const reloaded = await customState();
      assert.equal(reloaded.look, "photo");
      assert.match(reloaded.lookStatus, /本机保存/);
      const store2 = await storeSnapshot();
      assert.equal(store2.current, newId);
      assert.equal(store2.list.length, 2);
      assert.equal(reloaded.errors.length, 0, "no page errors: " + JSON.stringify(reloaded.errors));
      return {
        variant: "run2: 回退存储写满→主库回读校验后提示已保存→刷新从主库恢复且旧档保留",
        mode: after.storageState.mode, counts: after.storageState.counts, newId, oldId,
        primaryIds: idb1.ids, reloadedLook: reloaded.look, archiveCountsAfter: store2.counts, screenshot: null,
      };
    }
    if (run === 3) {
      // Both stores full: explicit page-only status + retry entry; refresh restores old archive.
      await evaluate(`window.__b038.idbFailPut = true; window.__b038.storageBlockKey = ${JSON.stringify(metaKey)}; window.__b038.storageBlock = true; true`);
      const newResult = await savePhotoThroughWizard(photo, { persist: true });
      const failed = await customState();
      assert.equal(failed.look, "photo", "candidate remains usable on the page");
      assert.equal(failed.storageState?.ok, false, "must NOT report saved: " + JSON.stringify(failed.storageState));
      assert.equal(failed.storageState?.mode, "none");
      assert.equal(failed.storageState?.verified, false);
      assert.equal(failed.storageState?.errorCode, "both_stores_full", "explicit error enum: " + JSON.stringify(failed.storageState));
      assert.deepEqual(failed.storageState?.errors, { idb: "quota_exceeded", local: "quota_exceeded" });
      assert.deepEqual(failed.storageState.counts.before, { idb: 1, local: 0, tombstones: 0 });
      assert.deepEqual(failed.storageState.counts.after, { idb: 1, local: 0, tombstones: 0 });
      assert.match(failed.lookStatus, /仅本页/);
      assert.match(failed.lookStatus, /both_stores_full/);
      assert.equal(failed.lookStatusData.saved, "false");
      assert.equal(failed.storageStatus.visible, true, "visible storage status");
      assert.match(failed.storageStatus.text, /仅在本页使用|未保存/);
      assert.match(failed.storageStatus.text, /both_stores_full/);
      assert.equal(failed.storageStatus.data.saved, "false");
      assert.equal(failed.storageStatus.data.verified, "false");
      assert.equal(failed.storageStatus.data.errorCode, "both_stores_full");
      assert.equal(failed.saveRetryVisible, true, "retry save offered");
      assert.match(failed.toast.title, /未保存|both_stores_full/);
      const newId = failed.storageState.avatarId;
      assert.notEqual(newId, oldId);
      const idbFail = await idbSnapshot(photo.marker);
      assert.deepEqual(idbFail.ids, [oldId], "no partial write; old archive intact");
      const storeFail = await storeSnapshot();
      assert.equal(storeFail.current, oldId, "default pointer not overwritten by failed save");
      assert.deepEqual(storeFail.list.map((x) => x.avatarId), [oldId]);
      assert.equal(storeFail.meta ? storeFail.meta.records.length : 0, 0, "no fallback record written");
      const shot = await screenshot("A032-run3-both-full-page-only");
      // Refresh: old archive must be restored and usable.
      await cdp.call("Page.reload", { ignoreCache: true });
      await waitFor(() => evaluate("!!(window.__psycheAvatar && document.getElementById('avatar')?.dataset.look === 'photo')"), "old archive restored after failed save + refresh", 15000);
      await sleep(350);
      const reloaded = await customState();
      assert.equal(reloaded.look, "photo", "old archive restored after refresh");
      assert.match(reloaded.lookStatus, /本机保存/);
      assert.equal(reloaded.storageState, null, "fresh page did not claim new save");
      const storeAfter = await storeSnapshot();
      assert.equal(storeAfter.current, oldId);
      assert.deepEqual(storeAfter.list.map((x) => x.avatarId), [oldId]);
      const avatarAfter = await avatarCanvasStats();
      assert.ok(avatarAfter.opaqueRatio > 0.01, "restored old archive visibly rendered: " + JSON.stringify(avatarAfter));
      assert.equal(reloaded.errors.length, 0, "no page errors: " + JSON.stringify(reloaded.errors));
      return {
        variant: "run3: 双库写满→明确仅本页+重试入口（绝不报已保存）→刷新恢复旧档",
        errorCode: failed.storageState.errorCode, errors: failed.storageState.errors, mode: failed.storageState.mode,
        counts: failed.storageState.counts, pointerKept: storeFail.current === oldId, retryVisible: failed.saveRetryVisible,
        reloadedLook: reloaded.look, reloadedPointer: storeAfter.current === oldId, screenshots: { pageOnly: shot },
      };
    }
    // run 4: both stores full, then lift faults and retry successfully.
    await evaluate(`window.__b038.idbFailPut = true; window.__b038.storageBlockKey = ${JSON.stringify(metaKey)}; window.__b038.storageBlock = true; true`);
    await savePhotoThroughWizard(photo, { persist: true });
    const failed = await customState();
    assert.equal(failed.storageState?.ok, false);
    assert.equal(failed.storageState?.errorCode, "both_stores_full");
    const newId = failed.storageState.avatarId;
    assert.equal(failed.saveRetryVisible, true);
    assert.equal((await storeSnapshot()).current, oldId);
    // Lift faults and click the visible retry.
    await evaluate("window.__b038.idbFailPut = false; window.__b038.storageBlock = false; true");
    await openCustomUi();
    assert.equal((await customState()).saveRetryVisible, true, "retry button visible");
    await clickSelector("#avatar-save-retry");
    await waitFor(async () => {
      const st = await evaluate("window.__psycheAvatar?.storageState?.() || null");
      return st && st.ok === true && st.verified === true ? st : null;
    }, "retry save verified", 8000);
    await sleep(250);
    const retried = await customState();
    assert.equal(retried.storageState.ok, true);
    assert.equal(retried.storageState.mode, "idb");
    assert.equal(retried.storageState.verified, true);
    assert.equal(retried.storageState.avatarId, newId);
    assert.match(retried.lookStatus, /本机保存/);
    assert.match(retried.lookStatus, /回读通过/);
    assert.equal(retried.lookStatusData.saved, "true");
    assert.equal(retried.storageStatus.data.saved, "true");
    assert.equal(retried.storageStatus.data.verified, "true");
    assert.equal(retried.saveRetryVisible, false, "retry entry cleared after success");
    assert.deepEqual(retried.storageState.counts.before, { idb: 1, local: 0, tombstones: 0 });
    assert.deepEqual(retried.storageState.counts.after, { idb: 2, local: 0, tombstones: 0 });
    const idbAfter = await idbSnapshot(photo.marker);
    assert.equal(idbAfter.count, 2);
    assert.ok(idbAfter.ids.includes(oldId) && idbAfter.ids.includes(newId));
    const storeAfter = await storeSnapshot();
    assert.equal(storeAfter.current, newId);
    assert.equal(storeAfter.list.length, 2);
    // Refresh restores the retried candidate; old archive remains.
    await cdp.call("Page.reload", { ignoreCache: true });
    await waitFor(() => evaluate("!!(window.__psycheAvatar && document.getElementById('avatar')?.dataset.look === 'photo')"), "retried candidate restored after refresh", 15000);
    await sleep(300);
    const reloaded = await customState();
    assert.equal(reloaded.look, "photo");
    assert.match(reloaded.lookStatus, /本机保存/);
    const storeFinal = await storeSnapshot();
    assert.equal(storeFinal.current, newId);
    assert.equal(storeFinal.list.length, 2);
    assert.equal(reloaded.errors.length, 0, "no page errors: " + JSON.stringify(reloaded.errors));
    return {
      variant: "run4: 双库写满→仅本页+重试入口→解除写满后重试保存成功并回读校验→刷新恢复新候选、旧档保留",
      errorCodeBefore: failed.storageState.errorCode, modeAfter: retried.storageState.mode, verified: retried.storageState.verified,
      counts: retried.storageState.counts, newId, oldId, reloadedLook: reloaded.look, archiveCount: storeFinal.list.length,
    };
  } finally {
    if (persistentScriptId) { try { await cdp.call("Page.removeScriptToEvaluateOnNewDocument", { identifier: persistentScriptId }); } catch (error) {} }
    await server.stop();
  }
}

const RUNNERS = { A027: caseA027, A028: caseA028, A032: caseA032 };

await mkdir(runtimeRoot, { recursive: true });
const tmpBase = await mkdtemp(join(runtimeRoot, "pb-"));
const profile = await mkdtemp(join(runtimeRoot, "pbr-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-gpu", "--enable-unsafe-swiftshader", "--disable-extensions", "--disable-background-timer-throttling",
  "--autoplay-policy=no-user-gesture-required", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=1600,900", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { windowsHide: true, stdio: "ignore" });

const results = [];
let fatal = null;
try {
  const debugPort = await waitFor(async () => {
    try { return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0]; }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "DevTools", 15000);
  const targets = await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json();
  cdp = await openCdp(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("DOM.enable");
  await setViewport(1600, 900);
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: "(" + installObserver + ")()" });
  evaluate = async (expression, userGesture = false) => {
    const reply = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
    if (reply.exceptionDetails) {
      throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
    }
    return reply.result.value;
  };
  for (const name of cases) {
    const runs = PLAN[name];
    assert.ok(RUNNERS[name], "unknown case " + name);
    for (let run = 1; run <= runs; run += 1) {
      if (selectedRuns && !selectedRuns.includes(run)) continue;
      try {
        const evidence = await RUNNERS[name](run, tmpBase);
        results.push({ case: name, run, ok: true, evidence });
        console.log(`${name} run ${run}/${runs}: ok`);
      } catch (error) {
        let debug = null;
        try { debug = { custom: await customState(), wizard: await wizardState(), ledger: await ledger() }; }
        catch (debugError) { debug = { debugError: String(debugError) }; }
        results.push({ case: name, run, ok: false, error: String((error && error.stack) || error), debug });
        console.log(`${name} run ${run}/${runs}: FAIL ${error.message}`);
      }
    }
  }
} catch (error) {
  fatal = String((error && error.stack) || error);
} finally {
  try { cdp?.close(); } catch (error) {}
  try { browser.kill(); } catch (error) {}
  try { spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch (error) {}
  await sleep(250);
  await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
const failed = results.filter((r) => !r.ok);
const summary = {
  generatedAt: new Date().toISOString(),
  cases, totalPlanned, total: results.length,
  passed: results.length - failed.length, failed: failed.length,
  fatal, results,
};
if (args.out) await writeFile(args.out, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({ total: summary.total, planned: totalPlanned, passed: summary.passed, failed: summary.failed, fatal: summary.fatal }));
if (fatal || failed.length || results.length !== totalPlanned) process.exit(1);
