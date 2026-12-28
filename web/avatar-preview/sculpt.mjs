import { createSculptLoader } from "./sculpt-loader.mjs";

// All landmarks use the 1086 × 1448 space of the local transparent portraits.
export const faces = {
  psyche: { x: 545, y: 364, span: 136, nose: 454, mouth: 515, radius: 54, arc: 4, chin: 605, lid: "#d9a588" },
  lin: { x: 537, y: 260, span: 114, nose: 336, mouth: 387, radius: 49, arc: 5, chin: 472, lid: "#ce9679" },
  tang: { x: 542, y: 322, span: 135, nose: 411, mouth: 466, radius: 59, arc: 8, chin: 559, lid: "#e3ad8e" },
};

const el = id => document.getElementById(id);
const storeKey = "psyche-forge-v1";

export function bindSculpt({ apply, canRestore }) {
  const stage = document.createElement("canvas");
  stage.id = "human-stage";
  stage.width = 1060;
  stage.height = 600;
  stage.hidden = true;
  stage.setAttribute("aria-label", "自定义 3D 角色");
  el("stage").append(stage);
  const stageContext = stage.getContext("2d");
  const dialog = el("sculpt-dialog"), view = el("sculpt-view"), label = el("forge-loading");
  const editorContext = view.getContext("2d");
  const menu = el("edit-mode"), options = el("outfit"), save = el("save-face");
  const fullButton = el("compare-face");
  const bases = [...el("bases").querySelectorAll("button")];
  let saved, api, studio, ready, current, draft, yaw, drag, full, openSeq = 0;
  let section = "hair", zoom = 72, lastKey;
  const undo = el("undo-face");
  const historyStack = [];
  function remember() {
    if (historyStack.length >= 30) historyStack.shift();
    historyStack.push(draft);
    undo.disabled = false;
  }
  undo.addEventListener("click", () => {
    if (!historyStack.length) return;
    draft = historyStack.pop();
    undo.disabled = historyStack.length === 0;
    renderOptions(false);
    update();
  });
  try { saved = JSON.parse(localStorage.getItem(storeKey)); } catch {}
  function init() {
    if (!ready) ready = (async () => {
      api = await import("./human.mjs");
      studio = await api.openStudio();
    })().catch(error => { ready = undefined; throw error; });
    return ready;
  }
  function status(message, canSave = false) {
    label.textContent = message;
    label.hidden = !message;
    save.disabled = !canSave;
  }
  const loader = createSculptLoader();
  function useFigure(next, write) {
    current?.dispose();
    current = next;
    lastKey = undefined;
    apply({
      draw(pose, opening) {
        const gap = Math.round(opening*32)/32;
        const key = [pose.expression, pose.mouth, pose.eyelid, gap, zoom, pose.eyeOpen,
          pose.jawLevel, pose.mouthTone, ...Object.values(pose.affect || {})].join("/");
        if (key === lastKey) return;
        lastKey = key;
        current.show(stageContext, { pose, opening:gap, zoom });
      },
      zoom(value) {
        zoom = value;
        lastKey = undefined;
        current.show(stageContext, { zoom });
      },
      thumbnail(c) { current.show(c, { zoom:65 }); },
    }, write);
  }
  if (saved && typeof saved === "object" && !Array.isArray(saved) && typeof saved.male === "boolean") {
    init().then(async () => {
      const parsed = api.restoreRecipe(studio.editor, saved);
      if (!parsed.ok) {
        el("look-status").textContent = "旧配方结构不可判定，已拒绝恢复";
        return;
      }
      const restored = studio.createFigure();
      try {
        await restored.load(parsed.model);
      } catch (error) {
        restored.dispose?.();
        throw error;
      }
      if (typeof canRestore === "function" && !canRestore()) {
        restored.dispose?.();
        return;
      }
      if (current) restored.dispose();
      else {
        useFigure(restored, false);
        if (parsed.report.rejectedCount) el("look-status").textContent = "旧配方部分项目已回退默认";
      }
    }).catch(() => { el("look-status").textContent = "3D 载入失败，请重新创建"; });
  } else if (saved && (typeof saved !== "object" || Array.isArray(saved))) {
    el("look-status").textContent = "旧配方结构不可判定，已拒绝恢复";
  }

  function preview() {
    const width = Math.min(1050, Math.max(300, Math.round(view.clientWidth / Math.max(view.clientHeight,1) * view.height)));
    if (width !== view.width) view.width = width;
    loader.figure()?.show(editorContext, { full, yaw });
  }
  new ResizeObserver(() => { if (dialog.open && loader.figure()) preview(); }).observe(view);
  function setFull(next) {
    full = next;
    fullButton.textContent = full ? "查看近景" : "查看全身";
    fullButton.setAttribute("aria-pressed", String(full));
    preview();
  }
  function update() {
    save.disabled = true;
    loader.update(draft);
  }
  function button(name, active, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = name;
    b.setAttribute("aria-pressed", String(active));
    b.addEventListener("click", onClick);
    return b;
  }
  function renderOptions(reset = true) {
    const { editor } = studio;
    for (const b of bases) b.setAttribute("aria-pressed", String((b.dataset.base === "male") === !!draft.gender));
    const group = editor.sections.find(g => g.id === section);
    const scroll = options.scrollTop;
    options.replaceChildren();
    for (const b of menu.children) b.setAttribute("aria-pressed", String(b.dataset.section === section));
    const controls = [...group.controls];
    if (section === "hair") controls.reverse();
    for (const control of controls) {
      const { kind, id, value } = control;
      const key = section + "." + id;
      if (kind === "slider") {
        const row = document.createElement("label"), range = document.createElement("input"), v = document.createElement("span");
        range.type = "range";
        range.name = id;
        range.min = control.min;
        range.max = control.max;
        range.step = control.step;
        range.value = value(draft);
        const showValue = () => v.textContent = id === "age" ? Math.round(18 + 72*value(draft)) + " 岁" : Math.round(value(draft)*100);
        showValue();
        let dragging = false;
        range.addEventListener("change", () => { dragging = false; });
        range.addEventListener("input", () => {
          if (!dragging) remember();
          dragging = true;
          draft = editor.normalize(control.apply(draft, range.valueAsNumber));
          showValue();
          update();
        });
        row.append(api.names[id] || control.label, range, v);
        options.append(row);
        continue;
      }
      if (kind === "color" && ["headwear","outfit"].includes(section) && !studio.tintable(draft, section)) continue;
      const swatches = kind === "color" || control.display === "swatch";
      const title = document.createElement("strong");
      const groupName = { "hair.color":"发色", "eyes.color":"瞳色", "brows.color":"眉色", "eyes.lashes":"睫毛",
        "outfit.color":"衣服颜色", "headwear.color":"头饰颜色" }[key] || api.names[section];
      const grid = document.createElement("div");
      grid.className = swatches ? "swatches" : "forge-grid";
      grid.dataset.control = key;
      grid.setAttribute("role", "group");
      grid.setAttribute("aria-label", groupName);
      let items = kind === "color" ? control.colors.map((color,i) => ({ id:color, swatch:color, label:groupName+(i+1) })) : control.options;
      if (section === "outfit" && kind === "choice") {
        const sex = draft.gender ? "male" : "female";
        items = [...items].sort((a,b) => studio.rank(b.id,sex) - studio.rank(a.id,sex));
      }
      title.textContent = groupName + " · " + items.filter(o => o.id !== null).length;
      options.append(title, grid);
      items.forEach((item, i) => {
        const name = item.id === null ? "无" : api.names[item.id] || (swatches ? item.label : groupName + " " + (i+1));
        const b = button(swatches ? "" : name, value(draft) === item.id, () => {
          remember();
          if (section === "hair" && id === "style") draft = { ...draft, clothes:draft.clothes.filter(v => !editor.allowed.headwear.includes(v)) };
          draft = editor.normalize(control.apply(draft, item.id));
          renderOptions(false);
          options.querySelector('[data-control="'+key+'"]')?.children[i]?.focus({preventScroll:true});
          update();
        });
        b.title = name;
        b.setAttribute("aria-label", name);
        if (swatches) b.style.backgroundColor = item.swatch;
        else if (item.preview) {
          const icon = document.createElement("img");
          icon.src = item.preview;
          icon.alt = "";
          b.prepend(icon);
        }
        grid.append(b);
      });
    }
    options.scrollTop = reset ? 0 : scroll;
  }
  function buildMenu() {
    menu.replaceChildren();
    for (const g of studio.editor.sections) {
      const b = button(g.label, g.id === section, () => {
        section = g.id;
        setFull(g.framing === "body");
        renderOptions();
      });
      b.dataset.section = g.id;
      menu.append(b);
    }
  }
  el("choose-sculpt").addEventListener("click", async () => {
    dialog.showModal();
    const ticket = ++openSeq;
    status("正在加载本机 3D 模型…", false);
    for (const b of dialog.querySelectorAll("button:not(#sculpt-close)")) b.disabled = true;
    try {
      await init();
      if (ticket !== openSeq || !dialog.open) return;
      const opened = loader.start(studio.createFigure(), {
        preview: () => preview(),
        status,
        onError: (error) => console.warn("3D 预览", error),
      });
      if (!opened) { status("3D 加载失败，请检查连接和 WebGL 2 支持", false); return; }
      const parsed = api.restoreRecipe(studio.editor, saved);
      if (!parsed.ok) {
        loader.close();
        status("旧配方结构不可判定，已拒绝恢复", false);
        for (const b of dialog.querySelectorAll("button:not(#sculpt-close)")) b.disabled = true;
        return;
      }
      draft = parsed.model;
      if (parsed.report?.rejectedCount) el("look-status").textContent = "旧配方部分项目已回退默认";
      section = "hair";
      yaw = 0;
      setFull(false);
      buildMenu();
      renderOptions();
      for (const b of dialog.querySelectorAll("button:not(#save-face):not(#undo-face)")) b.disabled = false;
      update();
    } catch (error) {
      if (ticket === openSeq) status("3D 加载失败，请检查连接和 WebGL 2 支持", false);
      console.warn(error);
    }
  });
  for (const b of bases) b.addEventListener("click", () => {
    const male = b.dataset.base === "male";
    if (male === !!draft.gender) return;
    remember();
    const initial = api.starter(studio.editor, male);
    draft = studio.editor.normalize({ ...draft, gender:initial.gender, hair:initial.hair, clothes:initial.clothes });
    renderOptions();
    update();
  });
  el("reset-face").addEventListener("click", () => {
    remember();
    draft = api.starter(studio.editor, !!draft.gender);
    yaw = 0;
    renderOptions();
    update();
  });
  el("random-face").addEventListener("click", () => {
    remember();
    const editor = studio.editor;
    const random = editor.randomize();
    random.gender = draft.gender;
    random.clothes = draft.clothes;
    draft = api.restore(editor, api.recipe(editor, random));
    renderOptions();
    update();
  });
  fullButton.addEventListener("click", () => setFull(!full));
  view.addEventListener("dblclick", () => { yaw = 0; preview(); });
  view.addEventListener("pointerdown", e => {
    if (!loader.figure()) return;
    view.setPointerCapture(e.pointerId);
    drag = { x:e.clientX, yaw };
  });
  view.addEventListener("pointermove", e => {
    if (!drag || !view.hasPointerCapture(e.pointerId)) return;
    yaw = drag.yaw - (e.clientX - drag.x)*.014;
    preview();
  });
  view.addEventListener("lostpointercapture", () => { drag = null; });
  view.addEventListener("keydown", e => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      yaw += e.key === "ArrowLeft" ? .13 : -.13;
      e.preventDefault();
      preview();
    }
  });
  save.addEventListener("click", () => {
    const taken = loader.takeForSave();
    if (!taken) return;
    saved = api.recipe(studio.editor, taken.draft);
    let persisted = true;
    try { localStorage.setItem(storeKey, JSON.stringify(saved)); } catch { persisted = false; }
    teardown();
    try { dialog.close(); } catch {}
    useFigure(taken.figure, true);
    if (!persisted) el("look-status").textContent = "浏览器未保存，仅本页有效";
  });
  function teardown() {
    historyStack.length = 0;
    drag = undefined;
    openSeq += 1;
    loader.close();
    editorContext.clearRect(0, 0, view.width, view.height);
    menu.replaceChildren();
    options.replaceChildren();
    status("", false);
  }
  function closeDialog() {
    teardown();
    try { if (dialog.open) dialog.close(); } catch {}
  }
  if (location.hash === "#create") {
    history.replaceState(null, "", location.pathname + location.search);
    el("choose-sculpt").click();
  }
  el("sculpt-close").addEventListener("click", closeDialog);
  dialog.addEventListener("cancel", teardown);
  dialog.addEventListener("close", () => { if (!dialog.open) teardown(); });
  return {
    // Restore a saved 3D record in place from the custom dialog (no auto reload).
    async loadRecipe(recipe) {
      if (!recipe || typeof recipe !== "object") throw new Error("3D 配方不可用");
      await init();
      if (!studio) throw new Error("3D 编辑器不可用");
      const parsed = api.restoreRecipe(studio.editor, recipe);
      if (!parsed.ok) throw Object.assign(new Error("旧配方结构不可判定，已拒绝恢复"), { code: "invalid_recipe_structure" });
      const model = parsed.model;
      const next = studio.createFigure();
      try {
        await next.load(model);
      } catch (error) {
        try { next.dispose?.(); } catch (e) {}
        throw error;
      }
      saved = api.recipe(studio.editor, model);
      draft = model;
      useFigure(next, true);
      return true;
    },
    // Clear a deleted 3D character so reopening the editor starts fresh instead of restoring the removed recipe.
    reset() {
      saved = undefined;
      draft = undefined;
      historyStack.length = 0;
      try { localStorage.removeItem(storeKey); } catch {}
      const old = current;
      current = undefined;
      lastKey = undefined;
      try { old?.dispose(); } catch {}
      loader.close();
      stageContext.clearRect(0, 0, stage.width, stage.height);
    },
    // Force the next draw to repaint after a texture/recipe refresh.
    refresh() {
      lastKey = undefined;
      if (!current) return;
      try { current.show(stageContext, { zoom }); } catch {}
    },
  };
}
