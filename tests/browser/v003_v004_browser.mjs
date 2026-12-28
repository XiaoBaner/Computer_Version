// V003/V004 real-browser checks: production v4 page in headless Chrome via CDP.
// Real Flask app + WebSocket transport + production page/runtime/Worker are used.
// The vision local package is a fixture: HEAD succeeds and GET fails (V004), or
// the classic Worker script itself GET-fails after Worker creation (V003).
// Every network request (page target and attached Worker targets) goes through
// CDP Fetch interception: local same-origin requests are continued, any external
// attempt is recorded and blocked before leaving the browser.
//
// Usage: node tests/browser/v003_v004_browser.mjs [--case=v003|v004|both]
//          [--runs=10] [--root=<dir>] [--out=<file>] [--chrome=<path>]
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
const runs = Number(args.runs || 10);
const which = args.case || "both";
const cases = which === "both" ? ["v003", "v004"] : [which];
const root = resolve(args.root || join(here, "..", ".."));
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "v003_v004_server.py")), "缺少 v003_v004_server.py");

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
    workers: [], workerSeq: 0,
    tracks: [], trackSeq: 0,
    cameraRequests: [],
    camChanges: [],
    toasts: [],
    errors: [], dialogs: 0,
    stateChanges: [],
    autoCloseOnError: false,
  };

  // Record toast calls from production live.mjs (window.__psycheToast is set
  // by app.js; keep the implementation and wrap calls for evidence).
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

  const OrigWS = window.WebSocket;
  if (OrigWS) {
    window.WebSocket = class extends OrigWS {
      constructor(...urlArgs) {
        super(...urlArgs);
        R.ws.sockets += 1;
        this.addEventListener("message", ({ data }) => {
          try { R.ws.messages.push({ at: performance.now(), ...JSON.parse(data) }); } catch (error) { /* ignore */ }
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
        this.__b008rec = rec;
        // Registered before index.js attaches its own listener so an immediate
        // close on native Worker error happens synchronously in this event.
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
        }
        R.tracks.push(rec);
        return stream;
      };
    }
  } catch (error) { /* ignore */ }

  // Capture the promise returned by devices.mjs enableCamera from the real
  // checkbox change listener. The disable path returns a boolean and is not
  // captured; its timestamp comes from camChanges below.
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
            rec.settled = true;
            rec.settlements += 1;
            rec.settledAt = performance.now();
            rec.value = value === undefined ? null : value;
          }, (error) => {
            rec.settled = true;
            rec.settlements += 1;
            rec.settledAt = performance.now();
            rec.error = String(error && error.name || "") + ": " + String(error && error.message || error);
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
let serverStats = [];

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
      vision: tel ? tel.vision : null,
      visionEvents: tel ? tel.events.filter((e) => e.source === "vision").slice(-40) : [],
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
      },
    };
  })()`);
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

async function startServer(mode) {
  const serverTmp = await mkdtemp(join(root, ".psyche-b008-srv-"));
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "v003_v004_server.py"), mode], {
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

function messages(snapshot, type, predicate = () => true) {
  return snapshot.ws_messages.filter((m) => m.type === type && predicate(m));
}
function sent(snapshot, type, predicate = () => true) {
  return snapshot.ws_sent.filter((m) => m.type === type && predicate(m));
}

function minimalVisionRequests(list) {
  return list.filter((item) => item.url.startsWith(activeOrigin + "/vision/") || item.url.startsWith("/vision/"))
    .map((item) => ({
      url: item.url.replace(activeOrigin, ""), method: item.method,
      resourceType: item.resourceType, target: item.target, blocked: item.blocked,
    }));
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

async function runV003(run) {
  const { server, serverTmp, origin } = await startServer("v003");
  try {
    await openPage(origin, "v003");
    await evaluate("window.__b008.autoCloseOnError = true");
    await trustedClick("#v4-cam");
    // Native Worker script error fires; the page hook immediately closes the
    // camera (unchecks #camera) inside the same error event.
    await waitFor(async () => {
      const s = await currentSnapshot();
      return s.camChanges.some((c) => c.checked === false)
        || (s.cameraRequests[0] && s.cameraRequests[0].settled);
    }, "v003 native error + immediate close", 10000);
    let snap = await currentSnapshot();
    let close = snap.camChanges.find((c) => c.checked === false) || null;
    assert.ok(close, "camera close change recorded: " + JSON.stringify(snap.camChanges));
    const closeAt = close.at;

    // Request must settle exactly once and all resources must be gone within
    // 250 ms of closing.
    try {
      await waitFor(async () => {
        const s = await currentSnapshot();
        const req = s.cameraRequests[0];
        const liveTracks = s.tracks.flatMap((g) => g.tracks).filter((t) => t.live);
        const activeWorkers = s.workers.filter((w) => w.active);
        return !!(req && req.settled && liveTracks.length === 0 && activeWorkers.length === 0);
      }, "v003 cleanup within 250ms", 250);
    } catch (error) {
      const s = await currentSnapshot();
      assert.fail("V003 cleanup within 250ms failed: " + JSON.stringify({
        cameraRequests: s.cameraRequests, camChanges: s.camChanges,
        workers: s.workers.map((w) => ({ id: w.id, url: w.url, errors: w.errors, terminated: w.terminated, terminateAt: w.terminateAt })),
        tracks: s.tracks, vision: s.vision && { cameraState: s.vision.cameraState, cameraMessage: s.vision.cameraMessage },
        dom: s.dom,
      }));
    }
    await sleep(120);
    snap = await currentSnapshot();
    const enables = snap.cameraRequests.filter((r) => r.kind === "enable");
    const disables = snap.cameraRequests.filter((r) => r.kind === "disable");
    assert.equal(enables.length, 1, "one enableCamera request: " + JSON.stringify(snap.cameraRequests));
    assert.equal(disables.length, 1, "one disableCamera request: " + JSON.stringify(snap.cameraRequests));
    const req = enables[0];
    assert.equal(req.settled, true, "enable request settled");
    assert.equal(req.settlements, 1, "enable request settled once");
    assert.equal(req.value, false, "manual cancel resolves false: " + JSON.stringify(req));
    assert.equal(disables[0].settled, true, "disable promise settled");
    assert.equal(snap.workers.length, 1, "one Worker created");
    const worker = snap.workers[0];
    assert.ok(worker.errors.length >= 1, "native Worker error observed: " + JSON.stringify(worker));
    assert.equal(worker.terminated, true, "Worker terminated after cancel");
    const trackItems = snap.tracks.flatMap((g) => g.tracks);
    assert.ok(trackItems.length >= 1, "camera track acquired");
    assert.equal(trackItems.some((t) => t.live), false, "no live track after close: " + JSON.stringify(trackItems));
    assert.equal(trackItems.every((t) => t.readyState === "ended" || t.stopAt !== null), true, "track stopped");
    const stopAt = Math.max(...trackItems.map((t) => t.stopAt || Infinity));
    const cleanupLatencyMs = Math.max(req.settledAt || Infinity, worker.terminateAt || Infinity, stopAt) - closeAt;
    assert.ok(Number.isFinite(cleanupLatencyMs) && cleanupLatencyMs >= 0 && cleanupLatencyMs <= 250,
      "cleanup latency <= 250ms: " + cleanupLatencyMs);
    const cameraToasts = snap.toasts.filter((t) => ["视觉提示", "摄像头未能打开", "摄像头"].includes(t.title));
    assert.equal(cameraToasts.length, 0,
      "manual cancel after native error shows no error toast / no duplicate: " + JSON.stringify(snap.toasts));
    assert.equal(snap.dom.inputDisabled, false, "input stays readable/usable");
    assert.equal(snap.dom.sendDisabled, false, "send stays usable");
    assert.equal(snap.dom.camChecked, false, "camera checkbox off");

    // Text dialogue still works after camera cleanup.
    const inputText = "关闭摄像头后仍可输入。";
    await submitText(inputText);
    await waitFor(async () => {
      const s = await currentSnapshot();
      const texts = s.ws_messages.filter((m) => m.type === "reply.text" && m.text === "我在听。");
      const ready = s.ws_messages.some((m) => m.type === "turn.state" && m.state === "ready"
        && s.ws_messages.some((t) => t.type === "reply.text" && t.text === "我在听。" && t.turn_id === m.turn_id));
      return texts.length > 0 && ready && s.dom.flowText.includes("我在听。");
    }, "v003 text reply after camera close", 12000);
    const stats = await getStats(origin);
    assert.equal(stats.provider.some((p) => p.text === inputText), true, "user text reached server provider once");
    assert.equal(stats.provider.filter((p) => p.text === inputText).length, 1, "user text accepted exactly once");
    snap = await currentSnapshot();
    assert.equal(snap.errors.length, 0, "no page errors: " + JSON.stringify(snap.errors));
    assert.equal(snap.dialogs, 0, "no blocking dialogs");
    assert.equal(snap.dom.stateText === "已结束", false, "session not ended");
    const visionRequests = minimalVisionRequests(fetchInterceptions);
    assert.equal(visionRequests.some((r) => /^\/vision\/runtime\/worker\.classic\.js(\?|$)/.test(r.url) && r.method === "GET"), true,
      "browser attempted local worker script GET: " + JSON.stringify(visionRequests));
    serverStats.push(stats);
    return {
      case: "v003", run,
      title: "Worker native error + immediate camera close",
      worker: { id: worker.id, url: worker.url, errors: worker.errors, terminated: worker.terminated,
        terminateAt: worker.terminateAt, autoCloseAt: worker.autoCloseAt },
      cameraRequest: req, camChanges: snap.camChanges,
      closeAt, cleanupLatencyMs: Math.round(cleanupLatencyMs * 10) / 10,
      tracks: snap.tracks, toasts: snap.toasts, cameraToasts,
      pageErrors: snap.errors, dialogs: snap.dialogs,
      vision: snap.vision && { cameraState: snap.vision.cameraState, cameraMessage: snap.vision.cameraMessage,
        lastError: snap.vision.lastError || "", useWorker: snap.vision.useWorker },
      visionRequests: visionRequests.filter((r) => r.method !== "OPTIONS"),
      textAfterClose: { input: inputText, reply: "我在听。", providerCount: 1, inputDisabled: false, flow: snap.dom.flowText },
      externalAttempts: externalAttempts.slice(),
    };
  } finally {
    await stopServer(server, serverTmp);
  }
}

async function runV004(run) {
  const { server, serverTmp, origin } = await startServer("v004");
  try {
    await openPage(origin, "v004");
    await sleep(120);
    const externalBaseline = externalAttempts.length;
    const baselineExternalUrls = externalAttempts.map((item) => item.url);
    await trustedClick("#v4-cam");
    await waitFor(async () => {
      const s = await currentSnapshot();
      const req = s.cameraRequests[0];
      return !!(req && req.settled && s.vision
        && ["error", "denied", "no-device", "unsupported", "insecure-context"].includes(s.vision.cameraState));
    }, "v004 local package failure settled", 12000);
    await sleep(350);
    let snap = await currentSnapshot();
    const enables = snap.cameraRequests.filter((r) => r.kind === "enable");
    assert.equal(enables.length, 1, "single enableCamera request: " + JSON.stringify(snap.cameraRequests));
    const req = enables[0];
    assert.equal(req.settled, true, "camera request settled");
    assert.equal(req.settlements, 1, "request settled once");
    assert.equal(req.value, false, "vision startup failure returns false: " + JSON.stringify(req));
    assert.equal(snap.vision.cameraState, "error", "camera error state: " + JSON.stringify(snap.vision));
    assert.equal(snap.workers.filter((w) => w.active).length, 0, "no active Worker remains");
    assert.equal(snap.workers.every((w) => w.terminated), true, "every Worker terminated: " + JSON.stringify(snap.workers));
    assert.equal(snap.tracks.some((g) => g.live), false, "no live track remains");
    const visionExternal = externalAttempts.slice(externalBaseline);
    assert.equal(visionExternal.length, 0,
      "vision external attempts must be 0: " + JSON.stringify(visionExternal)
      + " | page baseline external=" + externalBaseline);

    const statusText = snap.dom.deviceStatus || "";
    const cameraToasts = snap.toasts.filter((t) => ["视觉提示", "摄像头未能打开", "摄像头"].includes(t.title));
    const cameraToastText = cameraToasts.map((t) => t.title + " " + t.body).join(" | ");
    const combined = [statusText, snap.dom.footNote, cameraToastText].join(" | ");
    assert.match(statusText, /vision_bundle\.(mjs|js)|本地视觉|缺失|缺件/,
      "visible device status lists missing local vision package: " + statusText + " | toasts=" + JSON.stringify(snap.toasts));
    assert.match(combined, /继续|文字对话/,
      "missing package message keeps a manual continue path: " + combined);
    assert.match(cameraToastText, /vision_bundle\.(mjs|js)|face_landmarker|wasm|本地视觉/,
      "camera failure toast names the missing local package: " + cameraToastText);
    assert.equal(cameraToasts.some((t) => /Worker 初始化失败|回退主线程|Worker 脚本错误/.test(t.body)), false,
      "no failed worker fallback error spam: " + JSON.stringify(cameraToasts));
    assert.equal(cameraToasts.length >= 1, true, "camera failure toast visible");
    assert.equal(snap.dom.inputDisabled, false, "text input not blocked");
    assert.equal(snap.dom.sendDisabled, false, "send button not blocked");

    const inputText = "视觉缺包时仍可继续文字对话。";
    await submitText(inputText);
    await waitFor(async () => {
      const s = await currentSnapshot();
      const texts = s.ws_messages.filter((m) => m.type === "reply.text" && m.text === "我在听。");
      const ready = s.ws_messages.some((m) => m.type === "turn.state" && m.state === "ready"
        && s.ws_messages.some((t) => t.type === "reply.text" && t.text === "我在听。" && t.turn_id === m.turn_id));
      return texts.length > 0 && ready && s.dom.flowText.includes("我在听。");
    }, "v004 text reply while vision package missing", 12000);
    const stats = await getStats(origin);
    assert.equal(stats.provider.filter((p) => p.text === inputText).length, 1, "user text accepted exactly once");
    snap = await currentSnapshot();
    assert.equal(snap.errors.length, 0, "no page errors: " + JSON.stringify(snap.errors));
    assert.equal(snap.dialogs, 0, "no blocking dialogs");
    assert.equal(externalAttempts.slice(externalBaseline).length, 0, "no new external attempts after text turn");

    const localVisionRequests = minimalVisionRequests(fetchInterceptions);
    const localModelsGet = minimalVisionRequests(fetchInterceptions)
      .filter((r) => r.url.startsWith("/vision/runtime/models/") && r.method === "GET");
    assert.ok(localModelsGet.length >= 1, "browser attempted local model GET: " + JSON.stringify(localVisionRequests));
    serverStats.push(stats);
    return {
      case: "v004", run,
      title: "HEAD succeeds, local GET fails: local-only, missing list, text continues",
      cameraRequest: req,
      statusText, footNote: snap.dom.footNote,
      toasts: snap.toasts, cameraToastText,
      workerResult: snap.workers.map((w) => ({
        id: w.id, url: w.url, errors: w.errors, messageerrors: w.messageerrors,
        terminated: w.terminated, terminateAt: w.terminateAt,
      })),
      tracks: snap.tracks,
      pageErrors: snap.errors, dialogs: snap.dialogs,
      vision: snap.vision && { cameraState: snap.vision.cameraState, cameraMessage: snap.vision.cameraMessage,
        lastError: snap.vision.lastError || "", useWorker: snap.vision.useWorker, fps: snap.vision.fps },
      externalAttempts: externalAttempts.slice(),
      externalAttemptCount: externalAttempts.length,
      externalBeforeCamera: baselineExternalUrls,
      visionExternalAttempts: visionExternal,
      visionExternalAttemptCount: visionExternal.length,
      localVisionRequests,
      localModelsGet,
      requestSummary: minimalRequests().filter((r) => r.url.includes("/vision/")),
      visionRequestsServer: stats.vision_requests,
      textAfterFailure: { input: inputText, reply: "我在听。", providerCount: 1, inputDisabled: false, flow: snap.dom.flowText },
    };
  } finally {
    await stopServer(server, serverTmp);
  }
}

const runners = { v003: runV003, v004: runV004 };

const profile = await mkdtemp(join(await realpath(tmpdir()), "psyche-b008-browser-"));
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
    for (let run = 1; run <= runs; run += 1) {
      try {
        const evidence = await runners[name](run);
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
  cases, runs, total: results.length, passed: results.length - failed.length, failed: failed.length,
  fatal, results,
};
if (args.out) await writeFile(args.out, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({ total: summary.total, passed: summary.passed, failed: summary.failed, fatal: summary.fatal }));
if (fatal || failed.length || results.length !== cases.length * runs) process.exit(1);
