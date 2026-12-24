// B035 P0 regressions: A001/A003/A004 (FLOW, real photo-upload/photo-fit modules
// with deterministic DOM/decoder/service substitutes) and A007 (UNIT, final
// subject-consistency gate on synthetic masks + save/restore gates).
// Real Chrome coverage for A002/A005 lives in tests/browser/b035_browser.mjs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { bindPhotoUpload, photoRigSaveGate, validatePhotoFile } from "../../web/avatar-preview/v4/photo-upload.mjs";
import { buildAvatarContract, buildRigManifest, photoRestoreGate } from "../../web/avatar-preview/v4/avatar-contract.mjs";
import { analyze, checkSubjectConsistency, matte } from "../../web/avatar-preview/photo-fit.mjs";

const VOID_TAGS = new Set(["input", "img", "br", "hr", "meta", "link"]);

function decodeEntities(text) {
  return String(text).replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

function camelData(name) {
  return name.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

class FakeClassList {
  constructor(el) { this.el = el; this.set = new Set(); }
  add(name) { this.set.add(name); this.el.className = [...this.set].join(" "); }
  remove(name) { this.set.delete(name); this.el.className = [...this.set].join(" "); }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.doc = doc;
    this.attributes = {};
    this.dataset = {};
    this.children = [];
    this.parentElement = null;
    this.listeners = new Map();
    this._text = "";
    this.id = "";
    this.className = "";
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.files = [];
    this.value = "";
    this.title = "";
    this.open = false;
    this.style = {};
    this.classList = new FakeClassList(this);
    this.__ops = [];
  }
  _setAttr(name, value, fromParse = false) {
    const key = String(name);
    this.attributes[key] = value === undefined ? "" : String(value);
    if (key === "id") this.id = String(value);
    else if (key === "class") { this.className = String(value); this.classList.set = new Set(String(value).split(/\s+/).filter(Boolean)); }
    else if (key === "hidden") this.hidden = true;
    else if (key === "disabled") this.disabled = true;
    else if (key === "open") this.open = true;
    else if (key === "type") this.type = String(value);
    else if (key === "value") this.value = String(value);
    else if (key === "title") this.title = String(value);
    else if (key.startsWith("data-")) this.dataset[camelData(key)] = value === undefined ? "" : String(value);
    else if ((key === "width" || key === "height") && this.tagName === "CANVAS") {
      const num = Number(value);
      this[key] = Number.isFinite(num) && num > 0 ? num : 0;
    }
    return fromParse;
  }
  setAttribute(name, value) { this._setAttr(name, value); }
  getAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null; }
  hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attributes, name); }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this.listeners.get(type);
    if (list) this.listeners.set(type, list.filter((item) => item !== fn));
  }
  dispatchEvent(event) {
    const ev = typeof event === "string" ? { type: event } : event;
    if (ev.target === undefined) ev.target = this;
    if (ev.currentTarget === undefined) ev.currentTarget = this;
    if (!ev.preventDefault) ev.preventDefault = () => { ev.defaultPrevented = true; };
    if (!ev.stopPropagation) ev.stopPropagation = () => {};
    for (const fn of [...(this.listeners.get(ev.type) || [])]) fn.call(this, ev);
    return !ev.defaultPrevented;
  }
  click() {
    if (this.disabled) return;
    if (this.tagName === "INPUT" && this.type === "checkbox") {
      this.checked = !this.checked;
      this.dispatchEvent({ type: "click", target: this });
      this.dispatchEvent({ type: "input", target: this });
      this.dispatchEvent({ type: "change", target: this });
      return;
    }
    this.dispatchEvent({ type: "click", target: this });
  }
  append(...nodes) {
    for (const node of nodes) {
      if (!node) continue;
      node.parentElement = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) { this.children = []; this._text = ""; this.append(...nodes); }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join("");
  }
  set textContent(value) {
    this._text = String(value == null ? "" : value);
    this.children = [];
  }
  set innerHTML(html) {
    this.children = [];
    this._text = "";
    parseInto(String(html), this);
  }
  get innerHTML() {
    return this.children.map((child) => `<${child.tagName.toLowerCase()}>${child.textContent}</${child.tagName.toLowerCase()}>`).join("");
  }
  _walk(out = []) {
    for (const child of this.children) { out.push(child); child._walk(out); }
    return out;
  }
  matches(selector) {
    const parts = String(selector).split(",").map((part) => part.trim()).filter(Boolean);
    return parts.some((part) => matchSimple(this, part));
  }
  querySelectorAll(selector) {
    const parts = String(selector).split(",").map((part) => part.trim()).filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const node of this._walk()) {
      if (!seen.has(node) && parts.some((part) => matchSimple(node, part))) { seen.add(node); out.push(node); }
    }
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchSimple(el, rawSelector) {
  // Supports optional descendant selectors by matching the final compound part.
  const selector = rawSelector.trim().split(/\s+/).pop();
  let rest = selector;
  const tagMatch = rest.match(/^([a-zA-Z][a-zA-Z0-9-]*)/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[1].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }
  const tokenRe = /(#[\w-]+)|(\.[\w-]+)|\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/g;
  let matched = 0;
  let token;
  while ((token = tokenRe.exec(rest))) {
    if (token.index !== matched) return false;
    matched = tokenRe.lastIndex;
    if (token[1]) { if (el.id !== token[1].slice(1)) return false; }
    else if (token[2]) { if (!el.classList.contains(token[2].slice(1))) return false; }
    else if (token[3]) {
      const attr = token[3];
      const expected = token[4] !== undefined ? token[4] : token[5] !== undefined ? token[5] : token[6];
      if (!Object.prototype.hasOwnProperty.call(el.attributes, attr)) return false;
      if (expected !== undefined && el.attributes[attr] !== expected) return false;
    }
  }
  return matched === rest.length;
}

class Fake2dContext {
  constructor(canvas) {
    this.canvas = canvas;
    this.fillStyle = "";
    this.strokeStyle = "";
    this.lineWidth = 1;
    this.font = "";
    this.textAlign = "";
    this._buffer = null;
  }
  _ensureBuffer() {
    const len = Math.max(0, this.canvas.width * this.canvas.height * 4);
    if (!this._buffer || this._buffer.length !== len) {
      const buffer = new Uint8ClampedArray(len);
      for (let i = 0; i < len; i += 4) { buffer[i] = 120; buffer[i + 1] = 110; buffer[i + 2] = 90; buffer[i + 3] = 255; }
      this._buffer = buffer;
    }
    return this._buffer;
  }
  clearRect() { this.canvas.__ops.push({ op: "clear" }); this.canvas.__cleared = true; this._buffer = null; }
  fillRect() { this.canvas.__ops.push({ op: "fill" }); }
  drawImage(source, ...args) {
    if (source && source.__isCanvas) {
      this.canvas.__ops.push({ op: "draw", bitmap: source.__lastBitmap || null, fromCanvas: true });
    } else {
      source.__drawn = (source.__drawn || 0) + 1;
      this.canvas.__lastBitmap = source.__name || null;
      this.canvas.__ops.push({ op: "draw", bitmap: source.__name || null, toSource: true });
    }
  }
  getImageData(x, y, w, h) {
    const buffer = this._ensureBuffer();
    return { data: buffer.slice(), width: w, height: h };
  }
  putImageData(frame) {
    this._buffer = new Uint8ClampedArray(frame.data);
    this.canvas.__ops.push({ op: "put" });
  }
  save() {}
  restore() {}
  beginPath() {}
  arc() {}
  fill() {}
  stroke() {}
  moveTo() {}
  lineTo() {}
  fillText() {}
  measureText(text) { return { width: String(text).length * 8 }; }
}

class FakeCanvas extends FakeElement {
  constructor(doc) {
    super("canvas", doc);
    this.__isCanvas = true;
    this.__lastBitmap = null;
    this.width = 300;
    this.height = 150;
    this._ctx2d = null;
  }
  getContext(type) {
    if (type === "2d") {
      if (!this._ctx2d) this._ctx2d = new Fake2dContext(this);
      return this._ctx2d;
    }
    if (type === "webgl2") return this.doc && this.doc.webgl2 ? { getExtension: () => ({ loseContext() {} }) } : null;
    return null;
  }
  toDataURL() { return "data:image/png;base64,FAKE-" + (this.__lastBitmap || "canvas"); }
}

function parseInto(html, parent) {
  const stack = [parent];
  const re = /<(\/?)([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
  let match;
  while ((match = re.exec(html))) {
    if (match[4] !== undefined) {
      stack[stack.length - 1]._text += decodeEntities(match[4]);
      continue;
    }
    const closing = match[1] === "/";
    const tag = match[2].toLowerCase();
    if (closing) {
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName.toLowerCase() === tag) { stack.length = i; break; }
      }
      continue;
    }
    const el = tag === "canvas" ? new FakeCanvas(parent.doc) : new FakeElement(tag, parent.doc);
    const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*"([^"]*)")?/g;
    let attr;
    while ((attr = attrRe.exec(match[3] || ""))) {
      const name = attr[1];
      const value = attr[2] !== undefined ? decodeEntities(attr[2]) : undefined;
      el._setAttr(name, value === undefined ? "" : value, true);
    }
    const host = stack[stack.length - 1];
    el.parentElement = host;
    host.children.push(el);
    if (!VOID_TAGS.has(tag)) stack.push(el);
  }
}

