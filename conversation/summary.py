"""Rolling seven-field session summary with provenance and a hard denylist.

The summary is server-side generation context, not a memory item and not a
v1 event. It only consumes accepted user text (never a generated reply, raw
audio/video, keypoints or visual labels). Every entry keeps the turn ids and
timestamp it came from, so a later turn can tell old context from a correction.

A turn matching trauma, diagnosis, medication or visual-inference wording is
excluded whole. This is intentionally conservative: the cost of losing one safe
sentence is smaller than the cost of storing a crisis disclosure verbatim.
"""
from __future__ import annotations

import json
import math
import re
import unicodedata

FIELDS = ("people", "events", "goals", "promises", "taboos", "affect_trend", "last_stop")
LABELS = {
    "people": "人物",
    "events": "事件",
    "goals": "目标",
    "promises": "承诺",
    "taboos": "禁忌",
    "affect_trend": "情绪走向",
    "last_stop": "上次停在哪",
}
MAX_ENTRIES = 3
MAX_TEXT = 60
MAX_TURN_IDS = 3
MAX_JSON_BYTES = 4096
MODEL_WINDOW = 240
MODEL_MAX_ROWS = 48
MODEL_MAX_INPUT_BYTES = 12000
MODEL_MAX_TURN_BYTES = 1800
ALLOWED_KEYS = {"role", "text", "turn_id", "ts"}
ENTRY_KEYS = {"text", "turn_ids", "ts", "role"}
AFFECT_VALUES = ("自述好转", "自述变差", "自述平稳", "未提及")
_TURN_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}")

# 硬规则：整轮排除，而不是只过滤命中词。宁可少记一句，也不把创伤/诊断/
# 用药/视觉推断写进摘要。
HARD_DENY = re.compile(
    r"自杀|自残|自伤|轻生|不想活|想死|伤害(?:我)?自己|吞药|割伤|性侵|强奸|家暴|虐待|创伤"
    r"|诊断|确诊|抑郁症|双相|焦虑症|人格障碍|精神病|强迫症"
    r"|处方|剂量|毫克|mg|吃药|服药|用药|停药|换药|加量|减量|药片|药粒"
    # “吃的药/服的药/开的药”不会被“吃药”命中；剂量单位也不止片、粒。
    r"|吃的药|服的药|服的药|开的药|药量|胰岛素|安眠药|抗抑郁|抗焦虑"
    r"|(?:\d+|[一二两三四五六七八九十半])\s*(?:片|粒|颗|丸|毫克|毫升|ml)"
    r"|表情|摄像头|镜头|检测到|识别到|置信度|标签|model_version|FER"
    r"|你看起来|看起来你|你的脸色|你的眼神|从脸上",
    re.IGNORECASE,
)
FORBIDDEN_ENTRY = HARD_DENY

_PEOPLE = re.compile(
    r"(?:我的)?(妈妈|爸爸|母亲|父亲|朋友|同事|同学|老师|室友|家人|女朋友|男朋友|妻子|丈夫|孩子|女儿|儿子)"
)
_EVENT = re.compile(
    r"今天|昨天|最近|刚才|这周|上周|明天|开会|汇报|答辩|考试|工作|加班|失眠|睡不好"
    r"|吃饭|回家|练习|面试|出差|搬家|吵架"
)
_GOAL = re.compile(r"想要|打算|准备|希望|计划|目标|决定|想(?:要)?(?:把|去|学|练|改|开始)")
_PROMISE = re.compile(r"我会|答应|约好|承诺|保证|下次|明天.{0,8}(?:做|去|练|交|见)")
_TABOO = re.compile(r"别(?:记|提|问|聊)|不要(?:记|提|问|聊)|不想(?:聊|说|提|记)|不聊|换个话题|别提")


def _normalized_text(text):
    value = unicodedata.normalize("NFKC", text)
    value = re.sub(r"\s+", " ", value).strip()
    return "".join(ch for ch in value if not unicodedata.category(ch).startswith("C"))


def _clean(text):
    return _normalized_text(str(text))[:MAX_TEXT]


def _flat(text):
    return _normalized_text(str(text)).replace(" ", "")


def _clauses(text):
    for part in re.split(r"[。！？!?；;，,\n]", text):
        part = _clean(part)
        if part:
            yield part


def _entry(text, turn_id, ts, *, role=None):
    value = _clean(text)
    # 没有来源轮次的条目不进摘要：T6 要求“无来源句 = 0”。
    if not value or not turn_id:
        return None
    if ts is not None and not _valid_timestamp(ts):
        ts = None
    item = {"text": value, "turn_ids": [turn_id], "ts": ts}
    if role:
        item["role"] = role
    return item


