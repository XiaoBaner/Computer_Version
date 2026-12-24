// Emit the real frontend vision.event frames for one B009 scenario so the
// Python integration tests can feed them into the real WebSocket transport.
// Uses the same deterministic harness as the Node regression tests: real
// startVision (main/Worker) + real bindDevices; only inference/camera are fake.
//
// Usage: node tests/vision_b009_emit_cli.mjs <scenario> <main|worker>
//   scenarios: low-quality | recalibrate
import { installEnv, createDeviceRunner, makeFace } from "./vision_b008_harness.mjs";

const [scenario, mode = "worker"] = process.argv.slice(2);
if (!["low-quality", "recalibrate"].includes(scenario)) {
  throw new Error("unknown scenario: " + scenario);
}
const HOT = { jawOpen: 0.95, eyeWideLeft: 0.9, eyeWideRight: 0.9 };
const REST = { jawOpen: 0.01 };

const env = installEnv();
try {
  const runner = createDeviceRunner(env, { mode });
  await runner.enable();
  if (runner.cameraStates.length === 0 || !["on", "requesting"].includes(runner.devices.cameraState())) {
    throw new Error("camera did not start: " + JSON.stringify({
      state: runner.devices.cameraState(), errors: runner.errors, cameraStates: runner.cameraStates,
    }));
  }
  if (scenario === "low-quality") {
    // V007: 2300ms good high-arousal expression; 2400..2700 low light + mouth action.
    for (let t = 0; t <= 1500; t += 100) await runner.feed(t, { values: REST, light: 130, face: makeFace() });
    for (let t = 1600; t <= 2200; t += 100) await runner.feed(t, { values: REST, light: 130, face: makeFace() });
    await runner.feed(2300, { values: HOT, light: 130, face: makeFace() });
    for (let t = 2400; t <= 2700; t += 100) await runner.feed(t, { values: HOT, light: 10, face: makeFace() });
  } else {
    // V009: valid baseline and good suggestion; 5 drifting face frames trigger recalibration.
    for (let t = 0; t <= 1500; t += 100) await runner.feed(t, { values: REST, light: 130, face: makeFace() });
    await runner.feed(1600, { values: HOT, light: 130, face: makeFace() });
    for (let t = 1700; t <= 2700; t += 100) await runner.feed(t, { values: HOT, light: 70, face: makeFace() });
  }
  const frames = runner.sent
    .filter((item) => item.type === "vision.event")
    .map(({ type, ...rest }) => rest);
  const output = {
    scenario, mode,
    frames,
    states: runner.states.map((state) => ({
      t_ms: state.t_ms, quality: state.quality,
      events: (state.events || []).map((event) => ({
        kind: event.kind, state: event.state, start_ms: event.start_ms, end_ms: event.end_ms,
      })),
    })),
    debugs: runner.debugs.map((snapshot) => ({
      t_ms: snapshot.t_ms, face: snapshot.face, quality: snapshot.quality,
      calibrating: snapshot.calibrating, stale: snapshot.stale, eligible: snapshot.eligible,
      staleReasons: [...(snapshot.staleReasons || [])], reasons: [...(snapshot.reasons || [])],
      frameSeq: snapshot.frameSeq, cameraEpoch: snapshot.cameraEpoch,
    })),
    errors: runner.errors,
    cameraStates: runner.cameraStates,
    calibrationAt: runner.calEvents.map((item) => item.t),
    staleEvents: runner.staleEvents.map((item) => ({ t: item.t, reasons: [...item.reasons] })),
    sentCount: runner.sent.length,
  };
  console.log(JSON.stringify(output));
} finally {
  env.restore();
}
