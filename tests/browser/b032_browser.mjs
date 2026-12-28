// B032 acceptance: production v4 page in headless Chrome via CDP.
// Covers all P0 in B032: U055, U072, U076, U078 (voice frames via real WS).
// Development verification reduced runs (authorized 2026-12-24): original
// runs U055=3, U072=3, U076=3, U078=3 -> 2/3/2/3 representative branches.
// Usage: node tests/browser/b032_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U055] [--chrome=<path>] [--runtime=<dir>]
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
const PLAN = { U055: 2, U072: 3, U076: 2, U078: 3 };
const SHOT_ALLOW = new Set(["U055-run1-rainy", "U072-run1-room", "U076-run1-after", "U078-run1-dialog"]);
const cases = args.case ? args.case.split(",").map((s) => s.trim()) : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b032_server.py")), "缺少 b032_server.py");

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
    gum: [], storageWrites: [], wsRaw: [], gumDeny: null, readySceneModel: null, readyRequests: [],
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
      if (/\/ready(\?|$)/.test(String(url))) {
        R.readyRequests.push({ url: String(url), at: performance.now() });
        if (R.readySceneModel) {
          return response.json().then((data) => new Response(JSON.stringify(Object.assign({}, data, {
            components: Object.assign({}, data.components || {}, { scene_model: R.readySceneModel }),
          })), { status: response.status, headers: { "Content-Type": "application/json" } }));
        }
      }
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
    R.wsRaw.push(sock);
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
      const c = JSON.parse(JSON.stringify(constraints || {}));
      R.gum.push({ at: performance.now(), constraints: c });
      if (R.gumDeny === "video" && c.video) return Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
      if (R.gumDeny === "audio" && c.audio) return Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
      return original(constraints).then((stream) => {
        for (const track of stream.getTracks()) {
          R.rawTracks = R.rawTracks || []; R.rawTracks.push(track);
        }
        return stream;
      });
    };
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
      readyRequests: (R.readyRequests || []).slice(),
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
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b032_server.py"), "normal"], {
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


