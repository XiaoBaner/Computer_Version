// v4 — client-side unified session state projection (doc §14.2).
// The wire protocol currently carries 7 turn states (ready/listening/waiting/preparing/
// speaking/interrupted/closing) plus transcript/reply frames. This pure module projects
// those frames + local errors onto the 15-state product vocabulary so the single UI
// (state chip, tests, logs) has one source of truth. Server-side protocol migration is tracked
// separately in DELIVERY.md (§14 gaps).
export const UNIFIED_STATES = [
  'IDLE', 'GREETING', 'LISTENING', 'ASR_PARTIAL', 'ASR_FINAL', 'THINKING',
  'TEXT_STREAMING', 'TTS_PREPARING', 'SPEAKING', 'INTERRUPTING', 'CANCELLING',
  'RECONNECTING', 'TTS_UNAVAILABLE', 'ASR_ERROR', 'MODEL_ERROR',
];
const ERROR_MAP = {
  TTS_UNAVAILABLE: 'TTS_UNAVAILABLE',
  ASR_UNAVAILABLE: 'ASR_ERROR',
  AUDIO_GAP: 'ASR_ERROR',
  MODEL_TIMEOUT: 'MODEL_ERROR',
  MODEL_ERROR: 'MODEL_ERROR',
};
export function mapErrorCode(code) { return ERROR_MAP[code] || null; }

export function deriveUnifiedState(view, opts = {}) {
  const err = opts.errorCode ? mapErrorCode(opts.errorCode) : null;
  if (err) return err;
  if (!view) return opts.everConnected ? 'RECONNECTING' : 'IDLE';
  if (view.connected === false) return opts.everConnected ? 'RECONNECTING' : 'IDLE';
  const state = view.state || 'ready';
  const lines = view.replyProgress?.lines || [];
  // Server-emitted streaming states (PR67): real event source, not derived.
  if (state === 'streaming') return 'TEXT_STREAMING';
  if (state === 'tts_preparing') return 'TTS_PREPARING';
  if (state === 'interrupting') return 'INTERRUPTING';
  if (state === 'cancelling') return 'CANCELLING';
  if (state === 'preparing') return lines.length ? 'TTS_PREPARING' : 'THINKING';
  if (state === 'speaking') return 'SPEAKING';
  if (state === 'interrupted') return opts.cancelling ? 'CANCELLING' : 'INTERRUPTING';
  if (state === 'closing') return 'CANCELLING';
  if (view.transcriptDraft) return 'ASR_PARTIAL';
  if (opts.asrFinal) return 'ASR_FINAL';
  if (state === 'listening') return 'LISTENING';
  if (state === 'waiting') return 'IDLE';
  if (lines.some((l) => l.status === 'started')) return 'SPEAKING';
  if (opts.greeting) return 'GREETING';
  return 'IDLE';
}

const LABELS = {
  IDLE: '空闲', GREETING: '问候中', LISTENING: '在听', ASR_PARTIAL: '识别中', ASR_FINAL: '已识别',
  THINKING: '思考中', TEXT_STREAMING: '文字生成中', TTS_PREPARING: '语音准备中', SPEAKING: '正在说',
  INTERRUPTING: '打断中', CANCELLING: '取消中', RECONNECTING: '重连中',
  TTS_UNAVAILABLE: '语音失败，已转文字', ASR_ERROR: '没听清，可以重新说或打字', MODEL_ERROR: '暂时无法回复，重试',
};
export function stateLabel(state) { return LABELS[state] || '空闲'; }
export const STATE_TONE = {
  SPEAKING: 'speaking', LISTENING: 'listening', ASR_PARTIAL: 'listening', ASR_FINAL: 'listening',
  THINKING: 'thinking', TEXT_STREAMING: 'thinking', TTS_PREPARING: 'thinking', GREETING: 'speaking',
  INTERRUPTING: 'thinking', CANCELLING: 'thinking', RECONNECTING: 'thinking',
  TTS_UNAVAILABLE: 'thinking', ASR_ERROR: 'off', MODEL_ERROR: 'off',
};
