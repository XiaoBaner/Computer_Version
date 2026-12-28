// The server can already be "speaking" while the browser still buffers.
// Only the player's started callback owns the speaking visual.
export function dialogueCue(view, speechOn) {
  const progress = view.replyProgress;
  const lines = progress?.lines || [];
  const state = view.state;
  if (view.connected === false) return 'offline';
  if (state === 'closing') return 'closing';
  if (state === 'interrupting' || state === 'cancelling') return 'stopping';
  if (state === 'interrupted') return 'interrupted';
  if (view.playback && !progress?.interrupted && lines.some(line => line.status === 'started')) return 'speaking';
  if (view.transcriptDraft || state === 'listening' && (progress?.interrupted || progress?.turn !== view.turn)) return 'listening';
  if (progress?.interrupted || progress?.status === 'cancelled') return 'interrupted';
  const played = lines.some(line => line.status === 'ended');
  if (view.voiceQueued) return played ? 'pause' : 'buffering';
  if (lines.some(line => line.status === 'failed')) return 'degraded';
  if (view.streaming || state === 'streaming' && !view.streamFinal) return 'writing';
  // A silent policy reply can be shown with speech enabled. It must never
  // become "buffering" just because the session has a voice selected.
  if (lines.some(line => line.status === 'shown')) return 'caption';
  if (played) return 'finished';
  if (state === 'listening') return 'listening';
  if (state === 'preparing' && !view.streamText) return 'thinking';
  if (state === 'tts_preparing' || state === 'speaking' || view.streamText) {
    return speechOn ? 'buffering' : 'caption';
  }
  return view.caption ? 'caption' : 'idle';
}

export const CUE_LABELS = Object.freeze({
  thinking:'思考中', writing:'文字生成中', buffering:'语音准备中', speaking:'正在说',
  pause:'句间停顿', finished:'已播完', stopping:'打断中', interrupted:'已打断',
  degraded:'语音暂不可用 · 已转字幕', caption:'仅字幕', listening:'在听',
  idle:'等待回应', offline:'未连接', closing:'会话已结束',
});

// A playback receipt sets the replay state to listening after *each* sentence,
// even when another sentence is buffered. Keep the microphone's echo gate
// armed between sentences without changing the displayed cue or the replay.
export function effectiveAudioState(view) {
  const state = view?.state || 'ready';
  if (!view || view.connected === false || view.replyProgress?.interrupted
      || ['interrupting', 'interrupted', 'cancelling', 'closing'].includes(state)) return state;
  if (view.playback) return 'speaking';
  return view.voiceQueued ? 'tts_preparing' : state;
}

// A mouth aperture, not an RMS waveform. Never synthesize activity during
// underruns, lip closures, disconnects or a cancelled turn.
export function speakingLevel(view) {
  if (!view.playback || view.connected === false || view.mouth === 'closed'
      || view.mouth === 'pressed' || view.replyProgress?.interrupted
      || ['interrupting', 'interrupted', 'cancelling', 'closing'].includes(view.state)) return 0;
  return Number.isFinite(view.mouthLevel) ? Math.max(0, Math.min(1, view.mouthLevel)) : 0;
}

// Preserve already approved characters across delta updates. A sentence
// change, correction or new turn must replace the text rather than append it.
export function captionPatch(previous, turn, text) {
  if (previous?.turn === turn && previous?.text === text) return null;
  const append = !!previous?.text && previous.turn === turn && text.startsWith(previous.text);
  return { append, value: append ? text.slice(previous.text.length) : text };
}

// reply.delta is cumulative for this turn, whereas replyProgress.lines
// appears one sentence at a time as the player starts, stops or falls back.
// The player owns emphasis, never the contents of the transcript.
export function captionText(view, previous = null) {
  const progress = view.replyProgress;
  const turn = view.turn || progress?.turn || null;
  const same = !!turn && turn === previous?.turn;
  const delivered = !progress?.turn || progress.turn === turn
    ? (progress?.lines || []).map(line=>line.text || '').join('') : '';
  const delta = view.streamText || '';
  const merged = delivered && (!delta || delivered.startsWith(delta)) ? delivered : delta;
  const current = merged || (progress && progress.turn !== turn ? '' : view.caption || '');
  if (same && previous.text.startsWith(current)) return previous.text;
  return current;
}

// Keep the production stage conversational. Numeric player telemetry stays in
// the demo view. Never imply the microphone is live on a text-only session.
export function conversationLabel(cue, name, hasText, draft) {
  if (draft) return '正在听';
  if (cue === 'offline') return '连接已断开';
  if (cue === 'closing') return '对话已结束';
  if (cue === 'interrupted' || cue === 'stopping') return '已暂停回复';
  if (cue === 'degraded') return '语音暂不可用，已切换到文字';
  if (!hasText && ['thinking','writing','buffering'].includes(cue)) return name + ' 在想';
  if (!hasText && cue === 'listening') return '等你继续';
  return name;
}

// The browser player, not the transport's transient "listening" receipt,
// owns the music/ambience duck. Keep it across sentence boundaries.
export function conversationMixState(view, speechOn) {
  const cue = dialogueCue(view, speechOn);
  if (cue === 'speaking' || cue === 'pause' || (speechOn && cue === 'buffering')) return 'speaking';
  if (speechOn && cue === 'writing' && view.replyProgress?.lines?.some(line => line.status === 'ended')) return 'speaking';
  return view.state;
}
