// Shared deterministic harness for B008 vision regression tests.
// It runs the REAL startVision (main ESM or generated classic Worker bundle)
// behind the REAL bindDevices state machine. Only MediaPipe inference, the
// camera track and requestAnimationFrame are deterministic test fixtures.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";

import { startVision } from "../vision/runtime/index.js";
import { bindDevices } from "../web/avatar-preview/devices.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
export const workerBundle = readFileSync(join(root, "vision/runtime/worker.classic.js"), "utf8");

export function makeFace(overrides = {}) {
  const face = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5 }));
  const points = {
    1: [0.5, 0.55], 10: [0.5, 0.3], 152: [0.5, 0.78],
    33: [0.38, 0.45], 133: [0.46, 0.45], 362: [0.54, 0.45], 263: [0.62, 0.45],
    468: [0.42, 0.45], 473: [0.58, 0.45],
  };
  for (const [index, [x, y]] of Object.entries(points)) face[Number(index)] = { x, y };
  for (const [index, value] of Object.entries(overrides)) {
    face[Number(index)] = Array.isArray(value) ? { x: value[0], y: value[1] } : value;
  }
  return face;
}

export function makeBlendshapes(values) {
  if (!values) return [];
  return [{ categories: Object.entries(values).map(([categoryName, score]) => ({ categoryName, score })) }];
}

export function makeResult(face, values, noBlendshapes = false) {
  if (!face) return { faceLandmarks: [], faceBlendshapes: noBlendshapes ? null : [] };
  return { faceLandmarks: [face.map((p) => ({ ...p }))], faceBlendshapes: makeBlendshapes(values) };
}

class FakeElement extends EventTarget {
  constructor() {
    super();
    this.hidden = false;
    this.checked = false;
    this.textContent = "";
    this.srcObject = null;
    this.readyState = 4;
    this.videoWidth = 320;
    this.videoHeight = 240;
  }
  async play() { this.readyState = 4; return true; }
}

let moduleSeq = 0;

export function installEnv() {
  const elements = new Map();
  const rafQueue = new Map();
  let rafSeq = 0;
  const tracks = [];
  const state = {
    now: 0,
    brightness: 130,
    face: makeFace(),
    values: { jawOpen: 0.01 },
    noBlendshapes: false,
    resultAt: null,
  };

  function probeContext() {
    return {
      drawImage() {},
      getImageData(_x, _y, w, h) {
        const data = new Uint8ClampedArray(w * h * 4);
        const v = Math.max(0, Math.min(255, Math.round(state.brightness)));
        for (let i = 0; i < data.length; i += 4) {
          data[i] = v; data[i + 1] = v; data[i + 2] = v; data[i + 3] = 255;
        }
        return { data };
      },
    };
  }

  const fakeDocument = {
    querySelector(selector) {
      if (!elements.has(selector)) elements.set(selector, new FakeElement());
      return elements.get(selector);
    },
    createElement(tag) {
      if (tag !== "canvas") return new FakeElement();
      return {
        width: 0, height: 0,
        getContext: () => probeContext(),
      };
    },
  };

  const original = {
    document: globalThis.document,
    navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
    VideoFrame: globalThis.VideoFrame,
    CustomEvent: globalThis.CustomEvent,
    isSecureContext: Object.getOwnPropertyDescriptor(globalThis, "isSecureContext"),
    Worker: globalThis.Worker,
  };

  globalThis.document = fakeDocument;
  if (typeof globalThis.CustomEvent !== "function") {
    globalThis.CustomEvent = class CustomEvent extends Event {
      constructor(type, init = {}) { super(type); this.detail = init.detail; }
    };
  }
  Object.defineProperty(globalThis, "isSecureContext", { configurable: true, value: true });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          const track = new EventTarget();
          track.readyState = "live";
          track.stop = function stop() { this.readyState = "ended"; };
          tracks.push(track);
          return { getTracks: () => [track], getVideoTracks: () => [track] };
        },
      },
    },
  });
  globalThis.requestAnimationFrame = (callback) => {
    const id = ++rafSeq;
    rafQueue.set(id, callback);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
  globalThis.VideoFrame = class VideoFrame { constructor() {} close() {} };

  function restore() {
    if (original.document === undefined) delete globalThis.document; else globalThis.document = original.document;
    if (original.navigator === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", original.navigator);
    globalThis.requestAnimationFrame = original.requestAnimationFrame;
    globalThis.cancelAnimationFrame = original.cancelAnimationFrame;
    globalThis.VideoFrame = original.VideoFrame;
    globalThis.CustomEvent = original.CustomEvent;
    if (original.Worker === undefined) delete globalThis.Worker;
    else globalThis.Worker = original.Worker;
    if (original.isSecureContext === undefined) delete globalThis.isSecureContext;
    else Object.defineProperty(globalThis, "isSecureContext", original.isSecureContext);
    delete globalThis.__psycheTestModules;
  }

  function currentResult(t) {
    if (state.resultAt) return state.resultAt(t);
    return makeResult(state.face, state.values, state.noBlendshapes);
  }

  function createModule() {
    const id = "m" + (++moduleSeq);
    globalThis.__psycheTestModules ??= {};
    globalThis.__psycheTestModules[id] = {
      FilesetResolver: { forVisionTasks: async () => ({}) },
      FaceLandmarker: {
        createFromOptions: async () => ({
          detectForVideo: (_source, tMs) => currentResult(tMs),
          close() {},
        }),
      },
    };
    const src = `const m = globalThis.__psycheTestModules[${JSON.stringify(id)}];\n` +
      "export const FilesetResolver = m.FilesetResolver;\n" +
      "export const FaceLandmarker = m.FaceLandmarker;\n";
    return "data:text/javascript;charset=utf-8," + encodeURIComponent(src);
  }

  const workerCounters = { created: 0, terminated: 0, errors: [], urls: [], instances: [] };

  class FakeWorker extends EventTarget {
    constructor(url) {
      super();
      workerCounters.created += 1;
      workerCounters.urls.push(String(url));
      workerCounters.instances.push(this);
      this.closed = false;
      this.terminated = false;
      const self = {
        Vision: {
          FilesetResolver: { forVisionTasks: async () => ({}) },
          FaceLandmarker: {
            createFromOptions: async () => ({
              detectForVideo: (_source, tMs) => currentResult(tMs),
              close() {},
            }),
          },
        },
        importScripts: () => {},
        close: () => { this.closed = true; },
        postMessage: (data) => this._deliver(data),
      };
      this.self = self;
      const context = {
        self,
        performance,
        console,
        OffscreenCanvas: class OffscreenCanvas {
          constructor(width, height) { this.width = width; this.height = height; }
          getContext() { return probeContext(); }
        },
        Uint8ClampedArray, Float32Array, ArrayBuffer, Math, JSON, Number, String, Object, Array,
        Map, Set, Promise, Error, TypeError, Date, isFinite, isNaN, parseFloat, parseInt,
      };
      runInNewContext(workerBundle, context, { filename: "worker.classic.js" });
    }
    _deliver(data) {
      const event = new Event("message");
      Object.defineProperty(event, "data", { value: data });
      this.dispatchEvent(event);
    }
    postMessage(data) { this.self.onmessage({ data }); }
    terminate() {
      this.terminated = true;
      workerCounters.terminated += 1;
    }
  }
  globalThis.Worker = FakeWorker;

  async function runRaf() {
    const callbacks = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, callback] of callbacks) {
      const value = callback(performance.now());
      if (value && typeof value.then === "function") await value;
    }
    await Promise.resolve();
    await Promise.resolve();
  }

  return {
    state,
    elements,
    tracks,
    workerCounters,
    createModule,
    runRaf,
    restore,
    fakeDocument,
  };
}

