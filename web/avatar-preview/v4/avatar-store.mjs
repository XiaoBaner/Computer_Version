// Local persistence for saved custom avatars (IndexedDB with a localStorage
// fallback). Nothing here uploads photos; records stay on this browser.
const DB_NAME = 'psyche-avatars-v1';
const STORE = 'avatars';
const CURRENT_KEY = 'psyche.avatar.current.v1';
const META_KEY = 'psyche.avatars.index.v1';

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) {
          request.result.createObjectStore(STORE, { keyPath: 'avatarId' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch (error) {
      resolve(null);
    }
  });
}

function readLocalIndex() {
  try { return JSON.parse(localStorage.getItem(META_KEY) || '{}'); } catch (e) { return {}; }
}
function writeLocalIndex(index) {
  try { localStorage.setItem(META_KEY, JSON.stringify(index)); } catch (e) {}
}

export async function saveAvatar(record) {
  if (!record || !record.avatarId) throw new Error('invalid avatar record');
  const existing = await getAvatar(record.avatarId).catch(() => null);
  const now = Date.now();
  const stamped = {
    ...record,
    baseId: record.baseId || record.source || 'avatar',
    version: Number.isFinite(record.version) ? record.version : (existing?.version || 1),
    label: record.label || existing?.label || (record.source === 'photo' ? '照片动态形象' : record.source === 'sculpt' ? '3D 角色' : '内置形象'),
    createdAt: record.createdAt || existing?.createdAt || now,
    updatedAt: now,
  };
  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(stamped);
      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
      db.close();
      return stamped;
    } catch (error) {
      try { db.close(); } catch (e) {}
    }
  }
  // Small records may still fit in localStorage; large photos simply fail
  // gracefully (the in-page avatar keeps working).
  const index = readLocalIndex();
  try {
    localStorage.setItem(META_KEY, JSON.stringify({ ...index, [stamped.avatarId]: stamped }));
  } catch (error) {
    throw error;
  }
  return stamped;
}

export async function listAvatars() {
  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const rows = await requestResult(tx.objectStore(STORE).getAll());
      db.close();
      return sortNewest(Array.isArray(rows) ? rows : []);
    } catch (error) {
      try { db.close(); } catch (e) {}
    }
  }
  return sortNewest(Object.values(readLocalIndex()));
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

export async function getAvatar(avatarId) {
  if (!avatarId) return null;
  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const row = await requestResult(tx.objectStore(STORE).get(avatarId));
      db.close();
      if (row) return row;
    } catch (error) {
      try { db.close(); } catch (e) {}
    }
  }
  return readLocalIndex()[avatarId] || null;
}

export async function deleteAvatar(avatarId) {
  if (!avatarId) return;
  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).delete(avatarId);
      await new Promise((resolve) => { tx.oncomplete = tx.onerror = tx.onabort = () => resolve(); });
      db.close();
    } catch (error) {
      try { db.close(); } catch (e) {}
    }
  }
  const index = readLocalIndex();
  if (Object.hasOwn(index, avatarId)) {
    delete index[avatarId];
    writeLocalIndex(index);
  }
  if (getCurrentAvatarId() === avatarId) setCurrentAvatarId(null);
}

export function getCurrentAvatarId() {
  try { return localStorage.getItem(CURRENT_KEY); } catch (e) { return null; }
}
export function setCurrentAvatarId(id) {
  try {
    if (id) localStorage.setItem(CURRENT_KEY, id);
    else localStorage.removeItem(CURRENT_KEY);
  } catch (e) {}
}
export async function getCurrentAvatar() {
  return getAvatar(getCurrentAvatarId());
}
