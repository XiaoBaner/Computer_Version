const BUFFER_SECONDS = 0.035;
const STOP_PROBE_SECONDS = 0.012;
// Autoplay refusal can leave AudioContext.resume() pending forever. Bound the
// enable handshake so the page can report refusal/disable TTS and retry after
// the next user gesture instead of wedging the voice toggle button.
const ENABLE_TIMEOUT_MS = 400;

function codedError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function decodePcm(context, { data, sample_rate: rate }) {
  let bytes;
  try {
    bytes = atob(data);
  } catch {
    throw codedError("音频块格式无效", "AUDIO_INVALID");
  }
  if (!bytes.length || bytes.length % 2 || ![16000, 22050, 24000].includes(rate)) {
    throw codedError("音频块格式无效", "AUDIO_INVALID");
  }
  const audio = context.createBuffer(1, bytes.length / 2, rate);
  const samples = audio.getChannelData(0);
  for (let index = 0; index < samples.length; index += 1) {
    const value = bytes.charCodeAt(index * 2) + bytes.charCodeAt(index * 2 + 1) * 256;
    samples[index] = (value >= 32768 ? value - 65536 : value) / 32768;
  }
  return audio;
}

export function createPlayer({ onPlayback, onLevel, onError, onTiming = () => {} }) {
  let context;
  let meter;
  let meterReady;
  let interval;
  let active;
  let disposed = false;
  let gain;
  let targetVolume = 1;
  const stopped = new Set();
  // 每句已排期音频块的输入采样映射（A057）：n0/N/r/startAt 与实际排期一致。
  // 只保留最近两句，内存有界；查询按“时间范围 + 句键”定位，不依赖最后一块。
  const blockLedger = new Map();
  const MAX_BLOCKS_PER_SENTENCE = 512;
  const MAX_LEDGER_SENTENCES = 2;

  function registerBlock(block) {
    const key = JSON.stringify([block.turn, block.sentence]);
    let record = blockLedger.get(key);
    if (!record) {
      record = { turn: block.turn, sentence: block.sentence, blocks: [] };
      blockLedger.set(key, record);
    }
    record.blocks.push(block);
    while (record.blocks.length > MAX_BLOCKS_PER_SENTENCE) record.blocks.shift();
    while (blockLedger.size > MAX_LEDGER_SENTENCES) {
      blockLedger.delete(blockLedger.keys().next().value);
    }
  }

  // 以输出时间 t 查询覆盖该时刻的块，返回句内源采样号：
  // n0 + min(N-1, floor((t-startAt) * r))；断流空洞无有效块，返回 underrun。
  function positionAt(turn, sentence, time = outputClock().at) {
    const t = Number(time);
    const key = JSON.stringify([turn, sentence]);
    const record = blockLedger.get(key);
    const empty = { turn, sentence, sample: null, offset: null, n0: null, N: null, rate: null,
      blockStart: null, blockEnd: null, blockSeq: null, underrun: true, time: t };
    if (!record || !Number.isFinite(t)) return empty;
    for (let index = record.blocks.length - 1; index >= 0; index -= 1) {
      const block = record.blocks[index];
      if (t >= block.startAt && t < block.endAt) {
        const offset = Math.floor((t - block.startAt) * block.r + 1e-9);
        const clamped = Math.max(0, Math.min(block.N - 1, offset));
        return {
          turn, sentence, sample: block.n0 + clamped, offset: clamped,
          n0: block.n0, N: block.N, rate: block.r,
          blockStart: block.startAt, blockEnd: block.endAt, blockSeq: block.seq,
          underrun: false, time: t,
        };
      }
    }
    return empty;
  }

  function outputClock() {
    const time = performance.now();
    const stamp = context.getOutputTimestamp?.();
    if (stamp?.performanceTime > 0) {
      return {
        at: stamp.contextTime + Math.max(0, time - stamp.performanceTime) / 1000,
        toWall: (seconds) => stamp.performanceTime + (seconds - stamp.contextTime) * 1000,
        device: true,
      };
    }
    const at = context.currentTime - context.baseLatency - (context.outputLatency ?? 0);
    return { at, toWall: (seconds) => time + (seconds - at) * 1000, device: false };
  }

  function onSamples({ data: block }) {
    if (active && block.observedTo > active.startAt) {
      if (block.firstSignal !== null && block.firstSignal >= active.startAt) {
        active.firstSignal ??= block.firstSignal;
        active.lastSignal = block.lastSignal;
      }
      active.levels.push(block);
    }

    for (const stop of stopped) {
      if (block.observedTo <= stop.requestAt) continue;
      const nextSpeech = active && block.observedTo > active.startAt;
      if (block.lastSignal !== null && !nextSpeech) {
        stop.lastSignal = block.lastSignal;
      }
      const silence = block.observedTo - Math.max(stop.requestAt, stop.lastSignal ?? 0) >= STOP_PROBE_SECONDS;
      if (!silence && !nextSpeech && block.observedTo < stop.requestAt + 0.3) continue;
      stopped.delete(stop);
      const clock = outputClock();
      const recentSignal = stop.lastSignal !== null && stop.lastSignal >= stop.requestAt - 0.070;
      const stopMs = clock.toWall(recentSignal ? stop.lastSignal : stop.requestAt);
      onTiming({
        type: "audio-stopped",
        turnId: stop.turn,
        sentenceId: stop.sentence,
        tMs: stopMs,
        measured: clock.device && recentSignal && silence && !nextSpeech,
      });
      onPlayback(stop.turn, stop.sentence, "cancelled", stopMs);
    }
  }

  function tick() {
    const sentence = active;
    if (!sentence) return;
    const clock = outputClock();
    if (sentence.firstSignal !== null && !sentence.started && clock.at >= sentence.firstSignal) {
      sentence.started = true;
      // Pass the first measured block level (when already available) so the
      // consumer does not pre-open the mouth for a weak blip below the voiced
      // threshold; callers/tests without it keep the legacy started hint.
      const firstLevel = sentence.levels[0]?.level;
      onPlayback(sentence.turn, sentence.sentence, "started", clock.toWall(sentence.firstSignal),
        Number.isFinite(firstLevel) ? firstLevel : undefined);
    }
    if (active !== sentence) return;
    let level, tone;
    while (sentence.levels.length && sentence.levels[0].observedTo <= clock.at) {
      ({ level, tone } = sentence.levels.shift());
    }
    if (sentence.started) {
      const position = positionAt(sentence.turn, sentence.sentence, clock.at);
      if (position.underrun) {
        // 排期空洞：不推进源采样号，立即闭口并交给声音驱动兜底。
        onLevel(sentence.turn, sentence.sentence, 0, performance.now(), 0.45, position);
      } else if (level !== undefined) {
        onLevel(sentence.turn, sentence.sentence, level, performance.now(), tone, position);
      }
    }
    if (sentence.final && clock.at >= sentence.endAt + 0.015) {
      active = null;
      if (sentence.started) {
        onPlayback(sentence.turn, sentence.sentence, "ended", clock.toWall(sentence.endAt));
      } else {
        releaseSources(sentence, true);
        onError(sentence.turn, sentence.sentence, "语音没有可播放的声音，已显示字幕。", "TTS_SILENT");
      }
    }
  }

  function bounded(promise) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(codedError("浏览器未启用声音", "AUDIO_SUSPENDED")),
        ENABLE_TIMEOUT_MS,
      );
    });
    return Promise.race([Promise.resolve(promise), timeout])
      .finally(() => clearTimeout(timer));
  }

  async function enable() {
    if (disposed) throw new Error("播放器已关闭");
    if (!context) {
      const current = new AudioContext({ latencyHint: "interactive" });
      context = current;
      const loading = current.audioWorklet.addModule(
        new URL("./speech-meter.mjs", import.meta.url),
      );
      const ready = Promise.resolve(loading).catch((error) => {
        // A failed module load owns nothing usable; drop it so the next
        // gesture can retry with a fresh context instead of a cached rejection.
        if (context === current) {
          context = undefined;
          meterReady = undefined;
        }
        try { current.close?.(); } catch { /* already closed */ }
        throw error;
      });
      meterReady = ready;
    }
    let ready;
    try {
      ready = await bounded(Promise.all([context.resume(), meterReady]));
    } catch (error) {
      if (error?.code === "AUDIO_SUSPENDED" || error instanceof Error) throw error;
      throw codedError("浏览器未启用声音", "AUDIO_SUSPENDED");
    }
    if (disposed) throw new Error("播放器已关闭");
    if (!ready || context.state !== "running") {
      throw codedError("浏览器未启用声音", "AUDIO_SUSPENDED");
    }
    if (!meter) {
      meter = new AudioWorkletNode(context, "avatar-speech-meter", { outputChannelCount: [1] });
      meter.port.onmessage = onSamples;
      gain = context.createGain();
      gain.gain.value = targetVolume;
      meter.connect(gain);
      gain.connect(context.destination);
      context.addEventListener("statechange", () => {
        if (context.state === "running" || !active) return;
        const { turn, sentence } = active;
        stopSentence(turn, sentence);
        onError(turn, sentence, "声音播放已暂停，已显示字幕。", "AUDIO_SUSPENDED");
      });
      interval = setInterval(tick, 16);
    }
  }

  function queueAudio(frame) {
    if (context?.state !== "running" || !meter) {
      throw codedError("浏览器未启用声音", "AUDIO_SUSPENDED");
    }
    const buffer = decodePcm(context, frame);
    const next = context.currentTime + BUFFER_SECONDS;
    active ??= {
      turn: frame.turn_id, sentence: frame.sentence_id, startAt: next, endAt: next,
      sources: new Set(), levels: [], firstSignal: null, lastSignal: null, started: false,
      inputSamples: 0, blockSeq: 0,
    };
    if (active.turn !== frame.turn_id || active.sentence !== frame.sentence_id) {
      throw codedError("前一句语音仍在播放", "AUDIO_BUSY");
    }
    const sentence = active;
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(meter);
    sentence.sources.add(source);
    source.onended = () => {
      sentence.sources.delete(source);
      try { source.disconnect(); } catch { /* already released */ }
    };
    const startAt = sentence.endAt > context.currentTime ? sentence.endAt : next;
    source.start(startAt);
    const samples = buffer.length ?? buffer.getChannelData(0).length;
    const rate = Number(buffer.sampleRate ?? buffer.rate ?? frame.sample_rate);
    const block = {
      turn: frame.turn_id, sentence: frame.sentence_id, seq: sentence.blockSeq,
      n0: sentence.inputSamples, N: samples, r: rate, startAt, endAt: startAt + buffer.duration,
    };
    sentence.blockSeq += 1;
    sentence.inputSamples += samples;
    registerBlock(block);
    sentence.endAt = startAt + buffer.duration;
    sentence.final = frame.is_last;
  }

  function releaseSources(sentence, stop) {
    // Stop + disconnect + clear every scheduled source so a stopped/error turn
    // keeps no live nodes that could play into the next turn.
    for (const source of [...sentence.sources]) {
      sentence.sources.delete(source);
      source.onended = null;
      if (stop) {
        try { source.stop(); } catch { /* already ended */ }
      }
      try { source.disconnect(); } catch { /* already disconnected */ }
    }
  }

  function stopSentence(turn, sentence) {
    if (!active || active.turn !== turn || (sentence !== undefined && active.sentence !== sentence)) return;
    const item = active;
    active = null;
    if (item.started) {
      stopped.add({
        turn, sentence: item.sentence, requestAt: context.currentTime, lastSignal: item.lastSignal,
      });
    }
    releaseSources(item, true);
  }

  return {
    enable,
    positionAt,
    setVolume(value) {
      const next = Math.max(0, Math.min(1, Number(value)));
      if (!Number.isFinite(next)) return;
      targetVolume = next;
      if (gain) gain.gain.value = targetVolume;
    },
    queueAudio,
    stopSentence,
    stopTurn: stopSentence,
    dispose() {
      disposed = true;
      if (active) stopSentence(active.turn);
      stopped.clear();
      blockLedger.clear();
      clearInterval(interval);
      meter?.disconnect();
      gain?.disconnect();
      context?.close().catch(() => {});
    },
  };
}
