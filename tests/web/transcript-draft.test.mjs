import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";

function openSession() {
  const sent = [];
  let view;
  const audits = [];
  const session = mount(
    { session_id: "session", scene_id: "default", features: { tts: false } },
    (message) => { sent.push(message); return true; },
    {
      createPlayer() {
        return { queueAudio() {}, stopTurn() {}, stopSentence() {}, dispose() {} };
      },
      onView(next) { view = next; },
      onAudit(entry) { audits.push(entry); },
    },
  );
  session.ready();
  const event = (type, fields) =>
    session.applyEvent({ v: 1, session_id: "session", type, ...fields });
  const partial = (input_id, text) => event("transcript", { input_id, text, is_final: false });
  const final = (input_id, text) => event("transcript", { input_id, text, is_final: true });
  return { session, event, partial, final, sent, audits, view: () => view };
}

test("T017 draft, final, duplicate final and cancelled draft keep transcript text separate from the boolean flag", async (t) => {
  const runs = 10;
  for (let run = 0; run < runs; run += 1) {
    const app = openSession();
    t.after(() => app.session.dispose());

    app.partial("seg-1", "今天的风");
    assert.equal(app.view().transcriptDraft, true, `run ${run}: draft flag true`);
    assert.equal(typeof app.view().transcriptDraft, "boolean", `run ${run}: flag is boolean`);
    assert.equal(app.view().transcript, "今天的风", `run ${run}: draft text is the transcript`);
    assert.notEqual(app.view().transcript, "true", `run ${run}: boolean never becomes text`);

    // 真实分段链路：识别段的预览与最终提交可能使用不同 input_id。
    app.partial("utt-1", "今天的风很大");
    app.final("utt-1", "今天的风很大");
    assert.equal(app.view().transcript, "今天的风很大", `run ${run}: final replaces drafts`);
    assert.equal(app.view().transcriptDraft, false, `run ${run}: final clears draft flag`);
    assert.equal(app.view().transcript.split("今天的风很大").length - 1, 1, `run ${run}: no duplicate final`);

    const inputAudits = app.audits.filter((entry) => entry.type === "input").length;
    assert.equal(inputAudits, 1, `run ${run}: final commits one history entry`);
    app.final("utt-1", "今天的风很大");
    assert.equal(app.view().transcript, "今天的风很大", `run ${run}: duplicate final ignored`);
    assert.equal(app.audits.filter((entry) => entry.type === "input").length, inputAudits,
      `run ${run}: duplicate final does not add history`);

    // 新一轮开始后，“另一路”草稿被取消（音频不连续重置该段 ASR），草稿清掉。
    app.event("turn.state", { turn_id: "T1", state: "preparing", reason: "voice_input" });
    app.partial("seg-2", "另一路");
    assert.equal(app.view().transcriptDraft, true, `run ${run}: second route is a draft`);
    assert.equal(app.view().transcript, "另一路", `run ${run}: next input clears previous final`);
    app.event("session.error", { code: "AUDIO_GAP", message: "音频序号不连续，已重新开始这一段，请再说一次。" });
    assert.equal(app.view().transcript, "", `run ${run}: cancelled draft cleared`);
    assert.equal(app.view().transcriptDraft, false, `run ${run}: no draft after cancel`);
    assert.equal(app.view().transcript.includes("true"), false, `run ${run}: never shows a boolean`);
  }
});

test("live.mjs renders transcript text and only uses transcriptDraft for styling", () => {
  const source = readFileSync(new URL("../../web/avatar-preview/v4/live.mjs", import.meta.url), "utf8");
  assert.match(source, /if \(view\.transcript\) prevText = '你：' \+ view\.transcript;/);
  assert.match(source, /flowPrev\.classList\.toggle\('draft', !!view\.transcriptDraft\)/);
  assert.doesNotMatch(source, /'你：'\s*\+\s*view\.transcriptDraft/);
});
