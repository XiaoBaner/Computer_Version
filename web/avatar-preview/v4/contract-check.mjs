// Pure validation for /contracts/events.v1.json before v4 enters live mode.
// The event name is "turn.state" (with a dot); `types.turn_state` is only a type alias.
export const REQUIRED_EVENTS = Object.freeze([
  'session.ready', 'turn.state', 'reply.delta', 'reply.text', 'reply.audio',
  'input.text', 'turn.cancel', 'reply.playback', 'transcript', 'session.error',
]);

export function validateContractCatalog(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: '事件契约不是 JSON 对象' };
  }
  if (data.version !== 1) return { ok: false, error: '事件契约版本不受支持（需要 version=1）' };
  if (!data.events || typeof data.events !== 'object' || Array.isArray(data.events)) {
    return { ok: false, error: '事件契约缺少 events 定义' };
  }
  if (!data.types || typeof data.types !== 'object' || Array.isArray(data.types)) {
    return { ok: false, error: '事件契约缺少 types 定义' };
  }
  for (const name of REQUIRED_EVENTS) {
    const event = data.events[name];
    if (!event || typeof event !== 'object' || !Array.isArray(event.from)
        || !event.required || typeof event.required !== 'object') {
      return { ok: false, error: '事件契约缺少 ' + name + ' 定义' };
    }
  }
  return { ok: true, error: '' };
}
