// B041 P0 FLOW regressions: A058 (invalidating a failed/cancelled/ended sentence
// driver and isolating the next sentence's own audio track) and A059 (volume
// degradation path with silence, short weak sound, onset, pause, re-onset, tail).
//
// Real modules under test: live-session.mjs + player.mjs + speech-meter.mjs +
// connection.mjs. Only WebAudio scheduling/clock and the WebSocket transport are
// deterministic test doubles (see tests/web/audio-test-harness.mjs).
import assert from "node:assert/strict";
import { test } from "node:test";
import { mount } from "../../web/avatar-preview/live-session.mjs";
import { createPlayer } from "../../web/avatar-preview/player.mjs";
import { createConnection } from "../../web/avatar-preview/connection.mjs";
import {
  installAudioEnv, resetAudioEnv, audioEnv, advance, tick, pushBlock,
  pcmFrame, tone, silence,
} from "./audio-test-harness.mjs";

// 开发验证降轮次（2026-12-24 授权）：原 runs A058=20, A059=10；保留全部触发分支
// 与关键变体，每个等价路径最多 3 次。cases/avatar.tsv 未改。

async function createRealSession() {
  installAudioEnv();
  resetAudioEnv();
  const sent = [];
  const views = [];
  let current;
  let callbacks;
  let realPlayer;
  const session = mount(
    { session_id: "S", scene_id: "default", features: { tts: true } },
    (message) => { sent.push(message); return true; },
    {
      streaming: true,
      onView(next) { current = next; views.push(next); },
      createPlayer(cb) {
        callbacks = cb;
        realPlayer = createPlayer(cb);
        return realPlayer;
      },
    },
  );
  session.ready();
  await session.setVoice(true);
  const emit = (turn, type, data = {}) => session.applyEvent({
    v: 1, session_id: "S", turn_id: turn, type, ...data,
  });
  return {
    session, sent, views, emit, callbacks,
    view: () => current,
    receipts: (turn) => sent.filter((m) => m.type === "reply.playback" && m.turn_id === turn),
  };
}

function prepare(h, turn, sentences) {
  h.emit(turn, "turn.state", { state: "preparing", reason: "input" });
  h.emit(turn, "turn.state", { state: "streaming", reason: "model_stream" });
  for (const [id, text] of sentences) {
    h.emit(turn, "reply.text", { sentence_id: id, text, voice_style: "neutral" });
  }
  h.emit(turn, "turn.state", { state: "tts_preparing", reason: "tts_request" });
}

function queueAudio(h, turn, sentence, samples = tone(1600), rate = 16000) {
  h.emit(turn, "reply.audio", pcmFrame(sentence, 0, samples, true, rate));
  return audioEnv.sources.at(-1);
}

function startSource(source, { level = 0.72, timbre = 0.5, settle = 4, firstSignalAhead = 0.002 } = {}) {
  const startMs = source.startAt * 1000;
  const need = Math.ceil(startMs + firstSignalAhead * 1000 - audioEnv.now);
  if (need > 0) advance(need);
  // First block at the sentence's own start: started + first energy sample.
  pushBlock({
    observedTo: audioEnv.now / 1000,
    firstSignal: source.startAt + firstSignalAhead,
    lastSignal: source.startAt + firstSignalAhead,
    level, tone: timbre,
  });
  tick();
  // Follow-up blocks of the same loud tone let attack smoothing settle.
  for (let i = 0; i < settle; i += 1) {
    advance(16);
    pushBlock({
      observedTo: audioEnv.now / 1000,
      firstSignal: source.startAt + firstSignalAhead,
      lastSignal: audioEnv.now / 1000,
      level, tone: timbre,
    });
    tick();
  }
}

function finishSource(source) {
  const endMs = (source.startAt + source.buffer.duration + 0.015) * 1000;
  const need = Math.ceil(endMs - audioEnv.now) + 1;
  if (need > 0) advance(need);
  source.onended?.();
  tick();
}

function assertClosed(h, label) {
  assert.equal(h.view().mouth, "closed", `${label}: mouth closed`);
  assert.equal(h.view().mouthLevel, 0, `${label}: mouthLevel 0`);
  assert.equal(h.view().jawLevel, 0, `${label}: jawLevel 0`);
}

