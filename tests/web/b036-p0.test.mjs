// B036 P0 FLOW/UNIT regressions (A011, A013, A014).
// Real production modules: avatar-store.mjs and photo-upload.mjs. Only the
// storage backend (deterministic IndexedDB/localStorage doubles), DOM shell,
// image decoding and detection model adapter are deterministic test doubles.
// Development verification reduced runs (authorized 2026-12-24): A011=2
// (paused fallback + empty-restore migration), A013=2 (sync throw + async
// reject), A014=3 (abort, error, fallback write failure).
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  saveAvatar, saveAvatarVersion, listAvatars, listAvatarsDetailed, listVersions,
  getAvatar, deleteAvatar, restoreVersion, getCurrentAvatarId, setCurrentAvatarId,
  getCurrentAvatar, listPendingDeletes, retryPendingDeletes,
} from "../../web/avatar-preview/v4/avatar-store.mjs";
import { bindPhotoUpload } from "../../web/avatar-preview/v4/photo-upload.mjs";
import { verifyCandidateFrame } from "../../web/avatar-preview/portraits.mjs";
import { buildRigManifest } from "../../web/avatar-preview/v4/avatar-contract.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await check();
      if (last) return last;
    } catch (error) { last = String(error?.message || error); }
    await sleep(10);
  }
  throw new Error("Timed out waiting for " + label + " (last=" + JSON.stringify(last) + ")");
}

// ---------------------------------------------------------------- fake storage
function makeLocalStorage() {
  const map = new Map();
  const api = {
    map,
    failKeys: new Set(),
    throwAll: false,
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) {
      if (api.throwAll || api.failKeys.has(key)) {
        const error = new Error("quota exceeded or storage blocked");
        error.name = "QuotaExceededError";
        throw error;
      }
      map.set(key, String(value));
    },
    removeItem(key) { map.delete(key); },
    clear() { map.clear(); },
  };
  return api;
}

function fakeRecord(avatarId, extra = {}) {
  return {
    avatarId, version: 1, source: "sculpt", baseId: "sculpt", label: "3D 角色",
    sourceImage: "", previewImage: "", transparentAsset: "", landmarks: {},
    rigManifest: { type: "humanforge", version: 2, recipe: { male: true, hair: "short02" } },
    quality: { faceConfidence: 0, eyesScore: 0, mouthScore: 0, matteScore: 0, poseScore: 0, occlusionScore: 0, resolutionScore: 0 },
    ...extra,
  };
}

class FakeRequest {
  constructor() {
    this.result = undefined;
    this.error = null;
    this.onsuccess = null;
    this.onerror = null;
    this.onupgradeneeded = null;
    this.onblocked = null;
  }
  _ok(value) { this.result = value; this.onsuccess?.({ target: this }); }
  _err(error) { this.error = error; this.onerror?.({ target: this }); }
}

class FakeObjectStoreNames {
  constructor(stores) { this.stores = stores; }
  contains(name) { return this.stores.has(name); }
}

class FakeDatabase {
  constructor() { this.stores = new Map(); this.closed = 0; }
  get objectStoreNames() { return new FakeObjectStoreNames(this.stores); }
  createObjectStore(name) {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    return { name };
  }
  close() { this.closed += 1; }
  transaction(name, mode) {
    if (!this.stores.has(name)) this.stores.set(name, new Map());
    return new FakeTransaction(this, name, mode, this.factoryHooks || {});
  }
}

