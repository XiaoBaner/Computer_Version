// B041 P0 browser acceptance in real headless Chrome (CDP) against the real
// Flask app, the real production v4 wizard and the real local MediaPipe
// FaceLandmarker + SelfieSegmenter models (installed by tools/setup_photo_fit.py
// into web/avatar-preview/forge/models, verified by /ready SHA-256 preflight).
//
// Covers:
//   A061  real-entry positive photo flow: select -> consent -> detect -> result
//         preview -> confirm/save -> reload restore -> delete + readback.
//   A062  six balanced negative classes through the same real model/entry:
//         must block apply, show actionable guidance and keep the old avatar.
//   A073  revoke draft authorization mid-detect / after result / by unchecking
//         consent -> draft invalid immediately, zero late commits; delete a
//         stored target archive, keep the other archive intact, restart Chrome
//         (same profile) and verify the deleted archive never returns.
//
// 开发验证降轮次（2026-12-24 用户授权）：原 runs A061=30, A062=30, A073=5。
//   A061 -> 3 representative distinct fictional repo portraits (psyche/lin/tang;
//           formal 30-sample authorized-photo panel & 27/30 gate NOT executed).
//   A062 -> 6 representative negatives, one per balanced class.
//   A073 -> 1 full browser sequence incl. real Chrome restart.
// The frozen cases/avatar.tsv is not modified.
//
// Usage: node tests/browser/b041_browser.mjs [--case=A061,A062,A073]
//          [--runtime=<dir>] [--shots=<dir>] [--out=<file>] [--keep-runtime]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const root = resolve(args.root || join(here, "..", ".."));
const runtimeRoot = resolve(args.runtime || join(root, ".b041-runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
await mkdir(runtimeRoot, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));
assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b034_server.py")), "缺少可复用的 b034_server.py（真实 Flask 应用）");
assert.ok(existsSync(join(root, "web", "avatar-preview", "forge", "models", "vision_bundle.mjs")),
  "缺少本机照片模型：先运行 python tools/setup_photo_fit.py 安装到 web/avatar-preview/forge/models");

const PLAN = { A061: 3, A062: 6, A073: 1 };
const cases = args.case ? args.case.split(",").map((s) => s.trim()).filter(Boolean) : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

async function waitFor(check, label, timeout = 15000, interval = 40) {
  const deadline = performance.now() + timeout;
  let last;
  while (performance.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) { last = String((error && error.stack) || error); }
    await sleep(interval);
  }
  throw new Error("Timed out waiting for " + label + " (last=" + JSON.stringify(last) + ")");
}

// ---------------------------------------------------------------- CDP helpers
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
  ws.addEventListener("close", () => {
    for (const callback of pending.values()) {
      callback({ error: { message: "DevTools connection closed" } });
    }
    pending.clear();
  });
  return {
    call(method, params = {}) {
      return new Promise((resolveCall, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error("DevTools request timed out: " + method));
        }, 120000);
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

const state = { cdp: null, browser: null, profile: null, origin: null };

async function launchChrome() {
  const profile = state.profile;
  try { await rm(join(profile, "DevToolsActivePort"), { force: true }); } catch (error) {}
  const browser = spawn(chrome, [
    "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
    "--disable-extensions", "--disable-background-timer-throttling", "--autoplay-policy=no-user-gesture-required",
    "--enable-unsafe-swiftshader", "--use-angle=swiftshader",
    "--window-size=1600,900", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
  ], { windowsHide: true, stdio: "ignore" });
  state.browser = browser;
  const debugPort = await waitFor(async () => {
    try { return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0]; }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "DevToolsActivePort", 15000);
  const targets = await waitFor(async () => {
    try {
      const list = await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json();
      return list.find((target) => target.type === "page")?.webSocketDebuggerUrl ? list : null;
    } catch (error) { return null; }
  }, "DevTools target", 10000);
  const cdp = await openCdp(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  state.cdp = cdp;
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("DOM.enable");
  await cdp.call("Emulation.setDeviceMetricsOverride", { width: 1600, height: 900, deviceScaleFactor: 1, mobile: false });
  return cdp;
}

async function closeChrome() {
  const browser = state.browser;
  const cdp = state.cdp;
  state.browser = null;
  state.cdp = null;
  if (!browser) return;
  const exited = new Promise((resolveExit) => browser.once("exit", resolveExit));
  try { await Promise.race([cdp?.call("Browser.close"), sleep(1500)]); } catch (error) {}
  try { cdp?.close(); } catch (error) {}
  const done = await Promise.race([exited.then(() => true), sleep(4000).then(() => false)]);
  if (!done) {
    try { browser.kill(); } catch (error) {}
    try { spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch (error) {}
    await Promise.race([exited, sleep(2000)]);
  }
  await sleep(500);
}

async function evaluate(expression, userGesture = false) {
  const reply = await state.cdp.call("Runtime.evaluate", {
    expression, returnByValue: true, awaitPromise: true, userGesture,
  });
  if (reply.exceptionDetails) {
    throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
  }
  return reply.result.value;
}

async function mouseClick(x, y) {
  const common = { x, y, button: "left", clickCount: 1, pointerType: "mouse" };
  await state.cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await sleep(40);
  await state.cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", ...common });
  await state.cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...common });
}

async function locateElement(selector, { text = null, index = 0 } = {}) {
  return evaluate(`(async () => {
    const wantedText = ${JSON.stringify(text)};
    let els = [...document.querySelectorAll(${JSON.stringify(selector)})];
    if (wantedText !== null) els = els.filter((el) => (el.textContent || '').trim() === wantedText);
    let usable = 0;
    for (const el of els) {
      const style = getComputedStyle(el);
      if (el.disabled || el.hidden || style.display === 'none' || style.visibility === 'hidden') continue;
      const dialog = el.closest('dialog');
      if (dialog && !dialog.open) continue;
      if (el.closest('[hidden]')) continue;
      usable += 1;
      if (usable - 1 !== ${index}) continue;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rect = el.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hitEl = document.elementFromPoint(x, y);
      const hitOk = !!(hitEl && (hitEl === el || el.contains(hitEl)));
      return { ok: true, x, y, hitOk,
        hit: hitEl ? ((hitEl.id ? '#' + hitEl.id : '') + hitEl.tagName + '.' + String(hitEl.className || '').slice(0, 40)) : null,
        text: (el.innerText || el.textContent || '').trim().slice(0, 100), tag: el.tagName };
    }
    return { ok: false, total: els.length, usable };
  })()`);
}

async function hitMatches(selector, options, x, y) {
  return evaluate(`(() => {
    const wantedText = ${JSON.stringify(options.text ?? null)};
    let els = [...document.querySelectorAll(${JSON.stringify(selector)})];
    if (wantedText !== null) els = els.filter((el) => (el.textContent || '').trim() === wantedText);
    let usable = 0;
    for (const el of els) {
      const style = getComputedStyle(el);
      if (el.disabled || el.hidden || style.display === 'none' || style.visibility === 'hidden') continue;
      const dialog = el.closest('dialog');
      if (dialog && !dialog.open) continue;
      if (el.closest('[hidden]')) continue;
      usable += 1;
      if (usable - 1 !== ${options.index ?? 0}) continue;
      const hit = document.elementFromPoint(${x}, ${y});
      return !!(hit && (hit === el || el.contains(hit)));
    }
    return false;
  })()`);
}

async function click(selector, options = {}) {
  let lastInfo = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const info = await locateElement(selector, options);
    lastInfo = info;
    if (!info.ok) { await sleep(120); continue; }
    if (!info.hitOk) { await sleep(120); continue; }
    await state.cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y });
    await sleep(30);
    if (!(await hitMatches(selector, options, info.x, info.y))) { await sleep(120); continue; }
    const common = { x: info.x, y: info.y, button: "left", clickCount: 1, pointerType: "mouse" };
    await state.cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", ...common });
    await state.cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...common });
    return info;
  }
  assert.fail("could not reliably click " + selector + " " + JSON.stringify(options) + ": " + JSON.stringify(lastInfo));
}