// After an invalidation trigger, late old energy/timestamps and old playback
// callbacks must not revive the mouth or complete/replace the next sentence.
function injectLateOldEvents(h, oldTurn, oldSentence, oldSource) {
  const now = performance.now();
  h.callbacks.onLevel(oldTurn, oldSentence, 0.95, now + 16, 0.5);
  h.callbacks.onLevel(oldTurn, oldSentence, 0.85, now - 400, 0.5);
  h.callbacks.onPlayback(oldTurn, oldSentence, "started", now - 20);
  h.callbacks.onPlayback(oldTurn, oldSentence, "ended", now + 5);
  // A late meter block whose whole window belongs to the ended old source.
  pushBlock({
    observedTo: oldSource.startAt + oldSource.buffer.duration + 0.004,
    firstSignal: oldSource.startAt + 0.005,
    lastSignal: oldSource.startAt + oldSource.buffer.duration - 0.010,
    level: 0.95, tone: 0.5,
  });
  advance(16);
  tick();
}

async function newTurnDrivenByOwnTrack(h, label, oldTurn = "T1") {
  const turn = "T2-" + label;
  const sentence = "s-" + label;
  const before = audioEnv.sources.length;
  h.emit(turn, "turn.state", { state: "preparing", reason: "input" });
  h.emit(turn, "reply.text", { sentence_id: sentence, text: "新的一轮。", voice_style: "neutral" });
  h.emit(turn, "turn.state", { state: "tts_preparing", reason: "tts_request" });
  h.emit(turn, "reply.audio", pcmFrame(sentence, 0, tone(1600), true));
  assert.equal(audioEnv.sources.length, before + 1, `${label}: new sentence scheduled its own source`);
  const source = audioEnv.sources.at(-1);
  // Before its own signal arrives, stale callbacks from the old turn stay inert.
  const staleNow = performance.now();
  h.callbacks.onLevel(oldTurn, "s1", 1, staleNow, 0.5);
  h.callbacks.onPlayback(oldTurn, "s1", "started", staleNow);
  advance(8);
  tick();
  assert.equal(h.view().playback, null, `${label}: new sentence not marked playing by old events`);
  assert.equal(h.view().mouthLevel, 0, `${label}: old events cannot open mouth before own signal`);
  // Start from the new source's own first signal and energy.
  startSource(source, { level: 0.72 });
  assert.equal(h.view().state, "speaking", `${label}: new turn speaks from its own track`);
  assert.equal(h.view().playback, JSON.stringify([turn, sentence]), `${label}: playback key is the new sentence`);
  assert.ok(h.view().mouthLevel > 0, `${label}: new sentence opens mouth from own audio`);
  assert.equal(h.view().mouth, "wide", `${label}: own loud block drives wide mouth`);
  const openedLevel = h.view().mouthLevel;
  // Old sentence key energy/timestamp must not move the new sentence's mouth.
  h.callbacks.onLevel(oldTurn, "s1", 0.01, performance.now() + 16, 0.9);
  h.callbacks.onLevel(oldTurn, "s1", 1.0, performance.now() + 32, 0.1);
  assert.equal(h.view().mouthLevel, openedLevel, `${label}: old sentence key cannot alter new mouth`);
  // Old ended event must not complete the new sentence.
  h.callbacks.onPlayback(oldTurn, "s1", "ended", performance.now() + 10);
  assert.equal(h.view().state, "speaking", `${label}: old ended ignored`);
  assert.deepEqual(h.receipts(turn).map((m) => m.state), ["started"], `${label}: only new started receipt`);
  finishSource(source);
  assert.equal(h.view().state, "listening", `${label}: new sentence finishes`);
  assertClosed(h, `${label} after end`);
  assert.deepEqual(h.receipts(turn).map((m) => m.state), ["started", "ended"], `${label}: exactly once per state`);
}

