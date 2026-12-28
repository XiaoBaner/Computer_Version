// D017 real-browser check: production v4 page in headless Chrome via CDP.
// Real Flask app + WebSocket transport + memory store; only the dialogue model
// and TTS model are deterministic fixtures.  Captures screencast frames and
// the post-refresh record card as evidence.
//
// Usage: node tests/browser/d017_browser.mjs [--runs=2] [--root=<dir>]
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

const SAVE_INPUT = "记住叫我小舟。";
const SAVE_REPLY = "好，保存或撤回的结果以记忆列表为准。";
const FORGET_INPUT = "忘记叫我小舟。";
const FORGET_REPLY = "还没删除，请在这条记录上确认。";
const NEXT_INPUT = "小舟，你在吗？";
const NEXT_REPLY = "我在。";

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "d017_server.py")), "缺少 d017_server.py");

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
  const R = window.__d017 = {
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
let screencastRun = 0;

async function saveFrame(data) {
  if (!screencastDir) return;
  currentFrames.push(data);
}

async function flushFrames(run) {
  if (!screencastDir || !currentFrames.length) return 0;
  const dir = join(screencastDir, `run${run}`);
  await mkdir(dir, { recursive: true });
  const limit = Math.min(currentFrames.length, 60);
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

async function snapshotText() {
  return evaluate(`(() => {
    const input = document.querySelector('#profile-window #memories input');
    return {
      hasInput: !!input,
      text: input ? input.value : null,
      rows: document.querySelectorAll('#profile-window #memories li').length,
    };
  })()`);
}

async function startServer() {
  const serverTmp = await mkdtemp(join(root, ".psyche-b014-srv-"));
  const child = spawn(python, ["-X", "utf8", join(here, "d017_server.py")], {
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

async function dismissSceneryDialog() {
  const deadline = performance.now() + 1500;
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

async function openPage(origin, label) {
  await cdp.call("Page.navigate", { url: origin + "/" });
  await waitFor(() => evaluate("!!(window.__d017 && document.getElementById('flow-prev'))"), label + ": page shell");
  await dismissSceneryDialog();
  await waitFor(() => evaluate(`(() => {
    const R = window.__d017;
    if (!R) return false;
    const ready = R.messages.some((m) => m.type === 'turn.state' && m.state === 'ready');
    const shown = R.sent.filter((m) => m.type === 'reply.playback' && m.state === 'shown').length >= 2;
    return ready && shown;
  })()`), label + ": greeting complete");
  await waitFor(() => evaluate("!!document.getElementById('v4-input') && !document.getElementById('v4-input').disabled"),
    label + ": dock ready");
}

async function waitTurnReady(inputId, label) {
  await waitFor(() => evaluate(`(() => {
    const R = window.__d017;
    const start = R.messages.find((m) => m.type === 'turn.state' && m.input_id === ${JSON.stringify(inputId)});
    if (!start) return false;
    return R.messages.some((m) => m.type === 'turn.state' && m.turn_id === start.turn_id && m.state === 'ready');
  })()`), label, 12000);
}

async function runOnce(server, run) {
  const origin = server.origin;
  await cdp.call("Network.clearBrowserCookies");
  await cdp.call("Page.navigate", { url: origin + "/" });
  await waitFor(() => evaluate("!!(window.__d017 && document.getElementById('flow-prev'))"), `run ${run}: page shell`);
  await dismissSceneryDialog();
  await waitFor(() => evaluate(`(() => {
    const R = window.__d017;
    if (!R) return false;
    const ready = R.messages.some((m) => m.type === 'turn.state' && m.state === 'ready');
    const shown = R.sent.filter((m) => m.type === 'reply.playback' && m.state === 'shown').length >= 2;
    return ready && shown;
  })()`), `run ${run}: greeting complete`);

  // Precondition: exactly one saved address item, created through the real chat.
  const saveInputId = `d017-save-${run}`;
  await evaluate(`(() => { window.__d017.fetches.length = 0; return true; })()`);
  await submitText(SAVE_INPUT);
  await waitFor(() => evaluate(`window.__d017.messages.some((m) => m.type === 'memory.saved')`),
    `run ${run}: memory.saved`);
  await waitFor(() => evaluate(`window.__d017.messages.some((m) => m.type === 'reply.text' && m.text === ${JSON.stringify(SAVE_REPLY)})`),
    `run ${run}: save reply`);
  await waitFor(() => evaluate(`(() => {
    const R = window.__d017;
    const start = R.messages.find((m) => m.type === 'turn.state' && m.state === 'preparing');
    return !start || R.messages.some((m) => m.type === 'turn.state' && m.turn_id === start.turn_id && m.state === 'ready');
  })()`), `run ${run}: save turn ready`, 12000);
  const saved = await evaluate("fetch('/api/memories').then((r) => r.json())");
  assert.equal(saved.items.length, 1, `run ${run}: one saved memory`);
  assert.equal(saved.items[0].text, "叫我小舟。");
  const memoryId = saved.items[0].memory_id;

  await trustedClick("#menu-profile");
  await waitFor(() => evaluate(`(() => {
    const win = document.getElementById('profile-window');
    const row = win && win.querySelector('#memories li input');
    return !!(win && !win.hidden && row && row.value === '叫我小舟。' && win.querySelectorAll('#memories li').length === 1);
  })()`), `run ${run}: profile shows unique record`);
  const before = await snapshotText();
  assert.equal(before.text, "叫我小舟。");
  await trustedClick("#profile-window [data-win-close]");
  await waitFor(() => evaluate("document.getElementById('profile-window').hidden"), `run ${run}: profile closed`);

  // Say "forget": the page must locate the record and never delete it.
  const forgetInputId = `d017-forget-${run}`;
  await submitText(FORGET_INPUT);
  const revokeEvent = await waitFor(() => evaluate(`(() => {
    const ev = window.__d017.messages.find((m) => m.type === 'memory.revoke');
    return ev || null;
  })()`), `run ${run}: memory.revoke`);
  assert.equal(revokeEvent.memory_id, memoryId, `run ${run}: revoke names the matching record`);
  assert.equal(revokeEvent.kind, "preference");
  assert.equal(revokeEvent.text, "叫我小舟。");
  await waitFor(() => evaluate(`window.__d017.messages.some((m) => m.type === 'reply.text' && m.text === ${JSON.stringify(FORGET_REPLY)})`),
    `run ${run}: forget reply`);
  await waitFor(() => evaluate(`window.__d017.messages.some((m) => m.type === 'turn.state' && m.state === 'ready')`),
    `run ${run}: forget turn ready`, 12000);
  let stats = await getStats(origin);
  assert.equal(stats.deletes, 0, `run ${run}: saying forget must not DELETE`);
  const afterForget = await evaluate("fetch('/api/memories').then((r) => r.json())");
  assert.equal(afterForget.items.length, 1, `run ${run}: record still present after saying forget`);
  assert.equal(afterForget.items[0].text, "叫我小舟。");

  await trustedClick("#menu-profile");
  const pending = await waitFor(() => evaluate(`(() => {
    const win = document.getElementById('profile-window');
    if (!win || win.hidden) return null;
    const row = win.querySelector('#memories li[data-revoke-pending="true"]');
    if (!row) return null;
    const rect = row.getBoundingClientRect();
    const active = document.activeElement;
    const cancel = row.querySelector('[data-revoke-cancel]');
    const confirm = row.querySelector('[data-revoke-confirm]');
    const input = row.querySelector('input');
    const inputRect = input ? input.getBoundingClientRect() : null;
    return {
      memoryId: row.dataset.memoryId,
      text: row.innerText,
      inputValue: input && input.value,
      inputWidth: inputRect ? inputRect.width : 0,
      inViewport: rect.top >= 0 && rect.bottom <= innerHeight && rect.width > 0,
      rowFocused: !!(active && (active === row || row.contains(active))),
      hasCancel: !!(cancel && cancel.innerText.includes('取消')),
      hasConfirm: !!(confirm && confirm.innerText.includes('确认删除')),
      rows: win.querySelectorAll('#memories li').length,
      background: getComputedStyle(row).backgroundColor,
      outline: getComputedStyle(row).outlineStyle,
    };
  })()`), `run ${run}: profile locates pending record`);
  assert.equal(pending.memoryId, memoryId, `run ${run}: located row id`);
  assert.equal(pending.inputValue, "叫我小舟。");
  assert.ok(pending.inputWidth > 60, `run ${run}: saved text stays visible: width ${pending.inputWidth}`);
  assert.ok(pending.text.includes("还没删除，请在这条记录上确认。"), `run ${run}: explicit not-yet-deleted text`);
  assert.ok(!pending.text.includes("已删除"), `run ${run}: never claims deleted`);
  assert.equal(pending.hasCancel, true);
  assert.equal(pending.hasConfirm, true);
  assert.equal(pending.rows, 1);
  assert.equal(pending.inViewport, true, `run ${run}: matching row is in viewport`);
  assert.equal(pending.rowFocused, true, `run ${run}: matching row receives focus`);
  const pendingShot = await cdp.call("Page.captureScreenshot", { format: "png" });
  if (outDir) await writeFile(join(outDir, `d017-run${run}-pending.png`), Buffer.from(pendingShot.data, "base64"));

  // Cancel: zero write, record remains, explicit paused-this-session notice.
  await trustedClick(`#profile-window #memories li[data-memory-id="${memoryId}"] [data-revoke-cancel]`);
  const cancelled = await waitFor(() => evaluate(`(() => {
    const win = document.getElementById('profile-window');
    const status = win && win.querySelector('#memory-status');
    const rows = win ? [...win.querySelectorAll('#memories li')] : [];
    const row = rows.find((item) => item.dataset.memoryId === ${JSON.stringify(memoryId)});
    const input = row && row.querySelector('input');
    if (!status || !input) return null;
    const message = status.textContent || '';
    if (!message.includes('已取消删除') || !message.includes('本会话仍暂停使用')) return null;
    return {
      message, text: input.value, rows: rows.length,
      pending: row.dataset.revokePending || null,
    };
  })()`), `run ${run}: cancel keeps record and shows paused state`);
  assert.equal(cancelled.text, "叫我小舟。");
  assert.equal(cancelled.rows, 1);
  assert.equal(cancelled.pending, null);
  stats = await getStats(origin);
  assert.equal(stats.deletes, 0, `run ${run}: cancel must not DELETE`);
  const deleteCalls = (await evaluate("window.__d017.fetches")).filter(
    (item) => item.method === "DELETE" && item.url.startsWith("/api/memories/"));
  assert.equal(deleteCalls.length, 0, `run ${run}: no DELETE request issued`);
  const cancelledShot = await cdp.call("Page.captureScreenshot", { format: "png" });
  if (outDir) await writeFile(join(outDir, `d017-run${run}-cancelled.png`), Buffer.from(cancelledShot.data, "base64"));
  const afterCancel = await evaluate("fetch('/api/memories').then((r) => r.json())");
  assert.equal(afterCancel.items.length, 1, `run ${run}: record remains after cancel`);
  assert.equal(afterCancel.items[0].text, "叫我小舟。");

  // The rest of this session must not use the paused address in model context.
  await trustedClick("#profile-window [data-win-close]");
  await waitFor(() => evaluate("document.getElementById('profile-window').hidden"), `run ${run}: profile closed again`);
  const beforeProvider = (await getStats(origin)).provider.length;
  const nextInputId = `d017-next-${run}`;
  await submitText(NEXT_INPUT);
  await waitFor(() => evaluate(`window.__d017.messages.some((m) => m.type === 'reply.text' && m.text === ${JSON.stringify(NEXT_REPLY)})`),
    `run ${run}: next reply`);
  await waitFor(() => evaluate(`window.__d017.messages.some((m) => m.type === 'turn.state' && m.state === 'ready')`),
    `run ${run}: next turn ready`, 12000);
  stats = await waitFor(async () => {
    const value = await getStats(origin);
    return value.provider.length > beforeProvider ? value : null;
  }, `run ${run}: provider recorded next turn`);
  const nextCall = stats.provider[stats.provider.length - 1];
  assert.equal(nextCall.text, NEXT_INPUT);
  assert.equal((nextCall.memories || []).some((item) => String(item.text).includes("小舟")), false,
    `run ${run}: paused address is not offered to the model in this session`);

  // Refresh: the saved record card is still present (no delete happened).
  await evaluate(`(() => { window.__d017.fetches.length = 0; return true; })()`);
  await cdp.call("Page.reload", { ignoreCache: true });
  await waitFor(() => evaluate("!!(window.__d017 && document.getElementById('flow-prev'))"), `run ${run}: reload shell`);
  await dismissSceneryDialog();
  await waitFor(() => evaluate(`(() => {
    const R = window.__d017;
    return R && R.messages.some((m) => m.type === 'turn.state' && m.state === 'ready');
  })()`), `run ${run}: reload greeting`);
  await trustedClick("#menu-profile");
  const refreshed = await waitFor(() => evaluate(`(() => {
    const win = document.getElementById('profile-window');
    const rows = win ? [...win.querySelectorAll('#memories li')] : [];
    if (!win || win.hidden || rows.length !== 1) return null;
    const input = rows[0].querySelector('input');
    return {
      text: input && input.value,
      rows: rows.length,
      pending: rows[0].dataset.revokePending || null,
      inner: win.innerText,
    };
  })()`), `run ${run}: record card after refresh`);
  assert.equal(refreshed.text, "叫我小舟。");
  assert.equal(refreshed.rows, 1);
  assert.equal(refreshed.pending, null, `run ${run}: refresh shows ordinary record card, not pending`);
  assert.ok(refreshed.inner.includes("记忆与待确认事项"), `run ${run}: memory manager card rendered`);
  const refreshedShot = await cdp.call("Page.captureScreenshot", { format: "png" });
  if (outDir) await writeFile(join(outDir, `d017-run${run}-after-refresh.png`), Buffer.from(refreshedShot.data, "base64"));
  const afterRefresh = await evaluate("fetch('/api/memories').then((r) => r.json())");
  assert.equal(afterRefresh.items.length, 1);
  assert.equal(afterRefresh.items[0].text, "叫我小舟。");

  const page = await evaluate(`(() => ({
    errors: window.__d017.errors.slice(), dialogs: window.__d017.dialogs,
    sockets: window.__d017.sockets,
  }))()`);
  assert.equal(page.errors.length, 0, `run ${run}: no page errors: ${JSON.stringify(page.errors)}`);
  assert.equal(page.dialogs, 0, `run ${run}: no blocking dialogs`);
  return {
    run, memoryId, before, revokeEvent, pending, cancelled, nextCall, refreshed,
    deletes: stats.deletes, page,
  };
}

await mkdir(join(root, ".psyche-b014-artifacts"), { recursive: true }).catch(() => {});
if (outDir) { await mkdir(outDir, { recursive: true }); screencastDir = join(outDir, "d017-screencast"); }

const profile = await mkdtemp(join(await realpath(tmpdir()), "psyche-d017-browser-"));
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
    screencastRun = run;
    currentFrames = [];
    const server = await startServer();
    try {
      const evidence = await runOnce(server, run);
      results.push({ run, ok: true, evidence });
      console.log(`d017 run ${run}/${runs}: ok`);
    } catch (error) {
      let debug = null;
      try {
        debug = await evaluate("({ url: location.href, body: document.body.innerText.slice(0, 1200), d017: window.__d017 })");
      } catch (debugError) { debug = String(debugError); }
      results.push({ run, ok: false, error: String(error && error.stack || error), debug });
      console.log(`d017 run ${run}/${runs}: FAIL ${error.message}`);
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
