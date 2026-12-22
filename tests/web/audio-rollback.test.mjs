import assert from "node:assert/strict";
import { test } from "node:test";
import { startCapture } from "../../web/audio/index.js";

function makeTrack() {
  return {
    readyState: "live",
    stops: 0,
    stop() { this.stops += 1; this.readyState = "ended"; },
  };
}

function installAudio({ resumeError = null, moduleError = null, nodeError = null } = {}) {
  let attempts = 0;
  const state = { contexts: [], tracks: [], sourcesDisconnected: 0, nodesDisconnected: 0 };
  class FakeNode {
    constructor() {
      attempts += 1;
      if (nodeError && attempts === 1) throw nodeError;
      this.port = { onmessage: null };
      this.connected = 0;
    }
    connect() { this.connected += 1; }
    disconnect() { state.nodesDisconnected += 1; }
  }
  class FakeSource {
    connect() {}
    disconnect() { state.sourcesDisconnected += 1; }
  }
  class FakeCtx {
    constructor() {
      this.state = "suspended";
      this.closed = false;
      this.resumeCalls = 0;
      this.closeCalls = 0;
      this.audioWorklet = {
        addModule: async () => {
          if (moduleError && state.contexts.length === 1) throw moduleError;
        },
      };
      state.contexts.push(this);
    }
    async resume() {
      this.resumeCalls += 1;
      if (resumeError && state.contexts.length === 1) throw resumeError;
      this.state = "running";
    }
    createMediaStreamSource() { return new FakeSource(); }
    async close() { this.closeCalls += 1; this.closed = true; }
  }
  globalThis.window = globalThis;
  globalThis.AudioContext = FakeCtx;
  globalThis.AudioWorkletNode = FakeNode;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia() {
          const track = makeTrack();
          state.tracks.push(track);
          return { getTracks: () => [track] };
        },
      },
    },
  });
  return state;
}

test("resume failure after getUserMedia stops tracks and closes AudioContext", async () => {
  const state = installAudio({ resumeError: new Error("resume denied") });
  await assert.rejects(
    startCapture({ onAudio() {}, onInterrupt() {}, getActiveTurn() { return null; } }),
    /resume denied/,
  );
  assert.equal(state.tracks.length, 1);
  assert.equal(state.tracks[0].stops, 1);
  assert.equal(state.contexts[0].closeCalls, 1);
  assert.equal(state.contexts[0].closed, true);
});

test("addModule failure stops tracks, closes context, and a second attempt succeeds", async () => {
  const state = installAudio({ moduleError: new Error("worklet 404") });
  await assert.rejects(
    startCapture({ onAudio() {}, onInterrupt() {}, getActiveTurn() { return null; } }),
    /worklet 404/,
  );
  assert.equal(state.tracks[0].stops, 1);
  assert.equal(state.contexts[0].closeCalls, 1);
  // Retry: no leaked ownership from the failed attempt; stopCapture releases all.
  const stop = await startCapture({ onAudio() {}, onInterrupt() {}, getActiveTurn() { return null; } });
  assert.equal(typeof stop, "function");
  assert.equal(state.tracks[1].readyState, "live");
  assert.equal(state.contexts[1].closeCalls, 0);
  await stop();
  assert.equal(state.tracks[1].stops, 1);
  assert.equal(state.contexts[1].closeCalls, 1);
  assert.equal(state.sourcesDisconnected, 2);
  assert.ok(state.nodesDisconnected >= 1);
});

test("node construction failure rolls back tracks and context", async () => {
  const state = installAudio({ nodeError: new Error("AudioWorkletNode failed") });
  await assert.rejects(
    startCapture({ onAudio() {}, onInterrupt() {}, getActiveTurn() { return null; } }),
    /AudioWorkletNode failed/,
  );
  assert.equal(state.tracks[0].stops, 1);
  assert.equal(state.contexts[0].closeCalls, 1);
  assert.equal(state.sourcesDisconnected, 1);
});
