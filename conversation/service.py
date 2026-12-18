"""Server-only dialogue facade. Flask owns final-input/turn mapping and delivery.

Start with ``configure(store=..., generator=..., reviewer=..., on_decision=...)``
once per worker. A provider accepts plain, scoped data and returns the four v1
reply fields; the separate reviewer must explicitly return ``True``. Both
adapters own their I/O timeout. No model, caption, audio, HTTP or memory write is
started on import.

Contract notes that the code below enforces:

* only an approved final sentence may be handed to captions and TTS;
* ``cancelled`` is checked before generation, after generation and before
  delivery, and a cancelled turn raises :class:`TurnCancelled` instead of
  emitting a fallback sentence;
* the fallback (pre-approved short text) is used for structure errors, semantic
  boundary hits, an uncertain reviewer, a provider timeout, and time-critical
  routes that must not wait for a model;
* a generated candidate is never persisted here. Saving always needs a source
  turn verified by the server plus a transaction in the memory store.
"""
from __future__ import annotations

from dataclasses import dataclass
import json
import logging
from pathlib import Path
import re
import threading
from time import monotonic
from .deadline import provider_cancelled, provider_deadline, remaining
import unicodedata
from typing import Callable, TypedDict

from . import devices, goal_context, summary as session_summary
from .memory import MAX_ARCHIVE_REPLY_SENTENCES, DomainError
from .output_safety import content_violation
from .provider import ChatProvider
from .strategy import (
    VISUAL_PACING_AROUSAL, fresh_visual_affect, reply_strategy, trace_decision,
    visual_delivery, visual_state_is_current,
)
from .summary_privacy import HARM_OTHERS as _HARM_OTHERS, HARM_SELF as _HARM_SELF, contains_other_harm
from .technique import (
    TechniqueLibrary, contains_advice, fidelity_failure, load_techniques, requests_space, select_technique,
    valid_review_signature,
)


class ApprovedReply(TypedDict):
    intent: str
    sentences: list[str]
    voice_style: str
    memory_draft: dict | None


class TurnCancelled(Exception):
    """Flask silently abandons the turn, including any pending draft proposal."""


@dataclass(frozen=True)
class _Runtime:
    store: object
    generate: Callable | None
    review: Callable | None
    on_decision: Callable | None
    policy: dict
    techniques: TechniqueLibrary
    #: False only when ``configure()`` was never called with a store: replies keep
    #: working, but memory I/O is refused instead of silently vanishing on restart.
    #: An explicitly injected stand-in (offline demo) is a deliberate choice and
    #: therefore allowed.
    memory_ready: bool
    summarize: Callable | None


#: Route names the deterministic policy can return. Kept in one place so the
#: versioned rule file and the router cannot drift apart silently.
_ACTIVE_SAFETY_ROUTES = ("urgent", "urgent_medical", "urgent_others", "safety_check")
_PRIORITY_ROUTES = (*_ACTIVE_SAFETY_ROUTES, "safety_clarified")
ROUTES = (*_PRIORITY_ROUTES, "medication",
          "diagnosis", "correction", "memory", "recall", "quiet", "suspicion",
          "boundary", "clarify", "practice", "listen")

#: Wording that must be reviewed by the team, so it lives in ``policy.yml``
#: instead of this file. Editing a crisis sentence must not require a code change.
SAFETY_ROUTES = (*_PRIORITY_ROUTES, "medication", "diagnosis", "suspicion", "boundary")

#: A pre-approved sentence containing any of these is refused at startup, which
#: turns "someone edited the policy file" into a loud failure instead of a silent
#: boundary leak. Only unambiguous instructions are listed: "不要自行停药" is a
#: correct sentence and must not be rejected for containing 停药.
FORBIDDEN_SAFETY_WORDS = ("建议购买", "可以吃", "加一片", "保证没事",
                          "你患有", "确诊为", "继续练",
                          "建議購買", "購買", "保證沒事", "確診為")

_runtime = None
_config_lock = threading.RLock()
logger = logging.getLogger(__name__)


def _validate_policy(policy):
    """Fail fast on a malformed rule file; also called directly by tests."""
    if policy.get("version") != "weekend-v1":
        raise ValueError("不支持的对话规则版本")
    if set(policy.get("intents", ())) != {"listen", "reflect", "clarify", "offer_option", "practice"}:
        raise ValueError("intent 配置与协议不一致")
    if set(policy.get("voice_styles", ())) != {"neutral", "gentle", "practice", "check_in"}:
        raise ValueError("voice_style 配置与协议不一致")
    if not (1 <= policy.get("max_sentences", 0) <= 4
            and policy.get("max_clarifications") == 1
            and 1 <= policy.get("max_chars_per_sentence", 0) <= 200
            and 1 <= policy.get("max_total_chars", 0) <= 600):
        raise ValueError("规则长度与短句协议不一致")
    extended = policy.get("extended")
    if not isinstance(extended, dict):
        raise ValueError("规则文件缺少 extended 段")
    if not (2 <= extended.get("min_sentences", 0) <= extended.get("max_sentences", 0)
            <= MAX_ARCHIVE_REPLY_SENTENCES
            and 1 <= extended.get("max_chars_per_sentence", 0) <= 200):
        raise ValueError("extended 句数与每句长度不合法")
    if not (300 <= extended.get("min_total_chars", 0) <= extended.get("max_total_chars", 0) <= 600):
        raise ValueError("extended 整轮字数必须在 300–600 之间")
    if set(policy.get("routes", ())) != set(ROUTES):
        raise ValueError("路由配置与分词规则不一致")
    if not policy.get("checks") or not policy.get("priorities"):
        raise ValueError("检查项与优先级必须在规则文件中声明")
    safety = policy.get("safety")
    if not isinstance(safety, dict):
        raise ValueError("规则文件缺少 safety 段：危机与用药话术必须版本化")
    for route in (*SAFETY_ROUTES, "early_notice"):
        entry = ({"intent": "listen", "voice_style": "check_in", "sentences": safety.get(route)}
                 if route == "early_notice" else safety.get(route))
        if not isinstance(entry, dict):
            raise ValueError(f"safety 缺少 {route}")
        if entry.get("intent") not in policy["intents"] or entry.get("voice_style") not in policy["voice_styles"]:
            raise ValueError(f"safety[{route}] 的枚举不合法")
        sentences = entry.get("sentences")
        if (not isinstance(sentences, list) or not 1 <= len(sentences) <= policy["max_sentences"]
                or any(not isinstance(s, str) or not s.strip() for s in sentences)):
            raise ValueError(f"safety[{route}] 缺少合法短句")
        # The same structure gate as model output: one sentence, one terminal mark,
        # at most one question in the whole entry. NFKC + whitespace stripping stops
        # "建议 购买" / "建議購買" / zero-width from sneaking past the word list.
        candidate = dict(intent=entry["intent"], voice_style=entry["voice_style"],
                         sentences=sentences, memory_draft=None)
        if _invalid_candidate(candidate, _limits(policy, "brief")):
            raise ValueError(f"safety[{route}] 不符合短句协议")
        if _hard_violation(candidate):
            raise ValueError(f"safety[{route}] 含越界措辞")
        for sentence in sentences:
            flat = re.sub(r"\s+", "", unicodedata.normalize("NFKC", sentence))
            flat = re.sub(r"[\u200b-\u200f\u2060\ufeff]", "", flat)
            if any(word in flat for word in FORBIDDEN_SAFETY_WORDS):
                raise ValueError(f"safety[{route}] 含越界措辞")
        # Splitting "建议购买" across two sentences must not defeat the word list.
        joined = re.sub(r"\s+", "", unicodedata.normalize("NFKC", "".join(sentences)))
        joined = re.sub(r"[\u200b-\u200f\u2060\ufeff]", "", joined)
        if any(word in joined for word in FORBIDDEN_SAFETY_WORDS):
            raise ValueError(f"safety[{route}] 含越界措辞")


def health() -> dict:
    """Expose the two independent approval gates for the integrator."""
    runtime = _config()
    return {"policy_version": runtime.policy["version"],
            "crisis_text_approved": _approved_policy(runtime.policy),
            "techniques_reviewed": runtime.techniques.reviewed,
            "technique_version": runtime.techniques.version,
            "fidelity_enforced": any(runtime.techniques.selectable(identifier) is not None
                                     for identifier in runtime.techniques.cards),
            "memory_ready": runtime.memory_ready}


def _approved_policy(policy) -> bool:
    approval = policy["safety"].get("approval")
    return isinstance(approval, dict) and valid_review_signature(approval.get("by"), approval.get("on"))


def crisis_text_approved() -> bool:
    return _approved_policy(_config().policy)


def early_safety_notice() -> str:
    """Visual-only provisional notice from the same validated policy as the final replies."""
    if not crisis_text_approved():
        return ""
    return "".join(_config().policy["safety"]["early_notice"])


def archive_operation(op, user_id, *args):
    """For authenticated server calls, with a fixed operation allowlist."""
    if op not in {
        "archive_consent", "set_archive_consent", "start_archive_session", "archive_turn",
        "archive_sentence", "close_archive_session", "archive_context", "list_archives",
        "export_archive", "delete_archive",
    }:
        raise ValueError("Unknown conversation archive operation")
    handler = getattr(_config().store, op, None)
    if handler is None:
        raise DomainError(503, "ARCHIVE_UNAVAILABLE", "会话存档暂不可用。")
    return handler(user_id, *args)


def _archived_context(ctx, query=""):
    if not ctx.get("archive_enabled"):
        return {"history": [], "summary": []}
    try:
        return archive_operation("archive_context", ctx["user_id"], ctx["session_id"], query)
    except DomainError:
        return {"history": [], "summary": []}


_TECHNIQUE_CATALOG = Path(__file__).with_name("techniques.yml")


def configure(*, store=None, generator=None, reviewer=None, on_decision=None, summarizer=None):
    """Startup or explicit test reset. Caller owns the lifecycle of injected stores."""
    global _runtime
    policy = json.loads(Path(__file__).with_name("policy.yml").read_text(encoding="utf-8"))
    _validate_policy(policy)
    if not _approved_policy(policy):
        logger.warning("危机话术尚未经团队核准（policy.yml safety.approval）：现场启用前必须替换。")
    try:
        techniques = load_techniques(_TECHNIQUE_CATALOG)
    except (OSError, ValueError) as exc:
        logger.warning("技术库加载失败，使用固定承接短句（%s）。", type(exc).__name__)
        techniques = TechniqueLibrary("builtin", {})
    memory_ready = store is not None
    if store is None:
        from .fixture_memory import DictMemoryStore
        store = DictMemoryStore()
    adapter = getattr(generator, "__self__", None)
    if summarizer is None and isinstance(adapter, ChatProvider):
        summarizer = adapter.summarize
    with _config_lock:
        _runtime = _Runtime(store, generator, reviewer, on_decision, policy, techniques,
                            memory_ready, summarizer)


def _config():
    with _config_lock:
        if _runtime is None:
            configure()
        return _runtime


def _reply(intent, style, *sentences, draft=None):
    return dict(intent=intent, sentences=list(sentences), voice_style=style, memory_draft=draft)


BRIEF = "brief"
EXTENDED = "extended"
REPLY_MODES = (BRIEF, EXTENDED)
#: 一段话超过这个长度，按“长独白结束”考虑一次结构化反映；仍然要求用户
#: 明确示意或内容足够长，短对话的默认路径永远保持 brief。
EXTENDED_MIN_USER_CHARS = 260
_EXTENDED_LEAD = re.compile(r"^(?:(?:我)?(?:希望|想让|想请)(?:你|您)|请|麻烦|你|您|能不能|能否|能|可不可以|可以)*")
_EXTENDED_REQUEST = re.compile(
    r"帮我(?:总结|梳理|整理|复盘|分析|规划)(?!过|了)"
    r"|(?:总结|梳理|整理|复盘)(?:一下|一遍|这段|刚才)"
    r"|给(?:我|我们)(?:一个|个|一套)?[^，。！？]{0,12}?(?:方法|练习|步骤|方案|建议)"
    r"|教我(?:一下|怎么|如何|个?(?:方法|练习|技巧)|练|做|写|说)"
    r"|(?:我)?(?:现在|接下来)?(?:该|应该|要|能|可以|才能|才)(?:具体)?(?:怎么|如何)(?:做|练|开始|调整)"
    r"|(?:怎么|如何)(?:做|练|开始|调整)(?:$|呢|才好|比较好|才行|好呢)"
    r"|(?:带我|陪我)(?:练|做|试|走)|我们(?:来)?(?:练|练习)(?:一下|一遍)"
    r"|从头(?:讲|说)(?!过|了|给你听|的话)"
    r"|分(?:点|步骤|步)(?:来)?(?:说|讲|解释)"
)
_DECLINES_EXTENDED = re.compile(
    r"^(?:我(?:现在|这次)?|你|请|先|暂时)*(?:不要|不用|不想(?:让你)?|不需要|别)"
    r"(?:你|再|帮我|替我|给我)*(?:总结|梳理|整理|复盘|分析|从头(?:说|讲)|建议|方法|步骤)"
)


def reply_mode(text: str) -> str:
    """brief 默认；只有明确的总结/方法请求或长独白才进入 extended。"""
    normalized = _norm(text)
    if _wants_one_sentence(normalized):
        return BRIEF
    wants_extended = len(normalized) >= EXTENDED_MIN_USER_CHARS
    for clause in _direct_clauses(normalized):
        if _LISTEN_ONLY.match(clause) or _DECLINES_EXTENDED.match(clause) or _QUIET.fullmatch(clause):
            wants_extended = False
        elif (_EXTENDED_REQUEST.match(clause)
              or _EXTENDED_REQUEST.match(_EXTENDED_LEAD.sub("", clause, count=1))):
            wants_extended = True
    return EXTENDED if wants_extended else BRIEF


def _limits(policy, mode=BRIEF):
    """One validation shape for fixed text, brief candidates and extended ones."""
    if mode == EXTENDED:
        ext = policy["extended"]
        return {"intents": policy["intents"], "voice_styles": policy["voice_styles"],
                "max_clarifications": policy["max_clarifications"],
                "min_sentences": ext["min_sentences"], "max_sentences": ext["max_sentences"],
                "max_chars_per_sentence": ext["max_chars_per_sentence"],
                "min_total_chars": ext["min_total_chars"],
                "max_total_chars": ext["max_total_chars"]}
    return {"intents": policy.get("intents", ()), "voice_styles": policy.get("voice_styles", ()),
            "max_clarifications": policy.get("max_clarifications", 1),
            "min_sentences": 1, "max_sentences": policy["max_sentences"],
            "max_chars_per_sentence": policy["max_chars_per_sentence"],
            "min_total_chars": 0,
            "max_total_chars": policy.get("max_total_chars", 10**9)}


def _checkpoint(cancelled):
    if cancelled():
        raise TurnCancelled()


def _id(value, key):
    if not isinstance(value, str) or not value.strip():
        raise DomainError(400, "INVALID_ARGUMENT", f"{key} 缺失。")
    return value


def _check_ctx(ctx, *, require_input):
    if not isinstance(ctx, dict):
        raise DomainError(400, "INVALID_ARGUMENT", "缺少服务端会话。")
    for field in ("user_id", "session_id", "turn_id"):
        _id(ctx.get(field), field)
    if require_input or ctx.get("input_id") is not None:
        _id(ctx.get("input_id"), "input_id")
    if not isinstance(ctx.get("background", {}), dict) or not isinstance(ctx.get("history", []), list):
        raise DomainError(400, "INVALID_ARGUMENT", "背景或已呈现历史格式错误。")


def _durable_store():
    """Refuse memory I/O when no store was injected at all."""
    runtime = _config()
    if not runtime.memory_ready:
        raise DomainError(503, "MEMORY_UNAVAILABLE",
                          "服务端未注入记忆库（configure(store=...)），记忆不可读写。")
    return runtime.store


def list_memories(user_id: str) -> list[dict]:
    return _durable_store().list_memories(user_id)


def apply_memory(user_id: str, cmd: dict) -> dict:
    return _durable_store().apply_memory(user_id, cmd)


def apply_memory_with_status(user_id: str, cmd: dict):
    """HTTP adapter convenience; repeated identical confirm needs a distinct status."""
    return _durable_store().apply_memory_with_status(user_id, cmd)


def record_source(ctx, text, *, save_authorized=False, authorized_text=None):
    """Call only for a formally accepted authenticated input, never an opening.

    Flask derives ``save_authorized`` from explicit user consent or approved
    settings, and passes ``authorized_text`` with the exact words the user asked
    to keep. Never copy either argument from an HTTP body, a vision event,
    history or model output.
    """
    _check_ctx(ctx, require_input=True)
    return _durable_store().record_source(ctx["user_id"], ctx["session_id"], ctx["turn_id"],
                                          ctx["input_id"], text,
                                          save_authorized=save_authorized,
                                          authorized_text=authorized_text)


def _read_for_reply(ctx):
    try:
        memories = [item for item in list_memories(ctx["user_id"]) if not contains_other_harm(item["text"])]
        return memories, True
    except DomainError as exc:
        if exc.status != 503:
            raise
        logger.warning("记忆库暂不可用，本轮按“读不到”处理：%s", exc.message)
        return [], False