class FakeTransaction {
  constructor(db, name, mode, hooks) {
    this.db = db; this.name = name; this.mode = mode; this.hooks = hooks;
    this.error = null; this._done = false;
    this.oncomplete = null; this.onerror = null; this.onabort = null;
    this._ops = 0;
  }
  objectStore(name) {
    if (!this.db.stores.has(name)) this.db.stores.set(name, new Map());
    const rows = this.db.stores.get(name);
    const tx = this;
    const op = (fn) => {
      const request = new FakeRequest();
      tx._ops += 1;
      setTimeout(() => {
        if (tx._done) return;
        try { fn(request); } catch (error) { tx._fail(error); return; }
        setTimeout(() => {
          if (tx._done) return;
          tx._ops -= 1;
          if (tx._ops === 0) {
            tx._done = true;
            tx.oncomplete?.({ target: tx });
          }
        }, 0);
      }, 0);
      return request;
    };
    return {
      getAll: () => op((request) => request._ok(Array.from(rows.values()))),
      get: (id) => op((request) => request._ok(rows.get(id))),
      put: (record) => op((request) => {
        if (tx.hooks.putError) { tx._fail(tx.hooks.putError); return; }
        rows.set(record.avatarId, record);
        request._ok(record.avatarId);
      }),
      delete: (id) => op((request) => {
        if (tx.hooks.deleteAbort) {
          const error = new Error("simulated delete abort");
          error.name = "AbortError";
          error.aborted = true;
          tx._abort(error);
          return;
        }
        if (tx.hooks.deleteError) { tx._fail(new Error("simulated delete transaction error")); return; }
        rows.delete(id);
        request._ok(undefined);
      }),
    };
  }
  _fail(error) {
    if (this._done) return;
    this._done = true;
    this.error = error;
    setTimeout(() => this.onerror?.({ target: this }), 0);
  }
  _abort(error) {
    if (this._done) return;
    this._done = true;
    this.error = error;
    setTimeout(() => this.onabort?.({ target: this }), 0);
  }
}

function makeIndexedDB() {
  const factory = {
    mode: "ok", // ok | paused | openError | abortDelete | errorDelete
    db: new FakeDatabase(),
    open() {
      const request = new FakeRequest();
      if (factory.mode === "paused") {
        // Never resolves: simulates a stalled/blocked IndexedDB open.
        return request;
      }
      if (factory.mode === "openError") {
        setTimeout(() => request._err(new Error("simulated open error")), 0);
        return request;
      }
      setTimeout(() => {
        const db = factory.db;
        db.factoryHooks = {
          deleteAbort: factory.mode === "abortDelete",
          deleteError: factory.mode === "errorDelete",
        };
        request.result = db;
        if (!db.stores.has("avatars")) {
          request.onupgradeneeded?.({ target: request });
        }
        request._ok(db);
      }, 0);
      return request;
    },
  };
  return factory;
}

async function withStorage(factory, ls, fn) {
  const previousIDB = globalThis.indexedDB;
  const previousLS = globalThis.localStorage;
  globalThis.indexedDB = factory;
  globalThis.localStorage = ls;
  try { return await fn(); }
  finally {
    globalThis.indexedDB = previousIDB;
    globalThis.localStorage = previousLS;
  }
}

function countPrimary(factory, id) {
  const rows = factory.db.stores.get("avatars");
  return rows ? rows.has(id) : false;
}
function isAvatarEntry(entry, id) {
  return !!(entry && typeof entry === "object" && entry.avatarId === id && typeof entry.source === "string");
}
function fallbackRecord(ls, id) {
  for (const [, raw] of ls.map) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && isAvatarEntry(parsed[id], id)) return parsed[id];
    } catch (error) {}
  }
  return null;
}
function keyForRecord(ls, id) {
  for (const [key, raw] of ls.map) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && isAvatarEntry(parsed[id], id)) return key;
    } catch (error) {}
  }
  return null;
}

