// 独立版本化的音节时标扩展协商（A054/A055）。
// 默认只走既有 v1 事件；只有服务端先声明能力、新客户端显式接受、服务端确认
// 并绑定当前连接代次后，扩展帧才可交付。旧版/未确认/超时/重连均零扩展发送。
import { validateMessage } from "./contract-check.mjs";

export const TIMING_EXTENSION = "avatar.timing";
export const TIMING_CAPABILITY = "syllable-timing.v1";

export function validateTimingMessage(message, contract, direction = null) {
  const checked = validateMessage(message, contract, { section: "messages", direction });
  if (!checked.ok) return checked;
  if (!message || typeof message !== "object") return { ok: false, error: "消息不是对象" };
  if (contract.extension && message.ext !== contract.extension) return { ok: false, error: "扩展名不符" };
  if (message.v !== contract.version) return { ok: false, error: "扩展版本不符" };
  return { ok: true, error: "" };
}

// 客户端协商状态机。send 仅发送经契约校验且服务端已先触发的 timing.accept。
export function createTimingNegotiator({
  contract,
  sessionId,
  connectionEpoch,
  send = () => {},
  onState = () => {},
  timeoutMs = 0,
  setTimeout: setTimer = (...args) => setTimeout(...args),
  clearTimeout: cancelTimer = (id) => clearTimeout(id),
  autoAccept = true,
} = {}) {
  if (!contract || typeof contract !== "object") throw new Error("extension contract required");
  let state = "idle";
  let capability = null;
  let maxIntervals = 0;
  let timer = null;
  const stat = {
    extensionSends: 0, offersSeen: 0, confirmed: 0, rejected: 0,
    timingFrames: 0, unconfirmedTiming: 0, timeouts: 0,
  };

  function clearPending() {
    if (timer !== null) { cancelTimer(timer); timer = null; }
  }

  function setState(next) {
    state = next;
    try { onState(state); } catch { /* observer must not break negotiation */ }
  }

  function expire() {
    if (state === "offered" || state === "accepted") {
      clearPending();
      stat.timeouts += 1;
      setState("timeout");
      return true;
    }
    return false;
  }

  function reset(next = {}) {
    clearPending();
    if (next.connectionEpoch !== undefined) connectionEpoch = next.connectionEpoch;
    capability = null;
    maxIntervals = 0;
    setState("idle");
  }

  function handleServerMessage(message) {
    const checked = validateTimingMessage(message, contract, "server");
    if (!checked.ok) {
      stat.rejected += 1;
      return { ok: false, deliver: false, reason: checked.error, state };
    }
    if (message.session_id !== sessionId || message.connection_epoch !== connectionEpoch) {
      stat.rejected += 1;
      return { ok: false, deliver: false, reason: "binding_mismatch", state };
    }
    if (message.type === "timing.offer") {
      stat.offersSeen += 1;
      if (!Array.isArray(message.capabilities) || !message.capabilities.includes(TIMING_CAPABILITY)) {
        stat.rejected += 1;
        setState("rejected");
        return { ok: false, deliver: false, reason: "capability_unavailable", state };
      }
      if (state === "accepted" || state === "confirmed") {
        return { ok: true, deliver: false, reason: "duplicate_offer", state };
      }
      capability = TIMING_CAPABILITY;
      maxIntervals = Math.min(Number(message.max_intervals) || 512, 512);
      setState("offered");
      if (!autoAccept) {
        return { ok: true, deliver: false, reason: "offered", state };
      }
      const accept = {
        ext: contract.extension,
        v: contract.version,
        type: "timing.accept",
        session_id: sessionId,
        connection_epoch: connectionEpoch,
        capability,
      };
      const acceptCheck = validateTimingMessage(accept, contract, "client");
      if (!acceptCheck.ok) {
        stat.rejected += 1;
        setState("rejected");
        return { ok: false, deliver: false, reason: acceptCheck.error, state };
      }
      if (send(accept) === false) {
        stat.rejected += 1;
        setState("rejected");
        return { ok: false, deliver: false, reason: "send_failed", state };
      }
      stat.extensionSends += 1;
      setState("accepted");
      if (timeoutMs > 0 && timeoutMs !== Infinity) {
        clearPending();
        timer = setTimer(() => { timer = null; expire(); }, timeoutMs);
      }
      return { ok: true, deliver: false, reason: "accepted", state };
    }
    if (message.type === "timing.confirm") {
      if (state !== "accepted" || message.capability !== capability) {
        stat.rejected += 1;
        return { ok: false, deliver: false, reason: "unexpected_confirm", state };
      }
      clearPending();
      stat.confirmed += 1;
      setState("confirmed");
      return { ok: true, deliver: false, reason: "confirmed", state };
    }
    if (message.type === "timing.reject") {
      clearPending();
      stat.rejected += 1;
      setState("rejected");
      return { ok: true, deliver: false, reason: "rejected", state };
    }
    if (message.type === "reply.timing") {
      stat.timingFrames += 1;
      if (state !== "confirmed") {
        stat.unconfirmedTiming += 1;
        return { ok: false, deliver: false, reason: "unconfirmed", state };
      }
      return { ok: true, deliver: true, reason: "", state, frame: message };
    }
    return { ok: false, deliver: false, reason: "unsupported", state };
  }

  return {
    handleServerMessage,
    // 兼容命名：服务端扩展帧入口
    receive: handleServerMessage,
    expire,
    reset,
    state: () => state,
    canSendExtension: () => state === "confirmed",
    capability: () => capability,
    maxIntervals: () => maxIntervals,
    stats: () => ({
      ...stat, state, capability, maxIntervals,
      connectionEpoch, sessionId,
    }),
    dispose() { clearPending(); },
  };
}
