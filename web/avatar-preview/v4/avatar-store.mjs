// Unified local persistence for saved custom avatars (IndexedDB primary with a
// localStorage fallback). Nothing here uploads photos; records stay on this browser.
//
// Merge of B036/B038/B039: one verified read/dedupe/migrate/delete pipeline,
// verified save outcomes, pending-delete markers, tombstones/quarantine and
// default-pointer selection generations.
import {
  AVATAR_VERSION, RIG_MANIFEST_VERSION, AVATAR_SOURCES, QUALITY_KEYS,
  validateAvatarContract, photoRestoreGate, live2dRestoreGate,
} from './avatar-contract.mjs';

const DB_NAME = 'psyche-avatars-v1';
const STORE = 'avatars';
const STORE_VERSION = 2;
const SOURCE_PRIORITY = Object.freeze({ idb: 2, local: 1 });
const OPEN_TIMEOUT_MS = 300;
const CURRENT_KEY = 'psyche.avatar.current.v1';
const META_KEY = 'psyche.avatars.index.v1';
const TOMBSTONE_KEY = 'psyche-avatar-tombstones-v1';
const QUARANTINE_KEY = 'psyche-avatar-quarantine-v1';
const MIGRATION_KEY = 'psyche-avatar-migration-v1';
const LEGACY_RECIPE_KEY = 'psyche-forge-v1';
const LEGACY_PRESET_KEY = 'psyche-avatar-preset-v1';

export const STORAGE_KEYS = Object.freeze({
  current: CURRENT_KEY,
  meta: META_KEY,
  tombstones: TOMBSTONE_KEY,
  quarantine: QUARANTINE_KEY,
  migration: MIGRATION_KEY,
  legacyRecipe: LEGACY_RECIPE_KEY,
  legacyPreset: LEGACY_PRESET_KEY,
});

export const AVATAR_STORE_KEYS = Object.freeze({
  dbName: DB_NAME, store: STORE, current: CURRENT_KEY, meta: META_KEY,
  tombstones: TOMBSTONE_KEY, quarantine: QUARANTINE_KEY,
});

function requestResult(request) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => { if (settled) return; settled = true; fn(arg); };
    try {
      request.onsuccess = () => done(resolve, request.result);
      request.onerror = () => done(reject, request.error || Object.assign(new Error('idb request failed'), { name: 'AbortError' }));
    } catch (error) {
      done(reject, error);
    }
  });
}

function openDbDetailed() {
  if (typeof indexedDB === 'undefined') return Promise.resolve({ db: null, status: 'unavailable' });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (db, status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ db, status });
    };
    const timer = setTimeout(() => finish(null, 'paused'), OPEN_TIMEOUT_MS);
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        try {
          if (!request.result.objectStoreNames.contains(STORE)) {
            request.result.createObjectStore(STORE, { keyPath: 'avatarId' });
          }
        } catch (error) {}
      };
      request.onsuccess = () => finish(request.result, 'ok');
      request.onerror = () => finish(null, 'error');
      request.onblocked = () => finish(null, 'blocked');
    } catch (error) {
      finish(null, 'error');
    }
  });
}
function openDb() { return openDbDetailed().then((opened) => opened.db); }

function classifyError(error) {
  const name = String(error?.name || '');
  const code = error?.code;
  if (error?.code === 'readback_mismatch') return 'readback_mismatch';
  if (name === 'QuotaExceededError' || code === 22 || code === 1014) return 'quota_exceeded';
  if (name === 'SecurityError') return 'unavailable';
  if (name === 'InvalidStateError' || name === 'TransactionInactiveError' || name === 'AbortError') return 'transaction_failed';
  return 'write_failed';
}

function localBackend() {
  try { return globalThis.localStorage || null; } catch (error) { return null; }
}

function normalizeLocal(parsed, separateTombstones = {}) {
  const records = {};
  const tombstones = {};
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const hasRecords = parsed.records && typeof parsed.records === 'object' && !Array.isArray(parsed.records);
    if (hasRecords) {
      for (const [id, record] of Object.entries(parsed.records)) {
        if (record && typeof record === 'object') records[id] = record;
      }
    }
    for (const [key, value] of Object.entries(parsed)) {
      if (key === '__psycheStore' || key === 'records' || key === 'tombstones') continue;
      if (value && typeof value === 'object' && !Array.isArray(value)
          && (value.avatarId === key || (!hasRecords && typeof value.source === 'string'))) {
        records[key] = value;
      }
    }
    if (parsed.tombstones && typeof parsed.tombstones === 'object' && !Array.isArray(parsed.tombstones)) {
      for (const [id, tomb] of Object.entries(parsed.tombstones)) {
        if (tomb && typeof tomb === 'object') tombstones[id] = tomb;
      }
    }
  }
  if (separateTombstones && typeof separateTombstones === 'object' && !Array.isArray(separateTombstones)) {
    for (const [id, tomb] of Object.entries(separateTombstones)) {
      if (!tomb || typeof tomb !== 'object') continue;
      const prev = tombstones[id];
      const newer = !prev || (Number(tomb.deletedAt) || 0) >= (Number(prev.deletedAt) || 0);
      if (newer) tombstones[id] = tomb;
    }
  }
  for (const [id, tomb] of Object.entries(tombstones)) {
    if (!tomb.avatarId) tomb.avatarId = id;
    if (!tomb.state) tomb.state = tomb.pending ? 'pending_cleanup' : 'confirmed';
  }
  return { records, tombstones };
}

