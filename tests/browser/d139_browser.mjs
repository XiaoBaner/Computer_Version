// D139 real-browser check: production v4 page in headless Chrome via CDP.
// Real Flask app + WebSocket transport + memory store; only the dialogue model
// and TTS model are deterministic fixtures.  Covers archive panel states,
// cancel/confirm close-archive flow, failed PATCH readback, and isolation of
// the independent preference.
//
// Usage: node tests/browser/d139_browser.mjs [--runs=2] [--root=<dir>]
//          [--out=<file>] [--out-dir=<dir>] [--chrome=<path>]
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const runs = Number(args.runs || 2);
const root = resolve(args.root || join(here, "..", ".."));
const outDir = args["out-dir"] ? resolve(args["out-dir"]) : null;
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const REQUIRED_NOTICE = "关闭将删除本账号全部对话归档，无法恢复。已保存的独立偏好和本地回信不受影响。";
const CLOSED_TEXT = "已关闭归档，本账号全部对话归档已删除。已保存的独立偏好和本地回信不受影响。";
const FAILED_TEXT = "关闭未完成，归档尚未删除。请核对后重试。";
const UNAVAILABLE_TEXT = "暂不可用，可重试。";

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(here, "d139_server.py")), "缺少 d139_server.py");

async function waitFor(check, label, timeout = 20000) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    last = await check();
    if (last) return last;
    await sleep(30);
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
      for (const fn of listeners.get(packet.method) || []) fn(packet.params);
    }
  });
  return {
    call(method, params = {}) {
      return new Promise((resolveCall, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("DevTools request timed out: " + method));
        }, 15000);
        pending.set(id, ({ result, error }) => {
          clearTimeout(timer);
          pending.delete(id);
          if (error) reject(new Error(error.message));
          else resolveCall(result);
        });
        ws.send(JSON.stringify({ id, method, params }));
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
  const R = window.__d139 = {
    messages: [], sent: [], fetches: [], errors: [], dialogs: 0, sockets: 0,
  };
  const Original = window.WebSocket;
  window.WebSocket = class extends Original {
    constructor(...params) {
      super(...params);
      R.sockets += 1;
      this.addEventListener("message", ({ data }) => {
        try { R.messages.push({ at: performance.now(), ...JSON.parse(data) }); } catch (error) { /* ignore */ }
      });
    }
    send(payload) {
      try { R.sent.push({ at: performance.now(), ...JSON.parse(payload) }); } catch (error) { /* ignore */ }
      return super.send(payload);
    }
  };
  const originalFetch = window.fetch.bind(window);
  window.fetch = async (...params) => {
    const target = params[0];
    const init = params[1] || {};
    const method = String(init.method || (target && target.method) || "GET").toUpperCase();
    const url = typeof target === "string" ? target : (target && target.url) || "";
    const rec = { method, url, at: performance.now() };
    R.fetches.push(rec);
    try {
      const response = await originalFetch(...params);
      rec.status = response.status;
      return response;
    } catch (error) {
      rec.error = String(error);
      throw error;
    }
  };
  window.alert = () => { R.dialogs += 1; };
  window.confirm = () => { R.dialogs += 1; return false; };
  window.prompt = () => { R.dialogs += 1; return null; };
  window.addEventListener("error", (event) => { R.errors.push(String(event.message || event.error || event)); });
  window.addEventListener("unhandledrejection", (event) => { R.errors.push("rejection: " + String(event.reason)); });
}

let cdp;
let currentFrames = [];
let screencastDir = null;

async function saveFrame(data) {
  if (!screencastDir) return;
  currentFrames.push(data);
}

async function flushFrames(run) {
  if (!screencastDir || !currentFrames.length) return 0;
  const dir = join(screencastDir, `run${run}`);
  await mkdir(dir, { recursive: true });
  const limit = Math.min(currentFrames.length, 80);
  const step = Math.max(1, Math.floor(currentFrames.length / limit));
  const chosen = [];
  for (let index = 0; index < currentFrames.length && chosen.length < limit; index += step) {
    chosen.push(currentFrames[index]);
  }
  for (let index = 0; index < chosen.length; index += 1) {
    const name = `frame-${String(index).padStart(3, "0")}.jpg`;
    await writeFile(join(dir, name), Buffer.from(chosen[index], "base64"));
  }
  currentFrames = [];
  return chosen.length;
}

