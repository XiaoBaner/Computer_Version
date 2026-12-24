export function bindMemories(root, { reveal = true } = {}) {
  const list = root.querySelector("#memories");
  const legacyDraft = root.querySelector("#draft");
  const status = root.querySelector("#memory-status");
  let retry = root.querySelector("#memory-retry");
  if (!retry) {
    retry = document.createElement("button");
    retry.type = "button";
    retry.id = "memory-retry";
    retry.textContent = "重试";
    retry.hidden = true;
    if (status && status.parentNode) status.parentNode.insertBefore(retry, status.nextSibling);
    else root.append(retry);
  }
  let draftList = root.querySelector("#draft-list");
  if (!draftList) {
    draftList = document.createElement("div");
    draftList.id = "draft-list";
    draftList.className = "draft-list";
    root.insertBefore(draftList, legacyDraft || null);
  }
  let draftCount = root.querySelector("#draft-count");
  if (!draftCount) {
    draftCount = document.createElement("p");
    draftCount.id = "draft-count";
    draftCount.className = "hint";
    draftCount.setAttribute("role", "status");
    draftList.parentNode.insertBefore(draftCount, draftList);
  }
  if (legacyDraft) legacyDraft.hidden = true;
  const drafts = new Map();
  let pendingRevoke = null;
  const UNAVAILABLE = "记忆暂不可用，可重试。";

  async function request(path, options) {
    let response;
    try {
      response = await fetch(path, options);
    } catch (error) {
      const unavailable = new Error(UNAVAILABLE);
      unavailable.unavailable = true;
      throw unavailable;
    }
    let result = null;
    try { result = await response.json(); } catch (error) { result = null; }
    if (!response.ok) {
      const failure = new Error(result?.error?.message || "记忆操作失败，请重试。");
      failure.status = response.status;
      throw failure;
    }
    return response.status === 204 ? null : result;
  }

  async function update(path, method, body) {
    try {
      const payload = body ? {headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)} : {};
      await request(path, {method, ...payload});
      await refresh();
      return true;
    } catch (error) {
      status.textContent = error.unavailable ? UNAVAILABLE : error.message;
      return false;
    }
  }

  function locate(row) {
    const focus = () => {
      if (!row.isConnected || row.offsetParent === null) return false;
      row.scrollIntoView({block: "center"});
      row.focus({preventScroll: true});
      const rect = row.getBoundingClientRect();
      const height = window.innerHeight || document.documentElement.clientHeight;
      return rect.width > 0 && rect.top >= 0 && rect.bottom <= height;
    };
    if (focus()) return;
    let tries = 0;
    const step = () => {
      if (!pendingRevoke || !row.isConnected) return;
      if (focus()) return;
      if (++tries < 300) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }

  async function confirmRevoke(item) {
    const path = "/api/memories/" + encodeURIComponent(item.memory_id);
    if (await update(path, "DELETE")) {
      pendingRevoke = null;
      status.textContent = "已删除这条记录。";
    }
  }

  async function cancelRevoke() {
    pendingRevoke = null;
    await refresh();
    status.textContent = "已取消删除，这条记录仍在。本会话仍暂停使用该称呼。";
  }

  function renderRevoke(item) {
    const row = document.createElement("li");
    row.className = "memory-row memory-revoke-pending";
    row.dataset.memoryId = item.memory_id;
    row.dataset.revokePending = "true";
    row.tabIndex = -1;
    row.setAttribute("aria-label", "待确认删除：" + item.text);
    row.style.border = "2px solid #d97706";
    row.style.background = "#fff7e6";
    row.style.padding = "8px";
    row.style.borderRadius = "8px";
    row.style.flexWrap = "wrap";
    const note = document.createElement("p");
    note.className = "memory-revoke-note";
    note.setAttribute("role", "status");
    note.style.flexBasis = "100%";
    note.style.margin = "0 0 4px";
    note.textContent = "还没删除，请在这条记录上确认。";
    const input = document.createElement("input");
    input.value = item.text;
    input.maxLength = 300;
    input.setAttribute("aria-label", "已保存的记忆");
    input.readOnly = true;
    input.style.flex = "1 1 90px";
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.dataset.revokeConfirm = "true";
    confirm.textContent = "确认删除";
    confirm.onclick = () => confirmRevoke(item);
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.dataset.revokeCancel = "true";
    cancel.textContent = "取消";
    cancel.onclick = () => cancelRevoke();
    row.append(note, input, confirm, cancel);
    return row;
  }

  function render(item) {
    if (pendingRevoke && pendingRevoke.memory_id === item.memory_id) return renderRevoke(item);
    const row = document.createElement("li");
    row.dataset.memoryId = item.memory_id;
    const input = document.createElement("input");
    const save = document.createElement("button");
    const remove = document.createElement("button");
    input.value = item.text;
    input.maxLength = 300;
    input.setAttribute("aria-label", "已保存的记忆");
    save.textContent = "修改";
    remove.textContent = "撤回";
    const path = "/api/memories/" + encodeURIComponent(item.memory_id);
    save.onclick = () => update(path, "PATCH", {text: input.value, revision: item.revision});
    remove.onclick = () => update(path, "DELETE");
    row.append(input, save, remove);
    return row;
  }

  function renderDrafts() {
    const rows = [];
    for (const [id, item] of drafts) {
      const row = document.createElement("div");
      row.className = "set-row draft-item";
      row.dataset.draftId = id;
      const label = document.createElement("label");
      label.textContent = "待确认记忆：";
      const input = document.createElement("input");
      input.type = "text";
      input.maxLength = 300;
      input.dataset.draftText = "true";
      input.setAttribute("aria-label", "待确认记忆");
      input.value = item.text;
      input.addEventListener("input", () => { item.text = input.value; });
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.dataset.draftConfirm = "true";
      confirm.textContent = "确认保存";
      confirm.addEventListener("click", () => confirmDraft(id));
      const discard = document.createElement("button");
      discard.type = "button";
      discard.dataset.draftDiscard = "true";
      discard.textContent = "丢弃";
      discard.addEventListener("click", () => discardDraft(id));
      row.append(label, input, confirm, discard);
      rows.push(row);
    }
    draftList.replaceChildren(...rows);
    draftCount.textContent = drafts.size ? "待确认的记忆：" + drafts.size + " 条" : "";
    if (legacyDraft) legacyDraft.hidden = true;
  }

  function draftRow(id) {
    return Array.from(draftList.querySelectorAll(".draft-item")).find((row) => row.dataset.draftId === id) || null;
  }

  async function confirmDraft(id) {
    const item = drafts.get(id);
    if (!item) return;
    const row = draftRow(id);
    const input = row ? row.querySelector("[data-draft-text]") : null;
    const text = input ? input.value : item.text;
    const ok = await update("/api/memory-drafts/" + encodeURIComponent(id) + "/confirm", "POST", {text});
    if (ok && drafts.get(id) === item) {
      drafts.delete(id);
      renderDrafts();
    }
  }

  async function discardDraft(id) {
    const item = drafts.get(id);
    if (!item) return;
    const ok = await update("/api/memory-drafts/" + encodeURIComponent(id), "DELETE");
    if (ok && drafts.get(id) === item) {
      drafts.delete(id);
      renderDrafts();
    }
  }

  async function refresh() {
    try {
      const result = await request("/api/memories");
      const items = Array.isArray(result?.items) ? result.items : [];
      const rows = items.map(render);
      list.replaceChildren(...rows);
      list.hidden = false;
      retry.hidden = true;
      if (pendingRevoke) {
        const target = rows.find((row) => row.dataset.memoryId === pendingRevoke.memory_id);
        if (target) locate(target);
        else status.textContent = "没有找到这条记录，尚未删除任何内容。";
      } else {
        status.textContent = items.length ? "" : "暂无已保存的记忆";
      }
    } catch (error) {
      // A read failure is never rendered as an empty list; show explicit
      // unavailable state and a retry control instead.
      list.replaceChildren();
      list.hidden = true;
      retry.hidden = false;
      status.textContent = UNAVAILABLE;
    }
  }

  retry.addEventListener("click", () => { retry.disabled = true; refresh().finally(() => { retry.disabled = false; }); });

  function apply(event) {
    if (event.type === "memory.saved") {
      refresh();
    } else if (event.type === "memory.propose") {
      if (!event.draft_id) return;
      drafts.set(String(event.draft_id), { text: String(event.text || "") });
      renderDrafts();
    } else if (event.type === "memory.revoke") {
      // Locate the matching saved record for confirmation, never delete it here.
      pendingRevoke = {memory_id: event.memory_id, text: event.text};
      refresh();
    }
  }

  renderDrafts();
  if (reveal) root.hidden = false;
  return {refresh, apply, drafts: () => Array.from(drafts, ([id, item]) => ({ id, text: item.text }))};
}