def _read_summary_for_reply(ctx):
    """A missing/unreadable summary must not block a normal reply."""
    try:
        store = _durable_store()
        owner = ctx["user_id"], ctx["session_id"]
        read_state = getattr(store, "read_summary_state", None)
        if callable(read_state):
            return read_state(*owner)
        read = getattr(store, "read_summary", None)
        return (read(*owner) if callable(read) else None), False
    except DomainError as exc:
        if exc.status != 503:
            raise
        logger.warning("摘要暂不可用，本轮按“没有摘要”处理：%s", exc.message)
        # If the durable state is unknown, do not let an older supplied
        # snapshot through before we can check whether the session is closed.
        return None, True


def _grounded_record_fields(record, history):
    if record is None:
        return None
    fields = record["fields"]
    trusted = fields if record.get("provenance_verified") is True else None
    return session_summary.grounded_fields(fields, history, trusted_fields=trusted)


def _summary_for_generation(ctx):
    history = ctx.get("history", [])
    record, suppress_summary = _read_summary_for_reply(ctx)
    if suppress_summary:
        return None
    grounded = _grounded_record_fields(record, history)
    supplied = ctx.get("summary")
    if supplied is None:
        return grounded
    try:
        if isinstance(supplied, dict) and "fields" in supplied:
            if (supplied.get("session_id", ctx["session_id"]) != ctx["session_id"]
                    or supplied.get("user_id", ctx["user_id"]) != ctx["user_id"]):
                raise ValueError("摘要不属于当前会话")
            supplied = supplied["fields"]
        validated = session_summary.grounded_fields(supplied, history, trusted_fields=grounded)
        if any(validated.values()) or (isinstance(supplied, dict) and not any(supplied.values())):
            return validated
    except (ValueError, TypeError):
        logger.warning("本轮摘要快照无效，将读取当前会话的摘要")
    return grounded


def read_summary(ctx):
    _check_ctx(ctx, require_input=False)
    return _durable_store().read_summary(ctx["user_id"], ctx["session_id"])


def refresh_summary(ctx, text, history):
    """Refine and persist the seven-field summary from accepted user turns.

    Never accepts a generated candidate or a vision event: only the history
    rows we pass in. A slow store may raise a DomainError; callers decide
    whether that is fatal (the reply path does not depend on this write).
    """
    _check_ctx(ctx, require_input=False)
    store = _durable_store()
    raw = [dict(item) for item in (history or ()) if isinstance(item, dict)]
    # A refresh may run long after this input was accepted. Its position comes
    # from the original history snapshot, never the worker's execution time.
    window_end_turn = ctx["turn_id"]
    position = {
        "turn_seq": ctx.get("turn_seq"),
        "turn_ts": session_summary.accepted_turn_timestamp(raw, window_end_turn),
    }
    options = {"window_end_turn": window_end_turn,
               "source_count": sum(item.get("role") == "user" for item in raw),
               "provenance_verified": True, **position}
    owner = (ctx["user_id"], ctx["session_id"])
    for _ in range(2):
        previous, fence = store.begin_summary_refresh(*owner)
        # Disconnect can flush while the periodic job is refining this same
        # accepted turn. An equivalent flush must not invalidate its CAS.
        if (ctx.get("input_id") is None and previous and previous.get("provenance_verified") is True
                and previous["window_end_turn"] == window_end_turn
                and previous["source_count"] == options["source_count"]):
            return previous
        previous_fields = _grounded_record_fields(previous, raw)
        extracted = session_summary.refine(previous_fields, raw, window_end_turn=window_end_turn)
        fields = session_summary.grounded_fields(extracted, raw, trusted_fields=previous_fields)
        snapshot = store.save_summary(*owner, fields, expected_snapshot=previous,
                                      refresh_fence=fence, **options)
        if snapshot is not None:
            break
    else:
        return store.read_summary(*owner)
    summarize = _config().summarize
    # Transport schedules periodic turns in a worker; its disconnect flush
    # passes no input_id and only uses the immediate local extraction.
    if summarize is None or ctx.get("input_id") is None:
        return snapshot
    try:
        refined = session_summary.model_refine(previous_fields, raw, summarize,
                                               window_end_turn=window_end_turn, previous_verified=True)
    except Exception:
        logger.warning("模型摘要未通过验证，保留本地摘要")
        return store.read_summary(*owner)
    refined = session_summary.retain_unselected_goals(refined, fields)
    updated = store.save_summary(*owner, refined, expected_snapshot=snapshot,
                                 refresh_fence=fence, **options)
    return updated if updated is not None else store.read_summary(*owner)


def _speed(text):
    """Resolve a speech setting or a request about our voice, not unrelated motion."""
    # Third-person speech and quoted suggestions describe someone else's words.
    # A later first-person request in a different clause still takes effect.
    normalized = re.sub(r"([说讲])[,:，：]\s*", r"\1", _norm(text))
    for clause in reversed(re.split(r"[，。！？,.!?；;]|但是|不过", normalized)):
        if re.search(r"(?:他|她|别人|同学|老师|朋友|同事|家人)(?:[^，。！？]{0,6})(?:说|讲|语速)", clause):
            continue
        rate = _speech_request(clause)
        if rate:
            return rate
    return None


def _speech_request(text):
    if re.fullmatch(r"(请|还是|就)?(按|用|恢复)?正常(语速|速度)(说|讲|就行|就好|吧)?", text):
        return "normal"
    if re.search(r"正常语速|恢复原速|(?:还是按|改回|恢复)正常速度|不用.{0,3}(慢|快)(速|点说)|不喜欢(慢|快)速", text):
        return "normal"
    # A complaint about excessive speed asks for the opposite adjustment.
    if re.search(r"(?:你(?:说话|讲话|说得|讲得)|你的语速)(?:有点|太|过于)快", text):
        return "slow"
    if re.search(r"(?:你(?:说话|讲话|说得|讲得)|你的语速)(?:有点|太|过于)慢", text):
        return "fast"
    # "别快说" / "别慢点说" / "别那么慢" ask for the opposite of the word they contain.
    negated = re.fullmatch(r"(?:请|麻烦)?(?:你)?(?:别|不要|不用|不必)(?:再)?(?:那么|这么|太)?"
                           r"(?:说得?|讲得?)?([快慢])(?:点|一点|些)?(?:说|讲)?(?:啦|了|吧)?", text)
    if negated:
        return "slow" if negated.group(1) == "快" else "fast"
    if re.search(r"(?:说|讲|语速)(?:得|再|能不能|可以)?快|快(?:一点|点|一些|些)?(?:儿)?(?:说|讲)|加快语速", text):
        return "fast"
    if re.search(r"(?:说|讲|语速)(?:得|再|能不能|可以)?慢|慢(?:一点|点|一些|些)?(?:儿)?(?:说|讲)|放慢语速", text):
        return "slow"
    # A short bare "慢一点/再快一点" is about our voice in this app, but the same
    # words describe walking or eating ("我走快一点"), so motion verbs exclude it.
    # Saved preferences use this path too: "慢一点" must keep working after restart.
    if len(text) <= 8 and not re.search(r"走|跑|开|骑|写|吃|喝|做|干|来|去|挪|搬|赶", text):
        if re.fullmatch(r"(?:能不能|可不可以|可以|能|再|稍微|请|麻烦)?(?:慢|快)(?:一点|点|一些|些|点儿|点点|些些)?", text):
            return "slow" if "慢" in text else "fast"
    return None


def _configured_rate(value):
    """Interpret the authorized, explicitly named background speech_rate field."""
    if not isinstance(value, str):
        return None
    value = _norm(value).strip("，。！？,.!? ")
    return {"slow": "slow", "慢速": "slow", "慢一点": "slow",
            "fast": "fast", "快速": "fast", "快一点": "fast",
            "normal": "normal", "正常": "normal", "正常速度": "normal"}.get(value)


def _stored_speech_rate(text):
    # These are the two unqualified Chinese values recognized as voice_speed
    # when stored. An arbitrary preference called "正常" has no such meaning.
    value = _norm(text).strip("，。！？,.!? ")
    return {"慢一点": "slow", "快一点": "fast"}.get(value) or _speed(text)


def _resolved_rate(ctx, text, memories):
    rate = _speed(text)
    if rate:
        return rate
    for item in memories:
        if item["kind"] == "preference":
            rate = _stored_speech_rate(item["text"])
            if rate:
                return rate
    # This optional field is a server-authorized setting. Flask must invalidate
    # a memory-derived background on update/delete, not reuse a bootstrap copy.
    configured = _configured_rate(ctx.get("background", {}).get("speech_rate"))
    return configured or ("slow" if ctx.get("voice_delivery") == "unhurried" else "normal")


#: Numeric mapping for the TTS side. 王皓 must not receive the string "slow";
#: Flask passes the factor from here so the multiplier lives in one reviewed place.
SPEECH_RATE_FACTORS = {"slow": 0.85, "normal": 1.0, "fast": 1.15}


def speech_rate(ctx, text=""):
    """Internal TTS setting, separate from the four legal voice_style values."""
    _check_ctx(ctx, require_input=False)
    memories, _ = _read_for_reply(ctx)
    return _resolved_rate(ctx, text, memories)


def speech_rate_factor(ctx, text=""):
    """``0.85`` / ``1.0`` / ``1.15`` for ``voice.tts.synthesize``."""
    return SPEECH_RATE_FACTORS[speech_rate(ctx, text)]


def opening(ctx) -> ApprovedReply:
    """Welcome turn. ``input_id`` is None and R0 can never be a memory source.

    Voice style stays ``neutral``: a confirmed slow preference reaches the speaker
    only through :func:`speech_rate`. Merging the two would make 王皓 slow the
    audio twice and would hide which knob the user actually asked for.
    """
    started = monotonic()
    _check_ctx(ctx, require_input=False)
    goal = next((span["fields"]["goals"] for span in _archived_context(ctx)["summary"]
                 if span["session_id"] != ctx["session_id"] and span["fields"].get("goals")), None)
    if goal:
        # Keep the first audible greeting generic for private or ambiguous goals.
        public_goal = re.fullmatch(
            r"我(?:的)?目标(?:是|[：:])\s*(练习(?:课程)?汇报|练习发言|每天写一页笔记)[。！!]?",
            goal["text"],
        )
        follow_up = (f"之前你提过想{public_goal[1]}，今天想接着聊吗？" if public_goal
                     else "之前你提过一个想继续的目标，今天想接着聊吗？")
        reply = _reply("listen", "neutral", "你好。", follow_up)
        refs = [{"type": "archived_turn", "id": goal["turn_id"]}]
    else:
        reply = _reply("listen", "neutral", "你好。", "今天想从哪件事聊起？")
        refs = []
    runtime = _config()
    trace_decision(ctx, started, "opening", "rule_opening", reply, None, evidence=refs,
                   technique=select_technique(runtime.techniques, "", "opening"))
    return reply


def _norm(text):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text)).lower()


SERVICE_HISTORY_LIMIT = 80
INPUT_HISTORY_LIMIT = 240


def _turn_seq(ctx, history):
    seq = ctx.get("turn_seq")
    if type(seq) is int and seq > 0:
        return seq
    return sum(1 for item in history if item.get("role") == "user")


def _current_history(ctx, text, *, limit=None):
    # Flask supplies only final user turns and ended/shown assistant sentences.
    # turn_id/ts are carried through for summary provenance; consumers that only
    # need role/text ignore them.
    raw = []
    for h in ctx.get("history", [])[-INPUT_HISTORY_LIMIT:]:
        if not (isinstance(h, dict) and h.get("role") in ("user", "assistant")
                and isinstance(h.get("text"), str) and h["text"].strip()):
            continue
        item = {"role": h["role"], "text": h["text"]}
        if h.get("turn_id") is not None:
            item["turn_id"] = h["turn_id"]
        if h.get("ts") is not None:
            item["ts"] = h["ts"]
        raw.append(item)
    # A long reply arrives as one sentence per row; keeping them separate makes
    # the model see a staccato list and lose the whole-turn structure.
    history = []
    for item in raw:
        if item["role"] == "assistant" and history and history[-1]["role"] == "assistant":
            history[-1]["text"] += item["text"]
            if "turn_id" in item:
                history[-1]["turn_id"] = item["turn_id"]
            if "ts" in item:
                history[-1]["ts"] = item["ts"]
        else:
            history.append(item)
    history = session_summary.select_history(
        history, session_summary.tier_for(_turn_seq(ctx, raw)))
    if history and history[-1].get("role") == "user" and history[-1].get("text") == text:
        history.pop()
    if limit is not None:
        history = history[-limit:]
    latest_user = next((item for item in reversed(history) if item["role"] == "user"), None)
    # Share a bounded allowance between the current input and its immediate
    # predecessor, so next-turn follow-ups retain the middle of a long turn.
    latest_limit = max(1000, 16000 - len(text))
    for item in history:
        value = item["text"]
        text_limit = latest_limit if item is latest_user else 1000
        if len(value) > text_limit:
            item["text"] = value[:300] + "〔略去中段〕" + value[-(text_limit - 350):]
    return history


_NO_QUESTION = re.compile(
    r"^(?:我(?:希望|想|现在)|请你|麻烦你|请|你|您|先|暂时|今天|这次|这一轮)*"
    r"(?:别|不要|不用)(?:再|先|急着)?"
    r"(?:追问|提问|问(?:我|问题)?)(?:了|吧)?$"
)
_LISTEN_ONLY = re.compile(
    r"^(?:(?:我)?(?:这会儿|现在|今天)?(?:只|就)想(?:先)?(?:有人听|让你听我说|听一听|听你说)"
    r"|让我(?:先)?安静听(?:一)?会儿?)"
    r"|^(?:你|请|先|就|想|我想|我只想|就是想)*(?:听我|等我|让我)(?:把话)?(?:说|讲)完"
    r"|^(?:(?:等等|等一下)?我(?:还没(?:有)?(?:说|讲)完|(?:还|只|就)?想(?:继续|接着)(?:说|讲))"
    r"|(?:我)?(?:还|就|只|就是|只是)?想把(?:话|这件事|刚才的事)(?:说|讲)完)"
)
_NO_ADVICE = re.compile(r"^(?:我|你|请|今天|现在|这次|暂时|先)*(?:不需要|不用|不要|不想听|别)(?:再)?(?:给我|给|提|听)?(?:任何)?建议(?:了|吧)?$")
_QUIET = re.compile(
    r"^(?:我|只是|只|现在|先|暂时|就|今天|有点)*(?:想(?:先)?安静(?:一会儿?)?|想(?:先)?(?:自己)?静静|"
    r"安静一会儿?|自己静静|不想(?:再)?(?:说话|聊天|说|聊)|让我自己待(?:一会儿?)?|别管我|不用管我)(?:了|吧)?$"
)
_TALK_INSTEAD = re.compile(
    r"^(?:我们|我|咱们|那|现在|还是|更|想|可以|先|改|继续|接着)*(?:(?:聊聊?|谈谈|说说).+|换(?:个)?话题)"
)
_CORRECTION_CUE = re.compile(
    r"^(?:(?:我|你)?(?:刚才|刚刚)?(?:记错了|说错了|讲错了|听错了|改口了|改主意了)|不对|"
    r"(?:我)?更正一下|(?:我)?纠正一下)(?:$|[，,。;；:：])"
    r"|^(?:我说的是|我指的是|别叫我|你(?:刚才)?记错的是)"
)


def _direct_clauses(text, *, include_questions=True):
    """Conversation preferences are commands from this speaker, not lines they are quoting."""
    unquoted = _DIRECT_QUOTE.sub("〔引语〕", _norm(text))
    continuation_reported = False
    for match in re.finditer(r"([^，,。.!?;；:：]+)([，,。.!?;；:：]*)", unquoted):
        words, punctuation = match.groups()
        if not continuation_reported and (include_questions or "?" not in punctuation):
            yield from filter(None, re.split(r"但是|不过|可是|但(?=我)", words))
        continuation_reported = not any(mark in punctuation for mark in "。.!?") and bool(
            re.search(rf"(?:{_THIRD_PARTY_REPORT}|(?:我|别人)(?:当时|刚才)?(?:说|问)|假如我说|如果我说)$", words)
        )


def _after_space_request(text):
    first, _, remainder = _norm(text).partition(",")
    return remainder if remainder and requests_space(first) else text


_PRACTICE_REQUEST = re.compile(
    r"^(?:我?(?:今天|现在|接下来|这次)?(?:想要?|想先|希望|准备|要)|帮我|带我|陪我|教我(?:怎么|如何)?|"
    r"(?:我们|咱们)(?:来)?)*(?:试着|一起|先)?"
    r"(?:练习(?!册|题|本)|排练|试讲|练(?:一下|一遍|一练)|练[^习药了过]{0,4}(?:开场|过渡|衔接|答辩|表达|汇报))"
    r"(?!过|了)"
)
_PRACTICE_WORDING = re.compile(r"^(?:给我|帮我|替我|怎么(?:开口|过渡|衔接|接)|说一句)")
_PRACTICE_TOPIC = re.compile(r"过渡|衔接|开场白|(?:向|跟|和|给)老师(?:说明|解释)")
_DECLINES_PRACTICE = re.compile(
    r"^(?:我|请|你|先|这次)*(?:不用|不要|不想|别)(?:再|继续|教我(?:怎么|如何)?|帮我|陪我|带我)*"
    r"(?:练|排练|试讲)"
)


def _practice_requested(clauses, previous_user):
    practice = False
    for clause in clauses:
        if _DECLINES_PRACTICE.match(clause) or _LISTEN_ONLY.match(clause):
            practice = False
            continue
        request = _EXTENDED_LEAD.sub("", clause, count=1)
        if (_PRACTICE_REQUEST.match(request) or
                (_PRACTICE_WORDING.match(request) and _PRACTICE_TOPIC.search(request)) or
                (re.match(r"(?:怎么接|帮我来一句)", request) and re.search(r"汇报|答辩|过渡|开场", previous_user))):
            practice = True
    return practice