// ------------------------------------------------------------------ B032 helpers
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
async function b032State() {
  return evaluate(`(() => {
    const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1) }; };
    const input = document.getElementById('v4-input');
    const flowCur = document.getElementById('flow-current');
    const dialog = document.getElementById('scenery-choice');
    const cover = document.querySelector('.scenery-loading');
    const toast = document.getElementById('toast');
    const life = window.__psycheSceneLife;
    const lifeState = life && life.state ? life.state() : null;
    const mix = life && life.mix ? life.mix() : null;
    const env = life && life.contextState ? life.contextState() : null;
    const stage = document.getElementById('stage');
    const bg = document.getElementById('bg');
    const recRoom = document.querySelector('.life-object[data-id="room.record"]');
    const recDesk = document.querySelector('#desk-layer [data-desk="record"]');
    const capture = dialog ? dialog.querySelector('.capture-view') : null;
    const local = dialog ? dialog.querySelector('.local-view') : null;
    const keep = dialog ? dialog.querySelector('.keep-room') : null;
    const details = dialog ? dialog.querySelector('.pick-photo') : null;
    const gridButtons = dialog ? Array.from(dialog.querySelectorAll('.pick-grid [data-scenery]')).map((b) => ({ key: b.dataset.scenery, visible: b.getBoundingClientRect().width > 0 })) : [];
    return {
      viewport: { w: innerWidth, h: innerHeight },
      stage: { scene: window.__psyche && window.__psyche.scene ? window.__psyche.scene() : null, datasetScene: stage ? stage.dataset.scene : null, loading: stage ? stage.dataset.bgLoading || '' : '', error: stage ? stage.dataset.sceneError || '' : '' },
      bg: { src: bg ? bg.src : '', nw: bg ? bg.naturalWidth : 0, opacity: bg ? bg.style.opacity : '' },
      lifeState, mix, environment: env, discoveryCount: window.__psyche && window.__psyche.discovered ? window.__psyche.discovered().length : null,
      lastObject: window.__psyche && window.__psyche.lastObject ? window.__psyche.lastObject() : null,
      recordButtons: {
        room: recRoom ? { exists: true, playing: recRoom.classList.contains('playing'), pressed: recRoom.getAttribute('aria-pressed'), visible: recRoom.getBoundingClientRect().width > 0 } : { exists: false },
        desk: recDesk ? { exists: true, playing: recDesk.classList.contains('playing'), pressed: recDesk.getAttribute('aria-pressed'), visible: recDesk.getBoundingClientRect().width > 0 } : { exists: false },
      },
      flow: { currentText: flowCur ? (flowCur.textContent || '') : '', prevText: (document.getElementById('flow-prev') || {}).textContent || '', metaText: (document.getElementById('flow-meta') || {}).textContent || '' },
      draft: { value: input ? input.value : null, selectionStart: input ? input.selectionStart : null, selectionEnd: input ? input.selectionEnd : null, scrollLeft: input ? input.scrollLeft : null },
      conversation: typeof window.__psycheConversation === 'function' ? window.__psycheConversation().slice() : [],
      toast: { visible: !!(toast && toast.classList.contains('show')), title: (document.getElementById('toast-title') || {}).textContent || '', body: (document.getElementById('toast-text') || {}).textContent || '' },
      scenery: dialog ? {
        exists: true, open: !!dialog.open, text: (dialog.innerText || dialog.textContent || ''),
        modelNote: (dialog.querySelector('[data-scenery-model-note]') || {}).textContent || '',
        unavailableVisible: (() => { const el = dialog.querySelector('.scenery-unavailable'); return !!(el && !el.hidden); })(),
        unavailableText: (dialog.querySelector('.scenery-unavailable') || {}).textContent || '',
        capture: capture ? { hidden: !!capture.hidden, disabled: !!capture.disabled, visible: capture.getBoundingClientRect().width > 0, text: (capture.textContent || '').trim() } : null,
        local: local ? { hidden: !!local.hidden, disabled: !!local.disabled, visible: local.getBoundingClientRect().width > 0, text: (local.textContent || '').trim() } : null,
        keep: keep ? { hidden: !!keep.hidden, disabled: !!keep.disabled, visible: keep.getBoundingClientRect().width > 0, text: (keep.textContent || '').trim() } : null,
        detailsOpen: !!(details && details.open), gridButtons,
      } : { exists: false, open: false },
      cover: cover ? { hidden: !!cover.hidden, text: (cover.querySelector('span') || {}).textContent || '' } : null,
      settings: typeof window.__psycheGetSettings === 'function' ? window.__psycheGetSettings() : null,
      errors: (window.__b030 && window.__b030.errors || []).slice(),
      gum: (window.__b030 && window.__b030.gum || []).slice(),
      fetches: (window.__b030 && window.__b030.fetches || []).slice(),
      readyRequests: (window.__b030 && window.__b030.readyRequests || []).slice(),
    };
  })()`);
}
async function waitSceneCommit(key, timeout = 9000) {
  await waitFor(async () => {
    const s = await b032State();
    return s.stage.scene === key && s.stage.datasetScene === key && s.stage.loading === "" && s.bg.nw > 0 && s.bg.src.includes("/bg/" + key + ".") ? s : null;
  }, "scene committed " + key, timeout);
  await sleep(160);
  return b032State();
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
    const s = await b032State();
    return s.flow.currentText === text ? s : null;
  }, "caption " + text.slice(0, 24), timeout);
  await sleep(250);
  return b032State();
}
async function sendReviewed(server, userText, replyText, index) {
  if (replyText) await server.set({ reply_text: replyText });
  await fillInput(userText);
  await pressEnter();
  await waitSentCount(index);
  await waitProviderText(server, userText);
  await waitCaptionExact(replyText);
}
async function waitLifeReady(timeout = 12000) {
  return waitFor(async () => {
    const s = await b032State();
    return s.lifeState && s.lifeState.engineState === "ready" && s.mix ? s : null;
  }, "scene-life audio engine ready", timeout);
}
async function triggerGesture() {
  await clickSelector("#brand-pill");
  await sleep(120);
}
async function waitProviderCount(server, count, timeout = 10000) {
  return waitFor(async () => {
    const st = await server.stats();
    return st.provider.length >= count ? st : null;
  }, "provider count >= " + count, timeout);
}
function providerEntry(stats, text) {
  return stats.provider.filter((p) => p.text === text).slice(-1)[0] || null;
}
function remoteOrModelFetches(fetches) {
  return fetches.filter((f) => {
    const u = String(f.url || "");
    if (/\/ready(\?|$)/.test(u)) return false;
    if (/\.(onnx|wasm|bin|tflite|pt|safetensors)(\?|$)/i.test(u)) return true;
    if (/places|scene_model|clip|mobilenet|huggingface|cdn\.|https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(u)) return true;
    return false;
  });
}

