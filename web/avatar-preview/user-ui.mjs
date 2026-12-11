// 用户页沿用同一个会话，只在当前标签页保存主动结束的对话。
const HISTORY_KEY = "psyche-user-history-v1";
const MAX_SESSIONS = 20;
const dateFormat = new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
});

function isArchivedSession(value) {
  return typeof value?.endedAt === "number"
    && Number.isFinite(new Date(value.endedAt).getTime())
    && Array.isArray(value.messages) && value.messages.length > 0
    && value.messages.every((message) => ["user", "assistant"].includes(message?.role)
      && typeof message.text === "string" && message.text.trim());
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
  const historyList = document.querySelector("#user-history-list");
  const archivedMessages = document.querySelector("#user-history-messages");
  const backButton = document.querySelector("#user-history-current");
  const clearButton = document.querySelector("#clear-user-history");
  const historyStatus = document.querySelector("#user-history-status");
  const messages = [];
  const seenInputs = new Set();
  const lastSentenceByTurn = new Map();
  let sessions = [];
  let hasStoredValue = false;
  let ended = false;
  let selected;

  function closeReview({ restoreFocus = false } = {}) {
    archivedMessages.replaceChildren();
    archivedMessages.hidden = true;
    backButton.hidden = true;
    selected?.removeAttribute("aria-current");
    if (restoreFocus) selected?.focus();
    selected = undefined;
  }

  function showReview(session, button) {
    selected?.removeAttribute("aria-current");
    selected = button;
    selected.setAttribute("aria-current", "true");
    archivedMessages.replaceChildren(...session.messages.map(messageRow));
    archivedMessages.hidden = false;
    backButton.hidden = false;
  }

  function renderHistory(notice = "") {
    closeReview();
    const rows = sessions.map((session) => {
      const row = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      const first = session.messages.find(({ role }) => role === "user") ?? session.messages[0];
      const preview = first.text.trim().replace(/\s+/g, " ");
      button.textContent = preview.length > 24 ? preview.slice(0, 24) + "…" : preview;
      const date = new Date(session.endedAt);
      const time = document.createElement("time");
      time.dateTime = date.toISOString();
      time.textContent = dateFormat.format(date);
      button.append(" · ", time);
      button.addEventListener("click", () => showReview(session, button));
      row.append(button);
      return row;
    });
    historyList.replaceChildren(...rows);
    clearButton.disabled = !hasStoredValue && !sessions.length;
    historyStatus.textContent = notice || (sessions.length ? "" : "还没有历史会话。");
  }

  function addMessage(role, value, turn) {
    const text = value.trim();
    if (!text) return;
    // 句子按播报顺序追加；同一话轮相邻的句子留在同一条消息里。
    const last = messages.at(-1);
    const follow = currentMessages.scrollHeight - currentMessages.clientHeight
      - currentMessages.scrollTop <= 32;
    if (role === "assistant" && last?.role === role && last.turn === turn) {
      last.text += "\n" + text;
      currentMessages.lastElementChild.querySelector("p").textContent = last.text;
    } else {
      messages.push({ role, text, turn });
      currentMessages.append(messageRow({ role, text }));
    }
    if (follow) currentMessages.scrollTop = currentMessages.scrollHeight;
  }

  function end() {
    if (ended) return;
    ended = true;
    endButton.hidden = true;
    document.body.dataset.session = "ended";
    onEnd();
    endedPanel.hidden = false;
    if (messages.length) {
      const session = {
        endedAt: Date.now(),
        messages: messages.map(({ role, text }) => ({ role, text })),
      };
      sessions = [session, ...sessions].slice(0, MAX_SESSIONS);
      try {
        sessionStorage.setItem(HISTORY_KEY, JSON.stringify(sessions));
        hasStoredValue = true;
        renderHistory();
      } catch {
        renderHistory("浏览器未保存这次对话，仍可在当前页面查看。");
      }
    }
    restartButton.focus();
  }

  function clearHistory() {
    sessions = [];
    try {
      sessionStorage.removeItem(HISTORY_KEY);
      hasStoredValue = false;
      renderHistory("已清除当前标签页的历史。");
    } catch {
      renderHistory("页面中的历史已清除，浏览器暂时无法清除已保存的记录。");
    }
  }

  let readNotice = "";
  try {
    const raw = sessionStorage.getItem(HISTORY_KEY);
    hasStoredValue = raw !== null;
    if (hasStoredValue) {
      const saved = JSON.parse(raw);
      if (Array.isArray(saved)) sessions = saved.filter(isArchivedSession).slice(0, MAX_SESSIONS);
    }
  } catch {
    readNotice = "暂时无法读取当前标签页的历史。";
  }

  endButton.addEventListener("click", end);
  restartButton.addEventListener("click", () => location.assign("/user"));
  backButton.addEventListener("click", () => closeReview({ restoreFocus: true }));
  clearButton.addEventListener("click", clearHistory);
  renderHistory(readNotice);
  tools.hidden = false;

  return {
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