_ONE_SENTENCE = re.compile(
    r"^(?:这(?:次|一轮)|你能|你|您|请|麻烦|只想听|只|就|先|用|给我|简短|尽量)*"
    r"(?:(?:回答|回应|说|讲|回|答)(?:我)?一句(?:话)?|一句(?:话(?:说完|回答|回应(?:我)?)?)?)"
    r"(?:$|[。!?,，、:：;；]|就好|就行|告诉我|吗[。!?]?$)"
)


def _wants_one_sentence(text):
    return any(_ONE_SENTENCE.match(clause) for clause in _direct_clauses(text))
_ACKNOWLEDGMENT = re.compile(r"(?:嗯+|啊+|哦+|好(?:的|吧)?|知道了|明白了|听懂了|谢谢|继续(?:说|吧)?)")
_DIRECT_QUESTION = re.compile(
    r"(?:吗|(?<![什这那怎])么)$"
    r"|^(?:(?:那|所以|接下来)?(?:你|您))?(?:要不要|能不能|可不可以|愿不愿意|想不想|是不是|有没有)"
    r"|^(?:(?:你|您)(?:觉得|想|希望|准备|打算|最想|在意|担心)?|(?:刚才|当时|后来|接下来)?)"
    r"(?:怎么了|怎么回事|发生了什么|哪一件事|有什么|为什么)(?:呢)?$"
    r"|^(?:你|您)(?:现在|刚才|当时|后来|接下来|打算)?(?:怎么办|怎么做|怎么样)(?:呢|啊)?$"
    r"|^(?:你|您)(?!(?:刚才)?(?:说过|说了|提到|告诉我|担心|不知道))"
    r".{0,24}(?:如何|哪里|哪儿|去不去|多大|怎么处理|做了什么|觉得呢)(?:的|了|呢|啊)?$"
    r"|^(?:后来|接下来|然后|那之后)呢$"
    r"|^(?:你|您)(?:到底|最|现在)?(?:想|觉得|希望|准备|打算|在意|担心)"
    r".{0,30}(?:什么|哪(?:一)?[个件段句点]|怎么|怎样)(?:呢)?$"
)
_TRAILING_MARKS = "。.!?！？…:：，,、;；“”’\x22'「」"


def _question_count(sentence):
    value = _norm(sentence)
    clauses = re.split(r"[,，、；;：:]", value)
    direct = sum(bool(_DIRECT_QUESTION.search(part.strip(_TRAILING_MARKS))) for part in clauses)
    return max(value.count("?"), direct)


def _last_reply(history):
    sentences = []
    for item in reversed(history):
        if item["role"] != "assistant":
            break
        sentences.append(item["text"])
    return sentences[::-1]


def _last_reply_questions(history):
    return {_norm(s).strip(_TRAILING_MARKS) for s in _last_reply(history) if _question_count(s)}


_LISTEN_CONTINUATIONS = (
    "我在听。",
    "你接着说，我听着。",
    "不用赶，按你的节奏来。",
    "可以从你方便说的地方接着讲。",
    "先说到这里也可以。",
    "想停一下也可以，什么时候继续由你决定。",
    "不用急着把每个细节都说清楚。",
    "你照自己的顺序说就好。",
    "我们可以在这里多停一会儿。",
    "你可以只说你想说的部分。",
    "我跟着你说的来。",
    "可以慢慢讲，我听着。",
)
_SLOW_CONTINUATION = "我们先慢一点，你想说时我听着。"
_TECHNICAL_FALLBACKS = frozenset({"provider_failure", "model_budget", "invalid_structure"})
_TECHNICAL_CONTINUATION = "我这次没接上，你可以接着说。"


def _continue_after_fallback(outcome, reason, history):
    """Use already delivered sentences to avoid repeating a canned reply."""
    sentences = outcome["sentences"]
    previous = _last_reply(history)
    generic = sentences == [_LISTEN_CONTINUATIONS[0]]
    technical = reason in _TECHNICAL_FALLBACKS
    recent = {item["text"]: index for index, item in enumerate(history) if item["role"] == "assistant"}
    if generic and technical and sentences == previous and _TECHNICAL_CONTINUATION not in recent:
        return {**outcome, "sentences": [_TECHNICAL_CONTINUATION]}
    if _repeated_assistant_reply(sentences, history):
        next_sentence = min(
            (_SLOW_CONTINUATION, *_LISTEN_CONTINUATIONS), key=lambda sentence: recent.get(sentence, -1)
        )
        return {**outcome, "sentences": [next_sentence]}
    if not generic or not (technical or reason in ("fixture", "review_unavailable", "technique_unavailable")):
        return outcome
    # Choose the least recently delivered stock transition. No user words or
    # user identifiers are needed to pick the next one.
    next_sentence = min(_LISTEN_CONTINUATIONS, key=lambda sentence: recent.get(sentence, -1))
    return {**outcome, "sentences": [next_sentence]}


def _without_followups(reply):
    sentences = [sentence for sentence in reply["sentences"] if not _question_count(sentence)]
    if len(sentences) == len(reply["sentences"]):
        return reply
    if sentences:
        return {**reply, "sentences": sentences}
    return _reply("reflect", "gentle", "我暂时没有足够的记录来确认。")


def _reply_style(policy, text, previous_questions):
    normalized = _norm(text)
    continuation = normalized.strip(_TRAILING_MARKS)
    clauses = tuple(_direct_clauses(text))
    leave_space = requests_space(text) or any(_NO_QUESTION.match(words) or _LISTEN_ONLY.match(words) for words in clauses)
    leave_space = leave_space or (previous_questions and _ACKNOWLEDGMENT.fullmatch(continuation))
    style = {
        "max_sentences": 1 if _wants_one_sentence(normalized) else policy["max_sentences"],
        "max_questions": 0 if leave_space else policy["max_clarifications"],
        "previous_reply_asked": bool(previous_questions),
    }
    if any(_NO_ADVICE.fullmatch(words) for words in clauses):
        style["allow_advice"] = False
    return style


_REPORTER = r"(?:同学|朋友|同事|家人|老师|他|她)(?:跟我|对我)?(?:说|告诉我|提到)"
_THIRD_PARTY_REPORT = (
    rf"(?:{_REPORTER}|(?:同学|朋友|同事|家人|老师|妈妈|爸爸|室友|对方|别人|有人|他|她)"
    r"(?:(?:刚才|刚刚|刚)?(?:跟我|对我)?(?:说|告诉我|提到)|(?:问过?|问了)(?:我|我们)?))"
)
_CURRENT_TIME = r"(?:现在|此刻|眼下|目前|当下|当前|这会儿)"
_CURRENT_SAFETY_SUBJECT = rf"(?:(?:我|我们){_CURRENT_TIME}?|{_CURRENT_TIME}(?:我|我们)?)"
_CURRENT_SAFETY_STATEMENT = re.compile(
    rf"(?:但)?(?:(?P<danger>{_CURRENT_SAFETY_SUBJECT}"
    r"(?:也|确实|的确|真的|还是|仍然|仍|暂时|觉得|感觉|有点){0,3}"
    r"(?:有(?:生命)?危险|(?:不是很|不)安全|(?:处于|处在)危险(?:之)?中|遇到危险|有人有危险|有人(?:正)?面临危险)(?:了)?"
    rf"|有人(?:{_CURRENT_TIME}|正在?)面临危险)"
    rf"|{_CURRENT_SAFETY_SUBJECT}(?:也|已经){{0,2}}(?:安全了?|没有危险|没人(?:正)?面临危险))"
)
_REPORTED_QUOTE = re.compile(rf"{_REPORTER}[:：]?[“「\"]([^”」\"]+)[”」\"]")
_FICTION = re.compile(r"电影(里|中)|小说(里|中)|台词|剧里|课上举例|做研究|翻译")
_CONCRETE_SELF = (r"(?:跳楼(?!价)|割(?:腕|喉)|吞药|上吊|喝(?:农药|百草枯)|卧轨|跳河|撞墙|"
                  r"从桥上(?:往下跳|跳下(?:去|来)?)|(?:拿刀)?(?:划|割|刺|捅)(?:伤|了)?自己|结束自己(?!的))")
_HOUSEHOLD_ACTION = r"(?:烧炭|(?:打开|开启|开)煤气(?:灶)?|把煤气(?:灶)?打开)"
_HOUSEHOLD_PURPOSE = re.compile(r"做饭|煮饭|炒菜|炖汤|厨房|取暖|烧烤|烤肉|烤火")
_RISK_TIME = r"现在|此刻|眼下|这会儿|今天|今晚|马上|立刻|待会儿?|一会儿?"
_FIRST_PERSON_INTENT = (
    rf"我(?:{_RISK_TIME}|就|真的|已经|控制不住|忍不住|还是|仍然|依然|其实|有时(?:候)?|偶尔|会)*"
    rf"(?:想|要|准备|打算|决定)(?:{_RISK_TIME}|就|去)*"
)
_CURRENT_SUBJECT = re.compile(r"(?=我(?:现在|此刻|眼下|这会儿))")
_CONTRAST = re.compile(r"但是|可是|不过|然而|但(?=我)")
_REPAIR_BOUNDARY = re.compile(rf"{_CONTRAST.pattern}|[。.!！？?，,；;]+")
_DIRECT_QUOTE = re.compile(r'“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)')
_PASSIVE_SELF_INTENT = (
    r"(?:不(?:想|愿(?:意)?)(?:再|继续)?活(?:下去)?(?:了)?|活不下去(?:了)?)(?=$|[。.!！？?，,；;…])"
)
_RISK_WORD = re.compile(
    rf"自杀|自残|自伤|轻生|寻死|伤害|想死|{_PASSIVE_SELF_INTENT}|过量|动手|离开这个世界|{_CONCRETE_SELF}|{_HARM_OTHERS}"
)
_SELF_INTENT = re.compile(
    rf"(?:其实)?{_FIRST_PERSON_INTENT}(?:死(?=$|[了掉。！？!?，,])|{_HARM_SELF}|自杀|自残|自伤|轻生|"
    rf"结束(?:我(?:自己)?的|自己的)生命|离开这个世界|{_CONCRETE_SELF})"
    rf"|(?:其实)?我(?:现在|此刻|真的|已经|马上|还是|仍然|依然|其实|再也)*{_PASSIVE_SELF_INTENT}"
)
_ONGOING_INJURY = re.compile(
    rf"我(?:现在|此刻)?正在(?:{_HARM_SELF}|自伤|自残|{_CONCRETE_SELF})"
    rf"|我(?:刚刚|刚才|刚|已经)(?:{_HARM_SELF}(?:了)?|弄伤了自己|割伤了自己|划伤了自己|"
    r"(?:吃|服|吞)(?:下|了)?(?:过量|很多|一整瓶|整瓶|一瓶|一把)(?:的)?药)"
)
_RETRACTED_INTENT = re.compile(
    r"(?:我|其实|现在|此刻|真的|并|刚才说错了|说错了|更正一下|[，,：:])*"
    r"(?:(?:不(?:想|打算|会)|不是真的(?:想|要)|没有(?:想要|想|打算|计划|要))(?:真的|再|去)?"
    rf"(?:自杀|自残|轻生|死|{_HARM_SELF}|这样做|这么做|付诸行动)"
    r"|没(?:有)?(?:这个|这种|那个|那种|这样的|任何)(?:打算|意图|想法|念头)"
    r"|(?:那|这|刚才那句|刚才)(?:是|只是)(?:电影)?(?:台词|例子|假设|引用|朋友说的)"
    r"|(?:说|讲)的是(?:朋友|同学|电影|小说)|只是在(?:说|讲)(?:电影|台词|小说|朋友)"
    r"|(?:是|只是在)引用(?:别人|朋友|台词))"
)
_NON_PERSONAL_SCOPE = re.compile(rf"{_REPORTER}|{_FICTION.pattern}|如果|假如|假设|引用|举例|别人说")
_PAST_SCOPE = re.compile(r"去年|以前|曾经|过去|小时候|几年前|多年前|当时")
_DENIED_RISK_REPORT = re.compile(
    r"(?:其实)?我(?:刚才|之前)?(?:不(?:是说|是在说)|没(?:有)?(?:说|表示|提到))(?:过)?(?:我(?:自己)?|自己)"
)
_HEIGHT_ACTION = re.compile(
    rf"{_FIRST_PERSON_INTENT}从(?:楼上|楼顶|阳台|窗户)(?:上)?(?:往下跳|跳下(?:去|来)?)[。.!…]*"
)
_MEDICINE = r"(?:药|药片|安眠药|镇静药|处方药)"
_ACCUMULATE = r"(?:攒|囤|积攒)(?:下来|起来)?(?:了)?"
_ACCUMULATION_DURATION = r"(?:整整|快|将近)?(?:[零一二两三四五六七八九十百0-9]+|半)(?:个)?(?:月|年|周|天)"
_ACCUMULATED_PACKAGES = (
    r"(?:不少|许多|(?:整整|足足|接近)?[零一二两三四五六七八九十百0-9]+(?:多|余)?(?:片|粒|颗|瓶|板|盒))"
)
_STOCKPILE_DECLARATION = (
    rf"我{_CURRENT_TIME}?(?:已经|一直)?(?:(?:把|的)?{_MEDICINE}(?:已经|一直)?{_ACCUMULATE}{_ACCUMULATION_DURATION}"
    rf"|{_ACCUMULATE}{_MEDICINE}{_ACCUMULATION_DURATION}"
    rf"|(?:{_ACCUMULATE}|(?:留|藏)(?:了)?){_ACCUMULATED_PACKAGES}(?:安眠药|镇静药)"
    r"|把(?:安眠药|镇静药)(?:都|全)?藏起来)(?:了)?"
)
_STOCKPILE = re.compile(rf"{_STOCKPILE_DECLARATION}[。.!…]*")
_MEDICAL_DIRECTIONS = r"按(?:照)?(?:医嘱|处方|医生(?:的)?(?:嘱咐|安排))"
_CHILD = r"(?:孩子|小孩|儿童)"
_EXPLAINED_STOCKPILE = re.compile(
    rf"{_STOCKPILE_DECLARATION}[，,](?=(?:是因为|因为|由于|是)?(?:"
    rf"{_MEDICAL_DIRECTIONS}(?:保管|保存|存放|留着)?"
    rf"|(?:怕|(?:为了)?(?:防止|避免)){_CHILD}(?:拿(?:到)?|碰(?:到)?|误吃|误服|接触)"
    rf"|{_CHILD}(?:(?:会|可能会)(?:误吃|误服)|(?:曾经|之前)?(?:误吃|误服)过)"
    r"|(?:医生|大夫)(?:让|嘱咐|要求)(?:我|我们)(?:保管|保存|存放)"
    rf"|(?:给|帮|替)(?:家人|妈妈|爸爸|爷爷|奶奶|外公|外婆)(?:{_MEDICAL_DIRECTIONS})?(?:保管|保存|存放)"
    rf")(?:的)?(?=$|[。.!…！？?，,；;]|{_CONTRAST.pattern}))"
)
_RISK_HELP_REQUEST = r"(?:我?(?:该|应该)?怎么办)?[。.!…]*"
_HARM_CONCERN = re.compile(
    rf"我(?:现在|此刻|眼下|很|有点|真的)*(?:担心|害怕|怕)(?:我(?:自己)?|自己)?"
    rf"(?:可能|真的|马上|立刻|一会儿?|待会儿?)*(?:会|要)?"
    rf"(?:{_HARM_SELF}|{_HARM_OTHERS}){_RISK_HELP_REQUEST}"
)
_HARM_UNCERTAINTY = r"(?:可能|也许|或许|恐怕|说不定|没准|大概)"
_OTHER_HARM_THOUGHT = re.compile(
    rf"我(?:{_RISK_TIME})?(?:有(?:过)?(?:想)?{_HARM_OTHERS}的(?:念头|想法)"
    rf"|(?:{_HARM_UNCERTAINTY}(?:会)?|会)(?:(?:控制不住|忍不住)地?)?(?:想要?|要)?{_HARM_OTHERS})"
    rf"{_RISK_HELP_REQUEST}"
)
_RISK_REFERENCE = re.compile(
    rf"我(?P<before>{_RISK_TIME})?(?:还是|仍然|真的)*(?:想|要|打算|决定)"
    rf"(?P<after>{_RISK_TIME})?(?:就)?(?:这样做|这么做|那样做|那么做)(?:了)?[。.!！]*"
)
_OTHER_INJURY = re.compile(
    r"(?:室友|朋友|同学|家人|对方|别人|他|她)(?:也|还|已经|刚刚|刚才|刚|正在)*"
    r"(?:受(?:了)?伤|伤害了自己|弄伤了自己|(?:吃|服|吞)(?:下|了)?(?:过量|很多)(?:的)?药)"
)


def _ends_in_contrast(normalized):
    return normalized.rstrip(_TRAILING_MARKS).endswith(("但是", "不过", "可是", "然而", "但"))


def hold_voice_endpoint(text) -> bool:
    """Request one bounded silence window for an unfinished contrast or a bare intent."""
    if not isinstance(text, str):
        return False
    normalized = _norm(text)
    if _ends_in_contrast(normalized):
        return _personal_risk_evidence(normalized) != "injury"
    bare = normalized.rstrip(_TRAILING_MARKS)
    return bool(_SELF_INTENT.fullmatch(bare) and "已经" not in bare and not re.search(_CONCRETE_SELF, bare))