test("A058 interrupt clears current mouth and queued next-sentence media; old events inert (2 variants)", async () => {
  for (const variant of ["between-sentences", "last-chunk-queued"]) {
    const h = await createRealSession();
    try {
      const T = "T1", S1 = "s1", S2 = "s2";
      prepare(h, T, [[S1, "第一句。"], [S2, "第二句。"]]);
      const source = queueAudio(h, T, S1, variant === "last-chunk-queued" ? tone(3200) : tone(1600));
      // Next sentence media arrives and is queued before it may play.
      h.emit(T, "reply.audio", pcmFrame(S2, 0, tone(1600), true));
      assert.equal(audioEnv.sources.length, 1, `${variant}: next sentence media queued, not scheduled early`);
      startSource(source, { level: 0.8 });
      assert.equal(h.view().mouth, "wide", `${variant}: current sentence mouth open`);
      const oldLevel = h.view().mouthLevel;
      assert.ok(oldLevel > 0);
      h.session.interrupt("barge_in");
      assertClosed(h, `${variant} after interrupt`);
      assert.equal(h.view().playback, null, `${variant}: playback cleared immediately`);
      assert.equal(h.view().state, "interrupted", `${variant}: terminal state`);
      assert.equal(source.stopped, true, `${variant}: current source stopped`);
      assert.equal(source.disconnected, true, `${variant}: current source disconnected`);
      assert.equal(h.sent.filter((m) => m.type === "turn.cancel" && m.turn_id === T).length, 1,
        `${variant}: exactly one cancel frame`);
      injectLateOldEvents(h, T, S1, source);
      assertClosed(h, `${variant} late old events`);
      assert.equal(audioEnv.sources.length, 1, `${variant}: queued next media never scheduled after cancel`);
      assert.equal(h.view().state, "interrupted", `${variant}: late events kept terminal state`);
      await newTurnDrivenByOwnTrack(h, variant, T);
    } finally {
      h.session.dispose();
    }
  }
});

test("A058 playback failure closes mouth, keeps captions and never schedules queued next media (2 variants)", async () => {
  for (const variant of ["player-error", "silent-audio"]) {
    const h = await createRealSession();
    try {
      const T = "T1", S1 = "s1", S2 = "s2";
      prepare(h, T, [[S1, "第一句。"], [S2, "第二句。"]]);
      let source;
      if (variant === "player-error") {
        source = queueAudio(h, T, S1, tone(1600));
        h.emit(T, "reply.audio", pcmFrame(S2, 0, tone(1600), true));
        startSource(source, { level: 0.8 });
        assert.equal(h.view().mouth, "wide", "error variant: mouth open before failure");
        h.callbacks.onError(T, S1, "语音等待超时，已显示字幕。", "TTS_TIMEOUT");
      } else {
        // Real all-silent PCM: player reports TTS_SILENT through onError.
        source = queueAudio(h, T, S1, silence(1600));
        h.emit(T, "reply.audio", pcmFrame(S2, 0, tone(1600), true));
        pushBlock({ observedTo: source.startAt + 0.03, firstSignal: null, lastSignal: null, level: 0, tone: 0.5 });
        finishSource(source);
      }
      assertClosed(h, `${variant} after failure`);
      assert.equal(h.view().playback, null, `${variant}: playback cleared`);
      assert.equal(h.view().caption, "第一句。\n第二句。", `${variant}: complete captions delivered`);
      assert.deepEqual(h.view().replyProgress.lines.map((l) => l.status), ["failed", "failed"],
        `${variant}: both lines marked failed`);
      assert.equal(audioEnv.sources.length, 1, `${variant}: queued next sentence media never scheduled`);
      assert.equal(h.receipts(T).filter((m) => m.state === "started").length,
        variant === "player-error" ? 1 : 0, `${variant}: no fabricated extra started`);
      injectLateOldEvents(h, T, S1, source);
      assertClosed(h, `${variant} late old events`);
      assert.equal(h.view().caption, "第一句。\n第二句。", `${variant}: late events do not corrupt captions`);
      assert.equal(audioEnv.sources.length, 1, `${variant}: late audio scheduled nothing`);
      await newTurnDrivenByOwnTrack(h, variant, T);
    } finally {
      h.session.dispose();
    }
  }
});