function readSeparateTombstones() {
  const storage = localBackend();
  if (!storage) return {};
  try {
    const parsed = JSON.parse(storage.getItem(TOMBSTONE_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (error) { return {}; }
}

function readLocalState() {
  const storage = localBackend();
  if (!storage) return { records: {}, tombstones: {}, available: false, error: 'unavailable', raw: null, metaHasTombstones: false };
  let raw = null;
  try { raw = storage.getItem(META_KEY); }
  catch (error) { return { records: {}, tombstones: {}, available: false, error: classifyError(error), raw: null, metaHasTombstones: false }; }
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    const metaHasTombstones = Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && parsed.tombstones && typeof parsed.tombstones === 'object' && !Array.isArray(parsed.tombstones));
    const state = normalizeLocal(parsed, readSeparateTombstones());
    return { ...state, available: true, error: null, raw, metaHasTombstones };
  } catch (error) {
    return { records: {}, tombstones: {}, available: true, error: 'corrupt_meta', raw, metaHasTombstones: false };
  }
}

function writeLocalState(state) {
  const storage = localBackend();
  if (!storage) {
    const error = new Error('本机回退存储不可用');
    error.name = 'SecurityError';
    throw error;
  }
  const records = state.records || {};
  const tombstones = state.tombstones || {};
  const payload = { records };
  // Mirror small legacy records at the top level for older readers; large
  // photo payloads stay once in the nested records map to respect quota.
  for (const [id, record] of Object.entries(records)) {
    if (id === '__psycheStore' || id === 'records' || id === 'tombstones') continue;
    try {
      if (JSON.stringify(record).length <= 32768) payload[id] = record;
    } catch (error) {}
  }
  // Preserve the v2 tombstone field only for stores that already use it;
  // new/legacy stores keep tombstones in the dedicated key so the fallback
  // record index never leaks deleted avatar ids.
  const previous = readLocalState();
  if (previous.metaHasTombstones) {
    payload.__psycheStore = STORE_VERSION;
    payload.tombstones = tombstones;
  }
  storage.setItem(META_KEY, JSON.stringify(payload));
  try {
    const separate = {};
    for (const [id, tomb] of Object.entries(tombstones)) {
      if (!tomb || typeof tomb !== 'object') continue;
      const { avatarId: ignoredId, ...rest } = tomb;
      separate[id] = rest;
    }
    storage.setItem(TOMBSTONE_KEY, JSON.stringify(separate));
  } catch (error) {}
}

// ---- tombstone / quarantine helpers ----
function readTombstones() { return readLocalState().tombstones; }
function writeTombstone(avatarId, entry) {
  try {
    const state = readLocalState();
    if (!state.available) return false;
    writeLocalState({
      records: { ...state.records },
      tombstones: { ...state.tombstones, [avatarId]: { avatarId, ...entry } },
    });
    return Boolean(readLocalState().tombstones[avatarId]);
  } catch (error) { return false; }
}
function tombstoneBlocks(avatarId, startedAt) {
  const tomb = readTombstones()[avatarId];
  if (!tomb) return false;
  return !(Number.isFinite(startedAt) && startedAt > Number(tomb.deletedAt || 0));
}
function clearTombstoneAfterExplicitSave(avatarId, startedAt) {
  const state = readLocalState();
  const tomb = state.tombstones[avatarId];
  if (tomb && Number.isFinite(startedAt) && startedAt > Number(tomb.deletedAt || 0)) {
    try {
      const tombstones = { ...state.tombstones };
      delete tombstones[avatarId];
      writeLocalState({ records: { ...state.records }, tombstones });
    } catch (error) {}
  }
}
function readQuarantine() {
  try {
    const raw = JSON.parse(localStorage.getItem(QUARANTINE_KEY) || '{}');
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  } catch (error) { return {}; }
}
function writeQuarantine(map) {
  try { localStorage.setItem(QUARANTINE_KEY, JSON.stringify(map)); return true; } catch (error) { return false; }
}
function removeQuarantine(avatarId) {
  const map = readQuarantine();
  if (!Object.hasOwn(map, avatarId)) return;
  delete map[avatarId];
  writeQuarantine(map);
}
export function isAvatarDeleted(avatarId) {
  if (!avatarId) return false;
  return !!readTombstones()[avatarId];
}
export function getAvatarTombstone(avatarId) {
  if (!avatarId) return null;
  return readTombstones()[avatarId] || null;
}
export function getAvatarQuarantine(avatarId) {
  if (!avatarId) return null;
  return readQuarantine()[avatarId] || null;
}
export function isAvatarQuarantined(avatarId) {
  return !!getAvatarQuarantine(avatarId);
}

async function idbGetAll(db) {
  const tx = db.transaction(STORE, 'readonly');
  const rows = await requestResult(tx.objectStore(STORE).getAll());
  return Array.isArray(rows) ? rows : [];
}

async function idbGet(db, avatarId) {
  const tx = db.transaction(STORE, 'readonly');
  return requestResult(tx.objectStore(STORE).get(avatarId));
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, arg) => { if (settled) return; settled = true; fn(arg); };
    tx.oncomplete = () => done(resolve);
    tx.onerror = () => done(reject, tx.error || Object.assign(new Error('idb transaction error'), { name: 'AbortError' }));
    tx.onabort = () => done(reject, tx.error || Object.assign(new Error('idb transaction aborted'), { name: 'AbortError' }));
  });
}

function revisionOf(record) {
  for (const value of [record?.revision, record?.storeRevision, record?.version]) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

function recordFingerprint(record) {
  if (!record || typeof record !== 'object') return 'null';
  const asset = typeof record.transparentAsset === 'string' ? record.transparentAsset.length : 0;
  const preview = typeof record.previewImage === 'string' ? record.previewImage.length : 0;
  return [
    record.avatarId, record.baseId, record.version, record.updatedAt,
    record.label || '', asset, preview,
  ].join('|');
}

function recordMatches(row, expected) {
  return Boolean(row && expected && recordFingerprint(row) === recordFingerprint(expected));
}

async function idbPutVerified(db, record) {
  const tx = db.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  const completion = txDone(tx);
  try { store.put(record); }
  catch (error) {
    // The transaction may already be aborting; avoid an unhandled rejection.
    completion.catch(() => {});
    throw error;
  }
  await completion;
  const row = await idbGet(db, record.avatarId);
  if (!recordMatches(row, record)) {
    const error = new Error('主库写入后回读校验不一致');
    error.code = 'readback_mismatch';
    throw error;
  }
  return true;
}

async function idbDeleteVerified(db, avatarId) {
  const tx = db.transaction(STORE, 'readwrite');
  const store = tx.objectStore(STORE);
  const completion = txDone(tx);
  try { store.delete(avatarId); }
  catch (error) {
    completion.catch(() => {});
    throw error;
  }
  await completion;
  const row = await idbGet(db, avatarId);
  if (row) {
    const error = new Error('主库删除后回读仍存在');
    error.code = 'readback_mismatch';
    throw error;
  }
  return true;
}

async function collectRaw() {
  const localState = readLocalState();
  let idbAvailable = false, idbRows = [], idbError = null;
  const db = await openDb();
  if (db) {
    try {
      idbRows = await idbGetAll(db);
      idbAvailable = true;
    } catch (error) {
      idbError = classifyError(error);
    } finally {
      try { db.close(); } catch (error) {}
    }
  } else {
    idbError = 'unavailable';
  }
  const idbById = {};
  for (const row of idbRows) {
    if (row && typeof row.avatarId === 'string' && row.avatarId) idbById[row.avatarId] = row;
  }
  const local = {
    records: localState.records,
    tombstones: localState.tombstones,
    available: localState.available,
    error: localState.error,
    raw: localState.raw,
  };
  return { idbAvailable, idbRows, idbById, idbError, local };
}

function compareCandidates(aSource, aRecord, bSource, bRecord) {
  const revDelta = revisionOf(bRecord) - revisionOf(aRecord);
  if (revDelta) return revDelta;
  const timeDelta = (Number(bRecord?.updatedAt) || 0) - (Number(aRecord?.updatedAt) || 0);
  if (timeDelta) return timeDelta;
  return (SOURCE_PRIORITY[bSource] || 0) - (SOURCE_PRIORITY[aSource] || 0);
}

function mergeRaw(raw) {
  const ids = new Set([...Object.keys(raw.local.records), ...Object.keys(raw.idbById)]);
  const chosen = {};
  const entries = [];
  for (const avatarId of ids) {
    const idbRecord = raw.idbById[avatarId] || null;
    const localRecord = raw.local.records[avatarId] || null;
    const tombstone = raw.local.tombstones[avatarId] || null;
    const sources = [];
    if (idbRecord) sources.push('idb');
    if (localRecord) sources.push('local');
    const source = sources.length === 2 ? 'both' : (sources[0] || 'none');
    if (tombstone) {
      entries.push({
        avatarId, tombstoned: true, source, chosenFrom: null,
        duplicateCount: Math.max(0, sources.length - 1),
        tombstoneState: tombstone.state || 'confirmed',
        version: null, updatedAt: null, revision: 0,
      });
      continue;
    }
    let chosenFrom = null, record = null;
    if (idbRecord && localRecord) {
      if (compareCandidates('idb', idbRecord, 'local', localRecord) <= 0) {
        chosenFrom = 'idb'; record = idbRecord;
      } else {
        chosenFrom = 'local'; record = localRecord;
      }
    } else if (idbRecord) {
      chosenFrom = 'idb'; record = idbRecord;
    } else if (localRecord) {
      chosenFrom = 'local'; record = localRecord;
    }
    if (!record) continue;
    chosen[avatarId] = record;
    entries.push({
      avatarId, tombstoned: false, source, chosenFrom,
      duplicateCount: Math.max(0, sources.length - 1),
      version: record.version ?? null, updatedAt: record.updatedAt ?? null,
      revision: revisionOf(record),
    });
  }
  entries.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
    || String(a.avatarId).localeCompare(String(b.avatarId)));
  const records = entries.filter((entry) => !entry.tombstoned && chosen[entry.avatarId])
    .map((entry) => chosen[entry.avatarId])
    .sort((a, b) => (Number(b.createdAt || b.updatedAt) || 0) - (Number(a.createdAt || a.updatedAt) || 0));
  return { chosen, entries, records };
}