async function evaluate(expression, userGesture = false) {
  const reply = await cdp.call("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true, userGesture,
  });
  if (reply.exceptionDetails) {
    throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
  }
  return reply.result.value;
}

async function trustedClick(selector) {
  const wasDialog = await evaluate(`(() => {
    const dialog = document.getElementById('scenery-choice');
    if (!dialog || !dialog.open) return false;
    const keep = dialog.querySelector('.keep-room');
    if (keep) keep.click(); else dialog.close();
    return true;
  })()`);
  if (wasDialog) await sleep(180);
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
  assert.ok(rect && rect.w > 0 && rect.h > 0 && !rect.disabled, "clickable element: " + selector + " " + JSON.stringify(rect));
  assert.equal(rect.hitInside, true, "element is topmost hit target for " + selector + ": " + JSON.stringify(rect));
  const x = Math.round(rect.x), y = Math.round(rect.y);
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 });
  await sleep(50);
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

async function startServer() {
  const serverTmp = await mkdtemp(join(root, ".psyche-b023-srv-"));
  const child = spawn(python, ["-X", "utf8", join(here, "d139_server.py")], {
    cwd: root, env: { ...process.env, PSYCHE_B014_TMP: serverTmp },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const port = await new Promise((resolvePort, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("server start timed out: " + stderr)), 15000);
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const match = buffer.match(/PORT (\d+)/);
      if (match) { clearTimeout(timer); resolvePort(Number(match[1])); }
    });
    child.on("exit", (code) => { clearTimeout(timer); reject(new Error("server exited " + code + ": " + stderr)); });
  });
  return { child, serverTmp, origin: "http://127.0.0.1:" + port };
}

async function stopServer(server) {
  try { server.child.kill(); } catch (error) { /* ignore */ }
  await sleep(120);
  await rm(server.serverTmp, { recursive: true, force: true }).catch(() => {});
}

async function getStats(origin) {
  const response = await fetch(origin + "/__test/stats");
  assert.equal(response.status, 200);
  return response.json();
}

async function getState() {
  const state = await evaluate("fetch('/__test/state').then((r) => r.json())");
  assert.equal(state && state.error, undefined, "state endpoint: " + JSON.stringify(state));
  return state;
}

async function setFault(query) {
  return evaluate(`fetch('/__test/fault?${query}').then((r) => r.json())`);
}

async function archiveFetches() {
  return evaluate(`window.__d139.fetches
    .filter((f) => String(f.url).startsWith('/api/archives'))
    .map((f) => ({ method: f.method, url: f.url, status: f.status ?? null }))`);
}

async function dismissSceneryDialog() {
  const deadline = performance.now() + 2000;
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
    await sleep(40);
  }
  if (dismissed) {
    await waitFor(() => evaluate("(() => { const d = document.getElementById('scenery-choice'); return !d || !d.open; })()"),
      "scenery dialog closed", 3000);
  }
}

async function waitGreeting(label) {
  await waitFor(() => evaluate(`(() => {
    const R = window.__d139;
    if (!R) return false;
    const ready = R.messages.some((m) => m.type === 'turn.state' && m.state === 'ready');
    const shown = R.sent.filter((m) => m.type === 'reply.playback' && m.state === 'shown').length >= 2;
    return ready && shown;
  })()`), label);
  await waitFor(() => evaluate("!!document.getElementById('v4-input') && !document.getElementById('v4-input').disabled"),
    label + ": dock ready");
}

async function openPage(origin, label) {
  await cdp.call("Page.navigate", { url: origin + "/" });
  await waitFor(() => evaluate("!!(window.__d139 && document.getElementById('flow-prev'))"), label + ": page shell");
  await dismissSceneryDialog();
  await waitGreeting(label + ": greeting complete");
}