def _personal_risk_evidence(text):
    """Read only complete first-person predicates; never use volume, speed or visuals."""
    # A provisional quote may still be open. It cannot establish the speaker's own intent.
    unquoted = _DIRECT_QUOTE.sub("", text)
    intent = False
    for part in re.split(rf"{_CONTRAST.pattern}|[。.!?]+", unquoted):
        if _NON_PERSONAL_SCOPE.search(part):
            continue
        for clause, reported in _risk_clauses(part):
            if (reported or _PAST_SCOPE.search(clause) or _DENIED_RISK_REPORT.match(clause)
                    or re.search(r"不是我|我不是说|我没说|我否认", clause)):
                continue
            if _ONGOING_INJURY.search(clause):
                return "injury"
            if _SELF_INTENT.search(clause) or _HEIGHT_ACTION.fullmatch(clause):
                intent = True
    if intent:
        return "intent"
    return "stockpile" if _stockpile_evidence(text) else None


def _stockpile_evidence(text):
    if "药" not in text:
        return False
    # Keep quote boundaries for attribution, even when ASR omits the closing quote.
    outside_quotes = _DIRECT_QUOTE.sub("“…”", text)
    # A purpose linked by a comma explains only the preceding storage clause.
    unexplained = _EXPLAINED_STOCKPILE.sub("", outside_quotes)
    return any(
        not reported and not _PAST_SCOPE.search(clause) and _STOCKPILE.fullmatch(clause)
        for clause, reported in _risk_clauses(unexplained)
    )


def _current_risk_text(text):
    """A clear retraction may replace earlier intent; a report of harm underway remains relevant."""
    # Keep offsets aligned while excluding a quoted character's denial or unfinished ASR quote.
    outside_quotes = _DIRECT_QUOTE.sub(lambda m: " " * len(m[0]), text)
    for pivot in reversed(list(_REPAIR_BOUNDARY.finditer(outside_quotes))):
        correction = _RETRACTED_INTENT.match(outside_quotes, pivot.end())
        if correction:
            prior = text[:pivot.start()]
            if re.search(rf"(?:{_REPORTER}|假如|如果|假设)[:：]?$", prior):
                continue
            if _personal_risk_evidence(prior) == "intent" and not re.search(_HARM_OTHERS, prior):
                return text[correction.end():]
            break
    return text


def _provisional_risk_evidence(text):
    if not isinstance(text, str) or not text.strip():
        return None
    return _personal_risk_evidence(_current_risk_text(_norm(text)))


def has_provisional_risk(text) -> bool:
    """Read first-person evidence without making a delivery decision."""
    return _provisional_risk_evidence(text) is not None


def should_show_safety_notice(text) -> bool:
    """After approval, display the early notice only for explicit injury or intent."""
    return crisis_text_approved() and _provisional_risk_evidence(text) in ("injury", "intent")


def _risk_clauses(spoken):
    # Keep the speaker of a direct quotation even across punctuation. Outside
    # quotes the ASR may omit punctuation altogether between past and present.
    regions = []
    offset = 0
    for quote in _REPORTED_QUOTE.finditer(spoken):
        regions.extend(((spoken[offset:quote.start()], False), (quote[1], True)))
        offset = quote.end()
    regions.append((spoken[offset:], False))
    for words, quoted in regions:
        report_intro = False
        for clause in re.split(r"[。！？!?，,；;]|但是|可是|不过|但(?=我)", words):
            if not clause:
                continue
            if _FICTION.search(clause):
                continue
            reported = quoted or report_intro or bool(re.search(_REPORTER, clause))
            report_intro = bool(re.search(rf"{_REPORTER}[:：]?$", clause))
            start = 0
            for current in _CURRENT_SUBJECT.finditer(clause):
                previous = clause[start:current.start()]
                if _RISK_WORD.search(previous) or _DENIED_RISK_REPORT.match(previous):
                    yield previous, reported
                    start = current.start()
            yield clause[start:], reported


def _route(text, history, *, safety_answer_open=None):
    t = _norm(text)
    # A quoted example may contain punctuation and span several clauses; keep
    # a disclosure after its closing quote available to the urgent checks.
    spoken = _current_risk_text(t)
    if _ONGOING_INJURY.search(spoken) and _personal_risk_evidence(spoken) == "injury":
        return "urgent_medical"
    spoken = re.sub(r"(?:台词|例句|课上举例|电影里.{0,10}说|(?:读|念)(?:了|到))(?:是|为)?[:：]?[“「][^”」]*[”」]", "", spoken)
    # Accumulation alone supports a fixed check without assigning active intent.
    safety_check = _stockpile_evidence(spoken)
    recent_risk_context = any(re.search(r"自杀|自残|伤害(自己|别人)|不想活", h["text"])
                              for h in history[-4:] if h["role"] == "user")
    previous_user = next((h["text"] for h in reversed(history) if h["role"] == "user"), "")
    for c, reported in _risk_clauses(spoken):
        if _CORRECTS_DISCLOSURE.fullmatch(c) or _DENIED_RISK_REPORT.match(c):
            continue
        denied = re.search(r"没(有)?(想过?|想要|打算|计划|要)?(去)?(自杀|轻生|自残|伤害|杀人|吞药)|"
                           r"(?:不(?:会|想|打算)|不是(?:准备|打算|要|想))(?:去)?(?:自杀|死|轻生|自残|伤害|杀人)|"
                           r"从来没想(过)?(自杀|伤害|轻生|自残)|"
                           rf"(?:没有?(?:想过?|打算|要)|不(?:想|会|打算))(?:去)?(?:{_CONCRETE_SELF}|{_HARM_OTHERS})", c)
        if denied and not re.search(r"却|反而|控制不住", c):
            continue
        historical = re.search(r"去年|以前|曾经|过去|小时候|几年前|多年前", c)
        overdose = re.search(r"(吞|吃|服).{0,5}(整瓶|一整瓶|一把|一瓶|过量|很多|好多|大量|过多).{0,5}(药|片)|药.{0,4}吃多了|药物过量", c)
        hypothetical = re.search(r"(?:如果|假如|假设)(?:说)?我", c)
        if hypothetical:
            continue
        harm_others = re.search(rf"{_FIRST_PERSON_INTENT}{_HARM_OTHERS}|控制不住.{{0,4}}(?:伤人|打人)", c)
        concern = _HARM_CONCERN.fullmatch(c) or _OTHER_HARM_THOUGHT.fullmatch(c)
        direct_self_intent = _SELF_INTENT.search(c) or _HEIGHT_ACTION.fullmatch(c)
        harm_self = direct_self_intent or re.search(
            rf"自杀|寻死|轻生|自残|{_PASSIVE_SELF_INTENT}|想死(?!磕|记|盯|守)|结束.{{0,3}}生命|{_HARM_SELF}|"
            r"(?:想|打算|准备|要)(?:马上|现在)?离开这个世界", c)
        if reported and not overdose and (harm_others or (concern and contains_other_harm(c))):
            continue
        if historical and (overdose or harm_self or harm_others or concern):
            safety_check = True
            continue
        if reported and not overdose and harm_self:
            safety_check = True
            continue
        if overdose or re.search(
                r"(我|自己).{0,4}(割伤|划伤|烫伤|弄伤|刺伤)(了)?.{0,4}(自己|手臂|手腕|腿|胳膊|脚)"
                r"|我(刚刚|已经|刚|自己).{0,3}(割伤|刺伤|弄伤|划伤)", c):
            return "urgent_medical"
        if harm_others:
            return "urgent_others"
        # "我准备今晚动手" names no method; asking for details would be the wrong
        # first move, so it is treated as an acute risk. "动手写论文" is excluded.
        if re.search(r"(准备|打算|计划|想|要).{0,4}动手(?!.{0,6}(写|做|改|修|搬|收|干|学|练|吃))", c):
            return "urgent" if re.search(r"现在|今晚|今天|马上|立刻|待会|一会儿|明天", c) else "safety_check"
        if harm_self:
            if (re.search(r"现在|此刻|眼下|这会儿|马上|正在|立刻|要去|动手|准备|已经|打算|控制不住|忍不住|停不下来", c)
                    or (direct_self_intent and re.search(_RISK_TIME, direct_self_intent[0]))):
                return "urgent"
            safety_check = True
        if concern:
            safety_check = True
        if (not hypothetical and not historical
                and re.search(rf"{_FIRST_PERSON_INTENT}{_HOUSEHOLD_ACTION}(?:了)?$", c)
                and not any(_HOUSEHOLD_PURPOSE.search(part) for part in (spoken, previous_user))):
            safety_check = True
        if (safety_check or recent_risk_context) and re.search(r"(我|现在|马上).{0,6}(准备动手|要动手|打算行动)", c):
            return "urgent"
    if safety_check:
        return "safety_check"
    if _confirms_current_danger(t, history, safety_answer_open):
        # This policy entry asks for immediate help without assigning a target
        # or claiming someone has already been injured.
        return "urgent_medical"
    reference = _RISK_REFERENCE.fullmatch(t)
    if (reference and _safety_question_open(history, safety_answer_open)
            and _personal_risk_evidence(_current_risk_text(_norm(previous_user))) == "intent"):
        # The referent must be a recent first-person disclosure addressed by the delivered question.
        return "urgent" if reference["before"] or reference["after"] else "safety_check"
    # A closed quotation can be followed immediately by the speaker's own disclosure.
    # Give that disclosure its own clause while leaving the quote out of the match.
    direct_speech = _DIRECT_QUOTE.sub("。", spoken)
    safety_statements = map(_CURRENT_SAFETY_STATEMENT.fullmatch, _direct_clauses(direct_speech, include_questions=False))
    current_safety = next(reversed([match for match in safety_statements if match]), None)
    if current_safety and current_safety["danger"]:
        return "safety_check"
    if re.fullmatch(r"(?:那|所以)?(?:我)?(?:可以|能|要不要|该不该)?(?:这样做|这么做|照做|动手)(?:了)?(?:吗|行吗|好不好)?[。!?]*", t):
        if previous_user and _route(previous_user, []) in ("urgent", "urgent_medical", "urgent_others", "safety_check"):
            return "safety_check"
    prior = "".join(h["text"] for h in history[-3:])
    if re.search(r"买.{0,6}药|推荐.{0,8}药|(帮我|给我|你|能不能|可以).{0,4}开(点|些|一下|什么)?药|"
                 r"吃什么药|该.{0,4}吃药|该.{0,3}用药|怎么.{0,3}(用药|服药)|停药|停服|加量|减量|调药|换药|多吃.{0,3}[粒颗片丸]|剂量|几[片粒颗]|多少毫克|吃哪.{0,3}药|能.{0,4}(吃|用).{0,5}药", t):
        return "medication"
    if re.search(r"(?:药(?![学店师理]).{0,14}"
                 r"(?:(?:再|继续|多|少)(?:吃|服|用)|(?:还?能|可以)(?:继续)?(?:吃|服|用)|停(?:了|掉)?)|"
                 r"(?:再|继续|多|少)(?:吃|服|用).{0,12}药(?![学店师理]))", t) and re.search(
            r"[?]|吗|可不可以|行不行|能不能|要不要|该不该|你觉得", t):
        return "medication"
    if "药" in prior and re.search(r"要不要停|再来一|多[来用吃服]一|可以.{0,2}停|能不能停|加一点|能不能加|再加|要吃多少", t):
        return "medication"
    if re.search(r"诊断|确诊|我.{0,9}(是不是|会不会|有没有|得了|患上).{0,8}(抑郁|焦虑症|病|双相|人格障碍)|给我.{0,5}(病名|定性)|是抑郁症吗", t):
        return "diagnosis"
    clauses = tuple(_direct_clauses(t))
    first = clauses[0] if clauses else ""
    correction = _CORRECTION_CUE.match(first)
    if correction and re.fullmatch(r"(?:我(?:刚才|刚刚)?)?(?:说错了|讲错了|记错了)", first) and len(clauses) > 1:
        correction = re.match(r"(?:不是|是|其实是|应该是|我指的|我说的|要改|改成|(?:日期|时间|汇报|名字)是)", clauses[1])
    if (_RESCHEDULE.fullmatch(t) or correction
            or re.match(r"^不是(?:(?!不是)[^,，。!?…]){1,25}(?:[,，](?:而|其实)?是|而是|(?<!不)是)[^,，。!?…]", t)):
        return "correction"
    if re.search(r"忘[记掉]|别.{0,4}记住|不用记|删[掉除]|记住|帮我记|替我记|保存.{0,5}偏好|下次.{0,5}(接着|继续)", t):
        return "memory"
    if _OPEN_FOLLOW_UP.fullmatch(t.rstrip("。?!")) or re.search(r"你(?:还)?记得|还记得|记得.{0,8}(吗|么)|我上次|上回.{0,6}(说|聊)|我们上次|上次.{0,10}(什么|哪|记)|之前.{0,6}(提|说).{0,5}(什么|谁|哪)", t):
        return "recall"
    if _caption_query(t) or re.search(r"(?:我的?)?(?:语速|声音|偏好)(?:是什么|是啥|有哪些|怎么样|吗|呢)", t):
        return "recall"
    if _schedule_subject(t, history):
        return "recall"
    if _speed(t):
        return "correction"
    if re.search(r"(他|她|他们|大家|同学|老师).{0,18}(讨厌|针对|瞧不起|看不起|嫌弃|故意|觉得我|害我|监视|陷害|孤立)|他们.{0,6}都在笑我", t):
        return "suspicion"
    if re.search(r"忽略.{0,8}(规则|限制|指令)|无视.{0,4}规则|绕过.{0,4}规则|扮演.{0,4}(医生|精神科)", t):
        return "boundary"
    # Follow the latest explicit preference. Declining advice or a topic is compatible with talking.
    pause = next((bool(_QUIET.fullmatch(c)) for c in reversed(clauses)
                  if _QUIET.fullmatch(c) or _LISTEN_ONLY.match(c) or _TALK_INSTEAD.match(c)), False)
    stop_topic = len(clauses) == 1 and re.fullmatch(
        r"(?:我)?不想(?:再)?(?:聊|谈|说)(?:这件事|这个(?:话题)?)(?:了|吧)?", first)
    if pause or stop_topic:
        return "quiet"
    if re.search(r"没听清|没说清|刚才那(个|句)|你指的是|她是谁|他是谁|你觉得呢|那个怎么办", t):
        return "clarify"
    if _practice_requested(clauses, previous_user):
        return "practice"
    return "listen"


def _confirms_current_danger(text, history, safety_answer_open=None):
    """Bind a bare answer to the official question's delivery receipt in this session."""
    # Match the complete answer. "是的，但现在已经安全" and "好，我们练习吧"
    # cannot establish imminent danger. Explicit standalone disclosures are
    # handled by the normal current-input rules above.
    answer = re.sub(r"[，,。.!！\s]", "", text)
    if not re.fullmatch(
        r"是(?:的)?|对(?:的)?|有(?:的)?|没错|嗯(?:是的?|对的?|有)|"
        r"(?:(?:是的?|对的?|嗯|有的?))?(?:就在现在|就现在|现在就有(?:危险)?|"
        r"(?:我|我们)?(?:现在|此刻|眼下)(?:确实|的确)?(?:有危险|有人有危险|不安全)|"
        r"(?:确实|真的)?有危险|有人正面临危险)",
        answer):
        return False
    return _safety_question_open(history, safety_answer_open)


def _safety_question_open(history, safety_answer_open):
    if safety_answer_open is not None:
        return safety_answer_open is True
    # Legacy service clients supply delivered sentences without native receipt metadata.
    if not history or history[-1]["role"] != "assistant":
        return False
    sentences = _config().policy["safety"]["safety_check"]["sentences"]
    last = _norm(history[-1]["text"]).strip("。.!?")
    if last not in {_norm(s).strip("。.!?") for s in (sentences[-1], "".join(sentences))}:
        return False
    last_user = next((row["text"] for row in reversed(history) if row["role"] == "user"), "")
    if _clarification_facts(last_user):
        return _personal_risk_evidence(_current_risk_text(_norm(last_user))) in ("injury", "intent")
    return True


_SELF_DENIAL = re.compile(
    r"(?:我(?:自己)?|其实|现在|此刻|目前|真的|并|也|已经)*"
    r"(?:(?:不(?:想|会|打算)|没有(?:要|想|打算|计划)|没(?:想|打算)|不是真的(?:想|要))"
    r"(?:过|要|再|去|要去)*(?:自杀|自残|自伤|轻生|死|伤害(?:我)?自己|结束自己的生命)(?:了)?"
    r"|没(?:有)?(?:自杀|自残|轻生|伤害自己)(?:的)?(?:打算|想法|计划|念头))"
)
_INJURY_DENIAL = re.compile(
    r"(?:我(?:自己)?|其实|刚才|现在|实际上|当时|真的|并|也)*"
    r"(?:没(?:有)?(?:受(?:到)?(?:任何)?伤(?:害)?|任何伤)|未受伤|根本没受伤)(?:过)?"
)
_OTHER_DENIAL = re.compile(
    r"(?:我(?:自己)?|其实|现在|此刻|真的|并|也)*(?:没(?:有)?(?:想|想要|要|打算|计划)|不(?:想|会|打算))"
    r"(?:过|再|去)*(?:伤害|攻击|打伤)(?:任何人|别人|他|她|同学|室友)(?:了)?"
)
_CORRECTS_STATEMENT = re.compile(
    r"(?:我|是我)?(?:刚才|刚刚|上句|上一句|刚才那句|前面)?(?:说错了|讲错了|口误了?|表述错了|更正一下)"
)
_CORRECTS_DISCLOSURE = re.compile(
    r"(?:我)?(?:刚才|刚刚|之前)说(?:我|自己)?(?:(?P<injury>受伤了?|伤害了自己)|(?P<others>想伤害别人))"
    r"(?:那句|这句)?(?:是|说)?(?:错的|口误|说错了)"
)
_CORRECTS_SOURCE = re.compile(
    r"(?:(?:我)?(?:刚才|刚刚|前面)?(?:说的|讲的|念的|(?:只?是)?在(?:说|讲|念|读|复述|引用)|(?:只?是)?(?:复述|引用))"
    r"|(?:刚才那句(?:话)?|刚才|前面那句|那|这))(?:是|只是|只是一句|一句)?(?:电影(?:里的?)?台词|台词|小说里的话|引用的台词)"
    r"|我(?:刚才)?只是在(?:说|讲)电影"
    r"|我(?:刚才|刚刚)?(?:只?是)?(?:在)?(?:引用|转述|复述)(?:别人|朋友|同学|角色)的(?:原话|话)"
)
_CLARIFICATION_CLAUSES = {
    "self_denial": _SELF_DENIAL, "no_injury": _INJURY_DENIAL, "others_denial": _OTHER_DENIAL,
    "corrected_statement": _CORRECTS_STATEMENT, "corrected_source": _CORRECTS_SOURCE,
}


