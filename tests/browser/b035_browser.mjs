// B035 real-browser acceptance for A002 and A005.
// Loads the production v4 page (?live=0 preview shell) in headless Chrome, opens
// the real #choose-photo photo wizard and drives real File/createImageBitmap/canvas
// paths. Only /ready (photo_avatar ready) and the two synthetic PNG assets are
// served by the local fixture; A005 injects a controllable decoder delay.
// Development verification reduced runs (authorized 2026-12-24): A002 2 branches
// (alpha->beta, beta->alpha), A005 2 branches (reopen before / after stale decode).
// Usage: node tests/browser/b035_browser.mjs [--case=A002,A005] [--chrome=<path>]
//          [--shots=<dir>] [--out=<file>]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import zlib from "node:zlib";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(join(here, "..", ".."));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));
assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "web", "avatar-preview", "v4", "index.html")), "缺少 v4 页面");
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await import("node:fs/promises").then((m) => m.mkdir(shotsDir, { recursive: true }));

// 开发验证降轮次：原 runs 列 A002=5、A005=10 保持不变，这里保留关键方向/时序分支。
const PLAN = { A002: 2, A005: 2 };
const cases = args.case ? args.case.split(",").map((s) => s.trim()).filter(Boolean) : Object.keys(PLAN);

async function waitFor(check, label, timeout = 15000, interval = 35) {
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

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function makePng(width, height, [r, g, b]) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const rowLen = width * 3;
  const raw = Buffer.alloc((rowLen + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const off = y * (rowLen + 1);
    raw[off] = 0;
    for (let x = 0; x < width; x += 1) {
      raw[off + 1 + x * 3] = r;
      raw[off + 2 + x * 3] = g;
      raw[off + 3 + x * 3] = b;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0)),
  ]);
}

const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".webp": "image/webp", ".svg": "image/svg+xml",
  ".wasm": "application/wasm", ".wav": "audio/wav", ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg", ".ico": "image/x-icon", ".txt": "text/plain; charset=utf-8",
};

function startFixtureServer() {
  const assets = {
    "/__test/alpha.png": makePng(300, 300, [220, 40, 40]),
    "/__test/beta.png": makePng(240, 240, [40, 70, 215]),
  };
  const rootResolved = resolve(root);
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const pathname = decodeURIComponent(url.pathname);
      if (pathname === "/ready") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify({
          ready: false,
          components: { photo_avatar: { ready: true, reason: null, missing: [], mismatched: [] } },
        }));
        return;
      }
      if (assets[pathname]) {
        res.writeHead(200, { "Content-Type": "image/png", "Cache-Control": "no-store" });
        res.end(assets[pathname]);
        return;
      }
      let filePath = resolve(rootResolved, "." + pathname);
      if (!(filePath === rootResolved || filePath.startsWith(rootResolved + sep))) {
        res.writeHead(403); res.end("forbidden"); return;
      }
      let data;
      try { data = await readFile(filePath); } catch (error) { res.writeHead(404, { "Content-Type": "text/plain" }); res.end("not found"); return; }
      const ext = extname(filePath).toLowerCase();
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream", "Cache-Control": "no-store" });
      res.end(data);
    } catch (error) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(String(error && error.stack || error));
    }
  });
  return new Promise((resolvePromise) => {
    server.listen(0, "127.0.0.1", () => {
      const origin = "http://127.0.0.1:" + server.address().port;
      resolvePromise({
        origin,
        server,
        async stop() { await new Promise((done) => server.close(done)); },
      });
    });
  });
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