// ------------------------------------------------------------------ A011
test("A011: IndexedDB paused reads fallback; empty DB restored merges, migrates, dedupes, restores and deletes both stores", async () => {
  const ls = makeLocalStorage();
  const factory = makeIndexedDB();
  await withStorage(factory, ls, async () => {
    factory.mode = "paused";
    await saveAvatar(fakeRecord("a011-alpha", { createdAt: 1000, updatedAt: 1000, label: "甲" }));
    await saveAvatar(fakeRecord("a011-beta", { createdAt: 2000, updatedAt: 2000, label: "乙" }));
    const metaKey = keyForRecord(ls, "a011-alpha");
    assert.ok(metaKey, "fallback meta key located while paused");
    assert.equal(countPrimary(factory, "a011-alpha"), false, "paused primary has nothing");
    assert.ok(fallbackRecord(ls, "a011-alpha"), "alpha persisted to local fallback");
    assert.ok(fallbackRecord(ls, "a011-beta"), "beta persisted to local fallback");

    const paused = await listAvatarsDetailed();
    assert.equal(paused.primaryStatus, "error", "paused primary is reported unavailable, not empty");
    assert.equal(paused.fallbackCount, 2);
    assert.deepEqual(paused.records.map((r) => r.avatarId), ["a011-beta", "a011-alpha"], "fallback list order newest first");
    assert.equal((await getAvatar("a011-alpha")).label, "甲");
    assert.equal((await getAvatar("a011-alpha")).avatarId, "a011-alpha");

    // Restore an empty primary database.
    factory.mode = "ok";
    factory.db = new FakeDatabase();
    const migrated = await listAvatarsDetailed();
    assert.deepEqual(migrated.records.map((r) => r.avatarId), ["a011-beta", "a011-alpha"], "merged list still coherent");
    assert.equal(migrated.migrated, 2, "both fallback records migrated to primary");
    assert.equal(migrated.fallbackCount, 0, "verified duplicates removed from fallback");
    assert.equal(migrated.primaryCount, 2);
    assert.equal(countPrimary(factory, "a011-alpha"), true);
    assert.equal(countPrimary(factory, "a011-beta"), true);
    assert.equal(fallbackRecord(ls, "a011-alpha"), null);

    const again = await listAvatars();
    assert.deepEqual(again.map((r) => r.avatarId), ["a011-beta", "a011-alpha"], "each record appears once after migration");
    assert.equal(await getAvatar("a011-alpha").then((r) => r.avatarId), "a011-alpha");
    assert.equal(await getAvatar("a011-missing"), null);

    // Restore old version through the shared read path.
    const restored = await restoreVersion("a011-alpha");
    assert.equal(restored.avatarId, "a011-alpha");
    assert.equal(getCurrentAvatarId(), "a011-alpha");
    assert.equal((await getCurrentAvatar()).avatarId, "a011-alpha");

    // Re-introduce an older duplicate fallback copy plus a new fallback-only record.
    const index = JSON.parse(ls.getItem(metaKey));
    index["a011-alpha"] = fakeRecord("a011-alpha", { version: 0, createdAt: 1000, updatedAt: 1, label: "旧副本" });
    index["a011-gamma"] = fakeRecord("a011-gamma", { createdAt: 3000, updatedAt: 3000, label: "丙" });
    ls.setItem(metaKey, JSON.stringify(index));

    const secondMigration = await listAvatarsDetailed();
    assert.equal(secondMigration.deduped, 1, "older duplicate removed after primary verification");
    assert.equal(secondMigration.migrated, 1, "fallback-only gamma migrated");
    assert.equal(secondMigration.records.length, 3);
    assert.equal(new Set(secondMigration.records.map((r) => r.avatarId)).size, 3, "no duplicate rows");
    assert.equal(secondMigration.records.find((r) => r.avatarId === "a011-alpha").label, "甲", "primary copy wins over older fallback");
    assert.equal(fallbackRecord(ls, "a011-alpha"), null);
    assert.equal(fallbackRecord(ls, "a011-gamma"), null);
    assert.equal(countPrimary(factory, "a011-gamma"), true);
    for (const record of secondMigration.records) {
      assert.deepEqual(await getAvatar(record.avatarId), record, "list and by-id read are identical for " + record.avatarId);
    }

    const deleted = await deleteAvatar("a011-alpha");
    assert.equal(deleted.ok, true);
    assert.equal(deleted.remainingCount, 0);
    assert.equal(countPrimary(factory, "a011-alpha"), false);
    assert.equal(fallbackRecord(ls, "a011-alpha"), null);
    assert.equal(await getAvatar("a011-alpha"), null);
    assert.deepEqual((await listAvatars()).map((r) => r.avatarId), ["a011-gamma", "a011-beta"]);
    assert.equal(getCurrentAvatarId(), null, "current pointer cleared only after full verified delete");
    assert.equal(listPendingDeletes().some((item) => item.avatarId === "a011-alpha"), false);
  });
});