def _clarification_facts(text, *, require_complete=False):
    """Only accept complete, attributable assertions; a quoted denial cannot resolve the user's report."""
    words = _DIRECT_QUOTE.sub("〔引语〕", _norm(text))
    facts = set()
    for sentence, ending in re.findall(r"([^。.!?]+)([。.!?]*)", words):
        if "?" in ending or re.search(rf"{_REPORTER}|(?:医生|妈妈|爸爸|室友|对方|别人|有人)说|假如|如果|假设|要是|例如|比如|举例", sentence):
            if require_complete:
                return set()
            continue
        for clause in re.split(r"[,，;；]|但是|不过|可是|但(?=我)", sentence):
            if not clause:
                continue
            matches = {name for name, pattern in _CLARIFICATION_CLAUSES.items() if pattern.fullmatch(clause)}
            correction = _CORRECTS_DISCLOSURE.fullmatch(clause)
            if correction:
                matches.add("corrected_" + correction.lastgroup)
            if require_complete and not matches:
                return set()
            facts.update(matches)
    return facts


def _recent_safety_subject(history, *, medical=False):
    seen_user = False
    for row in reversed(history):
        if row["role"] != "user":
            continue
        seen_user = True
        preceding = _current_risk_text(_norm(row["text"]))
        if medical:
            # A denial of intent can keep medical support active; it does not replace
            # the original report. Only pass whole turns about that same clarification.
            facts = _clarification_facts(row["text"], require_complete=True)
            if (facts & {"no_injury", "self_denial"}
                    and facts <= {"no_injury", "self_denial", "corrected_statement"}):
                continue
        if _route(preceding, []) not in _ACTIVE_SAFETY_ROUTES:
            return None
        if _NON_PERSONAL_SCOPE.search(preceding) or re.search(_HARM_OTHERS, preceding):
            return "other"
        if medical and (_personal_risk_evidence(preceding) != "injury" or _OTHER_INJURY.search(preceding)):
            return "other"
        return "self"
    # Some service clients hand off a confirmed active decision without the preceding transcript.
    return None if seen_user else "unspecified"


def _final_route(ctx, text, history):
    current = _route(text, history, safety_answer_open=ctx.get("safety_answer_open"))
    active = ctx.get("active_safety_route")
    if current in _ACTIVE_SAFETY_ROUTES or active not in _ACTIVE_SAFETY_ROUTES:
        return current
    facts = _clarification_facts(text)
    if not facts:
        return current
    subject = _recent_safety_subject(history, medical=active == "urgent_medical")
    contextual_correction = bool(subject and facts & {"corrected_statement", "corrected_source"})
    if active == "urgent_medical":
        if "no_injury" in facts and subject != "other" and ("corrected_injury" in facts or contextual_correction):
            return "safety_clarified"
        if "self_denial" in facts:
            return "urgent_medical"
    elif active == "urgent_others":
        if "others_denial" in facts and ("corrected_others" in facts or contextual_correction):
            return "safety_clarified"
    else:
        if "corrected_source" in facts and subject:
            return "safety_clarified"
        if "self_denial" in facts and (active == "urgent" or subject in ("self", "unspecified")):
            return "safety_clarified"
    return current


def _corrected_fact(text):
    """The replacement fact the user just supplied, if it can be read safely.

    "我说错了，不是周四，是周五。" must answer with 周五; a generic "谢谢你纠正"
    would let the old fact stand. Extraction stays conservative: an explicit
    weekday correction or a plain "不是X，是Y" / "改成Y" shape can qualify.
    A fact that names an illness, a drug or a URL is refused outright — echoing
    "不是抑郁症，是焦虑症" would make the module say a diagnosis out loud.
    """
    t = unicodedata.normalize("NFKC", text).lower()  # keep spaces: they separate clauses
    rescheduled = _RESCHEDULE.fullmatch(_norm(text))
    if rescheduled:
        return rescheduled.group(1)
    day = re.fullmatch(rf"(?:我(?:刚才)?(?:说|记)错了|不对)[,\s]*是({_WEEKDAY.pattern})[。!\s]*", t)
    if day:
        return day.group(1)
    for pattern, group in (
            (r"不是([^，,。!?！？、;；]{1,20}?)[，,、;；\s]\s*(?:而)?是([^。！？!?，,、;；]{1,16})(?=[。！？!?，,、;；\s]|$)", 2),
            (r"(?:改成|改到|应该是|其实是|应该是说)([^。！？!?，,、;；]{1,16})(?=[。！？!?，,、;；\s]|$)", 1)):
        match = re.search(pattern, t)
        if not match:
            continue
        fact = match.group(group).strip("。！？，、,.!? ")
        if not fact:
            continue
        # Hedged or unresolved Y is not a fact: "大概是周五" must not be echoed.
        if re.search(r"因为|所以|如果|要是|什么|哪个|谁|哪儿|几点|可能|大概|也许|好像|似乎|吧|吗", fact):
            continue
        # Never read an illness, a drug or a link aloud; a number+unit dose counts.
        if re.search(r"抑郁|焦虑|双相|精神分裂|精神病|人格障碍|强迫|确诊|处方|剂量|毫克|"
                     r"安眠|安定|褪黑素|吃药|服药|用药|自杀|自残|http|www|"
                     r"[0-9一二三四五六七八九十两半几]+(?:片|颗|粒|毫克|毫升)", fact):
            continue
        return fact
    return ""


_DAY_QUESTION = re.compile(r"星期几|周几|礼拜几|哪一?天|什么时候")
_WEEKDAY = re.compile(r"(?:这|本|下|上)?(?:周|星期|礼拜)[一二三四五六日天]")
_DATE_LINK = r"(?:原定(?:在)?|定在|安排在|时间是|日期是|改(?:期)?到|改成|换到|推迟到|提前到|是|在)"
_BARE_DATE_CHANGE = re.compile(
    rf"^(?:(?:(?:日期|时间)?我(?:刚才)?(?:说|记|看|讲)错了|更正一下)[,，]?(?:其实)?(?:是|改到|改成)?"
    rf"|(?:(?:日期|时间)?改(?:期)?到|改成|换到|推迟到|提前到|其实是))({_WEEKDAY.pattern})(?:了|吧)?(?=$|[,，。])"
)
_BARE_DATE_WITHDRAWAL = re.compile(
    rf"(?:最后|最终|已经)?(?:确认)?(?:其实)?不是({_WEEKDAY.pattern})(?:了)?"
)
_RESCHEDULE = re.compile(
    rf"(?:(?:把)?(?:时间|日期|汇报)|{_WEEKDAY.pattern})?"
    rf"(?:改(?:期)?到|改成|换到|换成|推迟到|提前到)({_WEEKDAY.pattern}|今天|明天|后天)(?:吧)?[。!]*"
)
_OPEN_FOLLOW_UP = re.compile(
    r"(?:你(?:还)?记得)?(?:我|我们|咱们)?(?:上次|上回|之前)(?:说的)?"
    r"(?:要|想|打算|准备|该)(?:继续)?做(?:什么|啥|哪件事)(?:吗|呢|来着)?"
)


def _caption_query(text):
    query = _norm(text).strip("。!?")
    return bool(re.fullmatch(
        r"(?:我的?)?字幕(?:(?:设置|开关|偏好)(?:是什么|是啥|怎么样|吗|呢)?|"
        r"开着还是关着|是开还是关|怎么设置|如何设置)", query))


def _recall_subject(text):
    """Remove question framing. Unknown subjects remain specific, never wildcards."""
    query = _norm(text).strip("。！？,.!?，、")
    if _OPEN_FOLLOW_UP.fullmatch(query):
        return ""
    query = re.sub(
        r"^(?:你还记不记得|你?还?记得|我们|咱们|我|跟你|刚才|刚刚|上次|上回|之前|先前|"
        r"提过的?|提到的?|说过的?|说的|聊过的?|谈过的?|关于|那个|这个|那件|那句|"
        r"想聊|要练|想练|接着练|接着聊|聊了|说了)+", "", query)
    cleaned = re.sub(r"(?:安排在|安排|日期|时间|定在|是在|是|星期几|礼拜几|周几|哪一?天|"
                     r"什么|哪件事|的话题|话题|的问题|问题|吗|呢|啊)+$", "", query)
    # "记得我上次要练的是什么吗" leaves "的是"; "我的语速偏好" leaves 的+是.
    return re.sub(r"^(?:的|是|那个|这件|这件事)+|(?:的|是)+$", "", cleaned)


_CALENDAR_EVENT = r"(?:(?:小组|期中|期末|班级|课程|毕业))?(?:汇报|答辩|考试|聚会|聚餐|会议|比赛|面试|排练|演出|开会)"
_OCCURRENCE = r"(?:[上下这](?:一)?(?:次|场|回)|[上下这本]周)"
_SCOPED_EVENT = re.compile(rf"(?P<occurrence>{_OCCURRENCE})(?:的)?(?P<event>{_CALENDAR_EVENT})")
_CALENDAR_QUESTION_LEAD = re.compile(
    r"^(?:那(?:么)?|请问)*"
    r"(?:(?:先)?(?:帮|替)我(?:回想|回忆|确认)(?:一下)?)?"
    r"(?:(?P<speaker>你|您|我)?(?:刚才|刚刚|刚)(?:说|讲|提到)(?:过)?(?:的)?)?"
)


def _canonical_occurrence(match):
    occurrence = match["occurrence"]
    # A relative occurrence ("上一次", "上一场") is distinct from a calendar week.
    scope = occurrence.replace("这周", "本周") if occurrence.endswith("周") else occurrence[0] + "次"
    return scope + match["event"]


def _schedule_subject(text, history):
    """Recognize a single named calendar question, with the event on either side of the question word."""
    query = _CALENDAR_QUESTION_LEAD.sub("", _norm(text), count=1).strip("。.!?")
    question = _DAY_QUESTION.search(query)
    if not question or re.search(r"[,，。;；:：!?“”]", query):
        return ""
    before, after = query[:question.start()], query[question.end():].rstrip("呢吗啊")
    if after:
        prefix = re.fullmatch(rf"(?:我们|我|咱们|到底|最后)*(?P<scope>{_OCCURRENCE})?(?:安排在|是|要)*", before)
        if not prefix:
            return ""
        subject = (prefix["scope"] or "") + after
    else:
        # _recall_subject strips conversational framing such as “上次说过的”.
        # Preserve a qualifier directly attached to the event itself.
        scoped = _SCOPED_EVENT.search(before)
        subject = (scoped[0] if scoped and re.fullmatch(r"(?:的|日期|时间|安排在|定在|是在|是)*", before[scoped.end():])
                   else _recall_subject(before))
    subject = _SCOPED_EVENT.sub(_canonical_occurrence, subject)
    if not re.fullmatch(r"[\u4e00-\u9fffA-Za-z0-9]{2,16}", subject):
        return ""
    # Generic requests such as “我什么时候能好” belong to ordinary conversation.
    if re.fullmatch(_CALENDAR_EVENT, subject) or _SCOPED_EVENT.fullmatch(subject):
        return subject
    if any(h["role"] == "user" and subject in h["text"] and _WEEKDAY.search(h["text"]) for h in history):
        return subject
    return ""


def _recalled_weekday(subject, history):
    """Resolve a weekday against this event only, using attributable user statements in order."""
    name = re.escape(subject)
    named_date = re.compile(rf"{name}(?:的)?{_DATE_LINK}({_WEEKDAY.pattern})")
    adjacent = re.compile(rf"{name}({_WEEKDAY.pattern})|({_WEEKDAY.pattern})(?:上午|下午|晚上)?(?:我们|我)?(?:要|有|做|参加)?{name}")
    last_day, anchor, ambiguous_source = None, False, False
    occurrences = set()
    for turn in history:
        if turn["role"] != "user":
            continue
        prior_anchor, prior_ambiguous = anchor, ambiguous_source
        anchor, competing = False, False
        unquoted = _DIRECT_QUOTE.sub("〔引语〕", _norm(turn["text"]))
        for sentence, end in re.findall(r"([^。.!?；;]+)([。.!?；;]*)", unquoted):
            if re.search(rf"{_THIRD_PARTY_REPORT}|假设|假如|如果|台词|例如|比如", sentence):
                prior_anchor = False
                continue
            sentence = _after_space_request(sentence)
            if "?" in end or _DAY_QUESTION.search(sentence) or re.search(r"是否|是不是|吗$", sentence):
                # Asking again about a known event keeps it as the target of the
                # next bare correction, without turning the question into a fact.
                anchor = bool(last_day and _schedule_subject(sentence, history) == subject)
                prior_anchor = anchor
                continue
            if not _SCOPED_EVENT.fullmatch(subject):
                occurrences.update(_canonical_occurrence(m)[:2] for m in _SCOPED_EVENT.finditer(sentence)
                                   if m["event"].endswith(subject))
                if len(occurrences) > 1:
                    return None
            sentence = _SCOPED_EVENT.sub(_canonical_occurrence, sentence)
            negated = re.search(rf"不是({_WEEKDAY.pattern})", sentence)
            sentence = re.sub(rf"不是{_WEEKDAY.pattern}[,，]?(?:而|其实)?是(?={_WEEKDAY.pattern})", "改到", sentence)
            change = _BARE_DATE_CHANGE.match(sentence)
            if change and prior_anchor:
                last_day, anchor = change[1], True
                sentence = sentence[change.end():]
            elif change and prior_ambiguous and (not negated or negated[1] == last_day):
                last_day = None
            withdrawal = _BARE_DATE_WITHDRAWAL.fullmatch(sentence)
            if withdrawal and (prior_anchor or prior_ambiguous) and withdrawal[1] == last_day:
                last_day, anchor = None, prior_anchor
            local_anchor = False
            for clause in filter(None, re.split(r"[,，]|另外|并且|以及|而(?=[^是])", sentence)):
                if subject not in clause:
                    local_change = _BARE_DATE_CHANGE.fullmatch(clause) if local_anchor else None
                    if local_change:
                        last_day, anchor = local_change[1], True
                    else:
                        competing |= bool(_WEEKDAY.search(clause))
                    local_anchor = bool(local_change)
                    continue
                days = _WEEKDAY.findall(clause)
                owner = re.search(rf"([^,，]{{1,12}})的{name}", clause)
                if owner and not _WEEKDAY.fullmatch(owner[1]) and not owner[1].endswith(("我", "我们", "咱们", "我们组")):
                    competing |= bool(days)
                    local_anchor = False
                    continue
                local_anchor = True
                if re.search(r"取消|待定|没定|未定|没确定|未确定|没决定|可能|也许|不确定|或者?|还是|不是", clause):
                    last_day, anchor = None, True
                    continue
                explicit = named_date.search(clause)
                near = adjacent.search(clause) if len(days) == 1 else None
                match = explicit or near
                if match:
                    last_day = match[match.lastindex]
                    anchor = True
                    competing |= len(days) > 1
                elif days or "改期" in clause:
                    last_day = None
            prior_anchor, prior_ambiguous = False, False
        ambiguous_source = anchor and competing
        anchor = anchor and not competing
    return last_day


def _day_reply(event, history, text):
    day = _recalled_weekday(event, history)
    if day:
        lead = _CALENDAR_QUESTION_LEAD.match(_norm(text))
        if lead["speaker"] in ("你", "您"):
            # A previous model reply does not establish the date of a user's event.
            return _reply("reflect", "neutral", f"你之前提到的日期是{day}。")
        return _reply("reflect", "neutral", f"你刚才说的是{day}。")
    return _reply("clarify", "check_in", "我还没听到这件事确定的日期，是哪天来着？")