function cleanupLocal(avatarId, expectedFingerprint, nextTombstone) {
  const current = readLocalState();
  if (!current.available) return { ok: false, error: current.error || 'unavailable' };
  let changed = false;
  const next = { records: { ...current.records }, tombstones: { ...current.tombstones } };
  if (Object.hasOwn(next.records, avatarId)) {
    if (expectedFingerprint && recordFingerprint(next.records[avatarId]) !== expectedFingerprint) {
      return { ok: false, error: 'changed_during_migration' };
    }
    delete next.records[avatarId];
    changed = true;
  }
  if (nextTombstone) {
    next.tombstones[avatarId] = {
      ...(next.tombstones[avatarId] || {}), ...nextTombstone,
    };
    changed = true;
  }
  if (!changed) return { ok: true };
  try {
    writeLocalState(next);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: classifyError(error) };
  }
}

async function migrateRaw(raw, merged) {
  const report = {
    attempted: 0, written: 0, cleaned: 0, failed: 0, tombstoned: 0,
    migratedIds: [], cleanedIds: [], errors: [], skipped: null, changed: false,
  };
  if (!raw.idbAvailable) {
    report.skipped = raw.idbError || 'idb_unavailable';
    return report;
  }
  const db = await openDb();
  if (!db) {
    report.skipped = 'idb_open_failed';
    return report;
  }
  try {
    // 1. Apply tombstones first: stale copies in either store must never resurrect.
    for (const [avatarId, tombstone] of Object.entries(raw.local.tombstones)) {
      const localHas = Object.hasOwn(raw.local.records, avatarId);
      const idbHas = Boolean(raw.idbById[avatarId]);
      if (!localHas && !idbHas && tombstone.state === 'confirmed') continue;
      report.attempted += 1;
      let idbOk = true;
      if (idbHas) {
        try { await idbDeleteVerified(db, avatarId); }
        catch (error) {
          idbOk = false;
          report.failed += 1;
          report.errors.push({ avatarId, action: 'delete_idb', code: classifyError(error) });
        }
      }
      if (!idbOk) continue;
      const cleaned = cleanupLocal(avatarId, localHas ? recordFingerprint(raw.local.records[avatarId]) : null, {
        avatarId, deletedAt: tombstone.deletedAt || Date.now(), state: 'confirmed',
      });
      if (cleaned.ok) {
        report.tombstoned += 1;
        report.changed = true;
        if (localHas) { report.cleaned += 1; report.cleanedIds.push(avatarId); }
      } else {
        report.failed += 1;
        report.errors.push({ avatarId, action: 'cleanup_local', code: cleaned.error || 'write_failed' });
      }
    }
    // 2. Migrate/dedupe records: write first, verify readback, then clean the local copy.
    for (const entry of merged.entries) {
      if (entry.tombstoned) continue;
      const avatarId = entry.avatarId;
      const localRecord = raw.local.records[avatarId];
      if (!localRecord) continue;
      const chosen = merged.chosen[avatarId];
      if (!chosen) continue;
      const idbRecord = raw.idbById[avatarId] || null;
      const needsWrite = !idbRecord || recordFingerprint(idbRecord) !== recordFingerprint(chosen);
      report.attempted += 1;
      if (needsWrite) {
        try {
          await idbPutVerified(db, chosen);
          report.written += 1;
          report.migratedIds.push(avatarId);
        } catch (error) {
          report.failed += 1;
          report.errors.push({ avatarId, action: 'write_idb', code: classifyError(error) });
          continue; // never remove the only readable local copy on failure
        }
      } else {
        let verified = false;
        try { verified = recordMatches(await idbGet(db, avatarId), chosen); }
        catch (error) { verified = false; }
        if (!verified) {
          report.failed += 1;
          report.errors.push({ avatarId, action: 'verify', code: 'readback_mismatch' });
          continue;
        }
      }
      const cleaned = cleanupLocal(avatarId, recordFingerprint(localRecord), null);
      if (cleaned.ok) {
        report.cleaned += 1;
        report.cleanedIds.push(avatarId);
      } else {
        report.failed += 1;
        report.errors.push({ avatarId, action: 'cleanup_local', code: cleaned.error || 'write_failed' });
      }
    }
  } finally {
    try { db.close(); } catch (error) {}
  }
  report.changed = report.written > 0 || report.cleaned > 0 || report.tombstoned > 0;
  return report;
}

async function readStore({ migrate = true } = {}) {
  const raw = await collectRaw();
  const beforeCounts = {
    idb: raw.idbRows.length,
    local: Object.keys(raw.local.records).length,
    tombstones: Object.keys(raw.local.tombstones).length,
  };
  const merged = mergeRaw(raw);
  let migration = null;
  let finalRaw = raw;
  if (migrate) {
    migration = await migrateRaw(raw, merged);
    if (migration.changed) finalRaw = await collectRaw();
  }
  const finalMerged = finalRaw === raw ? merged : mergeRaw(finalRaw);
  const afterCounts = {
    idb: finalRaw.idbRows.length,
    local: Object.keys(finalRaw.local.records).length,
    tombstones: Object.keys(finalRaw.local.tombstones).length,
  };
  return {
    ...finalMerged,
    raw: finalRaw,
    sources: {
      idbAvailable: raw.idbAvailable,
      localAvailable: raw.local.available,
      idbError: raw.idbError,
      localError: raw.local.error,
    },
    counts: { before: beforeCounts, after: afterCounts },
    migration,
  };
}

async function rawCounts() {
  const raw = await collectRaw();
  return {
    idb: raw.idbAvailable ? raw.idbRows.length : 0,
    local: Object.keys(raw.local.records).length,
    tombstones: Object.keys(raw.local.tombstones).length,
  };
}

function failureCode(errors) {
  const idb = errors.idb || 'unavailable';
  const local = errors.local || 'unavailable';
  if (idb === 'quota_exceeded' && local === 'quota_exceeded') return 'both_stores_full';
  if (idb === 'unavailable' && local === 'unavailable') return 'both_stores_unavailable';
  return 'storage_failed';
}