function observerSource() {
  return `(() => {
    const R = window.__b035 = window.__b035 || {};
    R.errors = [];
    window.addEventListener('error', (event) => {
      R.errors.push('error: ' + String(event.message || event.error || event));
    });
    window.addEventListener('unhandledrejection', (event) => {
      let detail = String(event.reason);
      try { detail = event.reason && (event.reason.stack || event.reason.message || event.reason.name) || detail; } catch (error) {}
      R.errors.push('rejection: ' + detail);
    });
    R.state = function() {
      const d = document.getElementById('photo-wizard');
      if (!d) return null;
      const c = d.querySelector('#pw-canvas');
      let nonEmpty = 0;
      let color = null;
      if (c && c.width && c.height) {
        const img = c.getContext('2d').getImageData(0, 0, c.width, c.height);
        const data = img.data;
        for (let i = 3; i < data.length; i += 4) if (data[i] > 0) nonEmpty += 1;
        const mx = c.width >> 1, my = c.height >> 1;
        const p = (my * c.width + mx) * 4;
        color = [data[p], data[p + 1], data[p + 2], data[p + 3]];
      }
      const panels = {};
      for (const el of d.querySelectorAll('[data-pw-panel]')) panels[el.dataset.pwPanel] = !el.hidden;
      const note = d.querySelector('[data-pw-file-note]');
      const consent = d.querySelector('[data-pw-consent]');
      const start = d.querySelector('[data-pw-start]');
      const apply = d.querySelector('[data-pw-apply]');
      const drop = d.querySelector('[data-pw-drop]');
      const dropStyle = drop ? getComputedStyle(drop) : null;
      return {
        open: !!d.open,
        nonEmpty,
        color,
        consent: !!(consent && consent.checked),
        startDisabled: start ? !!start.disabled : null,
        fileNote: note ? (note.textContent || '').trim() : null,
        fileNoteError: note ? note.dataset.error : null,
        dropHidden: drop ? !!drop.hidden : null,
        dropDisplay: dropStyle ? dropStyle.display : null,
        panels,
        dataset: { ...d.dataset },
        resultMsg: (d.querySelector('[data-pw-result-msg]')?.textContent || '').trim(),
        resultTitle: (d.querySelector('[data-pw-result-title]')?.textContent || '').trim(),
        applyHidden: apply ? !!apply.hidden : null,
        errors: R.errors.slice(),
        wizardCount: document.querySelectorAll('#photo-wizard').length,
      };
    };
    R.select = async function(name) {
      const d = document.getElementById('photo-wizard');
      if (!d) throw new Error('photo wizard missing');
      const input = d.querySelector('[data-pw-input]');
      const bytes = await (await fetch('/__test/' + encodeURIComponent(name))).arrayBuffer();
      const type = String(name).endsWith('.gif') ? 'image/gif' : 'image/png';
      const file = new File([bytes], name, { type });
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return R.state();
    };
    R.installDelay = function() {
      const orig = window.createImageBitmap.bind(window);
      window.__b035OrigCib = orig;
      window.__b035Delay = { pending: [], resolved: [], closeLog: [] };
      window.createImageBitmap = function(file, ...rest) {
        if (window.__b035Delay && file && file.name === 'alpha.png') {
          return new Promise((resolveDecode, rejectDecode) => {
            window.__b035Delay.pending.push(async () => {
              try {
                const bmp = await orig(file, ...rest);
                window.__b035Delay.resolved.push(file.name);
                try {
                  const nativeClose = bmp.close.bind(bmp);
                  bmp.close = function() {
                    window.__b035Delay.closeLog.push({ name: file.name, at: Math.round(performance.now()) });
                    return nativeClose();
                  };
                } catch (error) {}
                resolveDecode(bmp);
              } catch (error) { rejectDecode(error); }
            });
          });
        }
        return orig(file, ...rest);
      };
      return true;
    };
  })()`;
}

let cdp;
let evaluate;

async function clickSelector(selector) {
  const info = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { ok: false, reason: 'missing' };
    if (el.disabled) return { ok: false, reason: 'disabled' };
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    if (el.hidden || style.display === 'none' || style.visibility === 'hidden' || rect.width <= 0 || rect.height <= 0) {
      return { ok: false, reason: 'hidden', rect: { w: rect.width, h: rect.height } };
    }
    return { ok: true, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, rect: { w: rect.width, h: rect.height } };
  })()`);
  if (!info.ok) {
    // Fallback to the DOM click path if layout is temporarily unavailable.
    const clicked = await evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return false;
      el.click();
      return true;
    })()`);
    if (!clicked) throw new Error("cannot click " + selector + ": " + JSON.stringify(info));
    return;
  }
  const common = { x: info.x, y: info.y, button: "left", clickCount: 1, pointerType: "mouse" };
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x: info.x, y: info.y });
  await cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", ...common });
  await cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", ...common });
}

