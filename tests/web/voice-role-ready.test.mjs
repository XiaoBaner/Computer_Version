import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";

function setup(sceneContext = () => ({})) {
  const sent = [];
  const session = mount(
    { session_id: "S", scene_id: "default", features: { tts: true } },
    (message) => { sent.push(message); return true; },
    {
      sceneContext,
      createPlayer() {
        return { queueAudio() {}, stopTurn() {}, stopSentence() {}, dispose() {}, enable: async () => {} };
      },
    },
  );
  return { session, sent };
}

test("session.ready carries role together with voice and scene context", (t) => {
  let role = "lin";
  const { session, sent } = setup(() => ({ role, scene_id: "lake" }));
  t.after(() => session.dispose());
  session.ready();
  let ready = sent.filter((m) => m.type === "session.ready").at(-1);
  assert.equal(ready.role, "lin");
  assert.equal(ready.scene_id, "lake");

  role = "tang";
  session.setRole();
  ready = sent.filter((m) => m.type === "session.ready").at(-1);
  assert.equal(ready.role, "tang");
});

test("legacy scene context without role omits role rather than inventing one", (t) => {
  const { session, sent } = setup(() => ({ scene_id: "lake" }));
  t.after(() => session.dispose());
  session.ready();
  const ready = sent.find((m) => m.type === "session.ready");
  assert.equal("role" in ready, false);
  assert.equal(ready.scene_id, "lake");
});