test("A058 disconnect and server cancel clear the sentence driver; late events and reconnect stay inert", async () => {
  for (const variant of ["disconnect", "server-cancel"]) {
    const h = await createRealSession();
    try {
      const T = "T1", S1 = "s1", S2 = "s2";
      prepare(h, T, [[S1, "第一句。"], [S2, "第二句。"]]);
      const source = queueAudio(h, T, S1, tone(1600));
      h.emit(T, "reply.audio", pcmFrame(S2, 0, tone(1600), true));
      startSource(source, { level: 0.8 });
      assert.equal(h.view().mouth, "wide", `${variant}: mouth open before clear`);
      if (variant === "disconnect") {
        h.session.disconnect();
      } else {
        h.emit(T, "turn.cancel", { reason: "user_stop" });
      }
      assertClosed(h, `${variant} after clear`);
      assert.equal(h.view().playback, null, `${variant}: playback cleared`);
      assert.equal(source.stopped, true, `${variant}: source stopped`);
      assert.equal(source.disconnected, true, `${variant}: source disconnected`);
      injectLateOldEvents(h, T, S1, source);
      assertClosed(h, `${variant} after late events`);
      assert.equal(audioEnv.sources.length, 1, `${variant}: queued next media never scheduled`);
      if (variant === "disconnect") {
        // Reconnect same session and verify a new turn is driven only by its own track.
        h.session.ready();
        await newTurnDrivenByOwnTrack(h, variant, T);
      } else {
        // Another new turn after a cancelled turn must start clean.
        await newTurnDrivenByOwnTrack(h, variant, T);
      }
    } finally {
      h.session.dispose();
    }
  }
});

test("A058 late energy/timestamp of a finished sentence cannot pollute the queued next sentence", async () => {
  const h = await createRealSession();
  try {
    const T = "T1", S1 = "s1", S2 = "s2";
    prepare(h, T, [[S1, "第一句。"], [S2, "第二句。"]]);
    const first = queueAudio(h, T, S1, tone(1600));
    h.emit(T, "reply.audio", pcmFrame(S2, 0, tone(1600), true));
    startSource(first, { level: 0.78 });
    assert.equal(h.view().mouth, "wide");
    finishSource(first);
    // Sentence 1 ended; sentence 2 media is scheduled immediately after.
    assert.equal(h.receipts(T).map((m) => m.state).join(","), "started,ended", "s1 receipts");
    assertClosed(h, "after s1 ended, before s2 signal");
    assert.equal(audioEnv.sources.length, 2, "s2 scheduled after s1 completed");
    const second = audioEnv.sources.at(-1);
    // Late energy and timestamp from the finished sentence arrive before s2 starts.
    const lateNow = performance.now();
    h.callbacks.onLevel(T, S1, 0.95, lateNow + 16, 0.5);
    h.callbacks.onLevel(T, S1, 0.95, first.startAt * 1000 + 2, 0.5);
    h.callbacks.onPlayback(T, S1, "started", first.startAt * 1000 + 5);
    h.callbacks.onPlayback(T, S1, "ended", lateNow + 2);
    pushBlock({
      observedTo: first.startAt + first.buffer.duration + 0.004,
      firstSignal: first.startAt + 0.005,
      lastSignal: first.startAt + first.buffer.duration - 0.01,
      level: 0.95, tone: 0.5,
    });
    advance(8);
    tick();
    assertClosed(h, "late old energy before s2 signal");
    assert.equal(h.view().playback, null, "s2 not started by s1 events");
    // Now s2's own track drives it.
    startSource(second, { level: 0.66 });
    assert.equal(h.view().playback, JSON.stringify([T, S2]), "s2 owns playback");
    assert.equal(h.view().state, "speaking");
    assert.ok(h.view().mouthLevel > 0, "s2 opens from its own block");
    const ownLevel = h.view().mouthLevel;
    h.callbacks.onLevel(T, S1, 0.02, performance.now() + 16, 0.1);
    assert.equal(h.view().mouthLevel, ownLevel, "old sentence key ignored while s2 speaks");
    finishSource(second);
    assertClosed(h, "after s2 ended");
    assert.deepEqual(h.receipts(T).map((m) => m.state),
      ["started", "ended", "started", "ended"], "no duplicated or fabricated playback receipts");
    assert.equal(h.view().caption, "第一句。\n第二句。", "captions intact");
  } finally {
    h.session.dispose();
  }
});

