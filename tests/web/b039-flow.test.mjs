// B039 FLOW cases A033 + A035 (development verification reduced runs:
// A033=2 representative variants, A035=3 race variants; cases/avatar.tsv unchanged).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createFakeIdb, createMemoryStorage } from "./b039-harness.mjs";

const fakeIdb = createFakeIdb();
const memory = createMemoryStorage();
globalThis.indexedDB = fakeIdb.indexedDB;
globalThis.localStorage = memory.storage;

const store = await import("../../web/avatar-preview/v4/avatar-store.mjs");
const avatar = await import("../../web/avatar-preview/v4/avatar.mjs");
const {
  STORAGE_KEYS, persistAvatarSelection, createSelectionGate, saveAvatar, getAvatar, getAvatarRaw,
  getCurrentAvatar, getCurrentAvatarId, setCurrentAvatarId, listAvatars, getCurrentAvatarState,
} = store;
const { selectionOutcomeNotice, applySelectionOutcome } = avatar;

const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(check, label, timeout = 1500) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await tick(2);
  }
  throw new Error("Timed out waiting for " + label);
}

function photoRecord(id, extra = {}) {
  const points = Array.from({ length: 468 }, (_, i) => [i % 20 * 10, Math.floor(i / 20) * 10, 0]);
  return {
    avatarId: id,
    version: 1,
    source: "photo",
    baseId: id,
    label: "照片动态形象",
    sourceImage: "data:image/png;base64,iVBORw0KGgo=",
    previewImage: "",
    transparentAsset: "data:image/png;base64,iVBORw0KGgo=",
    landmarks: { points, width: 200, height: 300 },
    rigManifest: {
      type: "pr65-webgl2", version: 2, source: "photo",
      canvas: { width: 1086, height: 1448 },
      anchors: { leftEye: { x: 1, y: 2 } },
      landmarks: { count: 468, digest: "fnv1a-00000000", width: 200, height: 300 },
      rig: { mesh: "face-tessellation-mantle", eyes: "dual-iris-lids", mouth: "lip-contour" },
      eyelids: ["open", "half", "closed"],
      mouths: ["closed", "slightly_open", "wide", "round", "pressed"],
      textures: [{ role: "face", width: 1086, height: 1448, format: "image/png" }],
    },
    quality: {
      faceConfidence: 0.9, eyesScore: 0.9, mouthScore: 0.9, matteScore: 0.8,
      poseScore: 0.9, occlusionScore: 0.85, resolutionScore: 0.9,
    },
    detection: { manual: false, checks: { matteEdge: true, mouthRig: true, subjectConsistency: true }, issues: [],
      subject: { ok: true, reason: null, centralCoverage: 1, componentRatio: 1, minComponentCoverage: 1 } },
    ...extra,
  };
}

function fresh() {
  memory.storage.clear();
  memory.controls.failSetKeys.clear();
  memory.controls.failRemoveKeys.clear();
  memory.controls.log.length = 0;
  fakeIdb.reset();
}