function failureMessage(code) {
  if (code === 'both_stores_full') return '主库与回退存储空间均不足，形象仅在本页使用，未保存到本机。请清理空间后重试。';
  if (code === 'both_stores_unavailable') return '本机存储当前不可用，形象仅在本页使用，未保存到本机。可稍后重试。';
  return '本机保存失败，形象仅在本页使用；可重试保存。';
}

/** Save with a structured result; only a verified readback counts as saved. */
export async function saveAvatarWithStatus(record, options = {}) {
  if (!record || !record.avatarId) throw new Error('invalid avatar record');
  const begun = Number.isFinite(options?.startedAt) ? Number(options.startedAt) : Date.now();
  if (tombstoneBlocks(record.avatarId, begun)) {
    const error = new Error('avatar_deleted');
    error.code = 'avatar_deleted';
    throw error;
  }
  const existing = await getAvatarRaw(record.avatarId).catch(() => null);
  const now = Date.now();
  const stamped = {
    ...record,
    baseId: record.baseId || record.source || 'avatar',
    version: Number.isFinite(record.version) ? record.version : (existing?.version || 1),
    label: record.label || existing?.label || (record.source === 'photo' ? '照片动态形象' : record.source === 'sculpt' ? '3D 角色' : record.source === 'live2d' ? '动态立绘' : '内置形象'),
    createdAt: record.createdAt || existing?.createdAt || now,
    updatedAt: now,
  };
  const before = await rawCounts();
  const errors = {};
  let mode = null, verified = false;

  const db = await openDb();
  if (db) {
    try {
      await idbPutVerified(db, stamped);
      mode = 'idb';
      verified = true;
    } catch (error) {
      errors.idb = classifyError(error);
    } finally {
      try { db.close(); } catch (error) {}
    }
  } else {
    errors.idb = 'unavailable';
  }

  if (!mode) {
    try {
      const local = readLocalState();
      const tombstones = { ...local.tombstones };
      if (Number.isFinite(begun) && tombstones[stamped.avatarId]
          && begun > Number(tombstones[stamped.avatarId].deletedAt || 0)) {
        delete tombstones[stamped.avatarId];
      }
      const next = {
        records: { ...local.records, [stamped.avatarId]: stamped },
        tombstones,
      };
      writeLocalState(next);
      const back = readLocalState();
      if (!recordMatches(back.records[stamped.avatarId], stamped)) {
        const error = new Error('回退存储写入后回读校验不一致');
        error.code = 'readback_mismatch';
        throw error;
      }
      if (tombstoneBlocks(stamped.avatarId, begun)) {
        const cleanState = readLocalState();
        const cleanRecords = { ...cleanState.records };
        delete cleanRecords[stamped.avatarId];
        try { writeLocalState({ records: cleanRecords, tombstones: cleanState.tombstones }); } catch (error) {}
        const error = new Error('avatar_deleted');
        error.code = 'avatar_deleted';
        throw error;
      }
      mode = 'local';
      verified = true;
    } catch (error) {
      if (error?.code === 'avatar_deleted') throw error;
      errors.local = classifyError(error);
    }
  } else {
    clearTombstoneAfterExplicitSave(stamped.avatarId, begun);
    // Verified primary write: best-effort cleanup of stale local duplicate or tombstone.
    let local = null;
    try { local = readLocalState(); } catch (error) {}
    if (local?.available) {
      const hasDuplicate = Object.hasOwn(local.records, stamped.avatarId);
      const tomb = local.tombstones[stamped.avatarId];
      const canClearTomb = tomb && Number.isFinite(begun) && begun > Number(tomb.deletedAt || 0);
      if (hasDuplicate || canClearTomb) {
        const next = { records: { ...local.records }, tombstones: { ...local.tombstones } };
        delete next.records[stamped.avatarId];
        if (canClearTomb) delete next.tombstones[stamped.avatarId];
        try { writeLocalState(next); } catch (error) {}
      }
    }
  }
  if (mode) removeQuarantine(stamped.avatarId);

  const after = await rawCounts();
  if (!mode) {
    const errorCode = failureCode(errors);
    return {
      ok: false, mode: 'none', verified: false, errorCode, errors,
      record: stamped, counts: { before, after },
      message: failureMessage(errorCode),
    };
  }
  return {
    ok: true, mode, verified, errorCode: null, errors,
    record: stamped, counts: { before, after },
    message: mode === 'idb' ? '已保存到本机主库并通过回读校验。' : '主库不可用，已回退保存到本机回退存储并通过回读校验。',
  };
}

export async function saveAvatar(record, options = {}) {
  const result = await saveAvatarWithStatus(record, options);
  if (!result.ok) {
    const error = new Error(result.message);
    error.code = result.errorCode;
    error.mode = 'none';
    error.errors = result.errors;
    throw error;
  }
  return result.record;
}

export async function listAvatars() {
  const store = await readStore();
  return store.records.filter((row) => !pendingMemory.has(row.avatarId));
}

export async function getAvatar(avatarId) {
  if (!avatarId || pendingMemory.has(avatarId)) return null;
  const store = await readStore();
  if (!Object.hasOwn(store.chosen, avatarId)) return null;
  const entry = store.entries.find((item) => item.avatarId === avatarId);
  if (entry?.tombstoned) return null;
  return store.chosen[avatarId] || null;
}

export async function getAvatarRaw(avatarId) {
  if (!avatarId) return null;
  const raw = await collectRaw();
  if (raw.idbById[avatarId]) return raw.idbById[avatarId];
  return raw.local.records[avatarId] || null;
}

export async function rawListAvatars() {
  const raw = await collectRaw();
  const merged = new Map();
  for (const [id, row] of Object.entries(raw.local.records)) {
    if (row && row.avatarId) merged.set(id, row);
  }
  for (const row of raw.idbRows) {
    if (row && row.avatarId) merged.set(row.avatarId, row);
  }
  return sortNewest([...merged.values()]);
}

export async function readAvatarStore(options = {}) {
  const store = await readStore({ migrate: options.migrate !== false });
  return {
    list: store.records,
    entries: store.entries.map((entry) => ({ ...entry })),
    counts: store.counts,
    sources: { ...store.sources },
    migration: store.migration ? { ...store.migration, errors: [...store.migration.errors] } : null,
    tombstoneIds: Object.keys(store.raw.local.tombstones),
  };
}

export async function avatarStoreSnapshot(options = {}) {
  const store = await readStore({ migrate: options.migrate !== false });
  return {
    entries: store.entries.map((entry) => ({ ...entry })),
    listIds: store.records.map((record) => record.avatarId),
    counts: store.counts,
    rawCounts: { before: store.counts.before, after: store.counts.after },
    sources: { ...store.sources },
    migration: store.migration ? { ...store.migration, errors: [...store.migration.errors] } : null,
    tombstoneIds: Object.keys(store.raw.local.tombstones),
  };
}

function sortNewest(rows) {
  return rows.slice().sort((a, b) => (b.createdAt || b.updatedAt || 0) - (a.createdAt || a.updatedAt || 0));
}