test("A058 old-connection socket events are dropped and the new connection's sentence plays alone", async () => {
  const h = await createRealSession();
  h.session.dispose();
  // Real connection.mjs over the same real live-session + player modules.
  resetAudioEnv();
  const CATALOG = {
    version: 1,
    common: { v: "one", type: "str", session_id: "str" },
    types: {
      scene: { enum: ["default"] },
      str: { type: "string" }, bool: { type: "boolean" },
      int: { type: "integer", minimum: 0 }, one: { const: 1 },
    },
    events: {
      "turn.state": { from: ["server"], required: { turn_id: "str", state: "str" }, optional: { reason: "str", input_id: "str" } },
      "reply.text": { from: ["server"], required: { turn_id: "str", sentence_id: "str", text: "str" }, optional: { voice_style: "str" } },
      "reply.audio": { from: ["server"], required: { turn_id: "str", sentence_id: "str", seq: "int", sample_rate: "int", codec: "str", data: "str", is_last: "bool" } },
      "turn.cancel": { from: ["server"], required: { turn_id: "str", reason: "str" } },
    },
  };
  class FakeSocket {
    static OPEN = 1;
    static CLOSED = 3;
    static instances = [];
    constructor() {
      this.readyState = 0; this.bufferedAmount = 0; this.listeners = new Map();
      this.sent = [];
      FakeSocket.instances.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, event = {}) { for (const fn of [...(this.listeners.get(type) || [])]) fn(event); }
    open() { this.readyState = FakeSocket.OPEN; this.emit("open"); }
    server(payload) { this.emit("message", { data: JSON.stringify(payload) }); }
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.readyState = FakeSocket.CLOSED; this.emit("close"); }
  }
  globalThis.WebSocket = FakeSocket;
  globalThis.location = new URL("http://127.0.0.1:8422/web/avatar-preview/v4/index.html");
  globalThis.fetch = async () => ({
    ok: true,
    async json() {
      return { v: 1, session_id: "S1", ws_path: "/ws/session", scene_id: "default", features: { tts: true, memory: false } };
    },
  });
  let current;
  let callbacks;
  let realPlayer;
  let live;
  const sent = [];
  const conn = createConnection({
    catalog: CATALOG,
    onStatus() {},
    mount(data, send) {
      live = mount(data, (message) => { sent.push(message); return send(message); }, {
        streaming: true,
        onView(next) { current = next; },
        createPlayer(cb) { callbacks = cb; realPlayer = createPlayer(cb); return realPlayer; },
      });
      return live;
    },
  });
  try {
    await conn.open();
    const s0 = FakeSocket.instances[0];
    s0.open();
    // Connects and enables voice (session.ready -> client sends session.ready).
    await live.setVoice(true);
    const event = (turn, type, fields = {}) => s0.server({ v: 1, session_id: "S1", turn_id: turn, type, ...fields });
    event("T1", "turn.state", { state: "preparing", reason: "input" });
    event("T1", "reply.text", { sentence_id: "s1", text: "第一句。", voice_style: "neutral" });
    s0.server({
      v: 1, session_id: "S1", turn_id: "T1", sentence_id: "s1", seq: 0,
      sample_rate: 16000, codec: "pcm_s16le", data: pcmFrame("s1", 0, tone(1600), true).data, is_last: true,
      type: "reply.audio",
    });
    const firstSource = audioEnv.sources.at(-1);
    startSource(firstSource, { level: 0.8 });
    assert.equal(current.mouth, "wide", "old connection is speaking before close");
    // Socket drops: disconnect clears current driver immediately.
    s0.close();
    assert.equal(current.mouth, "closed", "disconnect clears mouth immediately");
    assert.equal(current.mouthLevel, 0);
    assert.equal(firstSource.stopped, true, "old source stopped on disconnect");
    // Reconnect creates a second real socket in connection.mjs.
    const deadline = Date.now() + 2000;
    while (FakeSocket.instances.length < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const s1 = FakeSocket.instances[1];
    assert.ok(s1, "reconnect opened a second socket");
    s1.open();
    // Old socket emits late events after the new socket is current: dropped by connection.mjs.
    event("T1", "reply.text", { sentence_id: "late", text: "迟到旧句。", voice_style: "neutral" });
    event("T1", "turn.state", { state: "speaking", reason: "late" });
    event("T1", "reply.audio", { sentence_id: "late", seq: 0, sample_rate: 16000, codec: "pcm_s16le", data: pcmFrame("late", 0, tone(1600), true).data, is_last: true });
    advance(50);
    tick();
    assert.equal(audioEnv.sources.length, 1, "old socket late audio never scheduled");
    assert.equal(current.mouthLevel, 0, "old socket events never open mouth");
    assert.equal(current.caption.includes("迟到旧句"), false, "old socket events never enter captions");
    // New connection's own turn works normally.
    const emitNew = (turn, type, fields = {}) => s1.server({ v: 1, session_id: "S1", turn_id: turn, type, ...fields });
    emitNew("T2", "turn.state", { state: "preparing", reason: "input" });
    emitNew("T2", "reply.text", { sentence_id: "n1", text: "新连接的一句。", voice_style: "neutral" });
    emitNew("T2", "reply.audio", { sentence_id: "n1", seq: 0, sample_rate: 16000, codec: "pcm_s16le", data: pcmFrame("n1", 0, tone(1600), true).data, is_last: true });
    const nextSource = audioEnv.sources.at(-1);
    assert.equal(audioEnv.sources.length, 2, "new connection schedules its own sentence");
    startSource(nextSource, { level: 0.72 });
    assert.equal(current.state, "speaking", "new connection speaks from its own track");
    assert.ok(current.mouthLevel > 0, "new connection opens mouth");
    // A late old-connection started/ended cannot finish the new sentence.
    callbacks.onPlayback("T1", "s1", "ended", performance.now() + 5);
    assert.equal(current.state, "speaking", "old connection ended cannot complete new sentence");
    finishSource(nextSource);
    assert.equal(current.state, "listening", "new sentence ends on its own track");
    assert.equal(current.mouthLevel, 0, "mouth closes after new sentence ends");
  } finally {
    try { conn.dispose(); } catch (error) {}
    resetAudioEnv();
  }
});