async function snapshotUi() {
  return evaluate(`(() => {
    const win = document.getElementById('profile-window');
    const panel = win && win.querySelector('#archive-panel');
    const rows = win ? [...win.querySelectorAll('#archive-list li[data-session-id]')] : [];
    const statusEl = win && win.querySelector('#archive-status');
    const consentEl = win && win.querySelector('#archive-consent-text');
    const stateEl = win && win.querySelector('#archive-state-text');
    const unavail = win && win.querySelector('#archive-unavailable');
    const dialog = win && win.querySelector('#archive-close-question');
    const toggle = win && win.querySelector('#archive-consent-toggle');
    const closeOpen = win && win.querySelector('#archive-close-open');
    const memories = win ? [...win.querySelectorAll('#memories li input')].map((i) => i.value) : [];
    const active = document.activeElement;
    return {
      profileOpen: !!(win && !win.hidden),
      hasPanel: !!panel,
      consentText: consentEl ? consentEl.textContent : '',
      stateText: stateEl ? stateEl.textContent : '',
      statusText: statusEl ? statusEl.textContent : '',
      unavailable: !!(unavail && !unavail.hidden),
      unavailableText: unavail ? unavail.textContent : '',
      toggleDisabled: toggle ? !!toggle.disabled : null,
      toggleText: toggle ? toggle.textContent : '',
      closeOpenDisabled: closeOpen ? !!closeOpen.disabled : null,
      dialogOpen: !!(dialog && !dialog.hidden),
      dialogRole: dialog ? dialog.getAttribute('role') : null,
      dialogNotice: dialog ? ((dialog.querySelector('#archive-close-notice') || {}).textContent || '') : '',
      cancelText: dialog ? ((dialog.querySelector('#archive-close-cancel') || {}).textContent || '') : '',
      submitText: dialog ? ((dialog.querySelector('#archive-close-submit') || {}).textContent || '') : '',
      dialogInViewport: dialog ? (() => {
        const r = dialog.getBoundingClientRect();
        return r.width > 0 && r.top >= 0 && r.bottom <= innerHeight;
      })() : false,
      rows: rows.map((r) => r.dataset.sessionId),
      rowTexts: rows.map((r) => r.innerText),
      memories,
      activeId: active ? active.id : null,
      panelText: panel ? panel.innerText : '',
      winText: win ? win.innerText : '',
    };
  })()`);
}

async function waitTurnReady(label, timeout = 12000) {
  await waitFor(() => evaluate(`(() => {
    const R = window.__d139;
    const starts = R.messages.filter((m) => m.type === 'turn.state' && m.state === 'preparing');
    const last = starts[starts.length - 1];
    return !last || R.messages.some((m) => m.type === 'turn.state' && m.turn_id === last.turn_id && m.state === 'ready');
  })()`), label, timeout);
}

