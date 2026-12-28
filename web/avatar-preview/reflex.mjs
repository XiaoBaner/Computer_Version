// 视觉反射环：只吃本地观察值，不经过服务端。
// 输出的是"数字人该怎么动"，不输出分数、标签或证据文本。
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const finite = (value) => typeof value === "number" && Number.isFinite(value);

/** 把动作的效价/唤醒度映射为可表现的表情；证据不足时返回 null。 */
export function mapAffectToExpression(affect) {
  if (!affect || !finite(affect.valence) || !finite(affect.arousal)) return null;
  const { valence, arousal } = affect;
  if (valence < -0.25 && arousal > 0.3) return "concern";
  if (valence < -0.25) return "thoughtful";
  if (valence > 0.25 && arousal > 0.3) return "relief";
  if (valence > 0.25) return "attentive";
  if (arousal < -0.35) return "thoughtful";
  return null;
}

export function audienceCaption({ caption, state, turn }, opening) {
  if (state === "interrupted") return "已停止回复。";
  if (caption) return caption;
  if (!turn && state === "ready" && opening) return opening;
  return "等待字幕";
}

export function audienceStatus({ state }) {
  const states = {
    ready: "准备开聊", listening: "我在听", waiting: "留白一会儿", preparing: "想一想",
    speaking: "回应中", interrupted: "停一下", closing: "先聊到这",
  };
  return states[state] ?? states.ready;
}

export function composeAvatarPose(view, local) {
  const listening = ["ready", "listening", "waiting"].includes(view.state);
  const expression = (listening && local?.expression) || view.expression;
  const responding = view.state === "speaking" || (view.state === "listening" && view.voiceQueued);
  return {
    ...view,
    expression,
    eyeExpression: responding ? "neutral" : expression,
    eyelid: local?.eyelid ?? "open",
    gazeX: responding ? 0 : (local?.gazeX ?? 0),
    gazeY: responding ? 0 : (local?.gazeY ?? 0),
  };
}

