import { audioPosition } from "./caption-timing.mjs";

// 2026-12-07 听感复核：35 ms 的提前量小于一个 60 Hz 渲染周期加一次事件循环
// 抖动，任何一块晚到都会把下一块排到 currentTime+35 ms，在连续语音里留下一
// 个洞——听起来像“一顿一顿”。改成 80 ms；相邻块仍然首尾相接，不额外加长。
const HEAD_LEAD_SECONDS = 0.08;
// 相邻块必须至少领先一个渲染量子，否则 startAt 可能落在渲染位置之后。
const MIN_LEAD_SECONDS = 0.01;
// 句末去掉 TTS 流式分段固定追加的静音（interval_silence）。IndexTTS 在
// 最后一段后也会补一段纯零，之前每句结尾都要多等 ~80–200 ms。
const TRIM_TAIL_SECONDS = 0.015;
const TRIM_MAX_SECONDS = 0.25;
const STOP_FADE_SECONDS = 0.008;
const STOP_PROBE_SECONDS = 0.012;
const DEBUG = new URLSearchParams(location.search).has("audiodebug");
const debug = (...args) => { if (DEBUG) console.info("[audio]", ...args); };

function decodePcm(context, { data, sample_rate: rate }, { trimTail = false } = {}) {
  const bytes = atob(data);
  // 16000/24000 是云端 CosyVoice；22050 是实验室 IndexTTS-2.5 的原生采样率。
  // 少放行一个，服务端有音频、页面却只显示字幕——表现就是“模型有回复但没声音”。
  if (!bytes.length || bytes.length % 2 || ![16000, 22050, 24000].includes(rate)) {
    throw new Error("音频块格式无效");
  }
  let count = bytes.length / 2;
  if (trimTail) {
    // 只剪末尾的精确零（流式分段补的静音），保留 15 ms，避免削掉尾音。
    const keep = Math.round(rate * TRIM_TAIL_SECONDS);
    const limit = Math.min(count, Math.round(rate * TRIM_MAX_SECONDS));
    let zeros = 0;
    while (zeros < limit &&
           bytes.charCodeAt((count - 1 - zeros) * 2) === 0 &&
           bytes.charCodeAt((count - 1 - zeros) * 2 + 1) === 0) {
      zeros += 1;
    }
    if (zeros > keep) count -= zeros - keep;
  }
  const audio = context.createBuffer(1, count, rate);
  const samples = audio.getChannelData(0);
  for (let index = 0; index < samples.length; index += 1) {
    const value = bytes.charCodeAt(index * 2) + bytes.charCodeAt(index * 2 + 1) * 256;
    samples[index] = (value >= 32768 ? value - 65536 : value) / 32768;
  }
  return audio;
}