async function runOnce(server, run) {
  const origin = server.origin;
  await cdp.call("Network.clearBrowserCookies");
  await openPage(origin, `run ${run}`);
  let initialFault = null;

  if (run === 1) {
    await setFault("archives=1");
    await trustedClick("#menu-profile");
    await waitFor(() => evaluate(`(() => {
      const win = document.getElementById('profile-window');
      const panel = win && win.querySelector('#archive-panel');
      const u = win && win.querySelector('#archive-unavailable');
      return !!(win && !win.hidden && panel && u && !u.hidden);
    })()`), `run ${run}: archive unavailable shown`, 20000);
    const faulted = await snapshotUi();
    assert.ok(faulted.unavailableText.includes(UNAVAILABLE_TEXT), `run ${run}: unavailable text: ` + faulted.unavailableText);
    assert.equal(faulted.unavailable, true);
    assert.equal(faulted.toggleDisabled, true, `run ${run}: archive actions disabled while unavailable`);
    assert.equal(faulted.closeOpenDisabled, true, `run ${run}: close disabled while unavailable`);
    assert.equal(faulted.rows.length, 0);
    initialFault = faulted;
    await trustedClick("#profile-window [data-win-close]");
    await waitFor(() => evaluate("document.getElementById('profile-window').hidden"), `run ${run}: profile closed`);
    const beforeProvider = (await getStats(origin)).provider.length;
    const repliesBefore = await evaluate("window.__d139.messages.filter((m) => m.type === 'reply.text' && m.text === '我在。').length");
    await submitText("你好。");
    await waitFor(() => evaluate(`window.__d139.messages.filter((m) => m.type === 'reply.text' && m.text === '我在。').length > ${repliesBefore}`),
      `run ${run}: chat reply while archives unavailable`, 12000);
    await waitTurnReady(`run ${run}: chat turn ready while archives unavailable`);
    await waitFor(async () => (await getStats(origin)).provider.length > beforeProvider, `run ${run}: provider recorded chat`);
    await setFault("archives=0");
  }

  const seeded = await evaluate(`fetch('/__test/seed?open_second=${run === 1 ? 1 : 0}').then((r) => r.json())`);
  assert.equal(seeded.consent, true, `run ${run}: seed consent`);
  assert.equal(seeded.archives.length, 2, `run ${run}: seed two archives`);
  assert.equal(seeded.memories.length, 1, `run ${run}: seed one preference`);
  assert.equal(seeded.memories[0].text, "喜欢安静。");

  await cdp.call("Page.reload", { ignoreCache: true });
  await waitFor(() => evaluate("!!(window.__d139 && document.getElementById('flow-prev'))"), `run ${run}: reload shell`);
  await dismissSceneryDialog();
  await waitGreeting(`run ${run}: reload greeting complete`);
  const pruned = await evaluate("fetch('/__test/prune_live').then((r) => r.json())");
  assert.equal(pruned.archives.length, 2, `run ${run}: fixture has exactly two archives: ` + JSON.stringify(pruned.archives));
  assert.equal(pruned.memories.length, 1, `run ${run}: fixture keeps one preference`);
  await trustedClick("#menu-profile");
  await waitFor(() => evaluate(`(() => {
    const win = document.getElementById('profile-window');
    const panel = win && win.querySelector('#archive-panel');
    const rows = win ? [...win.querySelectorAll('#archive-list li[data-session-id]')] : [];
    return !!(win && !win.hidden && panel && rows.length === 2 && win.querySelector('#memories li input'));
  })()`), `run ${run}: seeded profile`, 20000);
  await waitFor(() => evaluate(`(() => {
    const win = document.getElementById('profile-window');
    const u = win && win.querySelector('#archive-unavailable');
    return !u || u.hidden;
  })()`), `run ${run}: archive panel available`);

  let ui = await snapshotUi();
  assert.equal(ui.consentText.includes("已开启"), true, `run ${run}: consent shown enabled: ` + ui.consentText);
  assert.equal(ui.closeOpenDisabled, false, `run ${run}: close archive enabled`);
  assert.deepEqual([...ui.rows].sort(), ["seed-archive-1", "seed-archive-2"]);
  assert.ok(ui.memories.includes("喜欢安静。"), `run ${run}: preference visible: ` + JSON.stringify(ui.memories));
  assert.ok(ui.rowTexts.join(" ").includes("已关闭"), `run ${run}: closed archive labelled`);
  if (run === 1) assert.ok(ui.rowTexts.join(" ").includes("进行中"), `run ${run}: open archive labelled`);
  const seededShot = await cdp.call("Page.captureScreenshot", { format: "png" });
  if (outDir) await writeFile(join(outDir, `d139-run${run}-seeded.png`), Buffer.from(seededShot.data, "base64"));

  // Opening the close confirmation: explicit notice, cancel focused, zero requests.
  await evaluate("window.__d139.fetches.length = 0");
  const statsBeforeOpen = await getStats(origin);
  const stateBefore = await getState();
  await trustedClick("#archive-close-open");
  const dialog = await waitFor(() => evaluate(`(() => {
    const win = document.getElementById('profile-window');
    const d = win && win.querySelector('#archive-close-question');
    if (!d || d.hidden) return null;
    const n = d.querySelector('#archive-close-notice');
    const rect = d.getBoundingClientRect();
    const active = document.activeElement;
    return {
      role: d.getAttribute('role'),
      notice: n ? n.textContent : '',
      cancelText: (d.querySelector('#archive-close-cancel') || {}).textContent || '',
      submitText: (d.querySelector('#archive-close-submit') || {}).textContent || '',
      activeId: active ? active.id : null,
      inViewport: rect.width > 0 && rect.top >= 0 && rect.bottom <= innerHeight,
      text: d.innerText,
    };
  })()`), `run ${run}: close confirm dialog`, 5000);
  assert.equal(dialog.role, "alertdialog");
  assert.equal(dialog.notice, REQUIRED_NOTICE, `run ${run}: explicit delete notice`);
  assert.equal(dialog.cancelText, "取消");
  assert.equal(dialog.submitText, "关闭并删除全部归档");
  assert.equal(dialog.activeId, "archive-close-cancel", `run ${run}: cancel receives initial focus`);
  assert.equal(dialog.inViewport, true, `run ${run}: dialog in viewport`);
  assert.equal((await archiveFetches()).length, 0, `run ${run}: opening confirm must not fetch`);
  const statsAfterOpen = await getStats(origin);
  const openAdded = statsAfterOpen.requests.slice(statsBeforeOpen.requests.length);
  assert.equal(openAdded.some((item) => item.method !== "GET" || item.path.startsWith("/api/archives")), false,
    `run ${run}: opening confirm made no archive/write request: ` + JSON.stringify(openAdded));
  assert.deepEqual(await getState(), stateBefore, `run ${run}: opening confirm changed no state`);
  const confirmShot = await cdp.call("Page.captureScreenshot", { format: "png" });
  if (outDir) await writeFile(join(outDir, `d139-run${run}-confirm.png`), Buffer.from(confirmShot.data, "base64"));

  // First close attempt is cancelled: no write, nothing deleted, no claim.
  await trustedClick("#archive-close-cancel");
  await waitFor(() => evaluate("(() => { const d = document.querySelector('#profile-window #archive-close-question'); return !!d && d.hidden; })()"),
    `run ${run}: cancel hides dialog`, 5000);
  assert.equal((await archiveFetches()).length, 0, `run ${run}: cancel must not fetch`);
  const statsAfterCancel = await getStats(origin);
  const cancelAdded = statsAfterCancel.requests.slice(statsBeforeOpen.requests.length);
  assert.equal(cancelAdded.some((item) => item.method !== "GET" || item.path.startsWith("/api/archives")), false,
    `run ${run}: cancel made no archive/write request: ` + JSON.stringify(cancelAdded));
  assert.deepEqual(await getState(), stateBefore, `run ${run}: cancel changed no state`);
  ui = await snapshotUi();
  assert.equal(ui.dialogOpen, false);
  assert.equal(ui.rows.length, 2, `run ${run}: archives remain after cancel`);
  assert.equal(ui.statusText.includes("已关闭归档"), false, `run ${run}: cancel must not claim closed`);
  assert.equal(ui.panelText.includes("已删除"), false, `run ${run}: cancel must not claim deleted`);
  assert.equal(ui.statusText.includes("仍可查"), false, `run ${run}: cancel must not claim kept-searchable`);
  assert.ok(ui.memories.includes("喜欢安静。"));
  const cancelShot = await cdp.call("Page.captureScreenshot", { format: "png" });
  if (outDir) await writeFile(join(outDir, `d139-run${run}-cancelled.png`), Buffer.from(cancelShot.data, "base64"));

  async function waitCloseSuccess() {
    await waitFor(async () => {
      const list = await archiveFetches();
      const patchIdx = list.findIndex((f) => f.method === "PATCH" && f.url === "/api/archives/consent");
      const patch = patchIdx >= 0 ? list[patchIdx] : null;
      const readConsent = list.slice(patchIdx + 1).some((f) => f.method === "GET" && f.url === "/api/archives/consent" && f.status === 200);
      const readList = list.slice(patchIdx + 1).some((f) => f.method === "GET" && f.url === "/api/archives" && f.status === 200);
      if (!patch || patch.status !== 200 || !readConsent || !readList) return false;
      return evaluate(`(() => {
        const win = document.getElementById('profile-window');
        const s = win && win.querySelector('#archive-status');
        const rows = win ? win.querySelectorAll('#archive-list li[data-session-id]').length : -1;
        const d = win && win.querySelector('#archive-close-question');
        return !!(s && s.textContent.includes(${JSON.stringify(CLOSED_TEXT)}) && rows === 0 && d && d.hidden);
      })()`);
    }, `run ${run}: close success with readback`, 15000);
  }

  async function verifyCloseSuccess(statsBefore) {
    const list = await archiveFetches();
    const patchIdx = list.findIndex((f) => f.method === "PATCH" && f.url === "/api/archives/consent" && f.status === 200);
    assert.ok(patchIdx >= 0, `run ${run}: PATCH consent succeeded`);
    assert.ok(list.slice(0, patchIdx).every((f) => f.method === "GET"),
      `run ${run}: no write before PATCH: ` + JSON.stringify(list));
    assert.ok(list.slice(patchIdx + 1).some((f) => f.method === "GET" && f.url === "/api/archives/consent" && f.status === 200),
      `run ${run}: consent readback after PATCH`);
    assert.ok(list.slice(patchIdx + 1).some((f) => f.method === "GET" && f.url === "/api/archives" && f.status === 200),
      `run ${run}: archive list readback after PATCH`);
    assert.equal(list.some((f) => f.method === "DELETE"), false,
      `run ${run}: closing archives submits enabled=false, not item DELETE`);
    ui = await snapshotUi();
    assert.equal(ui.dialogOpen, false, `run ${run}: dialog closed after success`);
    assert.ok(ui.statusText.includes(CLOSED_TEXT), `run ${run}: deletion announced only after success: ` + ui.statusText);
    assert.equal(ui.statusText.includes("仍可查"), false);
    assert.equal(ui.panelText.includes("保留可查"), false);
    assert.equal(ui.statusText.includes("可继续查询"), false);
    assert.equal(ui.rows.length, 0, `run ${run}: archive list cleared`);
    assert.equal(ui.consentText.includes("未开启"), true, `run ${run}: consent now disabled: ` + ui.consentText);
    assert.equal(ui.closeOpenDisabled, true, `run ${run}: close disabled without consent`);
    assert.ok(ui.memories.includes("喜欢安静。"), `run ${run}: preference stays visible: ` + JSON.stringify(ui.memories));
    const finalState = await getState();
    assert.equal(finalState.consent, false, `run ${run}: server consent false`);
    assert.equal(finalState.archives.length, 0, `run ${run}: server archive list empty`);
    assert.equal(finalState.counts.consent_enabled, 0);
    assert.equal(finalState.counts.sessions, 0);
    assert.equal(finalState.counts.turns, 0);
    assert.equal(finalState.counts.summaries, 0);
    assert.equal(finalState.counts.memories, 1, `run ${run}: independent preference count`);
    assert.deepEqual(finalState.memories.map((m) => m.text), ["喜欢安静。"]);
    const goneStatus = await evaluate("fetch('/api/archives/seed-archive-1').then((r) => r.status)");
    assert.equal(goneStatus, 404, `run ${run}: deleted archive is not accessible`);
    const statsAfter = await getStats(origin);
    assert.ok(statsAfter.requests.length > statsBefore.requests.length, `run ${run}: requests recorded`);
    const closedShot = await cdp.call("Page.captureScreenshot", { format: "png" });
    if (outDir) await writeFile(join(outDir, `d139-run${run}-closed.png`), Buffer.from(closedShot.data, "base64"));
    await trustedClick("#profile-window [data-win-close]");
    await waitFor(() => evaluate("document.getElementById('profile-window').hidden"), `run ${run}: profile closed after success`);
    const beforeProvider = (await getStats(origin)).provider.length;
    const repliesBefore = await evaluate("window.__d139.messages.filter((m) => m.type === 'reply.text' && m.text === '我在。').length");
    await submitText("关闭后还在吗？");
    await waitFor(() => evaluate(`window.__d139.messages.filter((m) => m.type === 'reply.text' && m.text === '我在。').length > ${repliesBefore}`),
      `run ${run}: post-close chat reply`, 12000);
    await waitTurnReady(`run ${run}: post-close chat turn ready`);
    await waitFor(async () => (await getStats(origin)).provider.length > beforeProvider, `run ${run}: post-close provider recorded`);
    return finalState;
  }

  let failure = null;
  let finalState;
  if (run === 2) {
    await trustedClick("#archive-close-open");
    await waitFor(() => evaluate("(() => { const d = document.querySelector('#profile-window #archive-close-question'); return !!d && !d.hidden; })()"),
      `run ${run}: reopen confirm dialog`, 5000);
    await evaluate("window.__d139.fetches.length = 0");
    await setFault("patch_consent_once=1");
    await trustedClick("#archive-close-submit");
    await waitFor(async () => {
      const list = await archiveFetches();
      const patch = list.find((f) => f.method === "PATCH" && f.url === "/api/archives/consent");
      const readConsent = list.some((f) => f.method === "GET" && f.url === "/api/archives/consent" && f.status === 200);
      const readList = list.some((f) => f.method === "GET" && f.url === "/api/archives" && f.status === 200);
      if (!patch || patch.status !== 503 || !readConsent || !readList) return false;
      return evaluate(`(() => {
        const win = document.getElementById('profile-window');
        const s = win && win.querySelector('#archive-status');
        return !!(s && s.textContent.includes(${JSON.stringify(FAILED_TEXT)}));
      })()`);
    }, `run ${run}: failed PATCH with readback`, 15000);
    const failedList = await archiveFetches();
    const failedPatchIdx = failedList.findIndex((f) => f.method === "PATCH" && f.url === "/api/archives/consent");
    assert.equal(failedPatchIdx, 0, `run ${run}: failed close starts with PATCH: ` + JSON.stringify(failedList));
    assert.equal(failedList[failedPatchIdx].status, 503);
    assert.ok(failedList.slice(failedPatchIdx + 1).some((f) => f.method === "GET" && f.url === "/api/archives/consent" && f.status === 200));
    assert.ok(failedList.slice(failedPatchIdx + 1).some((f) => f.method === "GET" && f.url === "/api/archives" && f.status === 200));
    ui = await snapshotUi();
    assert.ok(ui.statusText.includes(FAILED_TEXT), `run ${run}: not-deleted status: ` + ui.statusText);
    assert.equal(ui.panelText.includes("全部对话归档已删除"), false, `run ${run}: failure must not claim deleted`);
    assert.equal(ui.panelText.includes("已关闭归档"), false, `run ${run}: failure must not claim closed`);
    assert.deepEqual([...ui.rows].sort(), ["seed-archive-1", "seed-archive-2"], `run ${run}: archives remain after failure`);
    assert.equal(ui.consentText.includes("已开启"), true, `run ${run}: consent still enabled`);
    assert.equal(ui.closeOpenDisabled, false, `run ${run}: close can be retried`);
    assert.deepEqual(await getState(), stateBefore, `run ${run}: failed close changed no server state`);
    const failShot = await cdp.call("Page.captureScreenshot", { format: "png" });
    if (outDir) await writeFile(join(outDir, `d139-run${run}-patch-failed.png`), Buffer.from(failShot.data, "base64"));
    failure = { fetches: failedList, statusText: ui.statusText, rows: ui.rows };
    await waitFor(() => evaluate("(() => { const b = document.querySelector('#archive-close-submit'); return !!b && !b.disabled; })()"),
      `run ${run}: confirm button re-enabled after failure`, 5000);
    await evaluate("window.__d139.fetches.length = 0");
    const statsBefore2 = await getStats(origin);
    await trustedClick("#archive-close-submit");
    await waitCloseSuccess();
    finalState = await verifyCloseSuccess(statsBefore2);
  } else {
    await trustedClick("#archive-close-open");
    await waitFor(() => evaluate("(() => { const d = document.querySelector('#profile-window #archive-close-question'); return !!d && !d.hidden; })()"),
      `run ${run}: reopen confirm dialog`, 5000);
    await evaluate("window.__d139.fetches.length = 0");
    const statsBefore = await getStats(origin);
    await trustedClick("#archive-close-submit");
    await waitCloseSuccess();
    finalState = await verifyCloseSuccess(statsBefore);
  }

  const page = await evaluate(`(() => ({
    errors: window.__d139.errors.slice(), dialogs: window.__d139.dialogs, sockets: window.__d139.sockets,
  }))()`);
  assert.equal(page.errors.length, 0, `run ${run}: no page errors: ` + JSON.stringify(page.errors));
  assert.equal(page.dialogs, 0, `run ${run}: no blocking dialogs`);
  return { run, initialFault, failure, finalState, page, chatAfterClose: true };
}

