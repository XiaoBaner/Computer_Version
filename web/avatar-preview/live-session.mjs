import { createPlayer as createBrowserPlayer } from "./player.mjs";
import { applyFrame, createReplay } from "./replay.mjs";

const keyOf = (turn, sentence) => JSON.stringify([turn, sentence]);
const playbackTimeout = 3000;
const MOUTH_ATTACK_MS = 22;
const MOUTH_RELEASE_MS = 45;
const MOUTH_SILENT_LEVEL = 0.025;
const MOUTH_FULL_OPEN_LEVEL = 0.70;
const MOUTH_STEPS = 32;
const PASSIVE_STATES = new Set(["listening", "waiting", "ready", "closing"]);

export function mount(bootstrap, send, {
  createPlayer = createBrowserPlayer,
  onView = () => {},
  onEvent = () => {},
  onTiming = () => {},
} = {}) {
  const view = createReplay();
  const queue = new Map();
  const receivedText = new Set();
  const spoken = new Set();
  const receipts = new Set();
  let audioOutput = false;
  let voiceId = bootstrap.voice ?? null;
  let connected = false;
  let disposed = false;
  let voiceRequest = 0;
  let timeout;
  let mouth = "closed";
  let mouthLevel = 0;
  let smoothedLevel = 0;
  let levelAt = 0;
  const transcriptSegments = new Map();
  let transcript = "";
  let transcriptDraft = false;
  let transcriptSealed = false;
  let replyProgress = null;
  let deferredState = null;
  let sceneBase = bootstrap.scene_id;
  let sceneTurn;
  let sceneLocked = false;
  let speakingExpression;
  view.scene = sceneBase;

  const player = createPlayer({ onPlayback, onLevel, onError: fallback, onTiming });
  const head = () => queue.values().next().value;
  const publish = (change) => {
    const sentence = head();
    const voiceQueued = Boolean(sentence?.voice && !sentence.fallback && sentence.turn === view.turn);
    onView({ ...view, mouth, mouthLevel, transcript, transcriptDraft, replyProgress, connected, voiceQueued }, change);
  };
  const reduce = (message) => applyFrame(view, { message });
  const message = (type, fields) => ({ ...fields, v: 1, type, session_id: bootstrap.session_id });
  const emit = (type, fields) => {
    if (!connected || disposed || send(message(type, fields)) === false) return false;
    if (type === "input.text") transcriptSealed = true;
    return true;
  };
  const readyFields = () => ({ audio_output: audioOutput, ...(voiceId ? { voice: voiceId } : {}) });

  function receipt(turn, sentence, state, time = performance.now()) {
    const token = JSON.stringify([turn, sentence, state]);
    if (receipts.has(token)) return;
    receipts.add(token);
    emit("reply.playback", { turn_id: turn, sentence_id: sentence, state, t_ms: Math.max(0, Math.round(time)) });
  }

  function complete(entry, state, time) {
    queue.delete(entry.key);
    clearTimeout(timeout);
    mouth = "closed";
    mouthLevel = 0;
    reduce(message("reply.playback", { turn_id: entry.turn, sentence_id: entry.sentence, state }));
    view.playback = null;
    view.sentences.delete(entry.key);
    if (state === "shown") {
      replyProgress = { ...replyProgress, current: entry.number, caption: view.caption };
    }
    if (!head() && deferredState) {
      reduce(deferredState);
      deferredState = null;
    }
    publish();
    receipt(entry.turn, entry.sentence, state, time);
    pump();
  }

  function onPlayback(turn, sentence, state, time = performance.now()) {
    if (disposed) return;
    const key = keyOf(turn, sentence);
    if (state === "cancelled") {
      if (spoken.delete(key)) receipt(turn, sentence, state, time);
      return;
    }
    const entry = head();
    if (entry?.key !== key || view.cancelled.has(turn)) return;
    if (state === "started") {
      spoken.add(key);
      mouth = "slightly_open";
      mouthLevel = smoothedLevel = 0.08;
      levelAt = time;
      reduce(message("reply.playback", { turn_id: turn, sentence_id: sentence, state }));
      if (speakingExpression) view.expression = speakingExpression;
      replyProgress = { ...replyProgress, current: entry.number, caption: view.caption };
      publish();
      receipt(turn, sentence, state, time);
    } else if (state === "ended") {
      spoken.delete(key);
      complete(entry, state, time);
    }
  }

  function onLevel(turn, sentence, value, time = performance.now()) {
    if (disposed || view.playback !== keyOf(turn, sentence)) return;
    const level = Math.max(0, Math.min(1, Number(value) || 0));
    const elapsed = Math.max(0, time - levelAt);
    const response = level > smoothedLevel ? MOUTH_ATTACK_MS : MOUTH_RELEASE_MS;
    smoothedLevel = level + (smoothedLevel - level) * Math.exp(-elapsed / response);
    levelAt = time;

    // 分开进入和退出的阈值，避免音量在边界小幅波动时来回切换嘴型。
    const wideThreshold = mouth === "wide" ? 0.38 : 0.50;
    const openThreshold = mouth === "closed" ? 0.05 : MOUTH_SILENT_LEVEL;
    let next = "closed";
    if (smoothedLevel >= wideThreshold) next = "wide";
    else if (smoothedLevel >= openThreshold) next = "slightly_open";
    const normalized = Math.min(1, (smoothedLevel - MOUTH_SILENT_LEVEL) / (MOUTH_FULL_OPEN_LEVEL - MOUTH_SILENT_LEVEL));
    const opening = next === "closed" ? 0 : Math.max(1, Math.round(normalized * MOUTH_STEPS)) / MOUTH_STEPS;
    if (mouth === next && mouthLevel === opening) return;
    mouth = next;
    mouthLevel = opening;
    publish("mouth");
  }

  function fallback(turn, sentence, reason) {
    const entry = queue.get(keyOf(turn, sentence));
    if (!entry) return;
    entry.fallback = reason;
    if (entry === head()) pump();
  }

  function pump() {
    clearTimeout(timeout);
    if (!connected || disposed) return;
    const entry = head();
    if (!entry) return;
    if (!entry.voice || entry.fallback) {
      if (entry.fallback) {
        view.notice = entry.fallback;
        if (player.stopSentence) player.stopSentence(entry.turn, entry.sentence);
        else player.stopTurn(entry.turn);
      }
      complete(entry, "shown");
      return;
    }
    try {
      while (head() === entry && entry.frames.length) player.queueAudio(entry.frames.shift());
    } catch {
      fallback(entry.turn, entry.sentence, "语音播放失败，已显示字幕。");
      return;
    }
    if (head() === entry && !entry.final) {
      timeout = setTimeout(
        () => fallback(entry.turn, entry.sentence, "语音等待超时，已显示字幕。"),
        playbackTimeout,
      );
    }
  }

  function cancelTurn(turn, reason, notify) {
    if (!turn || view.cancelled.has(turn)) return "already_cancelled";
    const result = reduce(message("turn.cancel", { turn_id: turn, reason }));
    const changedHead = head()?.turn === turn;
    for (const [key, entry] of queue) {
      if (entry.turn !== turn) continue;
      queue.delete(key);
      view.sentences.delete(key);
    }
    if (view.turn === turn) {
      mouth = "closed";
      mouthLevel = 0;
      deferredState = null;
      if (replyProgress) replyProgress = { ...replyProgress, interrupted: true };
    }
    if (sceneTurn === turn) {
      sceneTurn = undefined;
      if (!sceneLocked) view.scene = sceneBase;
    }
    player.stopTurn(turn);
    publish();
    if (notify) emit("turn.cancel", { turn_id: turn, reason });
    if (changedHead) pump();
    return result;
  }

  function holdPlaybackState(event) {
    const playingTurn = head()?.turn;
    if (!playingTurn) {
      if (view.state !== "preparing" || event.turn_id === view.turn || !PASSIVE_STATES.has(event.state)) return false;
      onEvent(event, "ignore");
      return true;
    }
    if (PASSIVE_STATES.has(event.state)) {
      // The player owns the displayed turn until the last queued sentence finishes.
      deferredState = event;
      onEvent(event, "deferred_playback");
      return true;
    }
    if (event.state === "interrupted" || (event.state === "preparing" && event.turn_id === playingTurn)) {
      onEvent(event, "ignore");
      return true;
    }
    return false;
  }

  function updateTranscript({ input_id, text, is_final }) {
    if (transcriptSealed && !transcriptSegments.has(input_id)) {
      transcriptSegments.clear();
      transcriptSealed = false;
    }
    transcriptSegments.set(input_id, { text, is_final });
    transcript = Array.from(transcriptSegments.values(), (segment) => segment.text).filter(Boolean).join("\n");
    transcriptDraft = !is_final;
  }

  function applyEvent(event) {
    if (disposed || !connected || event.v !== 1 || event.session_id !== bootstrap.session_id) return;
    if (event.type === "turn.cancel") {
      const result = cancelTurn(event.turn_id, event.reason, false);
      onEvent(event, result);
      return;
    }
    const turn = event.turn_id;
    const key = keyOf(turn, event.sentence_id);
    if (view.cancelled.has(turn) && event.type === "session.error") {
      onEvent(event, "drop_cancelled");
      return;
    }
    if (event.type === "scene.set" && sceneLocked) {
      if (!turn) sceneBase = event.scene_id;
      onEvent(event, "scene_locked");
      return;
    }
    if (event.type === "turn.state" && !view.cancelled.has(turn)) {
      if (holdPlaybackState(event)) return;
      if (event.state === "speaking") {
        if (turn === view.turn) speakingExpression = event.expression;
      } else if (event.state === "preparing" && turn !== view.turn) {
        const previous = head()?.turn;
        if (previous) cancelTurn(previous, "next_turn", false);
        speakingExpression = undefined;
        view.notice = "";
        replyProgress = null;
        transcriptSealed = true;
        transcriptDraft = false;
      }
    }
    if (event.type === "reply.text") {
      if (receivedText.has(key)) return;
      if (turn !== view.turn && !view.cancelled.has(turn)) {
        onEvent(event, "ignore");
        return;
      }
    }
    if (event.type === "transcript" && transcriptSegments.get(event.input_id)?.is_final) return;
    const result = reduce(event);
    onEvent(event, result);
    if (result !== "handle") return;

    switch (event.type) {
      case "reply.text": {
        receivedText.add(key);
        const received = replyProgress?.turn === turn ? replyProgress.received + 1 : 1;
        replyProgress = replyProgress?.turn === turn
          ? { ...replyProgress, received }
          : { turn, received, current: 0, interrupted: false };
        const wasEmpty = queue.size === 0;
        queue.set(key, {
          key, turn, sentence: event.sentence_id, number: received, voice: audioOutput, nextSeq: 0, frames: [],
        });
        if (wasEmpty) pump();
        break;
      }
      case "reply.audio": {
        const entry = queue.get(key);
        if (!entry?.voice || entry.fallback || entry.final || event.seq < entry.nextSeq) return;
        if (event.seq !== entry.nextSeq || (entry.rate && entry.rate !== event.sample_rate)) {
          fallback(turn, event.sentence_id, "语音块不完整，已显示字幕。");
          return;
        }
        entry.nextSeq += 1;
        entry.rate = event.sample_rate;
        entry.final = event.is_last;
        entry.frames.push(event);
        if (entry === head()) pump();
        return;
      }
      case "session.error":
        if (event.code === "ASR_UNAVAILABLE" || (event.code === "AUDIO_GAP" && !event.sentence_id)) {
          transcriptDraft = false;
        }
        if (["TTS_UNAVAILABLE", "AUDIO_GAP"].includes(event.code) && event.sentence_id) {
          fallback(turn, event.sentence_id, event.message);
        }
        break;
      case "transcript":
        updateTranscript(event);
        break;
      case "scene.set":
        sceneTurn = turn;
        if (!turn) sceneBase = event.scene_id;
        break;
    }
    publish();
  }

  function interrupt(reason = "barge_in", turn = getActiveTurn()) {
    if (turn === view.turn) cancelTurn(turn, reason, true);
  }

  function getActiveTurn() {
    return head()?.turn ?? (view.state === "preparing" ? view.turn : null);
  }

  function disconnect() {
    connected = false;
    for (const turn of new Set([view.turn, ...Array.from(queue.values(), (entry) => entry.turn)])) {
      cancelTurn(turn, "connection_closed", false);
    }
    view.state = "ready";
    view.expression = "neutral";
    transcriptDraft = false;
    transcriptSealed = true;
    publish();
  }

  return {
    applyEvent, disconnect, interrupt, getActiveTurn, emit,
    ready() {
      connected = true;
      emit("session.ready", readyFields());
      publish();
    },
    async setVoice(value) {
      if (value && !bootstrap.features.tts) return false;
      const request = ++voiceRequest;
      if (value) {
        try {
          await player.enable?.();
        } catch {
          if (disposed || request !== voiceRequest) return audioOutput;
          view.notice = "浏览器暂时无法播放语音，已启用字幕。";
          publish();
          return false;
        }
      }
      if (disposed || request !== voiceRequest) return audioOutput;
      audioOutput = value;
      emit("session.ready", readyFields());
      if (!value && head()?.voice) {
        for (const entry of queue.values()) if (entry.voice) entry.fallback = "对白已静音，已显示字幕。";
        pump();
      }
      return audioOutput;
    },
    setVoiceId(value) {
      if (!bootstrap.features.tts) return;
      voiceId = value || null;
      emit("session.ready", readyFields());
    },
    setSceneLock(value) { sceneLocked = value; },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timeout);
      player.dispose();
    },
  };
}