export function createPlayer({ onPlayback, onLevel, onProgress, onError, onTiming = () => {} }) {
  let context;
  let meter;
  let meterReady;
  let interval;
  let active;
  let pending;
  let disposed = false;
  const stopped = new Set();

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

  let sampleBlocks = 0;
  function onSamples({ data: block }) {
    if (DEBUG && sampleBlocks++ < 4) {
      debug("block", { firstSignal: block.firstSignal, level: block.level, observedTo: block.observedTo });
    }
    // 下一句可能已经排进同一条时间线（pending）；按块的时间归属，
    // 避免把新句的开头记到上一句的电平/字幕里。
    const target = pending && block.observedTo >= pending.startAt ? pending : active;
    if (target && block.observedTo > target.startAt) {
      // 低电平的编码噪声不算“开口”：电平太低的块不启动字幕时钟。
      if (block.firstSignal !== null && block.firstSignal >= target.startAt &&
          !(Number.isFinite(block.level) && block.level < 0.01)) {
        target.firstSignal ??= block.firstSignal;
        target.lastSignal = block.lastSignal;
      }
      target.levels.push(block);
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
        requestAtMs: clock.toWall(stop.requestAt),
        lastSignalMs: stop.lastSignal === null ? null : clock.toWall(stop.lastSignal),
        firstSignalMs: stop.firstSignal == null ? null : clock.toWall(stop.firstSignal),
        measured: clock.device && recentSignal && silence && !nextSpeech,
      });
      onPlayback(stop.turn, stop.sentence, "cancelled", stopMs);
    }
  }

  // 下一句的音频已经排在上一句 endAt 之后；到点后把“当前句”切过去，
  // 中间不插 currentTime+提前量 的空洞。字幕/口型/played 统计也一起换句。
  function promote(clock) {
    const previous = active;
    const item = pending;
    pending = undefined;
    active = item;
    if (previous?.started) {
      onPlayback(previous.turn, previous.sentence, "ended", clock.toWall(previous.endAt));
    } else if (previous) {
      onError(previous.turn, previous.sentence, "语音没有可播放的声音");
    }
  }

  function tick() {
    const clock = outputClock();
    if (pending && clock.at >= pending.startAt) promote(clock);
    const sentence = active;
    if (!sentence) return;
    if (sentence.firstSignal !== null && !sentence.started && clock.at >= sentence.firstSignal) {
      sentence.started = true;
      onPlayback(sentence.turn, sentence.sentence, "started", clock.toWall(sentence.firstSignal));
    }
    if (active !== sentence) return;
    let level;
    while (sentence.levels.length && sentence.levels[0].observedTo <= clock.at) {
      level = sentence.levels.shift().level;
    }
    if (sentence.started && level !== undefined) {
      onLevel(sentence.turn, sentence.sentence, level, performance.now());
    }
    // 字幕跟着真正播出来的音频走：elapsed 只累计已播放的音频段，
    // TTS 断流/段间静默期间不会前进；total 是已排队的音频总长。
    if (sentence.started) {
      const played = audioPosition(sentence.segments, clock.at);
      const lead = audioPosition(sentence.segments, sentence.firstSignal);
      // 分子和分母都用“首个人声之后”的区间；否则开头静默会把字幕拖慢，
      // 结束时再一次性补字（验收报告里的结束跳字）。
      onProgress?.(sentence.turn, sentence.sentence, {
        elapsedMs: Math.max(0, played - lead) * 1000,
        totalMs: Math.max(0, sentence.queuedDuration - lead) * 1000,
        final: Boolean(sentence.final),
        at: performance.now(),
      });
    }
    if (sentence.final && clock.at >= sentence.endAt + 0.015) {
      if (pending) {
        promote(clock);
      } else {
        active = null;
        if (sentence.started) {
          onPlayback(sentence.turn, sentence.sentence, "ended", clock.toWall(sentence.endAt));
        } else {
          onError(sentence.turn, sentence.sentence, "语音没有可播放的声音");
        }
      }
    }
  }

  async function enable() {
    if (disposed) throw new Error("播放器已关闭");
    if (!context) {
      context = new AudioContext({ latencyHint: "interactive" });
      meterReady = context.audioWorklet.addModule(new URL("./speech-meter.mjs", import.meta.url));
    }
    await Promise.all([context.resume(), meterReady]);
    debug("enable", { state: context.state, sampleRate: context.sampleRate });
    if (disposed || context.state !== "running") throw new Error("浏览器未启用声音");
    if (!meter) {
      meter = new AudioWorkletNode(context, "avatar-speech-meter", { outputChannelCount: [1] });
      meter.port.onmessage = onSamples;
      meter.connect(context.destination);
      context.addEventListener("statechange", () => {
        if (context.state === "running" || !active) return;
        const { turn, sentence } = active;
        stopSentence(turn, sentence);
        onError(turn, sentence, "声音播放已暂停，已显示字幕。");
      });
      interval = setInterval(tick, 16);
    }
  }

  function queueAudio(frame) {
    if (context?.state !== "running" || !meter) throw new Error("浏览器未启用声音");
    const buffer = decodePcm(context, frame, { trimTail: Boolean(frame.is_last) });
    debug("queue", { rate: frame.sample_rate, duration: buffer.duration, seq: frame.seq });

    const same = (item) => item && item.turn === frame.turn_id
      && item.sentence === frame.sentence_id;
    let sentence = same(active) ? active : same(pending) ? pending : undefined;
    if (!sentence && active) {
      // 上一句的音频已经全部排完（收到 is_last）时，下一句可以直接接在它的
      // endAt 后面，形成一条连续时间线；否则说明上句还没排完，不能插队。
      if (!active.final) throw new Error("前一句语音仍在播放");
      const startAt = Math.max(active.endAt, context.currentTime + MIN_LEAD_SECONDS);
      sentence = pending = {
        turn: frame.turn_id, sentence: frame.sentence_id,
        startAt, endAt: startAt,
        sources: new Set(), levels: [], segments: [], queuedDuration: 0,
        firstSignal: null, lastSignal: null, started: false,
      };
    }
    if (!sentence) {
      const startAt = context.currentTime + HEAD_LEAD_SECONDS;
      sentence = active = {
        turn: frame.turn_id, sentence: frame.sentence_id,
        startAt, endAt: startAt,
        sources: new Set(), levels: [], segments: [], queuedDuration: 0,
        firstSignal: null, lastSignal: null, started: false,
      };
    }

    const source = context.createBufferSource();
    source.buffer = buffer;
    if (!sentence.gain) {
      // 每句一个增益节点：打断时在 8 ms 内淡出，避免在非零采样处硬切出爆音。
      sentence.gain = context.createGain();
      sentence.gain.connect(meter);
    }
    source.connect(sentence.gain);
    sentence.sources.add(source);
    source.onended = () => {
      sentence.sources.delete(source);
      source.disconnect();
    };
    const now = context.currentTime;
    // 连续块首尾相接；如果块晚到（endAt 已经追平当前时间），重建 80 ms 提前量，
    // 而不是永远贴着 35 ms 的最小缓冲跑。
    const startAt = sentence.endAt > now + MIN_LEAD_SECONDS ? sentence.endAt : now + HEAD_LEAD_SECONDS;
    source.start(startAt);
    sentence.segments.push({ startAt, duration: buffer.duration });
    sentence.queuedDuration += buffer.duration;
    sentence.endAt = startAt + buffer.duration;
    sentence.final = frame.is_last;
  }

  function halt(item) {
    if (!item) return false;
    const now = context.currentTime;
    if (item.gain) {
      item.gain.gain.cancelScheduledValues(now);
      item.gain.gain.setValueAtTime(item.gain.gain.value, now);
      item.gain.gain.linearRampToValueAtTime(0, now + STOP_FADE_SECONDS);
    }
    if (item.started) {
      stopped.add({
        turn: item.turn, sentence: item.sentence, requestAt: now,
        lastSignal: item.lastSignal, firstSignal: item.firstSignal,
      });
    }
    for (const source of item.sources) {
      try { source.stop(now + STOP_FADE_SECONDS + 0.002); } catch { /* already stopped */ }
    }
    return true;
  }

  function matches(item, turn, sentence) {
    return Boolean(item) && item.turn === turn
      && (sentence === undefined || item.sentence === sentence);
  }

  function stopSentence(turn, sentence) {
    if (matches(active, turn, sentence)) {
      const item = active;
      active = undefined;
      halt(item);
    }
    if (matches(pending, turn, sentence)) {
      const item = pending;
      pending = undefined;
      halt(item);
    }
  }

  return {
    enable,
    queueAudio,
    stopSentence,
    stopTurn: stopSentence,
    dispose() {
      disposed = true;
      if (active) stopSentence(active.turn);
      stopped.clear();
      clearInterval(interval);
      meter?.disconnect();
      context?.close().catch(() => {});
    },
  };
}