class FakeDocument {
  constructor({ webgl2 = true } = {}) {
    this.webgl2 = webgl2;
    this.body = new FakeElement("body", this);
    this.body.doc = this;
  }
  createElement(tag) {
    const lower = String(tag).toLowerCase();
    if (lower === "canvas") return new FakeCanvas(this);
    return new FakeElement(lower, this);
  }
  querySelector(selector) { return this.body.querySelector(selector); }
  querySelectorAll(selector) { return this.body.querySelectorAll(selector); }
  getElementById(id) { return this.body.querySelector("#" + id); }
}

class FakeDialog extends FakeElement {
  constructor(doc) {
    super("dialog", doc);
    this.open = false;
    this.showModalCalls = 0;
    this.closeCalls = 0;
  }
  showModal() { this.showModalCalls += 1; this.open = true; }
  close() { this.closeCalls += 1; this.open = false; }
}

function makeFile(name, type = "image/png", size = 1024) {
  return { name, type, size };
}

const flush = async (n = 10) => {
  for (let i = 0; i < n; i += 1) await Promise.resolve();
};

function installHarness({ decodePlan = {}, analyzeImpl, webgl2 = true } = {}) {
  const doc = new FakeDocument({ webgl2 });
  const previous = {};
  for (const key of ["document", "createImageBitmap", "fetch", "requestAnimationFrame"]) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    previous[key] = descriptor;
  }
  const restore = () => {
    for (const [key, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  };
  globalThis.document = doc;
  const decodeCalls = [];
  const bitmaps = {};
  const pending = new Map();
  globalThis.createImageBitmap = (file) => {
    const name = file?.name || "photo";
    decodeCalls.push(name);
    const plan = decodePlan[name] || {};
    if (plan.reject) return Promise.reject(new Error("decode failed"));
    const bitmap = {
      __name: name,
      width: plan.width ?? 200,
      height: plan.height ?? 200,
      closeCount: 0,
      close() { this.closeCount += 1; },
    };
    bitmaps[name] = bitmap;
    if (plan.defer) {
      return new Promise((resolve, reject) => {
        pending.set(name, {
          resolve: () => resolve(bitmap),
          reject: (error) => reject(error || new Error("decode failed")),
        });
      });
    }
    return Promise.resolve(bitmap);
  };
  const readyBody = {
    components: { photo_avatar: { ready: true, reason: null, missing: [], mismatched: [] } },
  };
  globalThis.fetch = async () => ({ ok: true, status: 200, json: async () => readyBody });
  const trigger = new FakeElement("button", doc);
  trigger.id = "choose-photo";
  const applied = [];
  const notices = [];
  let controller;
  const originalCreateElement = doc.createElement.bind(doc);
  doc.createElement = (tag) => {
    if (String(tag).toLowerCase() === "dialog") {
      return new FakeDialog(doc);
    }
    return originalCreateElement(tag);
  };
  // bindPhotoUpload appends the dialog itself; keep a reference for showModalCalls.
  controller = bindPhotoUpload({
    trigger,
    apply: (rig) => applied.push(rig),
    onNotice: (note) => notices.push(note),
    analyzeImpl,
  });
  const select = (file) => {
    const input = doc.querySelector("[data-pw-input]");
    input.files = [file];
    input.dispatchEvent({ type: "change", target: input });
  };
  return {
    doc, trigger, controller, applied, notices, decodeCalls, bitmaps, pending,
    async open() { await controller.open(); },
    select,
    el(selector) { return doc.querySelector(selector); },
    restore,
  };
}

function subjectOk() {
  return { ok: true, reason: null, centralCoverage: 1, componentRatio: 1, minComponentCoverage: 1, radius: 3 };
}

function faceLandmarks() {
  const points = Array.from({ length: 478 }, () => ({ x: 0.5, y: 0.5, z: 0 }));
  const set = (id, x, y) => { points[id] = { x, y, z: 0 }; };
  set(234, 0.25, 0.5); set(454, 0.75, 0.5); set(10, 0.5, 0.2); set(152, 0.5, 0.84);
  set(1, 0.5, 0.5); set(33, 0.35, 0.43); set(263, 0.65, 0.43);
  set(159, 0.35, 0.43); set(145, 0.35, 0.47); set(386, 0.65, 0.43); set(374, 0.65, 0.47);
  set(61, 0.41, 0.65); set(291, 0.59, 0.65); set(13, 0.5, 0.65); set(14, 0.5, 0.65);
  return points;
}

// ---------------------------------------------------------------- A001
test("A001 stale photo decode never overwrites the latest selection and closes its bitmap once", async () => {
  const variants = [
    { label: "beta resolves first, slower alpha resolves last", betaDefer: false },
    { label: "both deferred; stale alpha resolves before beta", betaDefer: true },
  ];
  const evidence = [];
  for (const variant of variants) {
    const harness = installHarness({
      decodePlan: {
        "alpha.png": { defer: true, width: 300, height: 300 },
        "beta.png": { defer: variant.betaDefer, width: 240, height: 240 },
      },
    });
    try {
      await harness.open();
      assert.equal(harness.controller.snapshot().dropHidden, false, variant.label + ": drop overlay visible before selection");
      const alpha = makeFile("alpha.png");
      const beta = makeFile("beta.png");
      harness.select(alpha);
      await flush(3);
      assert.equal(harness.controller.snapshot().hasSource, false, variant.label);
      harness.select(beta);
      await flush(8);
      if (!variant.betaDefer) {
        const afterBeta = harness.controller.snapshot();
        assert.equal(afterBeta.file?.name, "beta.png");
        assert.equal(afterBeta.hasSource, true);
        assert.equal(afterBeta.fileToken, afterBeta.selectionSeq);
        assert.ok(afterBeta.fileToken > 0);
        assert.equal(afterBeta.pendingRig, false);
        const tokenAfterBeta = afterBeta.fileToken;
        const opAfterBeta = afterBeta.opSeq;
        const preview = harness.el("#pw-canvas");
        assert.deepEqual(preview.__ops.filter((op) => op.op === "draw").map((op) => op.bitmap), ["beta.png"]);
        // Let the slower alpha finish now.
        harness.pending.get("alpha.png").resolve();
        await flush(10);
        const settled = harness.controller.snapshot();
        assert.equal(settled.file?.name, "beta.png");
        assert.equal(settled.fileToken, tokenAfterBeta, "operation token still points to beta");
        assert.equal(settled.opSeq, opAfterBeta, "stale decode does not advance the operation");
        assert.equal(settled.hasSource, true);
        assert.equal(harness.bitmaps["alpha.png"].closeCount, 1, "stale alpha bitmap closed exactly once");
        assert.equal(harness.bitmaps["beta.png"].closeCount, 1);
        assert.deepEqual(preview.__ops.filter((op) => op.op === "draw").map((op) => op.bitmap), ["beta.png"]);
      } else {
        // Resolve stale alpha first: it must be ignored and closed without drawing.
        harness.pending.get("alpha.png").resolve();
        await flush(10);
        let snap = harness.controller.snapshot();
        assert.equal(snap.hasSource, false, "stale alpha must not populate preview");
        assert.equal(snap.file, null);
        assert.equal(harness.bitmaps["alpha.png"].closeCount, 1);
        const preview = harness.el("#pw-canvas");
        assert.equal(preview.__ops.filter((op) => op.op === "draw").length, 0);
        harness.pending.get("beta.png").resolve();
        await flush(10);
        snap = harness.controller.snapshot();
        assert.equal(snap.file?.name, "beta.png");
        assert.equal(snap.fileToken, snap.selectionSeq);
        assert.equal(harness.bitmaps["beta.png"].closeCount, 1);
        assert.deepEqual(preview.__ops.filter((op) => op.op === "draw").map((op) => op.bitmap), ["beta.png"]);
      }
      const final = harness.controller.snapshot();
      assert.equal(final.consent, false);
      assert.equal(final.startDisabled, true);
      assert.equal(final.dropHidden, true, variant.label + ": drop overlay hidden after photo accepted");
      evidence.push({
        variant: variant.label,
        file: final.file?.name,
        fileToken: final.fileToken,
        opSeq: final.opSeq,
        alphaCloseCount: harness.bitmaps["alpha.png"].closeCount,
        betaCloseCount: harness.bitmaps["beta.png"].closeCount,
      });
    } finally {
      harness.restore();
    }
  }
  console.log(JSON.stringify({ case: "A001", evidence }));
});

// ---------------------------------------------------------------- A003
test("A003 invalid reselection clears alpha, consent and old result; detection stays disabled", async () => {
  const cases = [
    { label: "GIF", file: makeFile("anim.gif", "image/gif", 128), plan: null, decode: false, reason: /JPG、PNG 或 WebP/ },
    { label: "empty file", file: makeFile("empty.png", "image/png", 0), plan: null, decode: false, reason: /文件为空/ },
    { label: "corrupt PNG", file: makeFile("broken.png", "image/png", 256), plan: { reject: true }, decode: true, reason: /无法解码/ },
    { label: "oversized area", file: makeFile("huge.png", "image/png", 4096), plan: { width: 6000, height: 5000 }, decode: true, reason: /2400 万像素/ },
    { label: "short side <128", file: makeFile("tiny.png", "image/png", 256), plan: { width: 64, height: 200 }, decode: true, reason: /短边至少需要 128/ },
  ];
  const evidence = [];
  for (const item of cases) {
    let analyzeCalls = 0;
    let disposed = 0;
    const fakeRig = {
      draw() {}, thumbnail() {},
      dispose() { disposed += 1; },
      avatarMeta: { quality: { matteScore: 0.9 }, qualityIssues: [], detection: { checks: { matteEdge: true, mouthRig: true }, subject: subjectOk() }, rigManifest: { type: "pr65-webgl2" } },
    };
    const harness = installHarness({
      decodePlan: { [item.file.name]: item.plan || {} },
      analyzeImpl: async (canvas, signal, report, onStep) => {
        analyzeCalls += 1;
        onStep?.({ id: "person", status: "pass", detail: "ok" });
        return fakeRig;
      },
    });
    try {
      await harness.open();
      assert.equal(harness.controller.snapshot().dropHidden, false, item.label + ": drop overlay visible before selection");
      harness.select(makeFile("alpha.png"));
      await flush(8);
      let snap = harness.controller.snapshot();
      assert.equal(snap.hasSource, true, item.label + ": alpha selected");
      assert.equal(snap.dropHidden, true, item.label + ": drop overlay hidden after alpha accepted");
      const consent = harness.el("[data-pw-consent]");
      consent.checked = true;
      consent.dispatchEvent({ type: "change" });
      snap = harness.controller.snapshot();
      assert.equal(snap.startDisabled, false, item.label + ": authorized start enabled");
      harness.el("[data-pw-start]").click();
      await flush(12);
      snap = harness.controller.snapshot();
      assert.equal(analyzeCalls, 1, item.label + ": alpha detection ran once");
      assert.equal(snap.panel, "result");
      assert.equal(snap.pendingRig, true);
      assert.equal(snap.applyVisible, true);

      harness.select(item.file);
      await flush(12);
      snap = harness.controller.snapshot();
      assert.equal(analyzeCalls, 1, item.label + ": no automatic analysis of rejected file");
      assert.equal(disposed, 1, item.label + ": previous pending rig released once");
      assert.equal(snap.hasSource, false, item.label + ": old preview object cleared");
      assert.equal(snap.file, null, item.label + ": no pending file");
      assert.equal(snap.consent, false, item.label + ": consent cleared");
      assert.equal(snap.startDisabled, true, item.label + ": detect button disabled");
      assert.equal(snap.pendingRig, false);
      assert.equal(snap.applyVisible, false, item.label + ": old apply result cleared");
      assert.equal(snap.panel, "pick", item.label + ": back to pick panel");
      assert.equal(snap.fileNoteError, "true");
      assert.match(snap.fileNote, item.reason, item.label + ": specific rejection reason shown");
      assert.equal(snap.detection, null);
      assert.equal(snap.dropHidden, false, item.label + ": drop overlay restored for replacement");
      assert.equal(snap.fileNote.includes("alpha.png"), false);
      const preview = harness.el("#pw-canvas");
      assert.notEqual(preview.__ops[preview.__ops.length - 1]?.op, "draw", item.label + ": preview cleared");
      if (!item.decode) assert.equal(harness.decodeCalls.includes(item.file.name), false, item.label + ": rejected before decode");
      else assert.ok(harness.decodeCalls.includes(item.file.name));
      if (item.plan?.width === 6000) assert.equal(harness.bitmaps["huge.png"].closeCount, 1);
      if (item.plan?.width === 64) assert.equal(harness.bitmaps["tiny.png"].closeCount, 1);
      // Clicking the disabled button must not call analyze.
      harness.el("[data-pw-start]").click();
      await flush(5);
      assert.equal(analyzeCalls, 1, item.label + ": disabled start click does not analyze");
      assert.equal(harness.controller.snapshot().panel, "pick");
      evidence.push({
        case: item.label,
        reason: snap.fileNote,
        reasonCode: /JPG/.test(snap.fileNote) ? "type"
          : /文件为空/.test(snap.fileNote) ? "empty"
          : /无法解码/.test(snap.fileNote) ? "decode"
          : /2400 万像素/.test(snap.fileNote) ? "area"
          : "min-side",
        startDisabled: snap.startDisabled,
        consent: snap.consent,
        analyzeCalls,
        disposed,
        decodeCalled: harness.decodeCalls.includes(item.file.name),
      });
    } finally {
      harness.restore();
    }
  }
  console.log(JSON.stringify({ case: "A003", evidence }));
});

// ---------------------------------------------------------------- A004
function subjectMask(width, height) {
  const out = new Float32Array(width * height);
  for (let y = 75; y <= 145; y += 1) for (let x = 70; x <= 135; x += 1) out[y * width + x] = 1;
  return { width, height, getAsFloat32Array() { return out.slice(); } };
}

async function runA004Scenario(stage, outcome) {
  let detectorCreated = 0, detectorClosed = 0;
  let segmenterCreated = 0, segmenterClosed = 0;
  let maskCreated = 0, maskClosed = 0;
  let rigCreated = 0, rigDisposed = 0;
  let detectorDeferred = null, segmenterDeferred = null, frameDeferred = null;
  let markReached;
  const reached = new Promise((resolve) => { markReached = resolve; });
  const mask = subjectMask(200, 200);
  mask.getAsFloat32Array = () => { maskCreated += 1; return mask._data || (mask._data = (() => {
    const out = new Float32Array(200 * 200);
    for (let y = 75; y <= 145; y += 1) for (let x = 70; x <= 135; x += 1) out[y * 200 + x] = 1;
    return out;
  })()); };
  const makeDetector = () => {
    detectorCreated += 1;
    return {
      detect() { return { faceLandmarks: [faceLandmarks()] }; },
      close() { detectorClosed += 1; },
    };
  };
  const makeSegmenter = () => {
    segmenterCreated += 1;
    return {
      segment() { return { confidenceMasks: [mask], close() { maskClosed += 1; } }; },
      close() { segmenterClosed += 1; },
    };
  };
  const fakeVision = {
    FilesetResolver: { forVisionTasks: async () => ({}) },
    FaceLandmarker: {
      createFromOptions: () => {
        if (stage === "model-init") {
          return new Promise((resolve, reject) => {
            detectorDeferred = {
              resolve: () => resolve(makeDetector()),
              reject: (error) => reject(error),
            };
            markReached();
          });
        }
        return Promise.resolve(makeDetector());
      },
    },
    ImageSegmenter: {
      createFromOptions: () => {
        if (stage === "segmentation") {
          return new Promise((resolve, reject) => {
            segmenterDeferred = {
              resolve: () => resolve(makeSegmenter()),
              reject: (error) => reject(error),
            };
            markReached();
          });
        }
        return Promise.resolve(makeSegmenter());
      },
    },
  };
  let controller = null;
  let cancelOnce = false;
  const cancelNow = () => {
    if (cancelOnce) return;
    cancelOnce = true;
    controller.dialog().querySelector("[data-pw-close]").click();
    markReached();
  };
  const deps = {
    importVision: async () => fakeVision,
    getWebGL2: () => ({ getExtension: () => ({ loseContext() {} }) }),
    requestFrame: () => {
      if (stage === "frame") {
        return new Promise((resolve, reject) => {
          frameDeferred = { resolve, reject };
          markReached();
        });
      }
      return Promise.resolve();
    },
    createPortraitImpl: () => {
      if (stage === "binding") {
        cancelNow();
        if (outcome === "fail") throw new Error("bind failure after cancel");
      }
      rigCreated += 1;
      return {
        draw() {}, thumbnail() {},
        dispose() { rigDisposed += 1; },
      };
    },
  };
  const harness = installHarness({
    analyzeImpl: (canvas, signal, report, onStep) => analyze(canvas, signal, report, onStep, deps),
  });
  controller = harness.controller;
  const unhandled = [];
  const onRejection = (error) => unhandled.push("rejection: " + String(error && error.stack || error));
  const onException = (error) => unhandled.push("exception: " + String(error && error.stack || error));
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);
  try {
    await harness.open();
    harness.select(makeFile("alpha.png"));
    await flush(8);
    const consent = harness.el("[data-pw-consent]");
    consent.checked = true;
    consent.dispatchEvent({ type: "change" });
    assert.equal(harness.controller.snapshot().startDisabled, false, stage + "/" + outcome + ": start enabled");
    harness.el("[data-pw-start]").click();
    await reached;
    if (stage !== "binding") cancelNow();
    const cancelSnapshot = harness.controller.snapshot();
    const cancelSeq = cancelSnapshot.opSeq;
    if (stage === "model-init") {
      if (outcome === "success") detectorDeferred.resolve();
      else detectorDeferred.reject(new Error("init failed after cancel"));
    } else if (stage === "segmentation") {
      if (outcome === "success") segmenterDeferred.resolve();
      else segmenterDeferred.reject(new Error("segment failed after cancel"));
    } else if (stage === "frame") {
      if (outcome === "success") frameDeferred.resolve();
      else frameDeferred.reject(new Error("frame failed after cancel"));
    }
    await flush(30);
    await new Promise((resolve) => setImmediate(resolve));
    await flush(10);
    // Repeat close must be idempotent and must not resurrect the dialog/result.
    let repeatError = null;
    try {
      controller.close();
      controller.close();
      harness.el("[data-pw-close]").click();
    } catch (error) { repeatError = String(error); }
    await flush(10);
    const snap = harness.controller.snapshot();
    const dialog = controller.dialog();
    const resultMsg = harness.el("[data-pw-result-msg]");
    const resultTitle = harness.el("[data-pw-result-title]");
    const evidence = {
      stage, outcome, cancelSeq,
      detector: { created: detectorCreated, closed: detectorClosed },
      segmenter: { created: segmenterCreated, closed: segmenterClosed },
      mask: { created: maskCreated, closed: maskClosed },
      rig: { created: rigCreated, disposed: rigDisposed },
      applied: harness.applied.length,
      notices: harness.notices.map((n) => n.kind),
      dialogOpen: dialog.open,
      showModalCalls: dialog.showModalCalls,
      snapshotClosed: snap.closed,
      pendingRig: snap.pendingRig,
      applyVisible: snap.applyVisible,
      resultTitle: resultTitle?.textContent || "",
      resultMsg: resultMsg?.textContent || "",
      unhandled: unhandled.slice(),
      repeatError,
    };
    assert.equal(unhandled.length, 0, stage + "/" + outcome + " unhandled: " + JSON.stringify(unhandled));
    assert.equal(repeatError, null, stage + "/" + outcome + ": repeated close threw");
    assert.equal(harness.applied.length, 0, stage + "/" + outcome + ": no false apply");
    assert.equal(harness.notices.some((n) => n.kind === "photo-applied"), false);
    assert.equal(dialog.open, false, stage + "/" + outcome + ": dialog not resurrected");
    assert.equal(dialog.showModalCalls, 1, stage + "/" + outcome + ": dialog opened only once");
    assert.equal(snap.closed, true);
    assert.equal(snap.applyVisible, false);
    assert.notEqual(resultTitle?.textContent, "检测完成");
    assert.equal(resultMsg?.textContent || "", "", stage + "/" + outcome + ": no resurrected result/error text");
    assert.equal(detectorClosed, detectorCreated, stage + "/" + outcome + ": detector released once");
    assert.equal(segmenterClosed, segmenterCreated, stage + "/" + outcome + ": segmenter released once");
    assert.equal(maskClosed, maskCreated, stage + "/" + outcome + ": mask released once");
    if (stage === "model-init") {
      assert.equal(detectorCreated, outcome === "success" ? 1 : 0);
      assert.equal(detectorClosed, detectorCreated);
      assert.equal(segmenterCreated, 0);
      assert.equal(rigCreated, 0);
    } else if (stage === "segmentation") {
      assert.equal(detectorCreated, 1); assert.equal(detectorClosed, 1);
      assert.equal(segmenterCreated, outcome === "success" ? 1 : 0);
      assert.equal(segmenterClosed, segmenterCreated);
      assert.equal(rigCreated, 0);
    } else if (stage === "binding") {
      assert.equal(detectorCreated, 1); assert.equal(detectorClosed, 1);
      assert.equal(segmenterCreated, 1); assert.equal(segmenterClosed, 1);
      assert.equal(maskCreated, 1); assert.equal(maskClosed, 1);
      assert.equal(rigCreated, outcome === "success" ? 1 : 0);
      assert.equal(rigDisposed, rigCreated, stage + "/" + outcome + ": candidate rig released once");
    } else if (stage === "frame") {
      assert.equal(detectorCreated, 1); assert.equal(detectorClosed, 1);
      assert.equal(segmenterCreated, 1); assert.equal(segmenterClosed, 1);
      assert.equal(maskCreated, 1); assert.equal(maskClosed, 1);
      assert.equal(rigCreated, 0);
    }
    assert.equal(detectorClosed <= 1, true);
    assert.equal(segmenterClosed <= 1, true);
    assert.equal(rigDisposed <= 1, true);
    return evidence;
  } finally {
    process.removeListener("unhandledRejection", onRejection);
    process.removeListener("uncaughtException", onException);
    harness.restore();
  }
}