export function createReflex({ now = () => performance.now(), onLatency = () => {} } = {}) {
  const state = {
    expression: null,
    gazeX: 0,
    gazeY: 0,
    blinkClosedAt: 0,
    blinkReopenAt: 0,
    blinkUntil: 0,
    nodUntil: 0,
    aversionUntil: 0,
    expressionUntil: 0,
    lastBlinkAt: -Infinity,
    lastNodAt: -Infinity,
    lastBlinkSource: null,
    lastNodSource: null,
  };
  let mouthActive = false;

  function triggerBlink(at, duration = 145, source = null) {
    if (at < state.blinkUntil || at - state.lastBlinkAt < 180) return false;
    if (source !== null && source === state.lastBlinkSource) return false;
    const durationMs = clamp(finite(duration) ? duration : 145, 80, 260);
    state.lastBlinkAt = at;
    state.lastBlinkSource = source;
    state.blinkClosedAt = at + Math.round(durationMs * 0.25);
    state.blinkReopenAt = at + Math.round(durationMs * 0.58);
    state.blinkUntil = at + durationMs;
    return true;
  }

  function triggerNod(at, duration = 320, source = null) {
    if (at - state.lastNodAt < 420) return false;
    if (source !== null && source === state.lastNodSource) return false;
    state.lastNodAt = at;
    state.lastNodSource = source;
    state.nodUntil = at + clamp(duration, 160, 600);
    return true;
  }

  function setGaze(x, y, at, ttl = 1200) {
    if (!finite(x) && !finite(y)) return false;
    const nextX = finite(x) ? clamp(x, -1, 1) : state.gazeX;
    const nextY = finite(y) ? clamp(y, -1, 1) : state.gazeY;
    const currentX = at < state.aversionUntil ? state.gazeX : 0;
    const currentY = at < state.aversionUntil ? state.gazeY : 0;
    const changed = Math.abs(nextX - currentX) > 0.06 || Math.abs(nextY - currentY) > 0.06;
    if (!changed) return false;
    state.gazeX = nextX;
    state.gazeY = nextY;
    state.aversionUntil = at + ttl;
    return true;
  }

  function handleEvent(item, at, actions, source) {
    const kind = typeof item === "string" ? item : item?.kind ?? item?.type;
    const detail = typeof item === "object" && item ? item : {};
    // Facial events announce a start and an end. The gesture tracker reports nods only at completion.
    if (detail.state === "end" && kind !== "nod") return;
    const eventTime = [detail.start_ms, detail.t_ms, source].find(finite);
    switch (kind) {
      case "blink":
        if (triggerBlink(at, detail.dur_ms ?? 145, eventTime)) actions.push("blink");
        break;
      case "nod":
        if (triggerNod(at, detail.dur_ms ?? 320, eventTime)) actions.push("nod");
        break;
      case "gaze_aversion":
        if (setGaze(detail.gazeX ?? 0.6, detail.gazeY ?? state.gazeY, at, 900)) actions.push("gaze");
        break;
      case "brow_flash":
        state.expression = "attentive";
        state.expressionUntil = at + 1200;
        actions.push("expression");
        break;
      case "smile_onset":
        state.expression = "relief";
        state.expressionUntil = at + 1200;
        actions.push("expression");
        break;
      case "lip_press":
        state.expression = "concern";
        state.expressionUntil = at + 1200;
        actions.push("expression");
        break;
      default:
        break;
    }
  }

  function observe(entry, receivedAt = now()) {
    if (!entry || typeof entry !== "object" || entry.quality === "low" || entry.quality === "unavailable") return null;
    const at = finite(receivedAt) ? receivedAt : now();
    const source = finite(entry.t_ms) ? entry.t_ms : at;
    const actions = [];

    const affectSource = entry.affect ?? (
      finite(entry.valence)
        ? { valence: entry.valence, arousal: entry.arousal }
        : null
    );
    const expression = mapAffectToExpression(affectSource);
    if (expression) {
      if (state.expression !== expression || at >= state.expressionUntil) actions.push("affect");
      state.expression = expression;
      state.expressionUntil = at + 1500;
    }

    if (Array.isArray(entry.events)) {
      for (const item of entry.events) handleEvent(item, at, actions, source);
    }

    if (entry.blink && finite(entry.blink.last_ms) && entry.blink.last_ms !== state.lastBlinkSource) {
      if (triggerBlink(at, 145, entry.blink.last_ms)) actions.push("blink");
    }

    if (entry.gaze && typeof entry.gaze === "object") {
      const { on_screen, x, y, gazeX, gazeY } = entry.gaze;
      const hasX = finite(x ?? gazeX);
      if (!hasX && on_screen === false && setGaze(0.6, state.gazeY, at, 900)) actions.push("gaze");
      if (!hasX && on_screen === true && setGaze(0, 0, at, 400)) actions.push("gaze");
      if (setGaze(x ?? gazeX, y ?? gazeY, at)) actions.push("gaze");
    }

    return actions.length ? { mark: source, actions } : null;
  }

  function debug(snapshot, receivedAt = now()) {
    if (!snapshot || snapshot.face === false || snapshot.quality === "low" || snapshot.quality === "unavailable") {
      mouthActive = false;
      return null;
    }
    const at = finite(receivedAt) ? receivedAt : now();
    const source = finite(snapshot.t_ms) ? snapshot.t_ms : at;
    const actions = [];

    // 面对面时做镜像映射：用户向右看，角色向左看回来。
    const x = finite(snapshot.gazeX) ? clamp(-snapshot.gazeX * 0.7, -1, 1) : null;
    const y = finite(snapshot.gazeY) ? clamp(snapshot.gazeY * 0.45, -1, 1) : null;
    if (setGaze(x, y, at, 700)) actions.push("gaze");

    if (x === null && snapshot.lookingAtCamera === false && setGaze(0.42, state.gazeY, at, 700)) actions.push("gaze");
    if (x === null && snapshot.lookingAtCamera === true && setGaze(0, 0, at, 300)) actions.push("gaze");

    const blinkValue = snapshot.blink ?? snapshot.eyeBlink ?? snapshot.eye_blink;
    if (finite(blinkValue) && blinkValue > 0.55 && triggerBlink(at, 145, source)) actions.push("blink");
    if (typeof snapshot.mouthActive === "boolean") {
      if (mouthActive && !snapshot.mouthActive && triggerNod(at, 320, source)) {
        actions.push("nod", "mouth_pause");
      }
      mouthActive = snapshot.mouthActive;
    }

    return actions.length ? { mark: source, actions } : null;
  }

  function pose(at = now()) {
    const time = finite(at) ? at : now();
    let eyelid = "open";
    if (time >= state.lastBlinkAt && time < state.blinkUntil) {
      eyelid = time >= state.blinkClosedAt && time < state.blinkReopenAt ? "closed" : "half";
    }
    return {
      expression: time < state.expressionUntil ? state.expression : null,
      eyelid,
      // Preserve the discrete legacy API and expose the physical event clock.
      blinkAge: time - state.lastBlinkAt,
      blinkDuration: state.blinkUntil - state.lastBlinkAt,
      gazeX: time < state.aversionUntil ? state.gazeX : 0,
      gazeY: time < state.aversionUntil ? state.gazeY : 0,
      nod: time < state.nodUntil,
    };
  }

  function recordPaint(mark) {
    if (!finite(mark)) return null;
    const latency = now() - mark;
    if (!finite(latency) || latency < 0 || latency > 5000) return null;
    onLatency({ kind: "reflex", ms: Math.round(latency * 10) / 10, t_ms: mark });
    return latency;
  }

  return {
    observe,
    debug,
    pose,
    nextChange(at = now()) {
      const deadlines = [
        state.blinkClosedAt, state.blinkReopenAt, state.blinkUntil,
        state.aversionUntil, state.expressionUntil,
      ];
      return Math.min(...deadlines.filter((deadline) => deadline > at));
    },
    recordPaint,
    blink(at = now(), duration = 145) { triggerBlink(at, duration); },
    hasRecentBlink(at = now()) { return at - state.lastBlinkAt < 2200; },
    reset() {
      state.expression = null;
      mouthActive = false;
      state.gazeX = state.gazeY = 0;
      state.blinkClosedAt = state.blinkReopenAt = 0;
      state.blinkUntil = state.nodUntil = state.aversionUntil = state.expressionUntil = 0;
      state.lastBlinkAt = state.lastNodAt = -Infinity;
      state.lastBlinkSource = state.lastNodSource = null;
    },
  };
}