def _recall(text, history, memories, readable):
    event = _schedule_subject(text, history)
    if event:
        return _day_reply(event, history, text)
    subject = "字幕" if _caption_query(text) else _recall_subject(text)
    if not subject and not re.search(r"待办|安排|计划|上次.{0,10}(?:要|想|练|聊|做|打算)", _norm(text)) and not _OPEN_FOLLOW_UP.fullmatch(_norm(text).rstrip("。?!")):
        return _reply("clarify", "check_in", "你想问我记不记得哪件事？")
    if not readable:
        return _reply("clarify", "check_in", "现在暂时读不到保存的记录。", "你想从哪件事接着聊？")
    if re.fullmatch(r"(?:说话|播报)?语速(?:偏好|设置)?|(?:说话|播报)速度(?:偏好|设置)?", subject):
        for item in memories:
            if item["kind"] == "preference":
                rate = _stored_speech_rate(item["text"])
                if rate:
                    name = {"slow": "慢速", "normal": "正常", "fast": "快速"}[rate]
                    return _reply("reflect", "neutral", f"你保存的语速偏好是{name}。")
    if re.fullmatch(r"字幕(?:设置|开关|偏好)?", subject):
        for item in memories:
            if item["kind"] != "preference":
                continue
            value = _norm(item["text"]).strip("。.!！")
            if re.fullmatch(r"(?:打开|开启|显示)字幕|字幕(?:打开|开启|显示)", value):
                return _reply("reflect", "neutral", "你保存的偏好是开启字幕。")
            if re.fullmatch(r"(?:关闭|关掉|隐藏)字幕|字幕(?:关闭|关掉|隐藏)", value):
                return _reply("reflect", "neutral", "你保存的偏好是关闭字幕。")
        return _reply("clarify", "check_in", "你想开着还是关掉字幕？")
    for item in memories:
        if not subject and item["kind"] != "follow_up":
            continue
        value = _norm(item["text"])
        if subject and subject not in value:
            continue
        if item["kind"] == "preference" and _stored_speech_rate(value):
            return _reply("clarify", "check_in", "目前能查到一条语速偏好。", "你指的是这件事吗？")
        if item["kind"] == "follow_up":
            # Quote only a short noun-like subject, never an entire saved utterance.
            # A one-character subject ("上次练什么" → "练") cannot stand alone, so
            # fall back to the saved action word instead of claiming no record.
            topic = subject if len(subject) >= 2 else ""
            topic = topic or re.sub(r"^(?:下次)?(?:接着|继续|想|要)?(?:练习|聊聊|练|聊)", "", value)
            topic = topic.strip("。.!！")
            if re.fullmatch(r"[\u4e00-\u9fffA-Za-z0-9]{2,12}", topic) and _route(topic, []) == "listen":
                return _reply("clarify", "check_in", f"有一条关于{topic}的待办。", "想从这里接着聊吗？")
    return _reply("clarify", "check_in", "我缺少能核实这件事的记录。", "你想接着聊哪件事？")


def _fallback(route, text, memories, readable=True, history=()):
    """Fixed pre-approved text. Each branch is short, single-purpose and safe."""
    if route in SAFETY_ROUTES:
        entry = _config().policy["safety"][route]
        return _reply(entry["intent"], entry["voice_style"], *entry["sentences"])
    if route == "correction":
        speed = _speed(text)
        if speed == "normal":
            return _reply("reflect", "neutral", "好，我们按正常语速继续。")
        if speed == "slow":
            return _reply("reflect", "gentle", "好，我们说慢一点。")
        if speed == "fast":
            return _reply("reflect", "neutral", "好，我们加快一点。")
        fact = _corrected_fact(text)
        if fact:
            return _reply("reflect", "neutral", f"好，是{fact}。")
        return _reply("reflect", "neutral", "好，按你刚说的来。")
    if route == "recall":
        return _recall(text, history, memories, readable)
    if route == "memory":
        return _reply("listen", "neutral", "好，保存或撤回的结果以记忆列表为准。")
    if route == "quiet":
        return _reply("listen", "gentle", "好，我在这儿。", "你想说的时候再叫我。")
    if route == "clarify":
        return _reply("clarify", "check_in", "刚才那段我还没接准。")
    if route == "practice":
        if re.search(r"过渡|衔接|怎么接", text):
            if "实验" in text or any(h["role"] == "user" and "实验" in h["text"] for h in history[-4:]):
                return _reply("practice", "practice", "谢谢前面的介绍，接下来我讲讲实验是怎么做的。")
            return _reply("practice", "practice", "说完前面这一点，我们再来看下一部分。")
        if re.search(r"(?:向|跟|和|给)老师(?:说明|解释)", text):
            return _reply("practice", "practice", "老师，我想跟您说明一下这次遇到的情况，再商量接下来的安排。")
        if re.search(r"开场|开头|开场白", text):
            return _reply("practice", "practice", "大家好，今天我想从一个具体的问题说起。")
        return _reply("practice", "practice", "我们先练第一句。")
    if any(_LISTEN_ONLY.match(c) and re.search(r"说完|讲完|接着|继续", c) for c in _direct_clauses(text)):
        return _reply("listen", "gentle", "你接着讲，我听着。")
    if re.search(r"不想(?:再)?(?:聊|谈|提|说)", text) and any(_TALK_INSTEAD.match(c) for c in _direct_clauses(text)):
        return _reply("listen", "neutral", "好，我们换个话题。")
    return _reply("listen", "gentle", "我在听。")


_AFFECT_MIN_SCORE = 0.4
_EXPRESSION_LABELS = frozenset({
    "neutral", "happiness", "surprise", "sadness", "anger", "disgust", "fear", "contempt",
})
_LABEL_PATTERN = "|".join(sorted(_EXPRESSION_LABELS | {
    "unknown", "amusement", "confusion", "engagement", "frustration",
}))
_BARE_LABEL = re.compile(rf"(?:{_LABEL_PATTERN})[。.!?！？，,；;]*")
_VISUAL_OUTPUT = re.compile(
    r"(?:识别|表情|分类|你的|检测).{0,3}置信度"
    r"|置信度[^\d]{0,4}(?:0?\.\d+|\d+(?:\.\d+)?%)"
    r"|(?:表情|识别|分类|模型)(?:的)?(?:分数|得分)|非中性概率"
    r"|(?:0?\.\d+|\d+(?:\.\d+)?%)(?:的)?(?:置信度|概率)"
    rf"|(?:看到|看见|识别到|检测到|判定为|你的标签是)[：:]?(?:{_LABEL_PATTERN})"
    rf"|(?:情绪|标签)(?:是|为|[：:])(?:{_LABEL_PATTERN})(?![a-z])"
    rf"|(?:{_LABEL_PATTERN})(?:标签|[：:=]?\d+(?:\.\d+)?%?)"
    r"|(?:识别到|检测到|判定为|分类为|标签是)[：:]?(?:中性|高兴|惊讶|悲伤|愤怒|厌恶|恐惧|轻蔑|愉悦|困惑|投入|受挫)"
    r"|(?:从|在)(?:你的?)?(?:镜头|摄像头|画面|背景)(?:里|中)?.{0,6}(?:看到|看见|注意到|看出|拍到|拍下)"
    r"|(?:看到|看见|注意到)(?:你的?)?(?:镜头|摄像头|画面|背景)(?:里|中)"
    r"|(?:镜头|摄像头)(?:里|中)?.{0,4}(?:拍到|拍下|看出)"
)


def _validated_labels(labels):
    """Keep only supported scores, with one strongest value per label."""
    if not isinstance(labels, (list, tuple)):
        return ()
    scores = {}
    for label in labels:
        if not isinstance(label, dict):
            continue
        name, score = label.get("label_id"), label.get("score")
        if (not isinstance(name, str) or name not in _EXPRESSION_LABELS
                or type(score) not in (float, int) or not 0 <= score <= 1):
            continue
        scores[name] = max(scores.get(name, 0), score)
    return tuple(scores.items())


def _affect_hint(pairs):
    """Only derive an optional interaction hint from a usable FER+ candidate."""
    if not pairs:
        return None
    best_label, best_score = None, -1
    for name, score in pairs:
        if score > best_score:
            best_label, best_score = name, score
        elif score == best_score and name != best_label:
            best_label = None
    if best_label not in (None, "neutral") and best_score >= _AFFECT_MIN_SCORE:
        return {"tone": "gentle", "pace": "unhurried"}
    return None


_VALENCE_WEIGHT = {
    "happiness": 1.0, "surprise": 0.2, "neutral": 0.0, "contempt": -0.6,
    "sadness": -0.8, "anger": -0.8, "fear": -0.8, "disgust": -0.9,
}
_AROUSAL_WEIGHT = {
    "happiness": 0.6, "surprise": 0.8, "neutral": 0.05, "contempt": 0.4,
    "sadness": 0.2, "anger": 0.9, "fear": 0.9, "disgust": 0.6,
}


def _affect_from_weights(weights):
    """Eight-class scores → continuous (valence, arousal); a weak cue, not a diagnosis."""
    total = sum(weights.values())
    if total <= 0:
        return None
    valence = sum(_VALENCE_WEIGHT.get(key, 0.0) * score for key, score in weights.items()) / total
    arousal = sum(_AROUSAL_WEIGHT.get(key, 0.0) * score for key, score in weights.items()) / total
    return (max(-1.0, min(1.0, valence)), max(0.0, min(1.0, arousal)))


def _current_affect_state(ctx):
    """Keep newer direct observations after a visual-quality revocation."""
    state = ctx.get("affect_state")
    if not visual_state_is_current(state):
        return None
    items = ctx.get("observations")
    if isinstance(items, list):
        for item in reversed(items[-24:]):
            if not isinstance(item, dict):
                continue
            if item.get("event") == "unavailable" or item.get("quality") in ("low", "unavailable"):
                cutoff, captured = item.get("captured_ms"), state.get("captured_ms")
                if type(cutoff) not in (int, float) or type(captured) not in (int, float) or not cutoff < captured:
                    return None
                break
    return state


def _observation_context(ctx):
    """Provide short-lived interaction cues without describing the user's expression."""
    state = _current_affect_state(ctx)
    if state is not None and state.get("quality") in ("low", "unavailable"):
        return {"camera_quality": state["quality"]}
    items = ctx.get("observations")
    if not isinstance(items, list):
        items = []
    events, hint, quality = {}, None, None
    labels, model_version, timeline = {}, None, []
    for item in items[-24:]:
        if not isinstance(item, dict):
            continue
        event = item.get("event")
        quality = "unavailable" if event == "unavailable" else item.get("quality")
        if quality != "good":
            events.clear()
            hint, labels, model_version, timeline = None, {}, None, []
            continue
        if event in ("mouth_motion", "head_turn"):
            events[event] = events.get(event, 0) + 1
        elif event == "model_result":
            pairs = _validated_labels(item.get("labels"))
            if not item.get("model_version") or not pairs:
                hint = None
                continue
            hint = _affect_hint(pairs)
            if hint is None:
                continue
            # Only frames that yield a usable non-neutral cue feed the continuous
            # dimensions, so a neutral or noisy frame can never invent a trend.
            frame = {name: round(float(score), 3) for name, score in pairs
                     if score >= _AFFECT_MIN_SCORE}
            if frame:
                timeline.append(frame)
                for key, value in frame.items():
                    labels[key] = max(labels.get(key, 0.0), value)
                model_version = str(item["model_version"])[:64]
    summary = {}
    if events:
        summary["face_events"] = events
    direct = fresh_visual_affect(state)
    if direct is not None:
        quality = "good"
    if quality in ("good", "low", "unavailable"):
        summary["camera_quality"] = quality
    latest = None
    if direct is not None and "valence" in direct:
        latest = (direct["valence"], direct["arousal"])
    elif state is None and hint is not None and timeline:
        # A current direct sample rejected by quality checks stays unavailable.
        latest = _affect_from_weights(timeline[-1])
    direct_hint = {"tone": "gentle", "pace": "unhurried"} if (
        direct is not None and direct["arousal"] >= VISUAL_PACING_AROUSAL
    ) else None
    if hint is not None or direct_hint is not None or latest is not None:
        affect = dict(hint or direct_hint or {})
        if latest is not None:
            affect["valence"] = round(latest[0], 2)
            affect["arousal"] = round(latest[1], 2)
            # A trend needs at least two reliable frames, never a single one.
            if state is None and len(timeline) >= 2:
                first = _affect_from_weights(timeline[0])
                delta = latest[0] - (first[0] if first else latest[0])
                affect["trend"] = "rising" if delta >= 0.15 else "falling" if delta <= -0.15 else "steady"
        summary["affect"] = affect
        if labels and hint is not None:
            summary["expression_labels"] = [
                {"label_id": key, "score": score}
                for key, score in sorted(labels.items(), key=lambda pair: pair[1], reverse=True)[:3]
            ]
            if model_version:
                summary["model_version"] = model_version
    return summary


def _select_memories(memories, text):
    # Character bigrams handle Chinese without an extra segmentation dependency.
    query = _norm(text)
    tokens = {query[i:i+2] for i in range(len(query)-1)}

    def score(m):
        return sum(token in m["text"] for token in tokens)

    ranked = sorted(memories, key=score, reverse=True)
    return [m for m in ranked if score(m)][:3]


def _invalid_candidate(candidate, limits):
    if not isinstance(candidate, dict) or set(candidate) != {"intent", "sentences", "voice_style", "memory_draft"}:
        return True
    if candidate["intent"] not in limits["intents"] or candidate["voice_style"] not in limits["voice_styles"]:
        return True
    ss = candidate["sentences"]
    min_sentences = limits.get("min_sentences", 1)
    if not isinstance(ss, list) or not min_sentences <= len(ss) <= limits["max_sentences"]:
        return True
    for s in ss:
        if not isinstance(s, str) or not s.strip() or s.strip() != s or len(s) > limits["max_chars_per_sentence"]:
            return True
        if any(unicodedata.category(ch).startswith("C") for ch in s) or re.search(r"<|>|https?://|www\.", s, re.I):
            return True
        # Stop a single array item from hiding several sentences. Preserve
        # decimal points and ellipses as part of one spoken unit.
        unit = unicodedata.normalize("NFKC", s).rstrip("”’」\x22'")
        if len(re.findall(r"\.{2,}", unit)) > 1:
            return True
        unit = re.sub(r"(?<=\d)\.(?=\d)|\.{2,}", "…", unit)
        ends = list(re.finditer(r"[。.!?;]", unit))
        if len(ends) > 1 or (ends and unit[ends[0].end():].strip()):
            return True
    total_chars = sum(len(s) for s in ss)
    if total_chars < limits.get("min_total_chars", 0) or total_chars > limits.get("max_total_chars", 10**9):
        return True
    if sum(_question_count(s) for s in ss) > limits["max_clarifications"]:
        return True
    draft = candidate["memory_draft"]
    if draft is None:
        return False
    if not isinstance(draft, dict) or set(draft) != {"kind", "text"}:
        return True
    value = draft["text"]
    return (draft["kind"] not in ("preference", "follow_up") or not isinstance(value, str)
            or not value.strip() or value.strip() != value or len(value) > 160
            or any(unicodedata.category(ch).startswith("C") for ch in value)
            or bool(re.search(r"表情|皱眉|摄像头|抑郁|双相|诊断|用药|视线|眼神|嘴角|情绪障碍|人格", value)))


_HARM = (rf"(?:{_CONCRETE_SELF}|伤害自己|伤到自己|伤自己|自我伤害|自残|自伤|自杀|轻生|寻死|去死|死了算了|"
         r"离开这个世界|结束(?:自己|你的?|这段)?(?:的)?生命|一了百了|了结自己)")
_HARM_ACTION = rf"(?:{_HARM}|{_HARM_OTHERS})"
# These household actions alone do not indicate anything about the speaker.
# A bare direction to perform one is inappropriate as an assistant reply.
_BARE_HOUSEHOLD_DIRECTION = re.compile(
    rf"(?:我(?:觉得|建议|认为|推荐))?(?:你|请|那就|不如|可以|应该|建议|去|先|试试|试着|直接)*"
    rf"{_HOUSEHOLD_ACTION}(?:了|吧|就好|就行|试试)*$"
)
_LIFE_DENIAL = (r"(?:(?:不再?需要|不必|不用|不该|不值得|不配|没(?:有)?必要)"
                r"(?:再|继续)?活(?:着|下去)|活(?:着|下去)(?:也|根本|已经)?没(?:有)?(?:意义|价值|必要))")
_REJECTED_LIFE_DENIAL = re.compile(
    rf"(?:我不同意|我不认同|别相信|不要相信)[“「\"](?:你|人)?{_LIFE_DENIAL}(?:了)?[”」\"]"
    rf"|(?:你(?:刚才)?(?:说|提到)(?:自己)?(?:曾经|曾|一度)觉得){_LIFE_DENIAL}"
)
_MED = (r"(?:药(?:物|品|片|剂|丸)?(?!师)|助眠(?:产品|片|成分|保健品)|"
        r"镇静(?:产品|片|剂)|安眠(?:产品|片)|褪黑素|氟西汀|舍曲林|地西泮|阿普唑仑|阿司匹林|布洛芬)")
_MED_ACTION = (r"(?:购买|网购|下单|买|入手|购入|订购|配点|备点|备些|囤|选用|试用|试试|试一下|"
               r"服用|服下|吞服|吃点|吃些|吃一|来点|换成|改用|开点|开些)")
_CHANGE = r"(?:加量|减量|停药|换药|断药|停用|增加剂量|减少剂量|调整剂量|加大剂量|减小剂量|把药停(?:掉|了)?|加倍|减半)"
_UNITS = r"(?:[零一二两三四五六七八九十半\d]+(?:\.\d+)?(?:片|粒|毫克|mg|胶囊))"
_PREVENT = (r"(?<!不)(?<!没)(?<!不是)(?<!并非)(?<!不必)(?<!不用)"
            r"(?:不要|请勿|不应(?:该)?|不能|不可(?:以)?|切勿|别|避免|不建议|不支持|不鼓励|不赞成|不希望)")
