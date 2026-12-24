import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";

function fakePlayer() {
  return {
    queueAudio() {}, stopTurn() {}, stopSentence() {}, dispose() {},
    setVolume() {}, enable: async () => {},
  };
}

for (const speechOn of [true, false]) {
  for (let run = 0; run < 10; run++) {
    test(`t030 switching to a role without an allowed voice emits one legal ready (speech=${speechOn} run=${run})`, async (t) => {
      const { applyRoleVoiceChoice, roleVoiceList } = await import(
        "../../web/avatar-preview/v4/voice-role.mjs");
      const bootstrap = {
        session_id: "S", features: { tts: true }, scene_id: "default", voice: "B",
        voices: [{ id: "B", name: "小红" }],
        role_voices: { psyche: ["B"], lin: [], he: ["B"] },
      };
      let role = "psyche";
      const sent = [];
      const session = mount(bootstrap, (message) => { sent.push(message); return true; }, {
        streaming: true,
        sceneContext: () => ({ role }),
        createPlayer: fakePlayer,
      });
      t.after(() => session.dispose());
      session.ready();
      const initial = sent.filter((m) => m.type === "session.ready");
      assert.equal(initial.length, 1);
      assert.equal(initial[0].role, "psyche");
      assert.equal(initial[0].voice, "B");
      assert.equal(initial[0].audio_output, false);

      // app.js updates the current role before notifying the live bridge.
      role = "lin";
      assert.equal(roleVoiceList({
        voices: bootstrap.voices, roleVoices: bootstrap.role_voices,
        roleId: "lin", group: "male",
      }).length, 0);
      const notices = [];
      const out = await applyRoleVoiceChoice({
        roleId: "lin", group: "male",
        voices: bootstrap.voices, roleVoices: bootstrap.role_voices,
        currentVoice: "B", speechOn, session,
        notify: (...args) => notices.push(args),
      });
      assert.equal(out.voiceId, null);
      assert.equal(out.audioOutput, false);
      assert.equal(out.speechOn, false);
      assert.equal(out.voiceCount, 0);
      const after = sent.filter((m) => m.type === "session.ready");
      assert.equal(after.length, 2, "role switch must emit exactly one session.ready");
      const frame = after[1];
      assert.equal(frame.role, "lin");
      assert.equal(frame.audio_output, false);
      assert.equal("voice" in frame, false, "voice must be omitted, never old B");
      assert.equal(frame.streaming, true);
      assert.equal(notices.length, 1, "role switch with no voice must notify once");
      assert.equal(notices[0][0], "该角色暂无已部署音色");
      assert.match(notices[0][1], /字幕|音色/);
      assert.equal(sent.some((m) => m.type === "session.ready" && m.voice === "B" && m.role !== "psyche"), false);
    });
  }
}

test("t030 switching to a role with an allowed voice keeps the choice and emits one ready", async (t) => {
  const { applyRoleVoiceChoice } = await import(
    "../../web/avatar-preview/v4/voice-role.mjs");
  const bootstrap = {
    session_id: "S", features: { tts: true }, scene_id: "default", voice: "B",
    voices: [{ id: "B", name: "小红" }, { id: "01", name: "小卡" }],
    role_voices: { psyche: ["B", "01"], lin: [], he: ["B", "01"] },
  };
  let role = "psyche";
  const sent = [];
  const session = mount(bootstrap, (message) => { sent.push(message); return true; }, {
    streaming: true,
    sceneContext: () => ({ role }),
    createPlayer: fakePlayer,
  });
  t.after(() => session.dispose());
  session.ready();
  role = "he";
  const notices = [];
  const out = await applyRoleVoiceChoice({
    roleId: "he", group: "all",
    voices: bootstrap.voices, roleVoices: bootstrap.role_voices,
    currentVoice: "B", speechOn: true, session,
    notify: (...args) => notices.push(args),
  });
  assert.equal(out.voiceId, "B");
  assert.equal(out.audioOutput, true);
  const ready = sent.filter((m) => m.type === "session.ready");
  assert.equal(ready.length, 2);
  assert.equal(ready[1].role, "he");
  assert.equal(ready[1].voice, "B");
  assert.equal(ready[1].audio_output, true);
  assert.equal(notices.length, 0);
});
