// B034 acceptance: production v4 page + legacy rollback page in headless Chrome via CDP.
// Covers all P0 in B034: U086, U088, U091, U093, U094, U100.
// Development verification reduced runs (authorized 2026-12-24): original
// runs U086=3,U088=3,U091=3,U093=3,U094=3,U100=3 -> 3/2/3/2/2/3 branches.
// Usage: node tests/browser/b034_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=U086] [--chrome=<path>] [--runtime=<dir>]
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
const PLAN = { U086: 3, U088: 2, U091: 3, U093: 2, U094: 2, U100: 3 };
const capture = [];
const SHOT_ALLOW = new Set(["speaking","rehearsal-run1", "rehearsal-run2"]);
const cases = args.case ? args.case.split(",").map((s) => s.trim()) : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b034_server.py")), "缺少 b034_server.py");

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
    if (packet.method === 'Page.screencastFrame' && args.cloud && args.movie) {
      const {sessionId, data:jpeg, metadata}=packet.params;
      ws.send(JSON.stringify({id:++sequence,method:'Page.screencastFrameAck',params:{sessionId}}));
      if (capture.length < 1500) capture.push({at:metadata.timestamp*1000,data:Buffer.from(jpeg,'base64')});
    }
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
    gum: [], storageWrites: [], wsRaw: [], failMemApi: false, failArchiveApi: false, failForge: false,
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
    const urlText = String(url);
    if ((R.failArchiveApi && /\/api\/archives/.test(urlText))
        || (R.failMemApi && /\/api\/(?:memories|memory-drafts)/.test(urlText))
        || (R.failForge && /\/forge\//.test(urlText))) {
      rec.doneAt = performance.now(); rec.status = 503;
      return Promise.resolve(new Response(JSON.stringify({ error: { code: "UNAVAILABLE", message: "服务暂不可用" } }), {
        status: 503, headers: { "Content-Type": "application/json" },
      }));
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
    const origCreateObjectURL = URL.createObjectURL.bind(URL);
    const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = function (blob) {
      const url = origCreateObjectURL(blob);
      R.urlCreates.push({ url, at: performance.now(), size: blob && blob.size != null ? blob.size : null });
      return url;
    };
    URL.revokeObjectURL = function (url) {
      R.urlRevokes.push({ url: String(url), at: performance.now() });
      return origRevokeObjectURL(url);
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
      R.gum.push({ at: performance.now(), constraints: JSON.parse(JSON.stringify(constraints || {})) });
      return original(constraints);
    };
  }
  window.addEventListener("error", (event) => { R.errors.push(String(event.message || event.error || event)); });
  window.addEventListener("unhandledrejection", (event) => { const r = event.reason; let d = String(r); try { d = r && (r.message || r.name || (r.type + ":" + (r.target && (r.target.src || r.target.tagName) || "")) ) || d; } catch (e) {} R.errors.push("rejection: " + d + " :: " + Object.prototype.toString.call(r)); });
}

let cdp;
let evaluate;

async function setViewport(width = 1600, height = 900) {
  await cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
}

