import assert from "node:assert/strict";
import { test } from "node:test";

const memory = new Map();
globalThis.localStorage = {
  getItem: (key) => (memory.has(key) ? memory.get(key) : null),
  setItem: (key, value) => { memory.set(key, String(value)); },
  removeItem: (key) => { memory.delete(key); },
};

import {
  saveAvatar, listAvatars, getAvatar, deleteAvatar, listVersions, saveAvatarVersion,
  restoreVersion, deleteVersion, getCurrentAvatarId, setCurrentAvatarId, getCurrentAvatar,
} from "../../web/avatar-preview/v4/avatar-store.mjs";

function record(avatarId, extra = {}) {
  return {
    avatarId, version: 1, source: "sculpt", baseId: "sculpt", label: "3D 角色",
    sourceImage: "", previewImage: "", transparentAsset: "", landmarks: {},
    rigManifest: { type: "humanforge", version: 2, recipe: { male: true } },
    quality: { faceConfidence: 0, eyesScore: 0, mouthScore: 0, matteScore: 0, poseScore: 0, occlusionScore: 0, resolutionScore: 0 },
    ...extra,
  };
}

test("saved avatars carry version metadata, persist, sort newest first and delete", async () => {
  memory.clear();
  const first = await saveAvatar(record("local-sculpt-a", { createdAt: 1000 }));
  assert.equal(first.baseId, "sculpt");
  assert.equal(first.version, 1);
  assert.equal(first.createdAt, 1000);
  assert.ok(first.updatedAt >= 1000);
  const second = await saveAvatar(record("local-sculpt-b", { createdAt: 2000 }));
  const rows = await listAvatars();
  assert.deepEqual(rows.map((r) => r.avatarId), ["local-sculpt-b", "local-sculpt-a"]);
  assert.equal((await getAvatar("local-sculpt-a")).avatarId, "local-sculpt-a");
  await deleteAvatar("local-sculpt-b");
  assert.equal(await getAvatar("local-sculpt-b"), null);
  assert.deepEqual((await listAvatars()).map((r) => r.avatarId), ["local-sculpt-a"]);
});

test("version history saves distinct versions, restores one and deletes it", async () => {
  memory.clear();
  const v1 = await saveAvatarVersion(record("sculpt-v1", { createdAt: 3000 }));
  const v2 = await saveAvatarVersion(record("sculpt-v2", { createdAt: 3001 }));
  assert.equal(v1.version, 1);
  assert.equal(v2.version, 2);
  assert.equal(v2.avatarId, "sculpt-v2");
  const versions = await listVersions("sculpt");
  assert.deepEqual(versions.map((r) => r.version), [2, 1]);
  const restored = await restoreVersion(v1.avatarId);
  assert.equal(restored.avatarId, "sculpt-v1");
  assert.equal(getCurrentAvatarId(), "sculpt-v1");
  assert.equal((await getCurrentAvatar()).avatarId, "sculpt-v1");
  setCurrentAvatarId(v2.avatarId);
  await deleteVersion(v2.avatarId);
  assert.equal(getCurrentAvatarId(), null);
  assert.equal((await listVersions("sculpt")).length, 1);
});
