// B010 V017/V018/V019 real-browser checks: production v4 page in headless
// Chrome via CDP. Real Flask app + WebSocket transport + production page /
// runtime / classic Worker run against deterministic local vision fixtures.
// Every request (page and attached Worker targets) is intercepted through CDP
// Fetch: same-origin is continued, any external attempt is recorded and blocked.
//
// Usage: node tests/browser/v017_v018_v019_browser.mjs --case=v017|v018|v019|both
//          [--runs=N] [--root=<dir>] [--out=<file>] [--chrome=<path>] [--debug]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const defaultRuns = { v017: 10, v018: 20, v019: 5 };
const which = args.case || "both";
const cases = which === "both" ? ["v017", "v018", "v019"] : [which];
const runsFor = (name) => Number(args.runs || defaultRuns[name] || 5);
const root = resolve(args.root || join(here, "..", ".."));
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "v017_v018_v019_server.py")), "缺少 v017_v018_v019_server.py");

async function waitFor(check, label, timeout = 20000) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    last = await check();
    if (last) return last;
    await sleep(20);
  }
  throw new Error("Timed out waiting for " + label);
}

async function openCdp(endpoint) {
  const ws = new WebSocket(endpoint);
  await once(ws, "open");
  let sequence = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(data);
    if (packet.id) {
      const callback = pending.get(packet.id);
      if (callback) callback(packet);
    } else if (packet.method) {
      for (const fn of listeners.get(packet.method) || []) {
        try { fn(packet.params, packet.sessionId); } catch (error) { if (args.debug) console.error(error); }
      }
    }
  });
  return {
    call(method, params = {}, sessionId) {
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
        const packet = { id, method, params };
        if (sessionId) packet.sessionId = sessionId;
        ws.send(JSON.stringify(packet));
      });
    },
    on(method, fn) {
      if (!listeners.has(method)) listeners.set(method, []);
      listeners.get(method).push(fn);
    },
    close: () => ws.close(),
  };
}

function observePage() {
  const R = window.__b008 = {
    ws: { messages: [], sent: [], sockets: 0 },
    workers: [], workerSeq: 0, workerObjects: [],
    tracks: [], trackSeq: 0, trackObjects: [],
    cameraRequests: [], camChanges: [], toasts: [], errors: [], dialogs: 0,
    stateChanges: [], autoCloseOnError: false,
    visionRafActive: 0, visionRafScheduled: 0, visionRafCancelled: 0, visionRafCompleted: 0,
    workerMessageErrorObjects: [],
  };

  let toastImpl = null;
  try {
    Object.defineProperty(window, "__psycheToast", {
      configurable: true,
      get() {
        if (!toastImpl) return undefined;
        return function (payload) {
          try {
            R.toasts.push({
              at: performance.now(),
              title: String(payload && payload.title || ""),
              body: String(payload && payload.body || ""),
            });
          } catch (error) { /* ignore */ }
          return toastImpl.apply(this, arguments);
        };
      },
      set(fn) { toastImpl = fn; },
    });
  } catch (error) { /* ignore */ }

  try {
    const origRaf = window.requestAnimationFrame.bind(window);
    const origCancel = window.cancelAnimationFrame.bind(window);
    const visionIds = new Set();
    window.requestAnimationFrame = function (cb) {
      let stack = "";
      try { stack = String(new Error().stack || ""); } catch (error) { /* ignore */ }
      const isVision = stack.includes("/vision/runtime/index.js");
      let id = 0;
      id = origRaf(function (ts) {
        if (visionIds.delete(id)) {
          R.visionRafActive = Math.max(0, R.visionRafActive - 1);
          R.visionRafCompleted += 1;
        }
        return cb(ts);
      });
      if (isVision) {
        visionIds.add(id);
        R.visionRafActive += 1;
        R.visionRafScheduled += 1;
      }
      return id;
    };
    window.cancelAnimationFrame = function (id) {
      if (visionIds.delete(id)) {
        R.visionRafActive = Math.max(0, R.visionRafActive - 1);
        R.visionRafCancelled += 1;
      }
      return origCancel(id);
    };
  } catch (error) { /* ignore */ }

  const OrigWS = window.WebSocket;
  if (OrigWS) {
    window.WebSocket = class extends OrigWS {
      constructor(...urlArgs) {
        super(...urlArgs);
        R.ws.sockets += 1;
        this.addEventListener("message", ({ data }) => {
          try {
            const parsed = JSON.parse(data);
            R.ws.messages.push({ at: performance.now(), ...parsed });
            if (parsed.type === "vision.event" || parsed.type === "reply.text") {
              R.ws.messages[R.ws.messages.length - 1]._raw = data;
            }
          } catch (error) { /* ignore */ }
        });
      }
      send(payload) {
        try { R.ws.sent.push({ at: performance.now(), ...JSON.parse(payload) }); } catch (error) { /* ignore */ }
        return super.send(payload);
      }
    };
  }

  const OrigWorker = window.Worker;
  if (OrigWorker) {
    window.Worker = class extends OrigWorker {
      constructor(url, options) {
        super(url, options);
        const rec = {
          id: ++R.workerSeq, url: String(url), createdAt: performance.now(),
          errors: [], messageerrors: [], terminated: false, terminateAt: null,
        };
        R.workers.push(rec);
        R.workerObjects.push(this);
        this.__b008rec = rec;
        this.addEventListener("error", (event) => {
          rec.errors.push({
            at: performance.now(), message: String(event.message || ""),
            filename: String(event.filename || ""),
          });
          if (R.autoCloseOnError && !rec.autoClosed) {
            rec.autoClosed = true;
            rec.autoCloseAt = performance.now();
            try {
              const box = document.getElementById("camera");
              if (box && box.checked) box.click();
            } catch (error) { /* ignore */ }
          }
        });
        this.addEventListener("messageerror", () => {
          rec.messageerrors.push(performance.now());
        });
      }
      terminate() {
        const rec = this.__b008rec;
        if (rec && !rec.terminated) {
          rec.terminated = true;
          rec.terminateAt = performance.now();
        }
        return super.terminate();
      }
    };
  }

  try {
    const md = navigator.mediaDevices;
    if (md && typeof md.getUserMedia === "function") {
      const origGum = md.getUserMedia.bind(md);
      md.getUserMedia = async function (...gumArgs) {
        const stream = await origGum(...gumArgs);
        const rec = { id: ++R.trackSeq, at: performance.now(), tracks: [] };
        for (const track of stream.getTracks()) {
          const item = {
            kind: track.kind, label: String(track.label || ""),
            readyState: track.readyState, stopAt: null, stopCalls: 0, endedAt: null,
          };
          try {
            track.addEventListener("ended", () => {
              item.endedAt = performance.now();
              item.readyState = track.readyState;
            });
          } catch (error) { /* ignore */ }
          const origStop = track.stop.bind(track);
          track.stop = function (...stopArgs) {
            item.stopCalls += 1;
            if (item.stopAt === null) item.stopAt = performance.now();
            const out = origStop(...stopArgs);
            item.readyState = track.readyState;
            return out;
          };
          rec.tracks.push(item);
          R.trackObjects.push(track);
        }
        R.tracks.push(rec);
        return stream;
      };
    }
  } catch (error) { /* ignore */ }

  const origAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function (type, listener, options) {
    if (this && this.id === "camera" && type === "change" && typeof listener === "function") {
      return origAdd.call(this, type, function (...listenerArgs) {
        const kind = this && this.checked ? "enable" : "disable";
        const result = listener.apply(this, listenerArgs);
        if (result && typeof result.then === "function") {
          const rec = {
            kind, at: performance.now(), settled: false, settledAt: null,
            value: undefined, error: null, settlements: 0,
          };
          R.cameraRequests.push(rec);
          result.then((value) => {
            if (rec.settlements === 0) {
              rec.settled = true;
              rec.settledAt = performance.now();
              rec.value = value === undefined ? null : value;
            }
            rec.settlements += 1;
          }, (error) => {
            if (rec.settlements === 0) {
              rec.settled = true;
              rec.settledAt = performance.now();
              rec.error = String(error && error.name || "") + ": " + String(error && error.message || error);
            }
            rec.settlements += 1;
          });
        }
        return result;
      }, options);
    }
    return origAdd.call(this, type, listener, options);
  };

  document.addEventListener("change", (event) => {
    if (event.target && event.target.id === "camera") {
      R.camChanges.push({ at: performance.now(), checked: !!event.target.checked });
    }
  }, true);
  document.addEventListener("DOMContentLoaded", () => {
    const el = document.getElementById("state-text");
    if (!el) return;
    new MutationObserver(() => {
      R.stateChanges.push({ at: performance.now(), text: el.textContent });
    }).observe(el, { childList: true, characterData: true, subtree: true });
  });
  window.alert = () => { R.dialogs += 1; };
  window.confirm = () => { R.dialogs += 1; return false; };
  window.prompt = () => { R.dialogs += 1; return null; };
  window.addEventListener("error", (event) => {
    R.errors.push({ at: performance.now(), message: String(event.message || event.error || event) });
  });
  window.addEventListener("unhandledrejection", (event) => {
    R.errors.push({
      at: performance.now(),
      message: "rejection: " + String(event.reason && event.reason.message || event.reason),
    });
  });
}

