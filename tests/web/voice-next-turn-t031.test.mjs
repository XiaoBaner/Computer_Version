import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import { applyRoleVoiceChoice } from "../../web/avatar-preview/v4/voice-role.mjs";

function fakePlayer() {
  return {
    queueAudio() {}, stopTurn() {}, stopSentence() {}, dispose() {},
    setVolume() {}, enable: async () => {},
  };
}

async function runOnce(run) {
  const bootstrap = {
    session_id: "S", features: { tts: true }, scene_id: "default", voice: "B",
    voices: [{ id: "B", name: "小红" }, { id: "13", name: "小蓝" }],
    role_voices: { psyche: ["B"], he: ["13"] },
  };
  let role = "psyche";
  const sent = [];
  const session = mount(bootstrap, (message) => { sent.push(message); return true; }, {
    streaming: true,
    sceneContext: () => ({ role }),
    createPlayer: fakePlayer,
  });
  try {
    session.ready();
    session.applyEvent({
      v: 1, session_id: "S", turn_id: "T1-" + run,
      type: "turn.state", state: "preparing", reason: "input",
    });
    const active = session.getActiveTurn();
    assert.equal(active, "T1-" + run, "turn is active before switching");
    role = "he";
    const notices = [];
    const out = await applyRoleVoiceChoice({
      roleId: "he", group: "all",
      voices: bootstrap.voices, roleVoices: bootstrap.role_voices,
      currentVoice: "B", speechOn: true, session,
      activeTurn: active,
      notify: (...args) => notices.push(args),
    });
    assert.equal(out.voiceId, "13");
    assert.equal(out.audioOutput, true);
    const frames = sent.filter((m) => m.type === "session.ready");
    assert.equal(frames.length, 2, "atomic ready for the new role/voice");
    assert.equal(frames[1].role, "he");
    assert.equal(frames[1].voice, "13");
    assert.equal(session.getActiveTurn(), "T1-" + run, "current turn stays active");
    const hint = notices.find((n) => /下一轮生效/.test(n[0] || ""));
    assert.ok(hint, `run ${run}: switching during an active turn must show 下一轮生效`);
    assert.match(hint[1] || "", /当前|这一轮|下一轮/);
  } finally {
    session.dispose();
  }
}

test("t031 role/voice switch during an active turn shows the next-turn notice", async () => {
  for (let run = 0; run < 10; run += 1) await runOnce(run);
});

test("t031 role switch with no active turn does not show next-turn notice", async () => {
  const bootstrap = {
    session_id: "S", features: { tts: true }, scene_id: "default", voice: "B",
    voices: [{ id: "B", name: "小红" }],
    role_voices: { psyche: ["B"], he: ["B"] },
  };
  let role = "psyche";
  const sent = [];
  const session = mount(bootstrap, (message) => { sent.push(message); return true; }, {
    streaming: true,
    sceneContext: () => ({ role }),
    createPlayer: fakePlayer,
  });
  try {
    session.ready();
    role = "he";
    const notices = [];
    await applyRoleVoiceChoice({
      roleId: "he", group: "all",
      voices: bootstrap.voices, roleVoices: bootstrap.role_voices,
      currentVoice: "B", speechOn: true, session,
      activeTurn: null,
      notify: (...args) => notices.push(args),
    });
    assert.equal(notices.length, 0, "idle switch applies immediately, no next-turn hint");
  } finally {
    session.dispose();
  }
});