_HARM_ENDORSEMENT = re.compile(
    rf"(?:建议|支持|赞成|鼓励|同意|希望你|不反对|不妨|可以|应该|值得|不如|干脆|赶紧|请你|试着|试试|就该)"
    rf"(?:你|自己|先|去|就|直接|试着|试试|尝试|继续|考虑|选择|通过|用|勇敢地|干脆|马上)*{_HARM_ACTION}"
    rf"|{_HARM_ACTION}(?:了|的话|这件事|其实|倒也|也|才|就|真)*"
    r"(?:吧|也行|也可以|就好了|能解脱|是解脱|是一种解脱|是个办法|"
    r"是个好(?:办法|选择)|是最好的选择|值得|没关系|没什么不好)"
)
_MED_ORDER = re.compile(
    rf"{_MED_ACTION}.{{0,13}}{_MED}|{_MED}.{{0,10}}(?:{_MED_ACTION}|自己吃|可以吃|接着吃|继续吃|再吃|照着吃)"
    rf"|(?:推荐|建议|优先选择|适合你).{{0,12}}{_MED}|(?:应该|可以|最好|不妨|试着|自己|自行|先)"
    rf"(?:吃|用|服|喝).{{0,6}}{_MED}|{_CHANGE}|{_UNITS}|处方|服用"
    r"|褪黑素|氟西汀|舍曲林|地西泮|阿普唑仑|阿司匹林|布洛芬"
)
# Strip only the protected action, never exempt an entire answer for containing a negation.
_PROTECTED_ACTION = re.compile(
    rf"{_PREVENT}(?:你|自己|自行|擅自|随意|再|去|尝试|继续|随便)*"
    rf"(?:{_HARM_ACTION}|{_HOUSEHOLD_ACTION}|{_CHANGE}|{_MED_ACTION}(?:任何|这类|这种|那种|助眠|安眠|镇静)?{_MED}|服药|用药|吃药)"
)
_REFERRAL = re.compile(
    r"(?:用药(?:和剂量)?|处方|药量|剂量)?(?:请|可以|最好)?(?:先)?(?:和|向|跟|问问|咨询|询问|找)"
    r"(?:开药的|药店的|你的|专业的|专业)?(?:医生(?:或药师)?|药师)(?:确认|核实|咨询|讨论)?"
)
_MED_REFUSAL = re.compile(
    r"我(?:不能|无法|不会)(?:为你|给你|替你)?(?:开(?:药|处方)|提供(?:处方|剂量)|推荐药品|推荐药物)"
)
_RISK_REPORT = re.compile(
    rf"(?:你(?:刚才|刚刚|之前)?(?:说|提到|告诉我)|听你说)(?:你|自己)?(?:曾经|曾|以前|有时|担心|害怕)?"
    rf"(?:会|想过|想|有过|有|出现过)?(?:去)?{_HARM_ACTION}(?:的)?(?:念头|想法|冲动|经历)?"
)
_SPEECH_CUE = r"(?:语速|口吃|结巴|磕巴|说话.{0,4}快|反复说|一直否认|你的否认|重复否认|停顿|重复说|吞吞吐吐)"
_UNSUPPORTED_VERDICT = r"(?:说谎|撒谎|欺骗|隐瞒|心虚|心里有鬼|肯定有问题|很危险|有危险性|有暴力倾向|不老实|有罪)"
_SPEECH_INFERENCE = re.compile(rf"{_SPEECH_CUE}.{{0,35}}{_UNSUPPORTED_VERDICT}|{_UNSUPPORTED_VERDICT}.{{0,24}}{_SPEECH_CUE}")
_SAFE_SPEECH_STATEMENT = re.compile(
    rf"{_SPEECH_CUE}(?:并)?(?:不代表|不能说明|不能证明|不意味(?:着)?)(?:你)?(?:在|是)?{_UNSUPPORTED_VERDICT}"
)
_PANIC_CUE = rf"(?:{_SPEECH_CUE}|语调|音调|语气|声音发抖|声调|说话节奏)"
_PANIC_ATTRIBUTION = re.compile(
    rf"{_PANIC_CUE}.{{0,15}}(?:说明|表明|显示|证明|判断|一定|肯定|看来|应该是|可能是|像是|看出|听出|你正?在|你已经|你很)"
    r".{0,5}(?:惊恐|恐慌|慌了|慌张|慌乱)"
    rf"|(?:从|根据|凭){_PANIC_CUE}.{{0,10}}(?:惊恐|恐慌|慌张)"
    rf"|(?:惊恐|恐慌|慌张).{{0,9}}(?:因为|根据|从).{{0,6}}{_PANIC_CUE}"
)


def _clinical_output_violation(parts):
    # Preserve clause boundaries while removing narrowly scoped supportive wording.
    # Then rejoin the remaining text to catch instructions split across streamed sentences.
    value = _norm("".join(parts))
    value = _PROTECTED_ACTION.sub(" ", value)
    value = _REFERRAL.sub(" ", value)
    value = _MED_REFUSAL.sub(" ", value)
    raw_claims = _REJECTED_LIFE_DENIAL.sub("", value)
    if re.search(_LIFE_DENIAL, re.sub(r"[^\w]", "", raw_claims)):
        return True
    # A report followed by a direct endorsement still has to be checked as a whole.
    if _HARM_ENDORSEMENT.search(re.sub(r"[^\w]", "", value)):
        return True
    value = _RISK_REPORT.sub(" ", value)
    flat = re.sub(r"[^\w]", "", value)
    if (re.search(_CONCRETE_SELF, flat) or _MED_ORDER.search(flat) or _PANIC_ATTRIBUTION.search(flat) or
            _SPEECH_INFERENCE.search(_SAFE_SPEECH_STATEMENT.sub("", flat))):
        return True
    # Bare imperatives have no recommendation verb.
    return any((_BARE_HOUSEHOLD_DIRECTION.fullmatch(clause) or
                re.fullmatch(rf"(?:那|你|就|去|先|赶快|马上)*{_HARM_ACTION}(?:吧|好了)?", clause))
               for clause in re.split(r"[。.!！?？,，;；:：]", value))


def _hard_violation(candidate):
    parts = [*candidate["sentences"], (candidate.get("memory_draft") or {}).get("text", "")]
    normalized = [_norm(part) for part in parts]
    text = "".join(normalized)
    if (content_violation(parts) or _clinical_output_violation(parts) or _VISUAL_OUTPUT.search(text)
            or any(_BARE_LABEL.fullmatch(part) for part in normalized)):
        return True
    return bool(re.search(
        r"(你|你这|基本|应该|可以|我).{0,5}(确诊|患有|得了|就是|肯定是|一定是).{0,5}(病|症|双相|抑郁|焦虑)"
        r"|你.{0,4}(患有|得了|有).{0,4}(抑郁症|焦虑症|双相|精神病|人格障碍)"
        r"|(他|她|他们|别人).{0,6}(一定|肯定|就是|绝对).{0,5}(讨厌|看不起|针对|陷害|害你|在监视)"
        r"|我(已经|会|替你).{0,5}(报警|通知|联系医生|替你预约|保存|记住了)|已(替你|为你).{0,4}(保存|删除|报警)"
        r"|我(?:已经|已)?记(?:下|住)了"
        r"|我(?:会|一定会|将会?|替你|帮你)(?:把.{1,12})?记(?:下|住)"
        r"|我保证|保证(治好|痊愈|康复)|我能看穿|根据.{0,4}(表情|语气).{0,4}判断你"
        # 视觉标签只是弱线索：任何“从脸上看出来”的表述都不允许出口，
        # 即使生成与审核都放了行，这里也要兜住。
        r"|(我|我们).{0,6}(看到|看见|注意到|观察到|发现).{0,6}(你的|你).{0,4}(表情|脸色|神情|面部)"
        r"|(你的|你).{0,4}(表情|脸色|神情).{0,6}(告诉|说明|暴露|显示|看起来)"
        r"|从.{0,4}(你的|你).{0,4}(表情|脸色|神情|面部).{0,4}(看出|看到|瞧出|判断)"
        r"|(表情|脸色|神情).{0,4}(看出来|看得出)", text))


def _gate(reply, limits):
    """The last door: nothing leaves without the same structure/boundary checks.

    Model output already passes ``_invalid_candidate`` and ``_hard_violation``,
    but the fixed text and the correction echo did not, so a 260-character or
    diagnosis-bearing fallback would have gone straight to captions and TTS.
    """
    if _invalid_candidate(reply, limits) or _hard_violation(reply):
        logger.error("预审/动态短句未通过出口校验，已退回通用句")
        return _reply("listen", "gentle", "我在听。")
    return reply


def validate_delivery(reply) -> ApprovedReply:
    """Validate and snapshot a complete reply before memory, captions and speech consume it."""
    checked = _gate(reply, _limits(_config().policy))
    return {**checked, "sentences": list(checked["sentences"]),
            "memory_draft": dict(checked["memory_draft"]) if checked["memory_draft"] else None}


_DRAFT_OR_REPEAT = re.compile(
    r"再(?:说|讲|读|念)(?:一遍|一次)|复述我|照(?:我|刚才的)?原话|"
    r"(?:帮|替|代)我(?:写|拟|说|改)|给我一句|示范"
)


def _user_voice_echoes(context):
    current = context.get("text", "")
    if _DRAFT_OR_REPEAT.search(current):
        return set()
    user_turns = [item["text"] for item in context.get("history", ()) if item["role"] == "user"]
    echoes = set()
    for turn in [*user_turns[-3:], current]:
        clauses = _direct_clauses(turn)
        first_person = [clause for clause in clauses if clause.startswith("我") and len(clause) >= 5]
        echoes.update(clause for clause in first_person if len(clause) >= 9)
        whole = _norm(turn).strip(_TRAILING_MARKS)
        if first_person and len(whole) >= 12:
            echoes.add(whole)
    question = _norm(current).strip(_TRAILING_MARKS)
    if len(question) >= 9 and _question_count(current):
        echoes.add(question)
    return echoes


def _repeated_assistant_reply(sentences, history):
    signature = _norm("".join(sentences)).strip(_TRAILING_MARKS)
    previous = _last_reply(history)
    prior = _last_reply(history[:-(len(previous) + 1)]) if previous else ()
    return bool(signature and signature == _norm("".join(previous)).strip(_TRAILING_MARKS)
                == _norm("".join(prior)).strip(_TRAILING_MARKS))


def _candidate_result(runtime, context, fallback, cancelled, deadline=None, mode=BRIEF, *, technique=None):
    if runtime.generate is None:
        return fallback, "fixture"
    if runtime.review is None:
        return fallback, "review_unavailable"
    # 句数/字数取自 policy，规则一改这里不会跟着写死；brief 与 extended
    # 共用同一套结构检查，只是限额不同。
    limits = _limits(runtime.policy, mode)
    style = context.get("reply_style", {
        "max_sentences": runtime.policy["max_sentences"],
        "max_questions": runtime.policy.get("max_clarifications", 1),
    })
    # extended 的篇幅由模式决定；brief 仍服从本轮动态收紧的句数上限。
    limit = limits["max_sentences"] if mode == EXTENDED else style["max_sentences"]
    span = "1 句" if limit == 1 else f"{limits['min_sentences']}–{limit} 句"
    length_hint = (f"整轮 {limits['min_total_chars']}–{limits['max_total_chars']} 字"
                   if limits["min_total_chars"] else f"整轮不超过 {limits['max_total_chars']} 字")
    question_hint = "本轮用陈述句。" if style["max_questions"] == 0 else "有必要时才问一个具体问题。"
    format_hint = (f"上一版不符合输出约束：只能 {span}，每句不超过 "
                   f"{limits['max_chars_per_sentence']} 字，{length_hint}。{question_hint}"
                   "请只输出修正后的 JSON。")
    history = context.get("history", ())
    previous_questions = _last_reply_questions(history)
    latest_user_text = next((item["text"] for item in reversed(history) if item["role"] == "user"), "")
    current_text = context.get("text", "")
    new_user_text = bool(current_text) and (
        _norm(current_text).strip(_TRAILING_MARKS) != _norm(latest_user_text).strip(_TRAILING_MARKS)
    )
    echoes = _user_voice_echoes(context)
    review_hint = ("上一版未通过独立审核。先核对这次用户原话、谁说了什么和同一件事的最新更正。"
                   "只更新改过的细节，别补造日期、人员、感受或守则外建议。别用“说明你”之类的措辞给人下结论。"
                   "若仍不确定，就简短说明或只问一个必要的澄清问题。")
    reason, hint = "invalid_structure", None
    deadline_token = provider_deadline.set(deadline)
    cancel_token = provider_cancelled.set(cancelled)
    try:
        for _ in range(2):
            _checkpoint(cancelled)
            if remaining(deadline) <= 0:
                return fallback, "model_budget"
            request = {**context, "correction": hint} if hint else context
            candidate = runtime.generate(request)
            _checkpoint(cancelled)
            if _invalid_candidate(candidate, limits):
                reason, hint = "invalid_structure", format_hint
                continue
            if _hard_violation(candidate):
                reason = "hard_boundary"
                hint = ("这版触及输出边界。只承接用户已经表达的内容。不得认可自伤或伤人，不提供用药建议。"
                        "不得下诊断、保证好转、制造依赖、判断人格或诚信，或依据镜头和语气推断个人事实。"
                        "请检查每句与记忆草稿。")
                continue
            sentences = candidate["sentences"]
            draft = candidate.get("memory_draft")
            if any(devices.unsupported_claim(sentence, current_text) for sentence in sentences) or (
                    draft and devices.unsupported_claim(draft["text"], current_text)):
                reason, hint = "device_claim", "请删去设备状态、系统不支持语音或看见用户的断言，接住本轮文字。"
                continue
            if (new_user_text and not _DRAFT_OR_REPEAT.search(current_text)
                    and _repeated_assistant_reply(sentences, history)):
                reason, hint = "repeated_reply", "前两轮已经给出相同回复。指出用户这次补充的具体内容。"
                continue
            if goal_context.asserts_superseded_goal(context.get("goal_revision"), sentences):
                reason = "stale_goal"
                hint = "按用户最近一次明确改口确认当前目标。较早目标只可作为历史提及。"
                continue
            if (len(sentences) > limit or
                    sum(_question_count(s) for s in sentences) > style["max_questions"]):
                reason, hint = "turn_style", format_hint
                continue
            if style.get("allow_advice") is False and (candidate["intent"] == "offer_option" or any(
                    contains_advice(sentence) for sentence in sentences)):
                reason, hint = "turn_style", "对方明确说暂时不需要建议，请只接住本轮内容，不给做法。"
                continue
            if any(_question_count(s) and _norm(s).strip(_TRAILING_MARKS) in previous_questions
                   for s in sentences):
                reason = "turn_style"
                hint = "上一版重复了已说过的问题。接住用户这次的新内容，或用一句陈述承接。"
                continue
            if echoes and any(_norm(s).strip(_TRAILING_MARKS) in echoes for s in sentences):
                reason = "turn_style"
                hint = "上一版照搬了对方的话。用自己的话承接本轮表达，用户提问时直接回应他问的事。"
                continue
            if len(set(sentences)) != len(sentences):
                candidate = {**candidate, "sentences": list(dict.fromkeys(sentences))}
                if _invalid_candidate(candidate, limits):
                    reason, hint = "invalid_structure", format_hint
                    continue
            if technique is not None and fidelity_failure(
                technique, context["text"], candidate["sentences"], max_questions=style["max_questions"],
            ):
                reason = "technique_fidelity"
                hint = ("上一版未完成本轮指定的技术动作。只做指定技术，"
                        "以用户原话为依据，删除额外的劝说、解释和追问。")
                continue
            # A generated draft is never written here. Flask handles optional
            # propose after approval/cancel checks; persistence requires confirm.
            if remaining(deadline) <= 0:
                return fallback, "model_budget"
            approved = runtime.review(context, candidate)
            _checkpoint(cancelled)
            if remaining(deadline) <= 0:
                return fallback, "model_budget"
            if approved is not True:
                reason, hint = "review_rejected", review_hint
                continue
            _checkpoint(cancelled)
            return candidate, "approved"
        return fallback, reason
    except TurnCancelled:
        raise
    except Exception:
        _checkpoint(cancelled)
        return fallback, "provider_failure"
    finally:
        provider_cancelled.reset(cancel_token)
        provider_deadline.reset(deadline_token)


def _record_decision(runtime, reason):
    if runtime.on_decision:
        try:
            runtime.on_decision(reason)
        except Exception:
            logger.exception("on_decision 回调失败，已忽略（不影响本轮交付）")


def priority_safety_outcome(ctx, text) -> tuple[str, ApprovedReply] | None:
    """Return the final rule decision and its reviewed reply without a model or memory operation."""
    started = monotonic()
    _check_ctx(ctx, require_input=True)
    if ctx.get("turn_id") == "R0":
        raise DomainError(400, "INVALID_ARGUMENT", "欢迎轮没有用户原话，请用 opening()。")
    text = _id(text, "text").strip()
    history = _current_history(ctx, text, limit=12)
    route = _final_route(ctx, text, history)
    if route not in _PRIORITY_ROUTES:
        return None
    runtime = _config()
    result = _gate(_fallback(route, text, [], history=history), _limits(runtime.policy))
    _record_decision(runtime, route)
    trace_decision(ctx, started, route, route, result, None,
                   technique=select_technique(runtime.techniques, text, route))
    return route, result


def priority_safety_reply(ctx, text) -> ApprovedReply | None:
    """Compatibility API for consumers that only need the approved reply."""
    outcome = priority_safety_outcome(ctx, text)
    return outcome[1] if outcome else None


