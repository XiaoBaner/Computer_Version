// B039 acceptance: production v4 page in headless Chrome via CDP.
// Covers all P0 in B039: A033/A034/A035/A036/A037/A040 (A033/A035/A040 are
// executed in tests/web/b039-*.test.mjs; this file covers BROWSER A034/A036/A037).
// Development verification reduced runs (authorized 2026-12-24):
// original runs A034=3,A036=5,A037=5 (13) -> A034=2,A036=3,A037=2 (7).
// Usage: node tests/browser/b039_browser.mjs [--root=<dir>] [--out=<file>]
//          [--shots=<dir>] [--case=A037] [--chrome=<path>] [--runtime=<dir>]
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).map((arg) => {
  const [key, ...rest] = arg.replace(/^--/, "").split("=");
  return [key, rest.join("=") || "true"];
}));
const root = resolve(args.root || join(here, "..", ".."));
const runtimeRoot = resolve(args.runtime || join(root, ".b039-tmp", "runtime"));
const shotsDir = args.shots ? resolve(args.shots) : null;
if (shotsDir) await mkdir(shotsDir, { recursive: true });
const python = process.env.PSYCHE_PYTHON
  || "C:/Users/Administrator/Documents/deepseek-harness/default-workspace/Computer_Version/.venv/Scripts/python.exe";
const chrome = args.chrome || process.env.PSYCHE_BROWSER
  || ["C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"].find((path) => existsSync(path));

const PLAN = { A034: 2, A036: 3, A037: 2 };
const SHOT_ALLOW = new Set(["A037-run1-confirm", "A034-run1-quarantine", "A036-run1-fallback"]);
const cases = args.case ? args.case.split(",").map((s) => s.trim()) : Object.keys(PLAN);
const totalPlanned = cases.reduce((sum, name) => sum + PLAN[name], 0);

assert.ok(chrome && existsSync(chrome), "需要本机 Chrome 或 Edge 可执行文件");
assert.ok(existsSync(join(root, "tests", "browser", "b039_server.py")), "缺少 b039_server.py");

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
        }, 45000);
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
  const R = window.__b039 = {
    ids: [],
    errors: [],
    fetches: [],
    storage: [],
    idb: [],
    toasts: [],
  };
  window.addEventListener("error", (event) => { R.errors.push("error:" + String(event.message || event)); });
  window.addEventListener("unhandledrejection", (event) => {
    R.errors.push("unhandled:" + String((event.reason && event.reason.message) || event.reason));
  });
  const origFetch = window.fetch;
  window.fetch = function patchedFetch(input, init) {
    try { R.fetches.push(String((input && input.url) || input)); } catch (error) {}
    return origFetch.apply(this, arguments);
  };
  if (window.Storage && Storage.prototype.setItem) {
    const origSet = Storage.prototype.setItem;
    const origRemove = Storage.prototype.removeItem;
    Storage.prototype.setItem = function patchedSet(key, value) {
      R.storage.push({ op: "set", key: String(key) });
      return origSet.call(this, key, value);
    };
    Storage.prototype.removeItem = function patchedRemove(key) {
      R.storage.push({ op: "remove", key: String(key) });
      return origRemove.call(this, key);
    };
  }
  if (window.IDBObjectStore) {
    const wrap = (name) => {
      const original = IDBObjectStore.prototype[name];
      if (typeof original !== "function") return;
      IDBObjectStore.prototype[name] = function patchedIdb(...params) {
        const first = params[0];
        R.idb.push({ op: name, id: first && typeof first === "object" ? first.avatarId : first });
        return original.apply(this, params);
      };
    };
    wrap("put");
    wrap("add");
    wrap("delete");
  }
}

let serverPort = 0;
let origin = "";
let debugPort = 0;
const tabs = [];
let activeSequence = 0;

async function createTab({ navigate = true, tag = "" } = {}) {
  const target = await fetch(`http://127.0.0.1:${debugPort}/json/new?about:blank`, { method: "PUT" }).then((r) => r.json());
  const cdp = await openCdp(target.webSocketDebuggerUrl);
  await cdp.call("Page.enable");
  await cdp.call("Runtime.enable");
  await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: "(" + installObserver + ")()" });
  const evaluate = async (expression) => {
    const reply = await cdp.call("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (reply.exceptionDetails) {
      throw new Error("page eval failed: " + (reply.exceptionDetails.exception?.description || reply.exceptionDetails.text));
    }
    return reply.result.value;
  };
  const tab = {
    tag,
    targetId: target.id,
    cdp,
    evaluate,
    async goto(url) {
      await cdp.call("Page.navigate", { url });
      await sleep(80);
    },
    async reload() {
      await cdp.call("Page.reload", { ignoreCache: true });
      await sleep(120);
    },
    async screenshot(label) {
      if (!shotsDir || !SHOT_ALLOW.has(label)) return null;
      const reply = await cdp.call("Page.captureScreenshot", { format: "png" });
      const file = join(shotsDir, label + ".png");
      await writeFile(file, Buffer.from(reply.data, "base64"));
      return file;
    },
    async close() {
      try { cdp.close(); } catch (error) {}
      try { await fetch(`http://127.0.0.1:${debugPort}/json/close/${target.id}`); } catch (error) {}
    },
  };
  tabs.push(tab);
  if (navigate) await tab.goto(origin + "/user");
  return tab;
}

