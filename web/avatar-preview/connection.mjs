function valid(value, type) {
  if (type.const !== undefined) return value === type.const;
  if (type.enum) return type.enum.includes(value);
  if (type.type === "string") return typeof value === "string" && value.length >= (type.minLength ?? 1);
  if (type.type === "boolean") return typeof value === "boolean";
  return Number.isSafeInteger(value) && value >= (type.minimum ?? 0);
}

function serverEvent(event, catalog) {
  if (!event || typeof event !== "object") return false;
  const definition = catalog.events[event.type];
  if (!definition?.from?.includes("server")) return false;
  const required = { ...catalog.common, ...definition.required };
  return Object.entries(required).every(([key, type]) => valid(event[key], catalog.types[type]))
    && Object.entries(definition.optional ?? {}).every(
      ([key, type]) => !Object.hasOwn(event, key) || valid(event[key], catalog.types[type]),
    );
}

function websocketUrl(path) {
  const url = new URL(path, location.href);
  if (url.origin !== location.origin || url.pathname !== "/ws/session") {
    throw new Error("会话地址无效");
  }
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url;
}

export function createConnection({ catalog, mount, onStatus, onSend, onUnconfirmed }) {
  const pending = new Map();
  let pageId = crypto.randomUUID();
  let bootstrap;
  let socket;
  let session;
  let retryTimer;
  let retryCount = 0;
  let request;
  let refreshRequest;
  let disposed = false;
  // P0-01: the WebSocket transport is the single owner of input.audio seq/epoch.
  // A frame dropped under backpressure never consumes a seq, so the server sees
  // a contiguous sequence and does not turn ordinary backpressure into AUDIO_GAP.
  let audioSeq = 0;
  let audioEpoch = 0;
  let audioDropped = 0;
  let audioSent = 0;

  function beginAudioEpoch() {
    audioEpoch += 1;
    audioSeq = 0;
  }

  function send(event) {
    if (socket?.readyState !== WebSocket.OPEN) return false;
    if (event.type === "input.audio") {
      if (socket.bufferedAmount > 90_000) {
        audioDropped += 1;
        return false;
      }
      event.seq = audioSeq;
      event.epoch = audioEpoch;
      try {
        socket.send(JSON.stringify(event));
      } catch {
        return false;
      }
      audioSeq += 1;
      audioSent += 1;
      onSend?.(event);
      return true;
    }
    if (event.event === "affect_state" && socket.bufferedAmount > 90_000) return false;
    try {
      socket.send(JSON.stringify(event));
    } catch {
      return false;
    }
    onSend?.(event);
    return true;
  }

  async function open() {
    if (disposed || request || (socket && socket.readyState !== WebSocket.CLOSED)) return;
    clearTimeout(retryTimer);
    onStatus("connecting");
    if (!bootstrap) {
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 6000);
      try {
        const response = await fetch("/api/session/bootstrap", {
          headers: { "X-Page-ID": pageId }, cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) throw new Error("会话初始化失败");
        const data = await response.json();
        if (disposed) return;
        if (data.v !== 1 || typeof data.session_id !== "string" || !data.session_id
          || !catalog.types.scene.enum.includes(data.scene_id) || !data.features) {
          throw new Error("会话初始化响应不符合 v1 协议");
        }
        websocketUrl(data.ws_path);
        session = mount(data, send);
        bootstrap = data;
      } catch {
        if (!disposed) {
          onStatus("offline", "会话初始化失败，正在自动重试。");
          const delay = Math.min(5000, 350 * 2 ** retryCount++);
          retryTimer = setTimeout(open, delay);
        }
        return;
      } finally {
        request = undefined;
        clearTimeout(timeout);
      }
    }

    const connection = new WebSocket(websocketUrl(bootstrap.ws_path));
    socket = connection;
    // Pending text is replayed only after the server accepts this socket with a
    // real event: an expired session answers SESSION_EXPIRED first, and old text
    // must never leak into the next session automatically.
    let awaitingFirstEvent = false;
    connection.addEventListener("open", () => {
      if (disposed || socket !== connection) return;
      retryCount = 0;
      beginAudioEpoch();
      awaitingFirstEvent = true;
      session.ready();
      onStatus("online");
    });
    connection.addEventListener("message", ({ data }) => {
      if (disposed || socket !== connection || typeof data !== "string") return;
      let event;
      try { event = JSON.parse(data); } catch { return; }
      if (!serverEvent(event, catalog) || event.session_id !== bootstrap.session_id) return;
      if (event.code === "SESSION_EXPIRED" && event.type === "session.error") {
        socket = undefined;
        connection.close();
        session.disconnect();
        session.dispose();
        bootstrap = undefined;
        pageId = crypto.randomUUID();
        const entries = [...pending.values()].map((entry) => ({ text: entry.text, context: { ...entry.context } }));
        try { onUnconfirmed?.(entries.map((entry) => entry.text), entries); } catch { /* UI owns presentation */ }
        pending.clear();
        open();
        return;
      }
      if (awaitingFirstEvent) {
        awaitingFirstEvent = false;
        for (const [input_id, entry] of pending) {
          try {
            // A failed replay stays pending for the next reconnect; order is preserved.
            session.emit("input.text", { input_id, text: entry.text, ...entry.context });
          } catch {
            /* keep pending */
          }
        }
      }
      if (event.type === "turn.state" || (event.type === "transcript" && event.is_final)) {
        pending.delete(event.input_id);
      }
      session.applyEvent(event);
    });
    connection.addEventListener("close", () => {
      if (disposed || socket !== connection) return;
      session.disconnect();
      const delay = Math.min(5000, 350 * 2 ** retryCount++);
      onStatus("offline", "连接中断，正在重连。");
      retryTimer = setTimeout(open, delay);
    });
  }

  return {
    open,
    retry() {
      if (disposed) return false;
      clearTimeout(retryTimer);
      open();
      return true;
    },
    submit(value, meta = {}) {
      const text = value.trim();
      if (!text || socket?.readyState !== WebSocket.OPEN) return false;
      const input_id = crypto.randomUUID();
      // Low-level protocol relay preserves the caller's context snapshot for
      // reconnect replay (B027). UI callers (live.mjs/live-session.mjs) and the
      // server apply the strict §03.7 whitelist before frames leave/are stored.
      const context = {};
      if (typeof meta.scene_id === "string" && meta.scene_id) context.scene_id = meta.scene_id.slice(0, 32);
      if (Array.isArray(meta.discovered)) {
        context.discovered = meta.discovered
          .filter((item) => typeof item === "string" && item.length > 0 && item.length <= 80)
          .slice(0, 64);
      }
      if (typeof meta.object_id === "string" && meta.object_id && meta.object_id.length <= 80) {
        context.object_id = meta.object_id;
      }
      if (typeof meta.environment === "string" && meta.environment && meta.environment.length <= 240) {
        context.environment = meta.environment;
      }
      pending.set(input_id, { text, context });
      let sent = false;
      try {
        sent = session?.emit("input.text", { input_id, text, ...context }) === true;
      } catch {
        sent = false;
      }
      if (!sent) {
        pending.delete(input_id);
        return false;
      }
      return true;
    },
    // Re-read the current capability/voice manifest for the same logical
    // session (same page id) without remounting or resetting conversation.
    async refreshBootstrap() {
      if (disposed || !bootstrap) return null;
      if (refreshRequest?.owner === session) return refreshRequest.result;
      const owner = session;
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 25000);
      const result = (async () => {
        const response = await fetch("/api/session/bootstrap", {
          headers: { "X-Page-ID": pageId }, cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) return null;
        const data = await response.json();
        if (disposed || session !== owner || !bootstrap || data?.session_id !== bootstrap.session_id
          || typeof data.features?.tts !== "boolean" || !Array.isArray(data.voices)) return null;
        bootstrap = { ...bootstrap, ...data, features: { ...bootstrap.features, ...data.features } };
        owner.refreshTts?.(data);
        return data;
      })().catch(() => null).finally(() => {
        clearTimeout(timeout);
        if (refreshRequest?.owner === owner) refreshRequest = undefined;
      });
      refreshRequest = { owner, controller, result };
      return result;
    },
    resetAudioEpoch() {
      beginAudioEpoch();
    },
    audioStats() {
      return { epoch: audioEpoch, lastSeq: audioSeq - 1, sentAudioFrames: audioSent, droppedAudioFrames: audioDropped };
    },
    dispose() {
      disposed = true;
      clearTimeout(retryTimer);
      request?.abort();
      refreshRequest?.controller.abort();
      socket?.close();
      session?.dispose();
      pending.clear();
    },
  };
}