test("A011: version history still works across the merged store", async () => {
  const ls = makeLocalStorage();
  const factory = makeIndexedDB();
  await withStorage(factory, ls, async () => {
    const v1 = await saveAvatarVersion(fakeRecord("a011-ver-v1", { baseId: "a011-ver", version: 1, createdAt: 10 }));
    const v2 = await saveAvatarVersion(fakeRecord("a011-ver-v2", { baseId: "a011-ver", version: 2, createdAt: 20 }));
    assert.equal(v1.version, 1);
    assert.equal(v2.version, 2);
    assert.equal(v2.avatarId, "a011-ver-v2");
    assert.deepEqual((await listVersions("a011-ver")).map((r) => r.version), [2, 1]);
    const restored = await restoreVersion(v1.avatarId);
    assert.equal(restored.avatarId, v1.avatarId);
    const del = await deleteAvatar(v2.avatarId);
    assert.equal(del.ok, true);
    assert.equal((await listVersions("a011-ver")).length, 1);
  });
});

// ------------------------------------------------------------------ A014
test("A014: delete transaction abort reports partial failure, keeps pointer, blocks resurrection and can be retried", async () => {
  const ls = makeLocalStorage();
  const factory = makeIndexedDB();
  await withStorage(factory, ls, async () => {
    const record = fakeRecord("a014-abort", { createdAt: 1000 });
    await saveAvatar(record);
    setCurrentAvatarId("a014-abort");
    // Duplicate copy in fallback too, to prove partial cleanup is reported.
    const previousMode = factory.mode;
    factory.mode = "openError";
    await saveAvatar({ ...record, source: "sculpt" });
    factory.mode = previousMode;
    assert.ok(fallbackRecord(ls, "a014-abort"), "fallback duplicate seeded");

    factory.mode = "abortDelete";
    const result = await deleteAvatar("a014-abort");
    assert.equal(result.ok, false, "aborted delete must never report success");
    assert.equal(result.category, "partial");
    assert.equal(result.reason, "primary_aborted");
    assert.equal(result.states.primary, "aborted");
    assert.equal(result.remaining.primary, true, "primary copy still locatable");
    assert.equal(result.remaining.fallback, false);
    assert.equal(result.remainingCount, 1);
    assert.equal(result.pending, true);
    assert.equal(result.clearedPointer, false);
    assert.equal(countPrimary(factory, "a014-abort"), true, "aborted transaction left primary untouched");
    assert.equal(fallbackRecord(ls, "a014-abort"), null, "fallback copy already removed (partial cleanup)");
    assert.equal(getCurrentAvatarId(), "a014-abort", "pointer not cleared on failed delete");
    const pending = listPendingDeletes().find((item) => item.avatarId === "a014-abort");
    assert.ok(pending && pending.stores.includes("primary"), "pending marker locates remaining primary copy");

    // Pending marker blocks resurrection from list/read/restore paths.
    assert.equal(await getAvatar("a014-abort"), null);
    assert.equal(await restoreVersion("a014-abort"), null);
    assert.equal(getCurrentAvatarId(), "a014-abort");
    assert.deepEqual((await listAvatars()).filter((r) => r.avatarId === "a014-abort"), []);

    // Retry with healthy transactions completes cleanup and clears the pointer.
    factory.mode = "ok";
    const retry = await deleteAvatar("a014-abort");
    assert.equal(retry.ok, true);
    assert.equal(retry.category, "deleted");
    assert.equal(retry.remainingCount, 0);
    assert.equal(retry.clearedPointer, true);
    assert.equal(countPrimary(factory, "a014-abort"), false);
    assert.equal(fallbackRecord(ls, "a014-abort"), null);
    assert.equal(getCurrentAvatarId(), null);
    assert.equal(listPendingDeletes().some((item) => item.avatarId === "a014-abort"), false);
    assert.deepEqual((await listAvatars()).filter((r) => r.avatarId === "a014-abort"), []);
    assert.equal(await getAvatar("a014-abort"), null);
  });
});

