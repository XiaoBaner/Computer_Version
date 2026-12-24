// 3D 搭配加载状态机（A043）。
// 每次搭配变更分配递增任务编号；只有最后一次加载成功且预览可用时才允许保存。
// 关闭/保存/失效会同步清理防抖、提示定时器与未提交的临时模型；旧请求晚到
// 只能被丢弃，不能回写状态、重绘画布或重新启用保存。
export function createSculptLoader({
  setTimeout: setTimer = (...args) => setTimeout(...args),
  clearTimeout: clearTimer = (id) => clearTimeout(id),
  debounceMs = 16,
  noticeMs = 350,
} = {}) {
  let figure = null;
  let active = false;
  let seq = 0;
  let readyTicket = 0;
  let readyDraft = null;
  let frame = null;
  let notice = null;
  let callbacks = { preview: () => {}, status: () => {}, onError: () => {} };

  function cancelTimers() {
    if (frame !== null) { clearTimer(frame); frame = null; }
    if (notice !== null) { clearTimer(notice); notice = null; }
  }

  function dispose(target) {
    try { target?.dispose?.(); } catch { /* already released */ }
  }

  function resetCallbacks(next = {}) {
    callbacks = { preview: () => {}, status: () => {}, onError: () => {}, ...next };
  }

  // 打开编辑器时登记本次临时模型。返回 false 表示没有可用模型。
  function start(nextFigure, nextCallbacks = {}) {
    cancelTimers();
    const old = figure;
    active = false;
    seq += 1;
    readyTicket = 0;
    readyDraft = null;
    figure = nextFigure || null;
    active = !!figure;
    seq += 1;
    resetCallbacks(nextCallbacks);
    if (old && old !== nextFigure) dispose(old);
    return active;
  }

  function update(draft) {
    if (!active || !figure) return false;
    const ticket = ++seq;
    readyTicket = 0;
    readyDraft = null;
    cancelTimers();
    callbacks.status("", false);
    notice = setTimer(() => {
      notice = null;
      if (!active || ticket !== seq) return;
      callbacks.status("正在加载搭配…", false);
    }, noticeMs);
    frame = setTimer(async () => {
      frame = null;
      if (!active || ticket !== seq || !figure) return;
      const target = figure;
      try {
        await target.load(draft);
        if (!active || ticket !== seq || figure !== target) return;
        if (notice !== null) { clearTimer(notice); notice = null; }
        try {
          callbacks.preview(target, draft);
        } catch (error) {
          callbacks.onError(error);
          readyTicket = 0;
          readyDraft = null;
          callbacks.status("此搭配加载失败，请重选或重置", false);
          return;
        }
        readyTicket = ticket;
        readyDraft = draft;
        callbacks.status("", true);
      } catch (error) {
        if (!active || ticket !== seq || figure !== target) return;
        if (notice !== null) { clearTimer(notice); notice = null; }
        callbacks.onError(error);
        callbacks.status("此搭配加载失败，请重选或重置", false);
      }
    }, debounceMs);
    return true;
  }

  function canSave() {
    return active && !!figure && readyTicket > 0 && readyTicket === seq;
  }

  // 保存按钮只能提交最后一次加载成功且预览可用的草稿；失败/未加载返回 null。
  function takeForSave() {
    if (!canSave()) return null;
    const taken = { figure, draft: readyDraft };
    active = false;
    seq += 1;
    readyTicket = 0;
    readyDraft = null;
    cancelTimers();
    figure = null;
    resetCallbacks();
    return taken;
  }

  // 关闭或重置：递增代次、清理全部定时器并释放未提交的临时模型（幂等）。
  function close() {
    const hadState = active || !!figure || frame !== null || notice !== null;
    active = false;
    seq += 1;
    readyTicket = 0;
    readyDraft = null;
    cancelTimers();
    const old = figure;
    figure = null;
    resetCallbacks();
    if (old) dispose(old);
    return hadState;
  }

  return {
    start, update, close, canSave, takeForSave,
    isActive: () => active,
    pendingTimers: () => Number(frame !== null) + Number(notice !== null),
    sequence: () => seq,
    figure: () => figure,
  };
}
