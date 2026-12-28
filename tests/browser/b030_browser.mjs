// B030 desktop acceptance: production v4 page in headless Chrome via CDP.
// Real Flask app, WebSocket transport, live-session, connection.mjs, devices.mjs
// and v4 UI are used. Dialogue/TTS/ASR backends are deterministic fixtures;
// preview HTTP order and Web Audio objects are instrumented at the page boundary.
// Covers U032 (5), U033 (3), U034 (3), U036 (3) = 14 desktop runs.
// (U041/U042 mobile viewports are outside the approved course-demo scope.)
//
// Usage: node tests/browser/b030_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U032] [--chrome=<path>] [--runtime=<dir>]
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
const PLAN = { U032: 3, U033: 3, U034: 3, U036: 3, U041: 2, U042: 3 };
const SHOT_ALLOW = new Set(["U033-run2-after", "U034-run2-after", "U036-run1-settings", "U042-run2-profile"]);
const cases = args.case ? args.case.split(",").map((s) => s.trim()) : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b030_server.py")), "缺少 b030_server.py");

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
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b030_server.py"), "normal"], {
    cwd: root, env: { ...process.env, PSYCHE_B030_TMP: runtimeRoot },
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

// ------------------------------------------------------------------ U032
async function caseU032(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ synth_seconds: "0.02" });
    await startPage(server);
    await openVoicePopover();
    assert.ok(await evaluate("!!(window.__psycheVoicePreview && typeof window.__psycheVoicePreview.snapshot === 'function')"),
      "页面必须提供试听代次/音源控制器用于观测（窗口 __psycheVoicePreview）");
    await evaluate("window.__b030.setPreviewPolicy({ B: 'hold', '13': 'hold' })");
    const shotStart = await screenshot(`U032-run${run}-start`);
    let variant = "";
    if (run === 1) {
      variant = "先点 B 再点 13，13 先返回并播放，最后才返回 B";
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitFor(async () => (await observerState()).pendingPreview.B === 1, "B held");
      await clickSelector('#voice-popover [data-preview="13"]');
      await waitFor(async () => (await observerState()).pendingPreview['13'] === 1, "13 held");
      assert.equal(await evaluate("window.__b030.resolvePreview('13', 0, {})"), true);
      await waitPreviewStatus("正在试听：小优");
      await waitFor(async () => {
        const obs = await observerState();
        return obs.audio.length === 1 && activeAudios(obs).length === 1 ? obs : null;
      }, "13 playing");
      assert.equal(await evaluate("window.__b030.resolvePreview('B', 0, {})"), true);
      await sleep(140);
      const obs = await observerState();
      const state = await pageState();
      const snap = state.previewSnap;
      assert.equal(obs.audio.length, 1, "B 的迟到成功响应不得创建第二个音源");
      assert.equal(obs.urlCreates.length, 1, "只有 13 建立对象 URL");
      assert.equal(activeAudios(obs).length, 1, "任一时刻有效试听源至多一个");
      assert.ok(activeAudios(obs)[0].url.includes("psyche-b030-1"), "有效音源为 13 的对象 URL");
      assert.ok(state.previewStatusText.includes("正在试听：小优"), "状态保持 13 播放：" + state.previewStatusText);
      assert.ok(snap && snap.stats.staleIgnored >= 1, "迟到 B 响应被代次校验丢弃");
      assert.equal(snap.pending, null, "无遗留未完成请求");
      assert.ok(snap.active && snap.active.id === "13", "活动试听为 13");
      assert.ok(snap.history.some((h) => h.kind === "playing" && h.id === "13"), "代次历史记录 13 开始播放");
      assert.equal(obs.errors.length, 0, "页面无错误");
      return { variant, previewStatus: state.previewStatusText, snap, obs: { audio: obs.audio, urlCreates: obs.urlCreates, urlRevokes: obs.urlRevokes, previewRequests: obs.previewRequests, previewAborts: obs.previewAborts }, screenshots: { start: shotStart } };
    }
    if (run === 2) {
      variant = "B 的 play() 未决时点 13；13 已播放后 B 的 play 才 resolve，不得暂停 13";
      await evaluate("window.__b030.setPreviewPolicy({ B: 'resolve', '13': 'resolve' }); window.__b030.setAudioPlayModes(['hold', 'resolve'])");
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitFor(async () => {
        const obs = await observerState();
        return obs.audio.length === 1 && obs.audio[0].playCalls === 1 ? obs : null;
      }, "B audio created with pending play");
      await clickSelector('#voice-popover [data-preview="13"]');
      await waitPreviewStatus("正在试听：小优");
      await waitFor(async () => {
        const obs = await observerState();
        return obs.audio.length === 2 && activeAudios(obs).length === 1 && activeAudios(obs)[0].id === 2 ? obs : null;
      }, "13 playing while B play still pending");
      assert.equal(await evaluate("window.__b030.resolveAudioPlay(1)"), true);
      await sleep(140);
      const obs = await observerState();
      const state = await pageState();
      const snap = state.previewSnap;
      const audio13 = obs.audio.find((a) => a.id === 2);
      const audioB = obs.audio.find((a) => a.id === 1);
      assert.ok(audioB.pausedCount >= 1, "B 被停止并暂停");
      assert.equal(audioB.paused, true, "B 不再活动");
      assert.equal(audio13.paused, false, "13 不得被过时的 B 播放完成暂停");
      assert.equal(audio13.pausedCount, 0, "13 从未被暂停");
      assert.equal(activeAudios(obs).length, 1, "活动音源仅为 13");
      assert.ok(state.previewStatusText.includes("正在试听：小优"), "状态仍为 13：" + state.previewStatusText);
      assert.ok(snap && snap.stats.audioStarts === 1 && snap.stats.staleIgnored >= 1, "仅一次开始播放，旧代次被忽略");
      assert.equal(snap.active && snap.active.id, "13");
      assert.equal(obs.previewRequests.length, 2, "两次请求均有记录");
      assert.equal(obs.errors.length, 0, "页面无错误");
      return { variant, audio: obs.audio, audioEvents: obs.audioEvents, snap, screenshots: { start: shotStart } };
    }
    if (run === 3) {
      variant = "B 播放后点 13；B 的过期 ended 事件在 13 播放后到达，不得覆盖当前状态";
      await evaluate("window.__b030.setPreviewPolicy({ B: 'resolve', '13': 'resolve' })");
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitPreviewStatus("正在试听：小红");
      await waitFor(async () => activeAudios(await observerState()).length === 1, "B playing");
      await clickSelector('#voice-popover [data-preview="13"]');
      await waitPreviewStatus("正在试听：小优");
      await waitFor(async () => {
        const obs = await observerState();
        return obs.audio.length === 2 && activeAudios(obs).length === 1 && activeAudios(obs)[0].id === 2 ? obs : null;
      }, "13 playing");
      assert.equal(await evaluate("window.__b030.emitAudioEnded(1)"), true);
      await sleep(120);
      const obs = await observerState();
      const state = await pageState();
      const snap = state.previewSnap;
      assert.equal(obs.audio.find((a) => a.id === 1).endedListeners, 0, "旧 B 音源的 ended 监听已移除");
      assert.ok(state.previewStatusText.includes("正在试听：小优"), "过期 ended 不覆盖 13 状态：" + state.previewStatusText);
      assert.equal(activeAudios(obs).length, 1, "13 仍为唯一活动音源");
      assert.ok(!/试听结束：小红/.test(state.previewStatusText || ""), "不得出现过期结束文案");
      assert.ok(snap && snap.stats.audioStarts === 2, "两段各自开始一次，旧源已停止");
      assert.ok((obs.urlRevokes || []).some((r) => r.url === obs.audio.find((a) => a.id === 1).url), "旧 B 对象 URL 已回收");
      assert.equal(obs.errors.length, 0, "页面无错误");
      return { variant, previewStatus: state.previewStatusText, audio: obs.audio, audioEvents: obs.audioEvents, snap, screenshots: { start: shotStart } };
    }
    if (run === 4) {
      variant = "B 播放中点 13；13 返回 503 失败，B 已停止且不恢复，状态显示失败";
      await evaluate("window.__b030.setPreviewPolicy({ B: 'resolve', '13': 'error' })");
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitPreviewStatus("正在试听：小红");
      await waitFor(async () => activeAudios(await observerState()).length === 1, "B playing");
      await clickSelector('#voice-popover [data-preview="13"]');
      await waitPreviewStatus("试听失败");
      await sleep(100);
      const obs = await observerState();
      const state = await pageState();
      const snap = state.previewSnap;
      assert.equal(activeAudios(obs).length, 0, "失败后无活动音源");
      assert.equal(obs.audio.length, 1, "失败请求不创建音频对象");
      assert.equal(obs.audio.find((a) => a.id === 1).paused, true, "旧 B 已停止");
      assert.ok(obs.urlRevokes.some((r) => r.url === obs.audio.find((a) => a.id === 1).url), "旧 B URL 已回收");
      assert.match(state.previewStatusText, /试听失败：当前语音服务暂不可用。/, "显示最新失败原因");
      assert.equal(snap && snap.active, null, "无活动试听");
      assert.equal(snap && snap.pending, null, "无遗留请求");
      assert.equal(obs.errors.length, 0, "页面无错误");
      return { variant, previewStatus: state.previewStatusText, audio: obs.audio, urlRevokes: obs.urlRevokes, snap, screenshots: { start: shotStart } };
    }
    variant = "连点 B、13、B；仅最后一次 B 可播放，较早的 13 与 B 迟到响应均被丢弃";
    await clickSelector('#voice-popover [data-preview="B"]');
    await waitFor(async () => (await observerState()).pendingPreview.B === 1, "first B held");
    await clickSelector('#voice-popover [data-preview="13"]');
    await waitFor(async () => (await observerState()).pendingPreview['13'] === 1, "13 held");
    await clickSelector('#voice-popover [data-preview="B"]');
    await waitFor(async () => (await observerState()).pendingPreview.B === 2, "second B held");
    assert.equal(await evaluate("window.__b030.resolvePreview('B', 1, {})"), true, "resolve latest B first");
    await waitPreviewStatus("正在试听：小红");
    await waitFor(async () => activeAudios(await observerState()).length === 1, "latest B playing");
    assert.equal(await evaluate("window.__b030.resolvePreview('13', 0, {})"), true, "late 13 resolves");
    assert.equal(await evaluate("window.__b030.resolvePreview('B', 0, {})"), true, "late first B resolves");
    await sleep(140);
    const obs = await observerState();
    const state = await pageState();
    const snap = state.previewSnap;
    assert.equal(obs.audio.length, 1, "仅最新一次 B 创建音频对象");
    assert.equal(activeAudios(obs).length, 1, "仅一个活动音源");
    assert.ok(state.previewStatusText.includes("正在试听：小红"), "状态为最新 B：" + state.previewStatusText);
    assert.equal(snap && snap.stats.requests, 3, "三次请求均有代次记录");
    assert.ok(snap && snap.stats.staleIgnored >= 2, "两次旧响应被忽略");
    assert.ok(snap && snap.active && snap.active.id === "B", "活动音源为 B");
    assert.equal(obs.previewRequests.length, 3, "HTTP 请求计数为 3");
    assert.ok(obs.previewAborts.length >= 2, "被顶替的请求均收到取消信号");
    assert.equal(obs.errors.length, 0, "页面无错误");
    return { variant, previewStatus: state.previewStatusText, snap, obs: { audio: obs.audio, previewRequests: obs.previewRequests, previewAborts: obs.previewAborts, urlCreates: obs.urlCreates, urlRevokes: obs.urlRevokes }, screenshots: { start: shotStart } };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U033