export async function listVersions(baseId) {
  const rows = await listAvatars();
  return rows.filter((row) => (row.baseId || row.source) === baseId)
    .sort((a, b) => (b.version || 1) - (a.version || 1));
}

export async function saveAvatarVersion(record, { label } = {}) {
  if (!record || !record.avatarId) throw new Error('invalid avatar record');
  const baseId = record.baseId || record.source || record.avatarId;
  const versions = await listVersions(baseId);
  const version = Math.max(0, ...versions.map((row) => Number(row.version) || 0)) + 1;
  const avatarId = version === 1 ? record.avatarId : baseId + '-v' + version;
  return saveAvatar({
    ...record, avatarId, baseId, version,
    label: label || record.label,
    parentId: versions[0]?.avatarId || record.parentId || null,
  });
}

export async function restoreVersion(avatarId) {
  const record = await getAvatar(avatarId);
  if (!record) return null;
  setCurrentAvatarId(avatarId);
  return record;
}

export async function deleteVersion(avatarId) {
  return deleteAvatar(avatarId);
}

const pendingMemory = new Map();

export async function deleteAvatar(avatarId) {
  if (!avatarId) {
    return {
      ok: false, deleted: false, category: 'invalid', reason: 'missing_id',
      states: { primary: 'absent', fallback: 'absent' },
      remaining: { primary: false, fallback: false }, remainingCount: 0,
      pending: false, clearedPointer: false, errors: [],
    };
  }
  const name = String(avatarId);
  const rawBefore = await collectRaw();
  const prior = rawBefore.local.tombstones[name] || null;
  const record = rawBefore.idbById[name] || rawBefore.local.records[name] || null;
  const deletedAt = prior && Number.isFinite(prior.deletedAt) ? prior.deletedAt : Date.now();
  const baseId = prior?.baseId || record?.baseId || null;
  const source = prior?.source || record?.source || null;
  const errors = [];

  // 1. Persist the pending tombstone and remove the fallback copy first.
  let localWriteOk = false;
  let localError = null;
  try {
    const state = readLocalState();
    if (!state.available) {
      localError = state.error || 'unavailable';
    } else {
      const records = { ...state.records };
      delete records[name];
      const tomb = {
        ...(prior || {}), avatarId: name, deletedAt, baseId, source,
        pending: true, state: 'pending_cleanup', stores: ['primary', 'fallback'],
      };
      writeLocalState({ records, tombstones: { ...state.tombstones, [name]: tomb } });
      localWriteOk = true;
    }
  } catch (error) {
    localError = classifyError(error);
  }

  // 2. Delete from the primary store and read it back.
  let primaryStatus = 'absent';
  let idbError = null;
  if (rawBefore.idbAvailable) {
    const db = await openDb();
    if (db) {
      try {
        await idbDeleteVerified(db, name);
        primaryStatus = 'deleted';
      } catch (error) {
        const kind = (error?.aborted || error?.name === 'AbortError') ? 'aborted' : 'error';
        primaryStatus = kind;
        idbError = kind;
        errors.push({ store: 'primary', kind, code: classifyError(error) });
      } finally {
        try { db.close(); } catch (error) {}
      }
    } else {
      primaryStatus = rawBefore.idbById[name] ? 'error' : 'unavailable';
      idbError = rawBefore.idbById[name] ? 'error' : 'unavailable';
      if (rawBefore.idbById[name]) errors.push({ store: 'primary', kind: 'error', code: 'unavailable' });
    }
  }

  const primaryRemaining = primaryStatus === 'aborted' || primaryStatus === 'error'
    || (primaryStatus === 'unavailable' && Boolean(rawBefore.idbById[name]));
  const localStateAfter = readLocalState();
  const localRemaining = Boolean(localStateAfter.available && Object.hasOwn(localStateAfter.records, name));
  const fallbackFailed = !localWriteOk || localError !== null;
  if (fallbackFailed) errors.push({ store: 'fallback', kind: 'error', code: localError || 'write_failed' });
  const remaining = { primary: primaryRemaining || (primaryStatus === 'error'), fallback: localRemaining || fallbackFailed };
  // Recheck actual storage presence so a fallback write failure is locatable.
  if (!remaining.primary && primaryStatus === 'error') remaining.primary = true;
  const remainingCount = Number(remaining.primary) + Number(remaining.fallback);

  if (remainingCount > 0) {
    const stores = [];
    if (remaining.primary) stores.push('primary');
    if (remaining.fallback) stores.push('fallback');
    const pendingEntry = {
      avatarId: name, deletedAt, baseId, source, pending: true, state: 'pending_cleanup',
      stores, reason: primaryStatus === 'aborted' ? 'primary_aborted'
        : primaryStatus === 'error' ? 'primary_error' : 'fallback_error',
    };
    if (localWriteOk) {
      try {
        const state = readLocalState();
        writeLocalState({
          records: { ...state.records },
          tombstones: { ...state.tombstones, [name]: pendingEntry },
        });
      } catch (error) {}
    }
    pendingMemory.set(name, pendingEntry);
    const reason = primaryStatus === 'aborted' ? 'primary_aborted'
      : primaryStatus === 'error' ? 'primary_error' : 'fallback_error';
    return {
      ok: false, deleted: false, avatarId: name, category: 'partial', reason,
      states: {
        primary: primaryStatus,
        fallback: fallbackFailed ? 'error' : 'deleted',
      },
      remaining, remainingCount, pending: true, clearedPointer: false,
      errors, tombstoned: true, dbError: idbError, localError,
    };
  }

  // 3. Both copies are gone: confirm the tombstone, prune quarantine and clear the pointer.
  let pointerCleared = false;
  const hadPointer = getCurrentAvatarId() === name;
  if (hadPointer) pointerCleared = setCurrentAvatarId(null) === true;
  try {
    const state = readLocalState();
    if (state.available) {
      writeLocalState({
        records: { ...state.records },
        tombstones: {
          ...state.tombstones,
          [name]: { ...(state.tombstones[name] || {}), avatarId: name, deletedAt, baseId, source,
            pending: false, state: 'confirmed', stores: [], completedAt: Date.now() },
        },
      });
    }
  } catch (error) {}
  pendingMemory.delete(name);
  removeQuarantine(name);
  return {
    ok: true, deleted: true, avatarId: name, category: 'deleted',
    states: { primary: primaryStatus === 'deleted' ? 'deleted' : 'deleted', fallback: 'deleted' },
    remaining: { primary: false, fallback: false }, remainingCount: 0,
    pending: false, clearedPointer: pointerCleared, tombstoned: true, errors: [],
  };
}

export function listPendingDeletes() {
  const out = new Map();
  for (const [id, tomb] of Object.entries(readTombstones())) {
    if (!tomb) continue;
    if (tomb.pending || tomb.state === 'pending_cleanup') {
      out.set(id, { ...tomb, avatarId: id, stores: Array.isArray(tomb.stores) ? [...tomb.stores] : [...(pendingMemory.get(id)?.stores || [])] });
    }
  }
  for (const [id, entry] of pendingMemory.entries()) {
    if (!out.has(id)) out.set(id, { ...entry, avatarId: id, stores: [...(entry.stores || [])] });
    else {
      const merged = new Set([...(out.get(id).stores || []), ...(entry.stores || [])]);
      out.set(id, { ...out.get(id), stores: [...merged] });
    }
  }
  return [...out.values()];
}