let cdp;
let evaluate;
let originPort = 0;
let activeOrigin = "";
const attachedTargets = new Map();
let requests = [];
let externalAttempts = [];
let fetchInterceptions = [];

function isLocalUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol === "data:" || url.protocol === "blob:" || url.protocol === "about:"
        || url.protocol === "chrome:" || url.protocol === "chrome-extension:" || url.protocol === "devtools:") {
      return true;
    }
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return true;
    const host = url.hostname.toLowerCase();
    const localHost = host === "127.0.0.1" || host === "localhost";
    const port = url.port ? Number(url.port) : (url.protocol === "https:" || url.protocol === "wss:" ? 443 : 80);
    return localHost && port === originPort;
  } catch (error) {
    return false;
  }
}

function isExternalBrowserUrl(raw) {
  try {
    const url = new URL(raw);
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return false;
    return !isLocalUrl(raw);
  } catch (error) {
    return false;
  }
}

function wireNetwork(sessionId) {
  cdp.on("Fetch.requestPaused", async (params, eventSession) => {
    if (eventSession !== sessionId) return;
    const url = params.request?.url || "";
    const external = isExternalBrowserUrl(url);
    const target = attachedTargets.get(sessionId)?.type || (sessionId ? "attached" : "page");
    const entry = {
      url, method: params.request?.method || "", resourceType: params.resourceType || "",
      target, session: sessionId || "page", blocked: external,
    };
    fetchInterceptions.push(entry);
    try {
      if (external) {
        externalAttempts.push(entry);
        if (args.debug) console.error("[blocked external]", url, "from", target);
        await cdp.call("Fetch.failRequest", { requestId: params.requestId, errorReason: "BlockedByClient" }, sessionId);
      } else {
        await cdp.call("Fetch.continueRequest", { requestId: params.requestId }, sessionId);
      }
    } catch (error) {
      if (args.debug) console.error("Fetch handling failed:", url, error.message);
    }
  });
  cdp.on("Network.requestWillBeSent", (params, eventSession) => {
    if (eventSession !== sessionId) return;
    const url = params.request?.url || "";
    const target = attachedTargets.get(sessionId)?.type || (sessionId ? "attached" : "page");
    const record = {
      key: (sessionId || "page") + ":" + params.requestId,
      requestId: params.requestId, url, method: params.request?.method || "",
      type: params.type || "", target, session: sessionId || "page",
      initiatorType: params.initiator?.type || "", initiatorUrl: params.initiator?.url || "",
      documentURL: params.documentURL || "", at: Date.now(),
      status: null, mimeType: "", failed: null,
    };
    requests.push(record);
  });
  cdp.on("Network.responseReceived", (params, eventSession) => {
    if (eventSession !== sessionId) return;
    const key = (sessionId || "page") + ":" + params.requestId;
    const record = requests.find((item) => item.key === key);
    if (record) {
      record.status = params.response?.status ?? null;
      record.mimeType = params.response?.mimeType || "";
    }
  });
  cdp.on("Network.loadingFailed", (params, eventSession) => {
    if (eventSession !== sessionId) return;
    const key = (sessionId || "page") + ":" + params.requestId;
    const record = requests.find((item) => item.key === key);
    if (record) record.failed = params.errorText || "failed";
  });
}

