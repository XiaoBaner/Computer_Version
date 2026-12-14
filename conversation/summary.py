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

from .goal_context import _turn_goal
from .summary_privacy import HARD_DENY as HARD_DENY  # Imported by the archive integration.
from .summary_privacy import contains_sensitive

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

_PEOPLE = re.compile(
    r"(?:我的)?(妈妈|爸爸|母亲|父亲|朋友|同事|同学|老师|室友|家人|女朋友|男朋友|妻子|丈夫|孩子|女儿|儿子)"
)
_EVENT = re.compile(
    r"今天|昨天|最近|刚才|这周|上周|明天|开会|汇报|答辩|考试|工作|加班|失眠|睡不好"
    r"|吃饭|回家|练习|面试|出差|搬家|吵架"
)
_GOAL = re.compile(r"想要|打算|准备|希望|计划|目标|决定|想(?:要)?(?:把|去|学|练|改|开始)")
_GOAL_UPDATE = re.compile(r"目标(?:改[成为]|换[成为])|(?:改(?:变)?主意|改口)")
_PROMISE = re.compile(r"我会|答应|约好|承诺|保证|下次|明天.{0,8}(?:做|去|练|交|见)")
_TABOO = re.compile(r"别(?:记|提|问|聊)|不要(?:记|提|问|聊)|不想(?:聊|说|提|记)|不聊|换个话题|别提")
_TREND = re.compile(r"没那么难受|好多了|轻松(?:了|许多|多了)|缓过来|好一点|舒服一点"
                    r"|更糟|更难受|崩溃|撑不住|越来越差|更严重|差不多|还好|平稳|没什么变化|老样子")
_TREND_UP = re.compile(r"没那么难受|好多了|轻松|缓过来|好一点|舒服一点")
_TREND_DOWN = re.compile(r"更糟|更难受|崩溃|撑不住|越来越差|更严重")
_TREND_OTHER = re.compile(r"他|她|你|医生|护士|同事|同学|老师|朋友|室友|爸爸|妈妈|家人|别人|对方|听说")
_TREND_QUALIFIER = re.compile(r"没(?:有)?|并非|不是|否认|未必|不再|不一定|不确定|不清楚|不知道|"
                             r"可能|也许|是否|如果|希望|想要|担心|害怕")
_TREND_IMPLICIT_SELF = re.compile(
    r"(?:这(?:几|两)天|最近|今天|昨天|昨晚|现在|目前|刚才|早上|中午|下午|晚上"
    r"|心情|心里|身体|状态|感觉|睡得|变得|已经|还是|仍然|稍微|明显|有点|确实|也|都|更)*"
)
_QUOTED_TREND = re.compile(r'“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|"[^"]*(?:"|$)')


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
    if not value or not _valid_turn_id(turn_id) or not _valid_timestamp(ts):
        return None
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
    return not contains_sensitive(item["text"])


def _affect(text):
    trend = "未提及"
    for clause in re.split(r"[。！？!?；;，,\n]|但(?:是)?|不过|可是", _QUOTED_TREND.sub("", _flat(text))):
        for cue in _TREND.finditer(clause):
            prefix = clause[:cue.start()]
            if (_TREND_OTHER.search(prefix) or _TREND_QUALIFIER.search(prefix)
                    or ("我" not in prefix and not _TREND_IMPLICIT_SELF.fullmatch(prefix))):
                continue
            if _TREND_UP.fullmatch(cue[0]) or cue[0].startswith("轻松"):
                trend = "自述好转"
            elif _TREND_DOWN.fullmatch(cue[0]):
                trend = "自述变差"
            else:
                trend = "自述平稳"
    return trend


def _goal_excerpts(text):
    # Keep short complete correction sentences together so clauses such as
    # “改主意了，想先……” stay distinguishable after the source turn rolls out.
    source_goal = _turn_goal(text) if _GOAL_UPDATE.search(_flat(text)) else None
    original = _normalized_text(text).rstrip("。.!").rstrip()
    if source_goal and source_goal[2] and len(original) <= MAX_TEXT:
        yield original
        return
    for sentence in _model_sentences(text):
        if len(sentence) <= MAX_TEXT and _GOAL_UPDATE.search(_flat(sentence)) and _is_verified_revision(sentence, source_goal):
            yield sentence
            continue
        for clause in _clauses(sentence):
            words = _flat(clause)
            if _GOAL.search(words) and not (_GOAL_UPDATE.search(words) and _turn_goal(clause)[2]):
                yield clause