async function runA004Injected(outcome) {
  let resolveAnalyze = null, rejectAnalyze = null;
  const analyzeImpl = () => new Promise((resolve, reject) => {
    resolveAnalyze = resolve;
    rejectAnalyze = reject;
  });
  const harness = installHarness({ analyzeImpl });
  const unhandled = [];
  const onRejection = (error) => unhandled.push("rejection: " + String(error && error.stack || error));
  const onException = (error) => unhandled.push("exception: " + String(error && error.stack || error));
  process.on("unhandledRejection", onRejection);
  process.on("uncaughtException", onException);
  try {
    await harness.open();
    harness.select(makeFile("alpha.png"));
    await flush(8);
    const consent = harness.el("[data-pw-consent]");
    consent.checked = true;
    consent.dispatchEvent({ type: "change" });
    harness.el("[data-pw-start]").click();
    await flush(4);
    assert.ok(resolveAnalyze, "analyzeImpl invoked for late-result scenario");
    harness.el("[data-pw-close]").click();
    const cancelSnapshot = harness.controller.snapshot();
    let rigCreated = 0, rigDisposed = 0;
    if (outcome === "success") {
      rigCreated += 1;
      resolveAnalyze({
        draw() {}, thumbnail() {},
        dispose() { rigDisposed += 1; },
      });
    } else {
      rejectAnalyze(new Error("late analyze failure after cancel"));
    }
    await flush(20);
    await new Promise((resolve) => setImmediate(resolve));
    await flush(10);
    let repeatError = null;
    try {
      harness.controller.close();
      harness.controller.close();
      harness.el("[data-pw-close]").click();
    } catch (error) { repeatError = String(error); }
    await flush(8);
    const snap = harness.controller.snapshot();
    const dialog = harness.controller.dialog();
    const resultTitle = harness.el("[data-pw-result-title]");
    const resultMsg = harness.el("[data-pw-result-msg]");
    const evidence = {
      stage: "late-submit", outcome, cancelSeq: cancelSnapshot.opSeq,
      rig: { created: rigCreated, disposed: rigDisposed },
      applied: harness.applied.length,
      notices: harness.notices.map((n) => n.kind),
      dialogOpen: dialog.open, showModalCalls: dialog.showModalCalls,
      snapshotClosed: snap.closed, pendingRig: snap.pendingRig, applyVisible: snap.applyVisible,
      resultTitle: resultTitle?.textContent || "", resultMsg: resultMsg?.textContent || "",
      unhandled: unhandled.slice(), repeatError,
    };
    assert.equal(unhandled.length, 0, "late-submit/" + outcome + " unhandled: " + JSON.stringify(unhandled));
    assert.equal(repeatError, null);
    assert.equal(harness.applied.length, 0, "late analyze result never applied");
    assert.equal(harness.notices.some((n) => n.kind === "photo-applied"), false);
    assert.equal(dialog.open, false, "dialog not resurrected");
    assert.equal(dialog.showModalCalls, 1);
    assert.equal(snap.closed, true);
    assert.equal(snap.pendingRig, false);
    assert.equal(snap.applyVisible, false);
    assert.equal(resultTitle?.textContent, "检测结果");
    assert.equal(resultMsg?.textContent, "", "late failure never shows a resurrected error");
    assert.equal(rigDisposed, rigCreated, "late candidate rig released exactly once");
    assert.equal(rigDisposed <= 1, true);
    return evidence;
  } finally {
    process.removeListener("unhandledRejection", onRejection);
    process.removeListener("uncaughtException", onException);
    harness.restore();
  }
}