// ------------------------------------------------------------------ A033
test("A033 run1: record saved but default pointer write rejected is classified separately; reselect succeeds", async () => {
  fresh();
  const recA = photoRecord("local-photo-a");
  const recB = photoRecord("local-photo-b");
  // Pre-existing persistent default A.
  await saveAvatar(recA);
  assert.equal(setCurrentAvatarId(recA.avatarId), true);
  assert.equal(getCurrentAvatarId(), recA.avatarId);
  // Object store stays healthy; only the default pointer key is rejected.
  memory.controls.failSetKeys.add(STORAGE_KEYS.current);
  const logStart = fakeIdb.controls.log.length;
  const outcome = await persistAvatarSelection(recB, { sequence: 1, startedAt: Date.now() });
  assert.equal(outcome.sequence, 1, "selection operation sequence recorded");
  assert.equal(outcome.kind, "saved-default-failed");
  assert.equal(outcome.recordSaved, true, "record write reported separately");
  assert.equal(outcome.recordReadback, true, "record readback verified in object store");
  assert.equal(outcome.defaultPersisted, false, "failed default persistence not reported as success");
  assert.equal(outcome.defaultReadback, false);
  assert.equal(outcome.pointer, recA.avatarId, "pointer stays at previous persistent default");
  const recordBack = await getAvatar(recB.avatarId);
  assert.equal(recordBack?.avatarId, recB.avatarId, "archive readback boolean true");
  const rawBack = await getAvatarRaw(recB.avatarId);
  assert.equal(rawBack?.avatarId, recB.avatarId, "underlying object store holds B");
  assert.equal(getCurrentAvatarId(), recA.avatarId, "default state readback is still A");
  assert.equal((await getCurrentAvatar())?.avatarId, recA.avatarId, "refresh restore yields previous default, never failed B");
  const during = fakeIdb.controls.log.slice(logStart);
  assert.equal(during.some((entry) => entry.op === "put" && entry.key === recB.avatarId), true);
  assert.equal(during.some((entry) => entry.op === "put" && entry.key === recA.avatarId), false, "A untouched");

  // Prompt classification distinguishes saved-but-not-default from unsaved.
  const toasts = [];
  const telemetry = [];
  const notice = applySelectionOutcome(outcome, {
    toast: (cfg) => toasts.push(cfg),
    telemetry: { log: (...args) => telemetry.push(args) },
  });
  assert.equal(selectionOutcomeNotice(outcome).kind, "saved-not-default");
  assert.equal(notice.title, "形象已保存，但未能设为默认");
  assert.match(notice.body, /档案已写入本机/);
  assert.match(notice.body, /刷新后可能回到之前的形象/);
  assert.match(notice.body, /重新选择重试/);
  assert.equal(toasts.length, 1);
  assert.deepEqual(telemetry[0].slice(0, 2), ["avatar", "saved-not-default"]);

  // A genuinely failed save gets the different classification.
  const recC = photoRecord("local-photo-c");
  memory.controls.failSetKeys.add(STORAGE_KEYS.meta);
  fakeIdb.controls.failPutIds.add(recC.avatarId);
  const failed = await persistAvatarSelection(recC, { sequence: 2, startedAt: Date.now() });
  assert.equal(failed.kind, "save-failed");
  assert.equal(failed.recordSaved, false);
  assert.equal(failed.recordReadback, false);
  assert.equal(failed.defaultPersisted, false);
  const failedNotice = selectionOutcomeNotice(failed);
  assert.equal(failedNotice.kind, "save-failed");
  assert.equal(failedNotice.title, "形象未保存到本机");
  assert.notEqual(failedNotice.kind, notice.kind, "save failure and pointer failure have distinct prompts");
  memory.controls.failSetKeys.delete(STORAGE_KEYS.meta);

  // Re-selection: pointer write now succeeds; refresh restores the latest default.
  memory.controls.failSetKeys.delete(STORAGE_KEYS.current);
  const retry = await persistAvatarSelection(recB, { sequence: 3, startedAt: Date.now() + 1 });
  assert.equal(retry.kind, "saved-default");
  assert.equal(retry.recordSaved, true);
  assert.equal(retry.defaultPersisted, true);
  assert.equal(retry.defaultReadback, true);
  assert.equal(retry.pointer, recB.avatarId);
  assert.equal(getCurrentAvatarId(), recB.avatarId);
  assert.equal((await getCurrentAvatar())?.avatarId, recB.avatarId, "recovered result consistent after reselect");
  assert.equal((await getCurrentAvatarState()).state, "usable");
  assert.deepEqual((await listAvatars()).map((r) => r.avatarId).sort(), [recA.avatarId, recB.avatarId].sort());
});