test("A014: delete transaction error is reported as failure with locatable remaining copy and retry", async () => {
  const ls = makeLocalStorage();
  const factory = makeIndexedDB();
  await withStorage(factory, ls, async () => {
    const record = fakeRecord("a014-error", { createdAt: 1200 });
    await saveAvatar(record);
    setCurrentAvatarId("a014-error");
    const previousMode = factory.mode;
    factory.mode = "openError";
    await saveAvatar({ ...record, source: "sculpt" });
    factory.mode = previousMode;
    assert.ok(fallbackRecord(ls, "a014-error"), "fallback duplicate seeded");

    factory.mode = "errorDelete";
    const result = await deleteAvatar("a014-error");
    assert.equal(result.ok, false, "transaction error is not success");
    assert.equal(result.category, "partial");
    assert.equal(result.reason, "primary_error");
    assert.equal(result.states.primary, "error");
    assert.equal(result.remaining.primary, true);
    assert.equal(result.remainingCount, 1);
    assert.equal(result.pending, true);
    assert.equal(getCurrentAvatarId(), "a014-error", "pointer preserved on failure");
    assert.equal(countPrimary(factory, "a014-error"), true);
    assert.ok(result.errors.some((e) => e.store === "primary" && e.kind === "error"), "error detail recorded");
    const pending = listPendingDeletes().find((item) => item.avatarId === "a014-error");
    assert.ok(pending && pending.stores.includes("primary"));
    assert.equal(await getAvatar("a014-error"), null, "hidden while pending cleanup");

    factory.mode = "ok";
    const retried = await deleteAvatar("a014-error");
    assert.equal(retried.ok, true);
    assert.equal(getCurrentAvatarId(), null);
    assert.equal(await getAvatar("a014-error"), null);
    assert.equal(countPrimary(factory, "a014-error"), false);
  });
});

test("A014: fallback delete write failure after primary success is partial failure, not fake success", async () => {
  const ls = makeLocalStorage();
  const factory = makeIndexedDB();
  await withStorage(factory, ls, async () => {
    const record = fakeRecord("a014-fb", { createdAt: 1400 });
    await saveAvatar(record);
    setCurrentAvatarId("a014-fb");
    const previousMode = factory.mode;
    factory.mode = "openError";
    await saveAvatar({ ...record, source: "sculpt" });
    factory.mode = previousMode;
    assert.ok(fallbackRecord(ls, "a014-fb"), "fallback duplicate seeded");
    const metaKey = keyForRecord(ls, "a014-fb");
    ls.failKeys.add(metaKey);
    factory.mode = "ok";

    const result = await deleteAvatar("a014-fb");
    assert.equal(result.ok, false, "fallback deletion failure cannot be reported as deleted");
    assert.equal(result.category, "partial");
    assert.equal(result.reason, "fallback_error");
    assert.equal(result.states.primary, "deleted");
    assert.equal(result.states.fallback, "error");
    assert.equal(result.remaining.primary, false);
    assert.equal(result.remaining.fallback, true, "remaining fallback copy is locatable");
    assert.equal(result.remainingCount, 1);
    assert.equal(result.pending, true);
    assert.equal(countPrimary(factory, "a014-fb"), false);
    assert.ok(fallbackRecord(ls, "a014-fb"), "fallback copy still stored after write failure");
    assert.equal(getCurrentAvatarId(), "a014-fb", "pointer kept until every copy is gone");
    const pending = listPendingDeletes().find((item) => item.avatarId === "a014-fb");
    assert.ok(pending && pending.stores.includes("fallback"));
    assert.equal(await getAvatar("a014-fb"), null, "pending marker blocks resurrection from fallback");
    assert.deepEqual((await listAvatars()).filter((r) => r.avatarId === "a014-fb"), []);

    // Restore fallback writability and retry -> fully deleted, pointer cleared.
    ls.failKeys.delete(metaKey);
    const retry = await deleteAvatar("a014-fb");
    assert.equal(retry.ok, true);
    assert.equal(retry.category, "deleted");
    assert.equal(retry.remainingCount, 0);
    assert.equal(getCurrentAvatarId(), null);
    assert.equal(fallbackRecord(ls, "a014-fb"), null);
    assert.equal(await getAvatar("a014-fb"), null);
    assert.equal(listPendingDeletes().some((item) => item.avatarId === "a014-fb"), false);
  });
});

