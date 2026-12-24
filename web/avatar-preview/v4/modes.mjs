// B028 — interaction modes (03.2 / 02.4) and pipeline error copy (03.3).
// Modes reuse the existing `input.text` message: the user sees the exact
// instruction as an ordinary user message after confirming or typing it.
export const INTERACTION_MODES = Object.freeze(['listen', 'organize', 'rehearse']);
export const MODE_LABELS = Object.freeze({
  listen: '先听我说',
  organize: '梳理思路',
  rehearse: '练习表达',
});
export const MODE_INSTRUCTIONS = Object.freeze({
  listen: '这次聊天，先听我说，别主动提问或给建议。',
  organize: '这次聊天，帮我梳理思路。',
  rehearse: '这次聊天，陪我练习表达。',
});

export function modeForInstruction(text) {
  const value = String(text || '').trim();
  for (const mode of INTERACTION_MODES) {
    if (MODE_INSTRUCTIONS[mode] === value) return mode;
  }
  return null;
}

// 02.4 / 03.2: leaving practice returns to ordinary listen.  v1 has no new
// protocol field for this; the same explicit exit phrases are also routed to
// ordinary listen on the server, and the client only clears its local mode
// state without touching background, history or stored preferences.
const PRACTICE_EXIT = /^(?:(?:那|先|我)\s*){0,3}不(?:练习|练)了|^(?:先|那)?退出练习|不想练了|别再练了|停止练习/;

export function practiceExitInstruction(text, activeMode) {
  if (activeMode !== 'rehearse') return false;
  const value = String(text || '').trim();
  if (!value || modeForInstruction(value)) return false;
  return PRACTICE_EXIT.test(value);
}

export function supportedModes(dialogue) {
  const list = dialogue && Array.isArray(dialogue.interaction_modes)
    ? dialogue.interaction_modes : [];
  return INTERACTION_MODES.filter((mode) => list.includes(mode));
}

export function allModesSupported(dialogue, connected) {
  if (!connected) return false;
  if (!dialogue || dialogue.ready !== true) return false;
  const supported = supportedModes(dialogue);
  return INTERACTION_MODES.every((mode) => supported.includes(mode));
}

// Local, actionable error copy from 03.3. Accepts wire error codes and the
// unified state names used by session-state.mjs.
export function feedbackForErrorCode(code) {
  const value = String(code || '').trim();
  if (!value) return '';
  if (value === 'TTS_UNAVAILABLE' || value.startsWith('TTS_') || value.startsWith('AUDIO_PLAYBACK')
      || value.startsWith('AUDIO_SUSPENDED')) {
    return '语音失败，已转文字';
  }
  if (value === 'ASR_ERROR' || value === 'ASR_UNAVAILABLE' || value === 'AUDIO_GAP'
      || value.startsWith('ASR_')) {
    return '没听清，可以重新说或打字';
  }
  if (value === 'MODEL_ERROR' || value.startsWith('MODEL_')) {
    return '暂时无法回复，重试';
  }
  return '';
}