async function clickByText(selector, text) {
  return click(selector, { text });
}

async function setFileInput(selector, filePath) {
  const node = await state.cdp.call("Runtime.evaluate", {
    expression: "document.querySelector(" + JSON.stringify(selector) + ")",
  });
  assert.ok(node.result?.objectId, "file input exists: " + selector);
  await state.cdp.call("DOM.setFileInputFiles", { files: [filePath], objectId: node.result.objectId });
}

async function screenshot(name) {
  if (!shotsDir) return null;
  const result = await state.cdp.call("Page.captureScreenshot", { format: "png" });
  const path = join(shotsDir, name);
  await writeFile(path, Buffer.from(result.data, "base64"));
  return path;
}

async function navigateUser() {
  await state.cdp.call("Page.navigate", { url: state.origin + "/user" });
  await waitFor(() => evaluate("!!(window.__psycheOpenCustom && document.getElementById('avatar')?.dataset.look)"),
    "v4 shell ready", 20000, 120);
}

async function waitPageShell() {
  await waitFor(() => evaluate("!!(document.getElementById('menu-role') && document.getElementById('avatar'))"),
    "v4 shell", 15000, 100);
}

// ------------------------------------------------------------ page snapshots
async function pageSnapshot() {
  return evaluate(`(async () => {
    const readRows = async () => {
      const req = indexedDB.open('psyche-avatars-v1', 1);
      const db = await new Promise((res) => { req.onsuccess = () => res(req.result); req.onerror = () => res(null); });
      if (!db) return [];
      if (!db.objectStoreNames.contains('avatars')) { db.close(); return []; }
      const rows = await new Promise((res) => {
        const tx = db.transaction('avatars', 'readonly');
        const q = tx.objectStore('avatars').getAll();
        q.onsuccess = () => res(q.result || []); q.onerror = () => res([]);
      });
      db.close();
      return rows;
    };
    const sha = async (text) => {
      const buf = new TextEncoder().encode(text || '');
      const digest = await crypto.subtle.digest('SHA-256', buf);
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    };
    const raw = await readRows();
    const rows = [];
    for (const r of raw) {
      rows.push({
        avatarId: r.avatarId, baseId: r.baseId || null, source: r.source, version: r.version,
        label: r.label || null, createdAt: r.createdAt || null, updatedAt: r.updatedAt || null,
        rigType: r.rigManifest?.type || null, rigVersion: r.rigManifest?.version ?? null,
        points: r.landmarks?.points?.length || 0, anchors: r.landmarks?.anchors || r.rigManifest?.anchors || null,
        checks: r.detection?.checks || null, quality: r.quality || null,
        transparentLen: (r.transparentAsset || '').length, previewLen: (r.previewImage || '').length,
        assetDigest: await sha(r.transparentAsset || ''),
        contentDigest: await sha([
          r.transparentAsset || '', r.landmarks?.points?.length || 0,
          JSON.stringify(r.landmarks?.anchors || r.rigManifest?.anchors || {}),
          JSON.stringify(r.detection?.checks || {}), JSON.stringify(r.quality || {}),
        ].join('|')),
      });
    }
    let currentId = null;
    try { currentId = (await import('/web/avatar-preview/v4/avatar-store.mjs')).getCurrentAvatarId(); } catch (error) {}
    const cards = [...document.querySelectorAll('#saved-grid .saved-card')].map((card) => ({
      title: card.querySelector('b')?.textContent || '',
      sub: card.querySelector('small')?.textContent || '',
      buttons: [...card.querySelectorAll('button')].map((b) => b.textContent.trim()),
      previewLen: (card.querySelector('img')?.getAttribute('src') || '').length,
    }));
    return {
      rows,
      cards,
      currentId,
      currentOpen: document.getElementById('avatar')?.dataset.look || null,
      savedHidden: document.getElementById('saved-avatars')?.hidden ?? null,
      lookStatus: document.getElementById('look-status')?.textContent || '',
      qualityNote: document.getElementById('avatar-quality')?.textContent || '',
      role: window.__psycheRole ? window.__psycheRole() : null,
      customOpen: document.getElementById('custom-dialog')?.open === true,
      wizardOpen: document.getElementById('photo-wizard')?.open === true,
      settingsOpen: document.getElementById('looks-settings')?.open === true,
      dialogHeight: Math.round(document.getElementById('custom-dialog')?.getBoundingClientRect().height || 0),
    };
  })()`);
}

async function canvasInfo() {
  return evaluate(`(() => {
    const c = document.getElementById('avatar');
    if (!c || !c.getContext) return null;
    const ctx = c.getContext('2d');
    const data = ctx.getImageData(0, 0, c.width, c.height).data;
    let sampled = 0, opaque = 0, colored = 0;
    for (let i = 0; i < data.length; i += 4 * 17) {
      sampled += 1;
      if (data[i + 3] > 200) opaque += 1;
      if (data[i + 3] > 200 && (Math.abs(data[i] - data[i + 1]) > 10 || Math.abs(data[i + 1] - data[i + 2]) > 10)) colored += 1;
    }
    return { look: c.dataset.look || null, width: c.width, height: c.height, sampled, opaque, colored };
  })()`);
}

async function previewCanvasInfo() {
  return evaluate(`(() => {
    const c = document.querySelector('#photo-wizard #pw-canvas');
    if (!c) return null;
    const data = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let sampled = 0, opaque = 0;
    for (let i = 0; i < data.length; i += 4 * 7) {
      sampled += 1;
      if (data[i + 3] > 240) opaque += 1;
    }
    return { width: c.width, height: c.height, sampled, opaque };
  })()`);
}