def _safe_turn(item):
    """Only a plain accepted-user row is eligible; media/vision keys fail closed."""
    if not isinstance(item, dict) or not set(item) <= ALLOWED_KEYS:
        return False
    if item.get("role") != "user" or not isinstance(item.get("text"), str) or not item["text"].strip():
        return False
    return not HARD_DENY.search(_flat(item["text"]))


def _affect(text):
    value = _flat(text)
    if re.search(r"好多了|轻松|没那么难受|缓过来|好一点|舒服一点", value):
        return "自述好转"
    if re.search(r"更糟|更难受|崩溃|撑不住|越来越差|更严重", value):
        return "自述变差"
    if re.search(r"差不多|还好|平稳|没什么变化|老样子", value):
        return "自述平稳"
    return "未提及"


def extract(history, *, now=None):
    """Extract seven fields from accepted user rows. Every entry keeps provenance."""
    fields = {name: [] for name in FIELDS}
    for item in history or ():
        if not _safe_turn(item):
            continue
        text = item["text"]
        turn_id = item.get("turn_id")
        ts = item.get("ts")
        clauses = list(_clauses(text))
        for field, pattern in (("people", _PEOPLE), ("events", _EVENT),
                               ("goals", _GOAL), ("promises", _PROMISE),
                               ("taboos", _TABOO)):
            for clause in clauses:
                if pattern.search(_flat(clause)):
                    entry = _entry(clause, turn_id, ts)
                    if entry:
                        fields[field].append(entry)
        trend = _affect(text)
        if trend != "未提及":
            entry = _entry(trend, turn_id, ts)
            if entry:
                fields["affect_trend"].append(entry)
        if clauses:
            entry = _entry(clauses[-1], turn_id, ts)
            if entry:
                fields["last_stop"].append(entry)
    return _trim(fields)


def _trim(fields):
    for name in FIELDS:
        # Keep the newest occurrence of a repeated clause, so a later mention
        # carries its own turn id instead of inheriting the first one's.
        entries, seen = [], set()
        for item in reversed(fields.get(name, [])):
            key = _flat(item["text"])
            if key in seen:
                continue
            seen.add(key)
            entries.append(item)
        entries.reverse()
        if name == "last_stop":
            fields[name] = entries[-1:]
        else:
            fields[name] = entries[-MAX_ENTRIES:]
    return _fit_size(fields)


def _encoded_size(fields):
    return len(json.dumps(fields, ensure_ascii=False,
                          separators=(",", ":")).encode("utf-8"))


def _fit_size(fields):
    """Keep the extractor's own output writable: drop oldest entries, never last_stop.

    A long voice monologue can fill every field and exceed MAX_JSON_BYTES.
    save_summary would then reject the whole refresh and the session would lose
    its summary entirely, so the bound is enforced here instead.
    """
    while _encoded_size(fields) > MAX_JSON_BYTES:
        oldest = None
        for name in FIELDS:
            if name == "last_stop" or not fields.get(name):
                continue
            ts = fields[name][0].get("ts")
            ts = ts if isinstance(ts, (int, float)) else -math.inf
            if oldest is None or ts < oldest[0]:
                oldest = (ts, name)
        if oldest is None:
            break
        fields[oldest[1]].pop(0)
    return fields


def refine(previous, history, *, window_end_turn=None):
    """Merge the persisted summary with new history; newest entries win."""
    merged = {name: [] for name in FIELDS}
    if previous:
        clean = sanitize_fields(previous)
        for name in FIELDS:
            merged[name].extend(clean[name])
    fresh = extract(history)
    for name in FIELDS:
        if name == "last_stop":
            if fresh[name]:
                merged[name] = fresh[name]
            continue
        merged[name].extend(fresh[name])
    return _trim(merged)


def _valid_turn_id(turn_id):
    return isinstance(turn_id, str) and bool(_TURN_ID.fullmatch(turn_id))


def _valid_timestamp(ts):
    if type(ts) not in (int, float):
        return False
    try:
        return math.isfinite(ts)
    except OverflowError:
        return False


def accepted_turn_timestamp(history, turn_id):
    for row in reversed(history):
        if (row.get("role") == "user" and row.get("turn_id") == turn_id
                and _valid_timestamp(row.get("ts"))):
            return row["ts"]
    return None


def _model_sentences(text):
    parts = re.split(r"[。!?；;\n]|(?<!\d)\.|\.(?!\d)", unicodedata.normalize("NFKC", text))
    return [normalized for part in parts if (normalized := _normalized_text(part))]