export function createDeviceRunner(env, {
  mode = "worker",
  visionOptions = {},
  bootstrap = { features: { asr: false, vision: true, vision_revision: 2 } },
} = {}) {
  const sent = [];
  const observations = [];
  const states = [];
  const debugs = [];
  const starts = [];
  const calEvents = [];
  const staleEvents = [];
  const errors = [];
  const cameraStates = [];
  const session = {
    emit(type, frame) { sent.push({ type, ...frame }); return true; },
    interrupt() {},
    getActiveTurn() { return null; },
  };
  const camera = env.elements.get("#camera") || env.fakeDocument.querySelector("#camera");
  const video = env.fakeDocument.querySelector("#observation-video");

  const devices = bindDevices(bootstrap, session, {
    nowMs: () => env.state.now,
    videoTimeoutMs: 100,
    onCameraState: (state, message) => cameraStates.push([state, message || ""]),
    onVisionObservation: (entry) => observations.push(entry),
    startVision(videoElement, observe, isCurrent, reportState, control = {}) {
      const models = "/vision/runtime/models";
      starts.push({
        epoch: control?.cameraEpoch,
        signal: control?.signal,
        observe,
        isCurrent,
        reportState,
        videoElement,
      });
      return startVision(videoElement, observe, {
        now: () => env.state.now,
        useWorker: mode === "worker",
        moduleUrl: env.createModule(),
        wasmRoot: "fake://wasm",
        modelUrl: "fake://model",
        umdUrlLocal: models + "/vendor/vision_bundle.js",
        // Node tests inject a data: ESM module instead of real local files;
        // localOnly-mode validation is covered by its own dedicated tests.
        localOnly: false,
        umdUrlRemote: null,
        signal: control?.signal,
        ...visionOptions,
        onError: (message) => errors.push(String(message)),
        onCalibration: (result) => calEvents.push({ t: env.state.now, result }),
        onCalibrationStale: (reasons) => staleEvents.push({ t: env.state.now, reasons }),
        onDebug(snapshot, observation) {
          debugs.push({ ...snapshot, observation: observation ?? null, at: env.state.now });
          visionOptions.onDebug?.(snapshot, observation);
        },
        onEmotion(state) {
          if (!isCurrent()) return;
          states.push({ ...state, at: env.state.now });
          reportState(state);
        },
      }, { signal: control?.signal, cameraEpoch: control?.cameraEpoch });
    },
  });

  async function enable() {
    camera.checked = true;
    camera.dispatchEvent(new Event("change"));
    // wait for startVision/Worker ready (microtasks) and track acquisition
    for (let i = 0; i < 50; i += 1) {
      await Promise.resolve();
      await new Promise((resolve) => setImmediate(resolve));
      if (devices.cameraState() === "on" || devices.cameraState() === "error") break;
    }
  }

  async function feed(t, { values = { jawOpen: 0.01 }, face = env.state.face, light = 130, noBlendshapes = false } = {}) {
    env.state.now = t;
    env.state.values = values;
    env.state.brightness = light;
    env.state.face = face;
    env.state.noBlendshapes = noBlendshapes;
    await env.runRaf();
  }

  return {
    devices, camera, video, sent, observations, states, debugs, starts, calEvents, staleEvents,
    errors, cameraStates, enable, feed,
    dispose() { try { devices.dispose(); } catch {} },
  };
}