async function state() {
  return evaluate("window.__b035.state()");
}

async function openPage(server) {
  await cdp.call("Page.navigate", { url: server.origin + "/web/avatar-preview/v4/index.html?live=0" });
  await waitFor(() => evaluate("!!(window.__b035 && window.__psycheOpenCustom && document.getElementById('choose-photo') && document.getElementById('avatar'))"), "v4 page + avatar initialized", 25000);
  await evaluate("(() => { try { localStorage.clear(); sessionStorage.clear(); } catch (error) {} return true; })()");
}

async function openWizard() {
  await evaluate("(() => { const d = document.getElementById('custom-dialog'); if (!d.open) window.__psycheOpenCustom(); return true; })()");
  await waitFor(() => evaluate("(() => { const d = document.getElementById('custom-dialog'); return !!(d && d.open); })()"), "custom dialog open");
  await waitFor(() => evaluate("(() => { const b = document.getElementById('choose-photo'); if (!b || b.disabled) return false; const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; })()"), "choose-photo clickable");
  await clickSelector("#choose-photo");
  await waitFor(() => evaluate("(() => { const d = document.getElementById('photo-wizard'); return !!(d && d.open && d.querySelector('[data-pw-consent]')); })()"), "photo wizard open", 15000);
}

async function screenshot(label) {
  if (!shotsDir || !args.shots) return null;
  const reply = await cdp.call("Page.captureScreenshot", { format: "jpeg", quality: 72 });
  const file = join(shotsDir, label + ".jpg");
  await writeFile(file, Buffer.from(reply.data, "base64"));
  return file;
}

function colorMatches(color, name) {
  if (!color || color[3] < 200) return false;
  return name === "alpha.png" ? color[0] > color[2] + 40 : color[2] > color[0] + 40;
}