export async function retryPendingDeletes() {
  const ids = listPendingDeletes().map((item) => item.avatarId);
  const results = [];
  for (const id of ids) {
    const result = await deleteAvatar(id);
    results.push({ ...result, avatarId: id });
  }
  return results;
}

export async function listAvatarsDetailed() {
  const opened = await openDbDetailed();
  const primaryStatus = opened.status === 'ok' ? 'ok' : 'error';
  const raw = await collectRaw();
  const merged = mergeRaw(raw);
  let migrated = 0, deduped = 0;
  if (raw.idbAvailable) {
    const report = await migrateRaw(raw, merged);
    migrated = report.written;
    deduped = Math.max(0, report.cleaned - report.written);
  }
  const finalRaw = raw.idbAvailable ? await collectRaw() : raw;
  const finalMerged = raw.idbAvailable ? mergeRaw(finalRaw) : merged;
  const records = finalMerged.records.filter((row) => !pendingMemory.has(row.avatarId));
  return {
    records,
    primaryStatus,
    primaryCount: finalRaw.idbRows.length,
    fallbackCount: Object.keys(finalRaw.local.records).length,
    migrated,
    deduped,
  };
}

export function getCurrentAvatarId() {
  try { return localBackend()?.getItem(CURRENT_KEY) ?? null; } catch (error) { return null; }
}
export function setCurrentAvatarId(id) {
  try {
    const storage = localBackend();
    if (!storage) return false;
    if (id) {
      if (isAvatarDeleted(id) || isAvatarQuarantined(id)) return false;
      storage.setItem(CURRENT_KEY, id);
      return getCurrentAvatarId() === id;
    }
    storage.removeItem(CURRENT_KEY);
    return getCurrentAvatarId() === null;
  } catch (error) { return false; }
}
export async function getCurrentAvatar() {
  return getAvatar(getCurrentAvatarId());
}
export async function getCurrentAvatarState() {
  const id = getCurrentAvatarId();
  if (!id) return { id: null, state: 'none', record: null, quarantine: null };
  if (isAvatarDeleted(id) || pendingMemory.has(id)) {
    setCurrentAvatarId(null);
    return { id, state: 'deleted', record: null, quarantine: null };
  }
  const quarantine = isAvatarQuarantined(id) ? getAvatarQuarantine(id) : null;
  if (quarantine) return { id, state: 'quarantined', record: null, quarantine };
  const record = await getAvatar(id);
  if (!record) return { id, state: 'missing', record: null, quarantine: null };
  return { id, state: 'usable', record, quarantine: null };
}



/** Save a record, verify readback, then persist the default pointer as a separate outcome. */
export async function persistAvatarSelection(record, { isCurrent = null, sequence = null, startedAt = null } = {}) {
  const begun = Number.isFinite(startedAt) ? Number(startedAt) : Date.now();
  const base = { sequence: sequence ?? null, recordId: record?.avatarId || null, startedAt: begun };
  let result;
  try {
    result = await saveAvatarWithStatus(record, { startedAt: begun });
    if (!result.ok) {
      const error = new Error(result.message || 'avatar save failed');
      error.code = result.errorCode || 'storage_failed';
      error.result = result;
      throw error;
    }
  } catch (error) {
    const staleDelete = error && error.code === 'avatar_deleted';
    const failedResult = error?.result || null;
    return {
      ...base, kind: staleDelete ? 'stale-deleted' : 'save-failed',
      recordSaved: false, recordReadback: false,
      defaultPersisted: false, defaultReadback: false,
      pointer: getCurrentAvatarId(), previousPointer: getCurrentAvatarId(),
      stale: staleDelete, error: (error && error.code) || String(error && error.message || error),
      mode: failedResult?.mode || 'none', verified: false,
      errors: failedResult?.errors || {}, counts: failedResult?.counts || null,
      errorCode: (error && error.code) || failedResult?.errorCode || 'save_failed',
      message: failedResult?.message || String(error && error.message || error),
      record: failedResult?.record || record,
    };
  }
  const saved = result.record;
  const previousPointer = getCurrentAvatarId();
  let readback = null;
  try { readback = await getAvatar(saved.avatarId); } catch (error) {}
  const recordReadback = !!readback && readback.avatarId === saved.avatarId;
  const storageMeta = {
    mode: result.mode, verified: result.verified === true,
    errors: result.errors || {}, counts: result.counts,
    errorCode: null, message: result.message || '',
    record: saved,
  };
  if (!recordReadback) {
    return {
      ...base, recordId: saved.avatarId, kind: 'save-unverified',
      recordSaved: false, recordReadback: false,
      defaultPersisted: false, defaultReadback: false,
      pointer: previousPointer, previousPointer, stale: false, error: 'readback_failed',
      ...storageMeta, verified: false, errorCode: 'readback_failed',
    };
  }
  if (typeof isCurrent === 'function' && !isCurrent()) {
    return {
      ...base, recordId: saved.avatarId, kind: 'stale-skipped',
      recordSaved: true, recordReadback: true,
      defaultPersisted: false, defaultReadback: false,
      pointer: previousPointer, previousPointer, stale: true, error: null,
      ...storageMeta, saved: true,
    };
  }
  const wrote = setCurrentAvatarId(saved.avatarId);
  const pointer = getCurrentAvatarId();
  const defaultReadback = pointer === saved.avatarId;
  const defaultPersisted = wrote === true && defaultReadback;
  return {
    ...base, recordId: saved.avatarId,
    kind: defaultPersisted ? 'saved-default' : 'saved-default-failed',
    recordSaved: true, recordReadback: true,
    defaultPersisted, defaultReadback, pointer, previousPointer,
    stale: false, error: defaultPersisted ? null : 'default_pointer_not_persisted',
    ...storageMeta, saved: true,
    errorCode: defaultPersisted ? null : 'default_pointer_not_persisted',
  };
}

export function createSelectionGate() {
  let seq = 0;
  return {
    begin() { seq += 1; return seq; },
    invalidate() { seq += 1; return seq; },
    current() { return seq; },
    isCurrent(token) { return token === seq; },
  };
}


function readLocalIndex() { return readLocalState().records; }
function writeLocalIndex(index) {
  const state = readLocalState();
  const records = { ...index };
  delete records.records; delete records.tombstones; delete records.__psycheStore;
  writeLocalState({ records, tombstones: state.tombstones });
}
async function rawDbList() {
  const db = await openDb();
  if (!db) return [];
  try { return await idbGetAll(db); }
  catch (error) { return []; }
  finally { try { db.close(); } catch (error) {} }
}
async function rawDbGet(avatarId) {
  const db = await openDb();
  if (!db) return null;
  try { return await idbGet(db, avatarId); }
  catch (error) { return null; }
  finally { try { db.close(); } catch (error) {} }
}

// ---------------------------------------------------------------- migration
const REQUIRED_QUALITY_MISSING_KEYS = Object.freeze(['poseScore', 'occlusionScore', 'resolutionScore']);
const RECIPE_KEY_RE = /^[a-z]+\.[a-zA-Z0-9_]+$/;
const UNSAFE_RECIPE_STRING_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)|:\/\/|^(?:https?|file|data|javascript|blob):|^[\\/]|[\\]/i;

