// B036 acceptance: production v4 page in headless Chrome via real CDP.
// Covers all P0 in B036: A010, A011, A012, A013, A014, A015.
// A011/A013/A014 are covered by tests/web/b036-p0.test.mjs (FLOW); this file
// executes the BROWSER cases A010 (photo + 3D delete of a non-current record),
// A012 (photo wizard preview / inspection backdrops / blink + silent audition),
// A015 (in-place 3D restore + manual refresh).
//
// Model boundary (honest): the pinned MediaPipe files are absent in this
// offline copy. tests/browser/b036_server.py registers deterministic local
// fixture hashes for /ready and serves tests/browser/fixtures/vision_bundle_b036.mjs
// so the real analyze()/matte()/createPortrait() code path runs in Chrome.
// This is a labelled fixture, not evidence for the real-model precondition.
//
// Development verification reduced runs (authorized 2026-12-24):
// original runs A010=5, A012=5, A015=5 -> A010=2 (photo/3D), A012=2 variants,
// A015=2 (lin/tang start). cases/avatar.tsv untouched.
// Usage: node tests/browser/b036_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=A010,A012,A015] [--chrome=<path>] [--runtime=<dir>]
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
const runtimeRoot = resolve(args.runtime || process.env.PSYCHE_B036_RUNTIME || join(tmpdir(), "psyche-b036-runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const PLAN = { A010: 2, A012: 2, A015: 2 };
const SHOT_ALLOW = new Set(["A015-run1-restored", "A010-photo-after-delete", "A010-sculpt-after-delete", "A012-run1-preview"]);
const cases = args.case ? args.case.split(",").map((s) => s.trim()) : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b036_server.py")), "缺少 b036_server.py");
assert.ok(existsSync(join(root, "tests", "browser", "fixtures", "vision_bundle_b036.mjs")), "缺少 vision_bundle fixture");

let cdp = null;
let evaluate = null;

async function waitFor(check, label, timeout = 12000, interval = 30) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) { last = String((error && error.message) || error); }
    await sleep(interval);
  }
  throw new Error("Timed out waiting for " + label + " (last=" + JSON.stringify(last) + ")");
}

