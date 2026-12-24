import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import {
  applyRoleVoiceChoice, resolveBootstrapVoice, roleVoiceList,
} from "../../web/avatar-preview/v4/voice-role.mjs";
import {
  MODE_INSTRUCTIONS, modeForInstruction, practiceExitInstruction,
} from "../../web/avatar-preview/v4/modes.mjs";

function fakePlayer() {
  return {
    queueAudio() {}, stopTurn() {}, stopSentence() {}, dispose() {},
    setVolume() {}, enable: async () => {},
  };
}

test("b029 resolveBootstrapVoice prefers a saved voice that is still usable", () => {
  const out = resolveBootstrapVoice({
    roleId: "psyche", group: "female",
    voices: [{ id: "B", name: "小红" }, { id: "01", name: "小卡" }],
    roleVoices: { psyche: ["B", "01"] }, serverDefault: "B", savedVoice: "01",
  });
  assert.equal(out.voiceId, "01");
  assert.equal(out.unavailable, false);
  assert.equal(out.source, "saved");
  assert.equal(out.staleVoice, null);
});

test("b029 resolveBootstrapVoice reports a saved voice missing from the latest manifest", () => {
  for (const [voices, roleVoices, expectedList] of [
    [[{ id: "B", name: "小红" }, { id: "01", name: "小卡" }], { psyche: ["B", "01"] }, ["B", "01"]],
    [[{ id: "B", name: "小红" }], { psyche: ["B"] }, ["B"]],
    [[], { psyche: [] }, []],
  ]) {
    const out = resolveBootstrapVoice({
      roleId: "psyche", group: "female", voices, roleVoices,
      serverDefault: "B", savedVoice: "13",
    });
    assert.equal(out.voiceId, null, "must not silently substitute another voice");
    assert.equal(out.unavailable, true);
    assert.equal(out.source, "stale");
    assert.equal(out.staleVoice, "13");
    assert.deepEqual(out.list.map((entry) => entry[0]), expectedList);
  }
});

test("b029 resolveBootstrapVoice uses server default or first usable voice without a saved preference", () => {
  const voices = [{ id: "B", name: "小红" }, { id: "01", name: "小卡" }];
  const byDefault = resolveBootstrapVoice({
    roleId: "psyche", group: "female", voices, roleVoices: { psyche: ["B", "01"] },
    serverDefault: "01", savedVoice: null,
  });
  assert.deepEqual(byDefault, {
    voiceId: "01", unavailable: false, staleVoice: null, source: "default",
    list: [["B", "小红"], ["01", "小卡"]],
  });
  const fallback = resolveBootstrapVoice({
    roleId: "psyche", group: "female", voices, roleVoices: { psyche: ["B", "01"] },
    serverDefault: "13", savedVoice: undefined,
  });
  assert.equal(fallback.voiceId, "B");
  assert.equal(fallback.source, "default");
  const none = resolveBootstrapVoice({
    roleId: "lin", group: "male", voices, roleVoices: { lin: [] }, serverDefault: "B",
  });
  assert.equal(none.voiceId, null);
  assert.equal(none.unavailable, false);
  assert.equal(none.source, "none");
  assert.equal(roleVoiceList({ voices, roleVoices: { lin: [] }, roleId: "lin", group: "male" }).length, 0);
});

test("b029 applyRoleVoiceChoice with a stale saved voice clears voice with one ready and prompts", async (t) => {
  const bootstrap = {
    session_id: "S", features: { tts: true }, scene_id: "default", voice: "B",
    voices: [{ id: "B", name: "小红" }, { id: "01", name: "小卡" }],
    role_voices: { psyche: ["B", "01"], lin: [], he: ["B", "01"] },
  };
  let role = "psyche";
  const sent = [];
  const session = mount(bootstrap, (message) => { sent.push(message); return true; }, {
    streaming: true, sceneContext: () => ({ role }), createPlayer: fakePlayer,
  });
  t.after(() => session.dispose());
  session.ready();
  const notices = [];
  const out = await applyRoleVoiceChoice({
    roleId: "psyche", group: "female",
    voices: bootstrap.voices, roleVoices: bootstrap.role_voices,
    currentVoice: "B", speechOn: true, session,
    savedVoice: "13",
    notify: (...args) => notices.push(args),
  });
  assert.equal(out.voiceId, null);
  assert.equal(out.audioOutput, false);
  assert.equal(out.speechOn, false);
  assert.equal(out.unavailable, true);
  assert.equal(out.staleVoice, "13");
  assert.deepEqual(out.voices.map((entry) => entry[0]), ["B", "01"]);
  const ready = sent.filter((m) => m.type === "session.ready");
  assert.equal(ready.length, 2, "stale preference role selection emits exactly one ready");
  assert.equal(ready[1].role, "psyche");
  assert.equal(ready[1].audio_output, false);
  assert.equal("voice" in ready[1], false, "missing saved voice 13 is never sent");
  assert.equal(ready[1].streaming, true);
  assert.equal(notices.length, 1);
  assert.equal(notices[0][0], "上次的音色暂不可用");
  assert.match(notices[0][1], /上次选择的音色「13」当前不可用/);
  assert.match(notices[0][1], /仍可继续文字聊天/);
});