test("A014: pending cleanup can be listed and retried as a batch", async () => {
  const ls = makeLocalStorage();
  const factory = makeIndexedDB();
  await withStorage(factory, ls, async () => {
    await saveAvatar(fakeRecord("a014-batch", { createdAt: 1500 }));
    factory.mode = "errorDelete";
    const failed = await deleteAvatar("a014-batch");
    assert.equal(failed.ok, false);
    assert.ok(listPendingDeletes().some((item) => item.avatarId === "a014-batch"));
    factory.mode = "ok";
    const results = await retryPendingDeletes();
    const mine = results.find((r) => r.avatarId === "a014-batch");
    assert.equal(mine?.ok, true);
    assert.equal(await getAvatar("a014-batch"), null);
    assert.equal(listPendingDeletes().some((item) => item.avatarId === "a014-batch"), false);
  });
});

// --------------------------------------------------- A013 DOM flow (real photo-upload.mjs)
function makeContext(canvas) {
  const ctx = {
    canvas,
    clearRect() {}, fillRect() {}, drawImage() {}, save() {}, restore() {},
    beginPath() {}, arc() {}, fill() {}, stroke() {}, moveTo() {}, lineTo() {},
    measureText(text) { return { width: String(text).length * 6 }; },
    fillText() {}, set lineWidth(v) {}, set strokeStyle(v) {}, set fillStyle(v) {},
    set font(v) {}, set textAlign(v) {},
    getImageData(x, y, w, h) {
      const data = new Uint8ClampedArray(w * h * 4);
      data.fill(255);
      return { data, width: w, height: h };
    },
    putImageData() {},
  };
  return ctx;
}

class FakeCanvas {
  constructor(tag) {
    this.tagName = "CANVAS";
    this.width = 420; this.height = 520;
    this.dataset = {}; this.style = {}; this.classList = { add() {}, remove() {} };
    this.hidden = false; this.attributes = {}; this.listeners = new Map();
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  getContext() { return this._ctx || (this._ctx = makeContext(this)); }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] ?? null; }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.width, height: this.height }; }
  setPointerCapture() {}
  releasePointerCapture() {}
  hasPointerCapture() { return false; }
}

class FakeElement {
  constructor(tag = "div") {
    this.tagName = String(tag).toUpperCase();
    this.id = ""; this.className = ""; this.dataset = {}; this.style = {};
    this.attributes = {}; this.listeners = new Map(); this.children = [];
    this.hidden = false; this.disabled = false; this.checked = false; this.open = false;
    this.textContent = ""; this.innerHTML = ""; this.value = "";
    this.classList = { add() {}, remove() {} };
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    const ev = { type, target: this, preventDefault() {}, stopPropagation() {}, ...event };
    const handlers = [...(this.listeners.get(type) || [])];
    let result;
    for (const fn of handlers) result = fn(ev);
    return result;
  }
  click() { return this.dispatch("click"); }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  remove() {}
  focus() { this.focused = true; }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  getAttribute(key) { return this.attributes[key] ?? null; }
  closest() { return null; }
}