test("A033 run2: pointer failure with no previous default never activates as default; re-selection persists", async () => {
  fresh();
  const rec = photoRecord("local-photo-solo");
  memory.controls.failSetKeys.add(STORAGE_KEYS.current);
  const outcome = await persistAvatarSelection(rec, { sequence: 1, startedAt: Date.now() });
  assert.equal(outcome.recordSaved, true);
  assert.equal(outcome.recordReadback, true);
  assert.equal(outcome.defaultPersisted, false);
  assert.equal(outcome.pointer, null);
  assert.equal(getCurrentAvatarId(), null, "no default pointer written");
  assert.equal(await getCurrentAvatar(), null, "failed selection is not restored as default after refresh");
  assert.equal((await getCurrentAvatarState()).state, "none");
  assert.equal((await getAvatarRaw(rec.avatarId))?.avatarId, rec.avatarId, "record itself is stored");
  const notice = selectionOutcomeNotice(outcome);
  assert.equal(notice.kind, "saved-not-default");
  // Reselect after the browser allows pointer writes.
  memory.controls.failSetKeys.delete(STORAGE_KEYS.current);
  const again = await persistAvatarSelection(rec, { sequence: 2, startedAt: Date.now() + 1 });
  assert.equal(again.kind, "saved-default");
  assert.equal(again.defaultPersisted, true);
  assert.equal(getCurrentAvatarId(), rec.avatarId);
  assert.equal((await getCurrentAvatar())?.avatarId, rec.avatarId);
});

// ------------------------------------------------------------------ A035
test("A035 run1: late save of A cannot change display or default after B selected", async () => {
  fresh();
  const recA = photoRecord("local-photo-jia");
  const recB = photoRecord("local-photo-yi");
  const gate = createSelectionGate();
  let display = "psyche";
  let displayRecord = null;
  const releaseA = fakeIdb.holdPut(recA.avatarId);

  const tA = gate.begin();
  display = recA.avatarId;
  displayRecord = recA.avatarId;
  const pendingA = persistAvatarSelection(recA, {
    isCurrent: () => gate.isCurrent(tA), sequence: tA, startedAt: Date.now(),
  });
  await waitUntil(() => fakeIdb.controls.log.some((e) => e.op === "put" && e.key === recA.avatarId), "A save in flight");

  const tB = gate.begin();
  display = recB.avatarId;
  displayRecord = recB.avatarId;
  const outcomeB = await persistAvatarSelection(recB, {
    isCurrent: () => gate.isCurrent(tB), sequence: tB, startedAt: Date.now() + 1,
  });
  assert.equal(outcomeB.kind, "saved-default");
  assert.equal(outcomeB.defaultPersisted, true);
  assert.equal(outcomeB.pointer, recB.avatarId);
  assert.equal(getCurrentAvatarId(), recB.avatarId, "B becomes default before A completes");

  releaseA();
  const outcomeA = await pendingA;
  assert.equal(outcomeA.sequence, tA);
  assert.equal(outcomeA.kind, "stale-skipped");
  assert.equal(outcomeA.stale, true);
  assert.equal(outcomeA.recordSaved, true, "late A archive may finish writing its record");
  assert.equal(outcomeA.recordReadback, true);
  assert.equal(outcomeA.defaultPersisted, false, "stale save never writes default pointer");
  assert.equal(outcomeA.defaultReadback, false);
  assert.equal(outcomeA.pointer, recB.avatarId);
  assert.equal(getCurrentAvatarId(), recB.avatarId, "final pointer matches latest operation B");
  assert.equal((await getCurrentAvatar())?.avatarId, recB.avatarId);
  assert.equal(display, recB.avatarId, "display stays on latest selection B");
  assert.equal(displayRecord, recB.avatarId);
  assert.equal(selectionOutcomeNotice(outcomeA), null, "late stale completion raises no prompt");
  assert.equal(await getCurrentAvatarId() === recA.avatarId, false);
  assert.equal((await getAvatarRaw(recA.avatarId))?.avatarId, recA.avatarId, "late record itself is stored");
  assert.deepEqual([tA, tB], [1, 2], "operation sequence numbers preserved");
});

