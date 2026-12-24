// Minimal deterministic IndexedDB + localStorage doubles for B039 FLOW tests.
// Records real store calls through the production avatar-store.mjs module;
// only browser storage APIs are substituted.
export function createFakeIdb() {
  const databases = new Map();
  const controls = {
    holds: new Map(),
    failPutIds: new Set(),
    failDeleteIds: new Set(),
    log: [],
  };
  const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  function makeRequest() {
    return { result: undefined, error: null, onsuccess: null, onerror: null };
  }
  function queue(fn) { queueMicrotask(fn); }
  function open(name, version) {
    const request = { result: null, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
    queue(() => {
      let db = databases.get(name);
      if (!db) {
        const storeNames = new Set();
        const rows = new Map();
        db = {
          name,
          version: 0,
          rows,
          storeNames,
          objectStoreNames: { contains: (store) => storeNames.has(store) },
          createObjectStore(store) { storeNames.add(store); return { keyPath: 'avatarId' }; },
          close() {},
          transaction(storeName, mode = 'readonly') {
            const tx = {
              error: null, oncomplete: null, onerror: null, onabort: null,
              _ops: [],
              objectStore(store) {
                if (!storeNames.has(store)) throw new Error('missing object store ' + store);
                return {
                  put(value) {
                    const req = makeRequest();
                    tx._ops.push({ kind: 'put', req, value });
                    return req;
                  },
                  get(key) {
                    const req = makeRequest();
                    tx._ops.push({ kind: 'get', req, key });
                    return req;
                  },
                  getAll() {
                    const req = makeRequest();
                    tx._ops.push({ kind: 'getAll', req });
                    return req;
                  },
                  delete(key) {
                    const req = makeRequest();
                    tx._ops.push({ kind: 'delete', req, key });
                    return req;
                  },
                };
              },
            };
            queue(async () => {
              try {
                for (const op of tx._ops) {
                  const logKey = op.kind === 'put' ? op.value?.avatarId : op.key;
                  controls.log.push({ mode, op: op.kind, key: logKey ?? null });
                  if (op.kind === 'put') {
                    const id = op.value?.avatarId;
                    if (controls.failPutIds.has(id)) {
                      controls.failPutIds.delete(id);
                      throw new Error('simulated put failure');
                    }
                    const hold = controls.holds.get(id);
                    if (hold) {
                      controls.holds.delete(id);
                      await hold;
                    }
                    rows.set(id, clone(op.value));
                    op.req.result = id;
                  } else if (op.kind === 'get') {
                    op.req.result = clone(rows.get(op.key));
                  } else if (op.kind === 'getAll') {
                    op.req.result = [...rows.values()].map(clone);
                  } else if (op.kind === 'delete') {
                    if (controls.failDeleteIds.has(op.key)) {
                      controls.failDeleteIds.delete(op.key);
                      throw new Error('simulated delete abort');
                    }
                    rows.delete(op.key);
                    op.req.result = undefined;
                  }
                  queue(() => { if (op.req.onsuccess) op.req.onsuccess(); });
                }
                queue(() => { if (tx.oncomplete) tx.oncomplete(); });
              } catch (error) {
                tx.error = error;
                queue(() => { if (tx.onabort) tx.onabort(); });
              }
            });
            return tx;
          },
        };
        databases.set(name, db);
      }
      request.result = db;
      if (version && version > db.version) {
        db.version = version;
        queue(() => { if (request.onupgradeneeded) request.onupgradeneeded(); });
      }
      queue(() => { if (request.onsuccess) request.onsuccess(); });
    });
    return request;
  }
  return {
    indexedDB: { open },
    controls,
    databases,
    holdPut(avatarId) {
      let release;
      const pending = new Promise((resolve) => { release = resolve; });
      controls.holds.set(avatarId, pending);
      return () => release();
    },
    reset() {
      databases.clear();
      controls.holds.clear();
      controls.failPutIds.clear();
      controls.failDeleteIds.clear();
      controls.log.length = 0;
    },
  };
}

export function createMemoryStorage() {
  const data = new Map();
  const controls = { failSetKeys: new Set(), failRemoveKeys: new Set(), log: [] };
  const storage = {
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) {
      controls.log.push({ op: 'set', key });
      if (controls.failSetKeys.has(key)) {
        throw Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
      }
      data.set(key, String(value));
    },
    removeItem(key) {
      controls.log.push({ op: 'remove', key });
      if (controls.failRemoveKeys.has(key)) {
        throw Object.assign(new Error('SecurityError'), { name: 'SecurityError' });
      }
      data.delete(key);
    },
    clear() { data.clear(); controls.log.length = 0; },
    snapshot() { return Object.fromEntries(data); },
  };
  return { storage, data, controls };
}