async function openCdp(endpoint) {
  const ws = new WebSocket(endpoint);
  await once(ws, "open");
  let sequence = 0;
  const pending = new Map();
  const events = [];
  ws.addEventListener("message", ({ data }) => {
    const packet = JSON.parse(data);
    if (packet.id) {
      const callback = pending.get(packet.id);
      if (callback) callback(packet);
    } else if (packet.method) {
      events.push(packet);
    }
  });
  return {
    events,
    call(method, params = {}) {
      return new Promise((resolveCall, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("DevTools request timed out: " + method));
        }, 30000);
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
  const R = window.__b036 = {
    errors: [], storageWrites: [], idbPuts: 0, mediaPlays: 0, marker: 0,
  };
  window.addEventListener("error", (event) => {
    R.errors.push("error:" + String((event && event.message) || "unknown"));
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event && event.reason;
    R.errors.push("rejection:" + String((reason && (reason.message || reason)) || "unknown"));
  });
  try {
    const originalSet = Storage.prototype.setItem;
    Storage.prototype.setItem = function setItem(key, value) {
      R.storageWrites.push([String(key), String(value).slice(0, 24)]);
      return originalSet.apply(this, arguments);
    };
  } catch (error) {}
  try {
    if (typeof IDBObjectStore !== "undefined") {
      const originalPut = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function put() {
        R.idbPuts += 1;
        return originalPut.apply(this, arguments);
      };
    }
  } catch (error) {}
  try {
    if (typeof HTMLMediaElement !== "undefined") {
      const originalPlay = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function play() {
        R.mediaPlays += 1;
        try { return originalPlay.apply(this, arguments); } catch (error) { return Promise.resolve(); }
      };
    }
  } catch (error) {}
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

async function screenshot(name) {
  if (!shotsDir || !SHOT_ALLOW.has(name)) return;
  const { data } = await cdp.call("Page.captureScreenshot", { format: "png" });
  await writeFile(join(shotsDir, name + ".png"), Buffer.from(data, "base64"));
}

async function startServer(baseDir) {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b036_server.py"), "normal"], {
    cwd: root, env: { ...process.env, PSYCHE_B030_TMP: runtimeRoot, PSYCHE_B029_TMP: runtimeRoot },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let serverErr = "";
  let serverDataDir = null;
  server.stderr.on("data", (chunk) => { serverErr += String(chunk); if (process.env.B036_SERVER_LOG) process.stderr.write("[server] " + String(chunk)); });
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
      await sleep(100);
      try { server.kill("SIGKILL"); } catch (error) {}
      if (serverDataDir) await rm(serverDataDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

async function resetOrigin(server) {
  try { await cdp.call("Storage.clearDataForOrigin", { origin: server.origin, storageTypes: "all" }); } catch (error) {}
  await cdp.call("Page.navigate", { url: "about:blank" });
  await sleep(80);
}

async function waitAvatarReady(timeout = 15000) {
  await waitFor(() => evaluate(`(() => {
    return !!(document.getElementById('v4-input')
      && typeof window.__psycheOpenCustom === 'function'
      && window.__psycheAvatar
      && typeof window.__psycheRole === 'function'
      && window.__b036);
  })()`), "avatar page ready", timeout);
  await sleep(250);
}

async function startPage(server, { clean = true } = {}) {
  if (clean) await resetOrigin(server);
  await cdp.call("Page.navigate", { url: server.origin + "/user" });
  await waitAvatarReady();
}

async function storeState() {
  return evaluate(`(async () => {
    const m = await import('/web/avatar-preview/v4/avatar-store.mjs');
    const pointer = m.getCurrentAvatarId();
    const records = await m.listAvatars();
    const current = pointer ? records.find((r) => r.avatarId === pointer) || null : null;
    return { pointer, records, current, pending: m.listPendingDeletes() };
  })()`);
}

async function ensureCustomDialogOpen() {
  const open = await evaluate("!!(document.getElementById('custom-dialog') && document.getElementById('custom-dialog').open)");
  if (open) return;
  await clickSelector("#menu-role");
  await waitFor(() => evaluate("(() => { const p=document.getElementById('role-popover'); return !!(p && !p.hidden && p.querySelector('#role-custom-open')); })()"), "role popover", 5000);
  await clickSelector("#role-custom-open");
  await waitFor(() => evaluate("document.getElementById('custom-dialog')?.open === true"), "custom dialog open", 5000);
  await sleep(220);
}

async function closeCustomDialog() {
  const open = await evaluate("!!(document.getElementById('custom-dialog') && document.getElementById('custom-dialog').open)");
  if (!open) return;
  await clickSelector("#custom-dialog [data-custom-close]");
  await waitFor(() => evaluate("document.getElementById('custom-dialog')?.open === false"), "custom dialog closed", 4000);
}

async function switchRole(id) {
  await clickSelector("#menu-role");
  await waitFor(() => evaluate(`(() => { const p=document.getElementById('role-popover'); return !!(p && !p.hidden && p.querySelector('[data-role="${id}"]')); })()`), "role popover", 5000);
  await clickSelector(`#role-popover [data-role="${id}"]`);
  await waitFor(async () => {
    const st = await evaluate(`(() => ({ role: window.__psycheRole ? window.__psycheRole() : null, look: document.getElementById('avatar')?.dataset.look || null }))()`);
    return st.role === id && st.look === id ? st : null;
  }, "role " + id, 8000);
  await evaluate("(() => { if (window.__psycheCloseRolePopover) window.__psycheCloseRolePopover(); return true; })()");
  await waitFor(() => evaluate("document.getElementById('role-popover')?.hidden === true"), "role popover closed", 3000);
  await sleep(120);
}

async function createSculptRecord({ base }) {
  await ensureCustomDialogOpen();
  const clickInfo = await clickSelector("#choose-sculpt");
  if (process.env.B036_DEBUG) {
    await sleep(600);
    console.log("DEBUG sculpt click", JSON.stringify(clickInfo), JSON.stringify(await evaluate(`(() => ({ custom: document.getElementById('custom-dialog')?.open, sculpt: document.getElementById('sculpt-dialog')?.open, top: document.elementFromPoint(${Math.round(clickInfo.x)}, ${Math.round(clickInfo.y)})?.id || document.elementFromPoint(${Math.round(clickInfo.x)}, ${Math.round(clickInfo.y)})?.className, loadingText: document.getElementById('forge-loading')?.textContent, loadingHidden: document.getElementById('forge-loading')?.hidden, saveDisabled: document.getElementById('save-face')?.disabled }))()`)));
  }
  await waitFor(() => evaluate(`(() => {
    const d=document.getElementById('sculpt-dialog');
    const s=document.getElementById('save-face');
    const l=document.getElementById('forge-loading');
    return !!(d && d.open && l && l.hidden && s && !s.disabled);
  })()`), "sculpt editor ready", 25000);
  const baseSelector = `#bases button[data-base="${base}"]`;
  const already = await evaluate(`document.querySelector(${JSON.stringify(baseSelector)})?.getAttribute('aria-pressed') === 'true'`);
  if (!already) {
    await clickSelector(baseSelector);
    await sleep(120);
  }
  await waitFor(() => evaluate(`(() => {
    const b=document.querySelector(${JSON.stringify(baseSelector)});
    const s=document.getElementById('save-face');
    const l=document.getElementById('forge-loading');
    return !!(b && b.getAttribute('aria-pressed')==='true' && s && !s.disabled && l && l.hidden);
  })()`), "sculpt base loaded", 20000);
  const before = await storeState();
  await clickSelector("#save-face");
  await waitFor(async () => {
    const st = await storeState();
    const dlgOpen = await evaluate("document.getElementById('sculpt-dialog')?.open === true");
    return !dlgOpen && st.records.length > before.records.length ? st : null;
  }, "sculpt saved into store", 12000);
  await sleep(200);
  const state = await storeState();
  assert.ok(state.pointer, "saved 3D record is active");
  const record = state.records.find((r) => r.avatarId === state.pointer);
  assert.ok(record && record.source === "sculpt", "active record is 3D sculpt");
  assert.equal(record.rigManifest?.version, 2);
  assert.ok(record.rigManifest?.recipe && typeof record.rigManifest.recipe === "object");
  return record;
}

// ------------------------------------------------------------------ A015
async function caseA015(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await startPage(server);
    const preset = run === 1 ? "lin" : "tang";
    const record = await createSculptRecord({ base: "male" });
    await closeCustomDialog();

    await switchRole(preset);
    const afterSwitch = await storeState();
    assert.equal(afterSwitch.pointer, null, "preset role clears custom pointer before restore");
    const before = await evaluate(`(() => {
      window.__b036Marker = Math.random();
      return {
        marker: window.__b036Marker,
        role: window.__psycheRole(),
        look: document.getElementById('avatar')?.dataset.look,
        navEntries: performance.getEntriesByType('navigation').length,
      };
    })()`);
    assert.equal(before.role, preset);
    assert.equal(before.look, preset);
    const navBefore = cdp.events.filter((e) => e.method === "Page.frameNavigated" && !e.params?.frame?.parentId).length;

    await ensureCustomDialogOpen();
    await waitFor(() => evaluate(`!!document.querySelector('#saved-grid .saved-card[data-avatar-id="${record.avatarId}"] [data-action="restore"]')`), "saved 3D card", 6000);
    await clickSelector(`#saved-grid .saved-card[data-avatar-id="${record.avatarId}"] [data-action="restore"]`);
    await waitFor(() => evaluate(`(() => {
      const c = document.getElementById('avatar');
      const s = document.getElementById('human-stage');
      return !!(window.__psycheRole() === 'custom' && c && c.dataset.look === 'custom' && s && !s.hidden);
    })()`), "in-place restore switched stage", 15000);
    await sleep(350);

    assert.equal(await evaluate("window.__b036Marker"), before.marker, "page instance survived restore (no programmatic reload)");
    const navAfterRestore = cdp.events.filter((e) => e.method === "Page.frameNavigated" && !e.params?.frame?.parentId).length;
    assert.equal(navAfterRestore, navBefore, "restore caused zero navigations");
    const restoredState = await storeState();
    assert.equal(restoredState.pointer, record.avatarId, "restore keeps the saved pointer");
    assert.equal(restoredState.records.length, 1);
    assert.equal(restoredState.records[0].avatarId, record.avatarId);
    assert.deepEqual(restoredState.records[0].rigManifest.recipe, record.rigManifest.recipe, "record recipe intact");
    const forgeRestored = await evaluate("(() => { try { return JSON.parse(localStorage.getItem('psyche-forge-v1')); } catch (e) { return null; } })()");
    assert.deepEqual(forgeRestored, record.rigManifest.recipe, "active forge recipe matches saved archive");
    const roleRestored = await evaluate(`(() => ({
      role: window.__psycheRole(),
      name: window.__psycheRoleName ? window.__psycheRoleName() : null,
      look: document.getElementById('avatar')?.dataset.look,
      customKind: document.getElementById('stage')?.dataset.customKind,
      humanHidden: document.getElementById('human-stage')?.hidden,
      avatarHidden: document.getElementById('avatar')?.hidden,
      pressed: document.querySelector('#real-looks [data-look="custom"]')?.getAttribute('aria-pressed'),
      toastTitle: document.getElementById('toast-title')?.textContent || '',
    }))()`);
    assert.equal(roleRestored.role, "custom");
    assert.equal(roleRestored.look, "custom");
    assert.equal(roleRestored.customKind, "3d");
    assert.equal(roleRestored.humanHidden, false);
    assert.equal(roleRestored.avatarHidden, true);
    assert.equal(roleRestored.pressed, "true");
    assert.equal(/未载入|失败/.test(roleRestored.toastTitle), false);
    const rendered = await evaluate(`(() => {
      const c = document.getElementById('human-stage');
      if (!c || !c.width || !c.height) return { ok: false };
      try {
        const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let hits = 0;
        for (let i = 3; i < data.length; i += 4000) if (data[i] > 0) hits += 1;
        return { ok: hits > 0, hits, width: c.width, height: c.height };
      } catch (error) { return { ok: false, error: String(error) }; }
    })()`);
    assert.equal(rendered.ok, true, "3D stage rendered visible pixels: " + JSON.stringify(rendered));
    if (run === 1) await screenshot("A015-run1-restored");

    // Manual refresh.
    await cdp.call("Page.reload", { ignoreCache: true });
    await waitAvatarReady();
    await waitFor(() => evaluate(`(() => {
      const c = document.getElementById('avatar');
      const s = document.getElementById('human-stage');
      return !!(c && c.dataset.look === 'custom' && s && !s.hidden);
    })()`), "3D restored after manual refresh", 18000);
    await waitFor(() => evaluate("window.__psycheRole && window.__psycheRole() === 'custom'"), "custom role after refresh", 6000);
    await sleep(300);
    const after = await storeState();
    assert.equal(after.pointer, record.avatarId, "pointer still present after manual refresh");
    assert.equal(after.records.length, 1);
    assert.equal(after.records[0].avatarId, record.avatarId);
    assert.deepEqual(after.records[0].rigManifest.recipe, record.rigManifest.recipe);
    const forgeAfter = await evaluate("(() => { try { return JSON.parse(localStorage.getItem('psyche-forge-v1')); } catch (e) { return null; } })()");
    assert.deepEqual(forgeAfter, record.rigManifest.recipe);
    const roleAfter = await evaluate(`(() => ({
      role: window.__psycheRole(),
      look: document.getElementById('avatar')?.dataset.look,
      humanHidden: document.getElementById('human-stage')?.hidden,
      pressed: document.querySelector('#real-looks [data-look="custom"]')?.getAttribute('aria-pressed'),
      toastTitle: document.getElementById('toast-title')?.textContent || '',
      errors: window.__b036.errors.slice(),
    }))()`);
    assert.equal(roleAfter.role, "custom");
    assert.equal(roleAfter.look, "custom");
    assert.equal(roleAfter.humanHidden, false);
    assert.equal(roleAfter.pressed, "true");
    assert.equal(/未载入|失败/.test(roleAfter.toastTitle), false);
    assert.deepEqual(roleAfter.errors, [], "no page errors");
    await ensureCustomDialogOpen();
    await waitFor(() => evaluate(`!!document.querySelector('#saved-grid .saved-card[data-avatar-id="${record.avatarId}"]')`), "saved card after refresh", 6000);
    const cardCount = await evaluate("document.querySelectorAll('#saved-grid .saved-card').length");
    assert.equal(cardCount, 1, "saved list keeps the single 3D archive");
    await closeCustomDialog();

    return {
      variant: run === 1 ? "run1: 当前林 → 恢复3D在原地切换 → 手动刷新仍为同一3D" : "run2: 当前小棠 → 恢复3D在原地切换 → 手动刷新仍为同一3D",
      presetBeforeRestore: preset,
      recordId: record.avatarId,
      navigationDeltaDuringRestore: navAfterRestore - navBefore,
      markerPreserved: true,
      pointerPreservedAfterRestore: restoredState.pointer === record.avatarId,
      pointerPreservedAfterRefresh: after.pointer === record.avatarId,
      archiveConsistent: after.records[0].avatarId === record.avatarId && JSON.stringify(after.records[0].rigManifest.recipe) === JSON.stringify(record.rigManifest.recipe),
      roleAfterRefresh: roleAfter.role,
      lookAfterRefresh: roleAfter.look,
      rendered3d: rendered,
      screenshots: run === 1 ? ["A015-run1-restored"] : [],
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ A012
async function detectAndOpenResult(server) {
  await ensureCustomDialogOpen();
  await clickSelector("#choose-photo");
  await waitFor(() => evaluate("!!(document.getElementById('photo-wizard') && document.getElementById('photo-wizard').open)"), "photo wizard open", 8000);
  await waitFor(() => evaluate("(() => { const m=document.querySelector('#photo-wizard [data-pw-models]'); return !!(m && m.dataset.error === 'false'); })()"), "photo models reported ready", 5000);
  // Real synthetic portrait image generated in-page, delivered through the real file input + change event.
  const prepared = await evaluate(`(() => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 800;
    const x = c.getContext('2d');
    x.fillStyle = '#6f8f7f'; x.fillRect(0, 0, 640, 800);
    // shoulders + neck
    x.fillStyle = '#2e4b63'; x.beginPath(); x.ellipse(320, 700, 250, 170, 0, 0, Math.PI * 2); x.fill();
    x.fillStyle = '#d9a588'; x.fillRect(270, 470, 100, 150);
    // hair behind
    x.fillStyle = '#3a2a22'; x.beginPath(); x.ellipse(320, 330, 178, 205, 0, 0, Math.PI * 2); x.fill();
    // face
    x.fillStyle = '#e8b99c'; x.beginPath(); x.ellipse(320, 350, 136, 172, 0, 0, Math.PI * 2); x.fill();
    // fringe
    x.fillStyle = '#3a2a22'; x.beginPath(); x.ellipse(320, 210, 150, 78, 0, 0, Math.PI * 2); x.fill();
    // eyes, brows, nose, mouth
    x.fillStyle = '#2a201c';
    for (const sx of [-54, 54]) {
      x.beginPath(); x.ellipse(320 + sx, 320, 22, 12, 0, 0, Math.PI * 2); x.fill();
      x.beginPath(); x.ellipse(320 + sx, 320, 8, 8, 0, 0, Math.PI * 2); x.fill();
      x.strokeStyle = '#3a2a22'; x.lineWidth = 7; x.beginPath(); x.moveTo(320 + sx - 28, 286); x.quadraticCurveTo(320 + sx, 276, 320 + sx + 28, 286); x.stroke();
    }
    x.fillStyle = '#c98f78'; x.beginPath(); x.ellipse(320, 356, 13, 20, 0, 0, Math.PI * 2); x.fill();
    x.strokeStyle = '#8f4a42'; x.lineWidth = 6; x.beginPath(); x.moveTo(282, 430); x.quadraticCurveTo(320, 442, 358, 430); x.stroke();
    return c.toDataURL('image/png');
  })()`);
  const setFile = await evaluate(`(async () => {
    const dataUrl = ${JSON.stringify(prepared)};
    const blob = await (await fetch(dataUrl)).blob();
    const file = new File([blob], 'synthetic-portrait.png', { type: 'image/png' });
    const input = document.querySelector('#photo-wizard [data-pw-input]');
    const dt = new DataTransfer();
    dt.items.add(file);
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return { bytes: file.size, name: file.name };
  })()`);
  assert.ok(setFile.bytes > 1000, "synthetic PNG delivered via real input");
  await waitFor(() => evaluate("(() => { const n=document.querySelector('#photo-wizard [data-pw-file-note]'); return !!(n && /已选择/.test(n.textContent)); })()"), "file picked", 6000);
  const drop = await evaluate(`(() => {
    const d = document.querySelector('#photo-wizard [data-pw-drop]');
    const c = document.querySelector('#pw-canvas');
    if (!d || !c) return null;
    const ds = getComputedStyle(d);
    const r = d.getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    return {
      hidden: d.hidden,
      display: ds.display,
      visibility: ds.visibility,
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
      canvasRect: { x: cr.x, y: cr.y, w: cr.width, h: cr.height },
      previewSource: c.dataset.previewSource,
    };
  })()`);
  assert.ok(drop);
  assert.equal(drop.hidden, true, "drop overlay hidden after picking");
  assert.equal(drop.display, "none", "computed display none beats .pw-drop flex");
  const covered = drop.rect.w > 0 && drop.rect.h > 0
    && drop.rect.x < drop.canvasRect.x + drop.canvasRect.w && drop.rect.x + drop.rect.w > drop.canvasRect.x
    && drop.rect.y < drop.canvasRect.y + drop.canvasRect.h && drop.rect.y + drop.rect.h > drop.canvasRect.y;
  assert.equal(covered, false, "drop overlay no longer overlaps preview canvas");

  await clickSelector('#photo-wizard [data-pw-consent]');
  await waitFor(() => evaluate("document.querySelector('#photo-wizard [data-pw-start]')?.disabled === false"), "start enabled", 3000);
  const savesBefore = await evaluate("({ writes: window.__b036.storageWrites.length, puts: window.__b036.idbPuts })");
  await clickSelector('#photo-wizard [data-pw-start]');
  await waitFor(() => evaluate("(() => { const t=document.querySelector('#photo-wizard [data-pw-result-title]'); const a=document.querySelector('#photo-wizard [data-pw-apply]'); return !!(t && t.textContent==='检测完成' && a && !a.hidden); })()"), "detection passed", 20000);
  await waitFor(() => evaluate("document.querySelector('#photo-wizard [data-pw-preview-controls]')?.hidden === false"), "preview controls visible", 4000);
  await sleep(120);
  return { savesBefore, prepared };
}

async function caseA012(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await startPage(server);
    const beforeOpen = await storeState();
    assert.equal(beforeOpen.records.length, 0);
    const { savesBefore } = await detectAndOpenResult(server);

    const previewInfo = await evaluate(`(() => {
      const c = document.querySelector('#pw-canvas');
      const ctx = c.getContext('2d');
      const frame = ctx.getImageData(0, 0, c.width, c.height);
      const alphaAt = (x, y) => frame.data[(y * c.width + x) * 4 + 3];
      let nonEmpty = 0;
      for (let i = 3; i < frame.data.length; i += 4) if (frame.data[i] > 0) nonEmpty += 1;
      const style = getComputedStyle(c);
      return {
        source: c.dataset.previewSource,
        rig: c.dataset.previewRig,
        mode: c.dataset.previewMode,
        bg: c.dataset.previewBg,
        cornerAlphas: [alphaAt(1, 1), alphaAt(c.width - 2, 1), alphaAt(1, c.height - 2), alphaAt(c.width - 2, c.height - 2)],
        centerAlpha: alphaAt(Math.floor(c.width / 2), Math.floor(c.height / 2)),
        nonEmpty,
        backgroundImage: style.backgroundImage,
        backgroundColor: style.backgroundColor,
        status: document.querySelector('#photo-wizard [data-pw-preview-status]')?.textContent || '',
        applyHidden: document.querySelector('#photo-wizard [data-pw-apply]')?.hidden,
      };
    })()`);
    assert.equal(previewInfo.source, "rig", "result preview comes from candidate rig");
    assert.ok(previewInfo.rig && previewInfo.rig !== "original", "preview source code is candidate rig: " + previewInfo.rig);
    assert.equal(previewInfo.mode, "result");
    assert.equal(previewInfo.bg, "checker");
    assert.ok(previewInfo.cornerAlphas.every((a) => a <= 16), "transparent result keeps transparent corners: " + JSON.stringify(previewInfo.cornerAlphas));
    assert.ok(previewInfo.centerAlpha > 0 && previewInfo.nonEmpty > 1000, "transparent product actually drawn: " + JSON.stringify({ center: previewInfo.centerAlpha, nonEmpty: previewInfo.nonEmpty }));
    assert.notEqual(previewInfo.backgroundImage, "none", "checker inspection backdrop visible behind transparent canvas");
    assert.equal(previewInfo.applyHidden, false, "still before confirm");

    // Switch inspection backdrop.
    const bgOrder = run === 1 ? ["dark", "light", "checker"] : ["light", "dark", "checker"];
    const bgSeen = [];
    for (const bg of bgOrder) {
      await clickSelector(`#photo-wizard [data-pw-bg="${bg}"]`);
      await waitFor(() => evaluate(`(() => { const c=document.querySelector('#pw-canvas'); return c && c.dataset.previewBg==='${bg}'; })()`), "backdrop " + bg, 3000);
      const style = await evaluate(`(() => { const c=document.querySelector('#pw-canvas'); const s=getComputedStyle(c); return { bg:c.dataset.previewBg, color:s.backgroundColor, image:s.backgroundImage, pressed:document.querySelector('#photo-wizard [data-pw-bg="${bg}"]')?.getAttribute('aria-pressed') }; })()`);
      assert.equal(style.bg, bg);
      assert.equal(style.pressed, "true");
      if (bg === "dark") assert.match(style.color, /rgb\(30, 38, 34\)|rgba\(30, 38, 34/);
      if (bg === "light") assert.match(style.color, /rgb\(244, 241, 232\)/);
      if (bg === "checker") assert.notEqual(style.image, "none");
      bgSeen.push(style);
    }

    // Original vs transparent result source comparison.
    await clickSelector('#photo-wizard [data-pw-view="source"]');
    await waitFor(() => evaluate("document.querySelector('#pw-canvas')?.dataset.previewSource === 'source'"), "source preview", 3000);
    const sourceInfo = await evaluate(`(() => {
      const c=document.querySelector('#pw-canvas'); const ctx=c.getContext('2d');
      const f=ctx.getImageData(0,0,c.width,c.height); const a=(x,y)=>f.data[(y*c.width+x)*4+3];
      return { source:c.dataset.previewSource, rig:c.dataset.previewRig, corners:[a(10,10),a(c.width-10,c.height-10)], center:[f.data[((Math.floor(c.height/2))*c.width+Math.floor(c.width/2))*4+3], f.data[((Math.floor(c.height/2))*c.width+Math.floor(c.width/2))*4]] };
    })()`);
    assert.equal(sourceInfo.source, "source");
    assert.equal(sourceInfo.rig, "original");
    assert.ok(sourceInfo.corners.every((a) => a > 200), "original image is opaque at corners: " + JSON.stringify(sourceInfo.corners));
    await clickSelector('#photo-wizard [data-pw-view="result"]');
    await waitFor(() => evaluate("document.querySelector('#pw-canvas')?.dataset.previewSource === 'rig'"), "result preview restored", 3000);

    async function runAction(button, label, variant) {
      const hashBefore = await evaluate("document.querySelector('#pw-canvas').toDataURL('image/png').length + ':' + document.querySelector('#pw-canvas').dataset.previewFrames");
      const framesBefore = Number(await evaluate("document.querySelector('#pw-canvas').dataset.previewFrames || '0'"));
      const hashes = new Set();
      await clickSelector(`#photo-wizard [data-pw-${button}]`);
      const deadline = Date.now() + 15000;
      let status = "";
      let maxFrames = framesBefore;
      while (Date.now() < deadline) {
        const snap = await evaluate(`(() => {
          const c=document.querySelector('#pw-canvas');
          return { frames:Number(c.dataset.previewFrames||'0'), actions:c.dataset.previewActions||'', status:document.querySelector('#photo-wizard [data-pw-preview-status]')?.textContent||'', url:c.toDataURL('image/png') };
        })()`);
        status = snap.status;
        maxFrames = Math.max(maxFrames, snap.frames);
        let h = 2166136261;
        for (let i = 0; i < snap.url.length; i += 7) { h ^= snap.url.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
        hashes.add(h);
        if (/完成/.test(snap.status)) break;
        await sleep(40);
      }
      assert.match(status, /完成/, "action " + button + " completes: " + status);
      assert.ok(maxFrames - framesBefore >= 3, "dynamic frames advanced for " + button + ": " + (maxFrames - framesBefore));
      const actions = await evaluate("document.querySelector('#pw-canvas').dataset.previewActions || ''");
      if (label === "blink") assert.match(actions, /eyelid/, "eyelid action seen: " + actions);
      if (label === "audition") assert.match(actions, /mouth/, "mouth action seen: " + actions);
      assert.ok(hashes.size >= 2, "visible canvas changed during " + button + " (hashes=" + hashes.size + ")");
      return { status, frames: maxFrames - framesBefore, actions, distinctHashes: hashes.size, hashBefore };
    }

    const order = run === 1 ? [["blink", "blink"], ["audition", "audition"]] : [["audition", "audition"], ["blink", "blink"]];
    const actions = [];
    for (const [button, label] of order) actions.push({ kind: label, ...(await runAction(button, label, run)) });
    const afterAction = await evaluate(`(() => ({
      status: document.querySelector('#photo-wizard [data-pw-preview-status]')?.textContent || '',
      actions: document.querySelector('#pw-canvas')?.dataset.previewActions || '',
      frames: Number(document.querySelector('#pw-canvas')?.dataset.previewFrames || '0'),
      mediaPlays: window.__b036.mediaPlays,
      dialogOpen: document.getElementById('photo-wizard')?.open,
      applyHidden: document.querySelector('#photo-wizard [data-pw-apply]')?.hidden,
    }))()`);
    const allActions = afterAction.actions;
    assert.match(allActions, /eyelid/);
    assert.match(allActions, /mouth/);
    assert.match(allActions, /gaze/);
    assert.equal(afterAction.mediaPlays, 0, "silent audition plays no audio");
    assert.match(actions.find((a) => a.kind === "audition").status, /无声/);
    assert.match(actions.find((a) => a.kind === "audition").status, /未播放音频/);
    assert.equal(afterAction.dialogOpen, true);
    assert.equal(afterAction.applyHidden, false, "not yet confirmed");

    const afterPreview = await evaluate("({ writes: window.__b036.storageWrites.length, puts: window.__b036.idbPuts, pointer: localStorage.getItem('psyche.avatar.current.v1'), look: document.getElementById('avatar')?.dataset.look, savedCards: document.querySelectorAll('#saved-grid .saved-card').length })");
    assert.equal(afterPreview.puts, savesBefore.puts, "preview/actions persisted zero IndexedDB avatar records");
    assert.equal(afterPreview.writes, savesBefore.writes, "preview/actions persisted zero localStorage writes");
    assert.equal(afterPreview.pointer, null, "no current-avatar pointer written before confirm");
    assert.equal(afterPreview.look !== "photo", true, "main stage not switched before confirm");
    const storeAfter = await storeState();
    assert.equal(storeAfter.records.length, 0, "saved store still empty before confirm");
    if (run === 1) await screenshot("A012-run1-preview");

    // Cancel without confirming.
    await clickSelector('#photo-wizard [data-pw-panel="result"] [data-pw-cancel]');
    await waitFor(() => evaluate("document.getElementById('photo-wizard')?.open === false"), "photo wizard closed", 4000);
    const errors = await evaluate("window.__b036.errors.slice()");
    assert.deepEqual(errors, [], "no page errors");

    return {
      variant: run === 1 ? "run1: 棋盘→深→浅→棋盘，原图→结果，先眨眼再试音" : "run2: 浅→深→棋盘，原图→结果，先试音再眨眼",
      previewInfo: { source: previewInfo.source, rig: previewInfo.rig, corners: previewInfo.cornerAlphas, centerAlpha: previewInfo.centerAlpha, nonEmpty: previewInfo.nonEmpty },
      backdropSwitches: bgSeen.map((b) => b.bg),
      sourceComparison: sourceInfo,
      actions,
      finalActions: allActions,
      frames: afterAction.frames,
      persistenceDelta: 0,
      storeRecords: 0,
      cancelled: true,
      modelBoundary: "fixture vision_bundle_b036.mjs (real MediaPipe files absent offline)",
      screenshots: run === 1 ? ["A012-run1-preview"] : [],
    };
  } finally { await server.stop(); }
}

// ------------------------------------------------------------------ A010
async function seedPhotoRecord(label, avatarId, createdAt) {
  return evaluate(`(async () => {
    const m = await import('/web/avatar-preview/v4/avatar-store.mjs');
    const W = 320, H = 400;
    const t = document.createElement('canvas'); t.width = W; t.height = H;
    const tx = t.getContext('2d');
    tx.clearRect(0, 0, W, H);
    tx.fillStyle = '#e6b79a'; tx.beginPath(); tx.ellipse(W / 2, H * 0.46, W * 0.25, H * 0.30, 0, 0, Math.PI * 2); tx.fill();
    tx.fillStyle = '#3a2a22'; tx.beginPath(); tx.ellipse(W / 2, H * 0.20, W * 0.27, H * 0.12, 0, 0, Math.PI * 2); tx.fill();
    tx.fillStyle = '#27415c'; tx.beginPath(); tx.ellipse(W / 2, H * 0.78, W * 0.40, H * 0.20, 0, 0, Math.PI * 2); tx.fill();
    tx.fillStyle = '#2b1d19'; tx.beginPath(); tx.arc(W * 0.42, H * 0.42, 3, 0, Math.PI * 2); tx.fill(); tx.beginPath(); tx.arc(W * 0.58, H * 0.42, 3, 0, Math.PI * 2); tx.fill();
    tx.strokeStyle = '#7a3b35'; tx.lineWidth = 3; tx.beginPath(); tx.arc(W / 2, H * 0.56, 10, 0.1 * Math.PI, 0.9 * Math.PI); tx.stroke();
    const transparentAsset = t.toDataURL('image/png');
    const basis = Math.min(W, H), fw = 0.42 * basis, fh = 1.28 * fw;
    const cx = W * 0.5, cy = H * 0.47;
    const points = Array.from({ length: 478 }, (_, i) => {
      const angle = (i / 478) * Math.PI * 2;
      return [cx + Math.cos(angle) * 0.28 * basis, cy + Math.sin(angle) * 0.28 * basis * 1.15, 0];
    });
    const set = (i, x, y) => { points[i] = [x, y, 0]; };
    set(234, cx - fw / 2, cy); set(454, cx + fw / 2, cy);
    set(10, cx, cy - fh / 2); set(152, cx, cy + fh / 2); set(1, cx, cy);
    const eyeY = cy - fh * 0.14, eyeDx = fw * 0.22, lid = fw * 0.035;
    set(33, cx - eyeDx, eyeY); set(263, cx + eyeDx, eyeY);
    set(159, cx - eyeDx, eyeY - lid); set(145, cx - eyeDx, eyeY + lid);
    set(386, cx + eyeDx, eyeY - lid); set(374, cx + eyeDx, eyeY + lid);
    const mouthY = cy + fh * 0.26;
    set(61, cx - fw * 0.18, mouthY); set(291, cx + fw * 0.18, mouthY);
    set(13, cx, mouthY - fw * 0.01); set(14, cx, mouthY + fw * 0.01);
    const { buildRigManifest } = await import('/web/avatar-preview/v4/avatar-contract.mjs');
    const rigManifest = buildRigManifest({
      source: 'photo', canvas: { width: W, height: H },
      landmarks: { points, width: W, height: H }, rig: { type: 'pr65-webgl2' },
      textures: [{ role: 'face', width: W, height: H, format: 'image/png' }],
    });
    const record = {
      avatarId: ${JSON.stringify(avatarId)}, version: 1, source: 'photo', baseId: 'photo', label: ${JSON.stringify(label)},
      sourceImage: '', previewImage: '', transparentAsset,
      landmarks: { points, width: W, height: H },
      rigManifest,
      quality: { faceConfidence: .8, eyesScore: .85, mouthScore: .85, matteScore: .82, poseScore: .88, occlusionScore: .85, resolutionScore: .8 },
      detection: { manual: false, checks: { matteEdge: true, mouthRig: true, subjectConsistency: true }, issues: [],
        subject: { ok: true, reason: null, centralCoverage: 1, componentRatio: 1, minComponentCoverage: 1 } },
      createdAt: ${createdAt}, updatedAt: ${createdAt},
    };
    await m.saveAvatar(record);
    return record;
  })()`);
}

async function waitPhotoActive(expectedId, timeout = 15000) {
  return await waitFor(async () => {
    const st = await storeState();
    const dom = await evaluate(`(() => ({
      look: document.getElementById('avatar')?.dataset.look || null,
      role: window.__psycheRole ? window.__psycheRole() : null,
      removeHidden: document.getElementById('remove-photo')?.hidden,
      pressed: document.querySelector('#real-looks [data-look="photo"]')?.getAttribute('aria-pressed'),
      status: document.getElementById('look-status')?.textContent || '',
      chooseLabel: document.querySelector('#choose-photo span')?.textContent || '',
    }))()`);
    return st.pointer === expectedId && st.current?.avatarId === expectedId
      && dom.look === "photo" && dom.role === "custom" && dom.removeHidden === false && dom.pressed === "true" ? { st, dom } : null;
  }, "photo active " + expectedId, timeout);
}

async function caseA010(run, baseDir) {
  const server = await startServer(baseDir);
  try {
    await startPage(server);
    if (run === 1) {
      // ---------------- photo branch
      const jia = await seedPhotoRecord("照片甲", "a010-photo-jia", 1000);
      const yi = await seedPhotoRecord("照片乙", "a010-photo-yi", 2000);
      await evaluate(`(async () => { const m = await import('/web/avatar-preview/v4/avatar-store.mjs'); m.setCurrentAvatarId(${JSON.stringify(yi.avatarId)}); return true; })()`);
      await cdp.call("Page.reload", { ignoreCache: true });
      await waitAvatarReady();
      const active1 = await waitPhotoActive(yi.avatarId);
      assert.equal(active1.st.pointer, yi.avatarId, "乙 active before delete");
      const snapshotBefore = JSON.stringify((await storeState()).records.find((r) => r.avatarId === yi.avatarId));

      await ensureCustomDialogOpen();
      await waitFor(() => evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 2"), "two photo cards", 6000);
      const titles = await evaluate("Array.from(document.querySelectorAll('#saved-grid .saved-card .meta b')).map((b)=>b.textContent)");
      assert.deepEqual(titles.slice().sort(), ["照片乙", "照片甲"].sort());
      await evaluate("window.__b036Marker = Math.random()");
      const navBefore = cdp.events.filter((e) => e.method === "Page.frameNavigated" && !e.params?.frame?.parentId).length;

      await clickSelector(`#saved-grid .saved-card[data-avatar-id="${jia.avatarId}"] [data-action="delete"]`);
      await clickSelector(`#saved-grid .saved-card[data-avatar-id="${jia.avatarId}"] [data-action="confirm-delete"]`);
      await waitFor(async () => {
        const st = await storeState();
        const cards = await evaluate("document.querySelectorAll('#saved-grid .saved-card').length");
        return st.records.length === 1 && cards === 1 ? st : null;
      }, "甲 deleted", 6000);
      const afterDelete = await storeState();
      assert.equal(afterDelete.pointer, yi.avatarId, "active pointer stays on 乙");
      assert.equal(afterDelete.current.avatarId, yi.avatarId);
      assert.equal(afterDelete.records.some((r) => r.avatarId === jia.avatarId), false, "甲 gone from store");
      assert.equal(JSON.stringify(afterDelete.records.find((r) => r.avatarId === yi.avatarId)), snapshotBefore, "乙 record object unchanged after deleting 甲");
      assert.deepEqual(afterDelete.pending, []);
      const domAfter = await evaluate(`(() => ({
        look: document.getElementById('avatar')?.dataset.look,
        removeHidden: document.getElementById('remove-photo')?.hidden,
        pressed: document.querySelector('#real-looks [data-look="photo"]')?.getAttribute('aria-pressed'),
        status: document.getElementById('look-status')?.textContent || '',
        chooseLabel: document.querySelector('#choose-photo span')?.textContent || '',
        cards: Array.from(document.querySelectorAll('#saved-grid .saved-card')).map((c) => c.dataset.avatarId),
        restoreButtons: document.querySelectorAll('#saved-grid .saved-card [data-action="restore"]').length,
      }))()`);
      assert.equal(domAfter.look, "photo", "stage still shows 乙 photo");
      assert.equal(domAfter.removeHidden, false, "remove-photo control still visible for 乙");
      assert.equal(domAfter.pressed, "true", "photo choice still selected");
      assert.match(domAfter.status, /照片/);
      assert.deepEqual(domAfter.cards, [yi.avatarId]);
      assert.equal(domAfter.restoreButtons, 1);
      await screenshot("A010-photo-after-delete");

      // Restore ability for 乙 still works (and never navigates).
      await clickSelector(`#saved-grid .saved-card[data-avatar-id="${yi.avatarId}"] [data-action="restore"]`);
      await sleep(900);
      await waitPhotoActive(yi.avatarId);
      const restoreDom = await evaluate(`(() => ({
        marker: window.__b036Marker,
        toast: document.getElementById('toast-title')?.textContent || '',
        look: document.getElementById('avatar')?.dataset.look,
        status: document.getElementById('look-status')?.textContent || '',
      }))()`);
      assert.ok(restoreDom.marker, "restore did not reload the page");
      assert.equal(/恢复失败/.test(restoreDom.toast), false, "restore succeeded without failure toast");
      assert.equal(restoreDom.look, "photo");
      const navAfter = cdp.events.filter((e) => e.method === "Page.frameNavigated" && !e.params?.frame?.parentId).length;
      assert.equal(navAfter, navBefore, "photo delete/restore caused no navigation");

      // Manual refresh + open editor: 乙 still shown, 甲 gone.
      await cdp.call("Page.reload", { ignoreCache: true });
      await waitAvatarReady();
      await waitPhotoActive(yi.avatarId);
      const afterReload = await storeState();
      assert.equal(afterReload.pointer, yi.avatarId, "pointer survives manual refresh");
      assert.equal(JSON.stringify(afterReload.records.find((r) => r.avatarId === yi.avatarId)), snapshotBefore, "乙 record object identical after refresh");
      assert.equal(afterReload.records.some((r) => r.avatarId === jia.avatarId), false);
      await ensureCustomDialogOpen();
      await waitFor(() => evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 1"), "one card after refresh", 6000);
      const afterCards = await evaluate("Array.from(document.querySelectorAll('#saved-grid .saved-card')).map((c) => ({ id:c.dataset.avatarId, title:c.querySelector('.meta b')?.textContent }))");
      assert.deepEqual(afterCards, [{ id: yi.avatarId, title: "照片乙" }]);
      const photoBox = await evaluate(`(() => {
        const c = document.getElementById('avatar');
        const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
        let hits = 0;
        for (let i = 3; i < data.length; i += 6000) if (data[i] > 0) hits += 1;
        return { hits, look: c.dataset.look, hidden: c.hidden };
      })()`);
      assert.ok(photoBox.hits > 0 && photoBox.hidden === false, "乙 photo canvas visibly rendered after refresh: " + JSON.stringify(photoBox));
      const errors = await evaluate("window.__b036.errors.slice()");
      assert.deepEqual(errors, [], "no page errors");
      return {
        variant: "photo: 甲乙照片已存，乙激活；删除甲后乙的指针/记录/画面/恢复与刷新保持",
        deletedId: jia.avatarId,
        keptId: yi.avatarId,
        pointerAfterDelete: afterDelete.pointer,
        pointerAfterRefresh: afterReload.pointer,
        recordObjectUnchanged: JSON.stringify(afterReload.records.find((r) => r.avatarId === yi.avatarId)) === snapshotBefore,
        restoreSuccessCount: 1,
        cardsAfterRefresh: afterCards,
        navigationDelta: navAfter - navBefore,
        renderedPixels: photoBox.hits,
        screenshots: ["A010-photo-after-delete"],
      };
    }

    // ---------------- 3D branch
    const jia = await createSculptRecord({ base: "male" });
    let yi = await createSculptRecord({ base: "female" });
    assert.notEqual(jia.avatarId, yi.avatarId, "two distinct 3D archives exist");
    let state = await storeState();
    assert.equal(state.records.length, 2);
    assert.equal(state.pointer, yi.avatarId, "乙 is active after second save");
    const snapshotBefore = JSON.stringify(state.records.find((r) => r.avatarId === yi.avatarId));
    const forgeBefore = await evaluate("(() => { try { return JSON.parse(localStorage.getItem('psyche-forge-v1')); } catch (e) { return null; } })()");
    assert.deepEqual(forgeBefore, yi.rigManifest.recipe);
    const activeBefore = await evaluate(`(() => ({
      role: window.__psycheRole(),
      look: document.getElementById('avatar')?.dataset.look,
      humanHidden: document.getElementById('human-stage')?.hidden,
      marker: (window.__b036Marker = Math.random()),
      cards: document.querySelectorAll('#saved-grid .saved-card').length,
    }))()`);
    assert.equal(activeBefore.role, "custom");
    assert.equal(activeBefore.look, "custom");
    assert.equal(activeBefore.humanHidden, false);
    assert.equal(activeBefore.cards, 2);

    await clickSelector(`#saved-grid .saved-card[data-avatar-id="${jia.avatarId}"] [data-action="delete"]`);
    await clickSelector(`#saved-grid .saved-card[data-avatar-id="${jia.avatarId}"] [data-action="confirm-delete"]`);
    await waitFor(async () => {
      const st = await storeState();
      const cards = await evaluate("document.querySelectorAll('#saved-grid .saved-card').length");
      return st.records.length === 1 && cards === 1 ? st : null;
    }, "3D 甲 deleted", 6000);
    await sleep(150);
    state = await storeState();
    assert.equal(state.pointer, yi.avatarId, "active pointer stays on 3D 乙");
    assert.equal(state.records.some((r) => r.avatarId === jia.avatarId), false, "甲 gone from store");
    assert.equal(JSON.stringify(state.records.find((r) => r.avatarId === yi.avatarId)), snapshotBefore, "乙 record object unchanged after deleting 甲");
    assert.deepEqual(state.pending, []);
    const forgeAfter = await evaluate("(() => { try { return JSON.parse(localStorage.getItem('psyche-forge-v1')); } catch (e) { return null; } })()");
    assert.deepEqual(forgeAfter, yi.rigManifest.recipe, "乙 active 3D recipe preserved");
    const domAfter = await evaluate(`(() => {
      const c = document.getElementById('human-stage');
      let hits = 0;
      try { const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; for (let i = 3; i < d.length; i += 4000) if (d[i] > 0) hits += 1; } catch (error) {}
      return {
        role: window.__psycheRole(),
        look: document.getElementById('avatar')?.dataset.look,
        humanHidden: c?.hidden,
        hits,
        toast: document.getElementById('toast-title')?.textContent || '',
        cards: Array.from(document.querySelectorAll('#saved-grid .saved-card')).map((x) => x.dataset.avatarId),
        restoreButtons: document.querySelectorAll('#saved-grid .saved-card [data-action="restore"]').length,
      };
    })()`);
    assert.equal(domAfter.role, "custom");
    assert.equal(domAfter.look, "custom", "stage still renders 3D 乙");
    assert.equal(domAfter.humanHidden, false);
    assert.ok(domAfter.hits > 0, "3D 乙 still visibly drawn: " + domAfter.hits);
    assert.deepEqual(domAfter.cards, [yi.avatarId]);
    assert.equal(domAfter.restoreButtons, 1);
    assert.equal(/删除未完成/.test(domAfter.toast), false);
    await screenshot("A010-sculpt-after-delete");

    // Restore ability for 乙 remains (in-place, no navigation).
    const navBefore = cdp.events.filter((e) => e.method === "Page.frameNavigated" && !e.params?.frame?.parentId).length;
    await clickSelector(`#saved-grid .saved-card[data-avatar-id="${yi.avatarId}"] [data-action="restore"]`);
    await sleep(1500);
    await waitFor(async () => {
      const dom = await evaluate(`(() => ({ role: window.__psycheRole(), look: document.getElementById('avatar')?.dataset.look, hidden: document.getElementById('human-stage')?.hidden, marker: window.__b036Marker, toast: document.getElementById('toast-title')?.textContent || '' }))()`);
      const st = await storeState();
      return st.pointer === yi.avatarId && dom.role === "custom" && dom.look === "custom" && dom.hidden === false ? { dom, st } : null;
    }, "3D 乙 restore succeeds", 8000);
    const restoreInfo = await evaluate("({ marker: window.__b036Marker, toast: document.getElementById('toast-title')?.textContent || '' })");
    assert.equal(restoreInfo.marker, activeBefore.marker, "3D restore did not reload");
    assert.equal(/无法恢复|失败/.test(restoreInfo.toast), false);
    const forgeRestored = await evaluate("(() => { try { return JSON.parse(localStorage.getItem('psyche-forge-v1')); } catch (e) { return null; } })()");
    assert.deepEqual(forgeRestored, yi.rigManifest.recipe);
    const navAfterRestore = cdp.events.filter((e) => e.method === "Page.frameNavigated" && !e.params?.frame?.parentId).length;
    assert.equal(navAfterRestore, navBefore, "3D restore caused no navigation");

    // Manual refresh + reopen editor.
    await cdp.call("Page.reload", { ignoreCache: true });
    await waitAvatarReady();
    await waitFor(() => evaluate(`(() => { const c=document.getElementById('avatar'); const s=document.getElementById('human-stage'); return !!(c && c.dataset.look==='custom' && s && !s.hidden && window.__psycheRole && window.__psycheRole()==='custom'); })()`), "3D 乙 restored after refresh", 18000);
    await sleep(300);
    state = await storeState();
    assert.equal(state.pointer, yi.avatarId, "pointer survives refresh");
    assert.equal(JSON.stringify(state.records.find((r) => r.avatarId === yi.avatarId)), snapshotBefore, "乙 record identical after refresh");
    assert.equal(state.records.some((r) => r.avatarId === jia.avatarId), false);
    const forgeReload = await evaluate("(() => { try { return JSON.parse(localStorage.getItem('psyche-forge-v1')); } catch (e) { return null; } })()");
    assert.deepEqual(forgeReload, yi.rigManifest.recipe);
    await ensureCustomDialogOpen();
    await waitFor(() => evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 1"), "one 3D card after refresh", 6000);
    const afterCards = await evaluate("Array.from(document.querySelectorAll('#saved-grid .saved-card')).map((c) => c.dataset.avatarId)");
    assert.deepEqual(afterCards, [yi.avatarId]);
    await closeCustomDialog();
    const errors = await evaluate("window.__b036.errors.slice()");
    assert.deepEqual(errors, [], "no page errors");
    return {
      variant: "3D: 甲乙3D已存，乙激活；删除甲后乙的指针/配方/画面/恢复与刷新保持",
      deletedId: jia.avatarId,
      keptId: yi.avatarId,
      pointerAfterDelete: state.pointer,
      pointerAfterRefresh: state.pointer,
      recordObjectUnchanged: JSON.stringify(state.records.find((r) => r.avatarId === yi.avatarId)) === snapshotBefore,
      restoreSuccessCount: 1,
      cardsAfterRefresh: afterCards,
      navigationDeltaDuringRestore: navAfterRestore - navBefore,
      rendered3dPixels: domAfter.hits,
      screenshots: ["A010-sculpt-after-delete"],
    };
  } finally { await server.stop(); }
}

const RUNNERS = { A010: caseA010, A012: caseA012, A015: caseA015 };

await mkdir(runtimeRoot, { recursive: true });
const tmpBase = await mkdtemp(join(runtimeRoot, "pb-"));
const profile = await mkdtemp(join(runtimeRoot, "pbr-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-extensions", "--disable-background-timer-throttling", "--autoplay-policy=no-user-gesture-required",
  "--mute-audio", "--window-size=1600,900", "--remote-debugging-port=0",
  "--user-data-dir=" + profile,
  "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist",
  "about:blank",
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
  await cdp.call("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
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
        try {
          debug = await evaluate(`(() => ({
            url: location.href,
            role: window.__psycheRole ? window.__psycheRole() : null,
            look: document.getElementById('avatar')?.dataset.look || null,
            dialog: document.getElementById('custom-dialog')?.open,
            sculptOpen: document.getElementById('sculpt-dialog')?.open,
            sculptLoading: document.getElementById('forge-loading')?.textContent || '',
            sculptLoadingHidden: document.getElementById('forge-loading')?.hidden,
            saveDisabled: document.getElementById('save-face')?.disabled,
            basesDisabled: Array.from(document.querySelectorAll('#bases button')).map((b) => b.disabled),
            lookStatus: document.getElementById('look-status')?.textContent || '',
            wizard: document.getElementById('photo-wizard')?.open,
            wizardText: (document.getElementById('photo-wizard')?.innerText || '').slice(0, 500),
            previewStatus: document.querySelector('#photo-wizard [data-pw-preview-status]')?.textContent || '',
            previewFrames: document.getElementById('pw-canvas')?.dataset.previewFrames || '',
            previewActions: document.getElementById('pw-canvas')?.dataset.previewActions || '',
            previewSource: document.getElementById('pw-canvas')?.dataset.previewSource || '',
            toast: [document.getElementById('toast-title')?.textContent, document.getElementById('toast-text')?.textContent],
            errors: (window.__b036 && window.__b036.errors || []).slice(),
          }))()`);
        } catch (debugError) { debug = { debugError: String(debugError) }; }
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
