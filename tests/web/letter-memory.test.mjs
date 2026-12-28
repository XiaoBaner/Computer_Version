import { test } from "node:test";
import assert from "node:assert/strict";
import { initSceneLife, letterChoices } from "../../web/avatar-preview/v4/scene-life.mjs";
import { composeLetter, letterPreview } from "../../web/avatar-preview/room-moments.mjs";
import { MODE_INSTRUCTIONS } from "../../web/avatar-preview/v4/modes.mjs";

const user = text => ({ role: "user", text });

test("only complete, visible user sentences qualify and mode commands stay out", () => {
  const rows = [user("车到了。等了3.5分钟！"), user("车到了。"),
    ...Object.values(MODE_INSTRUCTIONS).map(user), user("先不练了。"),
    { role: "assistant", text: "回复。" }, { role: "system", text: "指令。" },
    { ...user("隐藏。"), hidden: true }, { ...user("转写中。"), is_final: false },
    null, user("   "), user("。"), user("字".repeat(201))];
  assert.deepEqual(letterChoices(rows), ["等了3.5分钟！", "车到了。"]);
});

test("a single opt-in quote never changes the base letter or memo consent", () => {
  const base = composeLetter({ turns: 1, note: "私下便签", include: false, place: "滇池西山" });
  const choices = letterChoices([user("我捡到一片叶子。还没决定要不要做书签。")]);
  const withQuote = letterPreview(base, choices, 1).join("");
  assert.match(withQuote, /我捡到一片叶子。/);
  assert.match(withQuote, /滇池西山/);
  assert.doesNotMatch(withQuote, /书签|私下便签/);
  for (const index of [undefined, null, "1", -1, 2]) {
    assert.deepEqual(letterPreview(base, choices, index), base);
  }
  assert.doesNotMatch(base.join(""), /叶子|书签|私下便签/);
  const included = composeLetter({ turns: 1, note: "纸条", include: true, cat: true });
  assert.match(letterPreview(included, choices, 0).join(""), /书签.*猫.*纸条/s);
});

test("finish freezes the role and opt-in quotes, never writes until saved, clears between sessions", t => {
  const store = new Map(), log = [], radios = [], nodes = new Map();
  const el = () => ({
    dataset: {}, children: [], setAttribute() {}, before() {}, showModal() {},
    querySelectorAll: () => [], querySelector: key => {
      if (!nodes.has(key)) nodes.set(key, el());
      return nodes.get(key);
    },
    append(...items) { this.children.push(...items); },
    replaceChildren() { this.children = []; },
  });
  let picker;
  const document = {
    getElementById: () => ({ dataset: { scene: "lake" } }),
    querySelectorAll: () => [], addEventListener() {}, body: el(),
    createElement(tag) {
      const node = el();
      if (tag === "details") picker = node;
      if (tag === "input") radios.push(node);
      return node;
    },
  };
  const window = { addEventListener() {},
    __psycheTelemetry: { log: (...args) => log.push(args), setScene: state => log.push(state) } };
  const localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  const globals = { document, window, localStorage };
  for (const [key, value] of Object.entries(globals)) {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => descriptor ? Object.defineProperty(globalThis, key, descriptor) : delete globalThis[key]);
  }
  const life = initSceneLife();
  life.setNote("私密便签", false);
  life.setDialogueState("speaking");
  const messages = [user("今天看到了彩虹。"), user("还发现了蜗牛。"), user(MODE_INSTRUCTIONS.listen)];
  life.finish({ messages, source: { roleId: "lin", roleName: "林" } });
  messages[1].text = "后来改动。";
  assert.equal(life.lastLetter().turns, 2);
  assert.equal(life.showLetter(), true);
  assert.equal(radios.length, 0);
  assert.equal(nodes.get("h2").textContent, "林的回信");
  picker.open = true;
  picker.ontoggle();
  assert.equal(radios.length, 3);
  const choose = index => { radios[index].checked = true; radios[index].onchange(); };
  const text = () => nodes.get("section").children.map(p => p.textContent).join("");
  assert.doesNotMatch(text(), /彩虹|蜗牛|私密便签/);
  choose(1);
  assert.match(text(), /蜗牛/);
  choose(0);
  assert.doesNotMatch(text(), /蜗牛/);
  choose(2);
  assert.equal(store.size, 0);
  const save = nodes.get("[data-save-letter]");
  save.onclick();
  const saved = () => store.get("psyche-saved-letter");
  assert.match(saved(), /彩虹/);
  assert.doesNotMatch(saved(), /蜗牛|私密便签|后来改动/);
  choose(1);
  save.onclick();
  assert.match(saved(), /彩虹/);
  choose(0);
  save.onclick();
  assert.match(saved(), /彩虹/);
  save.onclick();
  assert.doesNotMatch(saved(), /彩虹|蜗牛/);
  assert.doesNotMatch(JSON.stringify([log, life.lastLetter(), life.contextState()]), /蜗牛|彩虹|私密便签/);
  life.beginSession();
  assert.equal(life.showLetter(), false);
});