def _is_verified_revision(text, source_goal):
    return source_goal is not None and source_goal[2] and _turn_goal(text) == source_goal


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
                               ("promises", _PROMISE),
                               ("taboos", _TABOO)):
            for clause in clauses:
                if pattern.search(_flat(clause)):
                    entry = _entry(clause, turn_id, ts)
                    if entry:
                        fields[field].append(entry)
        for goal in _goal_excerpts(text):
            entry = _entry(goal, turn_id, ts)
            if entry:
                fields["goals"].append(entry)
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
    originals = {}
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
            originals[turn_id] = item["text"]
            remaining -= size
    return rows, originals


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
            phrases.add(_flat(text).rstrip("。.!"))
            known[turn] = (phrases, _affect(text), row["ts"], text)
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
                phrases, affect, ts, original = source
                if not (content == affect if field == "affect_trend" else content in phrases):
                    break
                if field == "goals" and _GOAL_UPDATE.search(content) and _turn_goal(content)[2]:
                    if not _is_verified_revision(content, _turn_goal(original)):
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
    sources, original_turns = _model_sources(history)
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
                    or contains_sensitive(raw_text)):
                raise ValueError("摘要模型返回了无效、超长或禁用的正文。")
            if (not isinstance(ids, list) or not 1 <= len(ids) <= MAX_TURN_IDS
                    or not all(_valid_turn_id(turn) for turn in ids) or len(set(ids)) != len(ids)):
                raise ValueError("摘要模型返回的来源轮次不合法。")
            ts = retained[name].get((_flat(raw_text), tuple(ids)))
            if ts is None and len(ids) == 1 and ids[0] in sources:
                source = sources[ids[0]]
                if name == "affect_trend":
                    matches = raw_text in AFFECT_VALUES and raw_text == _affect(original_turns[ids[0]])
                else:
                    matches = _flat(raw_text) in known_texts[ids[0]]
                if matches and name == "goals" and _GOAL_UPDATE.search(_flat(raw_text)) and _turn_goal(raw_text)[2]:
                    matches = _is_verified_revision(raw_text, _turn_goal(original_turns[ids[0]]))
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
    selected = {(_flat(item["text"]), tuple(item["turn_ids"])) for item in fields["goals"]}
    retained = [item for item in local_fields["goals"]
                if (_flat(item["text"]), tuple(item["turn_ids"])) not in selected]
    goals = sorted([*retained, *fields["goals"]],
                   key=lambda item: item["ts"] if _valid_timestamp(item["ts"]) else -math.inf)
    return _trim({**fields, "goals": goals})


def sanitize_fields(fields, *, drop_forbidden=False):
    """Validate user-only summary entries; omit forbidden legacy entries on reads."""
    if not isinstance(fields, dict) or set(fields) - set(FIELDS):
        raise ValueError("摘要字段不合法。")
    out = {}
    blocked_sources = set()
    for name in FIELDS:
        entries = fields.get(name, [])
        if not isinstance(entries, list):
            raise ValueError("摘要条目必须是列表。")
        clean = []
        for item in entries:
            if not isinstance(item, dict) or set(item) - ENTRY_KEYS:
                raise ValueError("摘要条目格式不合法。")
            if item.get("role", "user") != "user":
                if drop_forbidden:
                    continue
                raise ValueError("摘要条目只可来自用户发言。")
            raw_text = item.get("text")
            if not isinstance(raw_text, str) or not _flat(raw_text):
                raise ValueError("摘要条目缺少正文。")
            text = _clean(raw_text)
            turn_ids = item.get("turn_ids", [])
            if (not isinstance(turn_ids, list) or not 1 <= len(turn_ids) <= MAX_TURN_IDS
                    or any(not isinstance(t, str) or not t.strip() for t in turn_ids)):
                raise ValueError("摘要条目缺少来源轮次。")
            if contains_sensitive(raw_text):
                if drop_forbidden:
                    blocked_sources.update(turn_ids)
                    continue
                raise ValueError("摘要不得包含创伤、诊断、用药或视觉推断。")
            ts = item.get("ts")
            if ts is not None and not _valid_timestamp(ts):
                raise ValueError("摘要时间戳不合法。")
            entry = {"text": text, "turn_ids": turn_ids[:MAX_TURN_IDS], "ts": ts}
            if "role" in item:
                entry["role"] = "user"
            clean.append(entry)
        out[name] = clean
    # On reading an old row under a stricter privacy rule, remove the entire
    # identified source turn, including its otherwise harmless excerpts.
    for name, entries in out.items():
        limit = 1 if name == "last_stop" else MAX_ENTRIES
        out[name] = [item for item in entries if blocked_sources.isdisjoint(item["turn_ids"])][-limit:]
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
