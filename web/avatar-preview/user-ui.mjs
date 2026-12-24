// 只有用户主动结束才关闭服务端会话。断网重连、刷新和 pagehide 不触发此操作。
export async function closeRemoteSession({ session_id, features }, request = fetch) {
  const id = encodeURIComponent(session_id);
  const options = { cache: "no-store", signal: AbortSignal.timeout(5000), redirect: "error" };
  async function closeArchive() {
    if (!features.archive_close) return;
    const consent = await request("/api/archives/consent", options);
    if (!consent.ok) throw new Error("无法确认归档授权");
    const { enabled } = await consent.json();
    if (enabled === false) return;
    if (enabled !== true) throw new Error("归档授权状态未知");
    const result = await request(`/api/archives/${id}/close`, { ...options, method: "POST" });
    // 授权可能在会话开始后才开启，或在关闭前被撤回。
    if (result.status !== 204 && result.status !== 404) throw new Error("归档关闭失败");
  }
  async function closeSession() {
    if (!features.session_close) return;
    const result = await request(`/api/session/${id}`, { ...options, method: "DELETE" });
    if (result.status !== 204) throw new Error("会话关闭失败");
  }
  const results = await Promise.allSettled([closeSession(), closeArchive()]);
  if (results.some(({ status }) => status === "rejected")) {
    return "本页已结束，服务端关闭未确认。";
  }
  return features.session_close ? "对话已结束。" : "已在本页结束。";
}

function messageRow({ role, text }) {
  const row = document.createElement("li");
  row.dataset.role = role;
  const speaker = document.createElement("strong");
  speaker.textContent = role === "user" ? "你" : "普绪喀";
  const words = document.createElement("p");
  words.textContent = text;
  row.append(speaker, words);
  return row;
}

export function createUserClient({ onEnd }) {
  const tools = document.querySelector("#user-tools");
  const endButton = document.querySelector("#end-session");
  const endedPanel = document.querySelector("#session-ended");
  const restartButton = document.querySelector("#restart-session");
  const currentMessages = document.querySelector("#user-current-messages");
  const endStatus = document.querySelector("#end-status");
  const seenInputs = new Set();
  const lastSentenceByTurn = new Map();
  let activeSession;
  let lastTurn;
  let ended = false;

  function addMessage(role, value, turn) {
    const text = value.trim();
    if (!text) return;
    // 句子按播报顺序追加；同一话轮相邻的句子留在同一条消息里。
    const follow = currentMessages.scrollHeight - currentMessages.clientHeight
      - currentMessages.scrollTop <= 32;
    if (role === "assistant" && turn === lastTurn && currentMessages.lastElementChild) {
      currentMessages.lastElementChild.querySelector("p").append("\n" + text);
    } else {
      currentMessages.append(messageRow({ role, text }));
    }
    lastTurn = role === "assistant" ? turn : undefined;
    if (follow) currentMessages.scrollTop = currentMessages.scrollHeight;
  }

  async function end() {
    if (ended) return;
    ended = true;
    endButton.hidden = true;
    document.body.dataset.session = "ended";
    const letterReady = Promise.resolve(onEnd(seenInputs.size)).then(() => true, () => false);
    currentMessages.replaceChildren();
    currentMessages.parentElement.hidden = true;
    endedPanel.hidden = false;
    restartButton.disabled = true;
    endStatus.textContent = "正在结束对话…";
    try {
      endStatus.textContent = await closeRemoteSession(activeSession);
    } catch {
      endStatus.textContent = "本页已结束，服务端关闭未确认。";
    } finally {
      if (!(await letterReady)) endStatus.textContent += " 回信未能显示。";
      restartButton.disabled = false;
      if (!document.querySelector(".letter-wrap[open]")) restartButton.focus();
    }
  }

  endButton.addEventListener("click", end);
  restartButton.addEventListener("click", () => location.assign("/user"));
  tools.hidden = false;

  return {
    begin(bootstrap) {
      activeSession = bootstrap;
      currentMessages.replaceChildren();
      lastTurn = undefined;
      seenInputs.clear();
      lastSentenceByTurn.clear();
    },
    observe(event, result) {
      if (ended || result !== "handle" || event.type !== "transcript" || !event.is_final) return;
      const { input_id, text } = event;
      if (typeof input_id !== "string" || !input_id || typeof text !== "string"
        || !text.trim() || seenInputs.has(input_id)) return;
      seenInputs.add(input_id);
      addMessage("user", text);
    },
    view(view) {
      const progress = view.replyProgress;
      if (ended || !progress?.turn || progress.interrupted
        || !Number.isInteger(progress.current) || progress.current <= 0
        || !progress.caption
        || progress.current <= (lastSentenceByTurn.get(progress.turn) ?? 0)) return;
      lastSentenceByTurn.set(progress.turn, progress.current);
      addMessage("assistant", progress.caption, progress.turn);
    },
  };
}