async function caseU033(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ synth_seconds: "0.02", reply_gap_ms: "0" });
    await startPage(server);
    const shotStart = await screenshot(`U033-run${run}-start`);
    if (run === 1) {
      // Path A: close panel while pending; Path B: switch role while playing.
      await openVoicePopover();
      await evaluate("window.__b030.setPreviewPolicy({ B: 'hold', '13': 'hold' })");
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitFor(async () => (await observerState()).pendingPreview.B === 1, "B held");
      await clickSelector('#menu-voice'); // toggles panel closed
      await waitFor(async () => !(await pageState()).voicePopoverVisible, "panel closed", 3000);
      let obs = await observerState();
      let state = await pageState();
      let snap = state.previewSnap;
      assert.ok(previewStops(snap).includes("panel-close"), "关面板触发 panel-close：" + JSON.stringify(previewStops(snap)));
      assert.equal(obs.previewRequests[0].aborted, true, "关面板取消未完成请求");
      assert.equal(snap.pending, null, "无遗留请求句柄");
      assert.equal(obs.previewAborts.length, 1, "取消计数 1");
      assert.equal(await evaluate("window.__b030.resolvePreview('B', 0, {})"), true);
      await sleep(140);
      obs = await observerState();
      state = await pageState();
      assert.equal(obs.audio.length, 0, "关面板后的晚到结果不创建音源、不播放");
      assert.equal(obs.audioEvents.filter((e) => e.type === "play").length, 0, "无播放事件");
      assert.ok(!/正在试听|试听结束/.test(state.previewStatusText || ""), "状态未被晚到结果改写：" + state.previewStatusText);
      // Path B: play B then switch role via voice popover's own role entry.
      await evaluate("window.__b030.setPreviewPolicy({ B: 'resolve', '13': 'resolve' })");
      await openVoicePopover();
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitPreviewStatus("正在试听：小红");
      await waitFor(async () => activeAudios(await observerState()).length === 1, "B playing");
      await clickSelector('#voice-popover [data-open-role]');
      await waitFor(async () => evaluate("(() => { const el = document.getElementById('role-popover'); return !!(el && !el.hidden); })()"), "role popover", 4000);
      await clickSelector('#role-popover [data-role="lin"]');
      await waitFor(async () => (await evaluate("document.getElementById('stage')?.dataset.role || ''")) === "lin", "role lin", 5000);
      await sleep(200);
      obs = await observerState();
      state = await pageState();
      snap = state.previewSnap;
      assert.ok(previewStops(snap).includes("role-change"), "换角色触发 role-change：" + JSON.stringify(previewStops(snap)));
      assert.equal(activeAudios(obs).length, 0, "换角色后无活动音源");
      assert.equal(snap.active, null, "试听源已清空");
      assert.equal(snap.pending, null, "无遗留请求");
      assert.equal(obs.audio[0].paused, true, "旧音源已暂停");
      assert.equal(obs.urlRevokes.length, 1, "对象 URL 已回收 1 次");
      assert.equal(obs.errors.length, 0, "页面无错误");
      const shot = await screenshot(`U033-run${run}-after`);
      return { variant: "run1: 关面板（未完成请求）+ 换角色（播放中）", obs: { audio: obs.audio, audioEvents: obs.audioEvents, previewRequests: obs.previewRequests, previewAborts: obs.previewAborts, urlCreates: obs.urlCreates, urlRevokes: obs.urlRevokes }, snap, stopReasons: previewStops(snap), role: await evaluate("document.getElementById('stage')?.dataset.role || ''"), screenshots: { start: shotStart, after: shot } };
    }
    if (run === 2) {
      // Path C: submit new message while playing; Path D: reply playback while pending.
      await openVoicePopover();
      await evaluate("window.__b030.setPreviewPolicy({ B: 'resolve', '13': 'hold' })");
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitPreviewStatus("正在试听：小红");
      await waitFor(async () => activeAudios(await observerState()).length === 1, "B playing");
      const msg1 = "提交消息时请停止试听。";
      await fillInput(msg1);
      await pressEnter();
      await waitSentCount(1);
      const accepted1 = await waitProviderText(server, msg1);
      assert.equal(accepted1.text, msg1);
      await waitFor(async () => {
        const s = await pageState();
        return s.flowCurrentText.includes("我能听见你") && s.buttons.interrupt.disabled ? s : null;
      }, "first reply done", 10000);
      let obs = await observerState();
      let state = await pageState();
      let snap = state.previewSnap;
      assert.ok(previewStops(snap).includes("submit"), "提交新消息触发 submit 停止：" + JSON.stringify(previewStops(snap)));
      assert.equal(activeAudios(obs).length, 0, "提交后预览停止");
      assert.equal(obs.audio[0].paused, true, "旧试听已暂停");
      assert.ok(obs.urlRevokes.some((r) => r.url === obs.audio[0].url), "旧对象 URL 已回收");
      const afterSubmit = { audio: obs.audio, audioEvents: obs.audioEvents, urlRevokes: obs.urlRevokes, stopReasons: previewStops(snap) };
      // Path D: enable speech so reply.audio is sent; delay reply so preview can start first.
      await clickSelector('#v4-speak');
      await waitFor(async () => {
        const b = (await pageState()).buttons.speak;
        return b && b.ariaPressed === "true" ? b : null;
      }, "speak enabled", 6000);
      await server.set({ reply_delay_ms: "1400" });
      const msg2 = "回复播放开始时应停止试听。";
      const beforeAudio = (await observerState()).wsMessages.filter((x) => x.m && x.m.type === "reply.audio").length;
      await fillInput(msg2);
      await pressEnter();
      await waitSentCount(2);
      await waitProviderText(server, msg2);
      await openVoicePopover();
      await clickSelector('#voice-popover [data-preview="13"]');
      await waitFor(async () => (await observerState()).pendingPreview['13'] === 1, "13 held");
      await waitPreviewStatus("正在调用真实 TTS 生成「小优」试听");
      await waitFor(async () => {
        const o = await observerState();
        return o.wsMessages.filter((x) => x.m && x.m.type === "reply.audio").length > beforeAudio ? o : null;
      }, "reply.audio arrives", 12000);
      await sleep(80);
      obs = await observerState();
      state = await pageState();
      snap = state.previewSnap;
      assert.ok(previewStops(snap).includes("reply-playback"), "回复播放触发 reply-playback 停止：" + JSON.stringify(previewStops(snap)));
      assert.equal(snap.pending, null, "试听请求已取消");
      assert.equal(snap.active, null, "无活动试听");
      const pendingReq = obs.previewRequests.find((r) => r.id === "13");
      assert.ok(pendingReq && pendingReq.aborted === true, "未完成试听请求收到取消信号");
      const statusBeforeLate = state.previewStatusText;
      const audioBeforeLate = obs.audio.length;
      assert.equal(await evaluate("window.__b030.resolvePreview('13', 0, {})"), true);
      await sleep(140);
      obs = await observerState();
      state = await pageState();
      assert.equal(obs.audio.length, audioBeforeLate, "晚到结果不创建新的播放源");
      assert.equal(activeAudios(obs).length, 0, "晚到结果无活动音源");
      assert.equal(state.previewStatusText, statusBeforeLate, "晚到结果不更新状态");
      assert.equal(state.previewSnap && state.previewSnap.active, null, "无活动音源");
      await waitFor(async () => (await pageState()).buttons.interrupt.disabled, "second reply done", 12000);
      assert.equal(obs.errors.length, 0, "页面无错误");
      const shot = await screenshot(`U033-run${run}-after`);
      return { variant: "run2: 提交新消息（播放中）+ 进入回复播放（请求未完成）", afterSubmit, afterReply: { obs: { audio: obs.audio, previewRequests: obs.previewRequests, previewAborts: obs.previewAborts, urlRevokes: obs.urlRevokes }, snap: state.previewSnap, stopReasons: previewStops(state.previewSnap) }, screenshots: { start: shotStart, after: shot } };
    }
    // Run 3: Path E: end session with a playing preview replaced by a pending request.
    await openVoicePopover();
    await evaluate("window.__b030.setPreviewPolicy({ B: 'resolve', '13': 'hold' })");
    await clickSelector('#voice-popover [data-preview="B"]');
    await waitPreviewStatus("正在试听：小红");
    await waitFor(async () => activeAudios(await observerState()).length === 1, "B playing");
    await clickSelector('#voice-popover [data-preview="13"]');
    await waitFor(async () => (await observerState()).pendingPreview['13'] === 1, "13 held");
    await clickSelector('#menu-end');
    await waitFor(async () => (await pageState()).endPopoverVisible, "end popover", 4000);
    let obs = await observerState();
    let state = await pageState();
    assert.equal(activeAudios(obs).length, 0, "打开结束确认即停止试听");
    assert.equal(obs.audio[0].paused, true, "B 已暂停");
    assert.ok(obs.urlRevokes.some((r) => r.url === obs.audio[0].url), "B 的对象 URL 已回收");
    assert.equal(obs.previewRequests.find((r) => r.id === "13").aborted, true, "未完成 13 请求已取消");
    await clickSelector('#end-popover [data-end-confirm]');
    await waitFor(async () => (await pageState()).newChatVisible, "session ended", 10000);
    await sleep(200);
    obs = await observerState();
    state = await pageState();
    let snap = state.previewSnap;
    assert.ok(previewStops(snap).includes("end-session"), "结束会话触发 end-session 停止：" + JSON.stringify(previewStops(snap)));
    assert.equal(snap.pending, null, "结束会话后无未完成请求");
    assert.equal(snap.active, null, "结束会话后无活动试听");
    assert.equal(await evaluate("window.__b030.resolvePreview('13', 0, {})"), true);
    await sleep(140);
    obs = await observerState();
    state = await pageState();
    assert.equal(obs.audio.length, 1, "晚到结果在结束会话后不创建播放源");
    assert.equal(obs.audioEvents.filter((e) => e.type === "play").length, 1, "仅此前 B 有一次 play 调用");
    assert.equal(activeAudios(obs).length, 0, "结束后无活动音源");
    assert.equal(state.newChatVisible, true, "已进入结束态");
    assert.ok(state.endedSessions && state.endedSessions.length >= 1, "结束会话记录已写入");
    assert.equal(obs.errors.length, 0, "页面无错误");
    const shot = await screenshot(`U033-run${run}-after`);
    return { variant: "run3: 结束会话（播放中的 B 被 13 取代后进入未完成请求，再结束）", obs: { audio: obs.audio, audioEvents: obs.audioEvents, previewRequests: obs.previewRequests, previewAborts: obs.previewAborts, urlCreates: obs.urlCreates, urlRevokes: obs.urlRevokes }, snap, stopReasons: previewStops(snap), screenshots: { start: shotStart, after: shot } };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U034