def _model_sources(history):
    rows = {}
    seen = set()
    remaining = MODEL_MAX_INPUT_BYTES
    for item in reversed(list(history or ())[-MODEL_WINDOW:]):
        if not isinstance(item, dict) or item.get("role") != "user":
            continue
        turn_id, ts = item.get("turn_id"), item.get("ts")
        if not _valid_turn_id(turn_id) or turn_id in seen:
            continue
        seen.add(turn_id)
        if not _safe_turn(item) or not _valid_timestamp(ts):
            continue
        if len(rows) == MODEL_MAX_ROWS:
            continue
        # Keep complete sentences, including qualifiers and explicit corrections.
        parts = _model_sentences(item["text"])
        kept = []
        size = 0
        for sentence in reversed(parts):
            sentence_size = len(sentence.encode("utf-8")) + 1
            if sentence_size <= min(MODEL_MAX_TURN_BYTES, remaining) - size:
                kept.append(sentence)
                size += sentence_size
        if kept:
            rows[turn_id] = {"turn_id": turn_id, "text": "\n".join(reversed(kept)), "ts": ts}
            remaining -= size
    return rows


def grounded_fields(fields, history, *, trusted_fields=None):
    """Recheck visible sources and reuse only exact entries from a verified snapshot."""
    clean = sanitize_fields(fields if fields is not None else {})
    trusted = sanitize_fields(trusted_fields if trusted_fields is not None else {})
    keys = {turn for entries in clean.values() for item in entries for turn in item["turn_ids"]}
    if not keys:
        return clean
    visible = {}
    for row in list(history or ())[-MODEL_WINDOW:]:
        if not isinstance(row, dict) or row.get("role") != "user":
            continue
        turn = row.get("turn_id")
        if _valid_turn_id(turn) and turn in keys:
            visible[turn] = row
    known = {}
    for turn, row in visible.items():
        if _safe_turn(row) and _valid_timestamp(row.get("ts")):
            text = row["text"]
            phrases = {_flat(part) for part in [*_clauses(text), *_model_sentences(text)]}
            known[turn] = (phrases, _affect(text), row["ts"])
    for field, entries in clean.items():
        prior_timestamps = {
            (_flat(item["text"]), tuple(item["turn_ids"])): item["ts"]
            for item in trusted[field] if _valid_timestamp(item["ts"])
        }
        verified = []
        for item in entries:
            ids = item["turn_ids"]
            if (item.get("role", "user") != "user" or len(set(ids)) != len(ids)
                    or not all(_valid_turn_id(turn) for turn in ids)):
                continue
            content = _flat(item["text"])
            timestamps = []
            for turn in ids:
                if turn not in visible:
                    continue
                source = known.get(turn)
                if source is None:
                    break
                phrases, affect, ts = source
                if not (content == affect if field == "affect_trend" else content in phrases):
                    break
                timestamps.append(ts)
            else:
                timestamp = (max(timestamps) if len(timestamps) == len(ids)
                             else prior_timestamps.get((content, tuple(ids))))
                if timestamp is not None:
                    verified.append({**item, "ts": timestamp})
        clean[field] = verified
    return clean


def model_refine(previous, history, generator, *, window_end_turn=None, previous_verified=False):
    """Let the configured model select and classify faithful, attributed excerpts."""
    sources = _model_sources(history)
    previous_fields = grounded_fields(previous, history, trusted_fields=previous if previous_verified else None)
    if not sources:
        return previous_fields
    known_texts = {turn: {_flat(sentence) for sentence in _model_sentences(row["text"])}
                   for turn, row in sources.items()}
    retained = {
        name: {(_flat(item["text"]), tuple(item["turn_ids"])): item["ts"] for item in entries}
        for name, entries in previous_fields.items()
    }
    history_for_model = [dict(sources[turn]) for turn in reversed(sources)]
    last_turn = window_end_turn if _valid_turn_id(window_end_turn) and window_end_turn in sources else None
    result = generator(previous_fields, history_for_model, window_end_turn=last_turn)
    if isinstance(result, dict) and set(result) == {"fields"}:
        result = result["fields"]
    if not isinstance(result, dict) or set(result) - set(FIELDS):
        raise ValueError("摘要模型没有返回合法的字段对象。")
    checked = {}
    for name in FIELDS:
        entries = result.get(name, [])
        if not isinstance(entries, list) or len(entries) > (1 if name == "last_stop" else MAX_ENTRIES):
            raise ValueError("摘要模型返回的条目数超出上限。")
        confirmed = []
        for item in entries:
            if not isinstance(item, dict) or set(item) - {"text", "turn_ids", "ts"}:
                raise ValueError("摘要模型返回的条目格式不合法。")
            if item.get("ts") is not None and not _valid_timestamp(item["ts"]):
                raise ValueError("摘要模型返回的时间戳格式不合法。")
            raw_text, ids = item.get("text"), item.get("turn_ids")
            if (not isinstance(raw_text, str) or not 1 <= len(raw_text) <= MAX_TEXT
                    or FORBIDDEN_ENTRY.search(_flat(raw_text))):
                raise ValueError("摘要模型返回了无效、超长或禁用的正文。")
            if (not isinstance(ids, list) or not 1 <= len(ids) <= MAX_TURN_IDS
                    or not all(_valid_turn_id(turn) for turn in ids) or len(set(ids)) != len(ids)):
                raise ValueError("摘要模型返回的来源轮次不合法。")
            ts = retained[name].get((_flat(raw_text), tuple(ids)))
            if ts is None and len(ids) == 1 and ids[0] in sources:
                source = sources[ids[0]]
                if name == "affect_trend":
                    matches = raw_text in AFFECT_VALUES and raw_text == _affect(source["text"])
                else:
                    matches = _flat(raw_text) in known_texts[ids[0]]
                if matches:
                    ts = source["ts"]
            if ts is None:
                raise ValueError("摘要模型返回的正文与来源不匹配。")
            confirmed.append({"text": raw_text, "turn_ids": ids, "ts": ts})
        checked[name] = sorted(confirmed, key=lambda item: item["ts"])
    if not any(checked.values()):
        raise ValueError("摘要模型没有返回可用条目。")
    return sanitize_fields(checked)