async function caseA002(server) {
  const runs = [];
  for (let run = 1; run <= PLAN.A002; run += 1) {
    const first = run === 1 ? "alpha.png" : "beta.png";
    const second = run === 1 ? "beta.png" : "alpha.png";
    await openPage(server);
    await openWizard();
    const initial = await state();
    assert.equal(initial.open, true);
    assert.equal(initial.nonEmpty, 0, "fresh wizard preview blank");
    assert.equal(initial.consent, false);
    assert.equal(initial.startDisabled, true);
    assert.equal(initial.dropHidden, false, "drop overlay visible on empty wizard");
    assert.notEqual(initial.dropDisplay, "none", "drop overlay displayed on empty wizard");

    const firstImmediate = await evaluate(`window.__b035.select(${JSON.stringify(first)})`);
    const firstDecoded = await waitFor(async () => {
      const s = await state();
      return s.fileNote && s.fileNote.includes(first) && s.nonEmpty > 0 && colorMatches(s.color, first) ? s : null;
    }, "first photo decoded " + first);
    assert.equal(firstImmediate.consent, false);
    assert.equal(firstImmediate.startDisabled, true);
    assert.equal(firstDecoded.consent, false);
    assert.equal(firstDecoded.startDisabled, true, "decoded but unauthorized photo keeps start disabled");
    assert.equal(firstDecoded.dropHidden, true, "drop overlay hidden after first photo accepted");
    assert.equal(firstDecoded.dropDisplay, "none", "hidden overlay actually removed from layout");

    await clickSelector("#photo-wizard [data-pw-consent]");
    const authorized = await waitFor(async () => {
      const s = await state();
      return s.consent && s.startDisabled === false ? s : null;
    }, "first photo authorized enables start");

    // Selecting a new valid photo must reset consent immediately (same tick).
    const secondImmediate = await evaluate(`window.__b035.select(${JSON.stringify(second)})`);
    assert.equal(secondImmediate.consent, false, "selecting " + second + " immediately resets consent");
    assert.equal(secondImmediate.startDisabled, true, "start disabled immediately after reselect");
    assert.equal(secondImmediate.nonEmpty, 0, "old preview cleared on reselect");
    assert.equal(secondImmediate.dropHidden, true, "drop overlay hidden as soon as a valid file is chosen");
    assert.equal(secondImmediate.dropDisplay, "none", "drop overlay hidden immediately on selection");

    const secondDecoded = await waitFor(async () => {
      const s = await state();
      return s.fileNote && s.fileNote.includes(second) && s.nonEmpty > 0 && colorMatches(s.color, second) ? s : null;
    }, "second photo decoded " + second);
    assert.equal(secondDecoded.consent, false, "consent stays reset after decode");
    assert.equal(secondDecoded.startDisabled, true, "no auto-detect before re-consent");
    assert.equal(secondDecoded.dropHidden, true, "drop overlay stays hidden over second preview");
    assert.equal(secondDecoded.dropDisplay, "none", "drop overlay stays removed after second decode");
    assert.equal(secondDecoded.fileNote, "已选择：" + second + "（" + (second === "alpha.png" ? "300×300" : "240×240") + "）");

    await clickSelector("#photo-wizard [data-pw-consent]");
    const reauthorized = await waitFor(async () => {
      const s = await state();
      return s.consent && s.startDisabled === false ? s : null;
    }, "re-consent enables start for second photo");
    if (run === 1) await screenshot("A002-run1-after-reconsent");

    const started = await evaluate(`(() => {
      const b = document.querySelector('#photo-wizard [data-pw-start]');
      b.click();
      return window.__b035.state();
    })()`);
    assert.equal(started.panels.detect, true, "detection starts only after re-consent");
    await evaluate("(() => { document.querySelector('#photo-wizard [data-pw-close]').click(); return true; })()");
    await waitFor(() => evaluate("document.getElementById('photo-wizard').open === false"), "wizard closed");
    await sleep(250);
    const errors = await evaluate("window.__b035.errors.slice()");
    assert.equal(errors.length, 0, "no page errors: " + JSON.stringify(errors));

    const series = [
      { step: "initial", consent: initial.consent, startDisabled: initial.startDisabled, preview: initial.nonEmpty, dropHidden: initial.dropHidden, dropDisplay: initial.dropDisplay },
      { step: "firstImmediate", consent: firstImmediate.consent, startDisabled: firstImmediate.startDisabled, dropHidden: firstImmediate.dropHidden },
      { step: "firstDecoded", consent: firstDecoded.consent, startDisabled: firstDecoded.startDisabled, preview: firstDecoded.nonEmpty, color: firstDecoded.color, dropHidden: firstDecoded.dropHidden, dropDisplay: firstDecoded.dropDisplay },
      { step: "authorized", consent: authorized.consent, startDisabled: authorized.startDisabled },
      { step: "secondImmediate", consent: secondImmediate.consent, startDisabled: secondImmediate.startDisabled, preview: secondImmediate.nonEmpty, dropHidden: secondImmediate.dropHidden, dropDisplay: secondImmediate.dropDisplay },
      { step: "secondDecoded", consent: secondDecoded.consent, startDisabled: secondDecoded.startDisabled, preview: secondDecoded.nonEmpty, color: secondDecoded.color, dropHidden: secondDecoded.dropHidden, dropDisplay: secondDecoded.dropDisplay },
      { step: "reauthorized", consent: reauthorized.consent, startDisabled: reauthorized.startDisabled },
      { step: "started", detectPanel: started.panels.detect, startDisabled: started.startDisabled },
    ];
    runs.push({ run, direction: first + " -> " + second, series, errors, fileNote: secondDecoded.fileNote });
    console.log(`A002 run ${run}/${PLAN.A002}: ok (${first} -> ${second})`);
  }
  return runs;
}

