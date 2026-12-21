const stateExpressions = {
  ready: "neutral",
  listening: "attentive",
  waiting: "thoughtful",
  preparing: "thoughtful",
  streaming: "thoughtful",
  tts_preparing: "thoughtful",
  speaking: "neutral",
  interrupting: "interrupted",
  cancelled: "interrupted",
  cancelling: "relief",
  interrupted: "interrupted",
  closing: "relief",
};

export function createReplay() {
  return {
    turn: null,
    state: "ready",
    expression: "neutral",
    scene: "default",
    transitionMs: 0,
    playback: null,
    caption: "",
    notice: "",
    streamText: "",
    streaming: false,
    cancelled: new Set(),
    sentences: new Map(),
  };
}

function setState(view, state, expression = stateExpressions[state]) {
  view.state = state;
  view.expression = expression;
}

function sentenceKey(message) {
  return JSON.stringify([message.turn_id, message.sentence_id]);
}

// 句间空档里 playback 会短暂为 null，但上一轮的句子还没播完。此时另一条
// listening/waiting 仍不能把界面切走。
function hasUnfinishedOtherTurn(view, turn) {
  for (const key of view.sentences.keys()) {
    try {
      if (JSON.parse(key)[0] !== turn) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function applyPlayback(view, message) {
  const key = sentenceKey(message);
  const current = message.turn_id === view.turn;
  if (message.state === "started") {
    // 已经 shown/ended 的句子不会再有音频；迟到的 started 不能复活一个
    // 没有文本的播放项，否则 playback 会永久停在空句上。
    if (!current || !view.sentences.has(key)) return;
    view.playback = key;
    view.caption = view.sentences.get(key);
    setState(view, "speaking");
    return;
  }
  const caption = view.sentences.get(key) ?? "";
  const wasPlaying = view.playback === key;
  // shown/ended 是这一句的最终交付回执。即使视图已被新一轮切走，也要
  // 把键删掉：否则“未完成句子”守卫会永久挡住后续轮次的 listening/waiting。
  view.sentences.delete(key);
  if (wasPlaying) view.playback = null;
  if (!current) return;
  if (message.state === "shown") {
    view.caption = caption;
    setState(view, "listening");
  } else if (message.state === "ended" && wasPlaying) {
    setState(view, "listening");
  }
}

export function applyFrame(view, frame) {
  const message = frame.message;
  const turn = message.turn_id;
  if (view.cancelled.has(turn)) {
    switch (message.type) {
      case "turn.cancel": return "already_cancelled";
      case "reply.text":
      case "reply.delta":
      case "reply.audio":
      case "scene.set": return "drop_cancelled";
      case "turn.state": return message.state === "interrupted" || message.state === "interrupting"
        ? "handle" : "drop_cancelled";
      case "reply.playback": return message.state === "cancelled" ? "handle" : "drop_cancelled";
      default: return "handle";
    }
  }

  switch (message.type) {
    case "turn.state": {
      // 旧回复还在播时，另一条 listening/waiting/ready 不能把界面切走：它可能是
      // 用户刚开口、回声、空闲回执或前端还没收到 turn.cancel。preparing 才代表新一轮。
      const otherPlayback = view.playback && view.turn !== turn;
      const otherPending = hasUnfinishedOtherTurn(view, turn);
      if ((otherPlayback || otherPending)
          && ["listening", "waiting", "ready", "closing"].includes(message.state)) break;
      if (message.state !== "speaking" || (view.turn === turn && view.playback)) {
        view.turn = turn;
        // 服务端在 started 回执后会补发一条不带 expression 的 speaking
        // 状态；它是状态同步，不是“把表情改回 neutral”的指令。
        const expression = message.expression
          ?? (message.state === "speaking" ? view.expression : undefined);
        setState(view, message.state, expression);
      }
      break;
    }
    case "reply.text":
      view.sentences.set(sentenceKey(message), message.text);
      break;
    case "reply.playback":
      applyPlayback(view, message);
      break;
    case "turn.cancel":
      view.cancelled.add(turn);
      // 取消后这句不会再有 ended/shown；不清掉 key 会让守卫误以为它还在播。
      for (const key of view.sentences.keys()) {
        try {
          if (JSON.parse(key)[0] === turn) view.sentences.delete(key);
        } catch {
          view.sentences.delete(key);
        }
      }
      if (view.turn === turn) {
        view.playback = null;
        view.caption = "";
        setState(view, "interrupted");
      }
      break;
    case "scene.set":
      view.scene = message.scene_id;
      view.transitionMs = message.transition_ms;
      break;
    case "input.text":
    case "transcript":
      if (!view.playback) setState(view, "listening");
      view.notice = "";
      break;
    case "session.error":
      view.notice = message.message;
      break;
  }
  return "handle";
}