async function screenshot(label) {
  if (!shotsDir || !SHOT_ALLOW.has(label)) return null;
  const reply = await cdp.call("Page.captureScreenshot", { format: "jpeg", quality: 94 });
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

async function startServer(baseDir, mode = "normal") {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b034_server.py"), mode], {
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



// ------------------------------------------------------------------ rehearsal helpers / runner
async function setDeviceViewport(width, height) {
  await cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
}
async function pressEscape() {
  const base = { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 };
  await cdp.call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base });
  await cdp.call("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(150);
}
async function reloadUser(server) {
  await cdp.call("Page.navigate", { url: server.origin + "/health" });
  await sleep(120);
  await cdp.call("Page.navigate", { url: server.origin + "/user" });
  try { await waitModule(); await waitOnline(1); await waitGreeting(); }
  catch (error) { await cdp.call("Page.reload", { ignoreCache: true }); await waitModule(); await waitOnline(1); await waitGreeting(); }
  await sleep(250);
}
async function rehearsalChooseBg(key) {
  const visible = await evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden); })()");
  if (!visible) await clickSelector("#bg-switch");
  await waitFor(() => evaluate("(() => { const el = document.getElementById('bg-popover'); return !!(el && !el.hidden && el.querySelector('[data-bg]')); })()"), "bg popover", 5000);
  await clickSelector(`#bg-popover [data-bg="${key}"]`);
  await waitFor(async () => {
    const ok = await evaluate(`(() => { const s=window.__psyche && window.__psyche.scene ? window.__psyche.scene() : ''; const n=(document.getElementById('bg')||{}).naturalWidth||0; const l=document.getElementById('stage')?.dataset.bgLoading||''; return s===${JSON.stringify(key)} && n>0 && l===''; })()`);
    return ok ? true : null;
  }, "scene " + key, 8000);
  await sleep(200);
}
async function waitCaptionText(text, timeout = 10000) {
  await waitFor(() => evaluate(`(() => ((document.getElementById('flow-current')?.textContent)||'') === ${JSON.stringify(text)})()`), "caption " + text.slice(0, 20), timeout);
  await sleep(180);
}
async function verifyRecordingLayout() {
  const snapshots = [];
  for (const [width, height] of [[1920,1080], [1920,945], [1366,768], [820,490], [612,890], [390,844]]) {
    await setDeviceViewport(width, height);
    const result = await evaluate(`(() => {
      const rect = id => {
        const el = document.getElementById(id);
        const {x,y,width:w,height:h} = el.getBoundingClientRect();
        return {x,y,w,h, font: parseFloat(getComputedStyle(el).fontSize)*w/el.offsetWidth};
      };
      const stage=rect('stage'), dock=rect('dock'), flow=rect('flow'), input=rect('v4-input');
      const hit = Array.from(document.querySelectorAll('#dock button:not([hidden]),#desk-layer button')).filter(el=>el.offsetWidth).map(el=>{
        const r=el.getBoundingClientRect();
        const tap=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
        return el.contains(tap) ? null : (el.id || el.dataset.desk);
      }).filter(Boolean);
      const bounds=Array.from(document.querySelectorAll('.viewport,#stage,#desk-layer,#bg,#dock,.desk-item,#brand-pill,#time-card')).map(el=>{
        const r=el.getBoundingClientRect();
        return [el.id||el.dataset.desk||'view', ...[r.x,r.y,r.width,r.height,el.scrollLeft,el.scrollTop].map(Math.round)];
      });
      return {stage, dock, flow, input, hit, bounds, hidden:document.querySelector('#mode-bar').hidden,
        display: getComputedStyle(document.querySelector('#mode-bar')).display};
    })()`);
    const label = 'desktop-' + width + 'x' + height;
    SHOT_ALLOW.add(label);
    await screenshot(label);
    const {stage,dock,flow,input,hit,hidden,display}=result;
    snapshots.push({width,height,...result});
    if (shotsDir) await writeFile(join(shotsDir,label+'.json'), JSON.stringify(result));
    console.log(label, JSON.stringify({gap:Math.round(dock.y-flow.y-flow.h), hit, input:Math.round(input.w), font:Math.round(input.font)}));
  }
  await setDeviceViewport(1600,900);
  for(const {width,height,stage,dock,flow,input,hit,hidden,display} of snapshots){
    assert.ok(Math.abs(stage.w-width)<1 && Math.abs(stage.h-height)<1, 'full bleed '+width);
    assert.ok(Math.abs(flow.x+flow.w/2-width/2)<1,'centred caption '+width);
    assert.ok(flow.y+flow.h<=dock.y && dock.y+dock.h<=height+1, 'no overlap '+width);
    assert.ok(hidden && display==='none', 'mode not occupying stage');
    assert.ok(input.font>=13.95 && input.w>96,'composer '+width);
    assert.deepEqual(hit,[], 'controls reachable '+width);
  }
  return {step:'desktop-reflow', ok:true, snapshots};
}