async function findCardIndex(avatarId) {
  return evaluate(`(async () => {
    const req = indexedDB.open('psyche-avatars-v1', 1);
    const db = await new Promise((res) => { req.onsuccess = () => res(req.result); req.onerror = () => res(null); });
    if (!db) return -1;
    const rows = await new Promise((res) => {
      const tx = db.transaction('avatars', 'readonly'); const q = tx.objectStore('avatars').getAll();
      q.onsuccess = () => res(q.result || []); q.onerror = () => res([]);
    });
    db.close();
    const target = rows.find((r) => r.avatarId === ${JSON.stringify(avatarId)});
    if (!target) return -1;
    const cards = [...document.querySelectorAll('#saved-grid .saved-card')];
    return cards.findIndex((card) => (card.querySelector('img')?.getAttribute('src') || '') === target.previewImage);
  })()`);
}

async function clearAvatarDomain() {
  await evaluate(`(async () => {
    const req = indexedDB.open('psyche-avatars-v1', 1);
    const db = await new Promise((res) => { req.onsuccess = () => res(req.result); req.onerror = () => res(null); });
    if (db) {
      if (!db.objectStoreNames.contains('avatars')) {
        db.close();
      } else {
        await new Promise((res) => {
          const tx = db.transaction('avatars', 'readwrite');
          tx.objectStore('avatars').clear();
          tx.oncomplete = tx.onerror = tx.onabort = () => res();
        });
        db.close();
      }
    }
    try { (await import('/web/avatar-preview/v4/avatar-store.mjs')).setCurrentAvatarId(null); } catch (error) {}
    for (const key of Object.keys(localStorage)) {
      const value = localStorage.getItem(key) || '';
      if (value.includes('local-photo-') || value.includes('local-sculpt-') || value.includes('"avatarId"')) {
        localStorage.removeItem(key);
      }
    }
    return true;
  })()`);
}

// ------------------------------------------------------------ wizard driving
async function openCustomDialog() {
  const open = await evaluate("document.getElementById('custom-dialog')?.open === true");
  if (open) return;
  await click("#menu-role");
  await waitFor(() => evaluate("(() => { const el=document.getElementById('role-popover'); return !!(el && !el.hidden && document.getElementById('role-custom-open')); })()"),
    "role popover", 5000);
  await click("#role-custom-open");
  await waitFor(() => evaluate("document.getElementById('custom-dialog')?.open === true"), "custom dialog open", 5000);
  await sleep(300); // let the dialog open animation settle before coordinate clicks
  // The details panel can start collapsed if the opening click bubbles to the
  // outside-click closer before the toggle handler re-opens it; expand it the
  // same way a user would.
  let expanded = await evaluate("document.getElementById('looks-settings')?.open === true");
  if (!expanded) {
    await click("#looks-settings > summary");
    await waitFor(() => evaluate("document.getElementById('looks-settings')?.open === true"), "looks settings expanded", 3000);
    await sleep(150);
  }
}

async function closeCustomDialog() {
  const open = await evaluate("document.getElementById('custom-dialog')?.open === true");
  if (!open) return;
  await evaluate("window.__b041Click = null; document.addEventListener('click', (e) => { window.__b041Click = { tag: e.target.tagName, id: e.target.id, cls: String(e.target.className || '').slice(0, 50), x: e.clientX, y: e.clientY }; }, { capture: true, once: true }); true");
  const info = await click("#custom-dialog [data-custom-close]");
  await sleep(300);
  const after = await evaluate(`(() => {
    const d = document.getElementById('custom-dialog');
    const w = document.getElementById('photo-wizard');
    return { open: d?.open === true, wizOpen: w?.open === true, click: window.__b041Click || null,
      atPoint: document.elementsFromPoint(${info.x}, ${info.y}).slice(0, 5).map((e) => (e.id ? '#' + e.id : '') + e.tagName + '.' + String(e.className || '').slice(0, 30)),
      active: document.activeElement?.id || document.activeElement?.tagName };
  })()`);
  if (after.open) throw new Error("custom dialog did not close: " + JSON.stringify({ info, after }));
}

async function ensureChooserVisible() {
  let last = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    last = await evaluate(`(async () => {
      const d = document.getElementById('custom-dialog');
      const s = d?.querySelector('#looks-settings');
      const b = d?.querySelector('#choose-photo');
      if (!d || !d.open || !b) return { ok: false, why: 'missing dialog/chooser' };
      b.scrollIntoView({ block: 'center', inline: 'center' });
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const rr = b.getBoundingClientRect();
      const hit = document.elementFromPoint(rr.left + rr.width / 2, rr.top + rr.height / 2);
      const c = s?.querySelector('.settings-content');
      const cs = c ? getComputedStyle(c) : null;
      const dr = d.getBoundingClientRect();
      return { ok: !!(hit && (hit === b || b.contains(hit))), settingsOpen: s?.open,
        hasOpenAttr: s?.hasAttribute('open'), contentDisplay: cs?.display || null,
        contentPos: cs?.position || null, contentH: Math.round(c?.getBoundingClientRect().height || 0),
        dlgH: Math.round(dr.height), dlgTop: Math.round(dr.top), dlgOverflow: getComputedStyle(d).overflow,
        dlgPos: getComputedStyle(d).position,
        btn: [Math.round(rr.left), Math.round(rr.top), Math.round(rr.width), Math.round(rr.height)],
        hit: hit ? ((hit.id ? '#' + hit.id : '') + hit.tagName) : null };
    })()`);
    if (last.ok) return last;
    // Force a real layout pass by toggling 形象选择 open/closed like a user.
    const summary = await locateElement("#looks-settings > summary");
    if (summary.ok && summary.hitOk) {
      await mouseClick(summary.x, summary.y);
    } else {
      await evaluate("(() => { const s=document.getElementById('looks-settings'); if (s) s.open = !s.open; return true; })()");
    }
    await sleep(250);
  }
  throw new Error("custom dialog photo chooser not clickable: " + JSON.stringify(last));
}

async function openWizard() {
  await openCustomDialog();
  const already = await evaluate("document.getElementById('photo-wizard')?.open === true");
  if (!already) {
    await ensureChooserVisible();
    await click("#choose-photo");
  }
  await waitFor(() => evaluate(`(() => {
    const d = document.getElementById('photo-wizard');
    const m = d?.querySelector('[data-pw-models]');
    return !!(d && d.open && m && m.textContent && !m.textContent.includes('正在检查'));
  })()`), "photo wizard models preflight", 20000);
  const modelText = await evaluate("document.querySelector('#photo-wizard [data-pw-models]').textContent || ''");
  assert.match(modelText, /已就绪|哈希校验通过/, "本地照片模型必须就绪: " + modelText);
  return modelText;
}