async function caseU034(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ synth_seconds: "0.02" });
    await startPage(server);
    // A real pointerdown in settings starts scene-life audio with fake graph.
    await openSettings();
    await waitEngineReady();
    const shotStart = await screenshot(`U034-run${run}-start`);
    if (run === 1) {
      // Group 1: master 0 -> voice/preview 0; restore master; Group 2: voice 0 -> still 0, ambient unaffected.
      await setRange("masterVolume", 0);
      let state = await pageState();
      assert.equal(state.targets.masterGain, 0);
      assert.equal(state.targets.voiceGain, 0);
      assert.equal(state.targets.previewGain, 0, "主音量 0 时试听有效增益为 0");
      assert.equal(state.targets.ambientGain, 0, "主音量 0 时环境有效增益为 0");
      assert.equal(state.targets.fxGain, 0, "主音量 0 时音效有效增益为 0");
      assert.equal(state.settingsValues.masterVolume.label, "0%");
      await closeSettings();
      await openVoicePopover();
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitPreviewStatus("已静音");
      let obs = await observerState();
      state = await pageState();
      assert.equal(obs.audio.length, 0, "主音量 0 时试听不得创建音频对象");
      assert.equal(obs.audioEvents.length, 0, "主音量 0 时不得发起 play");
      assert.ok(!/正在试听/.test(state.previewStatusText || ""), "静音时不得显示正在试听：" + state.previewStatusText);
      assert.match(state.previewStatusText, /已静音：主音量或人声音量为 0，试听不会出声/);
      assert.equal(state.previewSnap && state.previewSnap.stats.mutedStops, 1, "静音停止计数 1");
      await clickSelector('#menu-voice'); // close voice popover
      await openSettings();
      await setRange("masterVolume", 100);
      state = await pageState();
      const ambientBefore = state.targets.ambientGain;
      assert.ok(ambientBefore > 0, "恢复主音量后环境声的目标增益大于 0");
      await setRange("voiceVolume", 0);
      state = await pageState();
      assert.equal(state.targets.voiceGain, 0, "人声音量 0 时人声有效增益 0");
      assert.equal(state.targets.previewGain, 0, "人声音量 0 时试听有效增益 0");
      assert.equal(state.targets.ambientGain, ambientBefore, "环境声不受单独人声控制");
      assert.equal(state.targets.fxGain, 0.6 * 0.75, "音效仍随环境音量而非人声");
      assert.equal(state.settingsValues.voiceVolume.label, "0%");
      await closeSettings();
      await openVoicePopover();
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitPreviewStatus("已静音");
      obs = await observerState();
      state = await pageState();
      assert.equal(obs.audio.length, 0, "人声音量 0 时试听不创建音频对象、不播放");
      assert.equal(state.previewSnap && state.previewSnap.stats.mutedStops, 2, "静音停止计数累计 2");
      assert.equal(state.previewSnap && state.previewSnap.active, null);
      assert.equal(obs.errors.length, 0, "页面无错误");
      const shot = await screenshot(`U034-run${run}-after`);
      return { variant: "run1: 主音量 0 试听静音；恢复后仅人声音量 0 试听静音且环境声不变", targets: state.targets, settingsValues: state.settingsValues, previewStatus: state.previewStatusText, snap: state.previewSnap, audio: obs.audio, screenshots: { start: shotStart, after: shot } };
    }
    if (run === 2) {
      // Group 3: master 50 + voice 50 -> 0.25; preview volume/label; master 50 + ambient 50 tea -> 0.1875; ambient off -> 0.
      await setRange("masterVolume", 50);
      await setRange("voiceVolume", 50);
      await setRange("ambientVolume", 50);
      let state = await pageState();
      assert.equal(state.targets.voiceGain, 0.25);
      assert.equal(state.targets.previewGain, 0.25);
      assert.equal(state.targets.ambientSourceGain, 0.17);
      assert.equal(state.targets.ambientGain, 0.085);
      assert.equal(state.targets.fxSourceGain, 0.375);
      assert.equal(state.targets.fxGain, 0.1875);
      assert.equal(state.settingsValues.masterVolume.label, "50%");
      assert.equal(state.settingsValues.voiceVolume.label, "50%");
      assert.equal(state.settingsValues.ambientVolume.label, "50%");
      await closeSettings();
      await openVoicePopover();
      await clickSelector('#voice-popover [data-preview="B"]');
      await waitPreviewStatus("正在试听：小红");
      await sleep(120);
      let obs = await observerState();
      state = await pageState();
      assert.equal(obs.audio.length, 1, "试听创建一个音频对象");
      assert.equal(obs.audio[0].volume, 0.25, "试听播放器音量等于 0.25");
      assert.ok(/\u97f3\u91cf 25%/.test(state.previewStatusText || ""), "试听状态标注音量 25%：" + state.previewStatusText);
      assert.equal(state.previewSnap && state.previewSnap.active && state.previewSnap.active.volume, 0.25);
      await clickSelector('#menu-voice'); // close
      await switchScene("room");
      await waitEngineReady();
      const beforeTea = (await observerState()).audioSourceStarts.length;
      await clickSelector('#desk-layer [data-desk="tea"]');
      await waitFor(async () => (await observerState()).audioSourceStarts.length > beforeTea, "tea fx source started", 4000);
      obs = await observerState();
      state = await pageState();
      const tea1 = obs.audioSourceStarts.filter((s) => /sound-room\/tea\.wav/.test(s.bufferUrl || "")).slice(-1)[0];
      assert.ok(tea1, "茶杯点击创建真实 tea.wav 音源");
      assert.equal(tea1.gainValueAtStart, 0.375, "茶杯源增益 0.375（不含主音量二次乘算）");
      assert.equal(state.lifeMix.fxGain, 0.1875, "主音量 50% × 源增益 0.375 = 0.1875");
      assert.equal(state.lifeMix.masterGain, 0.5);
      const sceneCtx = obs.contexts.find((c) => c.sources.some((s) => /tea\.wav/.test(s.bufferUrl || "")));
      assert.ok(sceneCtx, "场景音频图存在");
      assert.equal(sceneCtx.masterGainValue, 0.5, "master 节点只应用一次 0.5");
      // ambient off via real toggle
      await openSettings();
      await clickSelector('#settings-window [data-toggle="ambientEnabled"]');
      await waitFor(async () => {
        const t = (await pageState()).targets;
        return t && t.ambientEnabled === false ? t : null;
      }, "ambient off", 3000);
      state = await pageState();
      assert.equal(state.targets.ambientSourceGain, 0);
      assert.equal(state.targets.ambientGain, 0);
      assert.equal(state.targets.fxSourceGain, 0);
      assert.equal(state.targets.fxGain, 0);
      assert.equal(state.targets.voiceGain, 0.25, "关闭环境声不影响人声/试听增益");
      await closeSettings();
      const beforeTea2 = (await observerState()).audioSourceStarts.length;
      await clickSelector('#desk-layer [data-desk="tea"]');
      await waitFor(async () => (await observerState()).audioSourceStarts.length > beforeTea2, "tea fx source started (muted)", 4000);
      obs = await observerState();
      state = await pageState();
      const tea2 = obs.audioSourceStarts.filter((s) => /sound-room\/tea\.wav/.test(s.bufferUrl || "")).slice(-1)[0];
      assert.equal(tea2.gainValueAtStart, 0, "关闭环境后茶杯源增益为 0");
      assert.equal(state.lifeMix.fxGain, 0, "关闭环境后茶杯有效增益为 0");
      assert.equal(state.lifeMix.ambientEnabled, false);
      assert.equal(obs.errors.length, 0, "页面无错误");
      const shot = await screenshot(`U034-run${run}-after`);
      return { variant: "run2: 主音量和人声各 50% 试听 0.25；主音量和环境各 50% 茶杯 0.1875；关闭环境茶杯 0", targets: state.targets, lifeMix: state.lifeMix, previewStatus: state.previewStatusText, audio: obs.audio, tea: { first: tea1, second: tea2 }, sceneContext: { masterGainValue: sceneCtx.masterGainValue, gains: sceneCtx.gainValues }, snap: state.previewSnap, screenshots: { start: shotStart, after: shot } };
    }
    // Run 3: live gain update / mute stop, ambient & voice isolation with real controls.
    await setRange("masterVolume", 50);
    await setRange("voiceVolume", 100);
    await setRange("ambientVolume", 50);
    let state = await pageState();
    assert.equal(state.targets.voiceGain, 0.5);
    assert.equal(state.targets.previewGain, 0.5, "主音量 50% 人声 100% 时试听为 0.5");
    assert.equal(state.targets.ambientGain, 0.085);
    assert.equal(state.targets.fxGain, 0.1875);
    // Move settings window left so both settings and voice popover stay usable.
    await dragBy("#settings-window [data-win-head]", -820, 260);
    const moved = await pageState();
    assert.ok(moved.settingsRect.x < 700, "设置窗已拖至左侧：" + JSON.stringify(moved.settingsRect));
    await clickSelector("#menu-voice");
    await waitFor(async () => evaluate("(() => { const el = document.getElementById('voice-popover'); return !!(el && !el.hidden && el.querySelector('[data-preview]')); })()"), "voice popover visible with settings", 5000);
    await clickSelector('#voice-popover [data-preview="B"]');
    await waitPreviewStatus("正在试听：小红");
    await sleep(120);
    let obs = await observerState();
    state = await pageState();
    assert.equal(obs.audio.length, 1);
    assert.equal(obs.audio[0].volume, 0.5, "初始试听音量 0.5");
    assert.match(state.previewStatusText, /\u97f3\u91cf 50%/);
    const audioIdBefore = obs.audio[0].id;
    // Real slider input while preview is active: voice 100 -> 50 (preview 0.5 -> 0.25).
    await setRange("voiceVolume", 50);
    await waitFor(async () => {
      const o = await observerState();
      return o.audio.length === 1 && o.audio[0].volume === 0.25 ? o : null;
    }, "preview volume updated to 0.25", 4000);
    obs = await observerState();
    state = await pageState();
    assert.equal(obs.audio.length, 1, "调节音量不重建试听源");
    assert.equal(obs.audio[0].id, audioIdBefore, "同一试听音频对象");
    assert.equal(obs.audio[0].paused, false, "调节音量时试听继续播放");
    assert.ok(/\u97f3\u91cf 25%/.test(state.previewStatusText || ""), "UI 标签同步为 25%：" + state.previewStatusText);
    assert.equal(state.targets.voiceGain, 0.25);
    assert.equal(state.targets.ambientGain, 0.085, "环境声不受人声音量变化影响");
    assert.equal(state.targets.fxGain, 0.1875, "音效不受人声音量变化影响");
    // Voice to 0 stops active preview immediately (mute) while ambient stays.
    await setRange("voiceVolume", 0);
    await waitPreviewStatus("已静音");
    await sleep(80);
    obs = await observerState();
    state = await pageState();
    assert.equal(state.targets.previewGain, 0);
    assert.equal(obs.audio[0].paused, true, "人声归零后活动试听立即暂停");
    assert.ok(obs.urlRevokes.some((r) => r.url === obs.audio[0].url), "人声归零后试听对象 URL 回收");
    assert.equal(state.previewSnap && state.previewSnap.active, null, "无活动试听");
    assert.ok(!/正在试听/.test(state.previewStatusText || ""), "静音后不得显示正在试听");
    assert.ok(state.previewSnap && state.previewSnap.stats.mutedStops >= 1, "静音停止计数");
    assert.equal(state.targets.ambientGain, 0.085, "静音人声不影响环境声");
    // Close voice popover; turn ambient off; voice on again -> preview unaffected by ambient switch.
    await clickSelector('#menu-voice');
    await clickSelector('#settings-window [data-toggle="ambientEnabled"]');
    await waitFor(async () => {
      const t = (await pageState()).targets;
      return t && t.ambientEnabled === false ? t : null;
    }, "ambient off", 3000);
    state = await pageState();
    assert.equal(state.targets.ambientGain, 0);
    assert.equal(state.targets.fxGain, 0);
    await setRange("voiceVolume", 100);
    state = await pageState();
    assert.equal(state.targets.ambientGain, 0, "关闭环境声仍为 0");
    assert.equal(state.targets.previewGain, 0.5, "关闭环境声不影响试听增益 0.5");
    await clickSelector("#menu-voice");
    await waitFor(async () => evaluate("(() => { const el = document.getElementById('voice-popover'); return !!(el && !el.hidden && el.querySelector('[data-preview]')); })()"), "voice popover for isolated preview", 5000);
    await clickSelector('#voice-popover [data-preview="13"]');
    await waitPreviewStatus("正在试听：小优");
    await sleep(120);
    obs = await observerState();
    state = await pageState();
    const a13 = obs.audio[obs.audio.length - 1];
    assert.equal(a13.volume, 0.5, "关闭环境声时试听仍按 0.5 播放");
    assert.equal(activeAudios(obs).length, 1, "仅一个有效试听源");
    assert.equal(state.lifeMix.ambientEnabled, false);
    assert.equal(obs.errors.length, 0, "页面无错误");
    const shot = await screenshot(`U034-run${run}-after`);
    return { variant: "run3: 试听随真实滑块实时改音量/归零停止；环境声与试听互不串扰", targets: state.targets, settingsValues: state.settingsValues, previewStatus: state.previewStatusText, audio: obs.audio, audioEvents: obs.audioEvents, urlRevokes: obs.urlRevokes, snap: state.previewSnap, screenshots: { start: shotStart, after: shot } };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U036
