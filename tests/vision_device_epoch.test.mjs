import assert from "node:assert/strict";
import test from "node:test";
import { bindDevices } from "../web/avatar-preview/devices.mjs";

test("关镜会推进撤回时间，重开后旧回调不进入传输或面板", async () => {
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
  let now = 10;
  const emitted = [], shown = [], callbacks = [];
  const devices = bindDevices(
    { features: { asr: false, vision: true } },
    { emit(type, frame) { emitted.push({ type, ...frame }); return true; } },
    {
      async startVision(_video, receive, isCurrent) {
        callbacks.push({ receive, isCurrent });
        return () => {};
      },
      onVisionObservation: (entry) => shown.push(entry),
      nowMs: () => now,
    },
  );
  const camera = elements.get("#camera");
  devices.ready();
  camera.checked = true;
  await camera.change();
  const previous = callbacks[0];
  previous.receive({ t_ms: 30, event: "unavailable", quality: "unavailable", confidence: 0 });

  now = 50;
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
  assert.equal(emitted.length, 2);
  assert.equal(shown.length, 1);

  callbacks[1].receive(result);
  assert.equal(emitted.at(-1).t_ms, 70);
  assert.equal(emitted.at(-1).labels[0].score, 0.4999);
  assert.equal(emitted.at(-1).classification_status, "unknown");
  assert.equal(shown.length, 2);
  devices.dispose();
});