async function pickPhotoInWizard(filePath) {
  const name = basename(filePath);
  await setFileInput("#photo-wizard [data-pw-input]", filePath);
  await waitFor(() => evaluate(`(() => {
    const n = document.querySelector('#photo-wizard [data-pw-file-note]');
    return !!(n && n.textContent.includes(${JSON.stringify("已选择：" + name)}));
  })()`), "file picked " + name, 12000, 60);
  const dropInfo = await evaluate(`(() => {
    const d = document.querySelector('#photo-wizard [data-pw-drop]');
    return { hidden: d.hidden, display: getComputedStyle(d).display };
  })()`);
  assert.equal(dropInfo.hidden, true, "选图后拖放遮罩隐藏");
  assert.equal(await evaluate("document.querySelector('#photo-wizard [data-pw-start]').disabled"), true,
    "未授权前开始检测禁用");
  await click("#photo-wizard [data-pw-consent]");
  assert.equal(await evaluate("document.querySelector('#photo-wizard [data-pw-consent]').checked"), true);
  assert.equal(await evaluate("document.querySelector('#photo-wizard [data-pw-start]').disabled"), false,
    "授权后开始检测可用");
}

async function waitDetectResult(timeout = 120000) {
  await waitFor(() => evaluate(`(() => {
    const panel = document.querySelector('#photo-wizard [data-pw-panel="result"]');
    const msg = document.querySelector('#photo-wizard [data-pw-result-msg]');
    return !!(panel && !panel.hidden && msg && msg.textContent);
  })()`), "detect result panel", timeout, 150);
  return evaluate(`(() => {
    const q = (sel) => document.querySelector('#photo-wizard ' + sel);
    return {
      title: q('[data-pw-result-title]')?.textContent || '',
      msg: q('[data-pw-result-msg]')?.textContent || '',
      error: q('[data-pw-result-msg]')?.dataset.error || '',
      quality: q('[data-pw-quality]')?.textContent || '',
      steps: [...document.querySelectorAll('#photo-wizard [data-pw-result-steps] li')].map((li) => ({
        text: li.textContent.replace(/\\s+/g, ' ').trim(), cls: li.className,
      })),
      applyHidden: q('[data-pw-apply]')?.hidden ?? null,
      retryHidden: q('[data-pw-retry]')?.hidden ?? null,
      resultPanelVisible: !!q('[data-pw-panel="result"]') && !q('[data-pw-panel="result"]').hidden,
    };
  })()`);
}

async function startDetectAndWait(timeout = 120000) {
  const t0 = Date.now();
  await click("#photo-wizard [data-pw-start]");
  const res = await waitDetectResult(timeout);
  res.elapsedMs = Date.now() - t0;
  res.preview = await previewCanvasInfo();
  return res;
}

async function waitSavedPhoto(expectedCount, previousIds = [], timeout = 30000) {
  const snap = await waitFor(async () => {
    const current = await pageSnapshot();
    const newRows = current.rows.filter((r) => !previousIds.includes(r.avatarId));
    if (current.rows.length !== expectedCount || newRows.length < 1) return null;
    if (!current.currentId || !current.rows.some((r) => r.avatarId === current.currentId)) return null;
    if (current.cards.length < expectedCount) return null;
    return current;
  }, "saved photo record count=" + expectedCount, timeout, 150);
  return snap;
}

