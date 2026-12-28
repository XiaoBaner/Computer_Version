import assert from "node:assert/strict";
import { test } from "node:test";
import { createConnection } from "../../web/avatar-preview/connection.mjs";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import { resolveRefreshedVoice, voiceServiceIssue } from "../../web/avatar-preview/v4/voice-role.mjs";

const ids = ["B", "01", "13", "ao", "lin"];
function manifest(available = ids) {
  return {
    v: 1, session_id: "S", ws_path: "/ws/session", scene_id: "default",
    features: { tts: !!available.length }, voice: available[0] || null,
    voices: available.map(id => ({ id })), role_voices: { custom: available },
  };
}

test("an outage clears audio, restores the same saved voice and never enables playback on its own", async (t) => {
  const originals = { WebSocket: globalThis.WebSocket, location: globalThis.location, fetch: globalThis.fetch };
  const sent = [], pages = [];
  let data = manifest([]), socket, session, enables = 0;
  globalThis.WebSocket = class extends EventTarget {
    static OPEN = 1;
    constructor() { super(); socket = this; this.readyState = 1; }
    send(raw) { sent.push(JSON.parse(raw)); }
    close() {}
  };
  globalThis.location = new URL("http://localhost/user");
  globalThis.fetch = async (_, options) => {
    pages.push(options.headers["X-Page-ID"]);
    return { ok: true, json: async () => data };
  };
  const conn = createConnection({
    catalog: { types: { scene: { enum: ["default"] } } }, onStatus() {},
    mount(bootstrap, send) {
      session = mount(bootstrap, send, {
        sceneContext: () => ({ role: "custom" }),
        createPlayer: () => ({ enable() { enables++; }, dispose() {} }),
      });
      return session;
    },
  });
  t.after(() => { conn.dispose(); Object.assign(globalThis, originals); });
  await conn.open();
  socket.dispatchEvent(new Event("open"));
  assert.equal(await session.setVoice(true), false);
  data = { ...manifest(), session_id: "OTHER" };
  assert.equal(await conn.refreshBootstrap(), null);
  assert.equal(await session.setVoice(true), false);
  data = manifest();
  const [fresh, second] = await Promise.all([conn.refreshBootstrap(), conn.refreshBootstrap()]);
  assert.equal(fresh, second);
  assert.equal(pages.length, 3);
  assert.equal(new Set(pages).size, 1);
  const restored = resolveRefreshedVoice({ data: fresh, roleId: "custom", group: "all", savedVoice: "ao" });
  assert.deepEqual(restored, { voiceId: "ao", speechOn: false, staleVoice: null });
  session.syncVoiceState({ voiceId: restored.voiceId, audioOutput: restored.speechOn });
  assert.equal(enables, 0);
  assert.equal(sent.length, 1);
  assert.equal(await session.setVoice(true), true);
  assert.equal(enables, 1);
  assert.equal(sent.at(-1).voice, "ao");
  assert.equal(sent.at(-1).role, "custom");
  data = manifest([]);
  await conn.refreshBootstrap();
  assert.equal(sent.at(-1).audio_output, false);
  assert.equal("voice" in sent.at(-1), false);
  assert.equal(await session.setVoice(true), false);
  data = manifest();
  await conn.refreshBootstrap();
  session.setVoiceId("lin");
  assert.equal(sent.at(-1).voice, "lin");
  assert.equal(sent.at(-1).audio_output, false);
  assert.equal(await session.setVoice(true), true);
});

test("a missing role voice stays unselected; a recovered default does not change a user's choice", () => {
  const state = { roleId: "custom", group: "all", currentVoice: "ao", speechOn: true };
  const loss = resolveRefreshedVoice({ ...state, data: manifest(["B", "lin"]) });
  assert.deepEqual(loss, { voiceId: null, staleVoice: "ao", speechOn: false });
  const back = resolveRefreshedVoice({ roleId: "custom", group: "all", data: manifest(), ...loss });
  assert.deepEqual(back, { voiceId: "ao", staleVoice: null, speechOn: false });
  const female = resolveRefreshedVoice({ ...state, roleId: "psyche", group: "female", data: manifest() });
  assert.equal(female.voiceId, null);
  assert.equal(female.speechOn, false);
  const rejected = resolveRefreshedVoice({ data: manifest(), rejected: true, roleId: "custom", group: "all" });
  assert.equal(rejected.voiceId, null);
  const explicitlyChanged = resolveRefreshedVoice({ ...state, currentVoice: "lin", savedVoice: "ao", data: manifest() });
  assert.equal(explicitlyChanged.voiceId, "lin");
  assert.equal(explicitlyChanged.speechOn, true);
});

test("a pending browser enable cannot re-enable a withdrawn voice", async (t) => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const frames = [];
  const session = mount(manifest(), message => frames.push(message), {
    createPlayer: () => ({ enable: () => pending, dispose() {} }),
  });
  t.after(() => session.dispose());
  session.ready();
  const enabling = session.setVoice(true);
  session.refreshTts(manifest([]));
  release();
  assert.equal(await enabling, false);
  assert.equal(frames.some(frame => frame.audio_output), false);
});

test("billing and probe errors are distinct and never include raw cloud messages", () => {
  const billing = { reason: "cloud_billing_restricted", message: "private" };
  assert.match(voiceServiceIssue(billing), /计费/);
  assert.doesNotMatch(voiceServiceIssue(billing), /private/);
  assert.match(voiceServiceIssue({ reason: "cloud_voice_unavailable" }), /音色/);
  assert.match(voiceServiceIssue({ reason: "cloud_probe_failed" }), /合成测试/);
  assert.equal(voiceServiceIssue({ ...billing, ready: true }), "");
  assert.equal(voiceServiceIssue({ reason: "private" }), "");
});