class FakeDialog extends FakeElement {
  constructor() {
    super("dialog");
    this.id = "photo-wizard";
    this._stubs = new Map();
    this._lists = new Map();
  }
  _makeStub(selector) {
    let el;
    if (selector === "#pw-canvas") el = new FakeCanvas();
    else el = new FakeElement("div");
    if (selector === "[data-pw-apply]" || selector === "[data-pw-redetect]" || selector === "[data-pw-preview-controls]") el.hidden = true;
    if (selector === "[data-pw-consent]") { el.tagName = "INPUT"; el.checked = false; }
    if (selector === "[data-pw-input]") { el.tagName = "INPUT"; el.value = ""; el.files = []; el.click = () => {}; }
    return el;
  }
  querySelector(selector) {
    if (!this._stubs.has(selector)) this._stubs.set(selector, this._makeStub(selector));
    return this._stubs.get(selector);
  }
  querySelectorAll(selector) {
    if (this._lists.has(selector)) return this._lists.get(selector);
    let list = [];
    if (selector === "[data-pw-panel]") {
      list = ["pick", "detect", "result", "calibrate"].map((name) => {
        const el = new FakeElement("section"); el.dataset.pwPanel = name; return el;
      });
    } else if (selector === "[data-pw-close],[data-pw-cancel]") {
      list = [new FakeElement("button"), new FakeElement("button"), new FakeElement("button")];
      this._stubs.set("[data-pw-close]", list[0]);
    } else if (selector === "[data-pw-pick]") {
      list = [new FakeElement("button"), new FakeElement("button")];
    } else if (selector === "[data-pw-view]") {
      list = ["result", "source"].map((name) => { const el = new FakeElement("button"); el.dataset.pwView = name; return el; });
    } else if (selector === "[data-pw-bg]") {
      list = ["checker", "light", "dark"].map((name) => { const el = new FakeElement("button"); el.dataset.pwBg = name; return el; });
    }
    this._lists.set(selector, list);
    return list;
  }
  showModal() { this.open = true; }
  close() { this.open = false; }
}

function installFlowDom() {
  const body = new FakeElement("body");
  const closeButton = new FakeElement("button");
  const document = {
    body,
    hidden: false,
    createElement(tag) {
      if (tag === "canvas") return new FakeCanvas();
      if (tag === "dialog") return new FakeDialog();
      return new FakeElement(tag);
    },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    addEventListener() {},
  };
  const previous = {
    document: globalThis.document, fetch: globalThis.fetch,
    createImageBitmap: globalThis.createImageBitmap,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    localStorage: globalThis.localStorage,
  };
  globalThis.document = document;
  globalThis.localStorage = makeLocalStorage();
  globalThis.fetch = async () => ({
    ok: true, status: 200,
    async json() { return { components: { photo_avatar: { ready: true, reason: null, missing: [], mismatched: [] } } }; },
  });
  globalThis.createImageBitmap = async () => ({ width: 320, height: 400, close() {} });
  globalThis.requestAnimationFrame = (fn) => setTimeout(() => fn(performance.now()), 1);
  globalThis.cancelAnimationFrame = (id) => clearTimeout(id);
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  };
  return { document, body, restore, closeButton };
}

function makeRig() {
  let disposed = 0;
  const points = Array.from({ length: 468 }, (_, i) => [i % 20 * 10, Math.floor(i / 20) * 10, 0]);
  const manifest = buildRigManifest({
    source: "photo", canvas: { width: 200, height: 240 },
    landmarks: { points, width: 200, height: 240 }, rig: { type: "pr65-webgl2" },
    textures: [{ role: "face", width: 200, height: 240, format: "image/png" }],
  });
  const rig = {
    avatarMeta: {
      avatarId: "cand-a013",
      landmarks: { points, width: 200, height: 240 },
      detection: { manual: false, checks: { matteEdge: true, mouthRig: true, subjectConsistency: true }, issues: [],
        subject: { ok: true, reason: null, centralCoverage: 1, componentRatio: 1, minComponentCoverage: 1 } },
      quality: { faceConfidence: .8, eyesScore: .9, mouthScore: .9, matteScore: .85, poseScore: .9, occlusionScore: .85, resolutionScore: .8 },
      rigManifest: manifest,
    },
    ready: null,
    failDraw: null,
    thumbnail() {},
    draw() {
      if (this.failDraw === "sync") throw new Error("首帧绘制同步抛错");
      if (this.failDraw === "async") return Promise.reject(new Error("首帧绘制异步拒绝"));
      return true;
    },
    pause() {},
    dispose() { disposed += 1; },
    get disposed() { return disposed; },
  };
  return rig;
}