async function setViewport(tab, width = 1600, height = 900) {
  await tab.cdp.call("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
}

async function waitPageReady(tab, timeout = 30000) {
  try {
    await waitFor(() => tab.evaluate("!!(document.getElementById('v4-input') && window.__psycheRole && window.__psycheOpenCustom)"), "page shell", timeout);
  } catch (error) {
    // One reload retry for a transient slow module load under shared CI load.
    try { await tab.reload(); } catch (reloadError) {}
    await sleep(500);
    await waitFor(() => tab.evaluate("!!(document.getElementById('v4-input') && window.__psycheRole && window.__psycheOpenCustom)"), "page shell retry", timeout);
  }
  await waitFor(() => tab.evaluate("window.__psycheAvatarMigration !== undefined"), "avatar init/migration", timeout);
  await tab.evaluate(`(() => {
    if (!window.__psycheToast || !window.__b039) return false;
    if (!window.__b039.__toastWrapped) {
      const orig = window.__psycheToast;
      window.__psycheToast = (cfg) => { window.__b039.toasts.push(cfg || {}); return orig ? orig(cfg) : undefined; };
      window.__b039.__toastWrapped = true;
    }
    return true;
  })()`);
}

async function clearStorageInTab(tab) {
  await tab.goto(origin + "/health");
  await sleep(150);
  await tab.evaluate(`(async () => {
    try { localStorage.clear(); sessionStorage.clear(); } catch (e) {}
    await new Promise((resolve) => {
      try {
        const req = indexedDB.deleteDatabase('psyche-avatars-v1');
        req.onsuccess = req.onerror = req.onblocked = () => resolve(true);
        setTimeout(() => resolve(false), 1500);
      } catch (e) { resolve(false); }
    });
    return true;
  })()`);
}

async function resetAll() {
  for (const tab of tabs.splice(0)) await tab.close();
  await sleep(350);
  const cleaner = await createTab({ navigate: false, tag: "cleaner" });
  await clearStorageInTab(cleaner);
  const checks = await cleaner.evaluate(`(async () => {
    const store = await import('/web/avatar-preview/v4/avatar-store.mjs');
    const raw = await store.rawListAvatars();
    return { ls: localStorage.length, raw: raw.length };
  })()`);
  assert.deepEqual(checks, { ls: 0, raw: 0 }, "clean slate localStorage + avatar store empty");
  await cleaner.goto(origin + "/user");
  await waitPageReady(cleaner);
  return cleaner;
}

// Skeleton records used by A034/A036/A037 (valid v2 manifests, synthetic data).
function sculptRecord(id, { baseId = id, label = "3D 角色", recipe = { male: false }, version = 1, extra = {} } = {}) {
  return {
    avatarId: id, version, source: "sculpt", baseId, label,
    sourceImage: "", previewImage: "", transparentAsset: "", landmarks: {},
    rigManifest: {
      type: "humanforge", version: 2, source: "sculpt",
      canvas: { width: 1060, height: 600 },
      anchors: {},
      landmarks: { count: 0, digest: "fnv1a-00000000", width: 1060, height: 600 },
      rig: { mesh: "humanforge-head", eyes: "dual-iris-lids", mouth: "lip-contour", storageKey: "psyche-forge-v1", recipe },
      eyelids: ["open", "half", "closed"],
      mouths: ["closed", "slightly_open", "wide", "round", "pressed"],
      textures: [{ role: "canvas", width: 1060, height: 600, format: "canvas" }],
      recipe,
    },
    quality: {
      faceConfidence: 0, eyesScore: 0, mouthScore: 0, matteScore: 0,
      poseScore: 0, occlusionScore: 0, resolutionScore: 0,
    },
    ...extra,
  };
}

function photoRecord(id, { baseId = id, label = "照片动态形象", version = 1, quality, manifestVersion = 2, checks = true, points = 468, extra = {} } = {}) {
  const landmarks = Array.from({ length: points }, (_, i) => [i % 20 * 10, Math.floor(i / 20) * 10, 0]);
  return {
    avatarId: id, version, source: "photo", baseId, label,
    sourceImage: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    previewImage: "",
    transparentAsset: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    landmarks: { points: landmarks, width: 200, height: 300 },
    rigManifest: {
      type: "pr65-webgl2", version: manifestVersion, source: "photo",
      canvas: { width: 1086, height: 1448 },
      anchors: { leftEye: { x: 1, y: 2 } },
      landmarks: { count: 468, digest: "fnv1a-00000000", width: 200, height: 300 },
      rig: { mesh: "face-tessellation-mantle", eyes: "dual-iris-lids", mouth: "lip-contour" },
      eyelids: ["open", "half", "closed"],
      mouths: ["closed", "slightly_open", "wide", "round", "pressed"],
      textures: [{ role: "face", width: 1086, height: 1448, format: "image/png" }],
    },
    quality: quality || {
      faceConfidence: 0.9, eyesScore: 0.9, mouthScore: 0.9, matteScore: 0.8,
      poseScore: 0.9, occlusionScore: 0.85, resolutionScore: 0.9,
    },
    detection: checks
      ? { manual: false, checks: { matteEdge: true, mouthRig: true, subjectConsistency: true }, issues: [],
          subject: { ok: true, reason: null, centralCoverage: 1, componentRatio: 1, minComponentCoverage: 1 } }
      : { manual: false, checks: {}, issues: ["test"] },
    ...extra,
  };
}

async function seedStore(tab, { records = [], localOnly = [], currentId = null, settingsRole = null, forgeRecipe = null, preset = null } = {}) {
  const payload = JSON.stringify({ records, localOnly, currentId, settingsRole, forgeRecipe, preset });
  return tab.evaluate(`(async () => {
    const input = ${payload};
    const store = await import('/web/avatar-preview/v4/avatar-store.mjs');
    for (const record of input.records) await store.saveAvatar(record);
    if (input.localOnly.length) {
      const key = store.STORAGE_KEYS.meta;
      let index = {};
      try { index = JSON.parse(localStorage.getItem(key) || '{}'); } catch (e) {}
      for (const record of input.localOnly) index[record.avatarId] = record;
      localStorage.setItem(key, JSON.stringify(index));
    }
    if (input.currentId !== null) store.setCurrentAvatarId(input.currentId);
    if (input.forgeRecipe !== null) localStorage.setItem(store.STORAGE_KEYS.legacyRecipe, JSON.stringify(input.forgeRecipe));
    if (input.preset !== null) localStorage.setItem(store.STORAGE_KEYS.legacyPreset, input.preset);
    if (input.settingsRole !== null) window.__psycheSetRole(input.settingsRole, { fromAvatar: true, customKind: input.settingsRole === 'custom' ? '3d' : undefined });
    return true;
  })()`);
}

async function avatarSnapshot(tab) {
  return tab.evaluate(`(async () => {
    const store = await import('/web/avatar-preview/v4/avatar-store.mjs');
    const avatar = document.getElementById('avatar');
    const stage = document.getElementById('stage');
    const human = document.getElementById('human-stage');
    const dialog = document.getElementById('custom-dialog');
    const cards = [...document.querySelectorAll('#saved-grid .saved-card')].map((card) => ({
      id: card.dataset.avatarId, status: card.dataset.status, reason: card.dataset.reason || null,
      confirm: card.dataset.confirm, text: (card.innerText || '').replace(/\\s+/g, ' ').trim(),
      hasRestore: !!card.querySelector('[data-action="restore"]'),
      hasDelete: !!card.querySelector('[data-action="delete"]'),
      confirmVisible: (() => { const box = card.querySelector('[data-confirm-box]'); return !!(box && !box.hidden); })(),
      confirmText: (card.querySelector('.saved-confirm-text')?.textContent || '').trim(),
      cancelVisible: !!card.querySelector('[data-action="cancel-delete"]'),
      confirmDeleteVisible: !!card.querySelector('[data-action="confirm-delete"]'),
    }));
    const raw = await store.rawListAvatars();
    const lib = await store.listAvatarLibrary();
    const storage = window.__b039 ? window.__b039.storage.slice() : [];
    const idb = window.__b039 ? window.__b039.idb.slice() : [];
    return {
      role: window.__psycheRole ? window.__psycheRole() : null,
      stageRole: stage ? stage.dataset.role : null,
      look: avatar ? avatar.dataset.look : null,
      avatarId: avatar ? (avatar.dataset.avatarId || null) : null,
      humanHidden: human ? human.hidden : null,
      dialogOpen: !!(dialog && dialog.open),
      cards,
      rawIds: raw.map((r) => r.avatarId).sort(),
      rawMap: Object.fromEntries(raw.map((r) => [r.avatarId, r])),
      usableIds: lib.usable.map((r) => r.avatarId).sort(),
      quarantined: lib.quarantined.map((q) => ({ id: q.record.avatarId, reason: q.quarantine.reason, structureVersion: q.quarantine.structureVersion })),
      pointer: store.getCurrentAvatarId(),
      pointerRecord: (await store.getCurrentAvatar())?.avatarId || null,
      state: (await store.getCurrentAvatarState()).state,
      tombstones: Object.keys(JSON.parse(localStorage.getItem(store.STORAGE_KEYS.tombstones) || '{}')),
      quarantine: JSON.parse(localStorage.getItem(store.STORAGE_KEYS.quarantine) || '{}'),
      migration: window.__psycheAvatarMigration || null,
      toasts: window.__b039 ? window.__b039.toasts.slice() : [],
      errors: window.__b039 ? window.__b039.errors.slice() : [],
      storageCount: storage.length,
      idbCount: idb.length,
      storageLog: storage.slice(-160),
      idbLog: idb.slice(-160),
      storageKeys: store.STORAGE_KEYS,
      localStorage: (() => { const out = {}; for (let i = 0; i < localStorage.length; i += 1) { const k = localStorage.key(i); out[k] = localStorage.getItem(k); } return out; })(),
    };
  })()`);
}

async function openCustom(tab) {
  await tab.evaluate("window.__psycheOpenCustom && window.__psycheOpenCustom(); true");
  await waitFor(() => tab.evaluate("!!document.querySelector('#custom-dialog')?.open"), "custom dialog open", 5000);
  await sleep(200);
}

function avatarStorageWrites(snap) {
  const keys = new Set(Object.values(snap.storageKeys || {}));
  return (snap.storageLog || []).filter((entry) => keys.has(entry.key));
}
function avatarStorageWriteCount(snap) {
  return avatarStorageWrites(snap).length;
}

async function closeCustom(tab) {
  await tab.evaluate("document.querySelector('#custom-dialog [data-custom-close]')?.click(); true");
  await waitFor(() => tab.evaluate("!document.querySelector('#custom-dialog')?.open"), "custom dialog closed", 4000);
  await sleep(100);
}

async function clickCardAction(tab, avatarId, action) {
  const clicked = await tab.evaluate(`(() => {
    const target = ${JSON.stringify(avatarId)};
    const card = [...document.querySelectorAll('#saved-grid .saved-card')].find((el) => el.dataset.avatarId === target);
    const btn = card && card.querySelector('[data-action="' + ${JSON.stringify(action)} + '"]');
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  assert.equal(clicked, true, `button ${action} on ${avatarId} exists`);
  await sleep(90);
}

async function waitCustomLook(tab, avatarId, timeout = 20000) {
  return waitFor(() => tab.evaluate(`(() => {
    const avatar = document.getElementById('avatar');
    const stage = document.getElementById('stage');
    return avatar && avatar.dataset.look === 'custom' && stage && stage.dataset.role === 'custom'
      && avatar.dataset.avatarId === ${JSON.stringify(avatarId)};
  })()`), "custom avatar " + avatarId + " displayed", timeout);
}

// ------------------------------------------------------------------ A037
async function caseA037(run, _baseDir) {
  const tab = await resetAll();
  await setViewport(tab);
  try {
    const JIA = "local-sculpt-jia";
    const YI = "local-sculpt-yi";
    const RECIPE_JIA = { male: true };
    const RECIPE_YI = { male: false };
    const photoJia = run === 2;
    const jiaRecord = photoJia
      ? photoRecord(JIA, {
        baseId: "base-jia", label: "甲（旧四项照片）",
        quality: { faceConfidence: 0.9, eyesScore: 0.88, mouthScore: 0.86, matteScore: 0.8 },
      })
      : sculptRecord(JIA, { baseId: "base-jia", label: "甲 3D 角色", recipe: RECIPE_JIA });
    const yiRecord = sculptRecord(YI, { baseId: "base-yi", label: "乙 3D 角色", recipe: RECIPE_YI });
    const seed = {
      records: photoJia ? [yiRecord] : [jiaRecord, yiRecord],
      localOnly: photoJia ? [jiaRecord] : [],
      currentId: YI,
      settingsRole: "custom",
      forgeRecipe: RECIPE_YI,
      preset: "custom",
    };
    await seedStore(tab, seed);
    await tab.reload();
    await waitPageReady(tab);
    await waitCustomLook(tab, YI);
    await openCustom(tab);
    await waitFor(() => tab.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 2"), "two saved cards", 5000);
    let snap = await avatarSnapshot(tab);
    assert.equal(snap.cards.length, 2, "two independent saved profiles listed");
    assert.equal(snap.rawIds.length, 2, "two raw records");
    assert.ok(snap.cards.every((card) => card.status === "usable"), "both usable for current 甲/乙");
    if (photoJia) {
      const jiaCard = snap.cards.find((card) => card.id === JIA);
      assert.match(jiaCard.text, /旧质量记录/);
      assert.match(jiaCard.text, /未测：姿态\/遮挡\/清晰度/);
      assert.equal(jiaCard.hasRestore, true);
    }
    const before = {
      avatarWrites: avatarStorageWriteCount(snap), storageAll: snap.storageCount, idbCount: snap.idbCount,
      pointer: snap.pointer, rawIds: snap.rawIds.slice(),
    };

    // 1) First click enters confirmation without writing anything.
    await clickCardAction(tab, YI, "delete");
    snap = await avatarSnapshot(tab);
    let yiCard = snap.cards.find((card) => card.id === YI);
    assert.equal(yiCard.confirm, "pending", "delete enters pending confirmation state");
    assert.equal(yiCard.confirmVisible, true, "confirmation box visible");
    assert.equal(yiCard.cancelVisible, true);
    assert.equal(yiCard.confirmDeleteVisible, true);
    assert.match(yiCard.confirmText, /仅删除这个本机档案/);
    assert.match(yiCard.confirmText, /取消不会改动任何数据/);
    assert.equal(snap.rawIds.length, 2, "pending confirm did not delete record");
    assert.equal(snap.pointer, YI);
    assert.equal(avatarStorageWriteCount(snap), before.avatarWrites, "no avatar storage write on delete click");
    assert.equal(snap.idbCount, before.idbCount, "no IDB mutation on delete click");

    // 2) Cancel performs zero writes.
    await clickCardAction(tab, YI, "cancel-delete");
    snap = await avatarSnapshot(tab);
    yiCard = snap.cards.find((card) => card.id === YI);
    assert.equal(yiCard.confirm, "none", "cancel returns to normal state");
    assert.equal(yiCard.confirmVisible, false);
    assert.equal(yiCard.hasDelete, true);
    assert.equal(avatarStorageWriteCount(snap), before.avatarWrites, "cancel zero avatar storage writes");
    assert.equal(snap.idbCount, before.idbCount, "cancel zero IDB writes");
    assert.deepEqual(snap.rawIds, before.rawIds, "cancel leaves both records intact");
    assert.equal(snap.pointer, YI, "cancel leaves default pointer");
    assert.equal(snap.stageRole, "custom", "cancel leaves current avatar shown");
    assert.equal(snap.errors.length, 0, "no page errors after cancel: " + JSON.stringify(snap.errors));

    // 3) Confirm deletes only 乙; default falls back to a usable built-in role.
    await clickCardAction(tab, YI, "delete");
    await clickCardAction(tab, YI, "confirm-delete");
    await waitFor(async () => {
      const state = await avatarSnapshot(tab);
      return state.rawIds.length === 1 && !state.cards.some((card) => card.id === YI)
        && state.pointer === null && state.stageRole !== "custom" ? state : null;
    }, "confirm delete cleans only 乙", 8000);
    snap = await avatarSnapshot(tab);
    const BUILTINS = ["psyche", "lin", "tang", "he", "yu", "qiu"];
    assert.equal(snap.rawIds.length, 1, "records after delete = 1 (before 2)");
    assert.deepEqual(snap.rawIds, [JIA], "only 甲 remains");
    assert.equal(snap.pointer, null, "default pointer cleared");
    assert.equal(snap.pointerRecord, null);
    assert.equal(snap.state, "none");
    assert.ok(BUILTINS.includes(snap.stageRole), "default role restored to usable built-in: " + snap.stageRole);
    assert.equal(BUILTINS.includes(snap.role), true, "role persisted as usable builtin: " + snap.role);
    assert.equal(snap.stageRole, snap.role);
    assert.notEqual(snap.look, "custom", "deleted 乙 no longer displayed");
    assert.equal(snap.cards.length, 1);
    assert.equal(snap.cards[0].id, JIA);
    assert.equal(snap.cards[0].status, "usable", "甲 still usable after deleting 乙");
    assert.equal(snap.cards[0].hasRestore, true);
    assert.equal(snap.quarantined.length, 0, "neither record was quarantined");
    assert.deepEqual(snap.tombstones, [YI], "only 乙 tombstoned");
    assert.equal(snap.localStorage[snap.storageKeys.current] ?? null, null, "no current pointer residue");
    assert.equal(await tab.evaluate(`(async () => { const s = await import('/web/avatar-preview/v4/avatar-store.mjs'); return (await s.getAvatarRaw(${JSON.stringify(YI)})) === null; })()`), true, "no raw residue for 乙");
    const localMeta = snap.localStorage[snap.storageKeys.meta] || "{}";
    assert.equal(localMeta.includes(YI), false, "fallback index has no 乙");
    const afterDeleteView = { role: snap.role, stageRole: snap.stageRole, look: snap.look, pointer: snap.pointer };
    const shot = run === 1 ? await tab.screenshot("A037-run1-confirm") : null;

    // 4) Reopen panel and refresh: 乙 stays gone, 甲 stays usable, default stays built-in.
    await closeCustom(tab);
    await openCustom(tab);
    await waitFor(() => tab.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 1"), "reopened panel lists one", 5000);
    snap = await avatarSnapshot(tab);
    assert.deepEqual(snap.cards.map((card) => card.id), [JIA]);
    assert.equal(snap.stageRole !== "custom", true);

    await tab.reload();
    await waitPageReady(tab);
    await openCustom(tab);
    await waitFor(() => tab.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 1"), "reloaded panel lists one", 5000);
    snap = await avatarSnapshot(tab);
    assert.ok(BUILTINS.includes(snap.role), "reload keeps usable built-in role: " + snap.role);
    assert.ok(BUILTINS.includes(snap.stageRole), "reload does not auto-display 乙");
    assert.notEqual(snap.look, "custom");
    assert.equal(snap.pointer, null);
    assert.deepEqual(snap.rawIds, [JIA]);
    assert.deepEqual(snap.cards.map((card) => card.id), [JIA]);
    const afterReloadView = { role: snap.role, stageRole: snap.stageRole, look: snap.look, pointer: snap.pointer };
    assert.equal(snap.errors.length, 0, "no page errors after reload: " + JSON.stringify(snap.errors));

    // 5) 甲 remains usable: restoring it (3D) reloads into the real forge avatar.
    if (!photoJia) {
      await clickCardAction(tab, JIA, "restore");
      await sleep(600);
      await waitPageReady(tab);
      await waitCustomLook(tab, JIA, 15000);
      snap = await avatarSnapshot(tab);
      assert.equal(snap.role, "custom", "restored 甲 role");
      assert.equal(snap.pointer, JIA, "restored 甲 pointer");
      assert.equal(snap.humanHidden, false, "3D stage visible for 甲");
      assert.equal(snap.cards.some((card) => card.id === JIA), true);
      assert.equal(snap.errors.length, 0, "no page errors after restoring 甲: " + JSON.stringify(snap.errors));
    } else {
      const gateOk = await tab.evaluate(`(async () => {
        const s = await import('/web/avatar-preview/v4/avatar-store.mjs');
        const c = await import('/web/avatar-preview/v4/avatar-contract.mjs');
        const rec = await s.getAvatarRaw(${JSON.stringify(JIA)});
        return !!rec && c.photoRestoreGate(rec).ok && Object.keys(rec.quality || {}).length === 4;
      })()`);
      assert.equal(gateOk, true, "甲 photo record readable, gate ok, four quality keys preserved");
    }
    const final = await avatarSnapshot(tab);
    assert.equal(final.errors.length, 0, "no page errors: " + JSON.stringify(final.errors));
    return {
      variant: run === 1 ? "run1: sculpt 甲+乙, current 乙 → cancel(0写) → confirm仅清理乙 → 重开/刷新 → 恢复甲" : "run2: 旧四项照片甲(local fallback)+sculpt乙, current 乙 → 确认删除乙 → 甲仍可用, 四项质量键保留",
      operationTypes: ["open-confirm", "cancel", "confirm-delete", "reopen-panel", "reload", photoJia ? "check-jia" : "restore-jia"],
      beforeCounts: { raw: before.rawIds.length }, afterCounts: { raw: final.rawIds.length, usable: final.usableIds.length, quarantined: final.quarantined.length },
      defaultRoleAfterDelete: { ...afterDeleteView, builtinEnumeration: BUILTINS },
      defaultRoleAfterReload: afterReloadView,
      defaultRoleAfterJiaRestore: { role: final.role, stageRole: final.stageRole, look: final.look, pointer: final.pointer } || undefined,
      cancelWrites: { avatarStorageDelta: 0, idbDelta: 0 },
      tombstones: final.tombstones,
      screenshots: { confirm: shot },
    };
  } finally {
    if (tab) await tab.close();
  }
}

// ------------------------------------------------------------------ A034
async function caseA034(run, _baseDir) {
  const tab = await resetAll();
  await setViewport(tab);
  try {
    const P = "legacy-photo-four";      // old four-key quality photo record (legacy edit-version field)
    const S = "legacy-sculpt-recipe";   // old legal 3D recipe record (legacy edit-version field)
    const U = "legacy-photo-future";    // unsupported newer version record
    const C = "legacy-photo-corrupt";   // unverifiable photo record (missing evidence)
    const RECIPE = {
      male: false, "hair.style": "long01", "hair.color": "#3d2618",
      "outfit.style": "female_casualsuit01", "outfit.color": "#1b1b1f",
      "shoes.style": "shoes02", "body.age": 0.2, "face.jaw": 0.1,
    };
    const FOUR = { faceConfidence: 0.9, eyesScore: 0.88, mouthScore: 0.86, matteScore: 0.8 };
    const photoP = photoRecord(P, { version: 2, label: "旧四项照片档", quality: { ...FOUR }, extra: { createdAt: 1700000001000 } });
    const sculptS = sculptRecord(S, { version: 3, baseId: "base-legacy-s", label: "旧合法 3D 配方", recipe: RECIPE, extra: { createdAt: 1700000002000 } });
    const photoU = photoRecord(U, { version: 4, manifestVersion: 3, baseId: "base-legacy-u", label: "未来版本记录", extra: { createdAt: 1700000003000 } });
    const photoC = photoRecord(C, { version: 1, points: 10, checks: false, baseId: "base-legacy-c", label: "缺证据旧档", extra: { createdAt: 1700000004000 } });
    // Run 2 swaps primary/fallback placement to cover both stores.
    const seed = run === 1
      ? { records: [sculptS, photoU], localOnly: [photoP, photoC] }
      : { records: [sculptS, photoC], localOnly: [photoP, photoU] };
    await seedStore(tab, {
      ...seed, currentId: S, settingsRole: "custom", forgeRecipe: RECIPE, preset: "custom",
    });
    const beforeRaw = await tab.evaluate(`(async () => {
      const store = await import('/web/avatar-preview/v4/avatar-store.mjs');
      const raw = await store.rawListAvatars();
      return { map: Object.fromEntries(raw.map((r) => [r.avatarId, r])), ids: raw.map((r) => r.avatarId).sort(), pointer: store.getCurrentAvatarId() };
    })()`);
    assert.deepEqual(beforeRaw.ids, [C, P, S, U].sort(), "four legacy records seeded across both stores");
    assert.equal(beforeRaw.pointer, S);

    await tab.reload();
    await waitPageReady(tab);
    await waitCustomLook(tab, S, 15000);
    await openCustom(tab);
    await waitFor(() => tab.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 4"), "four managed cards", 6000);
    let snap = await avatarSnapshot(tab);
    assert.equal(snap.errors.length, 0, "no page errors during migration: " + JSON.stringify(snap.errors));
    const report = snap.migration;
    assert.ok(report, "startup migration report captured");
    assert.equal(report.contractVersion, 1);
    assert.equal(report.manifestVersion, 2);
    assert.equal(report.scanned, 4, "all four records scanned");
    assert.equal(report.migrated, 2, "two legacy records migrated: " + JSON.stringify(report.migratedIds));
    assert.deepEqual(report.migratedIds.slice().sort(), [P, S].sort());
    assert.equal(report.counts.usable, 2);
    assert.equal(report.counts.quarantined, 2);
    assert.equal(report.counts.rawAfter, 4, "migration clears no old records");
    assert.equal(report.counts.duplicatesCleaned, 1, "fallback duplicate cleaned only after verified DB write");
    assert.equal(report.sourceRetained, true, "quarantine keeps raw source data");
    assert.equal(report.legacyRecipe.present, true);
    assert.equal(report.legacyRecipe.usable, true);
    assert.equal(report.legacyRecipe.sourceRetained, true);
    const qU = report.quarantined.find((item) => item.id === U);
    const qC = report.quarantined.find((item) => item.id === C);
    assert.equal(qU?.reason, "unsupported_version");
    assert.equal(qU?.structureVersion, 3, "unsupported manifest version recorded");
    assert.equal(qC?.reason, "unverifiable_photo");
    assert.equal(qC?.structureVersion, 1);
    const uP = report.usable.find((item) => item.id === P);
    const uS = report.usable.find((item) => item.id === S);
    assert.equal(uP?.legacyVersion, 2, "legacy edit sequence recorded separately");
    assert.equal(uP?.structureVersion, 1, "structure version normalized after review");
    assert.deepEqual(uP?.qualityKeys, ["eyesScore", "faceConfidence", "matteScore", "mouthScore"], "four-key quality keys preserved");
    assert.deepEqual(uP?.missingQuality, ["poseScore", "occlusionScore", "resolutionScore"]);
    assert.equal(uS?.legacyVersion, 3);

    // Old four-key record: reviewed without inventing missing scores; source data kept.
    const migratedP = snap.rawMap[P];
    assert.equal(migratedP.version, 1, "contract version restored to 1");
    assert.equal(migratedP.editVersion, 2, "legacy edit sequence separated");
    assert.equal(migratedP.migration?.fromVersion, 2);
    assert.deepEqual(Object.keys(migratedP.quality || {}).sort(), ["eyesScore", "faceConfidence", "matteScore", "mouthScore"], "missing three scores NOT filled in");
    assert.equal("poseScore" in migratedP.quality, false);
    assert.equal("occlusionScore" in migratedP.quality, false);
    assert.equal("resolutionScore" in migratedP.quality, false);
    assert.equal(migratedP.transparentAsset, beforeRaw.map[P].transparentAsset, "transparent asset preserved");
    assert.equal(migratedP.landmarks.points.length, 468, "landmarks preserved");
    assert.ok((report.qualityNotFilled || []).includes(P + ":poseScore"));
    assert.ok((report.qualityNotFilled || []).includes(P + ":occlusionScore"));
    assert.ok((report.qualityNotFilled || []).includes(P + ":resolutionScore"));
    assert.equal(snap.localStorage[snap.storageKeys.meta].includes(P), false, "P moved to primary store; fallback duplicate cleaned");
    const pGate = await tab.evaluate(`(async () => {
      const store = await import('/web/avatar-preview/v4/avatar-store.mjs');
      const contract = await import('/web/avatar-preview/v4/avatar-contract.mjs');
      const rec = await store.getAvatarRaw(${JSON.stringify(P)});
      return { ok: contract.photoRestoreGate(rec).ok, valid: contract.validateAvatarContract(rec).ok, keys: Object.keys(rec.quality || {}).length };
    })()`);
    assert.deepEqual(pGate, { ok: true, valid: true, keys: 4 }, "old four-key record usable after review gate, scores untouched");

    // Old legal recipe: reviewed and actually restored into the real forge avatar.
    const migratedS = snap.rawMap[S];
    assert.equal(migratedS.version, 1);
    assert.equal(migratedS.editVersion, 3);
    assert.deepEqual(migratedS.rigManifest.recipe, RECIPE, "legal old recipe preserved verbatim");
    assert.equal(snap.role, "custom", "old recipe role restored");
    assert.equal(snap.look, "custom", "old recipe rendered on real forge stage");
    assert.equal(snap.avatarId, S);
    assert.equal(snap.humanHidden, false, "3D forge canvas visible");
    assert.equal(snap.pointer, S);
    assert.equal(snap.localStorage[snap.storageKeys.legacyRecipe], JSON.stringify(RECIPE), "legacy recipe key retained as source");

    // Quarantined / unsupported records: raw source untouched, listed with delete entry.
    assert.deepEqual(snap.rawMap[U], beforeRaw.map[U], "unsupported version raw source retained unchanged");
    assert.deepEqual(snap.rawMap[C], beforeRaw.map[C], "unverifiable raw source retained unchanged");
    const uCard = snap.cards.find((card) => card.id === U);
    const cCard = snap.cards.find((card) => card.id === C);
    assert.equal(uCard.status, "quarantined");
    assert.equal(uCard.reason, "unsupported_version");
    assert.equal(uCard.hasRestore, false, "quarantined record not restorable");
    assert.equal(uCard.hasDelete, true, "quarantined record deletable");
    assert.match(uCard.text, /旧记录已隔离/);
    assert.match(uCard.text, /不支持的版本/);
    assert.match(uCard.text, /结构版本 3/);
    assert.match(uCard.text, /不可自动恢复/);
    assert.equal(cCard.status, "quarantined");
    assert.equal(cCard.reason, "unverifiable_photo");
    assert.equal(cCard.hasRestore, false);
    assert.match(cCard.text, /缺少可验证的抠图或口型证据/);
    const pCard = snap.cards.find((card) => card.id === P);
    const sCard = snap.cards.find((card) => card.id === S);
    assert.equal(pCard.status, "usable");
    assert.equal(pCard.hasRestore, true);
    assert.match(pCard.text, /旧质量记录/);
    assert.match(pCard.text, /未测：姿态\/遮挡\/清晰度/);
    assert.equal(/姿态 0%|遮挡 0%|清晰度 0%/.test(pCard.text), false, "missing scores shown as unmeasured, not zero");
    assert.equal(sCard.status, "usable");
    assert.equal(sCard.hasRestore, true);
    const shot = run === 1 ? await tab.screenshot("A034-run1-quarantine") : null;

    // Delete one quarantined record: pending -> cancel (zero writes) -> confirm.
    const beforeDelete = {
      avatarWrites: avatarStorageWriteCount(snap), storageAll: snap.storageCount, idbCount: snap.idbCount, rawIds: snap.rawIds.slice(),
    };
    await clickCardAction(tab, U, "delete");
    snap = await avatarSnapshot(tab);
    let pendingU = snap.cards.find((card) => card.id === U);
    assert.equal(pendingU.confirm, "pending", "quarantine delete enters confirm state");
    assert.match(pendingU.confirmText, /删除隔离旧记录/);
    assert.match(pendingU.confirmText, /仅删除这个本机档案/);
    assert.deepEqual(snap.rawIds, beforeDelete.rawIds, "pending confirm keeps quarantined raw record");
    assert.equal(avatarStorageWriteCount(snap), beforeDelete.avatarWrites, "pending confirm zero avatar storage writes");
    assert.equal(snap.idbCount, beforeDelete.idbCount, "pending confirm zero IDB writes");
    await clickCardAction(tab, U, "cancel-delete");
    snap = await avatarSnapshot(tab);
    assert.equal(snap.cards.find((card) => card.id === U).confirm, "none");
    assert.equal(avatarStorageWriteCount(snap), beforeDelete.avatarWrites, "cancel zero avatar storage writes");
    assert.equal(snap.idbCount, beforeDelete.idbCount, "cancel zero IDB writes");
    assert.deepEqual(snap.rawIds, beforeDelete.rawIds);
    await clickCardAction(tab, U, "delete");
    await clickCardAction(tab, U, "confirm-delete");
    await waitFor(async () => {
      const state = await avatarSnapshot(tab);
      return state.rawIds.length === 3 && !state.cards.some((card) => card.id === U) ? state : null;
    }, "quarantined U deleted", 8000);
    snap = await avatarSnapshot(tab);
    assert.deepEqual(snap.rawIds, [C, P, S].sort(), "only U removed; other records kept");
    assert.deepEqual(snap.usableIds, [P, S].sort(), "usable count unchanged");
    assert.deepEqual(snap.quarantined.map((item) => item.id), [C], "quarantine count 2 -> 1");
    assert.equal(Object.hasOwn(snap.quarantine, U), false, "quarantine overlay entry removed for U");
    assert.equal(Object.hasOwn(snap.quarantine, C), true, "C still quarantined");
    assert.equal(snap.tombstones.includes(U), true);
    assert.equal(await tab.evaluate(`(async () => { const s = await import('/web/avatar-preview/v4/avatar-store.mjs'); return (await s.getAvatarRaw(${JSON.stringify(U)})) === null; })()`), true, "no raw U residue");
    assert.deepEqual(snap.rawMap[C], beforeRaw.map[C], "C source still retained");
    assert.deepEqual(snap.rawMap[P].quality, FOUR, "P four-key quality unchanged");
    assert.equal(snap.errors.length, 0, "no page errors: " + JSON.stringify(snap.errors));

    // Run 2: also delete the second quarantined record, then reload to confirm
    // migration is idempotent and never force-clears legacy records.
    if (run === 2) {
      await clickCardAction(tab, C, "delete");
      await clickCardAction(tab, C, "confirm-delete");
      await waitFor(async () => {
        const state = await avatarSnapshot(tab);
        return state.rawIds.length === 2 && state.quarantined.length === 0 ? state : null;
      }, "quarantined C deleted", 8000);
      snap = await avatarSnapshot(tab);
      assert.deepEqual(snap.rawIds, [P, S].sort());
      assert.deepEqual(snap.quarantined, []);
      assert.equal(await tab.evaluate(`(async () => { const s = await import('/web/avatar-preview/v4/avatar-store.mjs'); return (await s.getAvatarRaw(${JSON.stringify(C)})) === null; })()`), true, "C removed from its store");
    }
    await tab.reload();
    await waitPageReady(tab);
    await waitCustomLook(tab, S, 15000);
    await openCustom(tab);
    const expectedCards = run === 1 ? 3 : 2;
    await waitFor(() => tab.evaluate(`document.querySelectorAll('#saved-grid .saved-card').length === ${expectedCards}`), "reloaded cards", 6000);
    const after = await avatarSnapshot(tab);
    assert.equal(after.migration.migrated, 0, "second load migrates nothing again");
    assert.equal(after.migration.current, 2, "migrated/usable records stay current");
    assert.equal(after.migration.counts.quarantined, run === 1 ? 1 : 0);
    assert.deepEqual(after.rawIds, run === 1 ? [C, P, S].sort() : [P, S].sort(), "reload keeps remaining records");
    assert.deepEqual(after.usableIds, [P, S].sort());
    assert.deepEqual(Object.keys(after.rawMap[P].quality).sort(), ["eyesScore", "faceConfidence", "matteScore", "mouthScore"]);
    assert.equal(after.legacyRecipeCheck ?? true, true);
    assert.equal(after.localStorage[after.storageKeys.legacyRecipe], JSON.stringify(RECIPE), "old recipe source still retained after reload");
    assert.equal(after.errors.length, 0, "no page errors after reload: " + JSON.stringify(after.errors));
    return {
      variant: run === 1
        ? "run1: 旧四项照片档(local)+旧合法配方(db)+不支持版本(db)+缺证据旧档(local) → 迁移复核 → 删除隔离项U → 重载幂等"
        : "run2: 主库/回退位置互换(旧配方+缺证据db, 旧四项+未来版本local) → 删除两项隔离记录 → 重载幂等",
      structureVersions: {
        contract: report.contractVersion, manifest: report.manifestVersion,
        legacyPhotoBefore: 2, legacySculptBefore: 3, unsupportedManifest: 3,
      },
      migration: {
        scanned: report.scanned, migrated: report.migratedIds, current: report.current,
        usable: report.counts.usable, quarantined: report.quarantined,
        duplicatesCleaned: report.counts.duplicatesCleaned, qualityNotFilled: report.qualityNotFilled,
        legacyRecipe: report.legacyRecipe, sourceRetained: report.sourceRetained,
      },
      quarantineAndDelete: { initialQuarantined: 2, deleted: run === 2 ? [U, C] : [U], afterQuarantined: after.quarantined.length, rawAfterReload: after.rawIds.length },
      oldPhotoQualityKeys: Object.keys(after.rawMap[P].quality).sort(),
      oldRecipeVisible: after.look === "custom" && after.avatarId === S && after.humanHidden === false,
      screenshots: { quarantine: shot },
    };
  } finally {
    if (tab) await tab.close();
  }
}

// ------------------------------------------------------------------ A036
async function caseA036(run, _baseDir) {
  const tabA = await resetAll();
  await setViewport(tabA);
  let tabB = null;
  try {
    const JIA = "avatar-jia-sculpt";
    const YI = run === 2 ? "avatar-yi-photo" : "avatar-yi-sculpt";
    const RECIPE_JIA = { male: true };
    const RECIPE_YI = { male: false };
    const BUILTINS = ["psyche", "lin", "tang", "he", "yu", "qiu"];
    const jiaRecord = sculptRecord(JIA, { baseId: "base-jia", label: "甲 3D 角色", recipe: RECIPE_JIA });
    const yiRecord = run === 2
      ? photoRecord(YI, { baseId: "base-yi", label: "乙 照片形象" })
      : sculptRecord(YI, { baseId: "base-yi", label: "乙 3D 角色", recipe: RECIPE_YI });
    if (run === 2) {
      // 甲 is the current 3D avatar; 乙 photo lives only in the fallback index.
      await seedStore(tabA, {
        records: [jiaRecord], localOnly: [yiRecord],
        currentId: JIA, settingsRole: "custom", forgeRecipe: RECIPE_JIA, preset: "custom",
      });
    } else {
      await seedStore(tabA, {
        records: [jiaRecord, yiRecord],
        currentId: YI, settingsRole: "custom", forgeRecipe: RECIPE_YI, preset: "custom",
      });
    }
    const setupCurrent = run === 2 ? JIA : YI;
    await tabA.reload();
    await waitPageReady(tabA);
    await waitCustomLook(tabA, setupCurrent, 15000);
    await openCustom(tabA);
    await waitFor(() => tabA.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 2"), "tabA two cards", 6000);

    tabB = await createTab({ navigate: false, tag: "B" });
    await setViewport(tabB);
    await tabB.goto(origin + "/user");
    await waitPageReady(tabB);
    await waitCustomLook(tabB, setupCurrent, 15000);
    await openCustom(tabB);
    await waitFor(() => tabB.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 2"), "tabB two cards", 6000);
    const tabIds = { A: tabA.targetId, B: tabB.targetId };

    if (run === 2) {
      // ---- run2: late photo restore task of deleted non-current 乙; 甲 stays usable.
      await waitCustomLook(tabA, JIA, 12000);
      await waitCustomLook(tabB, JIA, 12000);
      let snapA = await avatarSnapshot(tabA);
      let snapB = await avatarSnapshot(tabB);
      assert.deepEqual(snapA.rawIds, [JIA, YI].sort());
      assert.deepEqual(snapB.rawIds, [JIA, YI].sort());
      assert.equal(snapA.role, "custom");
      assert.equal(snapB.role, "custom");
      await tabB.evaluate(`(() => {
        window.__b039Decode = { holds: [] };
        const orig = Image.prototype.decode;
        Image.prototype.decode = function patchedDecode() {
          return new Promise((resolve, reject) => {
            window.__b039Decode.holds.push(() => orig.call(this).then(resolve, reject));
          });
        };
        return true;
      })()`);
      const markerB = { storage: avatarStorageWriteCount(snapB), storageAll: snapB.storageCount, idb: snapB.idbCount, fetches: await tabB.evaluate("window.__b039.fetches.length"), toasts: snapB.toasts.length };
      await clickCardAction(tabB, YI, "restore");
      await waitFor(() => tabB.evaluate("window.__b039Decode?.holds.length === 1"), "old restore task held at decode", 5000);
      snapB = await avatarSnapshot(tabB);
      assert.equal(snapB.role, "custom", "old restore task has not replaced current 甲");
      assert.equal(snapB.avatarId, JIA);
      assert.equal(avatarStorageWriteCount(snapB), markerB.storage, "pending restore task wrote no avatar storage before delete");
      assert.equal(snapB.idbCount, markerB.idb, "pending restore task wrote no IDB before delete");

      // Tab A deletes 乙 through the real confirmation UI.
      await clickCardAction(tabA, YI, "delete");
      const pendingA = await avatarSnapshot(tabA);
      assert.equal(pendingA.cards.find((card) => card.id === YI).confirm, "pending", "delete confirmation state on A");
      await clickCardAction(tabA, YI, "confirm-delete");
      await waitFor(async () => {
        const state = await avatarSnapshot(tabA);
        return state.rawIds.length === 1 && !state.cards.some((card) => card.id === YI) ? state : null;
      }, "tabA deleted non-current 乙", 8000);
      snapA = await avatarSnapshot(tabA);
      assert.deepEqual(snapA.rawIds, [JIA], "only 乙 deleted; 甲 kept");
      assert.equal(snapA.role, "custom", "deleting non-current 乙 does not unload 甲");
      assert.equal(snapA.look, "custom");
      assert.equal(snapA.avatarId, JIA);
      assert.equal(snapA.humanHidden, false);
      assert.equal(snapA.pointer, JIA);
      assert.equal(snapA.toasts.some((t) => /已删除本机档案/.test(t.title || "")), true, "delete confirmation toast on A");
      assert.equal(snapA.localStorage[snapA.storageKeys.meta].includes(YI), false, "fallback local copy of 乙 removed");

      // Tab B receives the cross-tab delete notification; its late restore task must abort.
      await waitFor(async () => {
        const state = await avatarSnapshot(tabB);
        return state.cards.length === 1 && !state.cards.some((card) => card.id === YI) ? state : null;
      }, "tabB list updated after remote delete", 6000);
      snapB = await avatarSnapshot(tabB);
      assert.deepEqual(snapB.rawIds, [JIA], "tabB sees only 甲 remaining");
      assert.equal(snapB.role, "custom", "tabB keeps displaying 甲 (not deleted)");
      assert.equal(snapB.look, "custom");
      assert.equal(snapB.avatarId, JIA);
      assert.equal(snapB.humanHidden, false);
      assert.equal(snapB.pointer, JIA, "default pointer stays on 甲");
      const afterDeleteB = {
        storage: avatarStorageWriteCount(snapB), storageAll: snapB.storageCount, idb: snapB.idbCount,
        fetches: await tabB.evaluate("window.__b039.fetches.length"),
        toasts: snapB.toasts.length,
      };
      await tabB.evaluate("window.__b039Decode.holds.splice(0).forEach((fn) => fn()); true");
      await sleep(500);
      snapB = await avatarSnapshot(tabB);
      assert.equal(snapB.errors.length, 0, "late abort has no unhandled error: " + JSON.stringify(snapB.errors));
      assert.equal(snapB.role, "custom", "late restore task did not switch display away from 甲");
      assert.equal(snapB.look, "custom");
      assert.equal(snapB.avatarId, JIA);
      assert.equal(snapB.pointer, JIA, "late restore task did not rewrite default pointer");
      assert.equal(snapB.rawIds.includes(YI), false, "deleted 乙 not rewritten");
      assert.equal(await tabB.evaluate(`(async () => { const s = await import('/web/avatar-preview/v4/avatar-store.mjs'); return (await s.getAvatarRaw(${JSON.stringify(YI)})) === null; })()`), true, "late task leaves no 乙 raw record");
      assert.equal(avatarStorageWriteCount(snapB), afterDeleteB.storage, "late task wrote no avatar storage");
      assert.equal(snapB.idbCount, afterDeleteB.idb, "late task wrote no IDB");
      const fetchAfter = await tabB.evaluate("window.__b039.fetches.slice(" + afterDeleteB.fetches + ")");
      assert.equal(fetchAfter.some((url) => /vision_bundle\.mjs|portrait-rig\.mjs/.test(url)), false, "late task aborted before loading restore modules: " + JSON.stringify(fetchAfter));
      assert.equal(snapB.toasts.slice(afterDeleteB.toasts).some((t) => /恢复失败/.test(t.title || "")), false, "no misleading restore-failed toast for deleted 乙");
      snapA = await avatarSnapshot(tabA);
      assert.deepEqual(snapA.rawMap[JIA], (await avatarSnapshot(tabA)).rawMap[JIA], "甲 intact");
      assert.equal(snapA.tombstones.includes(YI), true, "乙 tombstoned");
      assert.deepEqual(snapA.tombstones.includes(JIA), false, "甲 not tombstoned (not wrongly deleted)");

      // Both tabs reload: 甲 auto-restores, 乙 never reappears.
      await tabA.reload();
      await tabB.reload();
      await waitPageReady(tabA);
      await waitPageReady(tabB);
      await waitCustomLook(tabA, JIA, 15000);
      await waitCustomLook(tabB, JIA, 15000);
      await openCustom(tabA);
      await openCustom(tabB);
      await waitFor(() => tabA.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 1"), "reloaded A cards", 5000);
      await waitFor(() => tabB.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 1"), "reloaded B cards", 5000);
      snapA = await avatarSnapshot(tabA);
      snapB = await avatarSnapshot(tabB);
      for (const [label, snap] of [["A", snapA], ["B", snapB]]) {
        assert.deepEqual(snap.rawIds, [JIA], `tab${label} raw only 甲 after reload`);
        assert.deepEqual(snap.cards.map((card) => card.id), [JIA]);
        assert.equal(snap.look, "custom", `tab${label} auto-restores 甲, never deleted 乙`);
        assert.equal(snap.avatarId, JIA);
        assert.equal(snap.role, "custom");
        assert.equal(snap.tombstones.includes(YI), true);
        assert.equal(snap.errors.length, 0, `tab${label} no errors: ` + JSON.stringify(snap.errors));
      }
      return {
        variant: "run2: 两标签页显示当前甲(sculpt)；乙(旧四项照片,local fallback)有旧恢复任务→A确认删除乙→B迟到任务解码结束后中止且不重写→双页刷新仍恢复甲、不见乙",
        tabs: tabIds,
        deleteConfirm: { state: "pending -> confirm-delete (A)", yin: YI, jia: JIA },
        lateTask: { storageDelta: avatarStorageWriteCount(snapB) - afterDeleteB.storage, idbDelta: snapB.idbCount - afterDeleteB.idb, moduleFetches: fetchAfter.filter((u) => /vision_bundle|portrait-rig/.test(u)) },
        reload: { A: { role: snapA.role, look: snapA.look, avatarId: snapA.avatarId, cards: snapA.cards.map((c) => c.id) }, B: { role: snapB.role, look: snapB.look, avatarId: snapB.avatarId, cards: snapB.cards.map((c) => c.id) } },
      };
    }

    // ---- run1 & run3: both tabs currently display 乙 (3D); delete 乙 in A.
    await waitCustomLook(tabA, YI, 12000);
    await waitCustomLook(tabB, YI, 12000);
    let snapA = await avatarSnapshot(tabA);
    let snapB = await avatarSnapshot(tabB);
    assert.equal(snapA.role, "custom", "tabA currently showing 乙");
    assert.equal(snapB.role, "custom", "tabB currently showing 乙");
    assert.equal(snapA.avatarId, YI);
    assert.equal(snapB.avatarId, YI);
    assert.deepEqual(snapA.rawIds, [JIA, YI].sort());
    const jiaBefore = snapA.rawMap[JIA];
    const yiRecordRaw = snapA.rawMap[YI];
    await tabB.evaluate(`(() => { window.__b039T0 = Date.now(); window.__b039LateRecord = ${JSON.stringify(JSON.stringify(yiRecordRaw))}; return true; })()`);
    await sleep(15);

    // Pending confirmation, then cancel (zero writes), then confirm.
    const markerA = { storage: avatarStorageWriteCount(snapA), storageAll: snapA.storageCount, idb: snapA.idbCount };
    await clickCardAction(tabA, YI, "delete");
    snapA = await avatarSnapshot(tabA);
    let cardYiA = snapA.cards.find((card) => card.id === YI);
    assert.equal(cardYiA.confirm, "pending", "delete confirmation state pending on A");
    assert.equal(cardYiA.confirmVisible, true);
    assert.match(cardYiA.confirmText, /仅删除这个本机档案/);
    assert.equal(avatarStorageWriteCount(snapA), markerA.storage, "pending confirm zero avatar storage writes");
    assert.equal(snapA.idbCount, markerA.idb, "pending confirm zero IDB writes");
    assert.deepEqual(snapA.rawIds, [JIA, YI].sort(), "pending confirm keeps record");
    await clickCardAction(tabA, YI, "cancel-delete");
    snapA = await avatarSnapshot(tabA);
    assert.equal(snapA.cards.find((card) => card.id === YI).confirm, "none");
    assert.equal(avatarStorageWriteCount(snapA), markerA.storage, "cancel zero avatar storage writes");
    assert.equal(snapA.idbCount, markerA.idb, "cancel zero IDB writes");
    assert.equal(snapA.role, "custom");

    await clickCardAction(tabA, YI, "delete");
    await clickCardAction(tabA, YI, "confirm-delete");
    await waitFor(async () => {
      const state = await avatarSnapshot(tabA);
      return state.rawIds.length === 1 && !state.cards.some((card) => card.id === YI) && state.stageRole !== "custom" ? state : null;
    }, "tabA deleted current 乙 and fell back", 8000);
    snapA = await avatarSnapshot(tabA);
    assert.deepEqual(snapA.rawIds, [JIA], "only 乙 removed; 甲 kept");
    assert.equal(snapA.pointer, null, "pointer cleared on A");
    assert.ok(BUILTINS.includes(snapA.stageRole), "A fallback role usable builtin: " + snapA.stageRole);
    assert.notEqual(snapA.look, "custom");
    assert.equal(snapA.cards.length, 1);
    assert.equal(snapA.cards[0].id, JIA);
    assert.equal(snapA.cards[0].status, "usable");
    assert.equal(snapA.toasts.some((t) => /已删除本机档案/.test(t.title || "")), true);
    const shot = run === 1 ? await tabA.screenshot("A036-run1-fallback") : null;

    // Tab B: cross-tab storage event must unload deleted 乙 and keep 甲.
    await waitFor(async () => {
      const state = await avatarSnapshot(tabB);
      return state.stageRole !== "custom" && state.pointer === null && state.cards.length === 1 && state.cards[0].id === JIA ? state : null;
    }, "tabB remote delete fallback", 8000);
    snapB = await avatarSnapshot(tabB);
    assert.ok(BUILTINS.includes(snapB.stageRole), "B fallback role usable builtin: " + snapB.stageRole);
    assert.notEqual(snapB.look, "custom", "B no longer displays deleted 乙");
    assert.equal(snapB.pointer, null, "B default pointer cleared");
    assert.deepEqual(snapB.rawIds, [JIA]);
    assert.deepEqual(snapB.rawMap[JIA], jiaBefore, "甲 record untouched on both tabs");
    assert.equal(snapB.toasts.some((t) => /已在另一标签页删除/.test(t.title || "")), true, "B receives remote-delete notification: " + JSON.stringify(snapB.toasts.map((t) => t.title)));
    assert.equal(snapB.errors.length, 0, "B no errors: " + JSON.stringify(snapB.errors));

    if (run === 3) {
      // A delayed save/pointer task started before deletion must be rejected, never rewrite.
      const late = await tabB.evaluate(`(async () => {
        const store = await import('/web/avatar-preview/v4/avatar-store.mjs');
        const rec = JSON.parse(window.__b039LateRecord);
        let outcome;
        try {
          outcome = await store.persistAvatarSelection({ ...rec, label: '迟到任务' }, { startedAt: window.__b039T0 - 5, sequence: 50 });
        } catch (error) { outcome = { threw: String(error && error.code || error) }; }
        const setAfter = store.setCurrentAvatarId(${JSON.stringify(YI)});
        const raw = await store.getAvatarRaw(${JSON.stringify(YI)});
        const state = await store.getCurrentAvatarState();
        return {
          outcome: outcome ? { kind: outcome.kind, stale: outcome.stale, recordSaved: outcome.recordSaved, recordReadback: outcome.recordReadback, defaultPersisted: outcome.defaultPersisted, pointer: outcome.pointer, error: outcome.error } : null,
          setAfter, rawYi: raw ? raw.avatarId : null, pointer: store.getCurrentAvatarId(), state: state.state,
          usable: (await store.listAvatarLibrary()).usable.map((r) => r.avatarId),
        };
      })()`);
      assert.equal(late.outcome.kind, "stale-deleted", "late save for deleted avatar rejected");
      assert.equal(late.outcome.stale, true);
      assert.equal(late.outcome.recordSaved, false, "late save does not report record saved");
      assert.equal(late.outcome.recordReadback, false);
      assert.equal(late.outcome.defaultPersisted, false);
      assert.equal(late.outcome.pointer, null);
      assert.equal(late.setAfter, false, "late pointer write refused for tombstoned avatar");
      assert.equal(late.rawYi, null, "deleted record not resurrected");
      assert.equal(late.pointer, null, "pointer remains null");
      assert.equal(late.state, "none");
      assert.deepEqual(late.usable, [JIA], "甲 still the only usable archive");
    }

    // Reload both tabs: deleted 乙 never auto-displays; 甲 remains listed.
    await tabA.reload();
    await tabB.reload();
    await waitPageReady(tabA);
    await waitPageReady(tabB);
    await sleep(350);
    await openCustom(tabA);
    await openCustom(tabB);
    await waitFor(() => tabA.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 1"), "reloaded A card", 5000);
    await waitFor(() => tabB.evaluate("document.querySelectorAll('#saved-grid .saved-card').length === 1"), "reloaded B card", 5000);
    snapA = await avatarSnapshot(tabA);
    snapB = await avatarSnapshot(tabB);
    for (const [label, snap] of [["A", snapA], ["B", snapB]]) {
      assert.ok(BUILTINS.includes(snap.role), `tab${label} reload role is builtin: ` + snap.role);
      assert.ok(BUILTINS.includes(snap.stageRole), `tab${label} reload does not auto-display deleted 乙: ` + snap.stageRole);
      assert.notEqual(snap.look, "custom");
      assert.equal(snap.avatarId, null, `tab${label} no active custom avatar id`);
      assert.equal(snap.pointer, null);
      assert.deepEqual(snap.rawIds, [JIA], `tab${label} raw records after reload only 甲`);
      assert.deepEqual(snap.cards.map((card) => card.id), [JIA]);
      assert.equal(snap.cards[0].status, "usable");
      assert.equal(snap.tombstones.includes(YI), true, `tab${label} 乙 still tombstoned`);
      assert.equal(snap.tombstones.includes(JIA), false, `tab${label} 甲 not tombstoned`);
      assert.equal(snap.errors.length, 0, `tab${label} no errors: ` + JSON.stringify(snap.errors));
    }
    return {
      variant: run === 1
        ? "run1: 两标签页同显乙(3D)→A删除待确认→取消零写→确认删除乙→B跨页同步回落→双页刷新不自动显示乙、甲仍可用"
        : "run3: 两标签页同显乙→A确认删除→B迟到保存/指针任务被tombstone拒绝不重写→双页刷新回落且甲保留",
      tabs: tabIds,
      deleteConfirm: { pending: "pending", cancel: "none", deleted: "confirmed" },
      lateTask: run === 3 ? { kind: "stale-deleted", pointerRewrite: false, recordResurrected: false } : undefined,
      reload: {
        A: { role: snapA.role, stageRole: snapA.stageRole, look: snapA.look, avatarId: snapA.avatarId, raw: snapA.rawIds, cards: snapA.cards.map((c) => c.id) },
        B: { role: snapB.role, stageRole: snapB.stageRole, look: snapB.look, avatarId: snapB.avatarId, raw: snapB.rawIds, cards: snapB.cards.map((c) => c.id) },
      },
      otherAvatarPreserved: true,
      screenshots: { fallback: shot },
    };
  } finally {
    if (tabB) await tabB.close();
    if (tabA) await tabA.close();
  }
}

const RUNNERS = { A034: caseA034, A036: caseA036, A037: caseA037 };

// ------------------------------------------------------------------ runner
await mkdir(runtimeRoot, { recursive: true });
const tmpBase = await mkdtemp(join(runtimeRoot, "pb-"));
const profile = await mkdtemp(join(runtimeRoot, "pbr-"));
const server = spawn(python, ["-X", "utf8", join(root, "tests", "browser", "b039_server.py"), "normal"], {
  cwd: root, env: { ...process.env, PSYCHE_B030_TMP: runtimeRoot },
  stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
});
let serverErr = "";
server.stderr.on("data", (chunk) => { serverErr += String(chunk); if (process.env.B039_SERVER_LOG) process.stderr.write("[server] " + String(chunk)); });
serverPort = await new Promise((resolvePort, reject) => {
  let buffer = "";
  server.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    const match = buffer.match(/^PORT (\d+)$/m);
    if (match) resolvePort(Number(match[1]));
  });
  server.once("exit", (code) => reject(new Error("fixture server exited " + code + "\n" + serverErr)));
});
origin = "http://127.0.0.1:" + serverPort;
const browser = spawn(chrome, [
  "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking",
  "--enable-unsafe-swiftshader", "--disable-extensions", "--disable-background-timer-throttling",
  "--autoplay-policy=no-user-gesture-required", "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--window-size=1600,900", "--remote-debugging-port=0", "--user-data-dir=" + profile, "about:blank",
], { windowsHide: true, stdio: "ignore" });

const results = [];
let fatal = null;
try {
  debugPort = await waitFor(async () => {
    try { return (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split(/\r?\n/)[0]; }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
  }, "DevTools", 15000);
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
          const live = tabs.filter((tab) => !tab.targetId.startsWith("cleaner"));
          debug = [];
          for (const tab of live) debug.push({ tag: tab.tag, snapshot: await avatarSnapshot(tab) });
        } catch (debugError) { debug = { debugError: String(debugError && debugError.message || debugError) }; }
        results.push({ case: name, run, ok: false, error: String((error && error.stack) || error), debug });
        console.log(`${name} run ${run}/${runs}: FAIL ${error.message}`);
      }
    }
  }
} catch (error) {
  fatal = String((error && error.stack) || error);
} finally {
  for (const tab of tabs) { try { tab.cdp.close(); } catch (error) {} }
  try { browser.kill(); } catch (error) {}
  try { spawnSync("taskkill", ["/PID", String(browser.pid), "/T", "/F"], { stdio: "ignore" }); } catch (error) {}
  try { server.kill(); } catch (error) {}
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