// ------------------------------------------------------------------ U055
async function caseU055(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ asr_script: "one", reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await chooseBg("room");
    await triggerGesture();
    await waitLifeReady();
    // light the room lamp first (room.lamp) and optionally warm tea in run 2
    if (run === 2) await clickSelector('.life-object[data-id="room.tea"]');
    await clickSelector('.life-object[data-id="room.lamp"]');
    await waitFor(async () => {
      const s = await b032State();
      return s.lifeState && s.lifeState.flags.lampLit === true && String(s.environment || "").includes("lamp=on") && String(s.environment || "").includes("room.lamp:on") ? s : null;
    }, "room lamp lit and reflected in environment", 5000);
    const beforeOldTurn = await b032State();
    assert.equal(beforeOldTurn.lastObject, "room.lamp");
    assert.ok(beforeOldTurn.environment.startsWith("scene=room;"), "旧环境场景为 room：" + beforeOldTurn.environment);
    if (run === 2) assert.ok(beforeOldTurn.environment.includes("room.tea:warm"), "run2 茶杯状态在旧环境");
    // old turn in room
    const oldMsg = run === 1 ? "客厅这轮先验证台灯上下文。" : "客厅这一轮同时带着台灯和茶杯。";
    const oldReply = run === 1 ? "已记录客厅台灯的上下文。" : "已记录客厅台灯与茶杯的上下文。";
    await sendReviewed(server, oldMsg, oldReply, 1);
    await waitProviderCount(server, 1);
    const oldEntry = providerEntry(await server.stats(), oldMsg);
    assert.ok(oldEntry, "旧轮 provider 记录存在");
    assert.equal(oldEntry.scene_id, "room", "旧轮上下文为 room");
    assert.equal(oldEntry.object_id, "room.lamp", "旧轮 object_id=room.lamp");
    assert.ok(oldEntry.environment.includes("scene=room") && oldEntry.environment.includes("lamp=on") && oldEntry.environment.includes("room.lamp:on"), "旧轮环境含台灯：" + oldEntry.environment);
    const oldSnapshot = JSON.parse(JSON.stringify(oldEntry));
    const providerBeforeSwitch = (await server.stats()).provider.length;
    const readyBeforeSwitch = (await observerState()).wsSent.filter((x) => x.m && x.m.type === "session.ready").length;
    // switch to rainy night
    await chooseBg("rainy");
    await sleep(350);
    const afterSwitch = await b032State();
    assert.equal(afterSwitch.stage.scene, "rainy", "已切换雨夜灯影");
    assert.ok(!afterSwitch.lifeState.flags.lampLit, "旧台灯状态已清除");
    assert.deepEqual(afterSwitch.lifeState.objects, {}, "旧场景物件状态已清除");
    assert.equal(afterSwitch.lastObject, "", "lastObjectId 已清除");
    assert.ok(afterSwitch.environment.startsWith("scene=rainy;"), "新环境为 rainy：" + afterSwitch.environment);
    assert.ok(!afterSwitch.environment.includes("room.lamp") && !afterSwitch.environment.includes("lamp=on"), "新环境不含旧 room.lamp / 台灯状态：" + afterSwitch.environment);
    assert.ok(!afterSwitch.environment.includes("room.tea"), "新环境不含旧茶杯状态");
    const obsSwitch = await observerState();
    const readyFrames = obsSwitch.wsSent.filter((x) => x.m && x.m.type === "session.ready");
    assert.equal(readyFrames.length, readyBeforeSwitch + 1, "切景只补发一次 session.ready 更新上下文");
    const syncFrame = readyFrames[readyFrames.length - 1].m;
    assert.equal(syncFrame.scene_id, "rainy", "上下文 ready 帧 scene_id=rainy");
    assert.ok(!("discovered" in syncFrame) || !syncFrame.discovered.includes("room.lamp"), "ready 帧发现列表不含旧 room.lamp");
    assert.ok(!("object_id" in syncFrame), "ready 帧不含旧 object_id");
    assert.ok(/^scene=rainy;/.test(syncFrame.environment || ""), "ready 帧 environment 为 rainy：" + syncFrame.environment);
    assert.ok(!String(syncFrame.environment).includes("room.lamp") && !String(syncFrame.environment).includes("lamp=on"), "ready 帧不含旧台灯/物件");
    const statsAfterSwitch = await server.stats();
    assert.equal(statsAfterSwitch.provider.length, providerBeforeSwitch, "切景不得触发模型回复");
    const oldAfterSwitch = providerEntry(statsAfterSwitch, oldMsg);
    assert.deepEqual(oldAfterSwitch, oldSnapshot, "旧轮上下文快照保持不变");
    // voice turn first after switch: send real input.audio frames over the live WS
    const frameInfo = await evaluate(`(async () => {
      const R = window.__b030;
      const raw = (R.wsRaw || []).filter((s) => s.readyState === 1).slice(-1)[0];
      if (!raw) return { ok: false, reason: 'no-open-socket' };
      const msgs = (R.wsMessages || []).filter((x) => x.m && x.m.session_id);
      const sid = msgs.length ? msgs[msgs.length - 1].m.session_id : null;
      if (!sid) return { ok: false, reason: 'no-session-id' };
      const bytes = new Uint8Array(640);
      let bin = '';
      for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
      const b64 = btoa(bin);
      for (let i = 0; i < 30; i += 1) {
        raw.send(JSON.stringify({ v: 1, type: "input.audio", session_id: sid, seq: i, t_ms: i * 20, sample_rate: 16000, codec: "pcm_s16le", data: b64, epoch: 0 }));
        await new Promise((r) => setTimeout(r, 20));
      }
      return { ok: true, sid, sent: 30 };
    })()`);
    assert.equal(frameInfo.ok, true, "真实 WebSocket 发送 input.audio 帧：" + JSON.stringify(frameInfo));
    await waitFor(async () => {
      const st = await server.stats();
      return st.provider.some((p) => p.text === "今天的风很大") ? st : null;
    }, "voice turn accepted by real transport/provider", 12000);
    await waitFor(async () => {
      const s = await pageState();
      return s.buttons.interrupt.disabled && s.conversation.some((m) => m.role === "user" && m.text === "今天的风很大") ? s : null;
    }, "voice reply completed", 12000);
    const statsVoice = await server.stats();
    const voiceEntry = providerEntry(statsVoice, "今天的风很大");
    assert.ok(voiceEntry, "语音轮已到 provider");
    assert.equal(voiceEntry.scene_id, "rainy", "语音轮上下文 scene_id=rainy");
    assert.deepEqual(voiceEntry.discovered, [], "语音轮不含旧发现 room.lamp：" + JSON.stringify(voiceEntry.discovered));
    assert.equal(voiceEntry.object_id, null, "语音轮 object_id 为空");
    assert.ok(String(voiceEntry.environment || "").startsWith("scene=rainy;"), "语音轮环境为 rainy：" + voiceEntry.environment);
    assert.ok(!String(voiceEntry.environment).includes("room.lamp") && !String(voiceEntry.environment).includes("lamp=on"), "语音轮无旧台灯/物件");
    const obsAudio = await observerState();
    const audioFrames = obsAudio.wsSent.filter((x) => x.m && x.m.type === "input.audio");
    assert.equal(audioFrames.length, 30, "observer 捕获 30 个 input.audio 帧");
    const allowedAudioKeys = ["v", "type", "session_id", "seq", "t_ms", "sample_rate", "codec", "data", "epoch"];
    for (const frame of audioFrames) {
      for (const key of Object.keys(frame.m)) assert.ok(allowedAudioKeys.includes(key), "input.audio 夹带新字段：" + key);
      for (const forbidden of ["scene_id", "discovered", "object_id", "environment", "note", "text"]) assert.equal(forbidden in frame.m, false);
    }
    assert.equal(oldAfterSwitch && JSON.stringify(oldAfterSwitch), JSON.stringify(oldSnapshot), "切景后旧轮仍不变");
    // then text turn
    const textMsg = run === 1 ? "雨夜这轮再用文字确认上下文。" : "雨夜文字轮再次确认隔离。";
    const textReply = run === 1 ? "雨夜文字轮上下文已确认。" : "雨夜文字轮隔离再次确认。";
    await sendReviewed(server, textMsg, textReply, 2);
    const statsText = await server.stats();
    const textEntry = providerEntry(statsText, textMsg);
    assert.ok(textEntry, "文字轮到达 provider");
    assert.equal(textEntry.scene_id, "rainy", "文字轮 scene_id=rainy");
    assert.deepEqual(textEntry.discovered, [], "文字轮无旧发现");
    assert.equal(textEntry.object_id, null, "文字轮无旧 object_id");
    assert.ok(String(textEntry.environment || "").startsWith("scene=rainy;"), "文字轮环境 rainy：" + textEntry.environment);
    assert.ok(!String(textEntry.environment).includes("room.lamp") && !String(textEntry.environment).includes("lamp=on"), "文字轮无旧台灯/物件");
    assert.deepEqual(providerEntry(statsText, oldMsg), oldSnapshot, "全部新轮后旧轮仍不变");
    assert.equal(statsText.provider.filter((p) => p.text === oldMsg).length, 1, "旧轮仅一条记录不变");
    const final = await b032State();
    assert.equal(final.errors.length, 0, "页面无错误：" + JSON.stringify(final.errors));
    const shot = run === 1 ? await screenshot("U055-run1-rainy") : null;
    return {
      variant: run === 1 ? "run1: 客厅点灯→旧文字轮→切雨夜→语音轮→文字轮" : "run2: 客厅点灯+茶杯→旧文字轮→切雨夜→语音轮→文字轮",
      oldEntry: { text: oldSnapshot.text, scene_id: oldSnapshot.scene_id, object_id: oldSnapshot.object_id, environment: oldSnapshot.environment, discovered: oldSnapshot.discovered },
      syncReady: { scene_id: syncFrame.scene_id, object_id: syncFrame.object_id ?? null, environment: syncFrame.environment, discovered: syncFrame.discovered ?? null },
      voice: { frames: audioFrames.length, allowedKeys: allowedAudioKeys, provider: { scene_id: voiceEntry.scene_id, object_id: voiceEntry.object_id, environment: voiceEntry.environment, discovered: voiceEntry.discovered } },
      text: { provider: { scene_id: textEntry.scene_id, object_id: textEntry.object_id, environment: textEntry.environment, discovered: textEntry.discovered } },
      providerCountAtSwitch: providerBeforeSwitch, providerCountNow: statsText.provider.length,
      clearCheck: { lampLit: afterSwitch.lifeState.flags.lampLit, objects: afterSwitch.lifeState.objects, lastObject: afterSwitch.lastObject, environment: afterSwitch.environment },
      screenshots: { after: shot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U072
async function caseU072(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await chooseBg("room");
    await triggerGesture();
    await waitLifeReady();
    const scenes = await evaluate("window.__psyche.scenes()");
    assert.equal(scenes.length, 14, "14 景可枚举");
    // turn music/ambient on with non-zero master via real settings controls
    let s = await b032State();
    assert.equal(s.settings.masterVolume, 100);
    assert.equal(s.settings.ambientEnabled, true);
    assert.equal(s.settings.musicEnabled, true);
    assert.ok(s.mix.musicGain > 0, "初始自动音乐目标 >0");
    const roomAmbient = s.mix.ambienceGain;
    assert.ok(roomAmbient > 0, "环境目标 >0");
    // start via the room's record object (first of the two controls)
    await clickSelector('.life-object[data-id="room.record"]');
    await waitFor(async () => {
      const st = await b032State();
      return st.recordButtons.room.playing && st.recordButtons.desk.playing && st.mix.musicGain > 0 ? st : null;
    }, "both record UIs playing after room.record start", 5000);
    s = await b032State();
    assert.equal(s.recordButtons.room.pressed, "true");
    assert.equal(s.recordButtons.desk.pressed, "true");
    assert.ok(s.mix.musicGainEffective > 0, "主动播放音乐有效目标 >0");
    assert.ok(String(s.environment).includes("music=on"), "环境摘要 music=on");
    const shotRoom = run === 1 ? await screenshot("U072-run1-room") : null;
    const table = [];
    // visit all 14 scenes while playing: shared music target stays >0, stopped state not yet
    for (const key of scenes) {
      await evaluate(`window.__psyche.setScene(${JSON.stringify(key)})`);
      await waitSceneCommit(key);
      const st = await b032State();
      assert.ok(st.mix.musicGain > 0, key + " 播放状态跨景保持目标>0：" + st.mix.musicGain);
      assert.ok(st.mix.musicGainEffective > 0, key + " 播放有效目标>0");
      assert.ok(st.mix.ambienceGain > 0, key + " 环境通道仍开启");
      assert.equal(st.recordButtons.desk.playing, true, key + " 桌面唱片 UI 与共享播放态一致");
      assert.equal(st.recordButtons.desk.pressed, "true");
      assert.ok(String(st.environment).includes("music=on"), key + " 环境摘要 music=on");
      table.push({ scene: key, phase: "playing", musicGain: st.mix.musicGain, musicEffective: st.mix.musicGainEffective, ambientGain: st.mix.ambienceGain, environment: st.environment });
    }
    // lake formula check: musicVolume 50, D=1, active boost 1.7 -> 0.55*0.5*1.7 = 0.4675
    await evaluate("window.__psyche.setScene('lake')");
    await waitSceneCommit("lake");
    s = await b032State();
    assert.ok(Math.abs(s.mix.musicGain - 0.4675) < 0.0002, "湖畔主动播放目标=0.4675，实际 " + s.mix.musicGain);
    // return to room and stop via the OTHER player (desk)
    await evaluate("window.__psyche.setScene('room')");
    await waitSceneCommit("room");
    await clickSelector('#desk-layer [data-desk="record"]');
    await waitFor(async () => {
      const st = await b032State();
      return !st.recordButtons.room.playing && !st.recordButtons.desk.playing && st.mix.musicGain === 0 ? st : null;
    }, "both record UIs stopped after desk.record stop", 5000);
    s = await b032State();
    assert.equal(s.recordButtons.room.pressed, "false");
    assert.equal(s.recordButtons.desk.pressed, "false");
    assert.equal(s.mix.musicGain, 0, "停止后音乐目标=0");
    assert.equal(s.mix.musicGainEffective, 0, "停止后音乐有效目标=0");
    assert.ok(s.mix.ambienceGain > 0 && Math.abs(s.mix.ambienceGain - roomAmbient) < 0.0001, "环境通道未被误关");
    assert.ok(String(s.environment).includes("music=off"), "停止后环境摘要 music=off");
    // visit all 14 scenes stopped: must stay 0 and never auto-resume; ambient stays on
    for (const key of scenes) {
      await evaluate(`window.__psyche.setScene(${JSON.stringify(key)})`);
      await waitSceneCommit(key);
      const st = await b032State();
      assert.equal(st.mix.musicGain, 0, key + " 停止状态跨景保持且不复播");
      assert.equal(st.mix.musicGainEffective, 0, key + " 停止有效目标为 0");
      assert.ok(st.mix.ambienceGain > 0, key + " 环境通道保持 >0");
      assert.equal(st.recordButtons.desk.playing, false, key + " 唱片 UI 停止");
      assert.equal(st.recordButtons.desk.pressed, "false");
      assert.ok(String(st.environment).includes("music=off"), key + " 环境摘要 music=off");
      table.push({ scene: key, phase: "stopped", musicGain: st.mix.musicGain, musicEffective: st.mix.musicGainEffective, ambientGain: st.mix.ambienceGain, environment: st.environment });
    }
    assert.equal(table.length, 28, "14景×开停两相共28行增益表");
    // back to room: alternate two players several times, both UIs always agree
    await evaluate("window.__psyche.setScene('room')");
    await waitSceneCommit("room");
    const sequence = [
      { click: '#desk-layer [data-desk="record"]', playing: true },
      { click: '.life-object[data-id="room.record"]', playing: false },
      { click: '.life-object[data-id="room.record"]', playing: true },
      { click: '#desk-layer [data-desk="record"]', playing: false },
    ];
    const alternation = [];
    for (const step of sequence) {
      await clickSelector(step.click);
      await waitFor(async () => {
        const st = await b032State();
        return st.recordButtons.room.playing === step.playing && st.recordButtons.desk.playing === step.playing ? st : null;
      }, "alternating record state " + step.playing, 5000);
      const st = await b032State();
      assert.equal(st.recordButtons.room.pressed, String(step.playing));
      assert.equal(st.recordButtons.desk.pressed, String(step.playing));
      if (step.playing) {
        assert.ok(st.mix.musicGain > 0, "交替播放 target>0");
      } else {
        assert.equal(st.mix.musicGain, 0, "交替停止 target=0");
      }
      assert.ok(st.mix.ambienceGain > 0, "交替时环境通道未被误关");
      assert.ok(Math.abs(st.mix.ambienceGain - roomAmbient) < 0.0001, "交替时环境目标不变");
      assert.ok(String(st.environment).includes("music=" + (step.playing ? "on" : "off")));
      alternation.push({ click: step.click, playing: step.playing, bothUiAgree: true, musicGain: st.mix.musicGain, ambientGain: st.mix.ambienceGain, musicSummary: st.environment.match(/music=(on|off)/)[0] });
      await sleep(80);
    }
    const final = await b032State();
    assert.equal(final.errors.length, 0, "页面无错误");
    return { variant: `run${run}: 14景开停表 + 客厅双唱片机交替`, table, alternation, lakeActiveMusicGain: 0.4675, roomAmbient, finalMix: final.mix, screenshots: { room: shotRoom } };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U076
async function openSceneryByUser() {
  const visible = await evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#bg-switch");
  await waitFor(async () => evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden && el.querySelector('#bg-open-scenery')); })()"), "bg popover open", 5000);
  await clickSelector("#bg-open-scenery");
  await waitFor(async () => evaluate("(() => { const d = document.getElementById('scenery-choice'); return !!(d && d.open); })()"), "scenery dialog open", 5000);
  await sleep(350);
}
async function chooseSceneryManual(key) {
  const open = await evaluate("!!document.getElementById('scenery-choice')?.open");
  if (!open) await openSceneryByUser();
  const detailsOpen = await evaluate("!!document.querySelector('#scenery-choice .pick-photo')?.open");
  if (!detailsOpen) await clickSelector("#scenery-choice .pick-photo summary");
  await waitFor(async () => evaluate("!!document.querySelector('#scenery-choice .pick-photo')?.open"), "photo picker open", 3000);
  await clickSelector(`#scenery-choice [data-scenery="${key}"]`);
  await waitFor(async () => evaluate("!document.getElementById('scenery-choice')?.open"), "scenery dialog closes on manual pick", 3000);
  return waitSceneCommit(key);
}
async function chooseSceneryLocal() {
  const open = await evaluate("!!document.getElementById('scenery-choice')?.open");
  if (!open) await openSceneryByUser();
  await clickSelector("#scenery-choice .local-view");
  await waitFor(async () => evaluate("!document.getElementById('scenery-choice')?.open"), "scenery dialog closes on local recommendation", 3000);
  await waitFor(async () => {
    const s = await b032State();
    return s.stage.loading === "" && s.cover && s.cover.hidden && s.toast.visible ? s : null;
  }, "local recommendation applied", 6000);
  await sleep(200);
  return b032State();
}
async function chooseSceneryKeepRoom() {
  const open = await evaluate("!!document.getElementById('scenery-choice')?.open");
  if (!open) await openSceneryByUser();
  await clickSelector("#scenery-choice .keep-room");
  await waitFor(async () => evaluate("!document.getElementById('scenery-choice')?.open"), "scenery dialog closes on keep room", 3000);
  return waitSceneCommit("room");
}
async function caseU076(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    const reviewed = "已审核字幕在背景选择过程中必须保持不变。";
    await sendReviewed(server, "请展示已审字幕。", reviewed, 1);
    // unsent draft with selection
    await fillInput("这是背景选择前的未发草稿，必须保留。");
    await evaluate("(() => { const i=document.getElementById('v4-input'); i.focus(); i.setSelectionRange(3, 9); return true; })()");
    await sleep(120);
    const before = await b032State();
    assert.equal(before.flow.currentText, reviewed);
    assert.equal(before.draft.value, "这是背景选择前的未发草稿，必须保留。");
    assert.equal(before.draft.selectionStart, 3);
    assert.equal(before.draft.selectionEnd, 9);
    const convBefore = JSON.stringify(before.conversation);
    const providerBefore = (await server.stats()).provider.length;
    const trail = [];
    const manualFirst = run === 1 ? "snow" : "forest";
    let st = await chooseSceneryManual(manualFirst);
    assert.equal(st.stage.scene, manualFirst, "手选背景生效 " + manualFirst);
    trail.push({ step: "manual", key: manualFirst, scene: st.stage.scene });
    let preserved = await b032State();
    assert.equal(preserved.flow.currentText, reviewed, "手选后字幕不变");
    assert.equal(preserved.draft.value, before.draft.value, "手选后草稿不变");
    assert.equal(preserved.draft.selectionStart, before.draft.selectionStart);
    assert.equal(preserved.draft.selectionEnd, before.draft.selectionEnd);
    assert.equal(JSON.stringify(preserved.conversation), convBefore, "手选后历史不变");
    // local time recommendation
    st = await chooseSceneryLocal();
    assert.ok(st.stage.scene && (await evaluate("window.__psyche.scenes()")).includes(st.stage.scene), "当地时间推荐应用到合法场景");
    const recScene = st.stage.scene;
    assert.equal(st.toast.visible, true, "推荐显示提示");
    assert.ok(/已按昆明当地时间配景/.test(st.toast.title + st.toast.body), "提示标明当地时间配景：" + st.toast.title);
    assert.ok(!/摄像头|识别成功|已用摄像头搭配/.test(st.toast.title + st.toast.body), "不得把推荐说成摄像头识别：" + st.toast.title + " / " + st.toast.body);
    trail.push({ step: "local", key: recScene, toastTitle: st.toast.title, toastBody: st.toast.body });
    preserved = await b032State();
    assert.equal(preserved.flow.currentText, reviewed, "推荐后字幕不变");
    assert.equal(preserved.draft.value, before.draft.value, "推荐后草稿不变");
    assert.equal(preserved.draft.selectionStart, before.draft.selectionStart);
    assert.equal(preserved.draft.selectionEnd, before.draft.selectionEnd);
    assert.equal(JSON.stringify(preserved.conversation), convBefore, "推荐后历史不变");
    // keep original room last
    st = await chooseSceneryKeepRoom();
    assert.equal(st.stage.scene, "room", "使用原来的房间落地为 room");
    trail.push({ step: "original", key: "room", scene: st.stage.scene });
    await sleep(500);
    const after = await b032State();
    assert.equal(after.stage.scene, "room", "最后确认的背景保持 room");
    assert.equal(after.flow.currentText, reviewed, "最终字幕不变");
    assert.equal(after.flow.prevText, before.flow.prevText, "上一句不变");
    assert.equal(after.flow.metaText, before.flow.metaText, "字幕角色/元信息不变");
    assert.equal(after.draft.value, before.draft.value, "最终草稿不变");
    assert.equal(after.draft.selectionStart, before.draft.selectionStart, "选区起点不变");
    assert.equal(after.draft.selectionEnd, before.draft.selectionEnd, "选区终点不变");
    assert.equal(JSON.stringify(after.conversation), convBefore, "最终历史不变");
    assert.equal((await server.stats()).provider.length, providerBefore, "背景选择不触发模型回复");
    const obs = await observerState();
    assert.equal(obs.gum.length, 0, "手选/时间推荐/原房间全程不启动设备：gum=" + obs.gum.length);
    assert.equal(obs.errors.length, 0, "页面无错误");
    const shot = run === 1 ? await screenshot("U076-run1-after") : null;
    return { variant: `run${run}: 手选${manualFirst}→当地时间推荐(${recScene})→原房间room`, trail, preserved: { flow: after.flow.currentText, prev: after.flow.prevText, meta: after.flow.metaText, draft: after.draft, conversationCount: after.conversation.length, selection: [after.draft.selectionStart, after.draft.selectionEnd] }, gumCalls: obs.gum.length, providerDelta: 0, screenshots: { after: shot } };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U078
async function caseU078(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    const reviewed = "自动配景失败时已审字幕仍保持不变。";
    await sendReviewed(server, "请展示已审字幕。", reviewed, 1);
    await fillInput("背景无法自动识别时保留这段草稿。");
    await evaluate("(() => { const i=document.getElementById('v4-input'); i.setSelectionRange(2, 7); return true; })()");
    const before = await b032State();
    const convBefore = JSON.stringify(before.conversation);
    let kind = "";
    if (run === 1) {
      kind = "missing_local_models";
      await evaluate("window.__b030.readySceneModel = { ready: false, missing: ['scene_model.onnx'], mismatched: [], reason: 'missing_local_models' }; true");
    } else if (run === 2) {
      kind = "model_hash_mismatch";
      await evaluate("window.__b030.readySceneModel = { ready: false, missing: [], mismatched: ['scene_model.onnx'], reason: 'model_hash_mismatch' }; true");
    } else {
      kind = "camera_denied";
      await evaluate("window.__b030.readySceneModel = { ready: true, missing: [], mismatched: [], reason: null }; window.__b030.gumDeny = 'video'; true");
    }
    const fetchMark = (await observerState()).fetches.length;
    await openSceneryByUser();
    await waitFor(async () => {
      const s = await b032State();
      return s.scenery && s.scenery.open && !/正在检查自动识别状态/.test(s.scenery.modelNote) ? s : null;
    }, "scene model status rendered", 5000);
    let s = await b032State();
    const sc = s.scenery;
    assert.equal(sc.open, true);
    assert.equal(sc.local && sc.local.visible && !sc.local.disabled, true, "手选/时间建议替代项可用");
    assert.equal(sc.keep && sc.keep.visible && !sc.keep.disabled, true, "使用原来的房间可用");
    assert.equal(sc.gridButtons.length, 14, "手选 14 景备用项存在");
    assert.equal(["C:\\", "/home/", "file://", "/Users/"].some((m) => sc.text.includes(m)), false, "弹层不得展示本机路径");
    assert.equal(/https?:\/\/(?!127\.0\.0\.1|localhost)/i.test(sc.text), false, "弹层不得展示远端模型地址");
    if (run === 1 || run === 2) {
      const expectText = run === 1 ? "本地场景模型未安装" : "本地场景模型校验失败（哈希校验失败）";
      assert.ok(sc.modelNote.includes(expectText), "模型失败提示：" + sc.modelNote);
      assert.ok(sc.modelNote.includes("手选") && sc.modelNote.includes("当地时间配景"), "给出可操作替代项提示");
      assert.equal(sc.unavailableVisible, true, "显示自动识别暂不可用");
      assert.equal(sc.unavailableText.includes("自动识别暂不可用"), true);
      assert.equal(sc.capture && sc.capture.hidden, true, "缺失/校验失败模型不显示可点击取景");
      assert.equal(sc.capture && sc.capture.disabled, true, "取景按钮禁用");
      assert.ok(!/已用摄像头搭配背景|识别成功/.test(sc.text), "不把失败包装为已识别");
      const obs = await observerState();
      assert.equal(obs.gum.length, 0, "模型缺失/校验失败不申请设备");
      // alternative: time recommendation or manual works
      await clickSelector("#scenery-choice .local-view");
      await waitFor(async () => evaluate("!document.getElementById('scenery-choice')?.open"), "dialog closes after local fallback", 3000);
      await waitFor(async () => {
        const st = await b032State();
        return st.stage.loading === "" && st.cover && st.cover.hidden && st.toast.visible ? st : null;
      }, "local recommendation applied", 6000);
      await sleep(200);
      s = await b032State();
      assert.ok((await evaluate("window.__psyche.scenes()")).includes(s.stage.scene), "替代时间建议生效");
      assert.ok(/已按昆明当地时间配景/.test(s.toast.title + s.toast.body), "替代提示为当地时间配景");
      assert.ok(!/已用摄像头搭配背景|识别成功/.test(s.toast.title + s.toast.body), "替代提示不得冒充识别");
      const obs2 = await observerState();
      assert.equal(obs2.gum.length, 0, "替代路径仍不申请设备");
      const badFetches = remoteOrModelFetches(obs2.fetches.slice(fetchMark));
      assert.deepEqual(badFetches, [], "未请求远端或本地模型推理资源：" + JSON.stringify(badFetches));
      const after = await b032State();
      assert.equal(after.flow.currentText, reviewed, "失败/替代不覆盖已审字幕");
      assert.equal(after.draft.value, before.draft.value, "不丢草稿");
      assert.equal(after.draft.selectionStart, before.draft.selectionStart);
      assert.equal(after.draft.selectionEnd, before.draft.selectionEnd);
      assert.equal(JSON.stringify(after.conversation), convBefore, "不改历史");
      assert.equal(after.errors.length, 0, "页面无错误");
      const shot = run === 1 ? await screenshot("U078-run1-dialog") : null;
      return { variant: `run${run}: ${kind} → 替代当地时间建议`, kind, dialog: { modelNote: sc.modelNote, unavailableVisible: sc.unavailableVisible, capture: sc.capture && { hidden: sc.capture.hidden, disabled: sc.capture.disabled }, local: sc.local, keep: sc.keep }, toast: { title: after.toast.title, body: after.toast.body }, gumCalls: obs2.gum.length, modelFetches: badFetches, preserved: { flow: after.flow.currentText, draft: after.draft }, screenshots: { dialog: shot } };
    }
    // run 3: camera permission denied during brief capture -> fallback to time recommendation, no automatic retry
    assert.equal(sc.capture && sc.capture.visible && !sc.capture.hidden && !sc.capture.disabled, true, "模型就绪时取景入口可见可用");
    assert.ok(sc.modelNote.includes("本机"), "取景前说明本机处理");
    await clickSelector("#scenery-choice .capture-view");
    await waitFor(async () => {
      const st = await b032State();
      return st.toast.visible && /未能自动取景/.test(st.toast.title) ? st : null;
    }, "camera denial fallback toast", 8000);
    await sleep(350);
    s = await b032State();
    assert.ok(/未能自动取景/.test(s.toast.title), "摄像头拒绝显示未能自动取景");
    assert.ok(s.toast.body.includes("摄像头权限被拒绝"), "提示包含拒绝原因：" + s.toast.body);
    assert.ok(/已按昆明.*时段配景/.test(s.toast.body), "拒绝后回退到当地时间建议：" + s.toast.body);
    assert.ok(!/已用摄像头搭配背景|识别成功/.test(s.toast.title + s.toast.body), "拒绝后不得包装为已识别");
    assert.equal(["C:\\", "/home/", "file://", "/Users/"].some((m) => (s.toast.title + s.toast.body).includes(m)), false, "提示不得展示本机路径");
    const obsDenied = await observerState();
    const videoCalls = obsDenied.gum.filter((g) => g.constraints && g.constraints.video);
    assert.equal(videoCalls.length, 1, "仅一次摄像头取景请求（拒绝后不自动再申请）");
    assert.equal(videoCalls[0].constraints.audio, false, "取景不请求麦克风音频");
    await sleep(800);
    const obsLater = await observerState();
    assert.equal(obsLater.gum.filter((g) => g.constraints && g.constraints.video).length, 1, "等待后仍只有一次权限请求，无自动重试");
    const badFetches = remoteOrModelFetches(obsLater.fetches.slice(fetchMark));
    assert.deepEqual(badFetches, [], "拒绝取景后未请求远端/本地模型推理：" + JSON.stringify(badFetches));
    assert.equal(s.cover.hidden || s.cover.text === "", true, "取景加载覆盖层已关闭");
    assert.ok((await evaluate("window.__psyche.scenes()")).includes(s.stage.scene), "拒绝后回退的场景合法");
    // user can still choose alternative manually after denial
    let st = await chooseSceneryManual("snow");
    assert.equal(st.stage.scene, "snow", "拒绝后仍可用手选替代");
    assert.equal((await observerState()).gum.length, 1, "改用手选不再申请权限");
    st = await chooseSceneryKeepRoom();
    assert.equal(st.stage.scene, "room", "拒绝后仍可返回原房间");
    const after = await b032State();
    assert.equal(after.flow.currentText, reviewed, "拒绝流程不覆盖已审字幕");
    assert.equal(after.draft.value, before.draft.value, "拒绝流程不丢草稿");
    assert.equal(JSON.stringify(after.conversation), convBefore, "拒绝流程不改历史");
    assert.equal(after.errors.length, 0, "页面无错误");
    return { variant: "run3: 摄像头权限拒绝→回退时间建议→无自动重试→仍可手选/原房间", kind, dialog: { capture: sc.capture, modelNote: sc.modelNote }, denied: { toastTitle: s.toast.title, toastBody: s.toast.body, gumCalls: obsLater.gum.filter((g) => g.constraints && g.constraints.video).length, constraints: videoCalls[0].constraints }, manualAfter: "snow", finalScene: after.stage.scene, gumTotal: (await observerState()).gum.length, modelFetches: badFetches };
  } finally { await server.stop(); }
}

const RUNNERS = { U055: caseU055, U072: caseU072, U076: caseU076, U078: caseU078 };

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
        try { debug = { state: await b032State(), observer: await observerState(), page: await pageState() }; }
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
