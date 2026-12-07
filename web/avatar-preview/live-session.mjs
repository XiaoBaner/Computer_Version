import { createPlayer as createBrowserPlayer } from "./player.mjs";
import { applyFrame, createReplay } from "./replay.mjs";
import { revealCount, segmentGraphemes, timingWeights } from "./caption-timing.mjs";

const keyOf = (turn, sentence) => JSON.stringify([turn, sentence]);
// 与 contracts/timing 的口径一致：浏览器必须比服务端晚放弃，否则服务端还在
// 等实验室时页面先判超时，出现“文字在、声音被丢”。
const playbackTimeout = 40000;
const firstAudioTimeout = 20000;
const MOUTH_ATTACK_MS = 22;
const MOUTH_RELEASE_MS = 45;
const MOUTH_SILENT_LEVEL = 0.025;
const MOUTH_FULL_OPEN_LEVEL = 0.70;
const MOUTH_STEPS = 32;
const DEBUG = new URLSearchParams(location.search).has("audiodebug");
const debug = (...args) => { if (DEBUG) console.info("[audio-session]", ...args); };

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
  let transcript = "";
  let caption = null;
  // /user 的聊天气泡只显示“已经说出来的部分”：已完成句子 + 当前这句的字幕。
  let spokenTurn = null;
  let spokenParts = [];
  const spokenKeys = new Set();
  let sceneBase = bootstrap.scene_id;
  let sceneTurn;
  let sceneLocked = false;
  let speakingExpression;
  view.scene = sceneBase;

  const player = createPlayer({
    onPlayback, onLevel, onProgress, onError: fallback, onTiming: reportTiming,
  });

  // 浏览器侧的两个真实指标：reply.text 到达→开口（queue/first sound），
  // 以及请求停声→最后一个有声采样（stopped）。都按 turn/sentence/request_id
  // 回传，服务端落 JSONL；measured=false 的不混入实测分位。
  function reportTiming(event) {
    onTiming(event);
    if (disposed || event?.type !== "audio-stopped") return;
    const entry = queue.get(keyOf(event.turnId, event.sentenceId));
    emit("reply.playback", {
      turn_id: event.turnId, sentence_id: event.sentenceId,
      state: "cancelled", t_ms: Math.max(0, Math.round(event.tMs ?? 0)),
      request_id: entry?.requestId,
      queue_ms: entry?.textAt ? Math.max(0, Math.round((event.requestAtMs ?? event.tMs) - entry.textAt)) : undefined,
      stopped_ms: Math.max(0, Math.round((event.tMs ?? 0) - (event.requestAtMs ?? event.tMs ?? 0))),
      measured: Boolean(event.measured),
    });
  }
  const head = () => queue.values().next().value;
  const spokenText = () => spokenParts.join("") + (caption && !caption.done ? view.caption : "");
  const publish = (change) => onView({
    ...view, mouth, mouthLevel, transcript, connected,
    spoken: { turn: spokenTurn, text: spokenText() },
  }, change);
  const reduce = (message) => applyFrame(view, { message });
  const message = (type, fields) => ({ ...fields, v: 1, type, session_id: bootstrap.session_id });
  const emit = (type, fields) => connected && !disposed && send(message(type, fields)) !== false;
  const readyFields = () => ({ audio_output: audioOutput, ...(voiceId ? { voice: voiceId } : {}) });

  function receipt(turn, sentence, state, time = performance.now(), extra = {}) {
    const token = JSON.stringify([turn, sentence, state]);
    if (receipts.has(token)) return;
    receipts.add(token);
    emit("reply.playback", {
      turn_id: turn, sentence_id: sentence, state,
      t_ms: Math.max(0, Math.round(time)), ...extra,
    });
  }

  function clearCaption() {
    caption = null;
    view.caption = "";
  }

  function clearSpoken() {
    spokenTurn = null;
    spokenParts = [];
    spokenKeys.clear();
    // 舞台字幕和气泡必须一起清；只清气泡会让新轮 preparing 时还挂着旧轮整句。
    clearCaption();
  }

  function resetSpoken(turn) {
    if (spokenTurn === turn) return;
    spokenTurn = turn;
    spokenParts = [];
    spokenKeys.clear();
    clearCaption();
  }

  function commitSpoken(entry) {
    if (!entry?.text || spokenKeys.has(entry.key)) return;
    resetSpoken(entry.turn);
    spokenKeys.add(entry.key);
    spokenParts.push(entry.text);
  }

  function complete(entry, state, time) {
    queue.delete(entry.key);
    clearTimeout(timeout);
    mouth = "closed";
    mouthLevel = 0;
    reduce(message("reply.playback", { turn_id: entry.turn, sentence_id: entry.sentence, state }));
    commitSpoken(entry);
    if (caption?.key === entry.key) caption = null;
    view.playback = null;
    view.sentences.delete(entry.key);
    publish();
    receipt(entry.turn, entry.sentence, state, time);
    pump();
  }

  function beginCaption(entry) {
    const text = entry.text ?? "";
    const chars = segmentGraphemes(text);
    caption = {
      key: entry.key,
      turn: entry.turn,
      text,
      chars,
      weights: timingWeights(chars),
      shown: 0,
      duration: 0,
      final: false,
      done: false,
    };
    view.caption = "";
  }

  function finishCaption(key) {
    if (!caption || caption.key !== key) return;
    caption.shown = caption.chars.length;
    caption.done = true;
    view.caption = caption.text;
  }

  // 字幕按“已播放音频”逐字出现；非 final 阶段留尾巴，final 后按真实时长校准。
  function onProgress(turn, sentence, { elapsedMs = 0, totalMs = 0, final = false } = {}) {
    if (disposed || !caption || caption.done || caption.key !== keyOf(turn, sentence)) return;
    if (final && totalMs > 0) {
      caption.final = true;
      caption.duration = totalMs;
    }
    const target = revealCount(caption.chars, caption.weights, {
      elapsedMs,
      totalMs: caption.duration,
      final: caption.final,
      shown: caption.shown,
    });
    if (target <= caption.shown) return;
    caption.shown = target;
    view.caption = caption.chars.slice(0, target).join("");
    publish("caption");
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
      beginCaption(entry);
      publish();
      const textAt = entry.textAt ?? time;
      receipt(turn, sentence, state, time, {
        request_id: entry.requestId,
        queue_ms: Math.max(0, Math.round(time - textAt)),
        first_sound_ms: Math.max(0, Math.round(time - textAt)),
      });
    } else if (state === "ended") {
      spoken.delete(key);
      finishCaption(key);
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
    debug("mouth", mouth, Number(smoothedLevel.toFixed(3)));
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
        entry.received ? playbackTimeout : firstAudioTimeout,
      );
    }
    // 本句音频已全部交给播放器（收到 is_last），但还在播：下一句已经到达的
    // 块直接排到同一条时间线上。否则要等 ended 轮询（16 ms）再加 80 ms 提前量，
    // 每句之间固定多出一次停顿，听起来一句一句地往外蹦。
    if (head() === entry && entry.final) {
      const next = Array.from(queue.values()).find((item) => item !== entry);
      if (next?.voice && !next.fallback) {
        try {
          while (next.frames.length) player.queueAudio(next.frames.shift());
        } catch {
          fallback(next.turn, next.sentence, "语音播放失败，已显示字幕。");
        }
      }
    }
  }

  function cancelTurn(turn, reason, notify) {
    if (!turn || view.cancelled.has(turn)) return "already_cancelled";
    const result = reduce(message("turn.cancel", { turn_id: turn, reason }));
    // 旧轮的音频/字幕一起撤掉；新轮还没开始时就该看到空字幕。
    if (caption?.turn === turn) clearCaption();
    const changedHead = head()?.turn === turn;
    for (const [key, entry] of queue) {
      if (entry.turn !== turn) continue;
      queue.delete(key);
      view.sentences.delete(key);
    }
    if (view.turn === turn) {
      mouth = "closed";
      mouthLevel = 0;
      caption = null;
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
      if (event.state === "speaking") {
        if (turn === view.turn) speakingExpression = event.expression;
      } else if (event.state !== "interrupted" && turn !== view.turn) {
        if (head()?.turn === view.turn) cancelTurn(view.turn, "next_turn", false);
        speakingExpression = undefined;
        view.notice = "";
      }
    }
    if (event.type === "reply.text" && receivedText.has(key)) return;
    // 用户的新输入到达：上一轮的累计文本立即作废，避免用户气泡后面又冒出一段旧问候。
    if (event.type === "transcript" && event.is_final) clearSpoken();
    // 新话轮开始：上一轮已经播完的累计文本不能再当作本轮气泡的内容。
    if (event.type === "turn.state" && turn && turn !== spokenTurn
        && ["listening", "preparing", "waiting"].includes(event.state)) {
      resetSpoken(turn);
    }
    const result = reduce(event);
    onEvent(event, result);
    if (result !== "handle") return;

    switch (event.type) {
      case "reply.text": {
        receivedText.add(key);
        resetSpoken(turn);
        const wasEmpty = queue.size === 0;
        debug("reply.text", { audioOutput, sentence: event.sentence_id, queue: queue.size });
        queue.set(key, {
          key, turn, sentence: event.sentence_id, text: event.text,
          voice: audioOutput && event.speechable !== false, nextSeq: 0, frames: [],
          requestId: event.request_id, textHash: event.text_sha256,
          textAt: performance.now(),
        });
        if (wasEmpty) pump();
        break;
      }
      case "reply.audio": {
        const entry = queue.get(key);
        if (DEBUG && (!entry || !entry.voice)) {
          debug("audio.drop", { hasEntry: Boolean(entry), voice: entry?.voice, seq: event.seq });
        }
        if (!entry?.voice || entry.fallback || entry.final || event.seq < entry.nextSeq) return;
        // 音频必须属于这句话：request_id 与文本哈希任一不符，宁可显示字幕也
        // 不能把上一句/另一句的声音接到当前字幕上。
        if ((entry.requestId && event.request_id !== entry.requestId)
            || (entry.textHash && event.text_sha256 !== entry.textHash)) {
          fallback(turn, event.sentence_id, "语音与字幕不一致，已显示字幕。");
          return;
        }
        if (event.seq !== entry.nextSeq || (entry.rate && entry.rate !== event.sample_rate)) {
          fallback(turn, event.sentence_id, "语音块不完整，已显示字幕。");
          return;
        }
        entry.nextSeq += 1;
        entry.rate = event.sample_rate;
        entry.final = event.is_last;
        entry.received = true;
        entry.frames.push(event);
        // 当前句已经全部排完时，下一句的块到达也要立刻泵一次，才能接在
        // 上句 endAt 后面；否则这里只认 head()，下一句会一直等到 ended。
        if (entry === head() || head()?.final) pump();
        return;
      }
      case "session.error":
        if (["TTS_UNAVAILABLE", "AUDIO_GAP"].includes(event.code) && event.sentence_id) {
          fallback(turn, event.sentence_id, event.message);
        }
        break;
      case "transcript":
        transcript = event.text;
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
      debug("setVoice", { value, audioOutput });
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