test("A004 cancelling at model/segmentation/binding/frame releases each acquired resource once", async () => {
  const evidence = [];
  for (const stage of ["model-init", "segmentation", "binding", "frame"]) {
    for (const outcome of ["success", "fail"]) {
      evidence.push(await runA004Scenario(stage, outcome));
    }
  }
  for (const outcome of ["success", "fail"]) {
    evidence.push(await runA004Injected(outcome));
  }
  console.log(JSON.stringify({ case: "A004", evidence }));
});

// ---------------------------------------------------------------- A007
function fakeMatteCanvas(W, H) {
  const data = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i += 1) {
    data[i * 4] = 120; data[i * 4 + 1] = 110; data[i * 4 + 2] = 90; data[i * 4 + 3] = 255;
  }
  const canvas = {
    width: W, height: H,
    getContext() {
      return {
        getImageData() { return { data: data.slice(), width: W, height: H }; },
        putImageData(frame) { data.set(frame.data); },
      };
    },
  };
  const maskWith = (fn) => ({
    width: W, height: H,
    getAsFloat32Array() {
      const out = new Float32Array(W * H);
      for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) out[y * W + x] = fn(x, y);
      return out;
    },
  });
  return { canvas, maskWith };
}

test("A007 12% face-less rectangle is rejected by subject gate while complete foreground passes", () => {
  const W = 100, H = 100;
  const points = faceLandmarks().slice(0, 468).map((p) => [p.x * W, p.y * H, 0]);
  // 1) Precondition mask: bottom 20 rows x 60 cols opaque => coverage exactly 12%.
  const { canvas: rectCanvas, maskWith: rectMaskWith } = fakeMatteCanvas(W, H);
  const rectMask = rectMaskWith((x, y) => (x >= 20 && x < 80 && y >= 80 && y < 100 ? 1 : 0));
  let rejected = null;
  try { matte(rectCanvas, rectMask, { points }); } catch (error) { rejected = error; }
  assert.ok(rejected, "12% face-less rectangle must be rejected");
  assert.equal(rejected.code, "subject_mismatch");
  assert.equal(rejected.reason, "subject_face_missing");
  assert.equal(rejected.subject.centralCoverage, 0, "central coverage 0%");
  assert.equal(rejected.subject.componentRatio, 1, "single rectangle component is 100% of foreground");
  assert.equal(rejected.subject.minComponentCoverage, 0);
  assert.deepEqual(rejected.subject.circles.map((c) => c.key), ["leftEye", "rightEye", "nose", "mouth"]);
  assert.ok(rejected.subject.circles.every((c) => c.raster > 0 && c.coverage === 0));
  assert.match(rejected.message, /脸部眼鼻口位置没有对应前景主体/);
  assert.deepEqual(rejected.subject.weakest, ["leftEye", "rightEye", "nose", "mouth"]);

  // The same mask without face points would have earned the legacy full score:
  // proves that corners + old matte score alone must never pass the formal gate.
  const legacyCanvas = fakeMatteCanvas(W, H);
  const legacy = matte(legacyCanvas.canvas, legacyCanvas.maskWith((x, y) => (x >= 20 && x < 80 && y >= 80 && y < 100 ? 1 : 0)));
  assert.equal(legacy.subject, null);
  assert.equal(legacy.score, 1, "legacy shape-only score is saturated");
  assert.ok(Math.abs(legacy.coverage - 0.12) < 1e-9);
  assert.ok(legacy.cornerAlpha.every((alpha) => alpha <= 16));
  assert.ok(legacy.borderRatio <= 0.22);
  const a007Manifest = buildRigManifest({
    source: "photo", canvas: { width: W, height: H },
    landmarks: { points, width: W, height: H }, rig: { type: "pr65-webgl2" },
    textures: [{ role: "face", width: W, height: H, format: "image/png" }],
  });
  assert.equal(photoRigSaveGate({
    rigManifest: a007Manifest, landmarks: { points, width: W, height: H },
    detection: { manual: false, checks: { matteEdge: true, mouthRig: true } },
    quality: { matteScore: legacy.score },
  }).reason, "subject_not_verified", "saturated legacy score without subject evidence is rejected");
  const badMeta = {
    rigManifest: a007Manifest,
    landmarks: { points, width: W, height: H },
    detection: { manual: false, checks: { matteEdge: true, mouthRig: true, subjectConsistency: true }, subject: rejected.subject },
    quality: { matteScore: legacy.score },
  };
  assert.equal(photoRigSaveGate(badMeta).ok, false);
  assert.equal(photoRigSaveGate(badMeta).reason, "subject_face_missing");

  // 2) Positive control: complete foreground blob covering the face passes.
  const { canvas: okCanvas, maskWith: okMaskWith } = fakeMatteCanvas(W, H);
  const fullMask = okMaskWith((x, y) => (((x + 0.5 - 50) ** 2 + (y + 0.5 - 50) ** 2) <= 35 * 35 ? 1 : 0));
  const passed = matte(okCanvas, fullMask, { points });
  assert.equal(passed.subject.ok, true);
  assert.equal(passed.subject.reason, null);
  assert.ok(passed.subject.centralCoverage >= 0.9);
  assert.ok(passed.subject.componentRatio >= 0.85);
  assert.ok(passed.subject.minComponentCoverage >= 0.8);
  assert.equal(passed.subject.centralCoverage, 1);
  assert.equal(passed.subject.componentRatio, 1);
  assert.equal(passed.subject.minComponentCoverage, 1);
  assert.ok(passed.score > 0);

  const goodManifest = buildRigManifest({
    source: "photo", canvas: { width: W, height: H },
    landmarks: { points, width: W, height: H }, rig: { type: "pr65-webgl2" },
    textures: [{ role: "face", width: W, height: H, format: "image/png" }],
  });
  const goodMeta = {
    rigManifest: goodManifest,
    landmarks: { points, width: W, height: H },
    detection: { manual: false, checks: { matteEdge: true, mouthRig: true, subjectConsistency: true }, subject: passed.subject },
    quality: { matteScore: passed.score },
  };
  assert.equal(photoRigSaveGate(goodMeta).ok, true);
  const record = buildAvatarContract({
    avatarId: "a007-good", source: "photo", transparentAsset: "data:image/png;base64,AA==",
    landmarks: { points, width: W, height: H }, rigManifest: goodManifest,
    quality: { matteScore: passed.score }, detection: goodMeta.detection,
  });
  assert.equal(record.detection.subject.ok, true, "subject evidence persisted in contract");
  assert.equal(photoRestoreGate(record).ok, true);
  const noSubjectRecord = { ...record, detection: { manual: false, checks: { matteEdge: true, mouthRig: true } } };
  assert.equal(photoRestoreGate(noSubjectRecord).ok, false);
  assert.equal(photoRestoreGate(noSubjectRecord).reason, "subject_not_verified");
  const badRecord = { ...record, detection: { manual: false, checks: { matteEdge: true, mouthRig: true }, subject: rejected.subject } };
  assert.equal(photoRestoreGate(badRecord).ok, false);
  assert.equal(photoRestoreGate(badRecord).reason, "subject_face_missing");

  // 3) Additional missing-mouth boundary and fragmented-subject boundary.
  const { canvas: mouthCanvas, maskWith: mouthMaskWith } = fakeMatteCanvas(W, H);
  const mouthHole = mouthMaskWith((x, y) => {
    if (((x + 0.5 - 50) ** 2 + (y + 0.5 - 50) ** 2) > 35 * 35) return 0;
    return ((x + 0.5 - 50) ** 2 + (y + 0.5 - 65) ** 2) <= 4 * 4 ? 0 : 1;
  });
  let mouthError = null;
  try { matte(mouthCanvas, mouthHole, { points }); } catch (error) { mouthError = error; }
  assert.ok(mouthError);
  assert.equal(mouthError.reason, "subject_face_missing");
  assert.deepEqual(mouthError.subject.weakest, ["mouth"]);
  assert.ok(mouthError.subject.centralCoverage < 0.9);

  const { canvas: fragCanvas, maskWith: fragMaskWith } = fakeMatteCanvas(W, H);
  const fragmented = fragMaskWith((x, y) => {
    if (((x + 0.5 - 50) ** 2 + (y + 0.5 - 50) ** 2) <= 25 * 25) return 1;
    return x >= 2 && x < 22 && y >= 76 && y < 96 ? 1 : 0;
  });
  let fragError = null;
  try { matte(fragCanvas, fragmented, { points }); } catch (error) { fragError = error; }
  assert.ok(fragError);
  assert.equal(fragError.reason, "subject_fragmented");
  assert.ok(fragError.subject.centralCoverage === 1);
  assert.ok(fragError.subject.componentRatio < 0.85);
  assert.ok(fragError.subject.componentRatio > 0.7);

  const direct = checkSubjectConsistency(new Uint8ClampedArray(W * H * 4), W, H, points);
  assert.equal(direct.ok, false);
  assert.equal(direct.reason, "subject_face_missing");
  assert.equal(direct.foreground, 0);

  const evidence = {
    negative: {
      coverage: rejected.subject.centralCoverage,
      componentRatio: rejected.subject.componentRatio,
      minComponentCoverage: rejected.subject.minComponentCoverage,
      reason: rejected.reason,
      weakest: rejected.subject.weakest,
      legacyScore: legacy.score,
      legacyCoverage: legacy.coverage,
    },
    positive: {
      coverage: passed.subject.centralCoverage,
      componentRatio: passed.subject.componentRatio,
      minComponentCoverage: passed.subject.minComponentCoverage,
      reason: passed.subject.reason,
      score: passed.score,
    },
    boundaries: {
      missingMouth: { coverage: mouthError.subject.centralCoverage, weakest: mouthError.subject.weakest, reason: mouthError.reason },
      fragmented: { coverage: fragError.subject.centralCoverage, componentRatio: fragError.subject.componentRatio, reason: fragError.reason },
    },
    gates: {
      saveMissingSubject: photoRigSaveGate({
        rigManifest: a007Manifest, landmarks: { points, width: W, height: H },
        detection: { manual: false, checks: { matteEdge: true, mouthRig: true } },
        quality: { matteScore: 1 },
      }).reason,
      saveBadSubject: photoRigSaveGate(badMeta).reason,
      restoreMissingSubject: photoRestoreGate(noSubjectRecord).reason,
      restoreBadSubject: photoRestoreGate(badRecord).reason,
      saveGood: photoRigSaveGate(goodMeta).ok,
      restoreGood: photoRestoreGate(record).ok,
    },
  };
  console.log(JSON.stringify({ case: "A007", evidence }));
});

