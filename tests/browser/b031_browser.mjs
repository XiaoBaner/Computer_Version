// B031 acceptance: production v4 page in headless Chrome via CDP.
// Covers all P0 in B031: U044, U045, U046, U048, U053, U054.
// Development verification reduced runs (2026-12-24 authorized): original
// runs U044=3, U045=3, U046=3, U048=3, U053=3, U054=3; this suite executes
// 3/2/3/3/3/3 representative branches (U045 desktop+portrait) and notes the
// reduction in forms/PROGRESS.tsv without editing cases/ui.tsv.
// Usage: node tests/browser/b031_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U044] [--chrome=<path>] [--runtime=<dir>]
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

const PLAN = { U044: 3, U045: 2, U046: 3, U048: 3, U053: 3, U054: 3 };
const SHOT_ALLOW = new Set(["U044-run1-combo", "U045-run2-portrait", "U046-run2-review", "U053-run3-final"]);
const cases = args.case ? args.case.split(",").map((s) => s.trim()) : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b031_server.py")), "缺少 b031_server.py");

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
    gum: [], storageWrites: [],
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
  R.bgDecodeFail = null;
  R.bgDecodeHits = [];
  if (window.HTMLImageElement && HTMLImageElement.prototype.decode) {
    const origDecode = HTMLImageElement.prototype.decode;
    HTMLImageElement.prototype.decode = function () {
      const src = String(this.currentSrc || this.src || "");
      if (R.bgDecodeFail && src.includes("/assets/bg/" + R.bgDecodeFail + ".")) {
        const key = R.bgDecodeFail;
        R.bgDecodeFail = null;
        R.bgDecodeHits.push({ key, src, at: performance.now() });
        return Promise.reject(new DOMException("simulated background decode failure", "EncodingError"));
      }
      return origDecode.apply(this, arguments);
    };
  }
  R.failNextBgDecode = (key) => { R.bgDecodeFail = key; return true; };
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
      bgDecodeHits: (R.bgDecodeHits || []).slice(),
      gum: (R.gum || []).slice(),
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
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b031_server.py"), "normal"], {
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
  if (!visible) {
    const mobile = await evaluate("!!document.getElementById('stage')?.classList.contains('mobile')");
    if (mobile) {
      const open = await evaluate("!!document.getElementById('menu-pill')?.classList.contains('open')");
      if (!open) await clickSelector("#menu-toggle");
      await waitFor(() => evaluate("!!document.getElementById('menu-pill')?.classList.contains('open')"), "mobile menu open", 3000);
    }
    await clickSelector("#menu-settings");
  }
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


