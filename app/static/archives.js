// Archive consent, close/delete confirmation, and per-archive detail panel.
// Every value is rendered with textContent; closing archives submits an
// explicit enabled=false only after a second confirmation, then always
// re-reads consent and the list before announcing deletion.
const REQUIRED_NOTICE = "关闭将删除本账号全部对话归档，无法恢复。已保存的独立偏好和本地回信不受影响。";
const CLOSED_TEXT = "已关闭归档，本账号全部对话归档已删除。已保存的独立偏好和本地回信不受影响。";
const FAILED_TEXT = "关闭未完成，归档尚未删除。请核对后重试。";
const UNAVAILABLE_TEXT = "暂不可用，可重试。";

export function bindArchives(host) {
  if (!host.dataset.skeleton) {
    host.dataset.skeleton = "1";
    host.innerHTML = `
      <section id="archive-panel" aria-label="对话归档">
        <h4>对话归档</h4>
        <p id="archive-consent-text" class="hint"></p>
        <div class="archive-actions">
          <button id="archive-consent-toggle" type="button"></button>
          <button id="archive-close-open" type="button">关闭归档</button>
          <button id="archive-refresh" type="button">刷新</button>
        </div>
        <p id="archive-state-text" class="hint"></p>
        <p id="archive-status" class="hint" role="status"></p>
        <div id="archive-unavailable" hidden>
          <p class="hint">${UNAVAILABLE_TEXT}</p>
          <button id="archive-retry" type="button">重试</button>
        </div>
        <ul id="archive-list"></ul>
        <div id="archive-detail" hidden></div>
        <div id="archive-close-question" role="alertdialog" aria-modal="false"
             aria-labelledby="archive-close-title" hidden>
          <h5 id="archive-close-title">确认关闭归档？</h5>
          <p id="archive-close-notice">${REQUIRED_NOTICE}</p>
          <div class="archive-actions">
            <button id="archive-close-cancel" type="button">取消</button>
            <button id="archive-close-submit" type="button">关闭并删除全部归档</button>
          </div>
        </div>
      </section>`;
  }
  const consentText = host.querySelector("#archive-consent-text");
  const toggleBtn = host.querySelector("#archive-consent-toggle");
  const closeOpenBtn = host.querySelector("#archive-close-open");
  const refreshBtn = host.querySelector("#archive-refresh");
  const stateText = host.querySelector("#archive-state-text");
  const statusText = host.querySelector("#archive-status");
  const unavailableBox = host.querySelector("#archive-unavailable");
  const retryBtn = host.querySelector("#archive-retry");
  const list = host.querySelector("#archive-list");
  const detailBox = host.querySelector("#archive-detail");
  const closeQuestion = host.querySelector("#archive-close-question");
  const cancelBtn = host.querySelector("#archive-close-cancel");
  const submitBtn = host.querySelector("#archive-close-submit");

  let state = { consent: null, items: [] };
  let unavailable = false;
  let busy = false;
  let loaded = false;
  let deletePending = null;
  let detailSession = null;
  let detailData = null;
  let loadSequence = 0;

  async function readJson(response) {
    let body = null;
    try { body = await response.json(); } catch (error) { body = null; }
    if (!response.ok) {
      const message = body && body.error && body.error.message;
      const error = new Error(message || "归档请求失败，请重试。");
      error.status = response.status;
      throw error;
    }
    return body;
  }

  async function fetchConsent() {
    const response = await fetch("/api/archives/consent", { headers: { Accept: "application/json" } });
    const body = await readJson(response);
    if (!body || typeof body.enabled !== "boolean") throw new Error("归档授权状态无效。");
    return body.enabled;
  }

  async function fetchList() {
    const response = await fetch("/api/archives", { headers: { Accept: "application/json" } });
    const body = await readJson(response);
    const items = body && Array.isArray(body.items) ? body.items : null;
    if (!items) throw new Error("归档列表无效。");
    return items;
  }

  function setDisabled(element, value) {
    if (element) element.disabled = !!value;
  }

  function formatTime(seconds) {
    const value = Number(seconds);
    if (!Number.isFinite(value) || value <= 0) return "时间未知";
    try {
      return new Date(value * 1000).toLocaleString("zh-CN", { hour12: false });
    } catch (error) {
      return "时间未知";
    }
  }

  function makeButton(label, onClick) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
  }

  function render() {
    const consent = state.consent === true;
    const known = state.consent !== null;
    consentText.textContent = unavailable ? "会话归档授权：暂不可用"
      : consent ? "会话归档授权：已开启" : "会话归档授权：未开启";
    stateText.textContent = unavailable ? UNAVAILABLE_TEXT
      : !known ? "" : consent ? `当前有 ${state.items.length} 条对话归档。` : "当前未开启会话归档授权。";
    toggleBtn.textContent = consent ? "关闭授权" : "开启归档授权";
    setDisabled(toggleBtn, unavailable || busy);
    setDisabled(closeOpenBtn, unavailable || busy || !consent);
    setDisabled(refreshBtn, busy);
    setDisabled(retryBtn, busy);
    unavailableBox.hidden = !unavailable;
    if (unavailable) {
      list.replaceChildren();
      detailBox.hidden = true;
      detailBox.replaceChildren();
      closeQuestion.hidden = true;
    } else {
      renderList();
      renderDetail();
      if (!consent) closeQuestion.hidden = true;
    }
    setDisabled(cancelBtn, busy);
    setDisabled(submitBtn, busy);
  }

  function renderList() {
    if (!loaded) {
      list.replaceChildren();
      return;
    }
    if (!state.items.length) {
      const empty = document.createElement("li");
      empty.className = "hint";
      empty.textContent = "暂无对话归档。";
      list.replaceChildren(empty);
      return;
    }
    const rows = state.items.map((item) => {
      const row = document.createElement("li");
      row.dataset.sessionId = item.session_id;
      const info = document.createElement("div");
      info.className = "archive-info";
      const title = document.createElement("b");
      title.textContent = item.closed_at ? "已关闭的归档" : "进行中的归档";
      const small = document.createElement("small");
      small.textContent = (item.closed_at ? "已关闭" : "进行中") + " · "
        + formatTime(item.touched_at || item.started_at);
      info.append(title, small);
      const buttons = document.createElement("div");
      buttons.className = "archive-buttons";
      if (deletePending === item.session_id) {
        const note = document.createElement("small");
        note.textContent = "确认删除这条归档？";
        buttons.append(note,
          makeButton("确认删除", () => deleteItem(item.session_id)),
          makeButton("取消", () => { deletePending = null; renderList(); }));
      } else {
        buttons.append(
          makeButton("查看", () => showDetail(item.session_id)),
          makeButton("导出", () => exportItem(item.session_id)),
          makeButton("删除", () => { deletePending = item.session_id; renderList(); }));
      }
      row.append(info, buttons);
      return row;
    });
    list.replaceChildren(...rows);
  }

  function renderDetail() {
    if (!detailSession || !detailData || !state.items.some((item) => item.session_id === detailSession)) {
      detailBox.hidden = true;
      detailBox.replaceChildren();
      return;
    }
    detailBox.replaceChildren();
    const heading = document.createElement("b");
    heading.textContent = detailData.closed_at ? "归档详情 · 已关闭" : "归档详情 · 进行中";
    detailBox.append(heading);
    const turns = Array.isArray(detailData.turns) ? detailData.turns : [];
    turns.forEach((turn, index) => {
      const line = document.createElement("p");
      line.textContent = `第${turn.ordinal ?? index + 1}轮 · 用户：${turn.text ?? ""}`;
      detailBox.append(line);
      (Array.isArray(turn.sentences) ? turn.sentences : []).forEach((sentence) => {
        const reply = document.createElement("p");
        reply.textContent = `回复：${sentence.text ?? ""}`;
        detailBox.append(reply);
      });
    });
    const summaries = Array.isArray(detailData.summary) ? detailData.summary : [];
    summaries.forEach((entry) => {
      const fields = entry.fields || {};
      Object.entries(fields).forEach(([name, record]) => {
        if (!record || !record.text) return;
        const line = document.createElement("p");
        line.textContent = `摘要 · ${name}：${record.text}`;
        detailBox.append(line);
      });
    });
    detailBox.append(makeButton("收起", () => {
      detailSession = null;
      detailData = null;
      renderDetail();
    }));
    detailBox.hidden = false;
  }

  async function loadState() {
    const sequence = ++loadSequence;
    try {
      const [enabled, items] = await Promise.all([fetchConsent(), fetchList()]);
      if (sequence !== loadSequence) return false;
      state = { consent: enabled, items };
      unavailable = false;
      loaded = true;
      render();
      return true;
    } catch (error) {
      if (sequence !== loadSequence) return false;
      state = { consent: null, items: [] };
      unavailable = true;
      loaded = false;
      detailSession = null;
      detailData = null;
      deletePending = null;
      render();
      return false;
    }
  }

  async function refresh() {
    if (busy) return false;
    statusText.textContent = "";
    return loadState();
  }

  async function setConsent(enabled) {
    if (busy || unavailable) return;
    busy = true;
    render();
    let failed = false;
    try {
      const response = await fetch("/api/archives/consent", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ enabled }),
      });
      await readJson(response);
    } catch (error) {
      failed = true;
    }
    busy = false;
    const ok = await loadState();
    if (failed) {
      statusText.textContent = enabled ? "开启未完成，请重试。" : FAILED_TEXT;
    } else if (ok && state.consent === enabled) {
      if (enabled) {
        statusText.textContent = "已开启会话归档授权。";
      } else if (state.items.length === 0) {
        closeQuestion.hidden = true;
        statusText.textContent = CLOSED_TEXT;
      } else {
        statusText.textContent = FAILED_TEXT;
      }
    } else if (ok) {
      statusText.textContent = enabled ? "开启未完成，请重试。" : FAILED_TEXT;
    } else {
      statusText.textContent = "归档状态暂未确认，请重试。";
    }
  }

  async function submitClose() {
    if (busy || unavailable || state.consent !== true) return;
    busy = true;
    render();
    let failed = false;
    try {
      const response = await fetch("/api/archives/consent", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      await readJson(response);
    } catch (error) {
      failed = true;
    }
    busy = false;
    const ok = await loadState();
    if (failed) {
      statusText.textContent = FAILED_TEXT;
    } else if (ok && state.consent === false && state.items.length === 0) {
      closeQuestion.hidden = true;
      statusText.textContent = CLOSED_TEXT;
    } else if (ok) {
      statusText.textContent = FAILED_TEXT;
    } else {
      statusText.textContent = "关闭结果暂未确认，请重试。";
    }
  }

  async function showDetail(sessionId) {
    try {
      const response = await fetch("/api/archives/" + encodeURIComponent(sessionId), {
        headers: { Accept: "application/json" },
      });
      const data = await readJson(response);
      detailSession = sessionId;
      detailData = data;
      renderDetail();
    } catch (error) {
      detailSession = null;
      detailData = null;
      detailBox.hidden = false;
      detailBox.replaceChildren();
      const line = document.createElement("p");
      line.className = "hint";
      line.textContent = error && error.status === 404 ? "记录不可访问，请刷新列表。" : "详情暂不可用，请重试。";
      detailBox.append(line);
    }
  }

  async function exportItem(sessionId) {
    try {
      const response = await fetch("/api/archives/" + encodeURIComponent(sessionId), {
        headers: { Accept: "application/json" },
      });
      const data = await readJson(response);
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "psyche-archive-" + sessionId + ".json";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      statusText.textContent = "已导出这条归档。";
    } catch (error) {
      statusText.textContent = "导出未完成，请重试。";
    }
  }

  async function deleteItem(sessionId) {
    if (busy) return;
    busy = true;
    render();
    let failed = false;
    try {
      const response = await fetch("/api/archives/" + encodeURIComponent(sessionId), { method: "DELETE" });
      if (!response.ok) {
        await readJson(response).catch(() => null);
        throw new Error("删除未完成，请重试。");
      }
    } catch (error) {
      failed = true;
    }
    busy = false;
    deletePending = null;
    if (detailSession === sessionId) {
      detailSession = null;
      detailData = null;
    }
    const ok = await loadState();
    if (failed) statusText.textContent = "删除未完成，请重试。";
    else if (ok) statusText.textContent = "已删除这条归档。";
    else statusText.textContent = "删除结果暂未确认，请重试。";
  }

  toggleBtn.addEventListener("click", () => setConsent(state.consent !== true));
  refreshBtn.addEventListener("click", () => refresh());
  retryBtn.addEventListener("click", () => refresh());
  closeOpenBtn.addEventListener("click", () => {
    if (busy || unavailable || state.consent !== true) return;
    closeQuestion.hidden = false;
    try { cancelBtn.focus(); } catch (error) { /* ignore */ }
    try { closeQuestion.scrollIntoView({ block: "nearest" }); } catch (error) { /* ignore */ }
  });
  cancelBtn.addEventListener("click", () => {
    closeQuestion.hidden = true;
    try { closeOpenBtn.focus(); } catch (error) { /* ignore */ }
  });
  submitBtn.addEventListener("click", () => submitClose());

  render();
  return {
    refresh,
    getState() {
      return { consent: state.consent, items: state.items.slice(), unavailable, loaded };
    },
  };
}