async function inspectDeviceEntry(server, kind, expectedReason, expectedTitle) {
  const selector = { mic: "#v4-mic", cam: "#v4-cam", speak: "#v4-speak" }[kind];
  const before = await pageState();
  await clickSelector(selector);
  await waitFor(async () => (await pageState()).helpVisible, "device help " + kind, 3000);
  const state = await pageState();
  assert.equal(state.helpKind, kind, "帮助面板对应入口 " + kind);
  assert.ok(state.helpTitle && state.helpTitle.includes(expectedTitle), "标题含 " + expectedTitle + "：" + state.helpTitle);
  assert.ok(state.helpTitle && state.helpTitle.includes("不可用"), "不可用标题：" + state.helpTitle);
  assert.equal(state.helpReason, expectedReason, kind + " 原因简洁一致");
  assert.ok(state.helpNote && state.helpNote.length > 0, "提供后续说明");
  assert.equal(state.helpRecheckText, "重新检查", "帮助提供恢复入口");
  assert.equal(state.helpRecheckDisabled, false);
  assert.equal(state.helpCount, 1, "只存在一个设备帮助面板");
  assert.ok(state.helpCloseRect && state.helpCloseRect.w >= 24 && state.helpCloseRect.h >= 24, "帮助可关闭");
  // Clicking same entry again must reuse the single panel, never stack/modals.
  await clickSelector(selector);
  await sleep(60);
  const again = await pageState();
  assert.equal(again.helpCount, 1, "反复点击不叠加弹框");
  assert.equal(again.helpVisible, true);
  assert.equal(again.micChecked, before.micChecked, "不可用入口不伪造麦克风开关成功");
  assert.equal(again.camChecked, before.camChecked, "不可用入口不伪造摄像头开关成功");
  await clickSelector("#device-help [data-device-close]");
  await waitFor(async () => !(await pageState()).helpVisible, "help closed", 3000);
  return state;
}