if (outDir) { await mkdir(outDir, { recursive: true }); screencastDir = join(outDir, "d139-screencast"); }

const profile = await mkdtemp(join(await realpath(tmpdir()), "psyche-d139-browser-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-extensions", "--disable-background-timer-throttling",
  "--autoplay-policy=no-user-gesture-required",
  "--window-size=1600,900", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { windowsHide: true, stdio: "ignore" });

let cdpConnection;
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
  cdpConnection = cdp;
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("Network.enable");
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: "(" + observePage + ")()" });
  if (screencastDir) {
    cdp.on("Page.screencastFrame", async (frame) => {
      await saveFrame(frame.data);
      try { await cdp.call("Page.screencastFrameAck", { sessionId: frame.sessionId }); } catch (error) { /* ignore */ }
    });
    await cdp.call("Page.startScreencast", { format: "jpeg", quality: 55, maxWidth: 960, maxHeight: 600, everyNthFrame: 2 });
  }
  for (let run = 1; run <= runs; run += 1) {
    currentFrames = [];
    const server = await startServer();
    try {
      const evidence = await runOnce(server, run);
      results.push({ run, ok: true, evidence });
      console.log(`d139 run ${run}/${runs}: ok`);
    } catch (error) {
      let debug = null;
      try {
        debug = await evaluate("({ url: location.href, body: document.body.innerText.slice(0, 1200), d139: window.__d139 })");
      } catch (debugError) { debug = String(debugError); }
      results.push({ run, ok: false, error: String(error && error.stack || error), debug });
      console.log(`d139 run ${run}/${runs}: FAIL ${error.message}`);
    } finally {
      const frames = await flushFrames(run);
      if (frames) results[results.length - 1].screencastFrames = frames;
      await stopServer(server);
    }
  }
} catch (error) {
  fatal = String(error && error.stack || error);
} finally {
  try { await cdp?.call("Page.stopScreencast"); } catch (error) { /* ignore */ }
  try { cdpConnection?.close(); } catch (error) { /* ignore */ }
  try { browser.kill(); } catch (error) { /* ignore */ }
  await rm(profile, { recursive: true, force: true }).catch(() => {});
}
const failed = results.filter((result) => !result.ok);
const summary = {
  generatedAt: new Date().toISOString(),
  runs, total: results.length, passed: results.length - failed.length, failed: failed.length,
  fatal, results,
};
if (args.out) await writeFile(args.out, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({ total: summary.total, passed: summary.passed, failed: summary.failed, fatal: summary.fatal }));
if (fatal || failed.length || results.length !== runs) process.exit(1);
