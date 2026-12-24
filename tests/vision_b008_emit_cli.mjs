// Emit the real frontend vision.event frames for one B008 scenario so the
// Python integration test can feed them into the real WebSocket transport.
// Uses the same deterministic harness as the Node regression tests: real
// startVision (main/Worker) + real bindDevices; only inference/camera are fake.
//
// Usage: node tests/vision_b008_emit_cli.mjs <scenario> <main|worker>
//   scenarios: calibration | smile-low | smile-noface
import { installEnv, createDeviceRunner } from "./vision_b008_harness.mjs";

const [scenario, mode = "worker"] = process.argv.slice(2);
if (!["calibration", "smile-low", "smile-noface"].includes(scenario)) {
  throw new Error("unknown scenario: " + scenario);
}
const HOT = { jawOpen: 0.95, eyeWideLeft: 0.9, eyeWideRight: 0.9 };
const REST = { jawOpen: 0.01 };
const SMILE = { jawOpen: 0.01, mouthSmileLeft: 0.9, mouthSmileRight: 0.9 };

const env = installEnv();
try {
  const runner = createDeviceRunner(env, { mode });
  await runner.enable();
  if (runner.cameraStates.length === 0 || !["on", "requesting"].includes(runner.devices.cameraState())) {
    throw new Error("camera did not start: " + JSON.stringify({
      state: runner.devices.cameraState(), errors: runner.errors, cameraStates: runner.cameraStates,
    }));
  }
  if (scenario === "calibration") {
    for (let t = 0; t <= 1500; t += 100) await runner.feed(t, { values: HOT });
  } else {
    for (let t = 0; t <= 1600; t += 100) await runner.feed(t, { values: REST });
    for (let t = 1700; t <= 1900; t += 100) await runner.feed(t, { values: SMILE });
    if (scenario === "smile-low") {
      for (let t = 2000; t <= 2300; t += 100) {
        await runner.feed(t, { values: SMILE, light: 10 });
      }
    } else {
      for (let t = 2000, i = 0; t <= 4000; t += 100, i += 1) {
        await runner.feed(t, { face: null, values: null, noBlendshapes: i % 2 === 1 });
      }
    }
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
    errors: runner.errors,
    cameraStates: runner.cameraStates,
    calibrationAt: runner.calEvents.map((item) => item.t),
    sentCount: runner.sent.length,
  };
  console.log(JSON.stringify(output));
} finally {
  env.restore();
}
