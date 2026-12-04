import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("关镜会推进撤回时间，重开后旧回调不进入传输或面板", async () => {
  // Browser HTML serves the shared clock at an absolute HTTP path. Give the
  // module a deterministic page clock in this Node test.
  const source = await readFile(new URL("../web/avatar-preview/devices.mjs", import.meta.url), "utf8");
  const instrumented = source.replace(
    'import { nowMs } from "/wanghao/web/audio/clock.js";',
    "const nowMs = () => globalThis.deviceTestNow;",
  );
  const { bindDevices } = await import("data:text/javascript," + encodeURIComponent(instrumented));
  const elements = new Map();
  globalThis.document = {
    querySelector(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          async play() {},
          dispatchEvent() {},
          addEventListener(name, handler) { this[name] = handler; },
        });
      }
      return elements.get(id);
    },
  };
  const track = { stop() {}, addEventListener() {} };
  const getUserMedia = async () => ({ getTracks: () => [track], getVideoTracks: () => [track] });
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia } } });
  globalThis.deviceTestNow = 10;
  const emitted = [], shown = [], callbacks = [];
  const devices = bindDevices(
    { features: { asr: false, vision: true, vision_revision: 2 } },
    { emit(type, frame) { emitted.push({ type, ...frame }); return true; } },
    {
      async startVision(_video, receive, isCurrent, receiveState) {
        callbacks.push({ receive, isCurrent, receiveState });
        return () => {};
      },
      onVisionObservation: (entry) => shown.push(entry),
    },
  );
  const camera = elements.get("#camera");
  devices.ready();
  camera.checked = true;
  await camera.change();
  const previous = callbacks[0];
  previous.receive({ t_ms: 30, event: "unavailable", quality: "unavailable", confidence: 0 });

  globalThis.deviceTestNow = 50;
  camera.checked = false;
  await camera.change();
  assert.equal(emitted.at(-1).t_ms, 50, "关闭必须覆盖之前的无脸时间");
  camera.checked = true;
  await camera.change();
  assert.equal(previous.isCurrent(), false);
  const result = {
    t_ms: 69.8, event: "model_result", quality: "good", confidence: 0.4999,
    classification_status: "unknown", model_version: "test",
    labels: [{ label_id: "sadness", score: 0.4999 }],
  };
  previous.receive(result);
  const state = { t_ms: 71, event: "affect_state", quality: "good", confidence: 0.6,
    affect: { valence: 0.4, arousal: 0.5, confidence: 0.6, source: "blendshape-au-v2" } };
  previous.receiveState(state);
  assert.equal(emitted.length, 2);
  assert.equal(shown.length, 1);

  callbacks[1].receive(result);
  assert.equal(emitted.at(-1).t_ms, 70);
  assert.equal(emitted.at(-1).labels[0].score, 0.4999);
  assert.equal(emitted.at(-1).classification_status, "unknown");
  assert.equal(shown.length, 2);
  callbacks[1].receiveState(state);
  assert.deepEqual(emitted.at(-1), { type: "vision.event", ...state, seq: 3 });
  assert.equal(shown.length, 2);
  devices.dispose();
});