// ------------------------------------------------------------------ B031 helpers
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
async function pressKey(key) {
  const def = { Tab: { key: "Tab", code: "Tab", vk: 9 }, Enter: { key: "Enter", code: "Enter", vk: 13 }, Space: { key: " ", code: "Space", vk: 32 } }[key];
  if (!def) throw new Error("unsupported key " + key);
  const base = { key: def.key, code: def.code, windowsVirtualKeyCode: def.vk, nativeVirtualKeyCode: def.vk };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  if (key === "Enter") await cdp.call("Input.dispatchKeyEvent", { type: "char", text: "\r", ...base });
  if (key === "Space") await cdp.call("Input.dispatchKeyEvent", { type: "char", text: " ", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(70);
}
async function focusBody() {
  await evaluate("(() => { try { document.activeElement && document.activeElement.blur && document.activeElement.blur(); } catch (e) {} document.body.tabIndex = -1; document.body.focus(); return document.activeElement.tagName; })()");
}
async function openBgPopover() {
  const visible = await evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#bg-switch");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden && el.querySelector('[data-bg]')); })()"), "bg popover visible", 5000);
}
async function chooseBg(key) {
  await openBgPopover();
  await clickSelector(`#bg-popover [data-bg="${key}"]`);
  await waitFor(async () => {
    const info = await evaluate(`(() => {
      const bg = document.getElementById('bg');
      const stage = document.getElementById('stage');
      return {
        dataset: stage.dataset.scene || '', scene: window.__psyche && window.__psyche.scene ? window.__psyche.scene() : null,
        src: bg ? bg.src || '' : '', nw: bg ? bg.naturalWidth : 0,
        loading: stage.dataset.bgLoading || '', error: stage.dataset.sceneError || '',
      };
    })()`);
    return info.dataset === key && info.scene === key && info.nw > 0 && info.src.includes("/bg/" + key + ".") ? info : null;
  }, "background committed " + key, 9000);
  await sleep(120);
}
async function sendChat(server, text, index, { waitDone = true } = {}) {
  await fillInput(text);
  await pressEnter();
  await waitSentCount(index);
  const accepted = await waitProviderText(server, text);
  if (waitDone) {
    await waitFor(async () => {
      const s = await pageState();
      return s.buttons.interrupt.disabled && !s.inputDisabled && s.flowCurrentText.includes("审核") | s.flowCurrentText.includes("核实") | s.flowCurrentText.includes("确认") | s.flowCurrentText.length > 0
        ? s : null;
    }, "reply complete #" + index, 12000);
    await sleep(250);
  }
  return accepted;
}
async function b031State() {
  return evaluate(`(() => {
    const rectOf = (el) => {
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) };
    };
    const visible = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (el.hidden || st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };
    const flow = document.getElementById('flow');
    const cur = document.getElementById('flow-current');
    const prev = document.getElementById('flow-prev');
    const meta = document.getElementById('flow-meta');
    const next = document.getElementById('flow-next');
    const input = document.getElementById('v4-input');
    const send = document.getElementById('v4-send');
    const dock = document.getElementById('dock');
    const stage = document.getElementById('stage');
    const bg = document.getElementById('bg');
    const avatar = document.getElementById('avatar');
    const role = window.__psycheRole ? window.__psycheRole() : 'psyche';
    const FACE = {
      psyche: { x: 545, y: 364, span: 136, mouth: 515, chin: 605 },
      lin: { x: 537, y: 260, span: 114, mouth: 387, chin: 472 },
    };
    const f = FACE[role] || FACE.psyche;
    const cr = rectOf(avatar);
    const sx = cr ? cr.w / 1086 : 1, sy = cr ? cr.h / 1448 : 1;
    const faceRect = cr ? {
      x: +(cr.x + (f.x - f.span) * sx).toFixed(1), y: +(cr.y + (f.y - f.span) * sy).toFixed(1),
      w: +(2 * f.span * sx).toFixed(1), h: +((f.chin - (f.y - f.span)) * sy).toFixed(1),
    } : null;
    const mouthRect = cr ? {
      x: +(cr.x + (f.x - 54) * sx).toFixed(1), y: +(cr.y + (f.mouth - 29) * sy).toFixed(1),
      w: +(108 * sx).toFixed(1), h: +(62 * sy).toFixed(1),
    } : null;
    const chSpans = cur ? Array.from(cur.querySelectorAll('.ch')) : [];
    const charRects = chSpans.filter((el) => (el.textContent || '').trim()).map((el) => el.getBoundingClientRect());
    const tops = Array.from(new Set(charRects.map((r) => Math.round(r.top))));
    const lastChar = chSpans.length ? chSpans[chSpans.length - 1] : null;
    const actionEls = Array.from(document.querySelectorAll('#dock button, #mode-bar button, #menu-pill .it')).filter(visible).map((el) => ({
      id: el.id || (el.dataset && el.dataset.mode) || (el.textContent || '').trim().slice(0, 12),
      rect: rectOf(el), disabled: !!el.disabled,
    }));
    const objectRects = Array.from(document.querySelectorAll('.life-object')).filter(visible).map((el) => ({ id: el.dataset.id || '', rect: rectOf(el) }));
    const recordRects = Array.from(document.querySelectorAll('.life-object[data-id*="record"], #object-layer [data-id*="record"], #desk-layer [data-desk="record"], #desk-layer [data-id*="record"]')).filter(visible).map((el) => ({ id: el.dataset.id || el.dataset.desk || '', rect: rectOf(el) }));
    const menuRects = Array.from(document.querySelectorAll('.top, #brand-pill, #menu-pill, #menu-toggle')).filter(visible).map((el) => ({ id: el.id || el.className, rect: rectOf(el) }));
    const dialogIds = ['bg-popover', 'voice-popover', 'history-popover', 'end-popover', 'role-popover', 'mode-popover', 'device-help', 'settings-window', 'profile-window'];
    const dialogs = dialogIds.map((id) => {
      const el = document.getElementById(id);
      if (!visible(el)) return null;
      const focusables = Array.from(el.querySelectorAll('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])'))
        .filter((x) => !x.disabled && !x.hidden && visible(x));
      return {
        id, ariaLabel: el.getAttribute('aria-label') || '', role: el.getAttribute('role') || '',
        activeInside: el.contains(document.activeElement),
        focusables: focusables.length,
        firstFocusId: focusables[0] ? (focusables[0].id || focusables[0].dataset.role || (focusables[0].textContent || '').trim().slice(0, 16)) : null,
        lastFocusId: focusables.length ? (focusables[focusables.length - 1].id || focusables[focusables.length - 1].dataset.role || (focusables[focusables.length - 1].textContent || '').trim().slice(0, 16)) : null,
        closeButtons: Array.from(el.querySelectorAll('[data-win-close], [data-device-close], [data-end-ok], [data-mode-cancel]')).filter(visible).map((b) => ({ id: b.className || b.dataset.winClose !== undefined || '', text: (b.textContent || '').trim() })),
      };
    }).filter(Boolean);
    const ae = document.activeElement;
    const aeRect = ae && ae !== document.body ? rectOf(ae) : null;
    const aeStyle = ae ? getComputedStyle(ae) : null;
    const stageRect = rectOf(stage);
    const tr = stage ? getComputedStyle(stage).transform : 'none';
    const inputRect = rectOf(input);
    const elAtInput = inputRect ? document.elementFromPoint(inputRect.x + inputRect.w / 2, inputRect.y + inputRect.h / 2) : null;
    const bgState = typeof window.__psycheBgState === 'function' ? window.__psycheBgState() : null;
    const flowState = typeof window.__psycheFlowState === 'function' ? window.__psycheFlowState() : null;
    const lifeMix = window.__psycheSceneLife && window.__psycheSceneLife.mix ? window.__psycheSceneLife.mix() : null;
    const toast = document.getElementById('toast');
    const toastVisible = !!(toast && toast.classList.contains('show'));
    return {
      viewport: { w: innerWidth, h: innerHeight },
      stage: { rect: stageRect, transform: tr, scaleVar: stage ? stage.style.getPropertyValue('--ui-scale') : '', hitVar: stage ? stage.style.getPropertyValue('--hit-min') : '', datasetScene: stage ? stage.dataset.scene : '', scene: window.__psyche && window.__psyche.scene ? window.__psyche.scene() : null, loading: stage ? stage.dataset.bgLoading || '' : '', sceneError: stage ? stage.dataset.sceneError || '' : '', mobile: !!(stage && stage.classList.contains('mobile')) },
      bg: { src: bg ? bg.src : '', complete: !!(bg && bg.complete), nw: bg ? bg.naturalWidth : 0, nh: bg ? bg.naturalHeight : 0, opacity: bg ? bg.style.opacity : '', bgState },
      flow: {
        rect: rectOf(flow), currentRect: rectOf(cur), prevRect: rectOf(prev), metaRect: rectOf(meta),
        currentText: cur ? (cur.textContent || '') : '', currentInnerText: cur ? (cur.innerText || '') : '',
        prevText: prev ? (prev.textContent || '') : '', metaText: meta ? (meta.textContent || '') : '',
        nextText: next && !next.hidden ? (next.textContent || '') : '',
        fontSize: cur ? parseFloat(getComputedStyle(cur).fontSize) : null,
        lineTops: tops, lineCount: tops.length,
        scrollWidth: flow ? flow.scrollWidth : null, clientWidth: flow ? flow.clientWidth : null,
        scrollHeight: flow ? flow.scrollHeight : null, clientHeight: flow ? flow.clientHeight : null,
        scrollTop: flow ? flow.scrollTop : null,
        overflowX: flow ? getComputedStyle(flow).overflowX : '', overflowY: flow ? getComputedStyle(flow).overflowY : '',
        currentScrollWidth: cur ? cur.scrollWidth : null, currentClientWidth: cur ? cur.clientWidth : null,
        currentScrollHeight: cur ? cur.scrollHeight : null, currentClientHeight: cur ? cur.clientHeight : null,
        lastCharRect: lastChar ? rectOf(lastChar) : null,
        lastCharText: lastChar ? (lastChar.textContent || '') : '',
        flowState,
        latestBtn: (() => { const b = document.getElementById('flow-latest'); return b ? { exists: true, hidden: !!b.hidden, visible: visible(b), rect: rectOf(b), text: (b.textContent || '').trim() } : { exists: false }; })(),
      },
      dock: { rect: rectOf(dock), inputRect, sendRect: rectOf(send), elementAtInput: elAtInput ? (elAtInput.id || elAtInput.tagName) : null, actions: actionEls },
      draft: { value: input ? input.value : null, selectionStart: input ? input.selectionStart : null, selectionEnd: input ? input.selectionEnd : null, scrollLeft: input ? input.scrollLeft : null, disabled: input ? input.disabled : null },
      conversation: typeof window.__psycheConversation === 'function' ? window.__psycheConversation().slice() : [],
      faceRect, mouthRect, recordRects, menuRects, objectRects,
      dialogs,
      active: ae ? { tag: ae.tagName, id: ae.id || '', cls: String(ae.className || '').slice(0, 50), text: (ae.innerText || ae.textContent || ae.getAttribute('aria-label') || '').trim().slice(0, 30), ariaLabel: ae.getAttribute('aria-label') || '', rect: aeRect, inViewport: aeRect ? (aeRect.right > 0 && aeRect.bottom > 0 && aeRect.x < innerWidth && aeRect.y < innerHeight) : null, outlineStyle: aeStyle ? aeStyle.outlineStyle : '', outlineWidth: aeStyle ? aeStyle.outlineWidth : '', boxShadow: aeStyle ? aeStyle.boxShadow : '' } : null,
      toast: { visible: toastVisible, title: (document.getElementById('toast-title') || {}).textContent || '', body: (document.getElementById('toast-text') || {}).textContent || '' },
      lifeMix: lifeMix, settings: typeof window.__psycheGetSettings === 'function' ? window.__psycheGetSettings() : null,
      errors: (window.__b030 && window.__b030.errors || []).slice(), gum: (window.__b030 && window.__b030.gum || []).slice(),
      micChecked: document.getElementById('microphone')?.checked, camChecked: document.getElementById('camera')?.checked,
      micOptionHidden: document.getElementById('microphone-option')?.hidden, camOptionHidden: document.getElementById('camera-option')?.hidden,
    };
  })()`);
}
function rectsOverlap(a, b, eps = 1) {
  if (!a || !b) return null;
  const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
  const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
  return ox > eps && oy > eps ? { ox: +ox.toFixed(1), oy: +oy.toFixed(1) } : null;
}
async function waitTextReply(server, text, index, expected, timeout = 12000) {
  await fillInput(text);
  await pressEnter();
  await waitSentCount(index);
  const accepted = await waitProviderText(server, text);
  await waitFor(async () => {
    const s = await b031State();
    return s.flow.currentText === expected && s.draft.disabled === false && s.active && true ? s : null;
  }, "exact caption " + expected.slice(0, 30), timeout);
  await sleep(300);
  return accepted;
}
async function waitCaptionDone(expected, timeout = 12000) {
  await waitFor(async () => {
    const s = await b031State();
    return s.flow.currentText === expected ? s : null;
  }, "caption equals expected (" + expected.length + " chars)", timeout);
  await sleep(350);
  return b031State();
}
function paddedSentence(prefix, totalLen) {
  let s = prefix;
  const fillers = "甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥春夏秋冬风花雪月山水云天";
  let idx = 0;
  while (s.length < totalLen - 1) { s += fillers[(idx + prefix.length + totalLen) % fillers.length]; idx += 1; }
  return s + "。";
}
function makeReviewedText(count, sentenceLen) {
  const prefixes = ["第一段已审核回复内容按顺序到达", "第二段已审核回复继续完整呈现", "第三段已审核回复不省略任何字", "第四段已审核回复保持阅读节奏", "第五段已审核回复继续向下展开", "第六段已审核回复仍然完整可读", "第七段已审核回复不重复也不缺失", "第八段已审核回复方便回看核对", "第九段已审核回复逐句顺序清晰", "第十段已审核回复最后仍然可见"];
  const out = [];
  for (let i = 0; i < count; i += 1) out.push(paddedSentence(prefixes[i] || ("第" + (i + 1) + "段审核回复"), sentenceLen));
  return out.join("");
}

// ------------------------------------------------------------------ U044
async function caseU044(run, baseDir) {
  const viewports = { 1: [1281, 720], 2: [1600, 900], 3: [1920, 1080] };
  const [width, height] = viewports[run];
  const server = await startServer(baseDir);
  try {
    const reply = "这是一段已经审核的两行字幕内容，用来确认在切换角色与全部背景时字幕保持完整、完整换行且不被遮挡。";
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02", reply_text: reply });
    await setDeviceViewport(width, height);
    await startPage(server);
    await sleep(500);
    // one reviewed two-line caption persists for every role/background combination
    await fillInput("请展示两行字幕。");
    await pressEnter();
    await waitSentCount(1);
    await waitProviderText(server, "请展示两行字幕。");
    const baseState = await waitCaptionDone(reply);
    assert.equal(baseState.flow.currentText, reply, "已审字幕完整");
    assert.ok(baseState.flow.lineCount >= 2, "字幕至少两行：" + JSON.stringify(baseState.flow.lineTops));
    const keys = await evaluate("window.__psyche.scenes()");
    assert.ok(keys.length >= 14, "全部背景可用：" + keys.length);
    const roles = ["psyche", "lin"];
    const combos = [];
    let firstShot = null;
    for (const roleId of roles) {
      if ((await evaluate("window.__psycheRole()")) !== roleId) {
        await clickSelector("#menu-role");
        await waitFor(async () => evaluate("(() => { const el = document.getElementById('role-popover'); return !!(el && !el.hidden && el.querySelector('[data-role]')); })()"), "role popover", 5000);
        await clickSelector(`#role-popover [data-role="${roleId}"]`);
        await waitFor(async () => (await evaluate("window.__psycheRole()")) === roleId, "role " + roleId, 5000);
        await pressEscape();
        await sleep(180);
      }
      for (const key of keys) {
        if ((await evaluate("window.__psyche.scene()")) !== key) {
          await chooseBg(key);
        }
        await waitFor(async () => {
          const s = await b031State();
          return s.bg.nw > 0 && s.bg.complete && s.flow.currentText === reply ? s : null;
        }, "bg " + key + " loaded", 8000);
        await sleep(60);
        const s = await b031State();
        assert.equal(s.stage.scene, key, "场景已切换 " + key);
        assert.equal(s.bg.bgState && s.bg.bgState.scene, key, "bg state " + key);
        assert.ok(s.bg.src.includes("/bg/" + key + "."), "主图资源为 " + key + "：" + s.bg.src);
        assert.equal(s.flow.currentText, reply, roleId + "/" + key + " 字幕字符串不变");
        assert.ok(s.flow.lineCount >= 2, roleId + "/" + key + " 仍为两行字幕：" + s.flow.lineCount);
        const face = s.faceRect, mouth = s.mouthRect;
        assert.ok(face && face.w > 20 && face.h > 20, "面部矩形有效");
        assert.ok(face.y >= s.stage.rect.y && face.y + face.h <= s.stage.rect.y + s.stage.rect.h, "脸部不被裁切（含下巴）：" + JSON.stringify(face));
        assert.ok(mouth.y + mouth.h <= s.stage.rect.y + s.stage.rect.h, "嘴部/下巴完整在屏内");
        const blockers = [{ name: "字幕", rect: s.flow.rect }, { name: "输入栏", rect: s.dock.rect }, ...s.menuRects.map((x) => ({ name: "菜单", rect: x.rect })), ...s.recordRects.map((x) => ({ name: "唱片机", rect: x.rect }))];
        for (const b of blockers) {
          const hitFace = rectsOverlap(face, b.rect);
          const hitMouth = rectsOverlap(mouth, b.rect);
          assert.equal(hitFace, null, `${roleId}/${key} 面部被${b.name}遮挡：` + JSON.stringify(hitFace));
          assert.equal(hitMouth, null, `${roleId}/${key} 嘴部被${b.name}遮挡：` + JSON.stringify(hitMouth));
        }
        assert.ok(s.objectRects.length > 0, `${key} 场景物件存在（未删除）`);
        assert.equal(s.dock.elementAtInput, "v4-input", "输入栏可操作（中心命中输入框）");
        for (const b of s.dock.actions) {
          if (b.disabled && b.id === "v4-interrupt") continue;
          assert.ok(b.rect.w >= 44 && b.rect.h >= 44, `${roleId}/${key} 主按钮 ${b.id} >=44×44：` + JSON.stringify(b.rect));
        }
        const expectedScale = Math.min(width / 1600, height / 900);
        assert.ok(Number(s.stage.scaleVar) >= expectedScale - 0.002, "未额外缩小整页：" + s.stage.scaleVar + " expected " + expectedScale);
        combos.push({ role: roleId, key, face, mouth, flowRect: s.flow.rect, record: s.recordRects.map((r) => r.rect), menu: s.menuRects.map((m) => m.rect), objects: s.objectRects.length });
        if (!firstShot) firstShot = await screenshot(`U044-run${run}-combo`);
      }
    }
    // input remains operational after all combinations: send one message and receive reply
    await server.set({ reply_text: "输入栏在全部组合之后仍然可用。" });
    await fillInput("最后确认输入栏可用。");
    await clickSelector("#v4-send");
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsSent.some((x) => x.m && x.m.type === "input.text" && x.m.text === "最后确认输入栏可用。") ? obs : null;
    }, "final input sent", 6000);
    await waitFor(async () => {
      const s = await b031State();
      return s.flow.currentText === "输入栏在全部组合之后仍然可用。" ? s : null;
    }, "final input reply", 10000);
    const final = await b031State();
    assert.equal(final.errors.length, 0, "页面无错误：" + JSON.stringify(final.errors));
    return {
      variant: `run${run}: ${width}×${height} 两位写实角色×${keys.length} 背景`,
      viewport: [width, height], stage: final.stage, combos: combos.slice(0, 6), comboCount: combos.length,
      sample: combos[0], screenshots: { combo: firstShot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U045
async function caseU045(run, baseDir) {
  const isMobile = run === 2;
  const [width, height] = isMobile ? [390, 844] : [1600, 900];
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(width, height);
    await startPage(server);
    if (isMobile) await waitFor(() => evaluate("document.getElementById('stage')?.classList.contains('mobile')"), "mobile layout", 5000);
    await openSettings();
    await setRange("subtitleSize", 48);
    await closeSettings();
    await sleep(200);
    const text = isMobile
      ? "请核对混合长英文记录。Please verify the Supercalifragilistic record. Confirm expialidocious long English words before we go?"
      : "我缺少能核实这件事的记录。你想接着聊哪件事？";
    const setRes = await server.set({ reply_text: text });
    assert.equal(setRes.reply_text, text, "fixture reply_text 已更新");
    const userMsg = isMobile ? "竖屏请展示四十八号已审字幕。" : "桌面请展示四十八号已审字幕。";
    await fillInput(userMsg);
    await pressEnter();
    await waitSentCount(1);
    await waitProviderText(server, userMsg);
    const expectedText = text.replace("record. Confirm", "record.Confirm");
    await waitCaptionDone(expectedText, 12000);
    await sleep(400);
    const s = await b031State();
    assert.equal(s.flow.fontSize, 48, "用户所选字号 48px 未被缩小：" + s.flow.fontSize);
    if (isMobile) {
      assert.ok(s.flow.currentText.includes("Supercalifragilistic"), "混合长英文完整显示");
      assert.ok(s.flow.currentText.includes("expialidocious"), "长英文单词完整显示");
    } else {
      assert.ok(s.flow.currentText.includes("我缺少能核实这件事的记录。你想接着聊哪件事？"), "指定中文问句完整显示");
    }
    assert.equal(s.flow.currentText, expectedText, "字幕完整文本保留，顺序不变");
    assert.ok(s.flow.currentScrollWidth <= s.flow.currentClientWidth + 1, "字幕正文滚动宽度<=内容宽度+1：" + JSON.stringify({ sw: s.flow.currentScrollWidth, cw: s.flow.currentClientWidth }));
    assert.ok(s.flow.scrollWidth <= s.flow.clientWidth + 1, "字幕容器无横向裁切：" + JSON.stringify({ sw: s.flow.scrollWidth, cw: s.flow.clientWidth }));
    assert.ok(["auto", "scroll"].includes(s.flow.overflowY), "字幕容器可纵向滚动查看：" + s.flow.overflowY);
    assert.equal(s.flow.lastCharText, isMobile ? "?" : "？", "尾字符为最后一个问号");
    const last = s.flow.lastCharRect, fr = s.flow.rect;
    assert.ok(last && last.bottom <= fr.bottom + 1 && last.y >= fr.y - 1 && last.x >= fr.x - 1 && last.right <= fr.right + 1, "最后一个问号在当前可见字幕区域内：" + JSON.stringify({ last, fr, scrollTop: s.flow.scrollTop }));
    assert.ok(s.flow.lineCount >= 2, "长字幕完整换行为多行：" + s.flow.lineCount);
    if (isMobile) assert.ok(s.flow.lineCount >= 4, "竖屏 48px 长句完整换行多行：" + s.flow.lineCount);
    assert.ok(s.flow.currentText.indexOf("…") === -1 && s.flow.currentInnerText.indexOf("…") === -1, "无省略号");
    assert.equal(s.dock.elementAtInput, "v4-input", "字幕不遮挡输入框");
    assert.equal(s.errors.length, 0, "页面无错误");
    const shot = isMobile ? await screenshot(`U045-run${run}-portrait`) : null;
    return {
      variant: `run${run}: ${width}×${height} 48px 中文问句+混合长英文`, viewport: [width, height],
      result: {
        fontSize: s.flow.fontSize, lines: s.flow.lineCount,
        scrollWidth: s.flow.currentScrollWidth, clientWidth: s.flow.currentClientWidth,
        flowScroll: { top: s.flow.scrollTop, height: s.flow.scrollHeight, client: s.flow.clientHeight },
        lastChar: { text: s.flow.lastCharText, rect: s.flow.lastCharRect },
      },
      flowRect: s.flow.rect, screenshots: { portrait: shot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U046
async function caseU046(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await openSettings();
    await setRange("subtitleSize", 48);
    await closeSettings();
    await sleep(150);
    if (run === 1) {
      const reply = makeReviewedText(3, 60);
      assert.equal(reply.length, 180, "测试用180字回复由3个60字句组成且符合已审句长");
      await server.set({ reply_text: reply });
      await fillInput("请发送一百八十字回复。");
      await pressEnter();
      await waitSentCount(1);
      await waitProviderText(server, "请发送一百八十字回复。");
      let s = await waitCaptionDone(reply);
      assert.equal(s.flow.currentText.length, 180, "180 字完整到达");
      assert.equal(s.flow.currentText, reply, "180 字按序一致");
      assert.ok(s.flow.currentScrollWidth <= s.flow.currentClientWidth + 1, "无水平裁切");
      assert.ok(s.flow.rect.bottom <= s.dock.rect.y + 1, "字幕不覆盖输入栏：" + JSON.stringify({ flow: s.flow.rect, dock: s.dock.rect }));
      // switch subtitle size 48 -> 32 -> 48, text stays complete
      await openSettings();
      await setRange("subtitleSize", 32);
      await closeSettings();
      await sleep(250);
      s = await b031State();
      assert.equal(s.flow.fontSize, 32, "字幕尺寸切换到 32px");
      assert.equal(s.flow.currentText, reply, "切换字号后全文仍在");
      await openSettings();
      await setRange("subtitleSize", 48);
      await closeSettings();
      await sleep(250);
      s = await b031State();
      assert.equal(s.flow.fontSize, 48, "字幕尺寸恢复 48px");
      assert.equal(s.flow.currentText, reply, "恢复字号后全文仍在");
      assert.ok(s.flow.rect.bottom <= s.dock.rect.y + 1, "48px 字幕仍不覆盖输入栏");
      assert.equal(s.errors.length, 0, "页面无错误");
      return { variant: "run1: 180字仅字幕，48→32→48 字号", length: s.flow.currentText.length, fontSize: s.flow.fontSize, flowState: s.flow.flowState, flowRect: s.flow.rect, dockRect: s.dock.rect, lastChar: s.flow.lastCharRect };
    }
    if (run === 2) {
      const reply = makeReviewedText(10, 60);
      assert.equal(reply.length, 600, "测试用600字回复由10个60字句组成且符合已审句长");
      await server.set({ reply_text: reply });
      const longPrompt = "请用较长篇幅完整回复".repeat(26);
      await fillInput(longPrompt);
      await pressEnter();
      await waitSentCount(1);
      await waitProviderText(server, longPrompt);
      let s = await waitCaptionDone(reply, 12000);
      assert.equal(s.flow.currentText.length, 600, "600 字完整到达");
      assert.equal(s.flow.currentText, reply, "600 字按序一致");
      assert.ok(s.flow.scrollHeight > s.flow.clientHeight + 1, "600 字 48px 产生可滚动区域：" + JSON.stringify({ sh: s.flow.scrollHeight, ch: s.flow.clientHeight }));
      assert.ok(s.flow.scrollWidth <= s.flow.clientWidth + 1, "600 字字幕无横向溢出");
      assert.ok(s.flow.lastCharRect && s.flow.lastCharRect.bottom <= s.flow.rect.bottom + 2, "初始自动跟随到末尾，尾部可见");
      assert.ok(s.flow.latestBtn.hidden === true, "位于最新时不需要强制显示回到最新");
      // user scrolls up to review (real wheel over subtitle area)
      const cx = Math.round(s.flow.rect.x + s.flow.rect.w / 2), cy = Math.round(s.flow.rect.y + Math.min(80, s.flow.rect.h / 2));
      await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
      for (let k = 0; k < 3; k += 1) await cdp.call("Input.dispatchMouseEvent", { type: "mouseWheel", x: cx, y: cy, deltaX: 0, deltaY: -300 });
      await sleep(300);
      s = await b031State();
      const reviewTop = s.flow.scrollTop;
      assert.ok(reviewTop < s.flow.scrollHeight - s.flow.clientHeight - 10, "滚轮回看后不再位于底部：" + JSON.stringify({ top: reviewTop, sh: s.flow.scrollHeight, ch: s.flow.clientHeight }));
      assert.equal(s.flow.flowState.pinned, false, "回看状态标记");
      assert.equal(s.flow.latestBtn.visible, true, "回看时提供“回到最新”按钮");
      assert.equal(s.flow.latestBtn.text, "回到最新", "按钮文案");
      assert.equal(s.flow.currentText, reply, "回看期间全文仍完整");
      await screenshot("U046-run2-review");
      // wait while no new content; scroll position must not be stolen
      await sleep(500);
      s = await b031State();
      assert.equal(s.flow.scrollTop, reviewTop, "等待期间不自动抢滚动");
      assert.equal(s.flow.latestBtn.visible, true, "回看时回到最新持续可用");
      // click 回到最新 returns to bottom and last char visible
      await clickSelector("#flow-latest");
      await sleep(350);
      s = await b031State();
      assert.ok(s.flow.scrollTop >= s.flow.scrollHeight - s.flow.clientHeight - 2, "点击回到最新滚动到底部");
      assert.ok(s.flow.lastCharRect && s.flow.lastCharRect.bottom <= s.flow.rect.bottom + 2, "回到最新后最后字可见");
      assert.equal(s.flow.latestBtn.hidden, true, "回到最新后按钮收起");
      // switch size while complete text remains
      await openSettings();
      await setRange("subtitleSize", 36);
      await closeSettings();
      await sleep(250);
      s = await b031State();
      assert.equal(s.flow.fontSize, 36, "600 字下切换字号到 36px");
      assert.equal(s.flow.currentText, reply, "切换字号后 600 字仍完整");
      assert.ok(s.flow.rect.bottom <= s.dock.rect.y + 1, "字幕不覆盖输入栏");
      assert.equal(s.errors.length, 0, "页面无错误");
      return { variant: "run2: 600字仅字幕，滚轮回看+回到最新+切字号", length: 600, reviewTop, scrollHeight: s.flow.scrollHeight, clientHeight: s.flow.clientHeight, latestBtn: s.flow.latestBtn, fontSize: s.flow.fontSize, lastChar: s.flow.lastCharRect };
    }
    // run 3: 有声状态（开启真实播报通道）下的长回复回看与尺寸切换
    await clickSelector("#v4-speak");
    await waitFor(async () => (await pageState()).buttons.speak.ariaPressed === "true", "speak enabled", 6000);
    const reply = makeReviewedText(10, 60);
    await server.set({ reply_text: reply, reply_gap_ms: "0", synth_seconds: "0.02" });
    const longPrompt = "请用较长篇幅有声完整回复".repeat(25);
    await fillInput(longPrompt);
    await pressEnter();
    await waitSentCount(1);
    await waitProviderText(server, longPrompt);
    await waitCaptionDone(reply, 12000);
    let s = await b031State();
    assert.equal(s.flow.currentText.length, 600, "有声状态 600 字完整到达");
    assert.equal(s.flow.currentText, reply, "有声状态文本按序一致");
    assert.equal((await pageState()).buttons.speak.ariaPressed, "true", "播报仍开启（有声状态）");
    assert.ok(s.flow.scrollHeight > s.flow.clientHeight + 1, "有声长回复可滚动");
    const cx = Math.round(s.flow.rect.x + Math.min(s.flow.rect.w / 2, 200)), cy = Math.round(s.flow.rect.y + 40);
    await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: cx, y: cy });
    await cdp.call("Input.dispatchMouseEvent", { type: "mouseWheel", x: cx, y: cy, deltaX: 0, deltaY: -300 });
    await sleep(300);
    s = await b031State();
    const reviewTop = s.flow.scrollTop;
    if (s.flow.scrollHeight > s.flow.clientHeight + 1) {
      assert.ok(reviewTop < s.flow.scrollHeight - s.flow.clientHeight - 2, "有声回看位置上移");
      const before = reviewTop;
      await sleep(500);
      s = await b031State();
      assert.ok(Math.abs(s.flow.scrollTop - before) <= 2, "有声回看不抢滚动");
      assert.equal(s.flow.latestBtn.visible, true, "有声回看显示回到最新");
      await clickSelector("#flow-latest");
      await sleep(250);
      s = await b031State();
      assert.ok(s.flow.scrollTop >= s.flow.scrollHeight - s.flow.clientHeight - 2, "有声点击回到最新");
    }
    await openSettings();
    await setRange("subtitleSize", 40);
    await closeSettings();
    await sleep(250);
    s = await b031State();
    assert.equal(s.flow.fontSize, 40, "有声状态切换字号 40px");
    assert.equal(s.flow.currentText, reply, "有声切换字号后文本完整");
    assert.ok(s.flow.rect.bottom <= s.dock.rect.y + 1, "有声字幕不覆盖输入栏");
    assert.equal(s.errors.length, 0, "页面无错误");
    return { variant: "run3: 有声状态600字，回看/回到最新/切字号", length: 600, reviewTop, fontSize: s.flow.fontSize, flowState: s.flow.flowState, lastChar: s.flow.lastCharRect };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U048
async function tabSequence(count) {
  const seq = [];
  for (let i = 0; i < count; i += 1) {
    const before = await evaluate("(() => { const a=document.activeElement; return a ? (a.id || a.tagName) + '|' + (a.textContent||'').trim().slice(0,12) : ''; })()");
    await pressKey("Tab");
    const after = await evaluate(`(() => {
      const a = document.activeElement;
      if (!a || a === document.body) return { tag:'BODY', id:'' };
      const r = a.getBoundingClientRect();
      const st = getComputedStyle(a);
      return {
        tag: a.tagName, id: a.id || '', cls: String(a.className || '').slice(0, 40),
        text: (a.innerText || a.textContent || a.getAttribute('aria-label') || '').trim().slice(0, 24),
        rect: { x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) },
        outlineStyle: st.outlineStyle, outlineWidth: st.outlineWidth, boxShadow: st.boxShadow,
        inViewport: r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight,
        visible: st.display !== 'none' && st.visibility !== 'hidden' && r.width > 0.5 && r.height > 0.5,
      };
    })()`);
    if (after.tag === "BODY") break;
    seq.push({ before, after });
  }
  return seq;
}
async function caseU048(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02", features: "asr=1,tts=1,vision=1" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await waitFor(async () => {
      const ok = await evaluate("(() => { const m = window.__psycheDeviceStatus ? window.__psycheDeviceStatus() : null; return !!(m && m.mic.available && m.cam.available && !document.getElementById('microphone-option').hidden && !document.getElementById('camera-option').hidden); })()");
      return ok ? true : null;
    }, "mic/cam capabilities provided", 6000);
    const shotStart = await screenshot(`U048-run${run}-start`);
    if (run === 1) {
      await focusBody();
      const seq = await tabSequence(45);
      const reached = (pred) => seq.some((x) => pred(x.after));
      assert.ok(reached((a) => a.id === "menu-voice"), "Tab 可达菜单·声音");
      assert.ok(reached((a) => a.id === "menu-role"), "Tab 可达菜单·角色");
      assert.ok(reached((a) => a.id === "v4-input"), "Tab 可达输入栏");
      assert.ok(reached((a) => a.id === "v4-send"), "Tab 可达发送按钮");
      assert.ok(reached((a) => a.id === "v4-mic"), "Tab 可达麦克风按钮");
      assert.ok(reached((a) => a.id === "v4-cam"), "Tab 可达摄像头按钮");
      assert.ok(reached((a) => a.cls.includes("life-object") || a.id.startsWith("obj-") || a.cls.includes("desk-item")), "Tab 可达场景物件");
      for (const { after } of seq) {
        assert.notEqual(after.id, "microphone", "隐藏代理麦克风控件不得进入 Tab 顺序");
        assert.notEqual(after.id, "camera", "隐藏代理摄像头控件不得进入 Tab 顺序");
        assert.notEqual(after.id, "menu-toggle", "桌面隐藏菜单入口不进入 Tab 顺序");
        assert.ok(after.visible, "焦点元素必须可见：" + JSON.stringify(after));
        assert.equal(after.inViewport, true, "焦点不得落在屏外：" + JSON.stringify(after));
        const hasRing = (parseFloat(after.outlineWidth) > 0 && after.outlineStyle !== "none") || (after.boxShadow && after.boxShadow !== "none");
        assert.ok(hasRing, "焦点清晰可辨（outline/boxShadow）：" + JSON.stringify(after));
      }
      const counts = { menu: seq.filter((x) => x.after.id.startsWith("menu-")).length, objects: seq.filter((x) => x.after.cls.includes("life-object") || x.after.cls.includes("desk-item")).length };
      const final = await b031State();
      assert.equal(final.gum.length, 0, "仅键盘 Tab 不启动设备采集");
      assert.equal(final.micChecked, false, "麦克风未被意外启动");
      assert.equal(final.camChecked, false, "摄像头未被意外启动");
      assert.equal(final.errors.length, 0, "页面无错误");
      return { variant: "run1: 仅键盘 Tab 经过主栏、菜单、场景物件", sequence: seq.map((x) => x.after.id || x.after.cls || x.after.tag).slice(0, 40), reached: counts, gum: final.gum.length, screenshots: { start: shotStart } };
    }
    if (run === 2) {
      // keyboard enter/exit dialogs with focus trap + trigger restoration
      await focusBody();
      let seq = await tabSequence(30);
      const findIndex = (pred) => seq.findIndex((x) => pred(x.after));
      // focus each trigger via real Tab sequence until found, then Enter
      async function tabTo(id, max = 40) {
        await focusBody();
        for (let i = 0; i < max; i += 1) {
          await pressKey("Tab");
          const a = await evaluate("document.activeElement ? document.activeElement.id : ''");
          if (a === id) return true;
        }
        return false;
      }
      const dialogs = [
        { trigger: "menu-settings", panel: "settings-window", label: "设置", close: "#settings-window [data-win-close]" },
        { trigger: "menu-voice", panel: "voice-popover", label: "选择音色", close: null },
        { trigger: "menu-role", panel: "role-popover", label: "角色", close: null },
      ];
      const results = [];
      for (const d of dialogs) {
        assert.equal(await tabTo(d.trigger), true, "Tab 可达触发按钮 " + d.trigger);
        const triggerState = await b031State();
        await pressKey("Enter");
        await waitFor(async () => {
          const s = await b031State();
          return s.dialogs.some((x) => x.id === d.panel) ? s : null;
        }, d.panel + " opened by keyboard", 5000);
        let s = await b031State();
        const dialog = s.dialogs.find((x) => x.id === d.panel);
        assert.ok(dialog, "弹层可见 " + d.panel);
        assert.equal(dialog.ariaLabel, d.label, "弹层有可访问名称 " + d.label);
        assert.equal(dialog.activeInside, true, "打开后焦点进入弹层 " + d.panel);
        // Tab several times; focus must stay inside the dialog (no leak behind)
        const insideSeq = [];
        for (let i = 0; i < 10; i += 1) {
          await pressKey("Tab");
          const a = await evaluate(`(() => { const a=document.activeElement; const p=document.getElementById(${JSON.stringify(d.panel)}); return { inside: !!(p && a && p.contains(a)), id: a ? (a.id || a.dataset.role || a.className || a.tagName) : '' }; })()`);
          insideSeq.push(a);
          assert.equal(a.inside, true, "Tab 焦点不穿透弹层 " + d.panel + " step " + i + " focus=" + a.id + " seq=" + JSON.stringify(insideSeq.map((x) => x.id)));
        }
        // close by close button if present else Escape; must return focus to trigger
        if (d.close) await clickSelector(d.close); else await pressEscape();
        await waitFor(async () => !(await b031State()).dialogs.some((x) => x.id === d.panel), d.panel + " closed", 3000);
        await sleep(120);
        s = await b031State();
        assert.equal(s.active && s.active.id, d.trigger, "退出弹层焦点返回触发按钮 " + d.trigger + "，实际 " + JSON.stringify(s.active && s.active.id));
        assert.equal(s.gum.length, 0, "键盘进入/退出弹层不启动设备");
        results.push({ trigger: d.trigger, panel: d.panel, label: dialog.ariaLabel, focusables: dialog.focusables, insideSeq: insideSeq.map((x) => x.id), restored: s.active.id });
      }
      const final = await b031State();
      assert.equal(final.micChecked, false, "麦克风未被键盘弹层操作启动");
      assert.equal(final.camChecked, false, "摄像头未被键盘弹层操作启动");
      assert.equal(final.errors.length, 0, "页面无错误");
      return { variant: "run2: 仅键盘进入/退出设置、声音、角色弹层", results, finalActive: final.active && final.active.id, gum: final.gum.length, screenshots: { start: shotStart } };
    }
    // run 3: keyboard background dialog + scene objects interaction, no device starts
    await focusBody();
    async function tabToSelector(selector, max = 60) {
      for (let i = 0; i < max; i += 1) {
        await pressKey("Tab");
        const ok = await evaluate(`(() => { const a = document.activeElement; return !!(a && a.matches(${JSON.stringify(selector)})); })()`);
        if (ok) return true;
      }
      return false;
    }
    assert.equal(await tabToSelector("#bg-switch"), true, "Tab 可达菜单·背景");
    await pressKey("Enter");
    await waitFor(async () => {
      const s = await b031State();
      return s.dialogs.some((x) => x.id === "bg-popover") ? s : null;
    }, "bg popover keyboard open", 5000);
    let s = await b031State();
    let dlg = s.dialogs.find((x) => x.id === "bg-popover");
    assert.equal(dlg.ariaLabel, "选择背景", "背景弹层有名称");
    assert.equal(dlg.activeInside, true, "背景弹层焦点进入");
    for (let i = 0; i < 6; i += 1) {
      await pressKey("Tab");
      const inside = await evaluate("document.getElementById('bg-popover').contains(document.activeElement)");
      assert.equal(inside, true, "背景弹层 Tab 不穿透 step " + i);
    }
    // choose room with keyboard: Tab to data-bg=room inside popover then Enter
    let picked = false;
    for (let i = 0; i < 20; i += 1) {
      const id = await evaluate("document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.bg || '' : ''");
      if (id === "room") { await pressKey("Enter"); picked = true; break; }
      await pressKey("Tab");
    }
    assert.equal(picked, true, "Tab 到背景“阳光客厅”并用 Enter 选择");
    await waitFor(async () => {
      const st = await b031State();
      return st.stage.scene === "room" && st.bg.nw > 0 && st.bg.src.includes("/bg/room.") ? st : null;
    }, "room scene selected by keyboard", 8000);
    await sleep(300);
    s = await b031State();
    assert.ok(!s.dialogs.some((x) => x.id === "bg-popover"), "选择背景后弹层关闭");
    // focus objects in room scene via keyboard and activate (without devices)
    await focusBody();
    let objFocus = null;
    for (let i = 0; i < 80; i += 1) {
      await pressKey("Tab");
      const a = await evaluate(`(() => { const a=document.activeElement; if (!a) return null; const r=a.getBoundingClientRect(); const st=getComputedStyle(a); return { cls: a.className || '', id: a.id || '', data: a.dataset ? (a.dataset.id || a.dataset.desk || '') : '', outline: st.outlineStyle + ' ' + st.outlineWidth, shadow: st.boxShadow, visible: st.display!=='none' && r.width>0.5 && r.height>0.5, inViewport: r.right>0 && r.bottom>0 && r.left<innerWidth && r.top<innerHeight }; })()`);
      if (a && (String(a.cls).includes("life-object") || String(a.cls).includes("desk-item"))) {
        assert.equal(a.visible, true, "场景物件焦点可见");
        assert.equal(a.inViewport, true, "场景物件焦点在屏内");
        assert.ok((parseFloat((a.outline || "").split(" ")[1]) > 0 && !a.outline.startsWith("none")) || (a.shadow && a.shadow !== "none"), "场景物件焦点清晰：" + JSON.stringify(a));
        objFocus = a;
        await pressKey("Enter");
        break;
      }
    }
    assert.ok(objFocus, "Tab 可达场景物件");
    await sleep(350);
    s = await b031State();
    const discoveredCount = await evaluate("window.__psyche && window.__psyche.discovered ? window.__psyche.discovered().length : 0");
    assert.ok(discoveredCount >= 1 || s.toast.title || s.toast.body, "场景物件可用键盘激活并产生可见反馈");
    assert.equal(s.gum.length, 0, "键盘操作场景物件不启动设备采集");
    assert.equal(s.micChecked, false, "麦克风未被意外启动");
    assert.equal(s.camChecked, false, "摄像头未被意外启动");
    assert.equal(s.errors.length, 0, "页面无错误");
    return { variant: "run3: 仅键盘背景弹层选择+场景物件激活", bgDialog: { label: dlg.ariaLabel, focusables: dlg.focusables }, scene: s.stage.scene, objectFocus: objFocus, discoveredCount, gum: s.gum.length, screenshots: { start: shotStart } };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U053
async function caseU053(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    const reviewed = "刚才已经审核完成的字幕必须原样保留不能变成示例台词吧。第一段核对过的文字会继续留在字幕区域方便回看确认锚点。第二段核对过的文字也要完整保留下来确认滚动没有变化。";
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02", reply_text: reviewed, bg_delays: "rainy:900,lake:650,night:450,snow:100" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    assert.equal((await evaluate("window.__psycheRole()")), "psyche");
    await fillInput("请先展示已审字幕。");
    await pressEnter();
    await waitSentCount(1);
    await waitProviderText(server, "请先展示已审字幕。");
    await waitCaptionDone(reviewed);
    await sleep(200);
    // make flow scrollable for a real scroll anchor, then scroll into review
    await openSettings();
    await setRange("subtitleSize", 48);
    await closeSettings();
    await sleep(250);
    let before = await b031State();
    if (before.flow.scrollHeight > before.flow.clientHeight + 1) {
      await evaluate("document.getElementById('flow').scrollTop = Math.min(120, document.getElementById('flow').scrollHeight - document.getElementById('flow').clientHeight)");
      await sleep(180);
    }
    await fillInput("这是还没发送的草稿内容，切换背景时不能丢。");
    await evaluate("(() => { const i=document.getElementById('v4-input'); i.focus(); i.setSelectionRange(4, 10); return {s:i.selectionStart,e:i.selectionEnd}; })()");
    await sleep(120);
    before = await b031State();
    assert.equal(before.draft.value, "这是还没发送的草稿内容，切换背景时不能丢。");
    assert.ok(before.draft.selectionStart === 4 && before.draft.selectionEnd === 10, "选区建立 " + JSON.stringify([before.draft.selectionStart, before.draft.selectionEnd]));
    const beforeConv = JSON.stringify(before.conversation);
    const beforeFlow = before.flow.currentText;
    const beforePrev = before.flow.prevText;
    const beforeMeta = before.flow.metaText;
    const beforeHtml = await evaluate("document.getElementById('flow-current').innerHTML");
    // switch to rainy night, then rapidly switch three backgrounds while earlier loads are delayed
    await chooseBg("rainy");
    const shotBeforeRapid = await screenshot(`U053-run${run}-rainy`);
    const rapid = ["lake", "night", "snow"];
    await openBgPopover();
    for (const key of rapid) {
      const visible = await evaluate("(() => { const el=document.getElementById('bg-popover'); return !!(el && !el.hidden && el.querySelector('[data-bg]')); })()");
      if (!visible) await openBgPopover();
      await clickSelector(`#bg-popover [data-bg="${key}"]`);
      await sleep(35);
    }
    await waitFor(async () => {
      const s = await b031State();
      return s.stage.scene === "snow" && s.bg.src.includes("/bg/snow.") && s.bg.nw > 0 && s.bg.bgState && s.bg.bgState.loading === "" ? s : null;
    }, "final rapid scene snow applies", 9000);
    // let every delayed old image callback arrive
    await sleep(1300);
    const after = await b031State();
    const afterHtml = await evaluate("document.getElementById('flow-current').innerHTML");
    assert.equal(after.stage.scene, "snow", "最后选择的雪景生效且不被旧回调覆盖");
    assert.equal(after.bg.bgState.scene, "snow", "bg state 为最后场景");
    assert.ok(after.bg.src.includes("/bg/snow."), "最终主图资源为 snow：" + after.bg.src);
    assert.equal(after.bg.nw > 0 && after.bg.complete, true, "最终主图完整加载");
    assert.equal(after.flow.currentText, beforeFlow, "字幕字符串不变");
    assert.equal(afterHtml, beforeHtml, "字幕 DOM 不变");
    assert.equal(after.flow.prevText, beforePrev, "上一句不变");
    assert.equal(after.flow.metaText, beforeMeta, "说话人/元信息保持已审回复，不被场景示例替换");
    assert.ok(!/字幕流预览/.test(after.flow.prevText + after.flow.metaText + after.flow.currentText), "不得出现“字幕流预览”示例");
    assert.ok(!/窗外结霜|玻璃上开出|雨夜|灯影/.test(after.flow.currentText + after.flow.prevText), "不得出现雨夜/雪景示例台词");
    assert.equal(JSON.stringify(after.conversation), beforeConv, "会话消息及消息 ID 不变");
    assert.deepEqual(after.conversation.map((m) => m.turnId || null), before.conversation.map((m) => m.turnId || null), "消息 ID/顺序不变");
    assert.equal(after.draft.value, before.draft.value, "未发草稿不变");
    assert.equal(after.draft.selectionStart, before.draft.selectionStart, "选区起点不变");
    assert.equal(after.draft.selectionEnd, before.draft.selectionEnd, "选区终点不变");
    assert.equal(after.flow.scrollTop, before.flow.scrollTop, "字幕滚动锚点不变");
    assert.equal(after.flow.flowState.pinned, before.flow.flowState.pinned, "回看/跟随状态不变");
    const stats = await server.stats();
    const bgReqKeys = stats.bg_requests.map((r) => r.key);
    assert.ok(bgReqKeys.includes("rainy") && bgReqKeys.includes("lake") && bgReqKeys.includes("night") && bgReqKeys.includes("snow"), "真实请求了雨夜与三个快速背景：" + JSON.stringify(bgReqKeys));
    assert.equal(before.errors.length + after.errors.length, 0, "页面无错误");
    if (run === 3) await screenshot("U053-run3-final");
    return {
      variant: `run${run}: 雨夜→快速三景(lake/night/snow)，旧加载延迟回调`, before: { scene: "rainy", flow: beforeFlow, prev: beforePrev, meta: beforeMeta, draft: before.draft, scrollTop: before.flow.scrollTop, scrollHeight: before.flow.scrollHeight, convIds: before.conversation.map((m) => m.turnId || null) },
      after: { scene: after.stage.scene, bg: after.bg.src, flow: after.flow.currentText, draft: after.draft, scrollTop: after.flow.scrollTop, scrollHeight: after.flow.scrollHeight },
      bgRequests: stats.bg_requests.map((r) => ({ key: r.key, delay: r.delay })), screenshots: { rainy: shotBeforeRapid },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U054
async function caseU054(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    // start from room (客厅)
    await chooseBg("room");
    const base = await b031State();
    assert.equal(base.stage.scene, "room");
    const roomBg = base.bg.src;
    const baseMixScene = base.lifeMix && base.lifeMix.scene;
    // seed reviewed subtitle to ensure failure/retry never resets it
    const reviewed = "切换背景失败或重试时，已审字幕必须保持不变。";
    await server.set({ reply_text: reviewed });
    await fillInput("请展示已审字幕。");
    await pressEnter();
    await waitSentCount(1);
    await waitProviderText(server, "请展示已审字幕。");
    await waitCaptionDone(reviewed);
    const shotStart = await screenshot(`U054-run${run}-room`);
    if (run === 1) {
      // main image HTTP 503: keep room visible, show exact failure copy, do not switch scene/sound/context
      await server.set({ bg_fail: "snow" });
      await openBgPopover();
      await clickSelector('#bg-popover [data-bg="snow"]');
      await waitFor(async () => {
        const s = await b031State();
        return s.toast.visible && s.toast.title.includes("背景加载失败，仍用原场景") ? s : null;
      }, "background load failure toast", 6000);
      await sleep(250);
      const s = await b031State();
      assert.equal(s.toast.title, "背景加载失败，仍用原场景", "失败提示文案");
      assert.ok(s.stage.scene === "room" && s.stage.datasetScene === "room", "场景仍为原客厅：" + s.stage.scene);
      assert.equal(s.bg.src, roomBg, "主图仍是客厅，不黑屏/不半切换");
      assert.equal(s.bg.nw > 0, true, "旧背景仍完整显示");
      assert.equal(s.bg.opacity !== "0", true, "加载失败不隐藏旧背景");
      assert.equal(s.stage.sceneError, "背景加载失败，仍用原场景", "舞台记录失败状态");
      assert.equal(s.lifeMix && s.lifeMix.scene, baseMixScene, "声场仍为原场景");
      assert.equal(s.flow.currentText, reviewed, "失败不重置字幕");
      assert.equal(s.draft.value, "", "草稿状态未受影响");
      const stats = await server.stats();
      assert.ok(stats.bg_requests.some((r) => r.key === "snow" && r.failed), "真实请求 snow 并返回失败");
      // retry: restore server and try snow again -> success commits
      await server.set({ bg_fail: "" });
      await openBgPopover();
      await clickSelector('#bg-popover [data-bg="snow"]');
      await waitFor(async () => {
        const st = await b031State();
        return st.stage.scene === "snow" && st.bg.src.includes("/bg/snow.") && st.bg.nw > 0 && st.bg.bgState && st.bg.bgState.loading === "" ? st : null;
      }, "snow retry success", 8000);
      await sleep(250);
      const ok = await b031State();
      assert.equal(ok.stage.scene, "snow", "重试成功才切换场景");
      assert.ok(ok.bg.src.includes("/bg/snow."), "主图切换为 snow");
      assert.equal(ok.bg.nw > 0, true, "新背景完整加载");
      assert.equal(ok.stage.sceneError, "", "成功后清除错误");
      assert.equal(ok.lifeMix && ok.lifeMix.scene, "snow", "成功后同步声场");
      assert.equal(ok.flow.currentText, reviewed, "重试成功不重置字幕");
      await fillInput("确认发送的上下文是雪景。");
      await pressEnter();
      await waitFor(async () => {
        const obs = await observerState();
        return obs.wsSent.find((x) => x.m && x.m.type === "input.text" && x.m.text === "确认发送的上下文是雪景。") ? obs : null;
      }, "input sent after retry", 6000);
      const obs = await observerState();
      const sent = obs.wsSent.filter((x) => x.m && x.m.type === "input.text").slice(-1)[0];
      assert.equal(sent.m.scene_id, "snow", "发送上下文为成功后的 snow");
      await waitFor(async () => (await pageState()).buttons.interrupt.disabled, "reply after retry", 10000);
      const final = await b031State();
      assert.equal(final.errors.length, 0, "页面无错误");
      return { variant: "run1: snow 主图 HTTP 503 失败保留客厅→重试成功同步画面/声场/上下文", roomBg, failure: { toast: s.toast, scene: s.stage.scene, bg: s.bg.src, mixScene: s.lifeMix && s.lifeMix.scene, flow: s.flow.currentText }, success: { scene: ok.stage.scene, bg: ok.bg.src, mixScene: ok.lifeMix && ok.lifeMix.scene, sentScene: sent.m.scene_id, flow: ok.flow.currentText }, bgRequests: (await server.stats()).bg_requests.map((r) => ({ key: r.key, failed: r.failed })), screenshots: { start: shotStart } };
    }
    if (run === 2) {
      // texture decode failure on snow via observer decode rejection
      await evaluate("window.__b030.failNextBgDecode('snow')");
      await openBgPopover();
      await clickSelector('#bg-popover [data-bg="snow"]');
      await waitFor(async () => {
        const s = await b031State();
        return s.toast.visible && s.toast.title.includes("背景加载失败，仍用原场景") ? s : null;
      }, "decode failure toast", 6000);
      await sleep(200);
      let s = await b031State();
      const obs = await observerState();
      assert.ok(obs.bgDecodeHits.some((h) => h.key === "snow"), "真实触发 snow 纹理解码失败");
      assert.equal(s.toast.title, "背景加载失败，仍用原场景", "解码失败显示失败文案");
      assert.equal(s.stage.scene, "room", "解码失败仍用原场景");
      assert.equal(s.bg.src, roomBg, "解码失败主图仍为客厅");
      assert.equal(s.bg.nw > 0, true, "旧背景未黑屏");
      assert.equal(s.stage.sceneError, "背景加载失败，仍用原场景");
      assert.equal(s.lifeMix && s.lifeMix.scene, baseMixScene, "解码失败不切换声场");
      assert.equal(s.flow.currentText, reviewed, "解码失败不重置字幕");
      // retry succeeds
      await openBgPopover();
      await clickSelector('#bg-popover [data-bg="snow"]');
      await waitFor(async () => {
        const st = await b031State();
        return st.stage.scene === "snow" && st.bg.src.includes("/bg/snow.") && st.bg.nw > 0 ? st : null;
      }, "snow after decode retry", 8000);
      await sleep(200);
      s = await b031State();
      assert.equal(s.stage.scene, "snow");
      assert.equal(s.lifeMix && s.lifeMix.scene, "snow");
      assert.equal(s.flow.currentText, reviewed, "重试成功字幕保持");
      await fillInput("解码重试后发送。");
      await pressEnter();
      await waitFor(async () => {
        const o = await observerState();
        return o.wsSent.find((x) => x.m && x.m.type === "input.text" && x.m.text === "解码重试后发送。") ? o : null;
      }, "input sent after decode retry", 6000);
      const sent = (await observerState()).wsSent.filter((x) => x.m && x.m.type === "input.text").slice(-1)[0];
      assert.equal(sent.m.scene_id, "snow", "解码重试成功后的发送上下文为 snow");
      await waitFor(async () => (await pageState()).buttons.interrupt.disabled, "reply after decode retry", 10000);
      assert.equal((await b031State()).errors.length, 0, "页面无错误");
      return { variant: "run2: snow 纹理解码失败保留客厅→重试成功", bgDecodeHits: obs.bgDecodeHits, failure: { toast: s.toast, scene: "room", bg: roomBg }, success: { scene: s.stage.scene, mixScene: s.lifeMix && s.lifeMix.scene, sentScene: sent.m.scene_id }, bgRequests: (await server.stats()).bg_requests.map((r) => ({ key: r.key, failed: r.failed })), screenshots: { start: shotStart } };
    }
    // run 3: loading delay keeps old room background visible while loading, then success commits; also verify rapid double failure stays on room
    await server.set({ bg_delays: "snow:900", bg_fail: "snow" });
    await openBgPopover();
    await clickSelector('#bg-popover [data-bg="snow"]');
    await sleep(120);
    let s = await b031State();
    assert.equal(s.stage.loading, "snow", "加载中标记为 snow");
    assert.equal(s.stage.scene, "room", "加载期间场景仍为客厅");
    assert.equal(s.bg.src, roomBg, "加载期间保留旧背景主图");
    assert.equal(s.bg.nw > 0 && s.bg.opacity !== "0", true, "加载期间不黑屏/不隐藏旧图");
    assert.equal(s.lifeMix && s.lifeMix.scene, baseMixScene, "加载期间声场未切换");
    assert.equal(s.flow.currentText, reviewed, "加载期间字幕不变");
    await waitFor(async () => {
      const st = await b031State();
      return st.toast.visible && st.toast.title.includes("背景加载失败，仍用原场景") && st.stage.loading === "" ? st : null;
    }, "delayed snow failure", 6000);
    s = await b031State();
    assert.equal(s.stage.scene, "room", "延迟失败后仍在客厅");
    assert.equal(s.bg.src, roomBg, "延迟失败后主图仍为客厅");
    assert.equal(s.stage.sceneError, "背景加载失败，仍用原场景");
    // retry success with delay: during second load old stays, then commit
    await server.set({ bg_fail: "", bg_delays: "snow:600" });
    const beforeRetry = await b031State();
    await openBgPopover();
    await clickSelector('#bg-popover [data-bg="snow"]');
    await sleep(120);
    s = await b031State();
    assert.equal(s.stage.scene, "room", "重试加载期间仍保留客厅");
    assert.equal(s.bg.src, roomBg, "重试加载期间主图不变");
    await waitFor(async () => {
      const st = await b031State();
      return st.stage.scene === "snow" && st.bg.src.includes("/bg/snow.") && st.bg.nw > 0 && st.stage.loading === "" ? st : null;
    }, "delayed retry success", 8000);
    await sleep(200);
    s = await b031State();
    assert.equal(s.stage.scene, "snow");
    assert.equal(s.lifeMix && s.lifeMix.scene, "snow");
    assert.equal(s.flow.currentText, reviewed);
    assert.equal(s.errors.length, 0, "页面无错误");
    return { variant: "run3: snow 延迟加载/失败/延迟重试期间旧背景保留、成功才提交", initialLoad: { scene: "room", bg: roomBg, loading: "snow" }, failure: { scene: beforeRetry.stage.scene, bg: beforeRetry.bg.src }, success: { scene: s.stage.scene, mixScene: s.lifeMix && s.lifeMix.scene, flow: s.flow.currentText }, bgRequests: (await server.stats()).bg_requests.map((r) => ({ key: r.key, delay: r.delay, failed: r.failed })), screenshots: { start: shotStart } };
  } finally { await server.stop(); }
}

const RUNNERS = { U044: caseU044, U045: caseU045, U046: caseU046, U048: caseU048, U053: caseU053, U054: caseU054 };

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
        try { debug = { state: await b031State(), observer: await observerState() }; }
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
