// Pure half-duplex / auto-listen decision helper for v4 (PR67 §4).
// Keeps the policy testable without microphone hardware. The browser wiring in
// live.mjs / devices.mjs applies these decisions to getUserMedia and input.audio.
export const MIC_MODES = Object.freeze({ manual: 'manual', auto: 'auto' });

const ACTIVE_SPEECH = new Set(['speaking', 'tts_preparing', 'preparing']);
const LISTENING_STATES = new Set(['ready', 'listening', 'waiting', 'interrupted']);

/**
 * @param {object} state
 * @param {'manual'|'auto'} state.mode
 * @param {boolean} state.asrAvailable
 * @param {'unknown'|'granted'|'denied'} state.permission
 * @param {boolean} state.connected
 * @param {string} state.turnState
 * @param {boolean} state.speechOn
 * @param {boolean} state.micOn
 * @param {boolean} [state.forceListen]
 */
export function decideHalfDuplex({
  mode = 'manual', asrAvailable = false, permission = 'unknown', connected = false,
  turnState = 'ready', speechOn = false, micOn = false, forceListen = false,
} = {}) {
  const base = { suppressAudio: false, wantMic: micOn, textFallback: !asrAvailable, forceListen: false };
  if (!asrAvailable) {
    return { ...base, wantMic: false, label: '麦克风不可用 · 可键盘输入',
      status: '当前设备没有语音识别能力，可继续键盘输入。', mode };
  }
  if (mode !== 'auto') {
    return { ...base, wantMic: micOn, label: micOn ? '麦克风开' : '麦克风关',
      status: '手动麦克风模式：播报时不会自动关闭麦克风。', mode: 'manual' };
  }
  if (permission === 'denied') {
    return { ...base, wantMic: false, textFallback: true, label: '自动监听不可用 · 键盘输入',
      status: '自动监听不可用：麦克风权限被拒绝或设备不可用，可继续键盘输入。', mode: 'auto' };
  }
  // User interruption always switches to listening immediately.
  if (forceListen) {
    return { ...base, wantMic: true, suppressAudio: false, forceListen: true,
      label: '自动监听 · 正在听', status: '已切换到监听状态。', mode: 'auto' };
  }
  const playing = connected && speechOn && ACTIVE_SPEECH.has(turnState);
  if (playing) {
    // Keep the capture stream ready but do not upload frames while the avatar
    // is speaking (echo suppression); resume automatically when TTS ends.
    return { ...base, wantMic: connected, suppressAudio: true,
      label: '自动监听 · 播报中静音', status: '播报期间自动抑制麦克风回声，结束后恢复监听。', mode: 'auto' };
  }
  if (connected) {
    return { ...base, wantMic: true, suppressAudio: false,
      label: '自动监听', status: '自动监听中，播报结束后自动恢复监听。', mode: 'auto' };
  }
  return { ...base, wantMic: false, label: '自动监听 · 待连接',
    status: '连接后自动打开麦克风。', mode: 'auto' };
}

/** True once a turn has settled enough to drop the interrupt override. */
export function shouldReleaseInterrupt(turnState, connected) {
  if (!connected) return false;
  return LISTENING_STATES.has(turnState);
}

export { ACTIVE_SPEECH, LISTENING_STATES };