test("A035 run2: selecting built-in role during pending save keeps pointer clear when A arrives late", async () => {
  fresh();
  const recA = photoRecord("local-photo-late");
  const gate = createSelectionGate();
  let display = "psyche";
  const releaseA = fakeIdb.holdPut(recA.avatarId);
  const tA = gate.begin();
  display = recA.avatarId;
  const pendingA = persistAvatarSelection(recA, {
    isCurrent: () => gate.isCurrent(tA), sequence: tA, startedAt: Date.now(),
  });
  await waitUntil(() => fakeIdb.controls.log.some((e) => e.op === "put" && e.key === recA.avatarId), "A save in flight");

  // Built-in role selection starts a new generation and clears the default synchronously.
  const tBuiltin = gate.begin();
  display = "psyche";
  assert.equal(gate.isCurrent(tBuiltin), true);
  assert.equal(gate.isCurrent(tA), false);
  assert.equal(setCurrentAvatarId(null), true);
  assert.equal(getCurrentAvatarId(), null);

  releaseA();
  const outcomeA = await pendingA;
  assert.equal(outcomeA.kind, "stale-skipped");
  assert.equal(outcomeA.stale, true);
  assert.equal(outcomeA.recordSaved, true);
  assert.equal(outcomeA.defaultPersisted, false);
  assert.equal(getCurrentAvatarId(), null, "late A must not restore a default pointer over built-in role");
  assert.equal(await getCurrentAvatar(), null);
  assert.equal(display, "psyche");
  assert.equal(selectionOutcomeNotice(outcomeA), null, "no delayed toast pulls user back");
  assert.equal((await getAvatarRaw(recA.avatarId))?.avatarId, recA.avatarId);
});

test("A035 run3: out-of-order completion (A finishes while B still saving) keeps final pointer with B", async () => {
  fresh();
  const recA = photoRecord("local-photo-order-a");
  const recB = photoRecord("local-photo-order-b");
  const gate = createSelectionGate();
  let display = "psyche";
  const releaseA = fakeIdb.holdPut(recA.avatarId);
  const releaseB = fakeIdb.holdPut(recB.avatarId);
  const tA = gate.begin();
  display = recA.avatarId;
  const pendingA = persistAvatarSelection(recA, {
    isCurrent: () => gate.isCurrent(tA), sequence: tA, startedAt: Date.now(),
  });
  await waitUntil(() => fakeIdb.controls.log.some((e) => e.op === "put" && e.key === recA.avatarId), "A put queued");
  const tB = gate.begin();
  display = recB.avatarId;
  const pendingB = persistAvatarSelection(recB, {
    isCurrent: () => gate.isCurrent(tB), sequence: tB, startedAt: Date.now() + 1,
  });
  await waitUntil(() => fakeIdb.controls.log.some((e) => e.op === "put" && e.key === recB.avatarId), "B put queued");

  // A's storage completes first, while B is the current selection and still pending.
  releaseA();
  const outcomeA = await pendingA;
  assert.equal(outcomeA.kind, "stale-skipped");
  assert.equal(outcomeA.stale, true);
  assert.equal(getCurrentAvatarId(), null, "stale A cannot write pointer even before B commits");
  assert.equal(display, recB.avatarId, "display remains B");
  assert.equal(gate.current(), tB);

  releaseB();
  const outcomeB = await pendingB;
  assert.equal(outcomeB.kind, "saved-default");
  assert.equal(outcomeB.defaultPersisted, true);
  assert.equal(outcomeB.pointer, recB.avatarId);
  assert.equal(getCurrentAvatarId(), recB.avatarId, "final pointer matches latest operation B");
  assert.equal((await getCurrentAvatar())?.avatarId, recB.avatarId);
  assert.equal(display, recB.avatarId);
  assert.deepEqual([outcomeA.sequence, outcomeB.sequence], [1, 2]);
});