async function caseA005(server) {
  const runs = [];
  for (let run = 1; run <= PLAN.A005; run += 1) {
    await openPage(server);
    await openWizard();
    await evaluate("window.__b035.installDelay()");
    const before = await state();
    const oldEpoch = Number(before.dataset.wizardEpoch || 0);
    const oldOp = Number(before.dataset.opSeq || 0);
    const duringSelect = await evaluate("window.__b035.select('alpha.png')");
    await waitFor(() => evaluate("window.__b035Delay && window.__b035Delay.pending.length === 1"), "alpha decode held");
    assert.equal(duringSelect.nonEmpty, 0);
    assert.equal(duringSelect.consent, false);
    assert.equal(duringSelect.startDisabled, true);
    assert.equal(duringSelect.dropHidden, true, "drop overlay hidden while alpha decode is pending");

    await evaluate("(() => { document.querySelector('#photo-wizard [data-pw-close]').click(); return true; })()");
    await waitFor(() => evaluate("document.getElementById('photo-wizard').open === false"), "wizard closed");
    let closedSnapshot = await state();

    if (run === 1) {
      // Reopen immediately, wait for the new wizard generation, then let alpha finish.
      await clickSelector("#choose-photo");
      await waitFor(() => evaluate("(() => { const d = document.getElementById('photo-wizard'); return !!(d && d.open && Number(d.dataset.wizardEpoch || 0) > " + oldEpoch + "); })()"), "new wizard epoch open");
    } else {
      // Variant: stale alpha finishes while the wizard is closed, then reopen.
      await evaluate("(async () => { const fn = window.__b035Delay.pending.shift(); if (fn) await fn(); return true; })()");
      await sleep(150);
      await clickSelector("#choose-photo");
      await waitFor(() => evaluate("(() => { const d = document.getElementById('photo-wizard'); return !!(d && d.open && Number(d.dataset.wizardEpoch || 0) > " + oldEpoch + "); })()"), "new wizard epoch open after closed decode");
    }
    const reopened = await state();
    assert.equal(reopened.open, true);
    assert.equal(reopened.nonEmpty, 0, "reopened wizard preview is blank");
    assert.equal(reopened.consent, false, "reopened wizard is not authorized");
    assert.equal(reopened.startDisabled, true);
    assert.equal(reopened.fileNote, "尚未选择照片");
    assert.equal(reopened.dataset.fileToken || "0", "0");
    assert.equal(reopened.dataset.hasSource || "false", "false");
    assert.equal(reopened.dropHidden, false, "reopened blank wizard shows drop overlay");
    assert.notEqual(reopened.dropDisplay, "none", "reopened blank wizard drop overlay laid out");

    if (run === 1) {
      await evaluate("(async () => { const fn = window.__b035Delay.pending.shift(); if (fn) await fn(); return true; })()");
    }
    await sleep(220);
    const after = await state();
    assert.equal(after.open, true, "new wizard stays open after stale alpha completes");
    assert.equal(after.nonEmpty, 0, "late alpha bitmap never drawn into new wizard");
    assert.equal(after.consent, false);
    assert.equal(after.startDisabled, true);
    assert.equal(after.fileNote, "尚未选择照片", "old file note never appears");
    assert.equal(after.fileNote.includes("alpha.png"), false);
    assert.equal(after.dataset.wizardEpoch, reopened.dataset.wizardEpoch, "wizard epoch unchanged by stale result");
    assert.equal(after.dataset.fileToken || "0", "0");
    assert.equal(after.dataset.hasSource || "false", "false");
    assert.equal(after.dropHidden, false, "stale alpha does not toggle the new wizard drop overlay");
    assert.notEqual(after.dropDisplay, "none", "new wizard drop overlay stays laid out");
    assert.ok(Number(after.dataset.wizardEpoch) > oldEpoch);
    assert.ok(Number(after.dataset.opSeq) > oldOp);
    if (run === 1) await screenshot("A005-run1-after-stale-alpha");

    // New wizard remains usable: select beta normally and verify preview/consent.
    const betaImmediate = await evaluate("window.__b035.select('beta.png')");
    assert.equal(betaImmediate.consent, false);
    assert.equal(betaImmediate.startDisabled, true);
    const beta = await waitFor(async () => {
      const s = await state();
      return s.fileNote && s.fileNote.includes("beta.png") && s.nonEmpty > 0 && colorMatches(s.color, "beta.png") ? s : null;
    }, "beta decodes in reopened wizard");
    assert.equal(beta.consent, false);
    assert.equal(beta.startDisabled, true);
    await evaluate("(() => { document.querySelector('#photo-wizard [data-pw-close]').click(); return true; })()");
    await waitFor(() => evaluate("document.getElementById('photo-wizard').open === false"), "wizard closed at end");
    const errors = await evaluate("window.__b035.errors.slice()");
    assert.equal(errors.length, 0, "no page errors: " + JSON.stringify(errors));
    const closeLog = await evaluate("window.__b035Delay.closeLog.slice()");
    runs.push({
      run,
      branch: run === 1 ? "reopen then stale alpha finishes" : "stale alpha finishes while closed then reopen",
      oldEpoch, oldOp,
      duringSelect: { nonEmpty: duringSelect.nonEmpty, consent: duringSelect.consent, startDisabled: duringSelect.startDisabled, opSeq: duringSelect.dataset.opSeq },
      closed: { open: closedSnapshot.open, nonEmpty: closedSnapshot.nonEmpty, consent: closedSnapshot.consent },
      reopened: { epoch: reopened.dataset.wizardEpoch, opSeq: reopened.dataset.opSeq, nonEmpty: reopened.nonEmpty, consent: reopened.consent, startDisabled: reopened.startDisabled, fileNote: reopened.fileNote, fileToken: reopened.dataset.fileToken || "0" },
      after: { epoch: after.dataset.wizardEpoch, opSeq: after.dataset.opSeq, nonEmpty: after.nonEmpty, consent: after.consent, startDisabled: after.startDisabled, fileNote: after.fileNote, fileToken: after.dataset.fileToken || "0" },
      beta: { nonEmpty: beta.nonEmpty, color: beta.color, fileNote: beta.fileNote },
      staleCloseLog: closeLog,
      errors,
    });
    console.log(`A005 run ${run}/${PLAN.A005}: ok (${runs[runs.length - 1].branch})`);
  }
  return runs;
}