async function enableTarget(sessionId) {
  await wireNetwork(sessionId);
  try { await cdp.call("Network.enable", {}, sessionId); } catch (error) { /* ignore */ }
  try { await cdp.call("Network.setCacheDisabled", { cacheDisabled: true }, sessionId); } catch (error) { /* ignore */ }
  try {
    await cdp.call("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    }, sessionId);
  } catch (error) { /* ignore */ }
  if (sessionId) {
    try { await cdp.call("Runtime.enable", {}, sessionId); } catch (error) { /* ignore */ }
  }
}

async function currentSnapshot() {
  return evaluate(`(() => {
    const R = window.__b008;
    if (!R) return null;
    const tel = window.__psycheTelemetry && window.__psycheTelemetry.snapshot
      ? window.__psycheTelemetry.snapshot() : null;
    const q = (id) => document.getElementById(id);
    return {
      now: performance.now(),
      ws_messages: R.ws.messages.map((x) => ({ ...x })),
      ws_sent: R.ws.sent.map((x) => ({ ...x })),
      sockets: R.ws.sockets,
      workers: R.workers.map((w) => ({
        ...w, errors: w.errors.map((e) => ({ ...e })),
        messageerrors: w.messageerrors.slice(), active: !w.terminated,
      })),
      tracks: R.tracks.map((g) => ({
        id: g.id, at: g.at,
        tracks: g.tracks.map((t) => ({ ...t, live: t.readyState === "live" && t.stopAt === null })),
        live: g.tracks.some((t) => t.readyState === "live" && t.stopAt === null),
      })),
      cameraRequests: R.cameraRequests.map((r) => ({ ...r })),
      camChanges: R.camChanges.map((c) => ({ ...c })),
      toasts: R.toasts.map((t) => ({ ...t })),
      errors: R.errors.map((e) => ({ ...e })),
      dialogs: R.dialogs,
      visionRafs: {
        active: R.visionRafActive, scheduled: R.visionRafScheduled,
        cancelled: R.visionRafCancelled, completed: R.visionRafCompleted,
      },
      vision: tel ? tel.vision : null,
      visionEvents: tel ? tel.events.filter((e) => e.source === "vision").slice(-60) : [],
      dom: {
        camLabel: q("v4-cam-label")?.textContent || "",
        camDisabled: !!q("v4-cam")?.disabled,
        camPressed: q("v4-cam")?.getAttribute("aria-pressed"),
        camChecked: !!q("camera")?.checked,
        deviceStatus: q("device-status")?.textContent || "",
        footNote: document.querySelector(".foot-note")?.textContent || "",
        toastTitle: q("toast-title")?.textContent || "",
        toastText: q("toast-text")?.textContent || "",
        toastShown: !!q("toast")?.classList.contains("show"),
        inputDisabled: !!q("v4-input")?.disabled,
        sendDisabled: !!q("v4-send")?.disabled,
        stateText: q("state-text")?.textContent || "",
        flowText: q("flow-current")?.textContent || "",
        flowPrev: q("flow-prev")?.textContent || "",
      },
    };
  })()`);
}

async function postConfig(origin, body) {
  const response = await fetch(origin + "/__test/config", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Origin": origin },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function getStats(origin) {
  const response = await fetch(origin + "/__test/stats");
  assert.equal(response.status, 200);
  return response.json();
}

async function trustedClick(selector) {
  const rect = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      x, y, w: r.width, h: r.height, disabled: !!el.disabled,
      hit: hit ? (hit.tagName + '#' + hit.id + '.' + String(hit.className || '').slice(0, 80)) : null,
      hitInside: !!(hit && (hit === el || el.contains(hit) || hit.contains(el))),
    };
  })()`);
  assert.ok(rect && rect.w > 0 && rect.h > 0 && !rect.disabled,
    "clickable element: " + selector + " " + JSON.stringify(rect));
  assert.equal(rect.hitInside, true,
    "element is the topmost hit target for " + selector + ": " + JSON.stringify(rect));
  const x = Math.round(rect.x), y = Math.round(rect.y);
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(30);
}

async function submitText(text) {
  await evaluate(`(() => {
    const input = document.getElementById('v4-input');
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set;
    setter.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('dock').requestSubmit();
    return true;
  })()`);
}

async function waitReplyForText(origin, text, label) {
  await waitFor(async () => {
    const s = await currentSnapshot();
    if (!s) return false;
    const texts = s.ws_messages.filter((m) => m.type === "reply.text" && m.text === "我在听。");
    const ready = s.ws_messages.some((m) => m.type === "turn.state" && m.state === "ready"
      && s.ws_messages.some((t) => t.type === "reply.text" && t.text === "我在听。" && t.turn_id === m.turn_id));
    return texts.length > 0 && ready && s.dom.flowText.includes("我在听。");
  }, label, 12000);
  const stats = await getStats(origin);
  const hits = stats.provider.filter((p) => p.text === text);
  assert.equal(hits.length, 1, "user text accepted exactly once: " + JSON.stringify(stats.provider));
  return stats;
}

async function startServer(mode) {
  const serverTmp = await mkdtemp(join(root, ".psyche-b010-srv-"));
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "v017_v018_v019_server.py"), mode], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    env: { ...process.env, PSYCHE_B008_TMP: serverTmp },
  });
  let serverErr = "";
  server.stderr.on("data", (chunk) => {
    serverErr += String(chunk);
    if (args.debug) process.stderr.write("[server:" + mode + "] " + String(chunk));
  });
  server.stdout.on("data", (chunk) => {
    if (args.debug) process.stderr.write("[server-out:" + mode + "] " + String(chunk));
  });
  const timer = setTimeout(() => { serverErr += "\n[server start timeout]"; server.kill(); }, 20000);
  const port = await new Promise((resolvePort, reject) => {
    let buffer = "";
    server.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const match = buffer.match(/^PORT (\d+)$/m);
      if (match) resolvePort(Number(match[1]));
    });
    server.once("exit", (code) => reject(new Error("fixture server exited " + code + "\n" + serverErr)));
  });
  clearTimeout(timer);
  return { server, port, origin: "http://127.0.0.1:" + port, serverTmp };
}

async function stopServer(server, serverTmp) {
  try { server.kill(); } catch (error) { /* ignore */ }
  await sleep(60);
  try { server.kill("SIGKILL"); } catch (error) { /* ignore */ }
  if (serverTmp) await rm(serverTmp, { recursive: true, force: true }).catch(() => {});
}

async function dismissSceneryDialog() {
  // The page no longer auto-opens the scenery modal (B026).  If a modal does
  // appear, dismiss it before continuing.
  const deadline = performance.now() + 600;
  let dismissed = false;
  while (performance.now() < deadline) {
    const state = await evaluate(`(() => {
      const dialog = document.getElementById('scenery-choice');
      if (!dialog || !dialog.open) return 'waiting';
      const keep = dialog.querySelector('.keep-room');
      if (keep) keep.click(); else dialog.close();
      return 'dismissed';
    })()`);
    if (state === "dismissed") { dismissed = true; break; }
    await sleep(30);
  }
  if (dismissed) {
    await waitFor(() => evaluate("(() => { const d = document.getElementById('scenery-choice'); return !d || !d.open; })()"),
      "scenery dialog closed");
  }
}

async function openPage(origin, label) {
  requests = [];
  externalAttempts = [];
  fetchInterceptions = [];
  attachedTargets.clear();
  originPort = Number(new URL(origin).port);
  activeOrigin = origin;
  try { await cdp.call("Network.clearBrowserCache"); } catch (error) { /* ignore */ }
  await cdp.call("Page.navigate", { url: origin + "/" });
  await waitFor(() => evaluate("!!(window.__b008 && document.getElementById('flow-prev'))"), label + ": page shell");
  await dismissSceneryDialog();
  await waitFor(() => evaluate(`(() => {
    const R = window.__b008;
    if (!R) return false;
    const ready = R.ws.messages.some((x) => x.type === 'turn.state' && x.state === 'ready');
    const shown = R.ws.sent.filter((x) => x.type === 'reply.playback' && x.state === 'shown').length >= 2;
    return ready && shown;
  })()`), label + ": greeting complete");
  await waitFor(() => evaluate(`(() => {
    const cam = document.getElementById('v4-cam');
    return !!(window.__psycheAvatar && cam && !cam.disabled);
  })()`), label + ": dock ready");
}

function minimalVisionRequests(list) {
  return list.filter((item) => item.url.startsWith(activeOrigin + "/vision/") || item.url.startsWith("/vision/"))
    .map((item) => ({
      url: item.url.replace(activeOrigin, ""), method: item.method,
      resourceType: item.resourceType, target: item.target, blocked: item.blocked,
    }));
}

function minimalModelRequests(list) {
  return minimalVisionRequests(list).filter((r) => r.url.startsWith("/vision/runtime/models/"));
}

function minimalRequests() {
  return requests
    .filter((item) => item.url.includes("/vision/") || item.url.startsWith("http"))
    .map((item) => ({
      url: item.url.replace(activeOrigin, ""), method: item.method, type: item.type,
      target: item.target, status: item.status, mimeType: item.mimeType,
      failed: item.failed, initiatorType: item.initiatorType,
    }));
}

function fallbackToasts(snapshot) {
  return snapshot.toasts.filter((t) => /回退主线程|初始化超时|原生加载失败/.test(t.body || "")
    && /视觉模块/.test(t.title || ""));
}

function modelRequestsCount() {
  return minimalModelRequests(fetchInterceptions).length;
}

async function closeCameraAndWait(label) {
  await trustedClick("#v4-cam");
  await waitFor(async () => {
    const s = await currentSnapshot();
    const disable = s.cameraRequests.filter((r) => r.kind === "disable");
    const liveTracks = s.tracks.flatMap((g) => g.tracks).filter((t) => t.live);
    const activeWorkers = s.workers.filter((w) => w.active);
    const settled = disable.some((r) => r.settled && r.settlements === 1);
    return settled && liveTracks.length === 0 && activeWorkers.length === 0 && s.visionRafs.active === 0
      && (s.vision?.cameraState === "off" || s.vision?.cameraState === "error" || s.dom.camChecked === false);
  }, label, 2500);
}

async function runV017(run, server) {
  const { origin } = server;
  await postConfig(origin, { mode: "v017", fault: "none", delay_first_get: false });
  await openPage(origin, "v017-" + run);
  await sleep(150);
  const externalBaseline = externalAttempts.length;
  const clickAt = await evaluate("performance.now()");
  await trustedClick("#v4-cam");
  await waitFor(async () => {
    const s = await currentSnapshot();
    return s.workers.length >= 1 && s.cameraRequests.some((r) => r.kind === "enable");
  }, "v017 Worker constructed and enable requested", 4000);
  await waitFor(async () => {
    const s = await currentSnapshot();
    const req = s.cameraRequests.find((r) => r.kind === "enable");
    return !!(req && req.settled && s.vision && s.vision.cameraState === "on");
  }, "v017 timeout fallback main thread on", 11000);
  const settledSnap = await currentSnapshot();
  const enable = settledSnap.cameraRequests.find((r) => r.kind === "enable");
  const worker = settledSnap.workers[0];
  assert.ok(enable && worker, "enable and Worker records exist");
  assert.equal(enable.settlements, 1, "enable settled once");
  assert.equal(enable.value, true, "fallback main thread resolves true: " + JSON.stringify(enable));
  assert.equal(enable.error, null);
  assert.equal(settledSnap.vision.cameraState, "on", "camera on after main-thread fallback");
  assert.equal(settledSnap.workers.length, 1, "exactly one Worker constructed");
  assert.equal(worker.terminated, true, "timed-out Worker terminated");
  const timeoutWindow = worker.terminateAt - worker.createdAt;
  assert.ok(timeoutWindow >= 4900 && timeoutWindow <= 5100,
    `timeout at 5000ms with 100ms grace: ${timeoutWindow}`);
  assert.ok(enable.settledAt - enable.at <= 10000,
    `result determined within 10s: ${enable.settledAt - enable.at}`);
  const fallback1 = fallbackToasts(settledSnap);
  assert.equal(fallback1.length, 1,
    "exactly one fallback notice toast: " + JSON.stringify(settledSnap.toasts));
  assert.match(fallback1[0].body, /超时|回退主线程/);
  assert.equal(settledSnap.tracks.some((g) => g.live), true, "main fallback keeps camera live");
  assert.equal(settledSnap.errors.length, 0, "no page errors at fallback: " + JSON.stringify(settledSnap.errors));

  // Keep the page alive past the old Worker's 6s ready attempt and verify no
  // second Worker/fallback/instance appears.
  const workerCreatedAt = worker.createdAt;
  const nowPage = await evaluate("performance.now()");
  const remaining = Math.max(0, 6300 - (nowPage - workerCreatedAt));
  await sleep(remaining + 120);
  const lateSnap = await currentSnapshot();
  assert.equal(lateSnap.workers.length, 1, "no second Worker after old ready time");
  assert.equal(lateSnap.vision.cameraState, "on", "camera stays on after old ready time");
  assert.equal(fallbackToasts(lateSnap).length, 1, "no repeated fallback after old ready time");
  assert.equal(lateSnap.cameraRequests.find((r) => r.kind === "enable").settlements, 1);
  assert.equal(lateSnap.errors.length, 0, "no page errors late: " + JSON.stringify(lateSnap.errors));
  assert.equal(lateSnap.dialogs, 0);

  // Stop camera: fallback main-thread RAF must be cancelled and resources gone.
  await closeCameraAndWait("v017 close camera cleanup");
  const closeSnap = await currentSnapshot();
  assert.equal(closeSnap.visionRafs.active, 0, "no residual vision RAF after closing fallback main thread");
  assert.equal(closeSnap.tracks.some((g) => g.live), false, "no live track after close");
  assert.equal(closeSnap.workers.every((w) => w.terminated), true);

  const inputText = `V017 回退后文字仍可用 ${run}`;
  await submitText(inputText);
  const stats = await waitReplyForText(origin, inputText, "v017 text reply after fallback");
  const finalSnap = await currentSnapshot();
  assert.equal(finalSnap.errors.length, 0, "no page errors: " + JSON.stringify(finalSnap.errors));
  assert.equal(finalSnap.dialogs, 0);
  assert.equal(externalAttempts.slice(externalBaseline).length, 0,
    "vision external attempts must be 0: " + JSON.stringify(externalAttempts.slice(externalBaseline)));
  return {
    case: "v017", run, title: "silent Worker times out at ~5s, single main-thread fallback, old 6s ready ignored",
    clickAt, enable,
    worker: {
      id: worker.id, url: worker.url, createdAt: worker.createdAt, terminateAt: worker.terminateAt,
      timeoutWindowMs: Math.round(timeoutWindow * 10) / 10,
      settledWithinMs: Math.round((enable.settledAt - worker.createdAt) * 10) / 10,
    },
    fallbackToasts: fallback1, lateSnapshot: {
      at: lateSnap.now, workers: lateSnap.workers.length, cameraState: lateSnap.vision.cameraState,
      fallbackNotices: fallbackToasts(lateSnap).length, enableSettlements: lateSnap.cameraRequests[0]?.settlements,
    },
    closeSnapshot: { visionRafs: closeSnap.visionRafs, liveTracks: closeSnap.tracks.filter((g) => g.live).length },
    text: { input: inputText, providerCount: 1 },
    externalAttempts: externalAttempts.slice(externalBaseline),
    visionRequests: minimalVisionRequests(fetchInterceptions).filter((r) => r.method !== "OPTIONS"),
    pageErrors: finalSnap.errors, dialogs: finalSnap.dialogs,
    vision: finalSnap.vision && {
      cameraState: finalSnap.vision.cameraState, cameraMessage: finalSnap.vision.cameraMessage,
      lastError: finalSnap.vision.lastError || "", useWorker: finalSnap.vision.useWorker,
    },
    serverRequests: stats.vision_requests,
  };
}

async function runV018(run, server) {
  const { origin } = server;
  const branches = ["messageerror", "business_error", "cancel", "revoke"];
  const branch = branches[(run - 1) % branches.length];
  await postConfig(origin, { mode: "v018", fault: "missing_wasm_get", delay_first_get: true });
  await openPage(origin, `v018-${branch}-${run}`);
  await sleep(150);
  const externalBaseline = externalAttempts.length;
  await trustedClick("#v4-cam");
  await waitFor(async () => {
    const s = await currentSnapshot();
    return s.workers.length >= 1 && s.workers[0].active
      && s.cameraRequests.some((r) => r.kind === "enable") && s.vision?.cameraState === "requesting";
  }, `v018 ${branch} init in flight`, 4000);
  const inFlight = await currentSnapshot();
  const enableInFlight = inFlight.cameraRequests.find((r) => r.kind === "enable");
  assert.equal(enableInFlight.settled, false, "initialization is still pending before branch trigger");

  if (branch === "messageerror") {
    await evaluate("(() => { const w = window.__b008.workerObjects[0]; if (!w) return false; w.dispatchEvent(new MessageEvent('messageerror')); return true; })()");
  } else if (branch === "cancel") {
    await sleep(60);
    await trustedClick("#v4-cam");
  } else if (branch === "revoke") {
    await sleep(60);
    const revoked = await evaluate("(() => { const t = window.__b008.trackObjects[window.__b008.trackObjects.length - 1]; if (!t) return false; t.dispatchEvent(new Event('ended')); return true; })()");
    assert.equal(revoked, true, "real MediaStreamTrack ended event dispatched");
  } // business_error waits naturally for the delayed GET business error

  const expectedState = {
    messageerror: "error", business_error: "error", cancel: "off", revoke: "disconnected",
  }[branch];
  await waitFor(async () => {
    const s = await currentSnapshot();
    const req = s.cameraRequests.find((r) => r.kind === "enable");
    return !!(req && req.settled && s.vision && s.vision.cameraState === expectedState);
  }, `v018 ${branch} terminalState=${expectedState}`, 6000);
  await waitFor(async () => {
    const s = await currentSnapshot();
    const liveTracks = s.tracks.flatMap((g) => g.tracks).filter((t) => t.live);
    return s.workers.every((w) => w.terminated) && liveTracks.length === 0 && s.visionRafs.active === 0;
  }, `v018 ${branch} resource release`, 2500).catch(() => {});

  const requestsAtTerminal = modelRequestsCount();
  await sleep(220);
  const snap = await currentSnapshot();
  const enable = snap.cameraRequests.find((r) => r.kind === "enable");
  const disable = snap.cameraRequests.find((r) => r.kind === "disable");
  const worker = snap.workers[0];
  assert.equal(snap.cameraRequests.filter((r) => r.kind === "enable").length, 1, "one enable request");
  assert.ok(enable && enable.settled, "enable settled");
  assert.equal(enable.settlements, 1, "enable settled exactly once");
  assert.equal(enable.value, false, "init failure/cancel/revoke resolves camera request false");
  assert.equal(enable.error, null, "enable promise resolved rather than leaked rejection");
  if (branch === "cancel") {
    assert.equal(snap.cameraRequests.filter((r) => r.kind === "disable").length, 1, "one disable request");
    assert.equal(disable.settled, true);
    assert.equal(disable.settlements, 1);
    assert.equal(disable.value, true, "manual cancel disable resolves true");
  } else {
    assert.equal(snap.cameraRequests.filter((r) => r.kind === "disable").length, 0,
      "no extra disable request for " + branch);
  }
  assert.equal(snap.vision.cameraState, expectedState, "terminal camera state: " + JSON.stringify(snap.vision));
  assert.equal(snap.workers.length, 1, "exactly one Worker created for " + branch);
  assert.equal(worker.terminated, true, "Worker terminated");
  assert.equal(snap.workers.filter((w) => w.active).length, 0, "no active Worker remains");
  assert.ok(snap.tracks.length >= 1 && snap.tracks.length === 1, "camera acquired once: " + snap.tracks.length);
  const trackItems = snap.tracks.flatMap((g) => g.tracks);
  assert.ok(trackItems.length >= 1);
  assert.equal(trackItems.some((t) => t.live), false, "no live track after terminal");
  assert.equal(trackItems.every((t) => t.stopCalls >= 1 || t.readyState === "ended"), true,
    "all tracks stopped: " + JSON.stringify(trackItems));
  assert.equal(snap.visionRafs.active, 0, "no residual vision RAF");
  assert.equal(fallbackToasts(snap).length, 0, "no fallback notice for " + branch);
  assert.equal(snap.toasts.filter((t) => /回退主线程/.test(t.body || "")).length, 0, "no fallback toast");
  assert.equal(snap.errors.length, 0, "no page errors: " + JSON.stringify(snap.errors));
  assert.equal(snap.dialogs, 0);
  assert.equal(modelRequestsCount(), requestsAtTerminal, "no retry loop / new model requests after terminal");
  const localVisionRequests = minimalVisionRequests(fetchInterceptions);

  if (branch === "messageerror") {
    assert.ok(worker.messageerrors.length >= 1, "messageerror event observed on real Worker");
    const text = [snap.dom.deviceStatus, snap.dom.footNote,
      ...snap.toasts.map((t) => t.title + " " + t.body), snap.vision.lastError || ""].join(" | ");
    assert.match(text, /视觉模块未能启动|未能启动/,
      "messageerror terminal failure surfaced: " + text.slice(0, 500));
    assert.match(text, /视觉模块|继续|模型或网络/, "messageerror failure keeps text continuation: " + text);
  } else if (branch === "business_error") {
    const combined = [snap.dom.deviceStatus, snap.dom.footNote,
      ...snap.toasts.map((t) => t.title + " " + t.body), snap.vision.lastError || ""].join(" | ");
    assert.match(combined, /wasm\/vision_wasm_internal\.wasm|本地视觉|缺失/,
      "business error names the missing local asset: " + combined);
    assert.match(combined, /继续|文字对话/, "business error keeps manual text continuation: " + combined);
  } else if (branch === "cancel") {
    assert.equal(snap.dom.camChecked, false, "cancel leaves camera unchecked");
    assert.equal(snap.toasts.filter((t) => /视觉提示/.test(t.title)).length, 0,
      "manual cancel shows no error toast: " + JSON.stringify(snap.toasts));
  } else {
    assert.equal(snap.dom.camChecked, false, "revoke clears camera checkbox");
    assert.match(snap.dom.deviceStatus + " " + (snap.vision.cameraMessage || ""), /断开/,
      "revoke reason reflects disconnected camera: " + snap.dom.deviceStatus);
    assert.equal(snap.toasts.filter((t) => /视觉提示/.test(t.title)).length, 0,
      "device revoke shows no error toast: " + JSON.stringify(snap.toasts));
  }

  const inputText = `V018 ${branch} 初始化失败后文字可用 ${run}`;
  await submitText(inputText);
  const stats = await waitReplyForText(origin, inputText, `v018 ${branch} text reply`);
  const finalSnap = await currentSnapshot();
  assert.equal(finalSnap.errors.length, 0, "no page errors after text: " + JSON.stringify(finalSnap.errors));
  assert.equal(finalSnap.dom.inputDisabled, false);
  assert.equal(finalSnap.dom.sendDisabled, false);
  assert.equal(finalSnap.cameraRequests.find((r) => r.kind === "enable").settlements, 1);
  assert.equal(finalSnap.workers.length, 1);
  assert.equal(externalAttempts.slice(externalBaseline).length, 0,
    "no external attempts: " + JSON.stringify(externalAttempts.slice(externalBaseline)));
  const disableRequest = finalSnap.cameraRequests.find((r) => r.kind === "disable") || null;
  return {
    case: "v018", run, branch, title: "init in-flight branch " + branch,
    inFlight: {
      at: inFlight.now, workers: inFlight.workers.length, activeWorkers: inFlight.workers.filter((w) => w.active).length,
      enableSettled: enableInFlight.settled, cameraState: inFlight.vision?.cameraState,
    },
    enable, disable: disableRequest, expectedState,
    worker: {
      id: worker.id, url: worker.url, errors: worker.errors, messageerrors: worker.messageerrors,
      terminated: worker.terminated, terminateAt: worker.terminateAt,
    },
    tracks: snap.tracks, visionRafs: snap.visionRafs,
    vision: snap.vision && {
      cameraState: snap.vision.cameraState, cameraMessage: snap.vision.cameraMessage,
      lastError: snap.vision.lastError || "", useWorker: snap.vision.useWorker,
    },
    statusText: snap.dom.deviceStatus, footNote: snap.dom.footNote, toasts: snap.toasts,
    camChanges: snap.camChanges,
    modelRequestsAtTerminal: requestsAtTerminal, modelRequestsAfterWait: modelRequestsCount(),
    localVisionRequests,
    text: { input: inputText, providerCount: 1, inputDisabled: finalSnap.dom.inputDisabled },
    externalAttempts: externalAttempts.slice(externalBaseline),
    pageErrors: finalSnap.errors, dialogs: finalSnap.dialogs,
    serverRequests: stats.vision_requests,
  };
}

const V019_FAULTS = [
  { fault: "missing_wasm", missing: "wasm/vision_wasm_internal.wasm", workerCreated: false },
  { fault: "truncated", missing: "face_landmarker.task", workerCreated: true },
  { fault: "wrong_mime", missing: "face_landmarker.task", workerCreated: true },
  { fault: "redirect_get", missing: "vendor/vision_bundle.mjs", workerCreated: true },
  { fault: "redirect_head", missing: "vendor/vision_bundle.mjs", workerCreated: false },
];

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function runV019(run, server) {
  const { origin } = server;
  const evidence = [];
  for (const spec of V019_FAULTS) {
    const label = `v019-${spec.fault}-${run}`;
    await postConfig(origin, { mode: "v019", fault: spec.fault, delay_first_get: false });
    await openPage(origin, label);
    await sleep(150);
    const externalBaseline = externalAttempts.length;
    const baselineBlockedExternal = externalAttempts.slice(0, externalBaseline).map((item) => ({
      url: item.url, method: item.method, target: item.target, blocked: item.blocked,
    }));
    await trustedClick("#v4-cam");
    await waitFor(async () => {
      const s = await currentSnapshot();
      const req = s.cameraRequests.find((r) => r.kind === "enable");
      return !!(req && req.settled && s.vision
        && ["error", "denied", "no-device", "unsupported", "insecure-context"].includes(s.vision.cameraState));
    }, `${label} worker path failed settlement`, 10000);
    await sleep(180);
    const beforeMain = await currentSnapshot();
    const enable = beforeMain.cameraRequests.find((r) => r.kind === "enable");
    assert.ok(enable, label + ": enable request record");
    assert.equal(enable.settled, true);
    assert.equal(enable.settlements, 1, label + ": enable settled once");
    assert.equal(enable.value, false, label + ": vision failure resolves false");
    assert.equal(beforeMain.vision.cameraState, "error", label + ": camera error state");
    assert.equal(beforeMain.workers.filter((w) => w.active).length, 0, label + ": no active Worker");
    if (spec.workerCreated) {
      assert.equal(beforeMain.workers.length, 1, label + ": one Worker constructed");
      assert.equal(beforeMain.workers[0].terminated, true, label + ": Worker terminated");
    } else {
      assert.equal(beforeMain.workers.length, 0, label + ": page preflight stops before Worker");
    }
    assert.equal(beforeMain.tracks.some((g) => g.live), false, label + ": no live track");
    const trackItems = beforeMain.tracks.flatMap((g) => g.tracks);
    assert.ok(trackItems.length >= 1, label + ": camera acquire attempted once");
    assert.equal(trackItems.every((t) => t.stopCalls >= 1 || t.readyState === "ended"), true,
      label + ": camera track stopped");
    assert.equal(beforeMain.visionRafs.active, 0, label + ": no residual vision RAF");
    const statusText = beforeMain.dom.deviceStatus || "";
    const cameraToasts = beforeMain.toasts.filter((t) => ["视觉提示", "摄像头未能打开", "摄像头"].includes(t.title));
    const cameraToastText = cameraToasts.map((t) => t.title + " " + t.body).join(" | ");
    const combined = [statusText, beforeMain.dom.footNote, cameraToastText].join(" | ");
    const filePattern = new RegExp(escapeRegExp(spec.missing));
    assert.match(combined, filePattern, label + ": visible message names the real missing file: " + combined);
    assert.match(combined, /继续|文字对话/, label + ": message keeps manual continue path: " + combined);
    assert.equal(fallbackToasts(beforeMain).length, 0, label + ": no fallback notice for local asset failure");
    assert.equal(beforeMain.errors.length, 0, label + ": no page errors: " + JSON.stringify(beforeMain.errors));
    assert.equal(beforeMain.dialogs, 0);
    const externalAfterWorker = externalAttempts.slice(externalBaseline);
    assert.equal(externalAfterWorker.length, 0,
      label + ": worker/page path made 0 external attempts: " + JSON.stringify(externalAfterWorker));
    const requestsAtSettle = modelRequestsCount();
    await sleep(180);
    const stableSnap = await currentSnapshot();
    assert.equal(modelRequestsCount(), requestsAtSettle, label + ": no retry loop on worker path");
    assert.equal(stableSnap.workers.length, beforeMain.workers.length, label + ": Worker count stable");
    assert.equal(stableSnap.cameraRequests.find((r) => r.kind === "enable").settlements, 1);
    assert.equal(stableSnap.vision.cameraState, "error");

    // Main-thread path: the production main-thread runtime is invoked directly
    // with the same local-only config in this real page/browser; every fault
    // must be rejected by its local preflight before any module/model load.
    const mainResult = await evaluate(`(async () => {
      const runtime = await import('/vision/runtime/index.js');
      const assets = await import('/vision/runtime/local-assets.js');
      const paths = assets.localAssetPaths();
      const video = document.createElement('video');
      let error = null, stop = null;
      try {
        stop = await runtime.startVision(video, () => {}, {
          useWorker: false, localOnly: true, umdUrlRemote: null,
          moduleUrl: paths.moduleUrl, umdUrlLocal: paths.umdUrlLocal,
          wasmRoot: paths.wasmRoot, modelUrl: paths.modelUrl,
          initTimeoutMs: 2000, calibrateMs: 0, statsIntervalMs: 100000,
          now: () => performance.now(),
        });
      } catch (caught) {
        error = {
          name: String(caught && caught.name || ''),
          code: String(caught && caught.code || ''),
          message: String(caught && caught.message || caught),
          missingFiles: Array.isArray(caught && caught.missingFiles) ? caught.missingFiles.slice() : [],
        };
      }
      return { error, hadStop: typeof stop === 'function' };
    })()`);
    assert.ok(mainResult.error, label + ": main-thread preflight must reject local fault");
    assert.equal(mainResult.error.code, "VISION_LOCAL_ASSET_MISSING", label + ": main error code");
    assert.equal(mainResult.error.name, "VisionModelMissingError", label + ": main error name");
    assert.ok(mainResult.error.missingFiles.includes(spec.missing),
      label + ": main missingFiles include real name: " + JSON.stringify(mainResult.error));
    assert.match(mainResult.error.message, filePattern, label + ": main message names missing file");
    assert.match(mainResult.error.message, /继续文字对话/, label + ": main message has manual continue");
    assert.equal(mainResult.hadStop, false, label + ": failed main preflight never returns a stop function");
    assert.equal(externalAttempts.slice(externalBaseline).length, 0,
      label + ": main-thread path made 0 external attempts");
    const afterMain = await currentSnapshot();
    assert.equal(afterMain.errors.length, 0, label + ": no page errors after main path: " + JSON.stringify(afterMain.errors));

    const inputText = `V019 缺件后仍可发送文字 ${spec.fault} ${run}`;
    await submitText(inputText);
    const stats = await waitReplyForText(origin, inputText, `${label} text reply`);
    const finalSnap = await currentSnapshot();
    assert.equal(finalSnap.errors.length, 0, label + ": no page errors after text");
    assert.equal(finalSnap.dialogs, 0);
    assert.equal(finalSnap.dom.inputDisabled, false);
    assert.equal(finalSnap.dom.sendDisabled, false);
    assert.equal(finalSnap.dom.stateText === "已结束", false);
    assert.equal(externalAttempts.slice(externalBaseline).length, 0, label + ": still 0 external attempts");
    const localVisionRequests = minimalVisionRequests(fetchInterceptions).filter((r) => r.method !== "OPTIONS");
    evidence.push({
      fault: spec.fault, missing: spec.missing, workerCreated: spec.workerCreated,
      workerPath: {
        cameraRequest: enable, cameraState: beforeMain.vision.cameraState,
        statusText, footNote: beforeMain.dom.footNote, cameraToastText,
        toasts: beforeMain.toasts,
        workers: beforeMain.workers.map((w) => ({
          id: w.id, url: w.url, terminated: w.terminated, terminateAt: w.terminateAt,
          errors: w.errors, messageerrors: w.messageerrors,
        })),
        tracks: beforeMain.tracks, visionRafs: beforeMain.visionRafs,
        vision: beforeMain.vision && {
          cameraState: beforeMain.vision.cameraState, cameraMessage: beforeMain.vision.cameraMessage,
          lastError: beforeMain.vision.lastError || "", useWorker: beforeMain.vision.useWorker,
        },
        modelRequestsAtSettle: requestsAtSettle,
        serverRequests: stats.vision_requests,
      },
      mainPath: { ...mainResult, externalAttempts: externalAttempts.slice(externalBaseline) },
      text: { input: inputText, providerCount: 1, inputDisabled: finalSnap.dom.inputDisabled },
      pageErrors: finalSnap.errors,
      externalBlockedBeforeClick: baselineBlockedExternal,
      externalAttempts: externalAttempts.slice(externalBaseline),
      externalAttemptsAllowed: externalAttempts.filter((item) => !item.blocked).length,
      network: {
        visionRequests: localVisionRequests,
        requestSummary: minimalRequests().filter((r) => r.url.includes("/vision/")),
      },
    });
  }
  return {
    case: "v019", run,
    title: "local-only missing wasm / truncated model / wrong MIME / external redirect on Worker and main paths",
    faults: evidence,
  };
}

const runners = { v017: runV017, v018: runV018, v019: runV019 };

const profile = await mkdtemp(join(await realpath(tmpdir()), "psyche-b010-browser-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check",
  "--disable-background-networking", "--disable-component-update", "--disable-sync",
  "--disable-extensions", "--disable-background-timer-throttling",
  "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
  "--autoplay-policy=document-user-activation-required",
  "--window-size=1600,900", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { windowsHide: true, stdio: "ignore" });

const results = [];
let fatal = null;
try {
  const debugPort = await waitFor(async () => {
    try {
      return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0];
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }, "DevTools", 15000);
  const targets = await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json();
  cdp = await openCdp(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  evaluate = async (expression, userGesture = false) => {
    const reply = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
    if (reply.exceptionDetails) {
      throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
    }
    return reply.result.value;
  };
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await enableTarget(undefined);
  cdp.on("Target.attachedToTarget", async ({ sessionId, targetInfo }) => {
    attachedTargets.set(sessionId, targetInfo);
    try {
      await enableTarget(sessionId);
    } finally {
      try { await cdp.call("Runtime.runIfWaitingForDebugger", {}, sessionId); } catch (error) { /* ignore */ }
    }
  });
  cdp.on("Target.detachedFromTarget", ({ sessionId }) => {
    attachedTargets.delete(sessionId);
  });
  await cdp.call("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: "(" + observePage + ")()" });
  for (const name of cases) {
    const server = await startServer(name);
    const runs = runsFor(name);
    try {
      for (let run = 1; run <= runs; run += 1) {
        try {
          const evidence = await runners[name](run, server);
          results.push({ case: name, run, ok: true, evidence });
          console.log(`${name} run ${run}/${runs}: ok`);
        } catch (error) {
          let debug = null;
          try { debug = await currentSnapshot(); } catch (debugError) { debug = String(debugError); }
          results.push({
            case: name, run, ok: false, error: String(error && error.stack || error),
            debug,
            network: {
              externalAttempts: externalAttempts.slice(),
              requests: minimalRequests(),
              interceptions: minimalVisionRequests(fetchInterceptions),
            },
          });
          console.log(`${name} run ${run}/${runs}: FAIL ${error.message}`);
        }
      }
    } finally {
      await stopServer(server.server, server.serverTmp);
    }
  }
} catch (error) {
  fatal = String(error && error.stack || error);
} finally {
  try { cdp?.close(); } catch (error) { /* ignore */ }
  try { browser.kill(); } catch (error) { /* ignore */ }
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
const failed = results.filter((r) => !r.ok);
const summary = {
  generatedAt: new Date().toISOString(),
  cases, runs: Object.fromEntries(cases.map((name) => [name, runsFor(name)])),
  total: results.length, passed: results.length - failed.length, failed: failed.length,
  fatal, results,
};
if (args.out) await writeFile(args.out, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({
  total: summary.total, passed: summary.passed, failed: summary.failed, fatal: summary.fatal,
  byCase: Object.fromEntries(cases.map((name) => [name, {
    total: results.filter((r) => r.case === name).length,
    passed: results.filter((r) => r.case === name && r.ok).length,
  }])),
}));
const expectedTotal = cases.reduce((sum, name) => sum + runsFor(name), 0);
if (fatal || failed.length || results.length !== expectedTotal) process.exit(1);