// ---------------------------------------------------------------------------
// A059 volume degradation path inside one sentence.
// ---------------------------------------------------------------------------

test("A059 volume path stays closed through silence and weak blips, opens at real onsets and closes on pauses/tail", async () => {
  // Direct deterministic level path on the real live-session: boundaries,
  // hysteresis and pause/re-onset within the same sentence.
  const h = await createRealSession();
  try {
    const T = "T1", S = "s1";
    prepare(h, T, [[S, "同一句里测试音量退化。"]]);
    const source = queueAudio(h, T, S, tone(1600));
    startSource(source, { level: 0.70 });
    assert.equal(h.view().mouth, "wide", "real onset reaches wide");
    // Hysteresis on wide: 0.40 holds wide although below the 0.50 enter threshold.
    let time = performance.now() + 16;
    for (const level of [0.40, 0.39, 0.40]) {
      time += 16;
      h.callbacks.onLevel(T, S, level, time, 0.5);
      assert.equal(h.view().mouth, "wide", `wide hysteresis holds at ${level}`);
    }
    // Drop below 0.38 leaves wide to slightly_open (allow the 45 ms release).
    for (let i = 0; i < 6; i += 1) {
      time += 16;
      h.callbacks.onLevel(T, S, 0.20, time, 0.5);
    }
    assert.equal(h.view().mouth, "slightly_open", "below 0.38 leaves wide");
    // Open hysteresis holds slightly_open at 0.03 (>= 0.025)...
    for (let i = 0; i < 4; i += 1) {
      time += 16;
      h.callbacks.onLevel(T, S, 0.03, time, 0.5);
    }
    assert.equal(h.view().mouth, "slightly_open", "open hysteresis holds above 0.025");
    // ...but sustained pause closes and stays closed.
    for (let i = 0; i < 20; i += 1) {
      time += 16;
      h.callbacks.onLevel(T, S, 0, time, 0.5);
    }
    assertClosed(h, "pause within sentence");
    // Short weak sound below the closed-state 0.05 open threshold must not reopen.
    for (const level of [0.035, 0.040, 0.035]) {
      time += 16;
      h.callbacks.onLevel(T, S, level, time, 0.5);
      assertClosed(h, `weak level ${level} must not reopen`);
    }
    // A new valid voiced point in the same sentence restores opening.
    time += 16;
    h.callbacks.onLevel(T, S, 0.62, time, 0.5);
    assert.notEqual(h.view().mouth, "closed", "valid re-onset reopens mouth");
    assert.ok(h.view().mouthLevel > 0);
    // Tail silence decays monotonically and stays closed (no reopening/twitching).
    let last = h.view().mouthLevel;
    let reopen = 0;
    for (let i = 0; i < 25; i += 1) {
      time += 16;
      h.callbacks.onLevel(T, S, 0, time, 0.5);
      const next = h.view().mouthLevel;
      if (next > last + 1e-9) reopen += 1;
      last = next;
    }
    assert.equal(reopen, 0, "tail silence never reopens");
    assertClosed(h, "tail silence");
    finishSource(source);
    assert.equal(h.view().state, "listening");
  } finally {
    h.session.dispose();
  }
});