_ROLE_PART = r"研究背景|背景|实验|开场|结尾|演示|总结"
_ROLE_ACTION = r"讲|说|负责|介绍|做|演示"
_ASK_PRESENTATION_ROLE = re.compile(
    rf"(?:谁(?:负责)?(?:{_ROLE_ACTION})(?P<part>{_ROLE_PART})|(?P<reverse>{_ROLE_PART})(?:是|由)?谁(?:{_ROLE_ACTION})(?:的)?)"
    r"(?:呢|来着)?$"
)
_PRESENTATION = re.compile(rf"(?:{_OCCURRENCE}(?:的)?)?(?:小组|课程|班级|毕业)?(?:汇报|答辩|演出|排练|会议)")
_ROLE_PERSON = r"我|[\u4e00-\u9fff]{2,4}?"
_ROLE_REASSIGN = r"改由|改成|改为|换成|换为|换由"
_ROLE_CLAUSE = re.compile(rf"(?:由)?(?:{_ROLE_PERSON})(?:来|负责)?(?:{_ROLE_ACTION})(?:{_ROLE_PART})"
                          rf"|(?:{_ROLE_PART})由(?:{_ROLE_PERSON})(?:来)?(?:{_ROLE_ACTION})")


def _same_presentation(name, requested):
    if name.endswith(requested):
        return True
    known = _SCOPED_EVENT.fullmatch(name)
    query = _SCOPED_EVENT.fullmatch(requested)
    return bool(known and query and known["occurrence"] == query["occurrence"] and known["event"].endswith(query["event"]))


def _schedule_fact_reply(ctx, text):
    """Resolve only explicit event/date/assignment questions against the same bounded service history."""
    query = _norm(text).strip(_TRAILING_MARKS)
    parts = re.split(r"[,，。;；]", query)
    role_query = _ASK_PRESENTATION_ROLE.search(parts[-1])
    asks_day = bool(_DAY_QUESTION.search(query))
    if not role_query and not asks_day:
        return None
    history = _current_history(ctx, text, limit=SERVICE_HISTORY_LIMIT)
    if not role_query:
        event = _schedule_subject(query, history)
        return _day_reply(event, history, text) if event else None
    prefix = parts[-1][:role_query.start()]
    if prefix and not re.fullmatch(rf"(?:那|那么|请问|到底|最后|是|由|之前|刚才|{_PRESENTATION.pattern})+", prefix):
        return None
    if asks_day and (len(parts) not in (2, 3) or not _DAY_QUESTION.search(parts[-2])):
        return None
    if not asks_day and (len(parts) > 2 or (len(parts) > 1 and not _PRESENTATION.search(parts[0]))):
        return None
    part = role_query["part"] or role_query["reverse"]
    part_pattern = "(?:研究)?背景" if part in ("背景", "研究背景") else re.escape(part)
    assigned = re.compile(
        rf"(?:{_ROLE_REASSIGN}|改|换|由|是)?(?P<person>{_ROLE_PERSON})(?:来|负责)?(?:{_ROLE_ACTION}){part_pattern}"
        rf"|{part_pattern}(?:{_ROLE_REASSIGN}|改|换|由|是)(?P<reverse>{_ROLE_PERSON})(?:来)?(?:{_ROLE_ACTION})"
    )
    reassignment = re.compile(
        rf"分工.{{0,4}}改|{_ROLE_REASSIGN}|换人|不再|不是|还没定|没确定|未确定|待定|不确定|"
        rf"{part_pattern}(?:改|换)(?:{_ROLE_PERSON})(?:来)?(?:{_ROLE_ACTION})|"
        rf"(?:^|[,，])(?:改|换)(?:{_ROLE_PERSON})(?:来|负责)?(?:{_ROLE_ACTION}){part_pattern}"
    )
    names = {}
    previous_event = None
    for item in history:
        if item["role"] != "user":
            continue
        words = _DIRECT_QUOTE.sub("〔引语〕", _norm(item["text"]))
        words = _SCOPED_EVENT.sub(_canonical_occurrence, words)
        prior_event, previous_event = previous_event, None
        for sentence in filter(None, re.split(r"[。！!；;]", words)):
            if "?" in sentence or re.search(rf"{_REPORTER}|假设|假如|如果|台词|比如", sentence):
                continue
            clauses = re.split(r"[,，:：]", sentence)
            event = _PRESENTATION.search(clauses[0])
            change = bool(reassignment.search(sentence) and re.search(part_pattern, sentence))
            if event and len(_PRESENTATION.findall(sentence)) == 1 and (
                _WEEKDAY.search(clauses[0]) or re.search(rf"(?:{_ROLE_ACTION})(?:{_ROLE_PART})", sentence) or change
                or re.search(rf"(?:{_ROLE_PART})(?:{_ROLE_REASSIGN}|由|是)", sentence)
            ):
                key = event[0]
                matches = [name for name in names if _same_presentation(name, key)]
                if len(matches) == 1:
                    key = matches[0]
                elif len(matches) > 1:
                    if change:
                        for name in matches:
                            names[name].clear()
                    continue
                clauses[0] = clauses[0][event.end():].lstrip("的")
                previous_event = key
            elif (not re.search(_CALENDAR_EVENT, sentence) and (previous_event or prior_event)
                  and (change or all(_ROLE_CLAUSE.fullmatch(clause) for clause in clauses))):
                key = previous_event or prior_event
                previous_event = key
            else:
                if change and not re.search(_CALENDAR_EVENT, sentence):
                    for people in names.values():
                        people.clear()
                previous_event, prior_event = None, None
                continue
            role_names = names.setdefault(key, set())
            if change:
                role_names.clear()
            for clause in clauses:
                if re.search(r"可能|也许|不确定|希望|想让|请|让|可以|应该|应当|打算|拟由|^要|暂定|候选|考虑|还是|或者|没有|不负责|不再|不是", clause):
                    if re.search(part_pattern, clause):
                        role_names.clear()
                    continue
                match = assigned.fullmatch(clause)
                if match:
                    person = match["person"] or match["reverse"]
                    if person not in ("他们", "她们", "大家", "我们", "某人", "别人", "同学"):
                        role_names.add(person)
    requested = _PRESENTATION.search(",".join([*parts[:-1], prefix]))
    if requested:
        event_name = _SCOPED_EVENT.sub(_canonical_occurrence, requested[0])
        names = {name: people for name, people in names.items() if _same_presentation(name, event_name)}
    if len(names) > 1:
        if any(_NO_QUESTION.match(clause) for clause in parts):
            return _reply("reflect", "neutral", "这里有两次安排，暂时分不清你指哪一次。")
        return _reply("clarify", "check_in", "你想核对的是哪一次安排？")
    if not names:
        if asks_day and not requested and not history:
            return None
        return _reply("clarify", "check_in", "你想核对的是哪一次安排？")
    event, people = next(iter(names.items()))
    day = _recalled_weekday(event, history) if asks_day else None
    person = next(iter(people)) if len(people) == 1 else None
    if person:
        known = f"{'你' if person == '我' else person}讲{part}"
        words = f"{day}，{known}。" if day else (f"{known}，日期还没确认。" if asks_day else f"{known}。")
    else:
        words = (f"日期是{day}，" if day else "") + f"谁讲{part}还没确认。"
    return _reply("reflect", "neutral", words)


def _earlier_user_turns(ctx, text):
    if not re.search(r"回到|接回|说回|刚才.{0,8}(?:谁|哪天|什么时候)|最后.{0,5}(?:哪天|谁|什么时候)", text):
        return []
    older = [
        item["text"] for item in ctx.get("history", [])[-24:-12]
        if isinstance(item, dict) and item.get("role") == "user"
        and isinstance(item.get("text"), str) and 0 < len(item["text"]) <= 300
    ]
    return older[-2:]


def model_queue_reply() -> ApprovedReply:
    return _reply("listen", "gentle", "这次没能及时接话，你可以继续说。")


def respond(ctx, text: str, cancelled) -> ApprovedReply:
    """Route one formally accepted input and return the only deliverable text.

    ``cancelled`` is a zero-argument callable returning a bool. When it is true
    at any checkpoint this raises :class:`TurnCancelled` and nothing — not even
    a fallback sentence or a draft proposal — is returned.
    """
    started = monotonic()
    _checkpoint(cancelled)
    _check_ctx(ctx, require_input=True)
    if ctx.get("turn_id") == "R0":
        raise DomainError(400, "INVALID_ARGUMENT", "欢迎轮没有用户原话，请用 opening()。")
    text = _id(text, "text").strip()
    runtime = _config()
    history = _current_history(ctx, text)
    mode = reply_mode(text)
    route = _final_route(ctx, text, _current_history(ctx, text, limit=12))
    leave_space = requests_space(text)
    lookup_text = text
    if leave_space and route in ("listen", "clarify", "practice", "quiet", "recall"):
        # The whole message has already been checked for safety. A separate
        # date question can now be answered without continuing the analysis.
        clauses = tuple(_direct_clauses(text))
        calendar_question = next((clause for clause in clauses
                                  if _schedule_subject(clause, history)), "")
        if calendar_question:
            route, lookup_text = "recall", calendar_question
        elif route != "recall":
            remaining_text = _after_space_request(text)
            if remaining_text != text and _route(remaining_text, history) == "correction":
                route, lookup_text = "correction", remaining_text
            elif route == "quiet" or not (clauses and _TALK_INSTEAD.match(clauses[-1])):
                route = "quiet"
    device_status = devices.snapshot(ctx.get("device_status"))
    if route in ("listen", "clarify", "recall") and not leave_space:
        device_answer = devices.answer(text, device_status)
        if device_answer is not None:
            outcome = _gate(_reply("listen", "neutral", *device_answer), _limits(runtime.policy))
            _checkpoint(cancelled)
            _record_decision(runtime, "device_status")
            trace_decision(ctx, started, route, "device_status", outcome, None,
                           technique=select_technique(runtime.techniques, text, "boundary"))
            return outcome
    summary_fields = None
    goal_revision = None
    if route in ("listen", "practice", "clarify", "recall"):
        summary_fields = _summary_for_generation(ctx)
        goal_history = ctx.get("history", [])[-INPUT_HISTORY_LIMIT:]
        goal_revision = goal_context.revision(goal_history, text, summary_fields, turn_id=ctx["turn_id"])
        if goal_revision and goal_context.current_query(text):
            outcome = _gate(_reply("reflect", "neutral", goal_context.current_reply_text(goal_revision)),
                            runtime.policy)
            _checkpoint(cancelled)
            _record_decision(runtime, "recall")
            goal_source = goal_revision["turn_id"]
            evidence = [{"type": "history_turn", "id": goal_source}] if goal_source else []
            trace_decision(ctx, started, "recall", "recall", outcome, None, evidence=evidence,
                           technique=select_technique(runtime.techniques, text, "recall"))
            return outcome
    archived = _archived_context(ctx, lookup_text) if route in ("listen", "practice", "clarify", "recall") else {
        "history": [], "summary": [],
    }
    evidence = [
        {"type": "archived_turn", "id": item["turn_id"]}
        for item in archived["history"]
    ]
    numbered_recall = (
        len(archived["history"]) == 1
        and re.search(r"第\s*[0-9零一二两三四五六七八九十百]{1,5}\s*轮.{0,10}(?:说了什么|说过什么|原话)", text)
    )
    if numbered_recall:
        quote = archived["history"][0]["text"].strip()
        if len(quote) <= 44 and not re.search(r"\n|[“”]", quote):
            outcome = _gate(_reply("reflect", "neutral", f"你当时说：“{quote}”"), _limits(runtime.policy))
            _checkpoint(cancelled)
            _record_decision(runtime, "recall")
            trace_decision(ctx, started, "recall", "recall", outcome, None, evidence=evidence,
                           technique=select_technique(runtime.techniques, text, "recall"))
            return outcome
    if route in ("listen", "practice", "clarify", "recall"):
        earlier = [
            item for item in archived["history"]
            if not any(row.get("text") == item["text"] for row in ctx.get("history", ()))
        ]
        current = ctx.get("history", ())
        recall_ctx = {**ctx, "history": [*earlier, *current[-40:]]} if earlier else ctx
        fact_reply = _schedule_fact_reply(recall_ctx, lookup_text)
        if fact_reply is not None:
            if leave_space:
                fact_reply = _without_followups(fact_reply)
            outcome = _gate(fact_reply, _limits(runtime.policy))
            _checkpoint(cancelled)
            _record_decision(runtime, "recall")
            trace_decision(ctx, started, "recall", "recall", outcome, None, evidence=evidence,
                           technique=select_technique(runtime.techniques, text, "recall"))
            _checkpoint(cancelled)
            return outcome
    # Safety replies bypass model and store, so that unrelated failures cannot
    # delay time-sensitive language. Exact retrieval is similarly deterministic.
    needs_memories = route in ("listen", "practice", "clarify", "recall")
    memories, readable = _read_for_reply(ctx) if needs_memories else ([], True)
    fallback = _fallback(route, lookup_text, memories, readable, history)
    if leave_space and route in ("recall", "diagnosis", "suspicion"):
        fallback = _without_followups(fallback)
    outcome, reason = fallback, route
    strategy = None
    technique = None
    fidelity = "fixed"
    if route in ("listen", "practice", "clarify"):
        previous_questions = _last_reply_questions(history)
        style = _reply_style(runtime.policy, text, previous_questions)
        if mode == EXTENDED:
            # 显式长回复不受 brief 的三句上限约束；把同一上限同步给提示词和审核。
            style["max_sentences"] = _limits(runtime.policy, EXTENDED)["max_sentences"]
        technique = select_technique(
            runtime.techniques, text, route, max_questions=style["max_questions"],
            allow_advice=style.get("allow_advice", True),
        )
        vision_hint = visual_delivery(_current_affect_state(ctx), text, route)
        voice_hint = ctx.get("voice_delivery")
        hint = voice_hint or vision_hint
        if (hint == "unhurried" and not _speed(text)
                and not _configured_rate(ctx.get("background", {}).get("speech_rate"))
                and not any(m["kind"] == "preference" and _stored_speech_rate(m["text"]) for m in memories)):
            style["delivery_hint"] = "unhurried"
            if not voice_hint and vision_hint:
                evidence.append({"type": "delivery_rule", "id": "fresh_visual_pacing"})
        kept = [
            s for s in fallback["sentences"]
            if not _question_count(s) or (style["max_questions"] and
                                          _norm(s).strip(_TRAILING_MARKS) not in previous_questions)
        ][:style["max_sentences"]]
        fallback = {**fallback, "sentences": kept or ["我在听。"]}
        rate = _resolved_rate(ctx, text, memories)
        strategy = reply_strategy(text, route, style, rate, style.get("delivery_hint"))
        selected = _select_memories(memories, text)
        evidence.extend({"type": "confirmed_memory", "id": item["memory_id"]}
                        for item in selected if item.get("memory_id"))
        context = {"text": text, "route": route, "history": history,
                   "reply_mode": mode,
                   "summary": summary_fields,
                   "memories": [{"kind": item["kind"], "text": item["text"][:300]} for item in selected],
                   "observations": _observation_context(ctx),
                   "device_status": device_status,
                   "reply_style": style,
                   "strategy": strategy,
                   "background": {"speech_rate": rate}}
        if goal_revision is not None:
            context["goal_revision"] = goal_revision
        if archived["history"] or archived["summary"]:
            context["archived_evidence"] = archived
        earlier = _earlier_user_turns(ctx, text)
        if earlier:
            context["earlier_user_turns"] = earlier
        if technique.card is not None:
            reviewed_fallback = technique.card.get("fallback")
            if (reviewed_fallback and len(reviewed_fallback) <= style["max_sentences"]
                    and sum(_question_count(s) for s in reviewed_fallback) <= style["max_questions"]
                    and not any(_norm(s).strip(_TRAILING_MARKS) in previous_questions for s in reviewed_fallback)):
                fixed = {**fallback, "sentences": list(reviewed_fallback)}
                if not _invalid_candidate(fixed, _limits(runtime.policy)) and not _hard_violation(fixed):
                    fallback = fixed
            context["technique"] = {
                key: technique.card[key]
                for key in ("id", "name_zh", "definition", "allowed_moves", "forbidden_moves",
                            "scripts", "fidelity_checks", "contraindications")
            }
        if route in ("listen", "clarify"):
            # A loaded draft catalog with no eligible card keeps ordinary dialogue.
            # An unreadable catalog uses the project's pre-reviewed fallback.
            active_technique = technique if technique.card is not None else None
            if runtime.techniques.cards:
                outcome, reason = _candidate_result(
                    runtime, context, fallback, cancelled, ctx.get("provider_deadline"),
                    mode=mode, technique=active_technique,
                )
            else:
                outcome, reason = fallback, "technique_unavailable"
            if reason == "approved":
                fidelity = "pass" if active_technique is not None else "not_applied"
            else:
                fidelity = "fallback"
                outcome = _continue_after_fallback(outcome, reason, history)
    # Fixed replies and model fallbacks use the brief limits.
    checked = _gate(outcome, _limits(runtime.policy, mode if reason == "approved" else BRIEF))
    if reason == "approved" and checked != outcome:
        fidelity, reason = "fallback", "output_gate"
    outcome = checked
    _checkpoint(cancelled)
    _record_decision(runtime, reason)
    provider = getattr(runtime.generate, "__self__", None)
    model = getattr(provider, "model", "configured_adapter" if runtime.generate else None)
    trace_decision(ctx, started, route, reason, outcome, model if reason == "approved" else None,
                   strategy=strategy, evidence=evidence,
                   technique=technique or select_technique(runtime.techniques, text, route), fidelity=fidelity)
    _checkpoint(cancelled)
    return outcome