/** Structural review for a legacy 3D recipe without trusting any URL/path. */
export function recipeStructureReview(recipe) {
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) {
    return { ok: false, reason: 'invalid_recipe', keys: 0 };
  }
  if (typeof recipe.male !== 'boolean') return { ok: false, reason: 'invalid_recipe', keys: Object.keys(recipe).length };
  let keys = 0;
  for (const [key, value] of Object.entries(recipe)) {
    keys += 1;
    if (key === 'male') continue;
    if (key === '__proto__' || key === 'constructor' || key === 'prototype' || !RECIPE_KEY_RE.test(key)) {
      return { ok: false, reason: 'invalid_recipe_key', keys };
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || Math.abs(value) > 1e4) return { ok: false, reason: 'invalid_recipe_number', keys };
    } else if (typeof value === 'string') {
      if (value.length > 80 || UNSAFE_RECIPE_STRING_RE.test(value)) return { ok: false, reason: 'illegal_recipe_path', keys };
    } else if (value !== null) {
      return { ok: false, reason: 'invalid_recipe_value', keys };
    }
  }
  return { ok: true, reason: null, keys };
}

/** Review one record without mutating it. Fills no quality scores. */
export function reviewAvatarRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return { usable: false, reason: 'invalid_structure', structureVersion: null };
  }
  if (!AVATAR_SOURCES.includes(record.source)) {
    return { usable: false, reason: 'invalid_contract', structureVersion: record.version ?? null, errors: ['source'] };
  }
  const manifestVersion = record.rigManifest && typeof record.rigManifest === 'object'
    ? record.rigManifest.version : null;
  if (manifestVersion !== RIG_MANIFEST_VERSION) {
    return { usable: false, reason: 'unsupported_version', structureVersion: manifestVersion ?? null };
  }
  if (record.version !== AVATAR_VERSION) {
    return { usable: false, reason: 'unsupported_version', structureVersion: record.version ?? null };
  }
  const checked = validateAvatarContract(record);
  if (!checked.ok) {
    return { usable: false, reason: 'invalid_contract', structureVersion: AVATAR_VERSION, errors: checked.errors };
  }
  if (record.source === 'photo') {
    const gate = photoRestoreGate(record);
    if (!gate.ok) {
      return { usable: false, reason: 'unverifiable_photo', gate: gate.reason, structureVersion: AVATAR_VERSION };
    }
    const missing = REQUIRED_QUALITY_MISSING_KEYS.filter((key) => !(key in (record.quality || {})));
    if (missing.length && REQUIRED_QUALITY_MISSING_KEYS.every((key) => !(key in (record.quality || {})))) {
      // Old four-key quality records stay valid (restore gate re-review), but
      // missing fields remain unmeasured — never filled with invented scores.
      return {
        usable: true, reason: null, structureVersion: AVATAR_VERSION,
        qualityReview: 'legacy-four-key', qualityKeys: Object.keys(record.quality || {}).sort(),
        missingQuality: missing.slice(),
      };
    }
    return {
      usable: true, reason: null, structureVersion: AVATAR_VERSION,
      qualityReview: missing.length ? 'partial' : 'seven-key',
      qualityKeys: Object.keys(record.quality || {}).sort(), missingQuality: missing.slice(),
    };
  }
  if (record.source === 'live2d') {
    const gate = live2dRestoreGate(record);
    if (!gate.ok) {
      return { usable: false, reason: 'unverifiable_live2d', gate: gate.reason, structureVersion: AVATAR_VERSION };
    }
    return { usable: true, reason: null, structureVersion: AVATAR_VERSION };
  }
  if (record.source === 'sculpt') {
    const recipe = record.rigManifest?.recipe;
    const review = recipeStructureReview(recipe);
    if (!review.ok) {
      return { usable: false, reason: review.reason || 'invalid_recipe', structureVersion: AVATAR_VERSION };
    }
    return { usable: true, reason: null, structureVersion: AVATAR_VERSION, recipeReview: 'ok', recipeKeys: review.keys };
  }
  return { usable: true, reason: null, structureVersion: AVATAR_VERSION };
}

/**
 * Migrate legacy records in place only after verification; quarantine records
 * that cannot be verified without deleting their raw source data. Old fallback
 * localStorage duplicates are cleaned only after the DB write is read back.
 */