test("b029 applyRoleVoiceChoice prefers a valid saved voice over current voice and speech state", async (t) => {
  const bootstrap = {
    session_id: "S", features: { tts: true }, scene_id: "default", voice: "B",
    voices: [{ id: "B", name: "小红" }, { id: "01", name: "小卡" }],
    role_voices: { psyche: ["B", "01"], he: ["B", "01"] },
  };
  let role = "he";
  const sent = [];
  const session = mount(bootstrap, (message) => { sent.push(message); return true; }, {
    streaming: true, sceneContext: () => ({ role }), createPlayer: fakePlayer,
  });
  t.after(() => session.dispose());
  session.ready();
  const notices = [];
  const out = await applyRoleVoiceChoice({
    roleId: "he", group: "all",
    voices: bootstrap.voices, roleVoices: bootstrap.role_voices,
    currentVoice: "B", speechOn: true, session,
    savedVoice: "01",
    notify: (...args) => notices.push(args),
  });
  assert.equal(out.voiceId, "01");
  assert.equal(out.audioOutput, true);
  assert.equal(out.speechOn, true);
  const ready = sent.filter((m) => m.type === "session.ready");
  assert.equal(ready.length, 2);
  assert.equal(ready[1].role, "he");
  assert.equal(ready[1].voice, "01");
  assert.equal(ready[1].audio_output, true);
  assert.equal(notices.length, 0);
});

test("b029 applyRoleVoiceChoice stale saved voice with an active turn also announces next-turn effect", async (t) => {
  const bootstrap = {
    session_id: "S", features: { tts: true }, scene_id: "default", voice: "B",
    voices: [{ id: "B", name: "小红" }],
    role_voices: { lin: [] },
  };
  let role = "lin";
  const sent = [];
  const session = mount(bootstrap, (message) => { sent.push(message); return true; }, {
    streaming: true, sceneContext: () => ({ role }), createPlayer: fakePlayer,
  });
  t.after(() => session.dispose());
  session.ready();
  const notices = [];
  const out = await applyRoleVoiceChoice({
    roleId: "lin", group: "male",
    voices: bootstrap.voices, roleVoices: bootstrap.role_voices,
    currentVoice: null, speechOn: true, session, activeTurn: true,
    savedVoice: "lin",
    notify: (...args) => notices.push(args),
  });
  assert.equal(out.unavailable, true);
  assert.deepEqual(notices.map((entry) => entry[0]), ["下一轮生效", "上次的音色暂不可用"]);
  const ready = sent.filter((m) => m.type === "session.ready");
  assert.equal(ready.length, 2);
  assert.equal("voice" in ready[1], false);
  assert.equal(ready[1].audio_output, false);
});

test("b029 practiceExitInstruction only clears practice for explicit exit phrases", () => {
  for (const text of [
    "不练了，聊周末吧", "先不练了，聊周末", "不想练了", "别再练了",
    "停止练习", "退出练习", "那先不练了，聊聊天。",
  ]) {
    assert.equal(practiceExitInstruction(text, "rehearse"), true, text);
  }
  for (const mode of [null, undefined, "listen", "organize"]) {
    assert.equal(practiceExitInstruction("不练了，聊周末吧", mode), false, "mode " + mode);
  }
  for (const text of [
    "", "周末去滇池边走了走。", MODE_INSTRUCTIONS.rehearse,
    MODE_INSTRUCTIONS.listen, MODE_INSTRUCTIONS.organize,
  ]) {
    assert.equal(practiceExitInstruction(text, "rehearse"), false, text);
  }
});
