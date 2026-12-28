// B033 acceptance: production v4 page in headless Chrome via CDP.
// Covers all P0 in B033: U080, U081, U082, U083, U084, U085.
// Development verification reduced runs (authorized 2026-12-24): original
// runs U080=3,U081=5,U082=3,U083=3,U084=3,U085=3 -> 2/3/2/2/2/2 branches.
// Usage: node tests/browser/b033_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U080] [--chrome=<path>] [--runtime=<dir>]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const runtimeRoot = resolve(args.runtime || process.env.PSYCHE_B030_RUNTIME || join(tmpdir(), "psyche-b030-runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

// 开发验证降轮次（2026-12-24 授权）：原 runs 列 U032=5/U033=3/U034=3/U036=3/U041=3/U042=3
// 保持 cases/ui.tsv 不变；本轮保留关键分支与代表样本。
const PLAN = { U080: 2, U081: 3, U082: 2, U083: 2, U084: 2, U085: 2 };
const SHOT_ALLOW = new Set(["U080-run1-geo", "U082-run1-actions", "U084-run1-preview", "U085-run1-profile"]);
const cases = args.case ? args.case.split(",").map((s) => s.trim()) : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b033_server.py")), "缺少 b033_server.py");

async function waitFor(check, label, timeout = 12000, interval = 25) {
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
        }, 20000);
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
  const R = window.__b030 = {
    fetches: [], sockets: [], wsSent: [], wsMessages: [], errors: [],
    previewRequests: [], previewAborts: [], pendingPreview: {}, previewPolicy: {},
    urlCreates: [], urlRevokes: [], urlSeq: 0,
    audioInstances: [], audioEvents: [], audioPlayModes: [],
    audioSourceStarts: [], contexts: [],
    gum: [], storageWrites: [], geo: [], geoMode: 'deny', weatherRequests: [], weatherMock: true,
  };
  function makePreviewResponse({ status = 200, error = false } = {}) {
    if (error) {
      return new Response(JSON.stringify({ error: { message: "当前语音服务暂不可用。" } }), {
        status, headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(new Blob([new Uint8Array([82, 73, 70, 70, 36, 0, 0, 0, 87, 65, 86, 69])], { type: "audio/wav" }), {
      status: 200, headers: { "Content-Type": "audio/wav" },
    });
  }
  function makeWeatherResponse(url) {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const utc = now.getUTCFullYear() + "-" + pad(now.getUTCMonth() + 1) + "-" + pad(now.getUTCDate()) + "T" + pad(now.getUTCHours()) + ":" + pad(now.getUTCMinutes());
    if (/geocoding-api\.open-meteo\.com/.test(url)) {
      return new Response(JSON.stringify({ results: [
        { name: "成都", latitude: 30.67, longitude: 104.07 },
        { name: "昆明", latitude: 25.04, longitude: 102.71 },
      ] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({
      current: { weather_code: 1, temperature_2m: 18, is_day: 1, time: utc },
      utc_offset_seconds: 28800, timezone: "Asia/Shanghai",
      daily: { sunrise: [utc.slice(0, 10) + "T06:30"], sunset: [utc.slice(0, 10) + "T19:40"] },
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  // ---- Preview fetch policy + normal fetch log ----
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || String(input);
    const method = (init && init.method) || (input && input.method) || "GET";
    const match = String(url).match(/\/api\/voices\/([^/]+)\/preview(?:\?|$)/);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const rec = {
        id, url: String(url), method, at: performance.now(),
        seq: R.previewRequests.length + 1, aborted: false, abortedAt: null,
        resolvedAt: null, rejectedAt: null, status: null, error: null,
      };
      R.previewRequests.push(rec);
      const signal = init && init.signal;
      const markAbort = () => {
        if (rec.aborted) return;
        rec.aborted = true; rec.abortedAt = performance.now();
        R.previewAborts.push({ id, seq: rec.seq, at: performance.now() });
      };
      if (signal) {
        if (signal.aborted) markAbort();
        else signal.addEventListener("abort", markAbort, { once: true });
      }
      const policy = (R.previewPolicy && R.previewPolicy[id]) || "pass";
      if (policy === "hold") {
        return new Promise((resolveFetch, rejectFetch) => {
          R.pendingPreview[id] = R.pendingPreview[id] || [];
          R.pendingPreview[id].push({ rec, resolveFetch, rejectFetch });
        });
      }
      if (policy === "resolve") {
        rec.resolvedAt = performance.now(); rec.status = 200;
        return Promise.resolve(makePreviewResponse({}));
      }
      if (policy === "error") {
        rec.resolvedAt = performance.now(); rec.status = 503;
        return Promise.resolve(makePreviewResponse({ status: 503, error: true }));
      }
      if (policy === "reject") {
        rec.rejectedAt = performance.now();
        return Promise.reject(new TypeError("simulated preview network failure"));
      }
      const pending = origFetch.apply(this, arguments);
      return pending.then((res) => {
        rec.resolvedAt = performance.now(); rec.status = res.status; return res;
      }, (err) => {
        rec.rejectedAt = performance.now(); rec.error = String(err); throw err;
      });
    }
    const rec = { url: String(url), method, at: performance.now(), doneAt: null, status: null, error: null };
    R.fetches.push(rec);
    if (/open-meteo\.com/.test(String(url)) && R.weatherMock !== false) {
      rec.doneAt = performance.now(); rec.status = 200;
      R.weatherRequests.push({ url: String(url), at: performance.now(), mocked: true });
      return Promise.resolve(makeWeatherResponse(String(url)));
    }
    let result;
    try { result = origFetch.apply(this, arguments); }
    catch (error) { rec.error = String(error); rec.doneAt = performance.now(); throw error; }
    return result.then((response) => {
      rec.doneAt = performance.now(); rec.status = response.status;
      if (/\.wav(\?|$)/.test(String(url))) {
        try {
          const original = response.arrayBuffer.bind(response);
          Object.defineProperty(response, "arrayBuffer", {
            configurable: true,
            value: async function () {
              const buffer = await original();
              try { buffer.__url = new URL(String(url), location.href).href; }
              catch (error) { try { buffer.__url = String(url); } catch (e) {} }
              return buffer;
            },
          });
        } catch (error) {}
      }
      return response;
    }, (error) => {
      rec.error = String(error); rec.doneAt = performance.now(); throw error;
    });
  };
  R.resolvePreview = function (id, index = 0, opts = {}) {
    const queue = R.pendingPreview[id] || [];
    const entry = queue.splice(index, 1)[0];
    if (!entry) return false;
    const response = makePreviewResponse(opts);
    entry.rec.resolvedAt = performance.now(); entry.rec.status = response.status;
    entry.resolveFetch(response);
    return true;
  };
  R.rejectPreview = function (id, index = 0) {
    const queue = R.pendingPreview[id] || [];
    const entry = queue.splice(index, 1)[0];
    if (!entry) return false;
    entry.rec.rejectedAt = performance.now();
    entry.rejectFetch(new TypeError("simulated preview network failure"));
    return true;
  };
  R.setPreviewPolicy = function (policy) { R.previewPolicy = Object.assign({}, policy || {}); return true; };
  R.setAudioPlayModes = function (modes) { R.audioPlayModes = (modes || []).slice(); return true; };
  R.resolveAudioPlay = function (id) {
    const audio = R.audioInstances.find((item) => item.id === Number(id));
    if (!audio || !audio.__resolvePlay) return false;
    audio.__resolvePlay();
    return true;
  };
  R.emitAudioEnded = function (id) {
    const audio = R.audioInstances.find((item) => item.id === Number(id));
    if (!audio) return false;
    audio.emitEnded();
    return true;
  };
  // ---- Object URL ledger ----
  if (window.URL && URL.createObjectURL) {
    URL.createObjectURL = function (blob) {
      const url = "blob:psyche-b030-" + (++R.urlSeq);
      R.urlCreates.push({ url, at: performance.now(), size: blob && blob.size != null ? blob.size : null });
      return url;
    };
    URL.revokeObjectURL = function (url) {
      R.urlRevokes.push({ url: String(url), at: performance.now() });
    };
  }
  // ---- Tracked Audio element ----
  function TrackedAudio(url) {
    this.id = R.audioInstances.length + 1;
    this.url = url == null ? "" : String(url);
    this.volume = 1;
    this.paused = true;
    this.ended = false;
    this.playCalls = 0;
    this.pausedCount = 0;
    this.listeners = { ended: [] };
    this.__mode = R.audioPlayModes.shift() || "resolve";
    this.__resolvePlay = null;
    this.__rejectPlay = null;
    R.audioInstances.push(this);
  }
  TrackedAudio.prototype.addEventListener = function (type, fn) {
    if (type === "ended" && typeof fn === "function") this.listeners.ended.push(fn);
  };
  TrackedAudio.prototype.removeEventListener = function (type, fn) {
    if (type !== "ended") return;
    const list = this.listeners.ended;
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  };
  TrackedAudio.prototype.play = function () {
    this.playCalls += 1;
    this.paused = false;
    R.audioEvents.push({ type: "play", id: this.id, url: this.url, at: performance.now(), volume: this.volume });
    if (this.__mode === "reject") {
      this.paused = true;
      return Promise.reject(new DOMException("blocked", "NotAllowedError"));
    }
    if (this.__mode === "hold") {
      return new Promise((resolvePlay, rejectPlay) => {
        this.__resolvePlay = () => {
          R.audioEvents.push({ type: "play-resolved", id: this.id, url: this.url, at: performance.now() });
          resolvePlay();
        };
        this.__rejectPlay = (error) => {
          this.paused = true;
          rejectPlay(error);
        };
      });
    }
    return Promise.resolve();
  };
  TrackedAudio.prototype.pause = function () {
    this.pausedCount += 1;
    this.paused = true;
    R.audioEvents.push({ type: "pause", id: this.id, url: this.url, at: performance.now() });
  };
  TrackedAudio.prototype.emitEnded = function () {
    this.ended = true;
    this.paused = true;
    R.audioEvents.push({ type: "ended", id: this.id, url: this.url, at: performance.now() });
    for (const fn of [...this.listeners.ended]) {
      try { fn.call(this, { type: "ended" }); }
      catch (error) { R.errors.push("ended-listener: " + String(error)); }
    }
  };
  window.Audio = TrackedAudio;
  // ---- Fake Web Audio graph (scene-life + player) ----
  function FakeParam(value) { this.value = value; }
  FakeParam.prototype.setTargetAtTime = function (value) { this.value = value; };
  FakeParam.prototype.setValueAtTime = function (value) { this.value = value; };
  FakeParam.prototype.linearRampToValueAtTime = function (value) { this.value = value; };
  FakeParam.prototype.exponentialRampToValueAtTime = function (value) { this.value = value; };
  FakeParam.prototype.cancelScheduledValues = function () {};
  function FakeNode(record, kind) {
    this._record = record; this._kind = kind; this._connections = [];
  }
  FakeNode.prototype.connect = function (target) { this._connections.push(target); return target; };
  FakeNode.prototype.disconnect = function () {};
  function FakeSource(record, context) {
    FakeNode.call(this, record, "source");
    this.context = context;
    this.buffer = null; this.loop = false; this.onended = null;
    this.__record = record;
  }
  FakeSource.prototype = Object.create(FakeNode.prototype);
  FakeSource.prototype.start = function () {
    let gainValue = null;
    for (const target of this._connections) {
      if (target && target._kind === "gain") { gainValue = target.gain.value; break; }
    }
    const item = {
      ctxId: this._record.id, at: performance.now(),
      bufferUrl: (this.buffer && this.buffer.__url) || "",
      gainValueAtStart: gainValue,
    };
    R.audioSourceStarts.push(item);
    this._record.sourceStarts.push(item);
  };
  FakeSource.prototype.stop = function () {};
  function FakeAudioContext() {
    const record = {
      id: R.contexts.length + 1, gains: [], worklets: 0, decodeCalls: 0, sourceStarts: [],
      startedAt: performance.now(),
    };
    R.contexts.push(record);
    this._record = record;
    this.state = "running";
    this.sampleRate = 16000;
    this.destination = { __destination: true };
    this.baseLatency = 0;
    this.outputLatency = 0;
    this.audioWorklet = { addModule: () => Promise.resolve() };
    Object.defineProperty(this, "currentTime", { get: () => performance.now() / 1000 });
  }
  FakeAudioContext.prototype.createGain = function () {
    const node = new FakeNode(this._record, "gain");
    node.gain = new FakeParam(1);
    this._record.gains.push(node);
    return node;
  };
  FakeAudioContext.prototype.createBufferSource = function () {
    return new FakeSource(this._record, this);
  };
  FakeAudioContext.prototype.createBiquadFilter = function () {
    const node = new FakeNode(this._record, "filter");
    node.type = "lowpass"; node.frequency = new FakeParam(350); node.Q = new FakeParam(1); node.gain = new FakeParam(0);
    return node;
  };
  FakeAudioContext.prototype.createBuffer = function (channels, length, rate) {
    const data = new Float32Array(Math.min(Math.max(1, Number(length) || 1), 2048));
    return { duration: (Number(length) || 0) / (Number(rate) || 16000), __url: "", getChannelData: () => data };
  };
  FakeAudioContext.prototype.decodeAudioData = function (buffer) {
    this._record.decodeCalls += 1;
    return Promise.resolve({ duration: 1, __url: (buffer && buffer.__url) || "", getChannelData: () => new Float32Array(16) });
  };
  FakeAudioContext.prototype.resume = function () { this.state = "running"; return Promise.resolve(); };
  FakeAudioContext.prototype.suspend = function () { this.state = "suspended"; return Promise.resolve(); };
  FakeAudioContext.prototype.close = function () { this.state = "closed"; return Promise.resolve(); };
  FakeAudioContext.prototype.addEventListener = function () {};
  FakeAudioContext.prototype.removeEventListener = function () {};
  function FakeWorkletNode(context, name, options) {
    this.context = context; this.name = name;
    this.port = { onmessage: null };
    if (context && context._record) context._record.worklets += 1;
  }
  FakeWorkletNode.prototype.connect = function (target) { return target; };
  FakeWorkletNode.prototype.disconnect = function () {};
  window.AudioContext = FakeAudioContext;
  window.webkitAudioContext = FakeAudioContext;
  window.AudioWorkletNode = FakeWorkletNode;
  // ---- WebSocket ledger ----
  const OrigWS = window.WebSocket;
  const nativeAdd = OrigWS.prototype.addEventListener;
  const nativeSend = OrigWS.prototype.send;
  function B030WebSocket(...wsArgs) {
    const sock = new OrigWS(...wsArgs);
    const rec = { id: R.sockets.length, url: String(wsArgs[0]), at: performance.now(), openAt: null, closeAt: null, closeCalledAt: null };
    R.sockets.push(rec);
    sock.__b030Rec = rec;
    sock.send = function (payload) {
      let message = null;
      try { message = JSON.parse(payload); } catch (error) {}
      if (message) R.wsSent.push({ socket: rec.id, at: performance.now(), m: message });
      return nativeSend.call(sock, payload);
    };
    sock.addEventListener = function (type, listener, options) {
      if (type === "open") {
        return nativeAdd.call(sock, type, function (event) { rec.openAt = performance.now(); return listener.call(this, event); }, options);
      }
      if (type === "close") {
        return nativeAdd.call(sock, type, function (event) { rec.closeAt = performance.now(); return listener.call(this, event); }, options);
      }
      if (type !== "message" || typeof listener !== "function") return nativeAdd.call(sock, type, listener, options);
      return nativeAdd.call(sock, type, function (event) {
        let message = null;
        try { message = JSON.parse(event.data); } catch (error) {}
        if (message) R.wsMessages.push({ socket: rec.id, at: performance.now(), m: message });
        try { return listener.call(this, event); }
        catch (error) { R.errors.push("listener: " + String(error)); }
      }, options);
    };
    const nativeClose = OrigWS.prototype.close;
    sock.close = function (...closeArgs) {
      if (rec.closeCalledAt == null) rec.closeCalledAt = performance.now();
      return nativeClose.apply(sock, closeArgs);
    };
    return sock;
  }
  B030WebSocket.CONNECTING = OrigWS.CONNECTING;
  B030WebSocket.OPEN = OrigWS.OPEN;
  B030WebSocket.CLOSING = OrigWS.CLOSING;
  B030WebSocket.CLOSED = OrigWS.CLOSED;
  window.WebSocket = B030WebSocket;
  R.storageWrites = [];
  if (window.Storage && Storage.prototype.setItem) {
    const origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      try { R.storageWrites.push({ key: String(key), at: performance.now(), value: String(value).slice(0, 240) }); } catch (error) {}
      return origSetItem.apply(this, arguments);
    };
  }
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = function (constraints) {
      R.gum.push({ at: performance.now(), constraints: JSON.parse(JSON.stringify(constraints || {})) });
      return original(constraints);
    };
  }
  if (navigator.geolocation) {
    const geo = navigator.geolocation;
    geo.getCurrentPosition = function (success, error, options) {
      R.geo.push({ api: "getCurrentPosition", at: performance.now(), options: JSON.parse(JSON.stringify(options || {})) });
      const mode = R.geoMode;
      if (mode === "grant") {
        setTimeout(() => { try { success && success({ coords: { latitude: 25.0389, longitude: 102.7183, accuracy: 18 }, timestamp: Date.now() }); } catch (e) { R.errors.push("geo-success: " + e); } }, 25);
        return;
      }
      setTimeout(() => { try { error && error({ code: 1, message: "User denied Geolocation" }); } catch (e) { R.errors.push("geo-error: " + e); } }, 25);
    };
    geo.watchPosition = function () {
      R.geo.push({ api: "watchPosition", at: performance.now() });
      return 1;
    };
    geo.clearWatch = function () {};
  }
  window.addEventListener("error", (event) => { R.errors.push(String(event.message || event.error || event)); });
  window.addEventListener("unhandledrejection", (event) => { R.errors.push("rejection: " + String(event.reason)); });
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

async function observerState() {
  return evaluate(`(() => {
    const R = window.__b030 || {};
    const sockets = (R.sockets || []).slice();
    return {
      fetches: (R.fetches || []).slice(),
      previewRequests: (R.previewRequests || []).map((x) => ({ ...x })),
      previewAborts: (R.previewAborts || []).slice(),
      pendingPreview: Object.fromEntries(Object.entries(R.pendingPreview || {}).map(([k, v]) => [k, v.length])),
      urlCreates: (R.urlCreates || []).slice(),
      urlRevokes: (R.urlRevokes || []).slice(),
      audio: (R.audioInstances || []).map((a) => ({
        id: a.id, url: a.url, volume: a.volume, paused: a.paused, ended: a.ended,
        playCalls: a.playCalls, pausedCount: a.pausedCount,
        endedListeners: a.listeners.ended.length,
        active: a.playCalls > 0 && !a.paused && !a.ended,
      })),
      audioEvents: (R.audioEvents || []).slice(),
      audioSourceStarts: (R.audioSourceStarts || []).slice(),
      contexts: (R.contexts || []).map((c) => ({
        id: c.id, decodeCalls: c.decodeCalls, worklets: c.worklets, gains: c.gains.length,
        masterGainValue: c.gains.length ? c.gains[0].gain.value : null,
        gainValues: c.gains.map((g) => g.gain.value),
        sources: c.sourceStarts.slice(),
      })),
      errors: (R.errors || []).slice(),
      gum: (R.gum || []).slice(),
      geo: (R.geo || []).slice(),
      weatherRequests: (R.weatherRequests || []).slice(),
      wsSent: (R.wsSent || []).slice(),
      wsMessages: (R.wsMessages || []).slice(),
      sockets,
      activeSockets: sockets.filter((s) => s.openAt && !s.closeAt && s.closeCalledAt == null).length,
      storageWrites: (R.storageWrites || []).slice(),
    };
  })()`);
}

async function pageState() {
  return evaluate(`(() => {
    const $id = (id) => document.getElementById(id);
    const text = (id) => { const el = $id(id); return el ? (el.innerText || el.textContent || '').trim() : null; };
    const content = (id) => { const el = $id(id); return el ? (el.textContent || '').trim() : null; };
    const visible = (el) => {
      if (!el) return false;
      const style = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return !el.hidden && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: Math.round(r.left * 10) / 10, y: Math.round(r.top * 10) / 10, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 };
    };
    const btn = (id) => {
      const el = $id(id);
      if (!el) return null;
      const labelEl = el.querySelector('span[id$="-label"]');
      return {
        id, label: labelEl ? (labelEl.textContent || '').trim() : (el.textContent || '').trim(),
        disabled: !!el.disabled, ariaDisabled: el.getAttribute('aria-disabled'),
        ariaPressed: el.getAttribute('aria-pressed'), title: el.getAttribute('title') || '',
        className: el.className || '', rect: rectOf(el),
      };
    };
    const help = $id('device-help');
    const settingsWin = $id('settings-window');
    const voicePop = $id('voice-popover');
    const deviceRows = settingsWin ? Array.from(settingsWin.querySelectorAll('[data-device-setting]')).map((row) => ({
      kind: row.dataset.deviceSetting,
      available: row.dataset.deviceAvailable === 'true',
      label: row.querySelector('[data-device-label]') ? row.querySelector('[data-device-label]').textContent.trim() : '',
      reason: row.querySelector('[data-device-reason]') ? row.querySelector('[data-device-reason]').textContent.trim() : '',
      reasonVisible: row.querySelector('[data-device-reason]') ? !row.querySelector('[data-device-reason]').hidden : false,
      state: row.querySelector('[data-device-state]') ? row.querySelector('[data-device-state]').textContent.trim() : '',
      recheckText: row.querySelector('[data-device-recheck]') ? row.querySelector('[data-device-recheck]').textContent.trim() : '',
      recheckDisabled: row.querySelector('[data-device-recheck]') ? !!row.querySelector('[data-device-recheck]').disabled : null,
      recheckRect: rectOf(row.querySelector('[data-device-recheck]')),
    })) : [];
    const input = $id('v4-input');
    const settings = typeof window.__psycheGetSettings === 'function' ? window.__psycheGetSettings() : null;
    const targets = typeof window.__psycheAudioTargets === 'function' ? window.__psycheAudioTargets() : null;
    const matrix = typeof window.__psycheDeviceStatus === 'function' ? window.__psycheDeviceStatus() : null;
    const snap = window.__psycheVoicePreview && typeof window.__psycheVoicePreview.snapshot === 'function'
      ? window.__psycheVoicePreview.snapshot() : null;
    const lifeMix = window.__psycheSceneLife && typeof window.__psycheSceneLife.mix === 'function'
      ? window.__psycheSceneLife.mix() : null;
    const lifeState = window.__psycheSceneLife && typeof window.__psycheSceneLife.state === 'function'
      ? window.__psycheSceneLife.state() : null;
    return {
      url: location.href,
      brand: text('brand-status'),
      scene: window.__psyche && typeof window.__psyche.scene === 'function' ? window.__psyche.scene() : null,
      inputValue: input ? input.value : null,
      inputDisabled: input ? input.disabled : null,
      inputRect: rectOf(input),
      sendDisabled: $id('v4-send') ? !!$id('v4-send').disabled : null,
      sendRect: rectOf($id('v4-send')),
      dockRect: rectOf($id('dock')),
      dockOverflow: $id('dock') ? ($id('dock').scrollWidth > $id('dock').clientWidth + 1) : null,
      dockChildOverflow: (() => {
        const dock = $id('dock');
        if (!dock) return null;
        const dr = dock.getBoundingClientRect();
        return Array.from(dock.children).filter((el) => {
          const st = getComputedStyle(el);
          if (st.display === 'none' || st.visibility === 'hidden' || el.hidden) return false;
          const r = el.getBoundingClientRect();
          return r.width > 0 && (r.left < dr.left - 0.5 || r.right > dr.right + 0.5);
        }).map((el) => ({ id: el.id || '', rect: rectOf(el) }));
      })(),
      bodyOverflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      buttons: {
        mic: btn('v4-mic'), cam: btn('v4-cam'), speak: btn('v4-speak'), interrupt: btn('v4-interrupt'),
        send: { id: 'v4-send', disabled: $id('v4-send') ? !!$id('v4-send').disabled : null, rect: rectOf($id('v4-send')) },
      },
      micChecked: $id('microphone') ? $id('microphone').checked : null,
      camChecked: $id('camera') ? $id('camera').checked : null,
      micOptionHidden: $id('microphone-option') ? $id('microphone-option').hidden : null,
      camOptionHidden: $id('camera-option') ? $id('camera-option').hidden : null,
      settingsVisible: visible(settingsWin),
      settingsRect: rectOf(settingsWin),
      settingsValues: settingsWin ? Object.fromEntries(Array.from(settingsWin.querySelectorAll('[data-setting]')).map((el) => [el.dataset.setting, { value: el.value, label: (settingsWin.querySelector('[data-setting-val="' + el.dataset.setting + '"]') || {}).textContent || '' }])) : {},
      deviceRows,
      settingsHelpSectionExists: !!(settingsWin && settingsWin.querySelector('[data-device-section]')),
      helpExists: !!help,
      helpVisible: visible(help),
      helpKind: help ? help.dataset.kind || '' : '',
      helpTitle: help && help.querySelector('[data-device-help-title]') ? help.querySelector('[data-device-help-title]').textContent.trim() : null,
      helpReason: help && help.querySelector('[data-device-reason]') ? help.querySelector('[data-device-reason]').textContent.trim() : null,
      helpNote: help && help.querySelector('[data-device-help-note]') ? help.querySelector('[data-device-help-note]').textContent.trim() : null,
      helpRecheckText: help && help.querySelector('[data-device-recheck]') ? help.querySelector('[data-device-recheck]').textContent.trim() : null,
      helpRecheckDisabled: help && help.querySelector('[data-device-recheck]') ? !!help.querySelector('[data-device-recheck]').disabled : null,
      helpCloseRect: help ? rectOf(help.querySelector('[data-device-close]')) : null,
      helpCount: document.querySelectorAll('#device-help').length,
      helpRect: rectOf(help),
      matrix,
      targets,
      lifeMix,
      lifeState,
      previewSnap: snap,
      previewStatusText: (() => {
        const el = document.querySelector('#voice-popover [data-preview-status]');
        return el ? (el.innerText || el.textContent || '').trim() : null;
      })(),
      voicePopoverVisible: visible(voicePop),
      voicePopoverButtons: voicePop ? Array.from(voicePop.querySelectorAll('[data-preview]')).map((b) => ({ id: b.dataset.preview, disabled: !!b.disabled, text: (b.textContent || '').trim(), rect: rectOf(b) })) : [],
      historyPopoverVisible: visible($id('history-popover')),
      endPopoverVisible: visible($id('end-popover')),
      newChatVisible: visible($id('v4-new-chat')),
      flowCurrentText: content('flow-current'),
      flowMetaText: content('flow-meta'),
      replyFeedbackText: text('reply-feedback'),
      toastTitleText: text('toast-title'),
      toastBodyText: text('toast-text'),
      toastVisible: visible($id('toast')),
      conversation: typeof window.__psycheConversation === 'function' ? window.__psycheConversation().slice() : [],
      endedSessions: typeof window.__psycheEndedSessions === 'function' ? window.__psycheEndedSessions() : null,
      settings,
      errors: (window.__b030 && window.__b030.errors || []).slice(),
      viewport: { w: window.innerWidth, h: window.innerHeight },
    };
  })()`);
}

async function fillInput(value) {
  return evaluate(`(() => {
    const input = document.getElementById('v4-input');
    input.disabled = false;
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(value)}, inputType: 'insertText' }));
    return input.value;
  })()`);
}

async function pressEnter() {
  await evaluate("document.getElementById('v4-input').focus()");
  const base = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "char", text: "\r", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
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
    return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, text: (el.innerText || el.textContent || '').trim() };
  })()`);
  assert.equal(info.ok, true, "clickable " + selector + ": " + JSON.stringify(info));
  const common = { x: info.x, y: info.y, button: "left", clickCount: 1, pointerType: "mouse" };
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y });
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", ...common });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...common });
  return info;
}

async function startServer(baseDir) {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b033_server.py"), "normal"], {
    cwd: root, env: { ...process.env, PSYCHE_B030_TMP: runtimeRoot, PSYCHE_B029_TMP: runtimeRoot },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let serverErr = "";
  let serverDataDir = null;
  server.stderr.on("data", (chunk) => { serverErr += String(chunk); if (process.env.B030_SERVER_LOG) process.stderr.write("[server] " + String(chunk)); });
  const startTimer = setTimeout(() => { serverErr += "\n[server start timeout]"; server.kill(); }, 20000);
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
      await sleep(100);
      try { server.kill("SIGKILL"); } catch (error) {}
      if (serverDataDir) await rm(serverDataDir, { recursive: true, force: true }).catch(() => {});
    },
    async stats() {
      const response = await fetch(origin + "/__test/stats");
      assert.equal(response.status, 200, "fixture stats status");
      return response.json();
    },
    async set(params) {
      const response = await fetch(origin + "/__test/set?" + new URLSearchParams(params));
      assert.equal(response.status, 200, "fixture set status");
      return response.json();
    },
  };
}

async function waitShell() {
  await waitFor(() => evaluate("!!(document.getElementById('v4-input') && window.__b030)"), "page shell", 12000);
}
async function waitModule() {
  await waitShell();
  await waitFor(() => evaluate("!!(window.__psycheClockWeather && document.getElementById('scenery-choice'))"), "module initialized", 12000);
}
async function waitOnline(minSockets = 1, timeout = 12000) {
  return waitFor(async () => {
    const state = await evaluate(`(() => {
      const R = window.__b030 || {};
      const sockets = R.sockets || [];
      const active = sockets.filter((s) => s.openAt && !s.closeAt && s.closeCalledAt == null);
      const last = sockets[sockets.length - 1];
      return {
        brand: (document.getElementById('brand-status')?.innerText || '').trim(),
        socketCount: sockets.length, active: active.length,
        lastOpen: !!(last && last.openAt && !last.closeAt && last.closeCalledAt == null),
      };
    })()`);
    return state.socketCount >= minSockets && state.active === 1 && state.lastOpen && /已连接/.test(state.brand) ? state : null;
  }, "connection online #" + minSockets, timeout);
}
async function waitGreeting(timeout = 12000) {
  await waitFor(async () => {
    const obs = await observerState();
    const hasReply = obs.wsMessages.some((x) => x.m && x.m.type === "reply.text");
    return hasReply || (await evaluate("(document.getElementById('flow-current')?.textContent || '').trim()"));
  }, "greeting reply", timeout);
}
async function waitModuleAndOnline(server) {
  await waitModule();
  await waitOnline(1);
  await waitGreeting();
  await sleep(150);
}
async function startPage(server, { clean = true } = {}) {
  if (clean) {
    await cdp.call("Page.navigate", { url: server.origin + "/health" });
    await sleep(120);
    try { await evaluate("(() => { try { localStorage.clear(); sessionStorage.clear(); return true; } catch (e) { return false; } })()"); }
    catch (error) {}
  }
  try {
    await cdp.call("Page.navigate", { url: server.origin + "/user" });
    await waitModuleAndOnline(server);
  } catch (error) {
    await cdp.call("Page.reload", { ignoreCache: true });
    await waitModuleAndOnline(server);
  }
}

async function openVoicePopover() {
  const visible = await evaluate("(() => { const el = document.getElementById('voice-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#menu-voice");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('voice-popover'); return !!(el && !el.hidden && el.querySelector('[data-preview]')); })()"), "voice popover visible", 5000);
}
async function openSettings() {
  const visible = await evaluate("(() => { const el = document.getElementById('settings-window'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#menu-settings");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('settings-window'); return !!(el && !el.hidden && el.querySelector('[data-device-section]')); })()"), "settings window visible", 5000);
}
async function closeSettings() {
  const visible = await evaluate("(() => { const el = document.getElementById('settings-window'); return !!(el && !el.hidden); })()");
  if (visible) {
    await clickSelector("#settings-window [data-win-close]");
    await waitFor(() => evaluate("document.getElementById('settings-window').hidden"), "settings closed", 3000);
  }
}
async function setRange(key, value) {
  return evaluate(`(() => {
    const el = document.querySelector('#settings-window [data-setting="' + ${JSON.stringify(key)} + '"]');
    if (!el) return null;
    el.value = ${JSON.stringify(String(value))};
    el.dispatchEvent(new Event('input', { bubbles: true }));
    const val = document.querySelector('#settings-window [data-setting-val="' + ${JSON.stringify(key)} + '"]');
    return { value: el.value, label: val ? val.textContent : '' };
  })()`);
}
async function waitEngineReady(timeout = 12000) {
  return waitFor(async () => {
    const mix = await evaluate("(window.__psycheSceneLife && window.__psycheSceneLife.mix) ? window.__psycheSceneLife.mix() : null");
    return mix && mix.engineState === "ready" ? mix : null;
  }, "scene audio engine ready", timeout);
}
async function switchScene(key) {
  const visible = await evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#bg-switch");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden && el.querySelector('[data-bg]')); })()"), "bg popover", 5000);
  await clickSelector(`#bg-popover [data-bg="${key}"]`);
  await waitFor(async () => {
    const scene = await evaluate("window.__psyche && typeof window.__psyche.scene === 'function' ? window.__psyche.scene() : null");
    return scene === key ? scene : null;
  }, "scene " + key, 5000);
  await sleep(120);
}
async function waitSentCount(count, timeout = 10000) {
  return waitFor(async () => {
    const obs = await observerState();
    const sent = obs.wsSent.filter((x) => x.m && x.m.type === "input.text");
    return sent.length >= count ? sent : null;
  }, "input.text sent #" + count, timeout);
}
async function waitProviderText(server, text, timeout = 8000) {
  return waitFor(async () => {
    const stats = await server.stats();
    const found = stats.provider.filter((entry) => entry.text === text);
    return found.length ? found[found.length - 1] : null;
  }, "provider received " + text, timeout);
}
async function waitPreviewStatus(textContains, timeout = 6000) {
  return waitFor(async () => {
    const value = await evaluate("(() => { const el = document.querySelector('#voice-popover [data-preview-status]'); return el ? (el.textContent || '').trim() : ''; })()");
    return String(value).includes(textContains) ? value : null;
  }, "preview status " + textContains, timeout);
}
async function waitStopReason(reason, timeout = 6000) {
  return waitFor(async () => {
    const snap = await evaluate("window.__psycheVoicePreview && window.__psycheVoicePreview.snapshot ? window.__psycheVoicePreview.snapshot() : null");
    if (!snap) return null;
    const calls = snap.stats && snap.stats.stopCalls || [];
    return calls.some((call) => call.reason === reason) ? snap : null;
  }, "preview stop reason " + reason, timeout);
}
function previewStops(snap) {
  return ((snap && snap.stats && snap.stats.stopCalls) || []).map((call) => call.reason);
}
function activeAudios(obs) {
  return (obs.audio || []).filter((a) => a.active);
}
async function dragBy(selector, dx, dy) {
  const info = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(info, "drag target " + selector);
  const start = { x: info.x, y: info.y };
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", ...start });
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", ...start, button: "left", clickCount: 1 });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x + dx / 2, y: start.y + dy / 2, button: "left" });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: start.x + dx, y: start.y + dy, button: "left" });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x: start.x + dx, y: start.y + dy, button: "left", clickCount: 1 });
  await sleep(150);
}


// ------------------------------------------------------------------ B033 helpers
async function setDeviceViewport(width, height) {
  await cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
}
async function pressEscape() {
  const base = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(140);
}
async function b033State() {
  return evaluate(`(() => {
    const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; };
    const ls = {};
    try { for (let i = 0; i < localStorage.length; i += 1) { const k = localStorage.key(i); ls[k] = localStorage.getItem(k); } } catch (e) {}
    const cw = window.__psycheClockWeather;
    const clock = cw && cw.state ? cw.state() : null;
    const input = document.getElementById('v4-input');
    const flow = document.getElementById('flow');
    const flowState = typeof window.__psycheFlowState === 'function' ? window.__psycheFlowState() : null;
    const life = window.__psycheSceneLife;
    const lifeState = life && life.state ? life.state() : null;
    const mix = life && life.mix ? life.mix() : null;
    const env = life && life.contextState ? life.contextState() : null;
    const letterDialog = document.querySelector('dialog.letter-wrap');
    const memoDialog = document.getElementById('memo-dialog');
    const profile = document.getElementById('profile-window');
    const toast = document.getElementById('toast');
    const settingsWin = document.getElementById('settings-window');
    const memoSave = document.querySelector('#desk-layer [data-desk="memo"]');
    const stage = document.getElementById('stage');
    const timeCard = document.getElementById('time-card');
    const storedLetters = life && life.storedLetterInfo ? life.storedLetterInfo() : [];
    const lastLetter = life && life.lastLetter ? life.lastLetter() : null;
    return {
      viewport: { w: innerWidth, h: innerHeight },
      clock, timeCardTitle: timeCard ? timeCard.title : '', timeCardPlace: timeCard ? timeCard.dataset.place || '' : '',
      localStorage: ls,
      settingsVisible: !!(settingsWin && !settingsWin.hidden),
      settingsValues: settingsWin ? Object.fromEntries(Array.from(settingsWin.querySelectorAll('[data-setting]')).map((el) => [el.dataset.setting, { value: el.value, label: (settingsWin.querySelector('[data-setting-val="' + el.dataset.setting + '"]') || {}).textContent || '' }])) : {},
      cityInput: (() => { const el = document.getElementById('setting-city'); return el ? { value: el.value, placeholder: el.placeholder } : null; })(),
      locateButton: (() => { const b = document.querySelector('#settings-window [data-locate-city]'); return b ? { text: (b.textContent || '').trim(), disabled: !!b.disabled } : null; })(),
      stage: { scene: window.__psyche && window.__psyche.scene ? window.__psyche.scene() : null, datasetScene: stage ? stage.dataset.scene : null, loading: stage ? stage.dataset.bgLoading || '' : '', error: stage ? stage.dataset.sceneError || '' : '' },
      bg: { src: (document.getElementById('bg') || {}).src || '', nw: (document.getElementById('bg') || {}).naturalWidth || 0 },
      bgState: typeof window.__psycheBgState === 'function' ? window.__psycheBgState() : null,
      lifeState, mix, environment: env, lastObject: window.__psyche && window.__psyche.lastObject ? window.__psyche.lastObject() : null,
      flow: {
        rect: rectOf(flow), currentText: flow ? (document.getElementById('flow-current') || {}).textContent || '' : '',
        prevText: (document.getElementById('flow-prev') || {}).textContent || '', metaText: (document.getElementById('flow-meta') || {}).textContent || '',
        scrollTop: flow ? flow.scrollTop : null, scrollHeight: flow ? flow.scrollHeight : null, clientHeight: flow ? flow.clientHeight : null,
        fontSize: parseFloat(getComputedStyle(document.getElementById('flow-current')).fontSize), flowState,
      },
      draft: { value: input ? input.value : null, selectionStart: input ? input.selectionStart : null, selectionEnd: input ? input.selectionEnd : null, scrollLeft: input ? input.scrollLeft : null },
      conversation: typeof window.__psycheConversation === 'function' ? window.__psycheConversation().slice() : [],
      letterDialog: letterDialog ? {
        open: !!letterDialog.open, text: (letterDialog.innerText || letterDialog.textContent || ''),
        hasSave: !!letterDialog.querySelector('[data-save-letter]'),
        saveText: (letterDialog.querySelector('[data-save-letter]') || {}).textContent || '',
        buttons: Array.from(letterDialog.querySelectorAll('button')).map((b) => (b.textContent || '').trim()),
      } : null,
      memoDialog: memoDialog ? { exists: true, open: !!memoDialog.open, value: (memoDialog.querySelector('textarea') || {}).value || '', checked: !!(memoDialog.querySelector('input[type=checkbox]') || {}).checked } : { exists: false },
      profile: profile ? {
        visible: !profile.hidden,
        text: (profile.innerText || profile.textContent || ''),
        letterEntries: Array.from(profile.querySelectorAll('[data-letter-entry]')).map((el) => ({ kind: el.dataset.letterEntry, text: (el.innerText || el.textContent || '').trim() })),
        confirmRows: Array.from(profile.querySelectorAll('[data-letter-confirm]')).map((el) => el.dataset.letterConfirm),
        letterHostHtml: (profile.querySelector('#profile-letter') || {}).innerHTML || '',
      } : null,
      storedLetters, lastLetter: lastLetter ? { lines: lastLetter.lines, turns: lastLetter.turns, flags: lastLetter.flags || null } : null,
      memoButtonHasNote: !!(memoSave && memoSave.classList.contains('has-note')),
      toast: { visible: !!(toast && toast.classList.contains('show')), title: (document.getElementById('toast-title') || {}).textContent || '', body: (document.getElementById('toast-text') || {}).textContent || '' },
      newChatVisible: (() => { const b = document.getElementById('v4-new-chat'); return !!(b && !b.hidden && b.getBoundingClientRect().width > 0); })(),
      bodyText: (document.body.innerText || ''),
      errors: (window.__b030 && window.__b030.errors || []).slice(),
      geo: (window.__b030 && window.__b030.geo || []).slice(),
      gum: (window.__b030 && window.__b030.gum || []).slice(),
      weatherRequests: (window.__b030 && window.__b030.weatherRequests || []).slice(),
      fetches: (window.__b030 && window.__b030.fetches || []).slice(),
    };
  })()`);
}
function markerHitsInLocalStorage(state, marker) {
  return Object.entries(state.localStorage || {}).filter(([, v]) => String(v || "").includes(marker)).map(([k]) => k);
}
async function reloadUser(server) {
  await cdp.call("Page.navigate", { url: server.origin + "/health" });
  await sleep(120);
  await cdp.call("Page.navigate", { url: server.origin + "/user" });
  try { await waitModule(); await waitOnline(1); await waitGreeting(); }
  catch (error) { await cdp.call("Page.reload", { ignoreCache: true }); await waitModule(); await waitOnline(1); await waitGreeting(); }
  await sleep(200);
}
async function waitSceneCommit(key, timeout = 9000) {
  await waitFor(async () => {
    const s = await b033State();
    return s.stage.scene === key && s.stage.datasetScene === key && s.stage.loading === "" && s.bg.nw > 0 && s.bg.src.includes("/bg/" + key + ".") ? s : null;
  }, "scene committed " + key, timeout);
  await sleep(160);
  return b033State();
}
async function chooseBg(key) {
  const visible = await evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#bg-switch");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden && el.querySelector('[data-bg]')); })()"), "bg popover", 5000);
  await clickSelector(`#bg-popover [data-bg="${key}"]`);
  return waitSceneCommit(key);
}
async function waitCaptionExact(text, timeout = 12000) {
  await waitFor(async () => {
    const s = await b033State();
    return s.flow.currentText === text ? s : null;
  }, "caption " + text.slice(0, 24), timeout);
  await sleep(250);
  return b033State();
}
async function sendReviewed(server, userText, replyText, index) {
  if (replyText) await server.set({ reply_text: replyText });
  await fillInput(userText);
  await pressEnter();
  await waitSentCount(index);
  await waitProviderText(server, userText);
  await waitCaptionExact(replyText);
}
async function triggerGesture() {
  await clickSelector("#brand-pill");
  await sleep(120);
}
async function waitLifeReady(timeout = 12000) {
  return waitFor(async () => {
    const s = await b033State();
    return s.lifeState && s.lifeState.engineState === "ready" && s.mix ? s : null;
  }, "scene-life audio engine ready", timeout);
}
async function waitProviderCount(server, count, timeout = 10000) {
  return waitFor(async () => {
    const st = await server.stats();
    return st.provider.length >= count ? st : null;
  }, "provider count >= " + count, timeout);
}
function paddedSentence(prefix, totalLen) {
  let s = prefix;
  let idx = 0;
  while (s.length < totalLen - 1) { s += "字"; idx += 1; }
  return s + "。";
}
function makeReviewedText(count, sentenceLen) {
  const prefixes = ["第一段已审核回复内容按顺序到达", "第二段已审核回复继续完整呈现", "第三段已审核回复不省略任何字", "第四段已审核回复保持阅读节奏", "第五段已审核回复继续向下展开", "第六段已审核回复仍然完整可读", "第七段已审核回复不重复也不缺失", "第八段已审核回复方便回看核对", "第九段已审核回复逐句顺序清晰", "第十段已审核回复最后仍然可见"];
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(paddedSentence(prefixes[i] || ("第" + (i + 1) + "段审核回复"), sentenceLen));
  return out.join("");
}
async function setSubtitleSize(value) {
  await openSettings();
  await setRange("subtitleSize", value);
  await closeSettings();
  await sleep(180);
}
async function setCityViaSettings(city) {
  return evaluate(`(() => {
    const el = document.getElementById('setting-city');
    if (!el) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(el, ${JSON.stringify(city)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  })()`);
}
async function openMemoDialog() {
  const open = await evaluate("!!document.getElementById('memo-dialog')?.open");
  if (!open) await clickSelector('#desk-layer [data-desk="memo"]');
  await waitFor(async () => (await b033State()).memoDialog.open, "memo dialog open", 4000);
}
async function submitMemo(text, include) {
  await openMemoDialog();
  await evaluate(`(() => {
    const d = document.getElementById('memo-dialog');
    const ta = d.querySelector('textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(text)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const cb = d.querySelector('input[type=checkbox]');
    if (cb.checked !== ${include ? "true" : "false"}) cb.click();
    return { value: ta.value, checked: cb.checked };
  })()`);
  await clickSelector('#memo-dialog button[type="submit"]');
  await waitFor(async () => !(await b033State()).memoDialog.open, "memo dialog closed", 4000);
  await sleep(150);
  return b033State();
}
async function openEnvelopePreview() {
  await clickSelector('#desk-layer [data-desk="envelope"]');
  await waitFor(async () => {
    const s = await b033State();
    return s.letterDialog && s.letterDialog.open ? s : null;
  }, "letter preview open", 5000);
  await sleep(180);
  return b033State();
}
async function openProfile() {
  const visible = await evaluate("(() => { const el = document.getElementById('profile-window'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#menu-profile");
  await waitFor(async () => {
    const s = await b033State();
    return s.profile && s.profile.visible ? s : null;
  }, "profile window visible", 5000);
  await sleep(220);
  return b033State();
}
async function closeProfile() {
  const visible = await evaluate("!document.getElementById('profile-window')?.hidden");
  if (visible) await clickSelector("#profile-window [data-win-close]");
  await sleep(120);
}
async function endSessionAndWaitLetter() {
  await clickSelector("#menu-end");
  await waitFor(() => evaluate("(() => { const el = document.getElementById('end-popover'); return !!(el && !el.hidden); })()"), "end popover visible", 4000);
  await clickSelector("#end-popover [data-end-confirm]");
  await waitFor(async () => {
    const s = await b033State();
    return s.newChatVisible ? s : null;
  }, "session ended", 10000);
  await waitFor(async () => {
    const s = await b033State();
    return s.letterDialog && s.letterDialog.open ? s : null;
  }, "end letter preview open", 5000);
  await sleep(200);
  return b033State();
}
async function closeLetterDialog(how = "esc") {
  const d = await evaluate("!!document.querySelector('dialog.letter-wrap[open]')");
  if (!d) return;
  if (how === "esc") await pressEscape();
  else await clickSelector("dialog.letter-wrap[open] > div > button:first-child");
  await waitFor(async () => evaluate("!document.querySelector('dialog.letter-wrap[open]')"), "letter dialog closed", 3000);
  await sleep(120);
}
async function clearStoredByUI(kind) {
  const s = await openProfile();
  assert.ok(s.profile.letterEntries.some((e) => e.kind === kind), "profile shows letter entry " + kind);
  await clickSelector(`#profile-window [data-clear-letter="${kind}"]`);
  await waitFor(async () => {
    const st = await b033State();
    return st.profile && st.profile.confirmRows.includes(kind) ? st : null;
  }, "clear confirm shown " + kind, 3000);
  await clickSelector(`#profile-window [data-clear-letter-confirm="${kind}"]`);
  await waitFor(async () => {
    const st = await b033State();
    return !st.profile.letterEntries.some((e) => e.kind === kind) && !st.profile.confirmRows.includes(kind) ? st : null;
  }, "letter entry cleared " + kind, 3000);
  await sleep(160);
  return b033State();
}
function includesMarkerDeep(value, marker) {
  return JSON.stringify(value ?? null).includes(marker);
}

// ------------------------------------------------------------------ U080
async function caseU080(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    if (run === 2) await evaluate("window.__b030.geoMode = 'grant'; true");
    await waitFor(async () => {
      const s = await b033State();
      return s.clock && s.clock.city ? s : null;
    }, "clock-weather initialized", 6000);
    let s = await b033State();
    let obs = await observerState();
    assert.equal(obs.geo.length, 0, "首次进入页面不得静默请求定位");
    assert.equal(s.clock.coords, null, "初始无坐标");
    assert.equal(s.localStorage["psyche-display-coords"] ?? null, null, "初始无持久化坐标");
    // user explicitly asks for current location
    await openSettings();
    await clickSelector('#settings-window [data-locate-city]');
    if (run === 1) {
      await waitFor(async () => {
        const st = await b033State();
        return st.toast.visible && /无法使用当前位置/.test(st.toast.title) ? st : null;
      }, "geolocation denial message", 6000);
      s = await b033State();
      obs = await observerState();
      assert.equal(obs.geo.filter((g) => g.api === "getCurrentPosition").length, 1, "主动申请定位恰请求一次");
      assert.ok(s.toast.body.includes("定位权限被拒绝") && s.toast.body.includes("手动填写城市"), "拒绝后提示可手填：" + s.toast.body);
      assert.ok(s.locateButton && !s.locateButton.disabled, "定位按钮在拒绝后可再次操作/手填可用");
      assert.equal(s.localStorage["psyche-display-coords"] ?? null, null, "拒绝后无坐标持久化");
    } else {
      await waitFor(async () => {
        const st = await b033State();
        return st.clock && Array.isArray(st.clock.coords) && st.clock.coords.length === 2 ? st : null;
      }, "granted geolocation applied", 6000);
      s = await b033State();
      obs = await observerState();
      assert.equal(obs.geo.filter((g) => g.api === "getCurrentPosition").length, 1, "授权定位恰请求一次");
      assert.deepEqual(s.clock.coords, ["25.04", "102.72"], "定位坐标进入本机选择状态");
      assert.ok(String(s.localStorage["psyche-display-coords"] || "").includes("25.04"), "坐标保存在本机坐标键");
      assert.equal(s.localStorage["psyche-display-city"] ?? null, null, "定位后清除旧城市键");
      assert.ok(s.weatherRequests.some((w) => w.url.includes("latitude=25.04") && w.url.includes("longitude=102.72")), "天气请求使用本机坐标天气接口");
    }
    // manual city from real settings input clears coordinates and old timezone
    const manualCity = run === 1 ? "成都" : "北京";
    assert.equal(await setCityViaSettings(manualCity), true, "填写手动城市");
    await waitFor(async () => {
      const st = await b033State();
      return st.clock && st.clock.city === manualCity && st.clock.place === manualCity && st.clock.coords === null ? st : null;
    }, "manual city applied and coords cleared", 6000);
    await sleep(250);
    s = await b033State();
    assert.equal(s.clock.city, manualCity, "手动城市生效");
    assert.equal(s.clock.place, manualCity, "显示地点为手动城市");
    assert.equal(s.clock.coords, null, "手动选城后坐标清除");
    assert.equal(s.clock.zone, "Asia/Shanghai", "手动选城恢复默认时区/清除旧时区");
    assert.equal(s.localStorage["psyche-display-coords"] ?? null, null, "坐标存储键已清除");
    assert.equal(s.localStorage["psyche-display-zone"] ?? null, null, "旧时区存储键已清除");
    assert.equal(s.localStorage["psyche-display-city"], manualCity, "城市存储键为手动城市");
    assert.ok(s.weatherRequests.some((w) => w.url.includes("latitude=") && !w.url.includes("25.04")), "手动城市天气请求使用城市坐标而非定位坐标");
    await closeSettings();
    const shot = run === 1 ? await screenshot("U080-run1-geo") : null;
    // chat frames must carry no location information (coords, city, timezone, geolocation)
    const userMsg = run === 1 ? "手动城市后发送文字确认没有定位字段。" : "定位后改手动城市再发送文字。";
    await sendReviewed(server, userMsg, "已确认聊天帧不含定位信息。", 1);
    const obsFinal = await observerState();
    const frames = obsFinal.wsSent.filter((x) => x.m && ["session.ready", "input.text", "input.audio"].includes(x.m.type));
    assert.ok(frames.length >= 2, "存在聊天出站帧");
    const allowedContext = ["v", "type", "session_id", "audio_output", "role", "voice", "streaming", "scene_id", "discovered", "object_id", "environment", "input_id", "text"];
    for (const f of frames) {
      for (const key of Object.keys(f.m)) {
        assert.ok(allowedContext.includes(key), "聊天帧出现非白名单字段：" + key);
        for (const bad of ["coords", "latitude", "longitude", "longitude", "timezone", "zone", "city", "place", "geolocation", "position"]) {
          assert.equal(key.toLowerCase().includes(bad), false, "聊天帧夹带定位字段：" + key);
        }
      }
      assert.equal(includesMarkerDeep(f.m, "25.0389"), false, "聊天帧不得包含定位纬度");
      assert.equal(includesMarkerDeep(f.m, "102.7183"), false, "聊天帧不得包含定位经度");
      assert.equal(includesMarkerDeep(f.m, manualCity), false, "聊天帧不得包含城市名");
      assert.equal(/latitude|longitude|coords|timezone|geolocation/i.test(JSON.stringify(f.m)), false, "聊天帧 JSON 无定位字段");
    }
    const stats = await server.stats();
    for (const p of stats.provider) {
      assert.equal(/25\.0389|102\.7183|latitude|longitude|coords|timezone/i.test(JSON.stringify(p)), false, "服务端模型上下文无定位字段");
      assert.equal(String(p.environment || "").includes(manualCity), false, "环境摘要不含城市/定位");
    }
    const ctxEntry = stats.provider[stats.provider.length - 1];
    assert.ok(ctxEntry && Array.isArray(ctxEntry.keys), "provider 收到聊天上下文");
    for (const forbidden of ["coords", "latitude", "longitude", "city", "timezone", "location", "geolocation"]) {
      assert.equal(ctxEntry.keys.includes(forbidden), false, "模型上下文键不含 " + forbidden);
    }
    assert.equal(s.errors.length, 0, "页面无错误：" + JSON.stringify(s.errors));
    return {
      variant: run === 1 ? "run1: 首进无定位→主动定位被拒→手填成都清定位" : "run2: 首进无定位→授权定位→手填昆明清坐标与旧时区",
      initial: { geoRequests: 0, coords: null },
      geoRequests: obsFinal.geo.map((g) => g.api),
      finalClock: s.clock,
      localStorageKeys: Object.fromEntries(Object.entries(s.localStorage).map(([k, v]) => [k, k === "psyche-display-city" ? v : (v && v.length > 80 ? String(v).slice(0, 60) + "…" : v)])),
      weatherRequests: s.weatherRequests.map((w) => w.url.replace(/^https?:\/\/[^/]+/, "")),
      chatFrameTypes: frames.map((f) => f.m.type),
      providerKeys: ctxEntry.keys,
      screenshots: { geo: shot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U081
async function caseU081(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    const delays = run === 1 ? "room:900,lake:80" : (run === 2 ? "room:800,lake:60" : "room:1200,lake:120");
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02", bg_delays: delays });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    const reviewed = "切景竞态期间已交付的句子必须保持不变。";
    await sendReviewed(server, "请先展示已审字幕。", reviewed, 1);
    await triggerGesture();
    await waitLifeReady();
    const before = await b033State();
    const convBefore = JSON.stringify(before.conversation);
    // request room (slow decode) then lake (fast completion) out of order
    const seqStart = await evaluate("window.__psycheBgState().seq");
    await evaluate("window.__psyche.setScene('room'); true");
    await sleep(35);
    await evaluate("window.__psyche.setScene('lake'); true");
    await waitSceneCommit("lake");
    // light lake lamp after latest scene committed
    await evaluate("document.querySelector('.life-object[data-id=\"lake.lamp\"]').click(); true");
    await waitFor(async () => {
      const s = await b033State();
      return s.lifeState && s.lifeState.flags.lampLit === true && s.lastObject === "lake.lamp" && String(s.environment || "").includes("lake.lamp:on") ? s : null;
    }, "lake lamp lit", 5000);
    const mid = await b033State();
    assert.equal(mid.stage.scene, "lake", "第二个请求湖畔先完成并生效");
    assert.ok(mid.bg.src.includes("/bg/lake."), "当前主图为 lake");
    assert.equal(mid.mix.scene, "lake", "声场配置为 lake");
    assert.equal(mid.lifeState.flags.lampLit, true, "湖畔灯光保持开启");
    assert.ok(mid.bgState.seq > seqStart + 1, "请求代次递增");
    // wait past the delayed room decode callback
    await sleep(1400);
    const after = await b033State();
    const obs = await observerState();
    assert.equal(after.stage.scene, "lake", "旧客厅晚到回调不得覆盖湖畔最近一次有效选择");
    assert.ok(after.bg.src.includes("/bg/lake."), "画面保持湖畔主图");
    assert.equal(after.bg.nw > 0 && after.bg.src.includes("/bg/lake."), true, "湖畔主图完整加载");
    assert.equal(after.mix.scene, "lake", "声场保持湖畔配置");
    assert.equal(after.stage.loading, "", "无遗留加载状态");
    assert.equal(after.stage.error, "", "无背景错误");
    assert.equal(after.lifeState.scene, "lake", "scene-life 场景保持 lake");
    assert.equal(after.lifeState.flags.lampLit, true, "湖畔灯光未被旧客厅覆盖");
    assert.ok(String(after.environment || "").startsWith("scene=lake;"), "环境摘要为湖畔：" + after.environment);
    assert.ok(after.environment.includes("lake.lamp:on"), "环境摘要含湖畔灯光状态");
    assert.ok(!/room\./.test(after.environment), "环境摘要不得混入客厅道具状态：" + after.environment);
    assert.ok(after.environment.includes("ambience=lake") && after.environment.includes("wind=calm"), "湖畔环境轨/风档一致");
    assert.equal(after.flow.currentText, reviewed, "字幕保持已交付句子");
    assert.equal(after.flow.prevText, before.flow.prevText, "上一句保持不变");
    assert.equal(JSON.stringify(after.conversation), convBefore, "会话消息不变");
    assert.equal(after.bgState.scene, "lake", "bgState 指向湖畔");
    assert.equal(after.bgState.loading, "", "bgState 无残留加载");
    const stats = await server.stats();
    const roomReq = stats.bg_requests.filter((r) => r.key === "room").slice(-1)[0];
    const lakeReq = stats.bg_requests.filter((r) => r.key === "lake").slice(-1)[0];
    assert.ok(roomReq && roomReq.delay * 1000 >= 800, "旧客厅请求真实延迟：" + JSON.stringify(roomReq));
    assert.ok(lakeReq && lakeReq.delay < roomReq.delay, "湖畔请求较快先完成：" + JSON.stringify(lakeReq));
    // text after overlap uses lake snapshot and no room props
    const msg = run === 1 ? "竞态后发送文字确认湖畔上下文。" : (run === 2 ? "延迟完成后再次确认湖畔。" : "最晚旧回调之后确认湖畔现场。");
    await sendReviewed(server, msg, "已确认湖畔上下文。", 2);
    const statsAfter = await server.stats();
    const entry = statsAfter.provider.filter((p) => p.text === msg).slice(-1)[0];
    assert.ok(entry, "文字轮到达 provider");
    assert.equal(entry.scene_id, "lake", "文字轮上下文 scene_id=lake");
    assert.ok(String(entry.environment || "").includes("scene=lake") && String(entry.environment || "").includes("lake.lamp:on"), "文字轮环境含湖畔灯光：" + entry.environment);
    assert.ok(!/room\./.test(String(entry.environment || "")), "模型上下文不得混入客厅道具状态：" + entry.environment);
    assert.equal(entry.object_id, "lake.lamp", "object_id 为湖畔台灯");
    const final = await b033State();
    assert.equal(final.errors.length, 0, "页面无错误：" + JSON.stringify(final.errors));
    return {
      variant: `run${run}: 客厅延迟 ${delays} 后 requests 乱序完成，湖畔先完成并开灯`,
      delays, seqStart, seqApplied: after.bgState.seq,
      gitRoomReq: roomReq, lakeReq,
      final: { scene: after.stage.scene, bg: after.bg.src, mixScene: after.mix.scene, lampLit: after.lifeState.flags.lampLit, environment: after.environment, flow: after.flow.currentText, lastObject: after.lastObject },
      providerContext: { scene_id: entry.scene_id, object_id: entry.object_id, environment: entry.environment, discovered: entry.discovered },
      framesReady: obs.wsSent.filter((x) => x.m && x.m.type === "session.ready").length,
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U082
async function caseU082(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await chooseBg("room");
    await triggerGesture();
    await waitLifeReady();
    // enable speech output first (precondition)
    await clickSelector("#v4-speak");
    await waitFor(async () => (await pageState()).buttons.speak.ariaPressed === "true", "speak enabled", 6000);
    await setSubtitleSize(48);
    // long reviewed reply that overflows at 48px so the user can be reading earlier lines
    const reply = makeReviewedText(10, 60);
    const longPrompt = "请用较长篇幅完整回复".repeat(26);
    await server.set({ reply_text: reply });
    await fillInput(longPrompt);
    await pressEnter();
    await waitSentCount(1);
    await waitProviderText(server, longPrompt);
    await waitCaptionExact(reply, 12000);
    await sleep(400);
    let s = await b033State();
    assert.equal(s.flow.fontSize, 48, "48px 字幕");
    assert.equal(s.flow.currentText, reply, "已交付 600 字完整");
    assert.ok(s.flow.scrollHeight > s.flow.clientHeight + 1, "字幕可滚动");
    // user scrolls up to read earlier messages (real wheel)
    const cx = Math.round(s.flow.rect.x + Math.min(s.flow.rect.w / 2, 220)), cy = Math.round(s.flow.rect.y + 40);
    await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
    for (let i = 0; i < 3; i += 1) await cdp.call("Input.dispatchMouseEvent", { type: "mouseWheel", x: cx, y: cy, deltaX: 0, deltaY: -320 });
    await sleep(300);
    // draft & selection while reading
    await fillInput("阅读早前消息时保留这段草稿。");
    await evaluate("(() => { const i=document.getElementById('v4-input'); i.focus(); i.setSelectionRange(2, 8); return true; })()");
    await sleep(120);
    const before = await b033State();
    const reviewTop = before.flow.scrollTop;
    assert.ok(reviewTop < before.flow.scrollHeight - before.flow.clientHeight - 10, "用户已回看早前消息：" + JSON.stringify({ reviewTop, sh: before.flow.scrollHeight, ch: before.flow.clientHeight }));
    assert.equal(before.flow.flowState.pinned, false, "处于回看状态");
    const convBefore = JSON.stringify(before.conversation);
    const turnIdsBefore = before.conversation.map((m) => m.turnId || null);
    const obsBefore = await observerState();
    const providerBefore = (await server.stats()).provider.length;
    const inputSentBefore = obsBefore.wsSent.filter((x) => x.m && x.m.type === "input.text").length;
    const replyTextBefore = obsBefore.wsMessages.filter((x) => x.m && x.m.type === "reply.text").length;
    const sessionId = (obsBefore.wsMessages.filter((x) => x.m && x.m.session_id).slice(-1)[0] || { m: {} }).m.session_id;
    const scenes = await evaluate("window.__psyche.scenes()");
    assert.equal(scenes.length, 14, "14 景枚举");
    const order = run === 1 ? scenes : scenes.slice().reverse();
    const sceneTrail = [];
    for (const key of order) {
      await chooseBg(key);
      const st = await b033State();
      assert.equal(st.stage.scene, key, "切换场景 " + key);
      assert.equal(st.flow.currentText, reply, key + " 切换后已交付句子完整");
      assert.equal(JSON.stringify(st.conversation), convBefore, key + " 不重置会话/消息不变");
      assert.equal(st.draft.value, before.draft.value, key + " 输入草稿稳定");
      assert.equal(st.draft.selectionStart, before.draft.selectionStart, key + " 选区起点稳定");
      assert.equal(st.draft.selectionEnd, before.draft.selectionEnd, key + " 选区终点稳定");
      assert.ok(Math.abs(st.flow.scrollTop - reviewTop) <= 2, key + " 阅读锚点不跳：" + JSON.stringify({ now: st.flow.scrollTop, reviewTop }));
      assert.equal(st.flow.flowState.pinned, false, key + " 回看状态保持");
      assert.equal((await pageState()).buttons.speak.ariaPressed, "true", key + " 播报仍开启");
      sceneTrail.push({ scene: key, scrollTop: st.flow.scrollTop, flowLength: st.flow.currentText.length });
    }
    // four desk actions in room (tea, record, memo, envelope), order varies by run
    await chooseBg("room");
    const actions = [];
    const sequence = run === 1 ? ["tea", "record", "memo", "envelope"] : ["record", "memo", "envelope", "tea"];
    for (const action of sequence) {
      if (action === "tea") {
        await clickSelector('#desk-layer [data-desk="tea"]');
        await waitFor(async () => {
          const st = await b033State();
          return st.lifeState && st.lifeState.flags.tea === true ? st : null;
        }, "desk.tea action works", 4000);
        const st = await b033State();
        actions.push({ action, usable: true, state: st.lifeState.flags.tea });
      } else if (action === "record") {
        await clickSelector('#desk-layer [data-desk="record"]');
        await waitFor(async () => {
          const st = await b033State();
          return st.mix && st.mix.musicGain > 0 && st.lifeState.flags.musicOn === true ? st : null;
        }, "desk.record starts", 4000);
        const started = await b033State();
        await clickSelector('#desk-layer [data-desk="record"]');
        await waitFor(async () => {
          const st = await b033State();
          return st.mix && st.mix.musicGain === 0 && st.lifeState.flags.musicOn === false ? st : null;
        }, "desk.record stops", 4000);
        const stopped = await b033State();
        actions.push({ action, usable: true, startMusicGain: started.mix.musicGain, stopMusicGain: stopped.mix.musicGain });
      } else if (action === "memo") {
        await openMemoDialog();
        await evaluate(`(() => { const ta=document.querySelector('#memo-dialog textarea'); const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set; setter.call(ta,'阅读锚点便签'); ta.dispatchEvent(new Event('input',{bubbles:true})); return true; })()`);
        await clickSelector('#memo-dialog button[type="submit"]');
        await waitFor(async () => {
          const st = await b033State();
          return !st.memoDialog.open && st.lifeState.flags.note === "阅读锚点便签" ? st : null;
        }, "desk.memo saves", 4000);
        const st = await b033State();
        actions.push({ action, usable: true, noteSaved: st.lifeState.flags.note === "阅读锚点便签" });
      } else {
        await openEnvelopePreview();
        const preview = await b033State();
        assert.ok(preview.letterDialog && preview.letterDialog.text.includes("普绪喀的回信") || preview.letterDialog.text.includes("的回信"), "信封打开回信预览");
        const openedText = preview.letterDialog.text;
        await closeLetterDialog("esc");
        actions.push({ action, usable: true, previewHasLetter: openedText.length > 20 });
      }
      await sleep(120);
    }
    await sleep(500);
    const after = await b033State();
    const obsAfter = await observerState();
    assert.equal(after.flow.currentText, reply, "四动作后已交付句子完整");
    assert.equal(after.flow.prevText, before.flow.prevText, "上一句稳定");
    assert.equal(JSON.stringify(after.conversation), convBefore, "四动作后会话/消息不变");
    assert.deepEqual(after.conversation.map((m) => m.turnId || null), turnIdsBefore, "消息 ID 顺序不变");
    assert.equal(after.draft.value, before.draft.value, "四动作后草稿不变");
    assert.equal(after.draft.selectionStart, before.draft.selectionStart, "四动作后选区不变");
    assert.equal(after.draft.selectionEnd, before.draft.selectionEnd, "四动作后选区不变");
    assert.ok(Math.abs(after.flow.scrollTop - reviewTop) <= 2, "四动作后阅读锚点不变：" + JSON.stringify({ now: after.flow.scrollTop, reviewTop }));
    assert.equal(after.errors.length + obsAfter.errors.length, 0, "无页面错误");
    const stats = await server.stats();
    assert.equal(stats.provider.length, providerBefore, "场景切换与物件动作不得自动发起模型请求");
    assert.equal(obsAfter.wsSent.filter((x) => x.m && x.m.type === "input.text").length, inputSentBefore, "未发出新的 input.text");
    assert.equal(obsAfter.wsMessages.filter((x) => x.m && x.m.type === "reply.text").length, replyTextBefore, "未产生新的回复文本/未吞掉/未重播");
    const lastSession = (obsAfter.wsMessages.filter((x) => x.m && x.m.session_id).slice(-1)[0] || { m: {} }).m.session_id;
    assert.equal(lastSession, sessionId, "会话未重置，session_id 不变");
    assert.equal((await pageState()).buttons.speak.ariaPressed, "true", "播报仍开启");
    const shot = run === 1 ? await screenshot("U082-run1-actions") : null;
    return {
      variant: `run${run}: 48px 600字已审+有声，回看中遍历14景并触发茶/唱片/便签/信封${run === 1 ? "" : "（逆序）"}`,
      reviewTop, sceneCount: sceneTrail.length, sceneTrail: sceneTrail.slice(0, 4),
      actions, preserved: { flow: after.flow.currentText.length, conversation: after.conversation.length, draft: after.draft, scrollTop: after.flow.scrollTop, sessionId },
      providerDelta: stats.provider.length - providerBefore,
      inputSentDelta: obsAfter.wsSent.filter((x) => x.m && x.m.type === "input.text").length - inputSentBefore,
      replyTextDelta: obsAfter.wsMessages.filter((x) => x.m && x.m.type === "reply.text").length - replyTextBefore,
      screenshots: { actions: shot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U083
async function caseU083(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await chooseBg("room");
    await triggerGesture();
    const marker = run === 1 ? "Z7X-NOTE-MARKER-9Q2M-UNIQUE" : "Q4V-NOTE-MARKER-8W1P-UNIQUE";
    const saved = await submitMemo(marker, false);
    assert.equal(saved.lifeState.flags.note, marker, "标记保存在本页便签内存");
    assert.equal(saved.lifeState.flags.includeNote, false, "未勾写入回信");
    assert.equal(saved.memoButtonHasNote, true, "桌面便签标记");
    let hasMarkerStorage = markerHitsInLocalStorage(saved, marker);
    assert.deepEqual(hasMarkerStorage, [], "保存便签后 localStorage 无标记：" + JSON.stringify(hasMarkerStorage));
    // preview letter: must not contain marker (unchecked) and must not persist
    let s = await openEnvelopePreview();
    assert.ok(s.letterDialog && s.letterDialog.open, "回信预览打开");
    assert.equal(s.letterDialog.text.includes(marker), false, "未勾选时回信正文不含便签标记");
    assert.equal(s.letterDialog.hasSave, true, "回信预览提供显式保存按钮");
    if (run === 1) {
      await clickSelector("dialog.letter-wrap [data-save-letter]");
      await waitFor(async () => {
        const st = await b033State();
        return st.letterDialog && /已保存到本机/.test(st.letterDialog.saveText) ? st : null;
      }, "manual save letter button feedback", 4000);
      s = await b033State();
      assert.equal(s.letterDialog.saveText, "已保存到本机", "手动保存回信提示");
      assert.ok(s.localStorage["psyche-saved-letter"], "手动保存写入本机回信存储键");
      const parsed = JSON.parse(s.localStorage["psyche-saved-letter"]);
      assert.equal(JSON.stringify(parsed).includes(marker), false, "已保存回信对象不含便签标记");
      assert.equal(parsed.lines.join("").includes(marker), false, "已保存回信正文不含便签标记");
      assert.equal(parsed.flags === undefined || !JSON.stringify(parsed.flags).includes(marker), true, "已保存回信无 flags.note 副本");
    }
    const obsPreview = await observerState();
    const allStorage = markerHitsInLocalStorage(await b033State(), marker);
    assert.deepEqual(allStorage, [], "预览/保存后任何 localStorage 键都无标记");
    await closeLetterDialog("esc");
    // end session -> letter preview (no auto persist, no marker because unchecked)
    s = await endSessionAndWaitLetter();
    assert.ok(s.letterDialog && s.letterDialog.open, "结束生成本页回信预览");
    assert.equal(s.letterDialog.text.includes(marker), false, "结束回信（未勾选）不含便签标记");
    assert.equal(s.letterDialog.hasSave, true, "结束回信仍仅供显式保存");
    const beforeClose = await b033State();
    assert.deepEqual(markerHitsInLocalStorage(beforeClose, marker), [], "结束预览后 localStorage 无标记");
    await closeLetterDialog("esc");
    // outbound: ws frames + provider + telemetry logs must not contain marker
    const obsEnd = await observerState();
    assert.equal(includesMarkerDeep(obsEnd.wsSent, marker), false, "出站 WebSocket 帧不含便签标记");
    const stats = await server.stats();
    assert.equal(includesMarkerDeep(stats.provider, marker), false, "模型 provider 上下文不含便签标记");
    assert.equal(includesMarkerDeep(stats.requests, marker), false, "服务端请求记录不含便签标记");
    let telemetryText = "";
    try { telemetryText = JSON.stringify(await evaluate("window.__psycheTelemetry && window.__psycheTelemetry.snapshot ? window.__psycheTelemetry.snapshot() : null")); } catch (e) {}
    assert.equal(telemetryText.includes(marker), false, "遥测日志不含便签标记");
    assert.equal((beforeClose.environment || "").includes(marker), false, "环境摘要不含便签标记");
    assert.equal(JSON.stringify(beforeClose.letterDialog).includes(marker), false, "回信 DOM 不含标记（未勾选）");
    // refresh and search storage again
    await reloadUser(server);
    const afterReload = await b033State();
    assert.deepEqual(markerHitsInLocalStorage(afterReload, marker), [], "刷新后存储无便签标记");
    assert.equal(afterReload.bodyText.includes(marker), false, "刷新后页面无便签标记");
    if (run === 1) {
      assert.ok(afterReload.localStorage["psyche-saved-letter"], "显式保存的回信仍在，但无标记");
      assert.equal(afterReload.localStorage["psyche-saved-letter"].includes(marker), false, "刷新后保存回信仍无标记");
    } else {
      assert.equal(afterReload.localStorage["psyche-saved-letter"] ?? null, null, "未手动保存时刷新后无回信存储");
    }
    assert.equal(afterReload.errors.length, 0, "页面无错误");
    return {
      variant: run === 1 ? "run1: 未勾选便签→预览→手动保存→结束→刷新" : "run2: 未勾选便签→预览→结束→刷新（不保存）",
      marker, memoryNote: saved.lifeState.flags.note, includeChecked: false,
      localStorageKeysAfterReload: Object.keys(afterReload.localStorage).sort(),
      markerHits: { beforeEnd: markerHitsInLocalStorage(beforeClose, marker).length, afterReload: markerHitsInLocalStorage(afterReload, marker).length, wsFrames: includesMarkerDeep(obsEnd.wsSent, marker), provider: includesMarkerDeep(stats.provider, marker), telemetry: telemetryText.includes(marker), environment: String(beforeClose.environment).includes(marker) },
      savedLetterStored: !!afterReload.localStorage["psyche-saved-letter"],
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U084
async function caseU084(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await chooseBg("room");
    await triggerGesture();
    const marker = run === 1 ? "INC-NOTE-MARKER-A7K3-PREVIEW" : "INC-NOTE-MARKER-B2M9-PREVIEW";
    const savedMemo = await submitMemo(marker, true);
    assert.equal(savedMemo.lifeState.flags.note, marker, "便签标记在内存");
    assert.equal(savedMemo.lifeState.flags.includeNote, true, "已勾选写入回信");
    assert.equal(savedMemo.memoButtonHasNote, true, "桌面便签已写");
    // preview contains note, Esc closes, reopening still shows note from memory
    let s = await openEnvelopePreview();
    assert.ok(s.letterDialog.text.includes(marker), "预览包含便签：" + s.letterDialog.text.slice(0, 200));
    const shot = run === 1 ? await screenshot("U084-run1-preview") : null;
    await closeLetterDialog("esc");
    s = await openEnvelopePreview();
    assert.ok(s.letterDialog.text.includes(marker), "收起本页后可重看便签");
    // preview must not persist anything
    let st = await b033State();
    assert.deepEqual(markerHitsInLocalStorage(st, marker), [], "仅预览不得把便签/回信写入 localStorage");
    assert.equal(st.localStorage["psyche-saved-letter"] ?? null, null, "仅预览不得写新回信存储键");
    // close via 收起 button path in run 2, Esc in run 1
    await closeLetterDialog(run === 1 ? "esc" : "button");
    const profileBefore = await openProfile();
    assert.deepEqual(profileBefore.profile.letterEntries, [], "未保存时档案无回信入口");
    await closeProfile();
    const requestsBeforeEnd = (await server.stats()).requests.length;
    const providerBeforeEnd = (await server.stats()).provider.length;
    const obsBeforeEnd = await observerState();
    // end session -> letter preview contains note in memory only; save not clicked
    s = await endSessionAndWaitLetter();
    assert.ok(s.letterDialog.text.includes(marker), "结束预览含内存便签");
    assert.equal(s.memoDialogOpen === true, false);
    // no auto persist
    const endState = await b033State();
    assert.deepEqual(markerHitsInLocalStorage(endState, marker), [], "结束预览未点保存时 localStorage 无标记/回信");
    assert.equal(endState.localStorage["psyche-saved-letter"] ?? null, null, "未保存的回信不写本机存储");
    const obsAfterEnd = await observerState();
    assert.equal(includesMarkerDeep(obsAfterEnd.wsSent.slice(obsBeforeEnd.wsSent.length), marker), false, "预览/结束流程出站帧不含便签");
    const statsEnd = await server.stats();
    assert.equal(includesMarkerDeep(statsEnd.provider.slice(providerBeforeEnd), marker), false, "预览/结束未把便签送去模型");
    const newRequests = statsEnd.requests.slice(requestsBeforeEnd);
    const archiveWrites = newRequests.filter((r) => /archive/i.test(r.path) && r.method !== "GET");
    const memoryWrites = newRequests.filter((r) => /\/api\/memories/.test(r.path) && r.method !== "GET");
    assert.deepEqual(archiveWrites, [], "预览/结束不得自动入档：" + JSON.stringify(archiveWrites));
    assert.deepEqual(memoryWrites, [], "预览/结束不得自动写记忆：" + JSON.stringify(memoryWrites));
    await closeLetterDialog("esc");
    // refresh: uncommitted note/letter disappear
    await reloadUser(server);
    const afterReload = await b033State();
    assert.deepEqual(markerHitsInLocalStorage(afterReload, marker), [], "刷新后存储无标记/未保存回信");
    assert.equal(afterReload.localStorage["psyche-saved-letter"] ?? null, null, "刷新后无新回信键");
    assert.equal(afterReload.bodyText.includes(marker), false, "刷新后页面无便签标记");
    const prof = await openProfile();
    assert.deepEqual(prof.profile.letterEntries, [], "刷新后档案无回信入口");
    await closeProfile();
    // reopening envelope after reload builds fresh letter without old note
    await chooseBg("room");
    s = await openEnvelopePreview();
    assert.equal(s.letterDialog.text.includes(marker), false, "刷新后重开回信不含旧便签");
    await closeLetterDialog("esc");
    assert.equal(afterReload.errors.length, 0, "页面无错误");
    return {
      variant: run === 1 ? "run1: 勾选便签→预览Esc→重开→结束预览→刷新" : "run2: 勾选便签→预览→收起重看→按钮关闭→结束→刷新",
      marker, previewContainsNote: true, rePreviewContainsNote: true, previewPersistedHits: 0,
      endLetterContainsNote: true, savedAfterEnd: false, markerHitsAfterReload: markerHitsInLocalStorage(afterReload, marker),
      archiveWrites: archiveWrites.length, memoryWrites: memoryWrites.length,
      screenshots: { preview: shot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U085
async function caseU085(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await chooseBg("room");
    await triggerGesture();
    const legacyKey = "psyche.life.lastLetter.v1";
    const keepNote = "DESK-NOTE-KEEP-U85-" + run;
    const legacyMarker = "LEGACY-LETTER-NOTE-U85-" + run;
    await submitMemo(keepNote, false);
    // seed a legacy saved letter containing a note
    await evaluate(`(() => { localStorage.setItem(${JSON.stringify(legacyKey)}, JSON.stringify({ version: 1, lines: ["旧版回信正文", "你留给自己的话「${legacyMarker}」"], turns: 2, source: { roleId: "psyche", roleName: "普绪喀" }, flags: { note: "${legacyMarker}" } })); return true; })()`);
    // create new saved letter through explicit UI save
    let s = await openEnvelopePreview();
    await clickSelector("dialog.letter-wrap [data-save-letter]");
    await waitFor(async () => {
      const st = await b033State();
      return st.letterDialog && /已保存到本机/.test(st.letterDialog.saveText) ? st : null;
    }, "new letter saved", 4000);
    await closeLetterDialog("esc");
    // profile shows both new saved and legacy entries
    let prof = await openProfile();
    assert.equal(prof.profile.letterEntries.length, 2, "档案列出新旧两封回信：" + JSON.stringify(prof.profile.letterEntries));
    const entryKinds = prof.profile.letterEntries.map((e) => e.kind).sort();
    assert.deepEqual(entryKinds, ["legacy", "saved"], "新旧回信入口分别存在");
    assert.ok(prof.profile.text.includes("已保存的回信") && prof.profile.text.includes("旧版回信"), "新旧回信标签可见");
    const shot = run === 1 ? await screenshot("U085-run1-profile") : null;
    const serverBefore = await server.stats();
    const memoryCountBefore = serverBefore.requests.filter((r) => /\/api\/memories/.test(r.path)).length;
    const order = run === 1 ? ["saved", "legacy"] : ["legacy", "saved"];
    const trail = [];
    for (const kind of order) {
      let noteState = await b033State();
      if (noteState.lifeState && noteState.lifeState.flags.note !== keepNote) {
        if (await evaluate("!document.getElementById('profile-window').hidden")) await closeProfile();
        await chooseBg("room");
        await submitMemo(keepNote, false);
        noteState = await b033State();
      }
      if (!(await evaluate("!document.getElementById('profile-window').hidden"))) await openProfile();
      const pre = await b033State();
      assert.ok(pre.profile.letterEntries.some((e) => e.kind === kind), "清除前入口存在 " + kind);
      const cleared = await clearStoredByUI(kind);
      const keyName = kind === "saved" ? "psyche-saved-letter" : legacyKey;
      assert.equal(cleared.localStorage[keyName] ?? null, null, kind + " 对应存储键已删除");
      const other = kind === "saved" ? "legacy" : "saved";
      if (order.indexOf(kind) === 0) {
        assert.ok(cleared.profile.letterEntries.some((e) => e.kind === other), "清除 " + kind + " 不影响另一封回信");
      } else {
        assert.deepEqual(cleared.profile.letterEntries, [], "两封均清除后无回信入口");
      }
      assert.equal(cleared.lifeState.flags.note, keepNote, "清除回信不删除另行编辑的桌面便签");
      assert.equal(cleared.memoButtonHasNote, true, "桌面便签标记仍在");
      assert.equal(cleared.storedLetters.some((e) => e.kind === kind), false, "缓存/引用中已移除 " + kind);
      assert.equal(await evaluate(`window.__psycheSceneLife.showStoredLetter(${JSON.stringify(kind)})`), false, "showStoredLetter 返回 false " + kind);
      assert.equal(await evaluate("window.__psycheSceneLife.lastLetter()"), null, "lastLetter 缓存引用已清空");
      assert.equal(cleared.errors.length, 0, "无页面错误");
      trail.push({ kind, remaining: cleared.profile.letterEntries.map((e) => e.kind), noteKept: cleared.lifeState.flags.note === keepNote, keyGone: cleared.localStorage[keyName] == null });
      // refresh and reopen profile after each clear
      await reloadUser(server);
      const reloaded = await b033State();
      assert.equal(reloaded.localStorage[keyName] ?? null, null, kind + " 刷新后不复活");
      if (other === "saved") {
        // saved entry might have been cleared earlier; check expected remaining entries
        const expect = order.indexOf(kind) === 0 ? [other] : [];
        if (expect.length) assert.ok(reloaded.localStorage["psyche-saved-letter"], "saved still present when expected");
      }
      if (order.indexOf(kind) === 0) {
        const otherKey = other === "saved" ? "psyche-saved-letter" : legacyKey;
        assert.ok(reloaded.localStorage[otherKey], "另一封回信刷新后仍在");
        const rp = await openProfile();
        assert.ok(rp.profile.letterEntries.some((e) => e.kind === other), "刷新重开档案仍有另一封回信");
        assert.equal(rp.profile.letterEntries.some((e) => e.kind === kind), false, "刷新重开档案无已清除回信");
        await closeProfile();
      } else {
        const rp = await openProfile();
        assert.deepEqual(rp.profile.letterEntries, [], "全部清除后刷新重开档案无任何回信入口");
        assert.equal(rp.profile.letterHostHtml.includes("data-open-stored-letter"), false, "旧版可见入口不存在");
        await closeProfile();
      }
    }
    const after = await b033State();
    assert.equal(after.localStorage["psyche-saved-letter"] ?? null, null, "新回信键最终不存在");
    assert.equal(after.localStorage[legacyKey] ?? null, null, "旧版回信键最终不存在");
    assert.deepEqual(after.storedLetters, [], "缓存列表为空");
    const serverAfter = await server.stats();
    const memoryCountAfter = serverAfter.requests.filter((r) => /\/api\/memories/.test(r.path)).length;
    const memoryWrites = serverAfter.requests.slice(serverBefore.requests.length).filter((r) => /\/api\/memories/.test(r.path) && r.method !== "GET");
    assert.deepEqual(memoryWrites, [], "清除回信不调用/删除服务端记忆");
    const memoryRequests = serverAfter.requests.slice(serverBefore.requests.length).filter((r) => /\/api\/memories/.test(r.path));
    assert.ok(memoryRequests.every((r) => r.method === "GET"), "清除回信后的记忆请求仅只读刷新，无删除写入：" + JSON.stringify(memoryRequests));
    assert.equal(after.errors.length, 0, "页面无错误");
    return {
      variant: `run${run}: 显式保存新回信+含便签旧版→按 ${order.join("→")} 清除，每次确认后刷新重开档案`,
      order, trail, finalStorage: Object.keys(after.localStorage).sort(),
      memoryRequestsBeforeAfter: [memoryCountBefore, memoryCountAfter], memoryWrites: memoryWrites.length,
      screenshots: { profile: shot },
    };
  } finally { await server.stop(); }
}

const RUNNERS = { U080: caseU080, U081: caseU081, U082: caseU082, U083: caseU083, U084: caseU084, U085: caseU085 };

await mkdir(runtimeRoot, { recursive: true });
const tmpBase = await mkdtemp(join(runtimeRoot, "pb-"));
const profile = await mkdtemp(join(runtimeRoot, "pbr-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-gpu", "--disable-extensions", "--disable-background-timer-throttling", "--autoplay-policy=no-user-gesture-required",
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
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
      try {
        const evidence = await RUNNERS[name](run, tmpBase);
        results.push({ case: name, run, ok: true, evidence });
        console.log(`${name} run ${run}/${runs}: ok`);
      } catch (error) {
        let debug = null;
        try { debug = { state: await b033State(), observer: await observerState(), page: await pageState() }; }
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
  await sleep(300);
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