async function caseU036(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    const featureParam = run === 1 ? "asr=0,tts=0,vision=0" : (run === 2 ? "tts=0,vision=1" : "asr=0,vision=0");
    await server.set({ features: featureParam, reply_gap_ms: "0", synth_seconds: "0.02" });
    await startPage(server);
    await waitFor(async () => {
      const m = await evaluate("window.__psycheDeviceStatus ? window.__psycheDeviceStatus() : null");
      return m && m.mic && m.cam && m.speak ? m : null;
    }, "device matrix ready", 6000);
    let state = await pageState();
    const expected = run === 1
      ? {
          mic: "当前会话未开启语音识别，仍可继续文字输入。",
          cam: "当前会话未开启摄像头视觉，仍可继续文字输入。",
          speak: "当前会话未开启语音播报，仍可继续文字对话。",
        }
      : (run === 2
        ? { mic: null, cam: null, speak: "当前会话未开启语音播报，仍可继续文字对话。" }
        : { mic: "当前会话未开启语音识别，仍可继续文字输入。", cam: "当前会话未开启摄像头视觉，仍可继续文字输入。", speak: null });
    const expectTitle = { mic: "麦克风", cam: "摄像头", speak: "语音播报" };
    const shotStart = await screenshot(`U036-run${run}-start`);
    const startObs = await observerState();
    // Verify main dock reflects matrix, keeps >=44px target, is not shrunk.
    for (const kind of ["mic", "cam", "speak"]) {
      const b = state.buttons[kind];
      assert.ok(b, "dock button exists " + kind);
      assert.ok(b.rect.w >= 44 && b.rect.h >= 44, kind + " 按钮尺寸不小于 44×44：" + JSON.stringify(b.rect));
      assert.equal(b.disabled, false, kind + " 不可用入口保持可点击以说明原因");
      const m = state.matrix[kind];
      assert.equal(b.label, m.label, kind + " 主栏标签与矩阵一致");
      if (expected[kind]) {
        assert.equal(m.available, false, kind + " 不可用");
        assert.equal(b.ariaDisabled, "true", kind + " aria-disabled=true");
        assert.ok(/unavailable/.test(b.className), kind + " 标记 unavailable 但不隐藏");
        assert.equal(b.title, expected[kind], kind + " title 给出原因");
      } else {
        assert.equal(m.available, true, kind + " 可用");
        assert.equal(b.ariaDisabled, null, kind + " 可用时无 aria-disabled");
      }
    }
    assert.deepEqual(state.dockChildOverflow, [], "主栏可见控件不被挤出主栏：" + JSON.stringify(state.dockChildOverflow));
    assert.ok(state.inputRect && state.inputRect.w >= 120, "输入区未被禁用项挤占：" + JSON.stringify(state.inputRect));
    // Every unavailable dock entry -> concise reason + recovery entry.
    const helps = {};
    for (const kind of ["mic", "cam", "speak"]) {
      if (!expected[kind]) continue;
      helps[kind] = await inspectDeviceEntry(server, kind, expected[kind], expectTitle[kind]);
    }
    const afterHelpObs = await observerState();
    assert.equal(afterHelpObs.gum.length, startObs.gum.length, "查看不可用入口不申请设备权限");
    const readySent = (obs) => obs.wsSent.filter((x) => x.m && x.m.type === "session.ready").length;
    assert.equal(readySent(afterHelpObs), readySent(startObs), "查看不可用入口不发送虚假开关 ready");
    // Settings window mirrors the same matrix.
    await openSettings();
    state = await pageState();
    assert.equal(state.settingsVisible, true, "设置窗口打开");
    assert.equal(state.settingsHelpSectionExists, true, "设置中有功能状态分区");
    assert.equal(state.deviceRows.length, 3, "设置显示三项功能状态");
    const rows = Object.fromEntries(state.deviceRows.map((r) => [r.kind, r]));
    for (const kind of ["mic", "cam", "speak"]) {
      const row = rows[kind];
      assert.ok(row, "设置行存在 " + kind);
      const m = state.matrix[kind];
      assert.equal(row.available, m.available, kind + " 设置可用性与主栏一致");
      assert.equal(row.label, m.label, kind + " 设置标签与主栏一致");
      assert.equal(row.state, m.available ? "可用" : "不可用", kind + " 设置状态文案");
      if (expected[kind]) {
        assert.equal(row.reason, expected[kind], kind + " 设置原因一致");
        assert.equal(row.reasonVisible, true, kind + " 设置显示原因");
        assert.equal(row.recheckText, "重新检查", kind + " 设置提供恢复入口");
        assert.ok(row.recheckRect && row.recheckRect.w >= 44 && row.recheckRect.h >= 20, kind + " 重新检查按钮可点击：" + JSON.stringify(row.recheckRect));
      } else {
        assert.equal(row.reasonVisible, false, kind + " 可用时隐藏原因");
      }
    }
    const shotSettings = await screenshot(`U036-run${run}-settings`);
    // Recovery entry: still-broken recheck stays honest.
    if (run === 1) {
      const beforeBoot = (await server.stats()).bootstrap_requests;
      await clickSelector('#settings-window [data-device-recheck="mic"]');
      await waitFor(async () => {
        const s = await pageState();
        const r = s.deviceRows.find((row) => row.kind === "mic");
        return r && r.available === false && r.reason === expected.mic && r.recheckDisabled === false ? s : null;
      }, "still-broken recheck", 5000);
      const stats = await server.stats();
      assert.ok(stats.bootstrap_requests >= beforeBoot + 1, "重新检查真实刷新 bootstrap");
      assert.ok(stats.bootstrap_features.some((f) => f.asr === false && f.tts === false && f.vision === false), "bootstrap 记录真实关闭 features");
      state = await pageState();
      assert.equal(state.buttons.mic.ariaDisabled, "true", "仍未恢复时不伪造成功");
      await closeSettings();
    } else if (run === 2) {
      // Recover speak by enabling tts on the fixture, then hit the real help recovery button.
      await closeSettings(); // close first so main dock is accessible
      await clickSelector("#v4-speak");
      await waitFor(async () => (await pageState()).helpVisible, "speak help visible", 3000);
      state = await pageState();
      assert.equal(state.helpKind, "speak");
      assert.equal(state.helpReason, expected.speak);
      await server.set({ features: "tts=1,vision=1" });
      const beforeBoot = (await server.stats()).bootstrap_requests;
      await clickSelector("#device-help [data-device-recheck]");
      await waitFor(async () => {
        const s = await pageState();
        return s.helpVisible && /当前已可用/.test(s.helpNote || "") && s.buttons.speak.ariaDisabled === null ? s : null;
      }, "speak recovered after recheck", 6000);
      state = await pageState();
      assert.equal(state.matrix.speak.available, true, "恢复后播报可用");
      assert.equal(state.buttons.speak.ariaDisabled, null, "主栏恢复可用状态");
      assert.equal(state.buttons.speak.label, "播报关", "主栏标签更新为播报关");
      assert.equal(state.helpTitle, "语音播报可用");
      assert.equal(state.helpReason, "当前可用：播报关");
      assert.equal(state.helpNote, "当前已可用。");
      const stats = await server.stats();
      assert.ok(stats.bootstrap_requests >= beforeBoot + 1, "恢复入口真实刷新 bootstrap");
      assert.ok(stats.bootstrap_features.some((f) => f.tts === true), "bootstrap 记录 tts 已恢复");
      await clickSelector("#device-help [data-device-close]");
      await waitFor(async () => !(await pageState()).helpVisible, "help closed", 3000);
      await openSettings();
      state = await pageState();
      const row = state.deviceRows.find((r) => r.kind === "speak");
      assert.equal(row.available, true, "设置中播报状态同步恢复");
      assert.equal(row.label, "播报关");
      assert.equal(row.state, "可用");
      assert.equal(row.reasonVisible, false);
      await closeSettings();
    } else {
      // run 3: still-broken check from settings for mic/cam, then successful recovery requires reload.
      const beforeBoot = (await server.stats()).bootstrap_requests;
      await clickSelector('#settings-window [data-device-recheck="cam"]');
      await waitFor(async () => {
        const s = await pageState();
        const r = s.deviceRows.find((row) => row.kind === "cam");
        return r && r.available === false && r.reason === expected.cam && r.recheckDisabled === false ? s : null;
      }, "still-broken cam recheck", 5000);
      const stats = await server.stats();
      assert.ok(stats.bootstrap_requests >= beforeBoot + 1, "重新检查刷新 bootstrap");
      assert.equal((await pageState()).buttons.cam.ariaDisabled, "true", "仍未恢复时不伪造成功");
      await closeSettings();
    }
    // Text chat works on every feature configuration.
    const msg = "设备不可用时仍可发送文字。";
    const beforeSent = (await observerState()).wsSent.filter((x) => x.m && x.m.type === "input.text").length;
    await fillInput(msg);
    await pressEnter();
    await waitSentCount(beforeSent + 1);
    const accepted = await waitProviderText(server, msg);
    assert.equal(accepted.text, msg, "provider 收到文字消息");
    await waitFor(async () => {
      const s = await pageState();
      const replies = s.conversation.filter((m) => m.role === "assistant");
      return replies.some((m) => String(m.text || "").includes("我能听见你")) && s.buttons.interrupt.disabled ? s : null;
    }, "text reply received with devices off", 10000);
    state = await pageState();
    assert.equal(state.inputDisabled, false, "输入框可用");
    assert.equal(state.sendDisabled, false, "发送按钮可用");
    assert.ok(state.conversation.some((m) => m.role === "user" && m.text === msg), "文字消息进入会话");
    assert.ok(state.flowCurrentText.includes("我能听见你"), "文字回复显示在字幕：" + state.flowCurrentText);
    assert.equal(state.helpVisible, false, "发送文字不会困在弹框里");
    const obs = await observerState();
    assert.equal(obs.errors.length, 0, "页面无错误");
    const shot = await screenshot(`U036-run${run}-after`);
    return {
      variant: run === 1 ? "三项全不可用（asr/tts/vision 关闭）" : (run === 2 ? "仅播报不可用，随后真实恢复" : "麦克风与摄像头不可用、播报可用"),
      featureParam, matrix: state.matrix, buttons: state.buttons, deviceRows: state.deviceRows,
      helps: Object.fromEntries(Object.entries(helps).map(([k, v]) => [k, { title: v.helpTitle, reason: v.helpReason, note: v.helpNote, recheck: v.helpRecheckText }])),
      provider: { text: accepted.text, route: accepted.route, voice_output: accepted.voice_output },
      conversation: state.conversation,
      dock: { inputRect: state.inputRect, dockRect: state.dockRect, childOverflow: state.dockChildOverflow, sendRect: state.sendRect },
      screenshots: { start: shotStart, settings: shotSettings, after: shot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ mobile helpers (U041/U042)
async function setDeviceViewport(width, height) {
  await cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(180);
}
async function waitMobileReady() {
  await waitFor(async () => {
    const ok = await evaluate("(() => { const s = document.getElementById('stage'); return !!(s && s.classList.contains('mobile') && window.__psycheDeviceStatus && window.__psycheClockWeather); })()");
    return ok ? true : null;
  }, "mobile layout ready", 8000);
}
async function openMobileMenu() {
  const open = await evaluate("document.getElementById('menu-pill')?.classList.contains('open')");
  if (!open) await clickSelector("#menu-toggle");
  await waitFor(() => evaluate("(() => { const p = document.getElementById('menu-pill'); return !!(p && p.classList.contains('open')); })()"), "mobile menu open", 3000);
}
async function mobileMenuClick(id) {
  await openMobileMenu();
  await clickSelector("#" + id);
  await sleep(160);
}
async function pressEscape() {
  const base = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(130);
}
async function mobileLayoutScan() {
  return evaluate(`(() => {
    const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) }; };
    const visible = (el) => {
      if (!el) return false;
      if (el.closest('#live-hidden,#object-layer,#desk-layer,.popover,.float-win,#toast,#mode-popover,#device-help,#defense-panel,#perf-hud')) return false;
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };
    const textEls = Array.from(document.querySelectorAll('#stage *')).filter((el) => {
      if (!visible(el)) return false;
      const own = Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent || '').trim());
      if (!own) return false;
      const r = el.getBoundingClientRect();
      return r.right > 0 && r.left < innerWidth && r.bottom > 0 && r.top < innerHeight;
    }).map((el) => ({ tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 50), text: (el.textContent || '').trim().slice(0, 24), fs: parseFloat(getComputedStyle(el).fontSize) }));
    const actions = Array.from(document.querySelectorAll('#stage button, #stage input, #stage [role="button"]')).filter(visible).map((el) => {
      const r = rectOf(el);
      return { tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 40), text: (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 20), rect: r };
    });
    const small = actions.filter((a) => a.rect.w < 43.5 || a.rect.h < 43.5);
    const overlaps = [];
    for (let i = 0; i < actions.length; i += 1) {
      for (let j = i + 1; j < actions.length; j += 1) {
        const a = actions[i].rect, b = actions[j].rect;
        const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
        if (ox > 1 && oy > 1) overlaps.push([actions[i].id || actions[i].text, actions[j].id || actions[j].text, +ox.toFixed(1), +oy.toFixed(1)]);
      }
    }
    const flow = document.getElementById('flow');
    const current = document.getElementById('flow-current');
    const stage = document.getElementById('stage');
    const outside = Array.from(stage.querySelectorAll('*')).map((el) => {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return null;
      if (r.right > innerWidth + 1 || r.left < -1 || r.bottom > innerHeight + 1) return { tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 40), rect: rectOf(el) };
      return null;
    }).filter(Boolean);
    return {
      outside,
      viewport: { w: innerWidth, h: innerHeight },
      stageRect: rectOf(stage),
      flowRect: rectOf(flow),
      currentFontSize: current ? parseFloat(getComputedStyle(current).fontSize) : null,
      currentText: current ? (current.textContent || '').trim() : '',
      docScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      stageScrollWidth: stage.scrollWidth,
      stageClientWidth: stage.clientWidth,
      windowScrollY: window.scrollY,
      textEls,
      minMainFontSize: textEls.length ? Math.min(...textEls.map((t) => t.fs)) : null,
      smallMainText: textEls.filter((t) => t.fs < 15.9),
      actions,
      smallActions: small,
      overlaps,
      menuToggle: (() => { const el = document.getElementById('menu-toggle'); return el && visible(el) ? rectOf(el) : null; })(),
    };
  })()`);
}
async function inspectMobilePanel(panelSelector, { closeSelector = null, scrollRoot = null } = {}) {
  return evaluate(`(() => {
    const panel = document.querySelector(${JSON.stringify(panelSelector)});
    if (!panel) return { exists: false };
    const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) }; };
    const style = getComputedStyle(panel);
    const visible = (el) => {
      if (!el) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0.5 && r.height > 0.5;
    };
    const panelVisible = !panel.hidden && style.display !== 'none' && style.visibility !== 'hidden' && panel.getBoundingClientRect().width > 1;
    const scrollEl = ${JSON.stringify(scrollRoot)} ? panel.querySelector(${JSON.stringify(scrollRoot)}) : panel;
    const sc = scrollEl ? getComputedStyle(scrollEl) : null;
    const beforeY = window.scrollY;
    let scrollMoved = false;
    let scrollTopAfter = 0;
    if (scrollEl) {
      const canOverflow = scrollEl.scrollHeight > scrollEl.clientHeight + 1;
      if (canOverflow) {
        scrollEl.scrollTop = scrollEl.scrollHeight;
        scrollTopAfter = scrollEl.scrollTop;
        scrollMoved = scrollTopAfter > 0;
        scrollEl.scrollTop = 0;
      }
    }
    const textEls = Array.from(panel.querySelectorAll('*')).filter((el) => {
      if (!visible(el)) return false;
      return Array.from(el.childNodes).some((n) => n.nodeType === 3 && (n.textContent || '').trim());
    }).map((el) => ({ tag: el.tagName, id: el.id || '', text: (el.textContent || '').trim().slice(0, 24), fs: parseFloat(getComputedStyle(el).fontSize) }));
    const actions = Array.from(panel.querySelectorAll('button, input, select, a[href], [role="button"]')).filter(visible).map((el) => {
      const r = rectOf(el);
      return { tag: el.tagName, id: el.id || '', cls: String(el.className || '').slice(0, 40), text: (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 20), disabled: !!el.disabled, rect: r };
    });
    const small = actions.filter((a) => a.rect.w < 43.5 || a.rect.h < 43.5);
    const overlaps = [];
    for (let i = 0; i < actions.length; i += 1) {
      for (let j = i + 1; j < actions.length; j += 1) {
        const a = actions[i].rect, b = actions[j].rect;
        const ox = Math.min(a.right, b.right) - Math.max(a.x, b.x);
        const oy = Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y);
        if (ox > 1 && oy > 1) overlaps.push([actions[i].id || actions[i].text, actions[j].id || actions[j].text, +ox.toFixed(1), +oy.toFixed(1)]);
      }
    }
    const closeEl = ${JSON.stringify(closeSelector)} ? panel.querySelector(${JSON.stringify(closeSelector)}) : null;
    const closeRect = closeEl ? rectOf(closeEl) : null;
    const closeVisible = closeEl ? visible(closeEl) : null;
    const closeOnScreen = closeRect ? (closeRect.x >= 0 && closeRect.y >= 0 && closeRect.right <= innerWidth + 0.5 && closeRect.bottom <= innerHeight + 0.5) : null;
    return {
      exists: true, visible: panelVisible, rect: rectOf(panel), styleOverflowY: style.overflowY,
      maxHeight: style.maxHeight, scroll: scrollEl ? {
        scrollHeight: scrollEl.scrollHeight, clientHeight: scrollEl.clientHeight,
        overflowY: sc ? sc.overflowY : '', canOverflow: scrollEl.scrollHeight > scrollEl.clientHeight + 1,
        scrollMoved, scrollTopAfter,
      } : null,
      bodyScrollUnchanged: window.scrollY === beforeY,
      textEls, minFontSize: textEls.length ? Math.min(...textEls.map((t) => t.fs)) : null,
      smallText: textEls.filter((t) => t.fs < 15.9),
      actions, smallActions: small, overlaps,
      closeVisible, closeOnScreen, closeRect,
    };
  })()`);
}
async function closeMobilePanel(panelSelector, closeSelector) {
  if (closeSelector) {
    const exists = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(closeSelector)}); return !!(el && !el.hidden); })()`);
    if (exists) await clickSelector(closeSelector);
    else await pressEscape();
  } else {
    await pressEscape();
  }
  await waitFor(async () => {
    const open = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(panelSelector)}); if (!el) return false; const st = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.hidden && st.display !== 'none' && r.width > 1 && r.height > 1; })()`);
    return !open ? true : null;
  }, "mobile panel closed " + panelSelector, 3000);
}