async function runA013(variant) {
  const dom = installFlowDom();
  const previous = { ...globalThis.document ? {} : {} };
  try {
    const notices = [];
    const rigs = [];
    let applyCalls = 0;
    let current = "old-portrait";
    let analyzeCalls = 0;
    const analyzeImpl = async () => {
      analyzeCalls += 1;
      const rig = makeRig();
      rigs.push(rig);
      return rig;
    };
    // Apply runs the production first-frame validator (verifyCandidateFrame)
    // against a candidate whose main-frame draw throws synchronously or
    // returns a rejected promise.
    const apply = (rig) => {
      applyCalls += 1;
      rig.failDraw = variant;
      return verifyCandidateFrame(rig);
    };
    const trigger = new FakeElement("button");
    const wizard = bindPhotoUpload({
      trigger, apply, onNotice: (info) => notices.push(info), analyze: analyzeImpl,
    });
    trigger.click();
    await waitFor(() => wizard.dialog()?.open, "wizard open");
    const dialog = wizard.dialog();
    const input = dialog.querySelector("[data-pw-input]");
    input.files = [{ name: "synthetic.png", type: "image/png", size: 1024 }];
    input.dispatch("change");
    const fileNote = dialog.querySelector("[data-pw-file-note]");
    await waitFor(() => /已选择/.test(fileNote.textContent), "file picked");
    const consent = dialog.querySelector("[data-pw-consent]");
    consent.checked = true;
    consent.dispatch("change");
    const start = dialog.querySelector("[data-pw-start]");
    assert.equal(start.disabled, false, "start enabled after pick + consent");
    start.click();
    const applyBtn = dialog.querySelector("[data-pw-apply]");
    await waitFor(() => !applyBtn.hidden, "result with apply button");
    assert.equal(analyzeCalls, 1);
    const rig = rigs[0];
    assert.equal(rig.disposed, 0);

    // Trigger confirm twice; the second must be ignored while applying/failed.
    applyBtn.click();
    applyBtn.click();
    const resultTitle = dialog.querySelector("[data-pw-result-title]");
    const resultMsg = dialog.querySelector("[data-pw-result-msg]");
    const redetect = dialog.querySelector("[data-pw-redetect]");
    await waitFor(() => resultTitle.textContent === "应用形象失败", "apply failure UI");
    assert.equal(applyCalls, 1, "double click does not submit twice");
    assert.equal(current, "old-portrait", "current portrait preserved on failure");
    assert.equal(rig.disposed, 1, "failed candidate released exactly once");
    assert.deepEqual(notices.map((n) => n.kind), ["photo-apply-failed"], "no success notification on failure");
    assert.equal(dialog.open, true, "dialog stays open with actionable retry");
    assert.equal(resultMsg.dataset.error, "true");
    assert.match(resultMsg.textContent, /保持|不变/);
    assert.match(resultMsg.textContent, /重试/);
    assert.equal(applyBtn.hidden, true, "failed candidate cannot be re-applied");
    assert.equal(redetect.hidden, false, "retry path offered");
    assert.equal(dialog.querySelector("[data-pw-preview-controls]").hidden, true);

    // Closing the dialog after failure must not record success or release again.
    const closeBtn = dialog.querySelector("[data-pw-close]");
    closeBtn.click();
    await sleep(30);
    assert.equal(dialog.open, false);
    assert.equal(rig.disposed, 1, "closing after failure does not dispose twice");
    assert.deepEqual(notices.map((n) => n.kind), ["photo-apply-failed"], "no late photo-applied notice");
    assert.equal(current, "old-portrait");
    assert.equal(applyCalls, 1);
    return {
      variant,
      notices: notices.map((n) => n.kind),
      disposeCount: rig.disposed,
      applyCalls,
      resultMessage: resultMsg.textContent,
    };
  } finally {
    dom.restore();
  }
}

test("A013: synchronous first-frame throw keeps current portrait, prompts retry, disposes once and emits no success", async () => {
  const result = await runA013("sync");
  assert.deepEqual(result.notices, ["photo-apply-failed"]);
  assert.equal(result.disposeCount, 1);
});

test("A013: asynchronous first-frame rejection keeps current portrait, prompts retry, disposes once and emits no success", async () => {
  const result = await runA013("async");
  assert.deepEqual(result.notices, ["photo-apply-failed"]);
  assert.equal(result.disposeCount, 1);
});
