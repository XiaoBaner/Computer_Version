import assert from "node:assert/strict";
import test from "node:test";
import { bindDevices } from "../web/avatar-preview/devices.mjs";

async function verifyCameraEpoch(visionRevision) {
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
  const getUserMedia = async () => {
    const track = { readyState: "live", stop() { this.readyState = "ended"; }, addEventListener() {} };
    return { getTracks: () => [track], getVideoTracks: () => [track] };
  };
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getUserMedia } } });
  let now = 10;
  const emitted = [], shown = [], callbacks = [];
  const devices = bindDevices(
    { features: { asr: false, vision: true, vision_revision: visionRevision } },
    { emit(type, frame) { emitted.push({ type, ...frame }); return true; } },
    {
      async startVision(_video, receive, isCurrent, receiveState) {
        callbacks.push({ receive, isCurrent, receiveState });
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
    regions: { eye: { mean: 0.2, peak: 0.3 } },
  };
  const state = { t_ms: 71.2, quality: "good",
    affect: { valence: 0.4, arousal: 0.5, confidence: 0.6, source: "blendshape-au-v2" },
    values: { private: 1 } };
  previous.receive(result);
  previous.receiveState(state);
  assert.equal(emitted.length, 2);
  assert.equal(shown.length, 1);

  callbacks[1].receive(result);
  assert.equal(emitted.at(-1).t_ms, 70);
  assert.equal(emitted.at(-1).labels[0].score, 0.4999);
  assert.equal(emitted.at(-1).classification_status, "unknown");
  assert.deepEqual(emitted.at(-1).regions, visionRevision === 2 ? result.regions : undefined);
  assert.deepEqual(shown.at(-1).regions, result.regions);
  callbacks[1].receiveState({ ...state, quality: "low" });
  assert.equal(emitted.length, 3, "不发送低质量过程量");
  callbacks[1].receiveState(state);
  if (visionRevision === 2) {
    assert.deepEqual(emitted.at(-1), { type: "vision.event", event: "affect_state",
      t_ms: 71, quality: "good", affect: state.affect, confidence: 0.6, seq: 3 });
  } else {
    assert.equal(emitted.length, 3, "旧服务端不接收过程量");
  }
  assert.equal(shown.length, 2);
  devices.dispose();
}

test("旧服务端收到原有视觉字段，关镜后的旧回调被丢弃", () => verifyCameraEpoch(1));
test("新版过程量使用同一序号，关镜后的旧回调被丢弃", () => verifyCameraEpoch(2));