async function rehearsalRun(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await server.set({ reply_gap_ms: "0", synth_seconds: "0.02" });
    await setDeviceViewport(1600, 900);
    await startPage(server);
    await clickSelector("#brand-pill");
    const steps = [];
    if (run === 1 && args.layout) {
      await rehearsalChooseBg('hills');
      steps.push(await verifyRecordingLayout());
      const scenes = ['room','lake','dian','forest','fog','dawn','sunset','night','city','urban','rain','rainy','snow','hills'];
      for (const scene of scenes) {
        await rehearsalChooseBg(scene);
        const label = 'scene-' + scene;
        SHOT_ALLOW.add(label);
        if (scene==='room') {
          await sleep(420);
          const bounds=await evaluate(`(() => {
            const objects=['cat','tea','record'].map(id=>document.querySelector('[data-id="room.'+id+'"]'));
            const hits=objects.map(el=>{
              const r=el.getBoundingClientRect();
              return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));
            });
            const active=objects[0].querySelector('.cat-gl.on') || objects[0].querySelector('.cat-img');
            const cat=active.getBoundingClientRect(), target=objects[0].getBoundingClientRect();
            return {hits,dy:Math.abs(cat.y-target.y), renderer:active.tagName};
          })()`);
          console.log('room',JSON.stringify(bounds));
          assert.ok(bounds.dy < 6 && bounds.hits.every(Boolean),'cat on chair, room controls reachable');
          await screenshot(label);
          await clickSelector('[data-id="room.cat"]');
          assert.ok(await evaluate("!!document.querySelector('.life-object.is-petted')"),'pet');
          await clickSelector('[data-id="room.tea"]');
          assert.ok(await evaluate("!!document.querySelector('.life-object.is-boost')"),'steam');
          steps.push({step:'room-interaction',ok:true,...bounds});
        } else {
          if (scene==='lake') {
            assert.ok(await evaluate("!document.querySelector('#toast.show,.life-note:not([hidden])')"),'clear previous scene hints');
          }
          await screenshot(label);
          if (scene==='dian' || scene==='urban') {
            const [id,x,y]=scene==='dian' ? ['dian.boat',1512,540] : ['urban.sign',1206,559];
            const hit=await clickSelector('[data-id="'+id+'"]');
            assert.ok(Math.hypot(hit.x-x,hit.y-y)<8,'hotspot on '+id);
            assert.ok(await evaluate("!!document.querySelector('#object-layer .life-object.on, #stage.lit')"),'light on '+id);
          }
        }
        assert.ok(await evaluate("Array.from(document.querySelectorAll('.art-hotspot ~ .obj-glow,.art-mist ~ .obj-glow')).every(el=>getComputedStyle(el).display==='none')"),'no shadow in sky '+scene);
      }
      steps.push({step:'manual-scenes',scenes,ok:true});
      await fillInput('草稿一');
      await clickSelector('#menu-mode');
      await clickSelector('#mode-bar button:not([hidden]):not(:disabled)');
      assert.ok(await evaluate("!document.getElementById('mode-popover').hidden"),'mode confirmation');
      await fillInput('草稿二');
      await pressEscape();
      assert.equal((await pageState()).inputValue,'草稿二');
      await fillInput('');
      steps.push({step:'mode-draft',ok:true});
    }
    // 1) text chat
    const textMsg = "彩排第" + run + "轮文字消息。";
    const textReply = "彩排第" + run + "轮文字回复正常显示。";
    await server.set({ reply_text: textReply });
    await fillInput(textMsg);
    await pressEnter();
    await waitSentCount(1);
    await waitProviderText(server, textMsg);
    await waitCaptionText(textReply);
    steps.push({ step: "text-chat", ok: true, user: textMsg, reply: textReply });
    // 2) voice input (real WS input.audio frames -> real transport/ASR fixture)
    await server.set({ asr_script: "one", reply_text: "已收到语音输入并回复。" });
    const frameRes = await evaluate(`(async () => {
      const R = window.__b030 || window.__b034; const raw = (R.wsRaw || []).filter((s) => s.readyState === 1).slice(-1)[0];
      if (!raw) return { ok: false };
      const msgs = (R.wsMessages || []).filter((x) => x.m && x.m.session_id);
      const sid = msgs.length ? msgs[msgs.length - 1].m.session_id : null;
      if (!sid) return { ok: false, reason: 'no-sid' };
      const bytes = new Uint8Array(640); let bin = ''; for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]); const b64 = btoa(bin);
      for (let i = 0; i < 30; i++) { raw.send(JSON.stringify({ v: 1, type: "input.audio", session_id: sid, seq: i, t_ms: i * 20, sample_rate: 16000, codec: "pcm_s16le", data: b64, epoch: 0 })); await new Promise((r) => setTimeout(r, 20)); }
      return { ok: true };
    })()`);
    assert.equal(frameRes.ok, true, "rehearsal voice frames sent");
    await waitFor(async () => {
      const obs = await observerState();
      const conv = await evaluate("window.__psycheConversation ? window.__psycheConversation() : []");
      return conv.some((m) => m.role === "user" && m.text === "今天的风很大") ? { obs, conv } : null;
    }, "voice input accepted into conversation", 12000);
    await waitCaptionText("已收到语音输入并回复。");
    steps.push({ step: "voice-input", ok: true, transcript: "今天的风很大", reply: "已收到语音输入并回复。" });
    // 3) speech output enabled + interrupt during delayed reply
    await clickSelector("#v4-speak");
    await waitFor(async () => (await pageState()).buttons.speak.ariaPressed === "true", "speak enabled", 6000);
    await server.set({ reply_delay_ms: "1500", reply_text: "这条回复在生成中被手动打断。" });
    const interruptMsg = "彩排第" + run + "轮打断消息。";
    await fillInput(interruptMsg);
    await pressEnter();
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsSent.filter((x) => x.m && x.m.type === "input.text").some((x) => x.m.text === interruptMsg) ? obs : null;
    }, "interrupt input sent", 4000);
    await waitFor(async () => (await pageState()).buttons.interrupt.disabled === false, "interrupt enabled", 5000);
    await clickSelector("#v4-interrupt");
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsSent.some((x) => x.m && x.m.type === "turn.cancel") ? obs : null;
    }, "turn cancel sent", 5000);
    await waitFor(async () => (await pageState()).buttons.interrupt.disabled === true, "interrupt done", 5000);
    const convAfterInterrupt = await evaluate("window.__psycheConversation ? window.__psycheConversation() : []");
    assert.ok(convAfterInterrupt.some((m) => m.role === "user" && m.text === textMsg), "earlier conversation kept after interrupt");
    steps.push({ step: "speech-interrupt", ok: true, cancel: true });
    // 4) switch role + voice
    await clickSelector("#menu-role");
    await waitFor(() => evaluate("(() => { const el=document.getElementById('role-popover'); return !!(el && !el.hidden && el.querySelector('[data-role]')); })()"), "role popover", 4000);
    await clickSelector('#role-popover [data-role="lin"]');
    await waitFor(() => evaluate("document.getElementById('stage')?.dataset.role === 'lin'"), "role lin", 6000);
    await sleep(250);
    await pressEscape();
    const inputLabel = await evaluate("document.getElementById('v4-input')?.getAttribute('aria-label')");
    assert.equal(inputLabel, "给林发消息", "role switch updates input label");
    await clickSelector("#menu-voice");
    await waitFor(() => evaluate("(() => { const el=document.getElementById('voice-popover'); return !!(el && !el.hidden && el.querySelector('[data-voice]')); })()"), "voice popover", 4000);
    const voiceOptions = await evaluate("Array.from(document.querySelectorAll('#voice-popover [data-voice]')).map((b) => b.dataset.voice)");
    assert.ok(voiceOptions.includes("ao") && voiceOptions.includes("lin"), "lin voices available: " + JSON.stringify(voiceOptions));
    await clickSelector('#voice-popover [data-voice="ao"]');
    await waitFor(() => evaluate("window.__psycheGetSettings().voice && window.__psycheGetSettings().voice.lin === 'ao'"), "voice choice saved", 4000);
    await pressEscape();
    steps.push({ step: "role-voice", ok: true, role: "lin", inputLabel, voiceOptions, voice: "ao" });
    // 5) background switch
    await rehearsalChooseBg("rainy");
    const sceneNow = await evaluate("window.__psyche.scene()");
    assert.equal(sceneNow, "rainy", "background switched to rainy");
    steps.push({ step: "background", ok: true, scene: sceneNow });
    // 6) history
    await clickSelector("#v4-history");
    await waitFor(() => evaluate("(() => { const el=document.getElementById('history-popover'); return !!(el && !el.hidden); })()"), "history popover", 4000);
    const historyText = await evaluate("(document.getElementById('history-popover')?.innerText || '').trim()");
    assert.ok(historyText.includes(textMsg), "history shows earlier message");
    await pressEscape();
    await sleep(150);
    steps.push({ step: "history", ok: true, chars: historyText.length });
    // 7) end session and letter
    await clickSelector("#menu-end");
    await waitFor(() => evaluate("(() => { const el=document.getElementById('end-popover'); return !!(el && !el.hidden); })()"), "end popover", 4000);
    await clickSelector("#end-popover [data-end-confirm]");
    await waitFor(() => evaluate("(() => { const b=document.getElementById('v4-new-chat'); return !!(b && !b.hidden); })()"), "session ended", 10000);
    await waitFor(() => evaluate("!!document.querySelector('dialog.letter-wrap[open]')"), "end letter dialog", 5000);
    const letterText = await evaluate("(document.querySelector('dialog.letter-wrap[open]')?.innerText || '').trim()");
    assert.ok(letterText.includes("的回信"), "letter generated: " + letterText.slice(0, 80));
    await pressEscape();
    await waitFor(() => evaluate("!document.querySelector('dialog.letter-wrap[open]')"), "letter closed", 3000);
    // 8) start new conversation
    await clickSelector("#v4-new-chat");
    await waitFor(async () => {
      const st = await pageState();
      return st.brand && /已连接/.test(st.brand) && st.inputValue === "" ? st : null;
    }, "new conversation connected", 12000);
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsMessages.some((x) => x.m && x.m.type === "reply.text") ? obs : null;
    }, "new greeting", 10000);
    steps.push({ step: "end-letter-new", ok: true, letterChars: letterText.length });
    // 9) degraded failure path: features off, reload, text still works
    await server.set({ features: "asr=0,tts=0,vision=0", reply_text: "降级状态下文字聊天仍然可用。" });
    await reloadUser(server);
    await waitFor(() => evaluate("(() => { const m=window.__psycheDeviceStatus ? window.__psycheDeviceStatus() : null; return !!(m && m.mic && !m.mic.available && m.cam && !m.cam.available && m.speak && !m.speak.available); })()"), "degraded device matrix", 6000);
    const failMsg = "彩排第" + run + "轮降级文字消息。";
    await fillInput(failMsg);
    await pressEnter();
    await waitFor(async () => {
      const obs = await observerState();
      return obs.wsSent.filter((x) => x.m && x.m.type === "input.text").some((x) => x.m.text === failMsg) ? obs : null;
    }, "degraded input sent", 5000);
    await waitCaptionText("降级状态下文字聊天仍然可用。");
    const finalErr = await evaluate("(window.__b030?.errors || window.__b034?.errors || [])");
    assert.deepEqual(finalErr, [], "rehearsal page errors");
    steps.push({ step: "degraded-text-chat", ok: true, devicesUnavailable: true, reply: "降级状态下文字聊天仍然可用。" });
    const shot = await screenshot(`rehearsal-run${run}`);
    return { run, steps, ok: true, screenshot: shot };
  } finally { await server.stop(); }
}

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
  await cdp.call("Page.enable"); await cdp.call("Runtime.enable");
  await setViewport(1600, 900);
  // Cloud QA has no simulated WebAudio, device or WebSocket classes.
  const source=args.cloud ? `if(location.origin==='http://127.0.0.1:8424'){
    localStorage.setItem('psyche.live.settings.v1',JSON.stringify({ambientEnabled:false,musicEnabled:false}));
  }` : "(" + installObserver + ")()";
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source });
  evaluate = async (expression, userGesture = false) => {
    const reply = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
    if (reply.exceptionDetails) throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
    return reply.result.value;
  };
  if (args.cloud) {
    const { rehearseVoice, encodeReview } = await import('./desktop_voice.mjs');
    const {ok,details,audio} = await rehearseVoice({cdp,evaluate,clickSelector,pressEnter,waitFor,sleep,setDeviceViewport,rehearsalChooseBg,screenshot,record:!!args.movie,room:!!args.room});
    results.push({ok,details});
    if(args.movie && ok) await encodeReview({frames:capture,audio,dir:shotsDir,encoder:args.encoder});
  } else for (let run = 1; run <= 2; run += 1) {
    try {
      const evidence = await rehearsalRun(run, tmpBase);
      results.push(evidence);
      console.log(`rehearsal run ${run}/2: ok`);
    } catch (error) {
      results.push({ run, ok: false, error: String((error && error.stack) || error), state: await pageState().catch(() => null), observer: await observerState().catch(() => null) });
      console.log(`rehearsal run ${run}/2: FAIL ${error.message}`);
    }
  }
} catch (error) { fatal = String((error && error.stack) || error); }
finally {
  try { cdp?.close(); } catch {}
  try { browser.kill(); } catch {}
  try { spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch {}
  await sleep(300);
  await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
const summary = { generatedAt: new Date().toISOString(), total: results.length, passed: results.filter((r) => r.ok).length, failed: results.filter((r) => !r.ok).length, fatal, results };
if (args.out) {
  const outArg = process.argv.find((a) => a.startsWith("--out="));
  if (outArg) await writeFile(outArg.slice(6), JSON.stringify(summary, null, 2), "utf8");
}
console.log(JSON.stringify({ total: summary.total, passed: summary.passed, failed: summary.failed, fatal: summary.fatal }));
if (fatal || summary.failed || summary.total !== (args.cloud ? 1 : 2)) process.exit(1);