test("A059 real speech-meter audio: sustained silence, short weak tone, onset, pause, re-onset, tail silence", async () => {
  // Real speech-meter processor + real player scheduling + real live-session.
  // PCM frame @16k: 0.30s silence, 0.08s weak tone (amp 400), 0.05s silence,
  // 0.30s real onset (amp 9000), 0.30s pause, 0.20s re-onset (amp 7000), tail silence.
  // Swap in the real speech-meter AudioWorkletProcessor on top of the same
  // deterministic WebAudio double. audio-test-harness normally feeds synthesized
  // meter blocks; this test runs the real processor over the scheduled PCM so
  // RMS, firstSignal, tone and block boundaries are produced by product code.
  const savedWorkletNode = globalThis.AudioWorkletNode;
  const savedSampleRate = globalThis.sampleRate;
  let Processor = null;
  globalThis.AudioWorkletProcessor = class {};
  globalThis.registerProcessor = (name, cls) => { assert.equal(name, "avatar-speech-meter"); Processor = cls; };
  await import("../../web/avatar-preview/speech-meter.mjs");
  assert.ok(Processor, "speech-meter processor registered");
  let processor = null;
  globalThis.AudioWorkletNode = class {
    constructor() {
      processor = new Processor();
      const node = this;
      node.port = {};
      processor.port = { postMessage(data) { node.port.onmessage?.({ data }); } };
      audioEnv.nodes.push(node);
    }
    connect() {}
    disconnect() {}
  };
  globalThis.sampleRate = 48000;
  const h = await createRealSession();
  try {
    const T = "T1", S = "s1";
    prepare(h, T, [[S, "同一句里测试真实音量路径。"]]);
    const sr = 16000;
    const plan = [
      [0.30, 0], [0.08, 400], [0.05, 0], [0.30, 9000],
      [0.30, 0], [0.20, 7000], [0.37, 0],
    ];
    const times = [];
    let acc = 0;
    for (const [sec, amp] of plan) { times.push({ from: acc, to: acc + sec, amp }); acc += sec; }
    const pcm = [];
    for (const { from, to, amp } of times) {
      const n = Math.round((to - from) * sr);
      for (let i = 0; i < n; i += 1) {
        pcm.push(Math.round(amp * Math.sin(2 * Math.PI * 220 * i / sr)));
      }
    }
    const samples = Int16Array.from(pcm);
    h.emit(T, "reply.audio", pcmFrame(S, 0, samples, true, sr));
    const source = audioEnv.sources.at(-1);
    assert.ok(source, "sentence audio scheduled");
    assert.ok(processor, "real SpeechMeter processor instance created");
    const audioStartMs = source.startAt * 1000; // media time 0
    const realTimeOf = (mediaSec) => audioStartMs + mediaSec * 1000;
    const render = (frame) => {
      globalThis.currentFrame = frame;
      const out = new Float32Array(128);
      for (const src of audioEnv.sources) {
        const startFrame = Math.round(src.startAt * 48000);
        const step = 48000 / src.buffer.rate;
        const endFrame = startFrame + src.buffer.pcm.length * step;
        for (let j = Math.max(frame, startFrame); j < Math.min(frame + 128, endFrame); j += 1) {
          out[j - frame] = src.buffer.pcm[Math.floor((j - startFrame) / step)];
        }
      }
      processor.process([[out]], [[new Float32Array(128)]]);
    };
    const trace = [];
    let nextFrame = 0;
    for (let nowMs = 0; nowMs <= Math.ceil(acc * 1000) + 200; nowMs += 16) {
      const targetFrame = Math.round((audioEnv.now + 16) * 48);
      for (; nextFrame < targetFrame; nextFrame += 128) render(nextFrame);
      advance(16);
      tick();
      const v = h.view();
      trace.push({ t: audioEnv.now, mouth: v.mouth, level: v.mouthLevel, state: v.state });
    }
    const isOpen = (sample) => sample.mouth !== "closed";
    const between = (fromMedia, toMedia) => trace.filter((s) =>
      s.t >= realTimeOf(fromMedia) && s.t < realTimeOf(toMedia));
    const silent = (sample) => sample.level === 0 && sample.mouth === "closed";
    // 0.30s sustained silence before the weak tone: fully closed, no false motion.
    const quietLead = between(0.04, 0.30);
    assert.ok(quietLead.length > 0);
    assert.equal(quietLead.filter((s) => isOpen(s)).length, 0, "sustained initial silence closed");
    // Short weak tone (0.30-0.38): must not open the mouth / must not mark false motion.
    const weakWindow = between(0.30, 0.43);
    const weakFalse = weakWindow.filter((s) => isOpen(s));
    assert.equal(weakFalse.length, 0,
      "short weak tone caused false mouth motion at " + JSON.stringify(weakFalse.slice(0, 4)));
    // Real onset (0.43): mouth opens with small onset deviation; reaches wide.
    const firstOpen = trace.find((s) => s.t >= realTimeOf(0.43) && isOpen(s));
    assert.ok(firstOpen, "real onset opens the mouth");
    const onsetDeviation = firstOpen.t - realTimeOf(0.43);
    assert.ok(onsetDeviation <= 100, `onset deviation ${onsetDeviation}ms <= 100ms`);
    const wide = trace.find((s) => s.t >= realTimeOf(0.43) && s.mouth === "wide");
    assert.ok(wide, "real onset reaches wide mouth");
    // Pause (0.73-1.03): closes during the pause and stays closed before re-onset.
    const pauseLate = between(0.89, 1.03);
    assert.ok(pauseLate.length > 0);
    assert.equal(pauseLate.filter((s) => isOpen(s)).length, 0, "pause closes and stays closed");
    // Re-onset (1.03): same-sentence valid sound reopens.
    const reopen = trace.find((s) => s.t >= realTimeOf(1.03) && isOpen(s));
    assert.ok(reopen, "re-onset restores mouth opening");
    assert.ok(reopen.t - realTimeOf(1.03) <= 100, "re-onset deviation within 100ms");
    // Tail silence (1.23-end): closes and never reopens afterwards.
    const tailStartIndex = trace.findIndex((s) => s.t >= realTimeOf(1.45));
    assert.ok(tailStartIndex > 0);
    const tail = trace.slice(tailStartIndex);
    assert.ok(tail.every((s) => s.mouth === "closed" && s.level === 0), "tail silence closed");
    let reopenAfterClose = 0;
    let seenClosed = false;
    for (const sample of trace.filter((s) => s.t >= realTimeOf(1.23))) {
      if (!isOpen(sample)) seenClosed = true;
      else if (seenClosed) reopenAfterClose += 1;
    }
    assert.equal(reopenAfterClose, 0, "no mouth re-opening/twitching during tail silence");
  } finally {
    h.session.dispose();
    globalThis.AudioWorkletNode = savedWorkletNode;
    if (savedSampleRate === undefined) delete globalThis.sampleRate;
    else globalThis.sampleRate = savedSampleRate;
  }
});