export async function migrateAvatarStore() {
  const startedAt = Date.now();
  const raw = await rawListAvatars();
  const tombstones = readTombstones();
  const quarantine = readQuarantine();
  const localBefore = readLocalIndex();
  const dbRows = await rawDbList();
  const dbIds = new Set(dbRows.map((row) => row && row.avatarId).filter(Boolean));
  const report = {
    structureVersion: 1,
    contractVersion: AVATAR_VERSION,
    manifestVersion: RIG_MANIFEST_VERSION,
    scanned: raw.length,
    migrated: 0,
    migratedIds: [],
    current: 0,
    usable: [],
    quarantined: [],
    duplicatesCleaned: 0,
    qualityNotFilled: [],
    legacyRecipe: null,
    sourceRetained: true,
    counts: {},
  };
  for (const record of raw) {
    const id = record && record.avatarId;
    if (!id) continue;
    if (tombstones[id]) continue;
    const manifestVersion = record.rigManifest && typeof record.rigManifest === 'object'
      ? record.rigManifest.version : null;
    const rawKeys = Object.keys(record.quality || {}).sort();
    const legacyEditVersion = manifestVersion === RIG_MANIFEST_VERSION
      && Number.isInteger(record.version) && record.version > AVATAR_VERSION;
    if (legacyEditVersion) {
      const migrationMetadata = {
        ...(record.migration && typeof record.migration === 'object' ? record.migration : {}),
        fromVersion: record.version, at: startedAt,
      };
      const candidate = {
        ...record,
        version: AVATAR_VERSION,
        editVersion: record.version,
        legacyStructureVersion: record.version,
        migration: migrationMetadata,
      };
      const review = reviewAvatarRecord(candidate);
      if (!review.usable) {
        quarantine[id] = {
          reason: review.reason, structureVersion: review.structureVersion ?? record.version,
          rawVersion: record.version, rawManifestVersion: manifestVersion,
          detectedAt: startedAt, sourceRetained: true,
        };
        report.quarantined.push({ id, reason: review.reason, structureVersion: review.structureVersion ?? record.version, rawVersion: record.version });
        continue;
      }
      const inLocalOnly = !dbIds.has(id) && Object.hasOwn(localBefore, id);
      try {
        // Write migrated candidate first and read it back before touching any
        // fallback duplicate. The candidate spreads every original field, so
        // assets, landmarks and the original four quality keys stay intact.
        await saveAvatar(candidate, { startedAt });
        const back = await getAvatarRaw(id);
        if (!back || back.avatarId !== id || back.version !== AVATAR_VERSION) {
          throw Object.assign(new Error('migration_readback_failed'), { code: 'migration_readback_failed' });
        }
        if (inLocalOnly) {
          const dbBack = await rawDbGet(id);
          if (!dbBack) throw Object.assign(new Error('migration_db_missing'), { code: 'migration_db_missing' });
        }
        const backKeys = Object.keys(back.quality || {}).sort();
        if (JSON.stringify(rawKeys) !== JSON.stringify(backKeys)) {
          throw Object.assign(new Error('migration_changed_quality_keys'), { code: 'migration_changed_quality_keys' });
        }
        if (back.source === 'photo') {
          for (const key of QUALITY_KEYS) {
            if (!(key in (back.quality || {}))) report.qualityNotFilled.push(id + ':' + key);
          }
        }
        if (inLocalOnly) {
          const index = readLocalIndex();
          if (Object.hasOwn(index, id)) {
            delete index[id];
            writeLocalIndex(index);
          }
          if (Object.hasOwn(localBefore, id) && !Object.hasOwn(readLocalIndex(), id)) {
            report.duplicatesCleaned += 1;
          }
          const dbBack = await rawDbGet(id);
          if (!dbBack) throw Object.assign(new Error('migration_db_lost_after_cleanup'), { code: 'migration_db_lost' });
        }
        delete quarantine[id];
        report.migrated += 1;
        report.migratedIds.push(id);
        report.usable.push({
          id, source: back.source, structureVersion: AVATAR_VERSION,
          legacyVersion: record.version, qualityKeys: backKeys,
          missingQuality: REQUIRED_QUALITY_MISSING_KEYS.filter((key) => back.source === 'photo' && !(key in (back.quality || {}))),
        });
      } catch (error) {
        quarantine[id] = {
          reason: 'migration_unverified', structureVersion: record.version,
          rawVersion: record.version, rawManifestVersion: manifestVersion,
          detectedAt: startedAt, sourceRetained: true,
        };
        report.quarantined.push({ id, reason: 'migration_unverified', structureVersion: record.version, rawVersion: record.version });
      }
      continue;
    }
    const review = reviewAvatarRecord(record);
    if (!review.usable) {
      quarantine[id] = {
        reason: review.reason, structureVersion: review.structureVersion ?? manifestVersion ?? record.version ?? null,
        rawVersion: record.version ?? null, rawManifestVersion: manifestVersion ?? null,
        detectedAt: startedAt, sourceRetained: true,
      };
      report.quarantined.push({
        id, reason: review.reason,
        structureVersion: review.structureVersion ?? manifestVersion ?? record.version ?? null,
        rawVersion: record.version ?? null,
      });
      continue;
    }
    report.current += 1;
    delete quarantine[id];
    if (record.source === 'photo') {
      for (const key of QUALITY_KEYS) {
        if (!(key in (record.quality || {}))) report.qualityNotFilled.push(id + ':' + key);
      }
    }
    report.usable.push({
      id, source: record.source, structureVersion: record.version,
      qualityKeys: rawKeys, missingQuality: review.missingQuality || [],
    });
  }
  // Legacy recipe / preset keys are reviewed read-only and never cleared here.
  try {
    const rawRecipe = localStorage.getItem(LEGACY_RECIPE_KEY);
    if (rawRecipe) {
      let parsed = null;
      try { parsed = JSON.parse(rawRecipe); } catch (error) {}
      const review = recipeStructureReview(parsed);
      report.legacyRecipe = {
        present: true, usable: review.ok, reason: review.reason || null,
        sourceRetained: localStorage.getItem(LEGACY_RECIPE_KEY) === rawRecipe,
      };
    } else {
      report.legacyRecipe = { present: false, usable: false, reason: null, sourceRetained: true };
    }
    let preset = null;
    try { preset = localStorage.getItem(LEGACY_PRESET_KEY); } catch (error) {}
    report.legacyPreset = { present: preset !== null, value: preset };
  } catch (error) {
    report.legacyRecipe = { present: false, usable: false, reason: 'storage_unavailable', sourceRetained: false };
  }
  // Prune quarantine entries whose raw record disappeared.
  const rawById = new Map(raw.map((row) => [row && row.avatarId, row]));
  for (const id of Object.keys(quarantine)) {
    if (!rawById.has(id) || tombstones[id]) delete quarantine[id];
  }
  writeQuarantine(quarantine);
  const rawAfter = (await rawListAvatars()).filter((row) => !tombstones[row.avatarId]);
  const present = new Set(rawAfter.map((row) => row.avatarId));
  report.sourceRetained = report.quarantined.every((entry) => present.has(entry.id))
    && (report.legacyRecipe ? report.legacyRecipe.sourceRetained !== false : true);
  report.counts = {
    scanned: report.scanned,
    migrated: report.migrated,
    current: report.current,
    usable: report.usable.length,
    quarantined: report.quarantined.length,
    rawAfter: rawAfter.length,
    duplicatesCleaned: report.duplicatesCleaned,
  };
  const output = { at: startedAt, ...report };
  try {
    localStorage.setItem(MIGRATION_KEY, JSON.stringify({
      at: startedAt, counts: report.counts,
      usableIds: report.usable.map((entry) => entry.id),
      quarantined: report.quarantined.map((entry) => ({ id: entry.id, reason: entry.reason, structureVersion: entry.structureVersion })),
      legacyRecipe: report.legacyRecipe,
    }));
  } catch (error) {}
  return output;
}


/** Split stored records into usable and quarantined management lists. */
export async function listAvatarLibrary() {
  const tombstones = readTombstones();
  const quarantine = readQuarantine();
  const raw = (await rawListAvatars()).filter((row) => !tombstones[row.avatarId]);
  const usable = [];
  const quarantined = [];
  for (const record of raw) {
    const overlay = quarantine[record.avatarId];
    if (overlay) {
      quarantined.push({ record, quarantine: overlay });
      continue;
    }
    const review = reviewAvatarRecord(record);
    if (review.usable) usable.push(record);
    else {
      quarantined.push({
        record,
        quarantine: {
          reason: review.reason, structureVersion: review.structureVersion ?? null,
          detectedAt: Date.now(), unrecorded: true,
        },
      });
    }
  }
  return {
    usable,
    quarantined,
    counts: { usable: usable.length, quarantined: quarantined.length, total: usable.length + quarantined.length },
  };
}

/** Cross-tab store notifications (storage events for tombstones/current). */
export function subscribeAvatarStore(listener) {
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function' || typeof listener !== 'function') {
    return () => {};
  }
  const parse = (value) => {
    try {
      const out = JSON.parse(value || '{}');
      return out && typeof out === 'object' && !Array.isArray(out) ? out : {};
    } catch (error) { return {}; }
  };
  const handler = (event) => {
    if (!event || typeof event.key !== 'string') return;
    if (event.key === TOMBSTONE_KEY) {
      const before = parse(event.oldValue);
      const after = parse(event.newValue);
      const ids = Object.keys(after).filter((id) => !before[id] || before[id].deletedAt !== after[id].deletedAt);
      listener({ type: 'tombstone', ids, tombstones: after, newValue: event.newValue });
    } else if (event.key === CURRENT_KEY) {
      listener({ type: 'current', id: event.newValue || null });
    } else if (event.key === QUARANTINE_KEY) {
      listener({ type: 'quarantine', quarantine: parse(event.newValue) });
    } else if (event.key === META_KEY) {
      listener({ type: 'meta' });
    }
  };
  window.addEventListener('storage', handler);
  return () => {
    try { window.removeEventListener('storage', handler); } catch (error) {}
  };
}