// -------------------------------------------------------------- case runners
async function caseA061(ctx) {
  await navigateUser();
  await clearAvatarDomain();
  await navigateUser();
  const positives = ctx.samples.filter((s) => s.kind === "positive");
  assert.equal(positives.length, 3, "3 representative positive samples");
  const runs = [];
  for (const [index, sample] of positives.entries()) {
    const phases = {};
    let t = Date.now();
    await openWizard();
    phases.openWizardMs = Date.now() - t;
    t = Date.now();
    await pickPhotoInWizard(sample.file);
    phases.pickConsentMs = Date.now() - t;
    t = Date.now();
    const result = await startDetectAndWait();
    phases.detectMs = Date.now() - t;
    assert.equal(result.error, "false", sample.name + " detection should succeed: " + JSON.stringify(result));
    assert.equal(result.title, "检测完成", sample.name + " result title");
    assert.equal(result.applyHidden, false, sample.name + " apply visible");
    assert.ok(result.steps.length === 7 && result.steps.every((s) => s.text.includes("通过")),
      sample.name + " all seven stages pass: " + JSON.stringify(result.steps));
    assert.ok(result.preview && result.preview.opaque > 500,
      sample.name + " candidate preview canvas shows the processed image: " + JSON.stringify(result.preview));
    if (index === 0) await screenshot("A061-run1-result-preview.png");
    t = Date.now();
    await click("#photo-wizard [data-pw-apply]");
    await waitFor(() => evaluate("document.getElementById('photo-wizard')?.open !== true"), "wizard closed after apply", 6000);
    await waitFor(() => evaluate("document.querySelector('#avatar')?.dataset.look === 'photo'"), "photo look active", 15000, 100);
    const saved = await waitSavedPhoto(1, []);
    phases.applySaveMs = Date.now() - t;
    const row = saved.rows[0];
    assert.equal(row.source, "photo");
    assert.equal(row.rigType, "pr65-webgl2");
    assert.equal(row.rigVersion, 2);
    assert.equal(row.points, 468);
    assert.equal(row.checks?.matteEdge, true);
    assert.equal(row.checks?.mouthRig, true);
    assert.ok(row.transparentLen > 100000, "transparent asset persisted");
    assert.equal(saved.currentId, row.avatarId);
    assert.equal(saved.cards.length, 1, "one saved card visible");
    const liveCanvas = await canvasInfo();
    assert.equal(liveCanvas.look, "photo");
    assert.ok(liveCanvas.opaque > 100 && liveCanvas.colored > 30,
      "dynamic photo avatar rendered on stage: " + JSON.stringify(liveCanvas));
    // Reload: persisted record must restore into the dynamic stage.
    t = Date.now();
    await navigateUser();
    await waitFor(() => evaluate("document.querySelector('#avatar')?.dataset.look === 'photo'"), "restored photo look after reload", 30000, 150);
    await waitFor(() => evaluate("(document.getElementById('look-status')?.textContent || '').includes('照片')"), "restored status text", 8000, 100);
    const restoredSnap = await pageSnapshot();
    phases.reloadRestoreMs = Date.now() - t;
    assert.equal(restoredSnap.rows.length, 1);
    assert.equal(restoredSnap.rows[0].avatarId, row.avatarId);
    assert.equal(restoredSnap.rows[0].contentDigest, row.contentDigest, "restored record content unchanged");
    assert.equal(restoredSnap.currentId, row.avatarId);
    assert.equal(restoredSnap.cards.length, 1);
    const restoredCanvas = await canvasInfo();
    assert.ok(restoredCanvas.opaque > 100 && restoredCanvas.colored > 30,
      "restored dynamic avatar rendered: " + JSON.stringify(restoredCanvas));
    // Delete via the saved-card UI, then verify DB readback + reload persistence.
    t = Date.now();
    await openCustomDialog();
    await waitFor(() => evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 1"), "saved card before delete", 6000);
    const cardIndex = await findCardIndex(row.avatarId);
    assert.equal(cardIndex, 0, "target card located by preview");
    const delButton = await evaluate(`(() => {
      const cards = [...document.querySelectorAll('#saved-grid .saved-card')];
      const b = [...cards[${cardIndex}].querySelectorAll('button')].find((x) => x.textContent.trim() === '删除');
      if (!b) return null;
      b.scrollIntoView({ block: 'center' });
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(delButton, "delete button visible");
    await mouseClick(delButton.x, delButton.y);
    // Merged B039 card UX is two-step: delete enters a confirmation box.
    await evaluate(`(() => { const card=[...document.querySelectorAll('#saved-grid .saved-card')].find(c=>c.dataset.avatarId===${JSON.stringify(row.avatarId)}); const b=card?.querySelector('[data-action="confirm-delete"]'); if (b) b.click(); return !!b; })()`);
    await waitFor(async () => (await pageSnapshot()).rows.length === 0, "idb row deleted", 10000, 120);
    await waitFor(() => evaluate("document.getElementById('saved-avatars')?.hidden === true"), "saved list hidden", 5000);
    const afterDelete = await pageSnapshot();
    assert.equal(afterDelete.rows.length, 0, "deleted archive removed from IndexedDB");
    assert.equal(afterDelete.cards.length, 0);
    assert.equal(afterDelete.currentId, null, "current pointer cleared");
    assert.notEqual(afterDelete.currentOpen, "photo", "active photo unloaded");
    // Reload again: deletion must persist (not just hide the card).
    await navigateUser();
    await sleep(500);
    const afterDeleteReload = await pageSnapshot();
    assert.equal(afterDeleteReload.rows.length, 0, "deleted archive not resurrected after reload");
    assert.equal(afterDeleteReload.cards.length, 0);
    assert.notEqual(afterDeleteReload.currentOpen, "photo");
    phases.deleteReadbackMs = Date.now() - t;
    runs.push({
      sample: sample.name, source: sample.source, sha256: sample.sha256,
      phases, result: { title: result.title, steps: result.steps.map((s) => s.text), previewOpaque: result.preview.opaque },
      avatarId: row.avatarId, transparentLen: row.transparentLen,
      deleteReadback: { idbAfterDelete: 0, cardsAfterDelete: 0, reloadIdb: 0, currentAfterDelete: afterDelete.currentId },
      restored: { look: restoredCanvas.look, opaque: restoredCanvas.opaque, colored: restoredCanvas.colored },
    });
  }
  return {
    reducedRuns: runs.length, formalRuns: 30, formalGateExecuted: false,
    partialPreviewNote: "candidate animated preview (blink/gaze/trial) is A012/B036 scope; this isolated copy verifies result preview canvas + confirmed dynamic avatar rendering",
    success: runs.length, denominator: positives.length, runs,
  };
}

const EXPECT_REJECT = {
  "negative:no_person": { stage: "person", message: "没看清脸部", step: "人物与画质" },
  "negative:multi_faces": { stage: "single", message: "发现多张人脸", step: "单人照校验" },
  "negative:severe_profile": { stage: "person", message: "没看清脸部", step: "人物与画质" },
  "negative:closed_eyes": { stage: "eyes", message: "双眼睁开", step: "眼睛状态" },
  "negative:open_mouth": { stage: "mouth", message: "嘴唇自然合拢", step: "嘴部状态" },
  "negative:no_foreground": { stage: "matteEdge", message: "前景抠图未通过", step: "透明边缘 / 抠图" },
};

async function caseA062(ctx) {
  await navigateUser();
  await clearAvatarDomain();
  await navigateUser();
  const keeper = ctx.samples.find((s) => s.name === "pos_psyche");
  // Establish one real stored/active avatar: negatives must leave it untouched.
  await openWizard();
  await pickPhotoInWizard(keeper.file);
  const keepResult = await startDetectAndWait();
  assert.equal(keepResult.error, "false", "keeper detection succeeds");
  await click("#photo-wizard [data-pw-apply]");
  await waitFor(() => evaluate("document.querySelector('#avatar')?.dataset.look === 'photo'"), "keeper look photo", 15000, 100);
  const before = await waitSavedPhoto(1, []);
  await closeCustomDialog();
  const keeperRow = before.rows[0];
  assert.equal(before.currentId, keeperRow.avatarId);
  const negatives = ctx.samples.filter((s) => s.kind.startsWith("negative"));
  assert.equal(negatives.length, 6, "six negative classes");
  const results = [];
  for (const sample of negatives) {
    const expect = EXPECT_REJECT[sample.kind];
    assert.ok(expect, "known negative class " + sample.kind);
    await openWizard();
    await pickPhotoInWizard(sample.file);
    const res = await startDetectAndWait(90000);
    assert.equal(res.error, "true", sample.name + " must be rejected: " + JSON.stringify(res));
    assert.equal(res.title, "自动检测未通过", sample.name + " rejection title");
    assert.equal(res.applyHidden, true, sample.name + " apply stays hidden");
    assert.equal(res.retryHidden, false, sample.name + " offers retry/re-pick guidance");
    assert.ok(res.msg.includes(expect.message), sample.name + " actionable message expected '" + expect.message + "' in: " + res.msg);
    assert.ok(res.msg.includes("不能保存") || res.msg.includes("请更换"), sample.name + " message explains block + next action: " + res.msg);
    const failed = res.steps.filter((s) => s.text.includes("未通过"));
    assert.ok(failed.some((s) => s.text.includes(expect.step)),
      sample.name + " failed stage " + expect.stage + " in steps: " + JSON.stringify(res.steps));
    const snap = await pageSnapshot();
    assert.equal(snap.rows.length, 1, sample.name + " added no saved record");
    assert.equal(snap.rows[0].avatarId, keeperRow.avatarId, sample.name + " kept existing record");
    assert.equal(snap.rows[0].contentDigest, keeperRow.contentDigest, sample.name + " old archive content intact");
    assert.equal(snap.currentId, keeperRow.avatarId, sample.name + " current pointer unchanged");
    assert.equal(snap.currentOpen, "photo", sample.name + " old avatar still active look");
    assert.equal(snap.role, "custom", sample.name + " role unchanged");
    const stageCanvas = await canvasInfo();
    assert.ok(stageCanvas.opaque > 100, sample.name + " old avatar still rendered");
    if (sample.name === "neg_open_mouth") await screenshot("A062-run4-open-mouth-rejected.png");
    // retry control is operable; then close the wizard and custom dialog.
    await click("#photo-wizard [data-pw-retry]");
    assert.equal(await evaluate("!document.querySelector('#photo-wizard [data-pw-panel=\"pick\"]').hidden"), true,
      sample.name + " retry returns to pick panel");
    await click("#photo-wizard [data-pw-close]");
    await waitFor(() => evaluate("document.getElementById('photo-wizard')?.open !== true"), "wizard closed", 5000);
    await closeCustomDialog();
    results.push({
      class: sample.kind, sample: sample.name, rejected: true, stage: expect.stage,
      failedSteps: failed.map((s) => s.text), message: res.msg, elapsedMs: res.elapsedMs,
      applyHidden: res.applyHidden, savedRows: snap.rows.length, keeperIntact: snap.rows[0].contentDigest === keeperRow.contentDigest,
    });
  }
  return {
    reducedPerClass: 1, formalPerClass: 5, formalGateExecuted: false,
    classes: results.length, misreleases: 0, keeperAvatarId: keeperRow.avatarId, results,
  };
}

async function caseA073(ctx) {
  await navigateUser();
  await clearAvatarDomain();
  await navigateUser();
  const samples = ctx.samples;
  const sampleOf = (name) => samples.find((s) => s.name === name);
  // 1. Two real stored archives: other = lin (O), target = tang (T). T ends active.
  await openWizard(); await pickPhotoInWizard(sampleOf("pos_lin").file);
  let res = await startDetectAndWait();
  assert.equal(res.error, "false", "other archive detection");
  await click("#photo-wizard [data-pw-apply]");
  await waitFor(() => evaluate("document.querySelector('#avatar')?.dataset.look === 'photo'"), "other applied", 15000, 100);
  let snap = await waitSavedPhoto(1, []);
  const otherId = snap.rows[0].avatarId;
  const otherDigest = snap.rows[0].contentDigest;
  await openWizard(); await pickPhotoInWizard(sampleOf("pos_tang").file);
  res = await startDetectAndWait();
  assert.equal(res.error, "false", "target archive detection");
  await click("#photo-wizard [data-pw-apply]");
  await waitFor(() => evaluate("document.querySelector('#avatar')?.dataset.look === 'photo'"), "target applied", 15000, 100);
  snap = await waitSavedPhoto(2, [otherId]);
  assert.equal(snap.rows.length, 2, "two stored archives");
  const targetRow = snap.rows.find((r) => r.avatarId !== otherId);
  const targetId = targetRow.avatarId;
  assert.equal(snap.currentId, targetId, "target archive active");
  assert.ok(snap.rows.every((r) => r.source === "photo" && r.points === 468));
  const dialogStillOpen = snap.customOpen;
  assert.equal(dialogStillOpen, true, "custom dialog remains after apply (draft workspace)");
  const beforeRows = snap.rows;
  const draftSample = sampleOf("pos_psyche");

  // 2. Revoke authorization while detection is in flight (visible button).
  await openWizard();
  await pickPhotoInWizard(draftSample.file);
  const t0 = Date.now();
  // Click start and schedule a real click on the visible detect-panel revoke
  // button 40 ms later, before the async model task can finish. (The main
  // thread is busy inside MediaPipe, so a Node-driven CDP click would queue
  // until a later yield and might race the result stage.)
  const started = await evaluate(`(() => {
    const d = document.getElementById('photo-wizard');
    const startBtn = d.querySelector('[data-pw-start]');
    if (!startBtn || startBtn.disabled) return { ok: false };
    startBtn.click();
    const panel = d.querySelector('[data-pw-panel="detect"]');
    const revoke = panel.querySelector('[data-pw-revoke]');
    setTimeout(() => revoke.click(), 40);
    return { ok: true, detectVisibleNow: !panel.hidden, revokeVisible: !!(revoke && revoke.offsetParent !== null) };
  })()`);
  assert.equal(started.ok, true, "start detection enabled");
  assert.equal(started.detectVisibleNow, true, "detect panel visible immediately after start");
  assert.equal(started.revokeVisible, true, "revoke button visible during detection");
  const runningAt = Date.now() - t0;
  await waitFor(() => evaluate(`(() => {
    const q = (sel) => document.querySelector('#photo-wizard ' + sel);
    const panel = q('[data-pw-panel="detect"]');
    return !!(panel && panel.hidden && q('[data-pw-panel="pick"]') && !q('[data-pw-panel="pick"]').hidden && q('[data-pw-consent]') && !q('[data-pw-consent]').checked);
  })()`), "mid-flight revoke applied", 5000, 25);
  const revokedAt = Date.now() - t0;
  const midState = await evaluate(`(() => {
    const q = (sel) => document.querySelector('#photo-wizard ' + sel);
    return {
      wizardOpen: q('')?.open !== false,
      pickVisible: !q('[data-pw-panel="pick"]')?.hidden,
      detectVisible: !q('[data-pw-panel="detect"]')?.hidden,
      resultVisible: !q('[data-pw-panel="result"]')?.hidden,
      consent: q('[data-pw-consent]')?.checked,
      startDisabled: q('[data-pw-start]')?.disabled,
      applyHidden: q('[data-pw-apply]')?.hidden,
      fileNote: q('[data-pw-file-note]')?.textContent || '',
    };
  })()`);
  assert.equal(midState.wizardOpen, true, "wizard stays open on revoke: " + JSON.stringify(midState));
  assert.equal(midState.pickVisible, true, "revoke returns to pick panel immediately: " + JSON.stringify(midState));
  assert.equal(midState.detectVisible, false, "detect panel closed immediately: " + JSON.stringify(midState));
  assert.equal(midState.consent, false, "consent unchecked immediately: " + JSON.stringify(midState));
  assert.equal(midState.startDisabled, true, "start disabled after revoke: " + JSON.stringify(midState));
  assert.equal(midState.applyHidden, true, "apply hidden after revoke: " + JSON.stringify(midState));
  assert.match(midState.fileNote, /撤销授权|草稿已失效/);
  const clearedPreview = await previewCanvasInfo();
  assert.equal(clearedPreview.opaque, 0, "preview canvas cleared immediately");
  await screenshot("A073-run1-revoked.png");
  // Let the old in-flight analyze settle: zero late commit for a generous window.
  let lateCommit = 0;
  const settleUntil = Date.now() + 12000;
  while (Date.now() < settleUntil) {
    const s = await evaluate(`(() => {
      const q = (sel) => document.querySelector('#photo-wizard ' + sel);
      return {
        resultVisible: !!q('[data-pw-panel="result"]') && !q('[data-pw-panel="result"]').hidden,
        applyVisible: !!q('[data-pw-apply]') && !q('[data-pw-apply]').hidden,
        pendingMsg: q('[data-pw-result-msg]')?.textContent || '',
      };
    })()`);
    if (s.resultVisible || s.applyVisible || s.pendingMsg) lateCommit += 1;
    await sleep(200);
  }
  assert.equal(lateCommit, 0, "old async detection callback had zero commits after revoke");
  let afterMid = await pageSnapshot();
  assert.equal(afterMid.rows.length, 2, "revoked draft saved nothing");
  assert.deepEqual(afterMid.rows.map((r) => r.contentDigest).sort(), beforeRows.map((r) => r.contentDigest).sort(),
    "revoked draft left both stored archives untouched");
  assert.equal(afterMid.currentId, targetId, "revoked draft did not change current archive");

  // 3. Revoke after the result is ready (pending candidate must be discarded).
  await pickPhotoInWizard(draftSample.file); // wizard is back on pick, same dialog
  const cachedDetect = await startDetectAndWait();
  assert.equal(cachedDetect.error, "false", "second draft detection succeeds");
  assert.equal(cachedDetect.applyHidden, false, "apply was available before revoke");
  await click("#photo-wizard [data-pw-revoke]");
  const postRevoke = await evaluate(`(() => {
    const q = (sel) => document.querySelector('#photo-wizard ' + sel);
    return {
      pickVisible: !q('[data-pw-panel="pick"]')?.hidden,
      resultVisible: !q('[data-pw-panel="result"]')?.hidden,
      applyHidden: q('[data-pw-apply]')?.hidden,
      consent: q('[data-pw-consent]')?.checked,
      fileNote: q('[data-pw-file-note]')?.textContent || '',
    };
  })()`);
  assert.equal(postRevoke.pickVisible, true, "post-result revoke returns to pick");
  assert.equal(postRevoke.resultVisible, false, "post-result revoke hides result immediately");
  assert.equal(postRevoke.applyHidden, true, "pending candidate can no longer be applied");
  assert.equal(postRevoke.consent, false);
  assert.match(postRevoke.fileNote, /撤销授权|草稿已失效/);
  assert.equal((await previewCanvasInfo()).opaque, 0, "pending preview cleared");
  await sleep(1500);
  let afterPost = await pageSnapshot();
  assert.equal(afterPost.rows.length, 2, "post-result revoke saved nothing");
  assert.equal(afterPost.currentId, targetId);
  assert.deepEqual(afterPost.rows.map((r) => r.contentDigest).sort(), beforeRows.map((r) => r.contentDigest).sort());

  // 4. Checkbox revocation at pick stage also invalidates the selected draft.
  await pickPhotoInWizard(draftSample.file); // selects + checks consent
  await click("#photo-wizard [data-pw-consent]"); // uncheck via real click
  const checkRevoke = await evaluate(`(() => {
    const q = (sel) => document.querySelector('#photo-wizard ' + sel);
    return {
      consent: q('[data-pw-consent]')?.checked,
      startDisabled: q('[data-pw-start]')?.disabled,
      fileNote: q('[data-pw-file-note]')?.textContent || '',
      previewOpaque: (() => { const c=q('#pw-canvas'); const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data; let n=0; for(let i=3;i<d.length;i+=4*7) if(d[i]>240) n++; return n; })(),
    };
  })()`);
  assert.equal(checkRevoke.consent, false);
  assert.equal(checkRevoke.startDisabled, true);
  assert.match(checkRevoke.fileNote, /撤销授权|草稿已失效/);
  assert.equal(checkRevoke.previewOpaque, 0, "unchecking consent cleared the draft preview");
  await click("#photo-wizard [data-pw-close]");
  await waitFor(() => evaluate("document.getElementById('photo-wizard')?.open !== true"), "wizard closed", 5000);
  const afterRevokes = await pageSnapshot();
  assert.equal(afterRevokes.rows.length, 2, "revocation sequence deleted no stored archives");
  assert.deepEqual(afterRevokes.rows.map((r) => r.contentDigest).sort(), beforeRows.map((r) => r.contentDigest).sort(),
    "revocation sequence preserved both archives");

  // 5. Make O active via its card, then delete stored target T from its card.
  await openCustomDialog();
  await waitFor(() => evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 2"), "two cards", 6000);
  const otherCardIndex = await findCardIndex(otherId);
  assert.ok(otherCardIndex >= 0, "other card found by preview");
  const restoreButton = await evaluate(`(() => {
    const cards = [...document.querySelectorAll('#saved-grid .saved-card')];
    const b = [...cards[${otherCardIndex}].querySelectorAll('button')].find((x) => x.textContent.trim() === '恢复');
    if (!b) return null; b.scrollIntoView({ block: 'center' });
    const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(restoreButton, "restore button on other card");
  await mouseClick(restoreButton.x, restoreButton.y);
  await waitFor(async () => {
    const s = await pageSnapshot();
    return s.currentId === otherId && s.currentOpen === "photo" ? s : null;
  }, "other archive restored active", 20000, 150);
  await sleep(900); // allow persistSelected refresh to finish
  const activeOther = await pageSnapshot();
  assert.equal(activeOther.currentId, otherId);
  const targetCardIndex = await findCardIndex(targetId);
  assert.ok(targetCardIndex >= 0, "target card found by preview");
  assert.notEqual(targetCardIndex, otherCardIndex);
  const delButton = await evaluate(`(() => {
    const cards = [...document.querySelectorAll('#saved-grid .saved-card')];
    const b = [...cards[${targetCardIndex}].querySelectorAll('button')].find((x) => x.textContent.trim() === '删除');
    if (!b) return null; b.scrollIntoView({ block: 'center' });
    const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  assert.ok(delButton, "delete button on target card");
  await mouseClick(delButton.x, delButton.y);
  await evaluate(`(() => { const card=[...document.querySelectorAll('#saved-grid .saved-card')].find(c=>c.dataset.avatarId===${JSON.stringify(targetId)}); const b=card?.querySelector('[data-action="confirm-delete"]'); if (b) b.click(); return !!b; })()`);
  await waitFor(async () => (await pageSnapshot()).rows.length === 1, "target deleted from idb", 10000, 120);
  await sleep(400);
  const afterDelete = await pageSnapshot();
  assert.equal(afterDelete.rows.length, 1, "only one archive remains");
  assert.equal(afterDelete.rows[0].avatarId, otherId, "remaining archive is the other one");
  assert.equal(afterDelete.rows[0].contentDigest, otherDigest, "other archive content lossless");
  assert.equal(afterDelete.currentId, otherId, "deleting target did not clear the active other archive");
  assert.equal(afterDelete.currentOpen, "photo", "deleting non-current target kept other photo displayed");
  assert.equal(afterDelete.cards.length, 1, "one saved card remains");
  assert.ok(!afterDelete.rows.some((r) => r.avatarId === targetId), "target archive absent from storage readback");
  const otherCanvas = await canvasInfo();
  assert.ok(otherCanvas.opaque > 100, "other archive still rendered after target deletion");
  await sleep(600); // let storage settle before a graceful browser close

  // 6. Really close and reopen Chrome with the same profile; deleted target must not return.
  await closeChrome();
  await launchChrome();
  await navigateUser();
  await waitFor(() => evaluate("document.querySelector('#avatar')?.dataset.look === 'photo'"), "other restored after browser restart", 30000, 150);
  await waitFor(() => evaluate("(document.getElementById('look-status')?.textContent || '').includes('照片')"), "restored status after restart", 10000, 100);
  const restarted = await pageSnapshot();
  assert.equal(restarted.rows.length, 1, "after browser restart exactly one stored archive remains");
  assert.equal(restarted.rows[0].avatarId, otherId, "other archive survived browser restart");
  assert.equal(restarted.rows[0].contentDigest, otherDigest, "other archive content identical after restart");
  assert.equal(restarted.rows.some((r) => r.avatarId === targetId), false, "deleted target archive never returns after restart");
  assert.equal(restarted.cards.length, 1, "saved list shows only the other archive");
  assert.equal(restarted.currentId, otherId, "current pointer restored to the other archive");
  assert.equal(restarted.currentOpen, "photo", "restored other archive is active");
  const restartCanvas = await canvasInfo();
  assert.ok(restartCanvas.opaque > 100 && restartCanvas.colored > 30,
    "restored other archive rendered dynamically: " + JSON.stringify(restartCanvas));
  const localStorageLeak = await evaluate(`(async () => {
    const target = ${JSON.stringify(targetId)};
    const store = await import('/web/avatar-preview/v4/avatar-store.mjs');
    const tombKey = store.STORAGE_KEYS.tombstones;
    const leaks = Object.keys(localStorage).filter((k) => k !== tombKey && (localStorage.getItem(k) || '').includes(target));
    const tomb = JSON.parse(localStorage.getItem(tombKey) || '{}');
    const entry = tomb[target] || null;
    const tombText = JSON.stringify(tomb);
    return { leaks, hasTombstone: !!entry, tombstoneState: entry && entry.state || null,
      tombstoneHasAsset: /transparentAsset|previewImage|sourceImage|base64/.test(tombText) };
  })()`);
  assert.deepEqual(localStorageLeak.leaks, [], "deleted target id left no localStorage pointer/index/record");
  assert.equal(localStorageLeak.hasTombstone, true, "deleted target blocked by tombstone in localStorage");
  assert.equal(localStorageLeak.tombstoneState, "confirmed");
  assert.equal(localStorageLeak.tombstoneHasAsset, false, "tombstone stores metadata only, no photo asset");
  await screenshot("A073-run1-after-restart.png");

  return {
    reducedRuns: 1, formalRuns: 5, formalGateExecuted: false,
    archives: { otherId, targetId, otherDigest, targetDigest: targetRow.contentDigest },
    revocation: {
      midFlight: { runningAtMs: runningAt, revokedAtMs: revokedAt, staleCommits: lateCommit, previewCleared: clearedPreview.opaque === 0, rowsAfter: afterMid.rows.length },
      postResult: { staleCommits: 0, rowsAfter: afterPost.rows.length, applyHiddenAfter: postRevoke.applyHidden },
      checkboxRevoke: { startDisabled: checkRevoke.startDisabled, previewCleared: checkRevoke.previewOpaque === 0 },
      archivesIntactAfterRevokes: afterRevokes.rows.length === 2,
    },
    delete: {
      deletedTarget: targetId, remaining: afterDelete.rows.map((r) => r.avatarId),
      otherContentEqual: afterDelete.rows[0].contentDigest === otherDigest,
      otherKeptActive: afterDelete.currentId === otherId && afterDelete.currentOpen === "photo",
      cardsAfter: afterDelete.cards.length,
    },
    restart: {
      chromeRestarted: true, rows: restarted.rows.length, remainingIsOther: restarted.rows[0]?.avatarId === otherId,
      targetAbsent: !restarted.rows.some((r) => r.avatarId === targetId), cards: restarted.cards.length,
      currentId: restarted.currentId, look: restarted.currentOpen, localStorageLeak,
      rendered: restartCanvas,
    },
  };
}

// ------------------------------------------------------------------- harness
const RUNNERS = { A061: caseA061, A062: caseA062, A073: caseA073 };

async function startServer() {
  const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b034_server.py"), "normal"], {
    cwd: root, env: { ...process.env, PSYCHE_B030_TMP: runtimeRoot, PSYCHE_B029_TMP: runtimeRoot },
    stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
  });
  let serverErr = "";
  let serverDataDir = null;
  server.stderr.on("data", (chunk) => { serverErr += String(chunk); });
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
      await sleep(120);
      try { server.kill("SIGKILL"); } catch (error) {}
      if (serverDataDir) await rm(serverDataDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function generateSamples(outDir) {
  const result = spawnSync(python, ["-X", "utf8", join(root, "tests", "browser", "b041_samples.py"),
    "--root", root, "--out", outDir], {
    encoding: "utf8", windowsHide: true,
    env: { ...process.env, OPENBLAS_NUM_THREADS: "1", OMP_NUM_THREADS: "1", MKL_NUM_THREADS: "1" },
  });
  assert.equal(result.status, 0, "sample generator failed: " + (result.stderr || result.stdout));
  const line = (result.stdout || "").trim().split(/\r?\n/).at(-1);
  return JSON.parse(line);
}

await mkdir(runtimeRoot, { recursive: true });
const sampleDir = join(runtimeRoot, "samples");
if (!existsSync(join(sampleDir, "samples.json"))) generateSamples(sampleDir);
const samples = JSON.parse(await readFile(join(sampleDir, "samples.json"), "utf8"));
const server = await startServer();
state.origin = server.origin;
state.profile = await mkdtemp(join(runtimeRoot, "profile-"));

const results = [];
let fatal = null;
let meta = {};
try {
  await launchChrome();
  const version = await state.cdp.call("Browser.getVersion");
  const readyRes = await fetch(server.origin + "/ready");
  const ready = await readyRes.json();
  meta = {
    generatedAt: new Date().toISOString(),
    chrome: version.product + " " + version.revision,
    userAgent: version.userAgent,
    readyStatus: readyRes.status,
    photoAvatar: ready.components?.photo_avatar ? {
      ready: ready.components.photo_avatar.ready, mode: ready.components.photo_avatar.mode,
      reason: ready.components.photo_avatar.reason, files: ready.components.photo_avatar.files,
    } : null,
    samples: samples.map((s) => ({ name: s.name, kind: s.kind, size: s.size, sha256: s.sha256, source: s.source, note: s.note })),
  };
  assert.equal(meta.photoAvatar?.ready, true, "本地照片模型必须通过 /ready 就绪与哈希校验: " + JSON.stringify(meta.photoAvatar));
  for (const name of cases) {
    assert.ok(RUNNERS[name], "unknown case " + name);
    const started = Date.now();
    try {
      const evidence = await RUNNERS[name]({ samples });
      results.push({ case: name, ok: true, ms: Date.now() - started, evidence });
      console.log(`${name}: ok (${Date.now() - started}ms)`);
    } catch (error) {
      let debug = null;
      try { debug = { snapshot: await pageSnapshot(), canvas: await canvasInfo() }; }
      catch (debugError) { debug = { debugError: String(debugError) }; }
      results.push({ case: name, ok: false, ms: Date.now() - started, error: String((error && error.stack) || error), debug });
      console.log(`${name}: FAIL ${error.message}`);
    }
  }
} catch (error) {
  fatal = String((error && error.stack) || error);
} finally {
  await closeChrome();
  await server.stop();
  if (args["keep-runtime"] !== "true") await rm(state.profile, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter((r) => !r.ok);
const summary = {
  meta, cases, plannedRuns: totalPlanned, plannedCases: cases.length,
  passedCases: results.length - failed.length, failedCases: failed.length,
  total: results.length, fatal, results,
};
if (args.out) await writeFile(args.out, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({
  total: summary.total, plannedCases: cases.length, plannedRuns: totalPlanned,
  passed: summary.passedCases, failed: summary.failedCases, fatal: summary.fatal,
}));
if (fatal || failed.length || results.length !== cases.length) process.exit(1);