test("A007 analyze rejects a 12% face-less rectangle and releases detector/segmenter/mask once", async () => {
  const W = 200, H = 200;
  const { canvas, maskWith } = fakeMatteCanvas(W, H);
  canvas.toDataURL = () => "data:image/png;base64,AA==";
  // Bottom 40 rows x 120 columns = 4800 / 40000 = 12% foreground; face circles are above.
  const rectMask = maskWith((x, y) => (x >= 40 && x < 160 && y >= 160 && y < 200 ? 1 : 0));
  let detectorCreated = 0, detectorClosed = 0;
  let segmenterCreated = 0, segmenterClosed = 0, maskClosed = 0;
  const vision = {
    FilesetResolver: { forVisionTasks: async () => ({}) },
    FaceLandmarker: {
      createFromOptions: async () => {
        detectorCreated += 1;
        return {
          detect() { return { faceLandmarks: [faceLandmarks()] }; },
          close() { detectorClosed += 1; },
        };
      },
    },
    ImageSegmenter: {
      createFromOptions: async () => {
        segmenterCreated += 1;
        return {
          segment() { return { confidenceMasks: [rectMask], close() { maskClosed += 1; } }; },
          close() { segmenterClosed += 1; },
        };
      },
    },
  };
  let portraitCalls = 0;
  let error = null;
  try {
    await analyze(canvas, new AbortController().signal, () => {}, () => {}, {
      importVision: async () => vision,
      getWebGL2: () => ({ getExtension: () => ({ loseContext() {} }) }),
      requestFrame: () => Promise.resolve(),
      createPortraitImpl: () => { portraitCalls += 1; return { draw() {}, thumbnail() {}, dispose() {} }; },
    });
  } catch (caught) { error = caught; }
  assert.ok(error, "analyze must fail closed on face-less rectangle");
  assert.equal(error.code, "subject_mismatch");
  assert.equal(error.reason, "subject_face_missing");
  assert.equal(error.detection.checks.matteEdge, false);
  assert.equal(error.detection.failedStage, "matteEdge");
  assert.equal(error.detection.subject.ok, false);
  assert.equal(error.detection.subject.centralCoverage, 0);
  assert.equal(error.detection.subject.componentRatio, 1);
  assert.equal(detectorCreated, 1); assert.equal(detectorClosed, 1);
  assert.equal(segmenterCreated, 1); assert.equal(segmenterClosed, 1);
  assert.equal(maskClosed, 1);
  assert.equal(portraitCalls, 0, "no candidate binding after subject rejection");
});

