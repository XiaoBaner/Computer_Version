import assert from "node:assert/strict";
import { test } from "node:test";
import { decideHalfDuplex, shouldReleaseInterrupt } from "../../web/avatar-preview/v4/half-duplex.mjs";

test("manual mode follows the checkbox and never suppresses audio", () => {
  const off = decideHalfDuplex({ mode: "manual", asrAvailable: true, connected: true, micOn: false });
  assert.equal(off.wantMic, false);
  assert.equal(off.suppressAudio, false);
  const on = decideHalfDuplex({ mode: "manual", asrAvailable: true, connected: true, micOn: true, turnState: "speaking", speechOn: true });
  assert.equal(on.wantMic, true);
  assert.equal(on.suppressAudio, false);
  assert.equal(on.label, "麦克风开");
});

test("auto mode listens, suppresses echo during TTS and resumes after", () => {
  const idle = decideHalfDuplex({ mode: "auto", asrAvailable: true, connected: true, turnState: "ready" });
  assert.equal(idle.wantMic, true);
  assert.equal(idle.suppressAudio, false);
  assert.equal(idle.label, "自动监听");
  const speaking = decideHalfDuplex({ mode: "auto", asrAvailable: true, connected: true, turnState: "speaking", speechOn: true });
  assert.equal(speaking.wantMic, true);
  assert.equal(speaking.suppressAudio, true);
  assert.match(speaking.label, /静音/);
  const preparing = decideHalfDuplex({ mode: "auto", asrAvailable: true, connected: true, turnState: "tts_preparing", speechOn: true });
  assert.equal(preparing.suppressAudio, true);
  const after = decideHalfDuplex({ mode: "auto", asrAvailable: true, connected: true, turnState: "listening" });
  assert.equal(after.suppressAudio, false);
  assert.equal(after.wantMic, true);
});

test("user interruption force-listens immediately even while TTS is playing", () => {
  const interrupted = decideHalfDuplex({ mode: "auto", asrAvailable: true, connected: true, turnState: "speaking", speechOn: true, forceListen: true });
  assert.equal(interrupted.wantMic, true);
  assert.equal(interrupted.suppressAudio, false);
  assert.equal(interrupted.label, "自动监听 · 正在听");
  assert.equal(shouldReleaseInterrupt("speaking", true), false);
  assert.equal(shouldReleaseInterrupt("listening", true), true);
  assert.equal(shouldReleaseInterrupt("ready", false), false);
});

test("missing ASR or denied permission keeps keyboard input without breaking the session", () => {
  const noAsr = decideHalfDuplex({ mode: "auto", asrAvailable: false, connected: true });
  assert.equal(noAsr.wantMic, false);
  assert.equal(noAsr.textFallback, true);
  assert.match(noAsr.status, /键盘输入/);
  const denied = decideHalfDuplex({ mode: "auto", asrAvailable: true, permission: "denied", connected: true });
  assert.equal(denied.wantMic, false);
  assert.equal(denied.textFallback, true);
  assert.match(denied.status, /权限被拒绝/);
});