// ------------------------------------------------------------------ U041
async function caseU041(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(390, 844);
    await startPage(server);
    await waitMobileReady();
    const initial = await mobileLayoutScan();
    assert.equal(initial.viewport.w, 390, "真实视口宽 390");
    assert.equal(initial.viewport.h, 844, "真实视口高 844");
    assert.ok(Math.abs(initial.stageRect.w - 390) <= 1 && Math.abs(initial.stageRect.h - 844) <= 1, "主布局适配可见屏高：" + JSON.stringify(initial.stageRect));
    assert.ok(initial.docScrollWidth <= initial.viewport.w + 1 && initial.bodyScrollWidth <= initial.viewport.w + 1, "页面无横向滚动：" + JSON.stringify({ doc: initial.docScrollWidth, body: initial.bodyScrollWidth }));
    assert.ok(initial.currentFontSize >= 20, "默认字幕至少 20px：" + initial.currentFontSize);
    assert.ok(initial.minMainFontSize >= 15.9, "正文/控件最小 16px：" + JSON.stringify(initial.smallMainText.slice(0, 8)));
    assert.deepEqual(initial.smallMainText, [], "不存在小于 16px 的主界面文字");
    assert.deepEqual(initial.smallActions, [], "主界面操作目标均至少 44×44：" + JSON.stringify(initial.smallActions));
    assert.deepEqual(initial.overlaps, [], "主界面按钮不重叠：" + JSON.stringify(initial.overlaps));
    assert.ok(initial.menuToggle && initial.menuToggle.w >= 44 && initial.menuToggle.h >= 44, "移动菜单入口 44×44：" + JSON.stringify(initial.menuToggle));
    assert.ok(initial.flowRect.x >= 0 && initial.flowRect.right <= 390.5 && initial.flowRect.y >= 0 && initial.flowRect.bottom <= 844.5, "字幕区完整处于可见屏内：" + JSON.stringify(initial.flowRect));
    // Menu entries reachable and >=44 with 16px labels.
    await openMobileMenu();
    const menuScan = await evaluate(`(() => {
      const pill = document.getElementById('menu-pill');
      const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: +r.left.toFixed(1), y: +r.top.toFixed(1), w: +r.width.toFixed(1), h: +r.height.toFixed(1), right: +r.right.toFixed(1), bottom: +r.bottom.toFixed(1) }; };
      const items = Array.from(pill.querySelectorAll('.it')).map((el) => ({ id: el.id, text: (el.textContent || '').trim(), rect: rectOf(el), fs: parseFloat(getComputedStyle(el).fontSize) }));
      return { rect: rectOf(pill), top: rectOf(pill.parentElement), pillStyle: { position: getComputedStyle(pill).position, left: getComputedStyle(pill).left, right: getComputedStyle(pill).right, width: getComputedStyle(pill).width, transform: getComputedStyle(pill).transform }, items, overflowY: getComputedStyle(pill).overflowY, scrollHeight: pill.scrollHeight, clientHeight: pill.clientHeight };
    })()`);
    assert.ok(menuScan.items.length >= 6, "移动菜单项完整");
    for (const item of menuScan.items) {
      assert.ok(item.rect.w >= 44 && item.rect.h >= 44, "菜单项 " + item.id + " >=44：" + JSON.stringify(item.rect));
      assert.ok(item.fs >= 15.9, "菜单项字号 16px：" + item.id + " " + item.fs);
      assert.ok(item.rect.x >= 0 && item.rect.right <= 390.5 && item.rect.bottom <= 844.5, "菜单项可见不溢出：" + item.id + " " + JSON.stringify(item.rect) + " pill=" + JSON.stringify(menuScan.rect) + " top=" + JSON.stringify(menuScan.top));
    }
    await clickSelector("#menu-toggle"); // close menu
    // Reading/input/role switch through ordinary mobile entry.
    const targetRole = run === 1 ? "lin" : "tang";
    const roleName = run === 1 ? "林" : "小棠";
    await mobileMenuClick("menu-role");
    await waitFor(() => evaluate("(() => { const el = document.getElementById('role-popover'); return !!(el && !el.hidden && el.querySelector('[data-role]')); })()"), "role popover mobile", 4000);
    const rolePanel = await inspectMobilePanel("#role-popover", { closeSelector: null });
    assert.equal(rolePanel.visible, true, "角色弹层可见");
    assert.deepEqual(rolePanel.smallActions, [], "角色弹层目标>=44：" + JSON.stringify(rolePanel.smallActions));
    assert.deepEqual(rolePanel.overlaps, [], "角色弹层按钮不重叠：" + JSON.stringify(rolePanel.overlaps));
    assert.ok(rolePanel.minFontSize >= 15.9, "角色弹层文字>=16：" + JSON.stringify(rolePanel.smallText.slice(0, 5)));
    assert.ok(rolePanel.rect.x >= 0 && rolePanel.rect.right <= 390.5 && rolePanel.rect.y >= 0 && rolePanel.rect.bottom <= 844.5, "角色弹层不溢出视口：" + JSON.stringify(rolePanel.rect));
    await clickSelector(`#role-popover [data-role="${targetRole}"]`);
    await waitFor(() => evaluate(`document.getElementById('stage')?.dataset.role === ${JSON.stringify(targetRole)}`), "role switched to " + targetRole, 5000);
    await sleep(200);
    await pressEscape();
    let state = await pageState();
    assert.ok(state.inputRect.w >= 44 && state.inputRect.h >= 44, "输入框触控高度>=44：" + JSON.stringify(state.inputRect));
    assert.ok(state.inputRect.x >= 0 && state.inputRect.x + state.inputRect.w <= 390.5, "输入框在可见宽度内");
    assert.ok(state.sendRect && state.sendRect.w >= 44 && state.sendRect.h >= 44, "发送按钮>=44：" + JSON.stringify(state.sendRect));
    const msg1 = run === 1 ? "竖屏发送并接收回复。" : "竖屏换个角色再聊。";
    await fillInput(msg1);
    await clickSelector("#v4-send");
    await waitSentCount(1);
    const accepted1 = await waitProviderText(server, msg1);
    assert.equal(accepted1.text, msg1, "发送按钮真实发送");
    await waitFor(async () => {
      const s = await pageState();
      return s.flowCurrentText.includes("我能听见你") && s.buttons.interrupt.disabled ? s : null;
    }, "mobile reply done", 10000);
    state = await pageState();
    assert.ok(state.conversation.some((m) => m.role === "assistant" && m.roleName === roleName), "回复沿用切换后角色：" + JSON.stringify(state.conversation.map((m) => [m.role, m.roleName])));
    const afterReply = await mobileLayoutScan();
    assert.equal(afterReply.smallMainText.length, 0, "回复后正文仍>=16：" + JSON.stringify(afterReply.smallMainText.slice(0, 5)));
    assert.equal(afterReply.smallActions.length, 0, "回复后主控件仍>=44：" + JSON.stringify(afterReply.smallActions));
    assert.equal(afterReply.overlaps.length, 0, "回复后主控件仍不重叠：" + JSON.stringify(afterReply.overlaps));
    assert.ok(afterReply.docScrollWidth <= 391 && afterReply.bodyScrollWidth <= 391, "回复后无横向滚动");
    // Send then interrupt while reply is delayed.
    await server.set({ reply_delay_ms: "1500" });
    const msg2 = run === 1 ? "这条回复会被打断。" : "再来一次，马上打断。";
    await fillInput(msg2);
    await clickSelector("#v4-send");
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsSent.filter((x) => x.m && x.m.type === "input.text").length >= 2 ? obs : null;
    }, "second message sent", 4000);
    await waitFor(async () => {
      const s = await pageState();
      return s.buttons.interrupt.disabled === false ? s : null;
    }, "interrupt enabled during delayed reply", 5000);
    const interruptButton = await pageState();
    assert.ok(interruptButton.buttons.interrupt.rect.w >= 44 && interruptButton.buttons.interrupt.rect.h >= 44, "打断按钮>=44");
    await clickSelector("#v4-interrupt");
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsSent.some((x) => x.m && x.m.type === "turn.cancel") ? obs : null;
    }, "turn.cancel sent", 4000);
    const obs = await observerState();
    const cancel = obs.wsSent.filter((x) => x.m && x.m.type === "turn.cancel").slice(-1)[0];
    assert.ok(cancel, "点击打断发出 turn.cancel");
    assert.equal(cancel.m.reason, "barge_in", "打断原因 barge_in");
    assert.ok(cancel.m.turn_id, "打断携带当前 turn_id");
    await waitFor(async () => (await pageState()).buttons.interrupt.disabled === true, "interrupt disabled after cancel", 4000);
    state = await pageState();
    assert.equal(state.inputDisabled, false, "打断后输入可用");
    assert.equal(obs.errors.length, 0, "页面无错误");
    const initialShot = await screenshot(`U041-run${run}-initial`);
    return {
      variant: run === 1 ? "run1: 390×844 阅读/菜单/切林/发送/打断" : "run2: 390×844 菜单/切小棠/发送/打断",
      layout: { stage: initial.stageRect, flow: initial.flowRect, currentFontSize: initial.currentFontSize, minMainFont: initial.minMainFontSize, actions: initial.actions.length, smallActions: initial.smallActions, overlaps: initial.overlaps, scrollWidth: { doc: initial.docScrollWidth, stage: initial.stageScrollWidth } },
      afterReply: { minMainFont: afterReply.minMainFontSize, smallActions: afterReply.smallActions, overlaps: afterReply.overlaps },
      role: targetRole, provider: { first: accepted1.text }, interrupt: { turn_id: cancel.m.turn_id, reason: cancel.m.reason }, errors: obs.errors,
      screenshots: { initial: initialShot },
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ U042
async function caseU042(run, baseDir) {
  const sizes = { 1: [320, 568], 2: [360, 800], 3: [430, 932] };
  const [width, height] = sizes[run];
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(width, height);
    await startPage(server);
    await waitMobileReady();
    const scan = await mobileLayoutScan();
    assert.equal(scan.viewport.w, width); assert.equal(scan.viewport.h, height);
    assert.ok(Math.abs(scan.stageRect.w - width) <= 1 && Math.abs(scan.stageRect.h - height) <= 1, "舞台适配 " + width + "×" + height + "：" + JSON.stringify(scan.stageRect));
    assert.ok(scan.docScrollWidth <= width + 1 && scan.bodyScrollWidth <= width + 1, "页面无横向滚动：" + JSON.stringify({ doc: scan.docScrollWidth, body: scan.bodyScrollWidth }));
    assert.ok(scan.minMainFontSize >= 15.9, "主界面文字>=16：" + JSON.stringify(scan.smallMainText.slice(0, 6)));
    assert.deepEqual(scan.smallActions, [], "主界面目标>=44：" + JSON.stringify(scan.smallActions));
    assert.deepEqual(scan.overlaps, [], "主界面按钮不重叠：" + JSON.stringify(scan.overlaps));
    assert.ok(scan.currentFontSize >= 20, "默认字幕>=20：" + scan.currentFontSize);
    const state0 = await pageState();
    assert.ok(state0.inputRect.x >= 0 && state0.inputRect.x + state0.inputRect.w <= width + 0.5, "输入框横向不溢出：" + JSON.stringify(state0.inputRect));
    assert.ok(state0.sendRect.x >= 0 && state0.sendRect.x + state0.sendRect.w <= width + 0.5 && state0.sendRect.w >= 44 && state0.sendRect.h >= 44, "发送按钮在屏内且>=44：" + JSON.stringify(state0.sendRect));
    const panels = [];
    const panelSpecs = [
      { name: "settings", open: async () => { await mobileMenuClick("menu-settings"); }, panel: "#settings-window", close: "#settings-window [data-win-close]", scrollRoot: ".win-body", win: true },
      { name: "history", open: async () => { await clickSelector("#v4-history"); }, panel: "#history-popover", close: null, scrollRoot: null, win: false },
      { name: "background", open: async () => { await mobileMenuClick("bg-switch"); }, panel: "#bg-popover", close: null, scrollRoot: null, win: false },
      { name: "voice", open: async () => { await mobileMenuClick("menu-voice"); }, panel: "#voice-popover", close: null, scrollRoot: null, win: false },
      { name: "profile", open: async () => { await mobileMenuClick("menu-profile"); await sleep(350); }, panel: "#profile-window", close: "#profile-window [data-win-close]", scrollRoot: ".win-body", win: true },
    ];
    let profileShot = null;
    for (const spec of panelSpecs) {
      await spec.open();
      await waitFor(async () => {
        const open = await evaluate(`(() => { const el = document.querySelector(${JSON.stringify(spec.panel)}); if (!el) return false; const st = getComputedStyle(el); const r = el.getBoundingClientRect(); return !el.hidden && st.display !== 'none' && st.visibility !== 'hidden' && r.width > 1 && r.height > 1; })()`);
        return open ? true : null;
      }, spec.name + " open at " + width + "x" + height, 5000);
      await sleep(spec.name === "profile" ? 350 : 80);
      const info = await inspectMobilePanel(spec.panel, { closeSelector: spec.close, scrollRoot: spec.scrollRoot });
      assert.equal(info.visible, true, spec.name + " 可见");
      assert.ok(info.rect.x >= 0 && info.rect.right <= width + 0.5 && info.rect.y >= 0 && info.rect.bottom <= height + 0.5, spec.name + " 弹层完整在屏内：" + JSON.stringify(info.rect));
      assert.ok(info.minFontSize >= 15.9, spec.name + " 弹层正文>=16：" + JSON.stringify(info.smallText.slice(0, 8)));
      assert.deepEqual(info.smallActions, [], spec.name + " 弹层目标>=44：" + JSON.stringify(info.smallActions));
      assert.deepEqual(info.overlaps, [], spec.name + " 弹层按钮不重叠：" + JSON.stringify(info.overlaps));
      assert.ok(info.scroll, spec.name + " 有独立滚动容器");
      assert.ok(["auto", "scroll"].includes(info.scroll.overflowY), spec.name + " 滚动容器 overflow-y 可滚动：" + info.scroll.overflowY);
      if (info.scroll.canOverflow) assert.equal(info.scroll.scrollMoved, true, spec.name + " 可实际滚动到底部");
      else assert.ok(info.scroll.clientHeight <= height, spec.name + " 未溢出时高度受视口限制");
      assert.equal(info.bodyScrollUnchanged, true, spec.name + " 独立滚动不带动页面");
      if (spec.win) {
        assert.equal(info.closeVisible, true, spec.name + " 有可见关闭按钮");
        assert.equal(info.closeOnScreen, true, spec.name + " 关闭按钮在屏内：" + JSON.stringify(info.closeRect));
      }
      if (spec.name === "profile" && run === 2) profileShot = await screenshot("U042-run2-profile");
      await closeMobilePanel(spec.panel, spec.close);
      panels.push({ name: spec.name, rect: info.rect, minFont: info.minFontSize, actions: info.actions.length, scroll: info.scroll, closeRect: info.closeRect });
    }
    // After closing every panel, ordinary send remains usable without horizontal dragging.
    const msg = `${width}宽屏发送消息。`;
    await fillInput(msg);
    await clickSelector("#v4-send");
    await waitSentCount(1);
    const accepted = await waitProviderText(server, msg);
    assert.equal(accepted.text, msg, "文字发送成功");
    await waitFor(async () => {
      const s = await pageState();
      return s.flowCurrentText.includes("我能听见你") && s.buttons.interrupt.disabled ? s : null;
    }, "reply at " + width, 10000);
    const finalScan = await mobileLayoutScan();
    assert.equal(finalScan.smallActions.length, 0, "发送后主控件仍>=44：" + JSON.stringify(finalScan.smallActions));
    assert.equal(finalScan.docScrollWidth <= width + 1 && finalScan.bodyScrollWidth <= width + 1, true, "发送后仍无横向滚动");
    const obs = await observerState();
    assert.equal(obs.errors.length, 0, "页面无错误");
    return {
      variant: `run${run}: ${width}×${height} 设置/历史/背景/声音/档案入口`,
      layout: { stage: scan.stageRect, flow: scan.flowRect, currentFontSize: scan.currentFontSize, minMainFont: scan.minMainFontSize, actions: scan.actions.length },
      panels, provider: { text: accepted.text }, screenshots: { profile: profileShot },
    };
  } finally { await server.stop(); }
}

const RUNNERS = { U032: caseU032, U033: caseU033, U034: caseU034, U036: caseU036, U041: caseU041, U042: caseU042 };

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
        try { debug = { state: await pageState(), observer: await observerState() }; }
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