test("B035 consent ticked while decode is pending never auto-binds to the accepted photo", async () => {
  const harness = installHarness({ decodePlan: { "alpha.png": { defer: true, width: 200, height: 200 } } });
  try {
    await harness.open();
    harness.select(makeFile("alpha.png"));
    await flush(2);
    const consent = harness.el("[data-pw-consent]");
    consent.checked = true;
    consent.dispatchEvent({ type: "change" });
    let snap = harness.controller.snapshot();
    assert.equal(snap.consent, true);
    assert.equal(snap.startDisabled, true, "no file bound yet");
    assert.equal(snap.consentBound, false);
    harness.pending.get("alpha.png").resolve();
    await flush(10);
    snap = harness.controller.snapshot();
    assert.equal(snap.hasSource, true);
    assert.equal(snap.consent, false, "pre-decode tick reset after decode");
    assert.equal(snap.startDisabled, true);
    assert.equal(snap.consentBound, false);
    consent.checked = true;
    consent.dispatchEvent({ type: "change" });
    snap = harness.controller.snapshot();
    assert.equal(snap.consent, true);
    assert.equal(snap.consentBound, true);
    assert.equal(snap.startDisabled, false, "explicit re-confirmation enables start");
  } finally {
    harness.restore();
  }
});

// Keep validatePhotoFile exported surface exercised with the new empty/size split.
test("B035 validatePhotoFile distinguishes empty, oversize and unsupported types", () => {
  assert.equal(validatePhotoFile(null).ok, false);
  assert.match(validatePhotoFile(makeFile("empty.png", "image/png", 0)).message, /文件为空/);
  assert.match(validatePhotoFile(makeFile("big.png", "image/png", 8 * 1024 * 1024 + 1)).message, /8 MB/);
  assert.equal(validatePhotoFile(makeFile("ok.png", "image/png", 1)).ok, true);
});
