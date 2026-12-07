// 用户端（麻瓜版）：同一套数字人与会话，只保留聊天、设备和历史会话。
// 答辩版仍走 index.html 的完整界面；这里只改“怎么呈现”，不复制协议。

const SESSIONS_KEY = "psyche-user-sessions-v1";
const DRAFT_KEY = "psyche-user-current-v1";
const SCENE_KEY = "psyche-user-scene-v1";
const MAX_SESSIONS = 20;

const readJson = (key, fallback) => {
  try {
    const value = JSON.parse(localStorage.getItem(key));
    return value ?? fallback;
  } catch {
    return fallback;
  }
};

const writeJson = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // 隐私模式写不进去也不该影响本次对话。
  }
};

const removeKey = (key) => {
  try {
    localStorage.removeItem(key);
  } catch {}
};

const titleOf = (messages) => {
  const first = messages.find((item) => item.role === "user")?.text
    ?? messages.find((item) => item.role === "assistant")?.text
    ?? "新的对话";
  const text = first.replace(/\s+/g, " ").trim();
  return text.length > 18 ? text.slice(0, 18) + "…" : text;
};

const timeOf = (ms) => new Intl.DateTimeFormat("zh-CN", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
}).format(new Date(ms));

export function createUserClient() {
  const params = new URLSearchParams(location.search);
  if (params.get("ui") !== "user") return null;

  document.body.dataset.interface = "user";
  document.title = "和普绪喀聊聊";

  const chat = document.querySelector("#user-chat");
  const list = document.querySelector("#user-messages");
  const history = document.querySelector("#user-history");
  const sessionList = document.querySelector("#session-list");
  const endButton = document.querySelector("#end-session");
  const restartButton = document.querySelector("#restart-session");
  const endedCard = document.querySelector("#ended-card");
  const endedHistory = document.querySelector("#ended-history");
  const newButton = document.querySelector("#new-session");
  const historyToggle = document.querySelector("#history-toggle");
  const historyClose = document.querySelector("#history-close");
  const presence = document.querySelector("#presence-line");
  const connectionStatus = document.querySelector("#connection-status");
  const reviewBanner = document.querySelector("#review-banner");
  const reviewBack = document.querySelector("#review-back");
  const switchLink = document.querySelector("#interface-switch");
  const sceneToggle = document.querySelector("#scene-toggle");
  const sceneMenu = document.querySelector("#scene-menu");
  const sceneClose = document.querySelector("#scene-close");
  const sceneChoices = document.querySelector("#scene-choices");
  const weatherChoices = document.querySelector("#weather-choices");
  const themeChoices = document.querySelector("#theme-choices");
  const weatherSelect = document.querySelector("#weather-preset");
  const themeSelect = document.querySelector("#theme-preset");
  const heading = document.querySelector(".page-header h1");
  const eyebrow = document.querySelector(".page-header .project");
  const form = document.querySelector("#conversation-form");
  const input = document.querySelector("#conversation-input");
  const speech = document.querySelector("#speech-output");
  const voice = document.querySelector("#voice-select");
  const mic = document.querySelector("#microphone");
  const camera = document.querySelector("#camera");

  if (heading) heading.textContent = "和普绪喀聊聊";
  if (eyebrow) eyebrow.textContent = "普绪喀的回信";
  const formLabel = form?.querySelector("label");
  if (formLabel) formLabel.textContent = "写下你想说的";
  if (switchLink) {
    switchLink.href = "/demo";
    switchLink.textContent = "答辩版";
  }
  for (const node of [chat, endButton, historyToggle, sceneToggle]) {
    if (node) node.hidden = false;
  }
  history.hidden = false;

  const sessions = readJson(SESSIONS_KEY, []);
  let draft = readJson(DRAFT_KEY, null);
  // 上次页面被强制关掉（没来得及收尾）时，把残留草稿归档，再从新对话开始。
  if (draft?.messages?.length) {
    sessions.unshift({ ...draft, endedAt: draft.endedAt ?? Date.now() });
  }
  draft = { id: crypto.randomUUID(), startedAt: Date.now(), messages: [] };
  writeJson(DRAFT_KEY, draft);
  saveSessions();

  let ended = false;
  let reviewing = null;
  let lastAssistantTurn;
  // 重连会重发同一个 input_id 的终态转写；同一句用户话只呈现一次。
  const seenInputs = new Set();
  // 流式气泡状态必须在使用前初始化：renderMessages 会在 createUserClient 里先跑一次。
  let streamItem = null;
  let streamRow = null;
  let streamTurn = null;
  let streamSaveTimer;
  const scenePrefs = readJson(SCENE_KEY, { scene: "auto", weather: null, theme: null });

  function markChoice(container, attribute, value) {
    for (const button of container?.querySelectorAll(`button[data-${attribute}]`) ?? []) {
      button.setAttribute("aria-pressed", String(button.dataset[attribute] === value));
    }
  }

  function chooseScene(value) {
    scenePrefs.scene = value;
    writeJson(SCENE_KEY, scenePrefs);
    markChoice(sceneChoices, "scene", value);
    window.dispatchEvent(new CustomEvent("psyche-scene", {
      detail: { scene: value === "auto" ? null : value },
    }));
  }

  function chooseWeather(value) {
    scenePrefs.weather = value;
    writeJson(SCENE_KEY, scenePrefs);
    markChoice(weatherChoices, "weather", value);
    if (weatherSelect && weatherSelect.value !== value) {
      weatherSelect.value = value;
      weatherSelect.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function chooseTheme(value) {
    scenePrefs.theme = value;
    writeJson(SCENE_KEY, scenePrefs);
    markChoice(themeChoices, "theme", value);
    if (themeSelect && themeSelect.value !== value) {
      themeSelect.value = value;
      themeSelect.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function restoreScene() {
    chooseScene(scenePrefs.scene || "auto");
    const weather = scenePrefs.weather || weatherSelect?.value || "clear";
    const theme = scenePrefs.theme || themeSelect?.value || "morning";
    chooseWeather(weather);
    chooseTheme(theme);
  }

  function openSceneMenu() {
    if (!sceneMenu) return;
    sceneMenu.hidden = false;
    document.body.dataset.sceneMenu = "open";
    sceneToggle?.setAttribute("aria-expanded", "true");
  }

  function closeSceneMenu() {
    if (!sceneMenu) return;
    delete document.body.dataset.sceneMenu;
    sceneMenu.hidden = true;
    sceneToggle?.setAttribute("aria-expanded", "false");
  }

  function saveSessions() {
    writeJson(SESSIONS_KEY, sessions.slice(0, MAX_SESSIONS));
  }

  function saveDraft() {
    if (!ended) writeJson(DRAFT_KEY, draft);
  }

  function emptyHint() {
    const hint = document.createElement("li");
    hint.className = "chat-empty";
    hint.textContent = "从一句“你好”开始，普绪喀会记住这次对话。";
    list.append(hint);
  }

  function bubble(item) {
    const row = document.createElement("li");
    row.className = `msg ${item.role}`;
    const text = document.createElement("p");
    text.textContent = item.text;
    row.append(text);
    return row;
  }

  // 只有用户本来就在底部时才自动跟随；回看旧消息时不被新气泡拽走。
  function nearBottom() {
    return list.scrollHeight - list.scrollTop - list.clientHeight < 56;
  }

  function renderMessages(messages, { readonly = false } = {}) {
    list.replaceChildren();
    typingNode = null;
    resetStreamPointers();
    if (!messages.length) {
      emptyHint();
      return;
    }
    for (const item of messages) list.append(bubble(item));
    list.scrollTop = list.scrollHeight;
    if (readonly) list.setAttribute("aria-readonly", "true");
    else list.removeAttribute("aria-readonly");
  }

  let typingNode = null;
  let typingTimer;
  function showTyping() {
    if (ended || reviewing) return;
    clearTimeout(typingTimer);
    const stick = nearBottom();
    if (!typingNode) {
      typingNode = document.createElement("li");
      typingNode.className = "msg assistant typing";
      typingNode.setAttribute("aria-label", "普绪喀正在回应");
      for (let i = 0; i < 3; i += 1) typingNode.append(document.createElement("span"));
      list.querySelector(".chat-empty")?.remove();
      list.append(typingNode);
    }
    if (stick) list.scrollTop = list.scrollHeight;
    typingTimer = setTimeout(stopTyping, 45000);
  }
  function stopTyping() {
    clearTimeout(typingTimer);
    typingNode?.remove();
    typingNode = null;
  }

  function openHistory() {
    document.body.dataset.history = "open";
    historyToggle?.setAttribute("aria-expanded", "true");
    renderHistory();
  }
  function closeHistory() {
    delete document.body.dataset.history;
    historyToggle?.setAttribute("aria-expanded", "false");
  }

  function renderHistory() {
    sessionList.replaceChildren();
    if (!sessions.length) {
      const empty = document.createElement("li");
      empty.className = "chat-empty";
      empty.textContent = "还没有历史会话。";
      sessionList.append(empty);
      return;
    }
    sessions.slice(0, MAX_SESSIONS).forEach((session, index) => {
      const row = document.createElement("li");
      if (reviewing?.id === session.id) row.className = "active";
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.index = String(index);
      const title = document.createElement("span");
      title.textContent = titleOf(session.messages);
      const time = document.createElement("time");
      time.dateTime = new Date(session.endedAt ?? session.startedAt).toISOString();
      time.textContent = timeOf(session.endedAt ?? session.startedAt);
      button.append(title, time);
      row.append(button);
      sessionList.append(row);
    });
  }

  function review(index) {
    const session = sessions[index];
    if (!session) return;
    reviewing = session;
    stopTyping();
    closeHistory();
    closeSceneMenu();
    document.body.dataset.session = "review";
    reviewBanner.hidden = false;
    renderMessages(session.messages, { readonly: true });
    renderHistory();
  }

  function backToCurrent() {
    if (ended) return;
    reviewing = null;
    delete document.body.dataset.session;
    reviewBanner.hidden = true;
    renderMessages(draft.messages);
    renderHistory();
    input?.focus();
  }

  function add(role, text, turn) {
    if (!text) return null;
    if (role === "user") finishStream();
    const item = { role, text, at: Date.now() };
    if (turn) item.turn = turn;
    draft.messages.push(item);
    saveDraft();
    if (reviewing || ended) return item;
    list.querySelector(".chat-empty")?.remove();
    const row = bubble(item);
    const stick = role === "user" || nearBottom();
    list.append(row);
    if (stick) list.scrollTop = list.scrollHeight;
    return item;
  }

  function appendAssistant(text, turn) {
    if (!text) return;
    stopTyping();
    let last = draft.messages[draft.messages.length - 1];
    if (last?.role === "assistant" && last.turn === turn && !reviewing && !ended) {
      last.text += text;
      saveDraft();
      const row = list.lastElementChild;
      const stick = nearBottom();
      if (row?.classList.contains("assistant")) row.firstElementChild.textContent = last.text;
      if (stick) list.scrollTop = list.scrollHeight;
      return;
    }
    lastAssistantTurn = turn;
    add("assistant", text, turn);
  }

  function finalize() {
    if (!draft.messages.length) {
      removeKey(DRAFT_KEY);
      return;
    }
    sessions.unshift({ ...draft, endedAt: Date.now() });
    saveSessions();
    removeKey(DRAFT_KEY);
    draft = { ...draft, messages: [] };
  }

  async function end() {
    if (ended) return;
    ended = true;
    stopTyping();
    closeHistory();
    closeSceneMenu();
    document.body.dataset.session = "ended";
    finalize();
    renderHistory();
    endedCard.hidden = false;
    try {
      const preview = await import("./preview.mjs");
      preview.dispose?.();
    } catch {}
  }

  function startNew() {
    if (!ended) finalize();
    location.href = "/user";
  }

  endButton?.addEventListener("click", end);
  restartButton?.addEventListener("click", startNew);
  endedHistory?.addEventListener("click", openHistory);
  newButton?.addEventListener("click", startNew);
  historyToggle?.addEventListener("click", () => {
    if (document.body.dataset.history === "open") closeHistory();
    else openHistory();
  });
  historyClose?.addEventListener("click", closeHistory);
  reviewBack?.addEventListener("click", backToCurrent);
  sessionList?.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-index]");
    if (button) review(Number(button.dataset.index));
  });
  sceneToggle?.addEventListener("click", (event) => {
    event.stopPropagation();
    if (document.body.dataset.sceneMenu === "open") closeSceneMenu();
    else openSceneMenu();
  });
  sceneClose?.addEventListener("click", closeSceneMenu);
  sceneChoices?.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-scene]");
    if (button) chooseScene(button.dataset.scene);
  });
  weatherChoices?.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-weather]");
    if (button) chooseWeather(button.dataset.weather);
  });
  themeChoices?.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-theme]");
    if (button) chooseTheme(button.dataset.theme);
  });
  // 场景/天气/氛围是纯呈现设置，不替用户打开对白声音。
  document.addEventListener("pointerdown", (event) => {
    if (document.body.dataset.sceneMenu !== "open") return;
    if (event.target.closest?.("#scene-menu, #scene-toggle")) return;
    closeSceneMenu();
  }, true);
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (document.body.dataset.sceneMenu === "open") closeSceneMenu();
      else if (document.body.dataset.history === "open") closeHistory();
      else if (reviewing) backToCurrent();
    }
  });
  if (presence && connectionStatus) {
    new MutationObserver(() => {
      presence.textContent = connectionStatus.dataset.state === "offline"
        ? "连接中断 · 正在重连" : "在线 · 慢慢说，不着急";
    }).observe(connectionStatus, { attributes: true, attributeFilter: ["data-state"] });
  }

  // iOS/Chrome 都要求用户手势后才能出声；第一次点页面或敲键盘时把对白声音打开。
  // 点“对白声音/音色/结束”本身时不代劳，交给控件自己的处理。
  function enableVoice() {
    if (!speech || speech.disabled || speech.checked) return;
    speech.checked = true;
    speech.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function armVoice(event) {
    if (ended || reviewing) return;
    if (event.target.closest?.(
      "#speech-output, #voice-option, #end-session, #history-toggle, #history-close, "
      + "#ended-history, #new-session, #review-back, #scene-toggle, #scene-menu")) return;
    enableVoice();
    if (speech?.checked) {
      document.removeEventListener("pointerdown", armVoice, true);
      document.removeEventListener("keydown", armVoice, true);
    }
  }
  document.addEventListener("pointerdown", armVoice, true);
  document.addEventListener("keydown", armVoice, true);
  voice?.addEventListener("change", enableVoice);
  mic?.addEventListener("change", () => input?.focus());
  camera?.addEventListener("change", () => input?.focus());
  form?.addEventListener("submit", () => {
    reviewing && backToCurrent();
  });

  renderMessages(draft.messages);
  renderHistory();
  restoreScene();

  // 流式气泡：live-session 给出“已经说出来的累计文本”，这里只负责把它画出来。
  function scheduleStreamSave() {
    clearTimeout(streamSaveTimer);
    streamSaveTimer = setTimeout(saveDraft, 250);
  }

  function ensureStream(turn, text = "") {
    if (streamItem && streamTurn === turn) return;
    if (streamItem && (turn ?? null) === (streamTurn ?? null)) return;
    streamTurn = turn;
    stopTyping();
    const last = draft.messages[draft.messages.length - 1];
    // 只按 turn_id 归并。之前用“前缀 + 15 秒内”兜底，会把两轮都以“我在听”
    // 开头的新回复拼进上一轮气泡，正是用户看到的重复/串轮。
    if (last?.role === "assistant" && (last.turn ?? null) === (turn ?? null)
        && !reviewing && !ended) {
      streamItem = last;
      streamRow = list.lastElementChild;
      return;
    }
    const item = { role: "assistant", text: "", at: Date.now(), turn: turn ?? null };
    draft.messages.push(item);
    list.querySelector(".chat-empty")?.remove();
    const row = bubble(item);
    row.classList.add("streaming");
    list.append(row);
    streamItem = item;
    streamRow = row;
  }

  function finishStream() {
    clearTimeout(streamSaveTimer);
    streamRow?.classList.remove("streaming");
    streamItem = null;
    streamRow = null;
    streamTurn = null;
    saveDraft();
  }

  function resetStreamPointers() {
    streamItem = streamRow = streamTurn = null;
  }

  window.addEventListener("pagehide", () => {
    if (!ended) finalize();
  }, { once: true });

  return {
    view(next) {
      if (reviewing || ended) return;
      const spoken = next.spoken;
      if (!spoken || !spoken.text) return;
      ensureStream(spoken.turn, spoken.text);
      if (!streamItem || streamItem.text === spoken.text) return;
      const stick = nearBottom();
      streamItem.text = spoken.text;
      if (streamRow?.firstElementChild) streamRow.firstElementChild.textContent = spoken.text;
      if (stick) list.scrollTop = list.scrollHeight;
      scheduleStreamSave();
    },
    observe(event, result) {
      if (result !== "handle") return;
      if (event.type === "transcript" && event.is_final && event.text) {
        if (event.input_id) {
          if (seenInputs.has(event.input_id)) return;
          seenInputs.add(event.input_id);
          if (seenInputs.size > 200) seenInputs.delete(seenInputs.values().next().value);
        }
        add("user", event.text, event.turn_id);
        showTyping();
      } else if (event.type === "reply.text" && event.text) {
        // 不在收到文本时就铺满气泡：reply.text 比语音早到，必须等 spoken 逐句长出来。
        lastAssistantTurn = event.turn_id ?? lastAssistantTurn;
      } else if (event.type === "turn.state"
        && ["interrupted", "closing"].includes(event.state)) {
        stopTyping();
        finishStream();
      }
    },
  };
}
