// Generation-gated voice preview controller.
//
// Only the newest request generation may update status, create an audio
// source, or call play(). Stale responses (late fetch/blob/play) are dropped
// without touching the active source. At most one preview source is active at
// any moment; stop() aborts pending work and revokes the active object URL.
const now = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
const clampGain = (value) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
};

export function createVoicePreviewController(options = {}) {
  const fetchImpl = options.fetchImpl || ((...args) => fetch(...args));
  const createObjectURL = options.createObjectURL || ((blob) => URL.createObjectURL(blob));
  const revokeObjectURL = options.revokeObjectURL || ((url) => URL.revokeObjectURL(url));
  const createAudio = options.createAudio || ((url) => new Audio(url));
  const createAbortController = options.createAbortController
    || (() => (typeof AbortController === 'function' ? new AbortController() : null));
  const getGain = options.getGain || (() => 1);
  const setStatus = options.setStatus || (() => {});

  let generation = 0;
  let pending = null;
  let active = null;
  let status = '';
  const history = [];
  const stats = {
    requests: 0, staleIgnored: 0, aborts: 0, revokes: 0,
    audioStarts: 0, audioStops: 0, mutedStops: 0,
  };
  const stopCalls = [];

  function emitStatus(text, meta = {}) {
    status = String(text || '');
    history.push({ at: now(), text: status, ...meta });
    try { setStatus(status, meta); } catch (error) { /* UI callback must not break audio */ }
  }

  function releaseEntry(entry) {
    if (!entry || entry.released) return;
    entry.released = true;
    try {
      if (entry.onEnded && typeof entry.audio.removeEventListener === 'function') {
        entry.audio.removeEventListener('ended', entry.onEnded);
      }
    } catch (error) { /* ignore */ }
    try { entry.audio.pause?.(); } catch (error) { /* ignore */ }
    try {
      if (entry.url && !entry.urlRevoked) {
        entry.urlRevoked = true;
        revokeObjectURL(entry.url);
        stats.revokes += 1;
      }
    } catch (error) { /* ignore */ }
  }

  function releaseActive() {
    const entry = active;
    active = null;
    releaseEntry(entry);
  }

  function stop(reason = 'stop') {
    generation += 1;
    stopCalls.push({ reason: String(reason), at: now(), generation });
    if (pending) {
      const request = pending;
      pending = null;
      try { request.controller?.abort?.(); } catch (error) { /* ignore */ }
      stats.aborts += 1;
    }
    if (active) {
      stats.audioStops += 1;
      releaseActive();
    }
    return snapshot();
  }

  async function play(id, name) {
    stop('superseded');
    const gen = ++generation;
    const controller = createAbortController();
    const request = { gen, id: String(id), name: String(name || id), controller };
    pending = request;
    stats.requests += 1;
    emitStatus('正在调用真实 TTS 生成「' + request.name + '」试听…', { kind: 'loading', gen, id: request.id });

    const stale = () => gen !== generation;

    try {
      const response = await fetchImpl('/api/voices/' + encodeURIComponent(request.id) + '/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
        signal: controller ? controller.signal : undefined,
      });
      if (stale()) {
        stats.staleIgnored += 1;
        return { ok: false, stale: true };
      }
      if (!response || !response.ok) {
        let message = '当前语音服务暂不可用。';
        try {
          const data = await response.json();
          message = (data && data.error && data.error.message) || message;
        } catch (error) { /* keep default */ }
        if (stale()) {
          stats.staleIgnored += 1;
          return { ok: false, stale: true };
        }
        if (pending === request) pending = null;
        emitStatus('试听失败：' + message, { kind: 'error', gen, id: request.id });
        return { ok: false, stale: false, status: response ? response.status : 0 };
      }
      const blob = await response.blob();
      if (stale()) {
        stats.staleIgnored += 1;
        return { ok: false, stale: true };
      }
      if (pending === request) pending = null;

      const gain = clampGain(getGain());
      if (gain <= 0) {
        stats.mutedStops += 1;
        emitStatus('已静音：主音量或人声音量为 0，试听不会出声', { kind: 'muted', gen, id: request.id, gain: 0 });
        return { ok: true, muted: true, stale: false, volume: 0, id: request.id, name: request.name };
      }

      let url;
      try {
        url = createObjectURL(blob);
      } catch (error) {
        emitStatus('试听失败：浏览器未能播放语音或网络不可用。', { kind: 'error', gen, id: request.id });
        return { ok: false, stale: false };
      }
      if (stale()) {
        try { revokeObjectURL(url); stats.revokes += 1; } catch (error) { /* ignore */ }
        stats.staleIgnored += 1;
        return { ok: false, stale: true };
      }
      if (active) {
        stats.audioStops += 1;
        releaseActive();
      }
      const audio = createAudio(url);
      try { audio.volume = gain; } catch (error) { /* ignore */ }
      const entry = { gen, id: request.id, name: request.name, url, audio, onEnded: null, released: false, urlRevoked: false };
      active = entry;
      entry.onEnded = () => {
        if (gen !== generation || active !== entry) return;
        releaseActive();
        emitStatus('试听结束：' + request.name, { kind: 'ended', gen, id: request.id });
      };
      if (typeof audio.addEventListener === 'function') audio.addEventListener('ended', entry.onEnded);
      try {
        const result = audio.play();
        if (result && typeof result.then === 'function') await result;
      } catch (error) {
        if (gen === generation && active === entry) {
          releaseActive();
          emitStatus(
            error && error.name === 'AbortError' ? '试听已取消' : '试听失败：浏览器未能播放语音或网络不可用。',
            { kind: 'error', gen, id: request.id },
          );
        }
        return { ok: false, stale: stale(), volume: gain };
      }
      if (stale() || active !== entry) {
        // This request lost the race while play() was pending. Release only
        // its own audio object; never touch whichever source is active now.
        releaseEntry(entry);
        stats.staleIgnored += 1;
        return { ok: false, stale: true, volume: gain };
      }
      stats.audioStarts += 1;
      const pct = Math.round(gain * 100);
      const suffix = gain < 1 ? ' · 音量 ' + pct + '%' : '';
      emitStatus('正在试听：' + request.name + '（真实 TTS' + suffix + '）', {
        kind: 'playing', gen, id: request.id, gain, volume: gain,
      });
      return { ok: true, muted: false, stale: false, volume: gain, id: request.id, name: request.name };
    } catch (error) {
      if (pending === request) pending = null;
      if (stale()) {
        stats.staleIgnored += 1;
        return { ok: false, stale: true };
      }
      emitStatus(
        error && error.name === 'AbortError' ? '试听已取消' : '试听失败：浏览器未能播放语音或网络不可用。',
        { kind: 'error', gen, id: request.id },
      );
      return { ok: false, stale: false };
    }
  }

  function setGain(value) {
    const gain = clampGain(value);
    if (!active) return;
    if (gain <= 0) {
      stats.audioStops += 1;
      stats.mutedStops += 1;
      const entry = active;
      releaseActive();
      emitStatus('已静音：主音量或人声音量为 0，试听不会出声', { kind: 'muted', gen: entry.gen, id: entry.id, gain: 0 });
      return;
    }
    try { active.audio.volume = gain; } catch (error) { /* ignore */ }
    const entry = active;
    const pct = Math.round(gain * 100);
    const suffix = gain < 1 ? ' · 音量 ' + pct + '%' : '';
    emitStatus('正在试听：' + entry.name + '（真实 TTS' + suffix + '）', {
      kind: 'playing', gen: entry.gen, id: entry.id, gain, volume: gain, updated: true,
    });
  }

  function busy() { return !!(pending || active); }

  function snapshot() {
    return {
      generation,
      status,
      pending: pending ? { gen: pending.gen, id: pending.id, name: pending.name, aborted: !!(pending.controller && pending.controller.signal && pending.controller.signal.aborted) } : null,
      active: active ? { gen: active.gen, id: active.id, name: active.name, url: active.url, volume: active.audio ? active.audio.volume : null } : null,
      stats: { ...stats, stopCalls: stopCalls.map((x) => ({ ...x })) },
      history: history.map((x) => ({ ...x })),
    };
  }

  return { play, stop, setGain, busy, snapshot, status: () => status };
}