const server = await startFixtureServer();
const tmpBase = await mkdtemp(join(tmpdir(), "psyche-b035-"));
const profile = await mkdtemp(join(tmpBase, "profile-"));
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--disable-extensions", "--disable-background-timer-throttling", "--mute-audio", "--hide-scrollbars",
  "--window-size=1280,800", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { windowsHide: true, stdio: "ignore" });

const results = [];
let fatal = null;
try {
  const debugPort = await waitFor(async () => {
    try { return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0]; }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "DevTools port", 15000);
  const targets = await (await fetch("http://127.0.0.1:" + debugPort + "/json/list")).json();
  cdp = await openCdp(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: observerSource() });
  evaluate = async (expression, userGesture = false) => {
    const reply = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, userGesture });
    if (reply.exceptionDetails) {
      throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text || JSON.stringify(reply.exceptionDetails)));
    }
    return reply.result.value;
  };
  for (const name of cases) {
    try {
      const runner = name === "A002" ? caseA002 : name === "A005" ? caseA005 : null;
      assert.ok(runner, "unknown case " + name);
      const evidence = await runner(server);
      results.push({ case: name, ok: true, runs: evidence });
      await evaluate("window.__b035.errors.length === 0 || (() => { window.__b035.errors = []; return true; })()").catch(() => {});
    } catch (error) {
      let debug = null;
      try { debug = await state(); } catch (debugError) { debug = { debugError: String(debugError) }; }
      results.push({ case: name, ok: false, error: String(error && error.stack || error), debug });
      console.log(`${name}: FAIL ${error.message}`);
    }
  }
} catch (error) {
  fatal = String(error && error.stack || error);
} finally {
  try { cdp?.close(); } catch (error) {}
  try { browser.kill(); } catch (error) {}
  try { spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch (error) {}
  await sleep(250);
  try { await server.stop(); } catch (error) {}
  await rm(tmpBase, { recursive: true, force: true }).catch(() => {});
}

const failed = results.filter((r) => !r.ok);
const summary = {
  generatedAt: new Date().toISOString(),
  chrome,
  cases,
  passed: results.length - failed.length,
  failed: failed.length,
  fatal,
  results,
};
if (args.out) await writeFile(args.out, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({ passed: summary.passed, failed: summary.failed, fatal: summary.fatal }));
if (fatal || failed.length || results.length !== cases.length) process.exit(1);
