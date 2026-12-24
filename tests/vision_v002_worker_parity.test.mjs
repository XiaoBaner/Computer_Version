// V002: source ESM (main thread) and the generated classic Worker must agree
// field-by-field on the same synthetic 100-frame sequence.  Before the fix,
// affect.js's clamp(low, high, value) overwrote signals.js's clamp(value, low,
// high) in the concatenated bundle, saturating worker gazeX/pitch to -1 and
// losing nods.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { installEnv, createDeviceRunner, makeFace } from "./vision_b008_harness.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const REST = { jawOpen: 0.01 };
const EYES = { eyeLookOutLeft: 0.4, eyeLookInLeft: 0.4 };
const SMILE = { ...REST, ...EYES, mouthSmileLeft: 0.9, mouthSmileRight: 0.9 };
const NOD_Y = [0.55, 0.59, 0.55, 0.59, 0.55];

function frameSpec(t) {
  const index = t / 100;
  if (index < 16) return { face: makeFace(), values: { ...REST, ...EYES }, light: 130 };
  if (index < 21) {
    return { face: makeFace({ 1: [0.5, NOD_Y[index - 16]] }), values: { ...REST, ...EYES }, light: 130 };
  }
  if (index < 34) return { face: makeFace(), values: { ...REST, ...EYES }, light: 130 };
  if (index < 41) return { face: makeFace(), values: SMILE, light: 130 };
  if (index < 44) return { face: makeFace(), values: { ...REST, ...EYES }, light: 130 };
  if (index < 48) return { face: makeFace(), values: { ...REST, ...EYES }, light: 10 };
  if (index < 56) return { face: makeFace(), values: { ...REST, ...EYES }, light: 130 };
  if (index < 74) return { face: null, values: null, light: 130 };
  return { face: makeFace(), values: { ...REST, ...EYES }, light: 130 };
}

async function capture(mode) {
  const env = installEnv();
  try {
    const r = createDeviceRunner(env, { mode });
    await r.enable();
    assert.equal(r.devices.cameraState(), "on");
    for (let t = 0; t <= 9900; t += 100) {
      const spec = frameSpec(t);
      await r.feed(t, spec);
    }
    return {
      states: r.states.map((s) => ({ ...s })),
      events: r.sent.map((e) => ({ ...e })),
      calibrated: r.calEvents.map((c) => c.t),
      errors: r.errors.slice(),
      workers: { ...env.workerCounters, instances: env.workerCounters.instances.length },
    };
  } finally {
    env.restore();
  }
}

function assertClose(actual, expected, path) {
  if (typeof expected === "number") {
    assert.ok(Number.isFinite(actual), `${path}: expected finite number, got ${actual}`);
    assert.ok(Math.abs(actual - expected) <= 1e-6, `${path}: ${actual} vs ${expected}`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: expected array`);
    assert.equal(actual.length, expected.length, `${path}: array length ${actual.length} vs ${expected.length}`);
    expected.forEach((item, i) => assertClose(actual[i], item, `${path}[${i}]`));
    return;
  }
  if (expected && typeof expected === "object") {
    assert.ok(actual && typeof actual === "object", `${path}: expected object`);
    const expectedKeys = Object.keys(expected).filter((k) => k !== "at").sort();
    const actualKeys = Object.keys(actual).filter((k) => k !== "at").sort();
    assert.deepEqual(actualKeys, expectedKeys, `${path}: key set`);
    for (const key of expectedKeys) assertClose(actual[key], expected[key], `${path}.${key}`);
    return;
  }
  assert.equal(actual, expected, `${path}: ${actual} vs ${expected}`);
}

test("V002: build artifact is fresh and 10 parity runs match field-by-field", async () => {
  const node = process.execPath;
  const buildOut = execFileSync(node, ["vision/tools/build_worker.mjs", "--check"], { cwd: root, encoding: "utf8" });
  assert.match(buildOut, /一致/);
  const bundleHash = createHash("sha256")
    .update(readFileSync(join(root, "vision/runtime/worker.classic.js")))
    .digest("hex");
  const versionSource = readFileSync(join(root, "vision/runtime/worker.version.js"), "utf8");
  assert.match(versionSource, /export const WORKER_VERSION = "[0-9a-f]{10}"/);
  assert.ok(bundleHash.length === 64);

  let main;
  for (let run = 0; run < 10; run += 1) {
    const worker = await capture("worker");
    if (!main) main = await capture("main");
    assert.deepEqual(worker.errors, [], `run ${run}: no worker errors`);
    assert.deepEqual(main.errors, [], `run ${run}: no main errors`);
    assert.deepEqual(worker.calibrated, [1500], `run ${run}: worker calibrated at 1500`);
    assert.deepEqual(main.calibrated, [1500], `run ${run}: main calibrated at 1500`);
    assert.equal(worker.workers.created, 1, `run ${run}: one real generated Worker used`);

    assert.deepEqual(worker.states.map((s) => s.t_ms), main.states.map((s) => s.t_ms),
      `run ${run}: state timestamp order`);
    assert.ok(main.states.length > 20, `run ${run}: enough states captured (${main.states.length})`);
    assert.equal(worker.events.length, main.events.length, `run ${run}: event count`);
    for (let i = 0; i < main.states.length; i += 1) {
      assertClose(worker.states[i], main.states[i], `run ${run} state[${i}] t=${main.states[i].t_ms}`);
    }
    for (let i = 0; i < main.events.length; i += 1) {
      assertClose(worker.events[i], main.events[i], `run ${run} event[${i}] t=${main.events[i].t_ms}`);
    }

    // Explicit anchor checks from the case, independent of parity.
    const mainAnchor = main.states.find((s) => s.t_ms === 1600);
    const workerAnchor = worker.states.find((s) => s.t_ms === 1600);
    assert.ok(mainAnchor?.gaze && workerAnchor?.gaze, `run ${run}: anchor t=1600 has gaze`);
    assert.ok(Math.abs(mainAnchor.gaze.gazeX) <= 0.01, `run ${run}: main gazeX ${mainAnchor.gaze.gazeX}`);
    assert.ok(Math.abs(workerAnchor.gaze.gazeX) <= 0.01, `run ${run}: worker gazeX ${workerAnchor.gaze.gazeX}`);
    assert.equal(mainAnchor.gaze.on_screen, true);
    assert.equal(workerAnchor.gaze.on_screen, true);
    assert.ok(Math.abs(mainAnchor.head.pitch - (-0.394)) <= 0.01, `run ${run}: main pitch ${mainAnchor.head.pitch}`);
    assert.ok(Math.abs(workerAnchor.head.pitch - (-0.394)) <= 0.01, `run ${run}: worker pitch ${workerAnchor.head.pitch}`);
    // Gesture events are emitted as a completed swing (state:"end" with
    // start_ms/end_ms carrying the duration); one nod means exactly one event.
    const countKind = (states, kind) => states.flatMap((s) => s.events ?? [])
      .filter((e) => e.kind === kind).length;
    assert.equal(countKind(main.states, "nod"), 1, `run ${run}: main nod count`);
    assert.equal(countKind(worker.states, "nod"), 1, `run ${run}: worker nod count`);
  }
  console.log(JSON.stringify({ worker_bundle_sha256: bundleHash, version: versionSource.match(/"([0-9a-f]{10})"/)?.[1] }));
});