def retain_unselected_goals(fields, local_fields):
    """Keep grounded goals available for historical recall within the field budget."""
    selected = {turn_id for item in fields["goals"] for turn_id in item["turn_ids"]}
    retained = [item for item in local_fields["goals"] if selected.isdisjoint(item["turn_ids"])]
    goals = sorted([*retained, *fields["goals"]],
                   key=lambda item: item["ts"] if _valid_timestamp(item["ts"]) else -math.inf)
    return _trim({**fields, "goals": goals})


def sanitize_fields(fields):
    """Write-boundary validator: exact keys, short text, provenance, no denylist."""
    if not isinstance(fields, dict) or set(fields) - set(FIELDS):
        raise ValueError("摘要字段不合法。")
    out = {}
    for name in FIELDS:
        entries = fields.get(name, [])
        if not isinstance(entries, list):
            raise ValueError("摘要条目必须是列表。")
        clean = []
        for item in entries:
            if not isinstance(item, dict) or set(item) - ENTRY_KEYS:
                raise ValueError("摘要条目格式不合法。")
            raw_text = item.get("text")
            if not isinstance(raw_text, str) or not _flat(raw_text):
                raise ValueError("摘要条目缺少正文。")
            if FORBIDDEN_ENTRY.search(_flat(raw_text)):
                raise ValueError("摘要不得包含创伤、诊断、用药或视觉推断。")
            text = _clean(raw_text)
            turn_ids = item.get("turn_ids", [])
            if (not isinstance(turn_ids, list) or not 1 <= len(turn_ids) <= MAX_TURN_IDS
                    or any(not isinstance(t, str) or not t.strip() for t in turn_ids)):
                raise ValueError("摘要条目缺少来源轮次。")
            ts = item.get("ts")
            if ts is not None and not _valid_timestamp(ts):
                raise ValueError("摘要时间戳不合法。")
            entry = {"text": text, "turn_ids": turn_ids[:MAX_TURN_IDS], "ts": ts}
            if item.get("role"):
                if item["role"] not in ("user", "assistant"):
                    raise ValueError("摘要角色不合法。")
                entry["role"] = item["role"]
            clean.append(entry)
        if len(clean) > MAX_ENTRIES and name != "last_stop":
            clean = clean[-MAX_ENTRIES:]
        if name == "last_stop" and len(clean) > 1:
            clean = clean[-1:]
        out[name] = clean
    # save_summary stores the compact form; measure the same bytes here so a
    # summary that sanitize accepts cannot later be rejected by the store.
    if _encoded_size(out) > MAX_JSON_BYTES:
        raise ValueError("摘要超过大小上限。")
    return out


def tier_for(turn_seq):
    """<40 full; 40–150 last 40 messages + summary; >150 last 20 + summary."""
    seq = turn_seq if isinstance(turn_seq, int) else 0
    if seq > 150:
        return "retrieval"
    if seq >= 40:
        return "window40"
    return "full"


def select_history(history, tier, query=""):
    history = list(history or ())
    if tier == "window40":
        return history[-40:]
    if tier == "retrieval":
        return history[-20:]
    # Even the "full" tier is bounded: 80 messages ≈ 40 exchanges, matching the
    # transport deque. A synthetic caller cannot accidentally send a whole book.
    return history[-80:]
