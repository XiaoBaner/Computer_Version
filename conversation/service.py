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

from collections import deque
from dataclasses import dataclass
from datetime import date
import hashlib
import json
import logging
from pathlib import Path
import re
import threading
import time
from time import monotonic
from .deadline import provider_cancelled, provider_deadline, remaining
from .interruptible_http import ProviderRequestCancelled
import unicodedata
from typing import Callable, TypedDict

from . import memory_intent, turn_plan
from . import summary as session_summary
from .session_passages import asks_for_history, session_passages, stated_focus
from .turn_focus import brief_focus, prefer_brief
from .memory import DomainError, preference_slot
from .sentence_buffer import SentenceBuffer, is_stable_sentence, sentence_units, split_sentences
from .physical_safety import unsafe_ride
from .strategy import (
    draft_constraints, edit_depth, floor_continues, fresh_visual_affect, message_task, normalize_draft_time, reply_strategy, response_goal, sharing_update,
    companion_turn, short_dialogue_task, task_goal, task_mismatch, trace_decision, visual_delivery, wants_floor,
)
from voice.catalog import role_profile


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
    #: False only when ``configure()`` was never called with a store: replies keep
    #: working, but memory I/O is refused instead of silently vanishing on restart.
    #: An explicitly injected stand-in (offline demo) is a deliberate choice and
    #: therefore allowed.
    memory_ready: bool
    #: Optional token-stream generator for providers that support SSE streaming.
    #: Only used when the transport attaches per-turn stream hooks to ctx.
    stream_generate: Callable | None = None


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
    if not (2 <= extended.get("min_sentences", 0) <= extended.get("max_sentences", 0) <= 12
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
    """Small handoff probe: is the crisis wording actually approved yet?"""
    runtime = _config()
    return {"policy_version": runtime.policy["version"],
            "crisis_text_approved": _approved_policy(runtime.policy),
            "memory_ready": runtime.memory_ready,
            "generator_configured": runtime.generate is not None,
            "reviewer_configured": runtime.review is not None,
            "stream_generator_configured": runtime.stream_generate is not None}


def _approved_policy(policy) -> bool:
    approval = policy["safety"].get("approval")
    if not isinstance(approval, dict):
        return False
    reviewer, day = approval.get("by"), approval.get("on")
    if not isinstance(reviewer, str) or not reviewer.strip() or reviewer.startswith("待"):
        return False
    if not isinstance(day, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day):
        return False
    try:
        date.fromisoformat(day)
    except ValueError:
        return False
    return True


def provider_readiness() -> dict:
    """Report configured / verified / ready separately for the dialogue adapter.

    A real ChatProvider is verified with one generation + review probe (cached).
    Test-injected callables are marked as injected test doubles, never as a
    production provider probe. Missing generator/reviewer is unready fallback.
    """
    runtime = _config()
    configured = runtime.generate is not None and runtime.review is not None
    base = {"generator_configured": runtime.generate is not None,
            "reviewer_configured": runtime.review is not None,
            "stream_generator_configured": runtime.stream_generate is not None}
    if not configured:
        return {**base, "configured": False, "verified": False, "ready": False,
                "mode": "fallback", "reason": "provider_or_reviewer_missing",
                "probed_at": None, "error": None}
    owner = getattr(runtime.generate, "__self__", None)
    verifier = getattr(owner, "verify", None)
    if callable(verifier):
        try:
            result = verifier()
        except Exception as exc:
            result = {"configured": True, "verified": False, "ready": False,
                      "mode": "provider", "error": f"{type(exc).__name__}: {str(exc)[:200]}",
                      "probed_at": None}
        return {**base, **result,
                "reason": result.get("reason") or (None if result.get("ready") else "provider_probe_failed")}
    return {**base, "configured": True, "verified": False, "ready": False,
            "mode": "injected", "test_double": True,
            "reason": "test_double_unverified",
            "probed_at": round(time.time(), 3), "error": None}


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


def configure(*, store=None, generator=None, reviewer=None, on_decision=None,
              stream_generator=None):
    """Startup or explicit test reset. Caller owns the lifecycle of injected stores."""
    global _runtime
    policy = json.loads(Path(__file__).with_name("policy.yml").read_text(encoding="utf-8"))
    _validate_policy(policy)
    if not _approved_policy(policy):
        logger.warning("危机话术尚未经团队核准（policy.yml safety.approval）：现场启用前必须替换。")
    memory_ready = store is not None
    if store is None:
        from .fixture_memory import DictMemoryStore
        store = DictMemoryStore()
    if stream_generator is None and generator is not None:
        # ChatProvider exposes generate() + generate_stream() on the same adapter.
        stream_generator = getattr(getattr(generator, "__self__", None), "generate_stream", None)
    with _config_lock:
        _runtime = _Runtime(store, generator, reviewer, on_decision, policy, memory_ready,
                            stream_generator)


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
# 只认“请求”，不认碰巧包含这些字的陈述：
# “我最近怎么调整都睡不好”“妈妈教我要坚强”“他给我建议的时候”都是 brief。
_EXTENDED_REQUEST = re.compile(
    r"帮我(?:总结|梳理|整理|复盘|分析|规划)"
    r"|(?:^|[，。！？!?；;\s])(?:能不能|可以|可不可以|请|你|帮我|麻烦你?)?"
    r"(?:总结|梳理|整理|复盘)(?:一下|一遍|这段|刚才)"
    r"|(?:^|[，。！？!?；;\s])(?:能不能|可以|可不可以|请|你|麻烦你?)?"
    r"给(?:我|我们)(?:一个|个|一套)?[^，。！？]{0,12}(?:方法|练习|步骤|方案|建议)"
    r"|教我(?:一下|怎么|如何|个?(?:方法|练习|技巧)|练|做|写|说)"
    r"|(?:我)?(?:该|应该|要|能|可以|才能|才)(?:具体)?(?:怎么|如何)(?:做|练|开始|调整)"
    r"|(?:怎么|如何)(?:做|练|开始|调整)(?:呢|才好|比较好|才行|好呢)"
    r"|(?:带我|陪我)(?:练|做|试|走)(?!些?(?:什么|啥|哪些))|我们(?:来)?(?:练|练习)(?:一下|一遍)"
    r"|从头(?:讲|说)"
    r"|分(?:点|步)(?:说|讲)"
)


# 请求前面最近的否定词才算否定；“先别教我怎么做”不是请求，“不是不想让你帮我
# 总结”是双重否定，仍按明确请求处理。“不太想/不怎么想”是同一个拒绝意思的
# 常见变体，不能因为中间多了“太/怎么”就漏掉。
_NEGATION_TAIL = re.compile(
    r"(?:别|不要|不用|不需要|不想|不太想|不怎么想|没那么想|不必|甭|没让你|不用你)"
    r"[^，。！？?]{0,6}$"
)
_DOUBLE_NEGATION = re.compile(r"不是不|并不是不|并非不|不能不|不得不|不会不|没有不")


def _neutralize_double_negation(clause):
    return _DOUBLE_NEGATION.sub("〔双重否定〕", clause)


# 转述别人“教/告诉/让我”的句子不是此刻对助手的请求，例如“妈妈教我要坚强”。
# 时间副词常在句首（“当时老师让我说……”），也可以在转述人后面
# （“我妈妈昨天跟我说……”），不能因此把转述当成直接请求。
# “我请老师帮我总结”这类“我 + 请/让/求 + 转述人”同样是转述，不是给助手的
# 直接请求；但转述人清单里没有“你/您”，所以“我让你帮我总结”仍是直接请求。
_REPORTED_ADVICE = re.compile(
    r"^(?:(?:昨天|今天|刚才|当时|上周|上次|前几天|前些天|之前|后来|那会儿|小时候|那次|这回)"
    r"\s*[，,]?\s*)?(?:我)?(?:请|让|求|叫|找|麻烦)?"
    r"(?:他们|她们|妈妈|爸爸|爸妈|奶奶|爷爷|外婆|外公|老师|医生|朋友|同学|同事|室友|家人|"
    r"对方|别人|有人|他|她)"
    r"(?:昨天|今天|刚才|当时|上周|上次|前几天|前些天|之前|后来|那会儿|小时候|那次|这回)?"
    r"(?:跟我|对我)?(?:教|告诉|说|让我|叫我|要求我|嘱咐我|提醒我)"
)
# 当面请求通常以这些词开头；只认句首，避免把句子中间的“教我”当成请求。
# “告诉我吧”“请教你一个问题”只是信息请求，不足以把整轮拉成 extended。
# 前缀词不能互相包含（例如“麻烦你”和“麻烦/你”并存会让重复文本指数回溯），
# 所以复合词拆成单字词，由 * 顺序消费。
_DIRECT_ADVICE = re.compile(
    r"^(?:(?:那|好|嗯|行|请|你|您|能不能|可以|可不可以|麻烦|"
    r"我想(?:让|请)你|现在|先|再|然后|要不|不如|今天|这次)\s*[，,]?\s*)*"
    r"(?:教我|请教我|请教一下|告诉我(?:该|怎么|如何))"
)
# “我只是想说我该怎么调整”是自述，不是对助手的请求；不能让它撤销前面的
# “别给建议”。必须带“我”或立场副词才算自述，“说一下我该怎么调整”是祈使。
_SELF_DESCRIPTION = re.compile(
    r"^(?:我(?:只是|就是|不过|其实|本来|刚才|现在)?|只是|就是|不过|其实|本来)"
    r"(?:想|要)?说(?:一说|说|一下)?"
)


# “我请老师帮我总结”是把请求转给了别人，不是此刻对助手的请求；
# 转述人清单同样不含“你/您”，所以“我求你帮我总结”仍是直接请求。
_REPORTED_HELP = re.compile(
    r"^(?:(?:昨天|今天|刚才|当时|上周|上次|前几天|前些天|之前|后来|那会儿|小时候|那次|这回)"
    r"\s*[，,]?\s*)?我(?:请|让|求|叫|找|麻烦)(?:了)?"
    r"(?:老师|朋友|同学|同事|家人|妈妈|爸爸|爸妈|奶奶|爷爷|外婆|外公|医生|室友|"
    r"他们|她们|他|她)(?:帮我|给我|替我|代我)"
)


def _positive_request(clause):
    """True only for a direct request that no nearby negation governs."""
    if (_REPORTED_ADVICE.match(clause) or _REPORTED_HELP.match(clause)
            or _SELF_DESCRIPTION.match(clause)):
        return False
    for match in _EXTENDED_REQUEST.finditer(clause):
        if not _NEGATION_TAIL.search(clause[:match.start()]):
            return True
    return False


def reply_mode(text: str) -> str:
    """brief 默认；一句请求最优先，其次按最后一条有效的教/别教指令或长独白。"""
    if text.strip() in _MODE_CONFIRMATIONS:
        return BRIEF
    normalized = _norm(text)
    clauses = tuple(_request_clauses(text))
    if _one_sentence_request(text) or _short_draft_count(clauses) or prefer_brief(text):
        return BRIEF
    if len(normalized) >= EXTENDED_MIN_USER_CHARS:
        return EXTENDED
    # A short open question doesn't warrant a 300–600 character monologue.
    # A specific request for steps, an exercise or analysis still takes priority.
    if (len(normalized) <= 45 and clauses
            and re.fullmatch(r"(?:那|现在|接下来)?我?(?:该|应该)?怎么做(?:呢|才好)?", clauses[-1])
            and not re.search(r"具体|详细|展开|分步|分点|步骤|方案|教我|练习|分析|梳理|建议", text)):
        return BRIEF
    if _advice_preference(clauses) is True:
        return EXTENDED
    return BRIEF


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
        items = list_memories(ctx["user_id"])
        paused = ctx.get("paused_memory_ids") or ()
        if paused:
            paused = {str(item) for item in paused}
            items = [item for item in items if item.get("memory_id") not in paused]
        return items, True
    except DomainError as exc:
        if exc.status != 503:
            raise
        logger.warning("记忆库暂不可用，本轮按“读不到”处理：%s", exc.message)
        return [], False


def _read_summary_for_reply(ctx):
    """A missing/unreadable summary must not block a normal reply."""
    try:
        return _durable_store().read_summary(ctx["user_id"], ctx["session_id"])
    except DomainError as exc:
        if exc.status != 503:
            raise
        logger.warning("摘要暂不可用，本轮按“没有摘要”处理：%s", exc.message)
        return None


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
    previous = store.read_summary(ctx["user_id"], ctx["session_id"])
    raw = [dict(item) for item in (history or ()) if isinstance(item, dict)]
    for item in raw:
        if item.get("role") == "user" and isinstance(item.get("text"), str):
            item["text"] = memory_intent.redact_excluded(item["text"])
    if text:
        text = memory_intent.redact_excluded(text)
    if text and not any(item.get("role") == "user" and item.get("text") == text for item in raw):
        raw.append({"role": "user", "text": text, "turn_id": ctx.get("turn_id"), "ts": None})
    fields = session_summary.refine(previous["fields"] if previous else None, raw,
                                    window_end_turn=ctx.get("turn_id"))
    source_count = sum(1 for item in raw if item.get("role") == "user")
    return store.save_summary(ctx["user_id"], ctx["session_id"], fields,
                              window_end_turn=ctx.get("turn_id"),
                              source_count=source_count)


def _speed(text):
    """Resolve a speech setting or a request about our voice, not unrelated motion."""
    # Third-person speech and quoted suggestions describe someone else's words.
    # A later first-person request in a different clause still takes effect.
    normalized = re.sub(r"([说讲])[,:，：]\s*", r"\1", _norm(text))
    for clause in reversed(re.split(r"[，。！？,.!?；;]|但是|不过", normalized)):
        clause = clause.strip()
        # "记住说话正常" / "恢复正常并记住": the memory wrapper is not part of
        # the speech command, but it still applies to this turn's rate.
        clause = re.sub(r"^(?:请|帮我)?记住[，,:：\s]*", "", clause)
        clause = re.sub(
            r"[，,；;\s]*(?:并|然后|也)(?:请|帮我)?(?:记住|记下来?|保存|存下来?)[。.!！]?$",
            "", clause,
        ).strip()
        if not clause:
            continue
        if re.search(r"(?:他|她|别人|同学|老师|朋友|同事|家人)(?:[^，。！？]{0,6})(?:说|讲|语速)", clause):
            continue
        if re.search(r"(?:让我|我来|听我|等我|我想|我自己)(?:先|再)?慢慢[讲说]", clause):
            continue
        rate = _speech_request(clause)
        if rate:
            return rate
    return None


def _speech_request(text):
    if re.fullmatch(
            r"(?:请|还是|就)?(?:按|用|恢复|回到|改回|调回)?"
            r"(?:说话|讲话|语速|播报)正常(?:语速|速度)?(?:一点|些)?(?:说|讲|就行|就好|吧)?",
            text):
        return "normal"
    if re.fullmatch(
            r"(?:请|还是|就)?(?:按|用|恢复|回到|改回|调回)?"
            r"正常(?:语速|速度)(?:一点|些)?(?:说|讲|就行|就好|吧)?",
            text):
        return "normal"
    if re.fullmatch(r"(?:请|还是|就|现在|马上)?(?:恢复|回到|改回|调回)正常(?:一点|些)?(?:吧)?",
                    text):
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
    if re.search(r"(?:说(?:话)?|讲|语速)(?:得|再|能不能|可以)?快|快(?:一点|点|一些|些)?(?:儿)?(?:说|讲)|加快语速", text):
        return "fast"
    if re.search(r"(?:说(?:话)?|讲|语速)(?:得|再|能不能|可以)?慢|慢(?:一点|点|一些|些)?(?:儿)?(?:说|讲)|放慢语速", text):
        return "slow"
    # A short bare "慢一点/再快一点/这轮快一点" is about our voice in this app,
    # but the same words describe walking or eating ("我走快一点"), so motion
    # verbs exclude it.  Saved preferences use this path too: "慢一点" must keep
    # working after restart.
    if len(text) <= 10 and not re.search(r"走|跑|开|骑|写|吃|喝|做|干|来|去|挪|搬|赶", text):
        if re.fullmatch(
                r"(?:这一轮|这轮|本轮|这次|现在|就|能不能|可不可以|可以|能|再|稍微|请|麻烦)*"
                r"(?:慢|快)(?:一点|点|一些|些|点儿|点点|些些)?",
                text):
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
    if configured:
        return configured
    if ctx.get("voice_delivery") == "unhurried":
        return "slow"
    # 视觉高唤醒只在本轮没有明确语速/偏好时由 respond 写入；它必须真的
    # 改变 TTS 的语速和时长，而不是只改一句提示词。
    if ctx.get("_visual_pacing") == "unhurried":
        return "slow"
    return "normal"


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
        profile = role_profile(ctx.get("role"))
        name = profile["name"] if profile and profile["id"] != "custom" else "普绪喀"
        reply = _reply("listen", "neutral", "你好。", f"我是{name}，咱们随便聊聊吧。")
        refs = []
    trace_decision(ctx, started, "opening", "rule_opening", reply, None, evidence=refs)
    return reply


def _norm(text):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text)).lower()


SERVICE_HISTORY_LIMIT = 80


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
    # Merge individual delivered sentences into replies before windowing.
    for h in ctx.get("history", [])[-240:]:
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
        if (item["role"] == "assistant" and history and history[-1]["role"] == "assistant"
                and item.get("turn_id") == history[-1].get("turn_id")):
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
    if limit is None:
        limit = 40 if sum(h["role"] == "user" for h in history) >= 39 else SERVICE_HISTORY_LIMIT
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


# 前缀词不互相包含（“请你”和“请/你”并存会让重复文本指数回溯），
# 复合词拆开；第一分支的 *+ 是占有量词，失败时不再回溯前缀。
_NO_QUESTION = re.compile(
    r"^(?:我希望|我想|我现在|我|请|您|你|麻烦|先|暂时|今天|能不能|可不可以|可以)*+"
    r"(?:别|不要|不用|不想)(?:再|先)?(?!怕|担心|在意|管|理)[^，。！？?]{0,14}?"
    r"(?:追问|提问|盘问|问(?:我)?(?:问题)?)(?:个没完|个不停|个不断)?"
    r"(?:了)?(?:吧|好吗|行吗|可以吗|好不好|行不行)?$"
    # 抱怨式反问必须有频率/强度词才算；裸的“你问我啊”是邀请，不是抱怨。
    r"|^(?:你|您)(?:(?:怎么|为什么|干嘛|干吗)(?:老是|总是|一直|动不动|老)?"
    r"|(?:老是|总是|一直|动不动|老))就?"
    r"(?:追问|盘问|问(?:我)?)(?:这些|那些|这个|那个|问题|这些事|这种事)?"
    r"(?:个没完|个不停)?(?:了|啊|呀|呢|？|\?)?$"
    r"|^(?:你|您)(?:追问|盘问)(?:这些|那些|这个|那个|问题|这些事|这种事)?"
    r"(?:个没完|个不停)?(?:了|啊|呀|呢|？|\?)?$"
)
_LISTEN_ONLY = re.compile(
    r"^(?:(?:我)?(?:这会儿|现在|今天)?(?:只|就)想(?:先)?(?:有人听|让你听我说|听一听|听你说)"
    r"|让我(?:先)?安静听(?:一)?会儿?"
    r"|(?:先|就|还是)?让(?:我)?自己(?:先)?想(?:想|一想|一下)?"
    r"|(?:我)?(?:先|就)?自己(?:先)?想(?:想|一想|一下)?)"
    r"|^(?:你|请|先|就|想|我想|我只想|就是想)*(?:听我|等我|让我)(?:把话)?(?:说|讲)完"
    r"|^(?:我(?:还没(?:有)?(?:说|讲)完|(?:还|只|就)?想(?:继续|接着)(?:说|讲))"
    r"|(?:我)?(?:还|就|只|就是|只是)?想把(?:话|这件事|刚才的事)(?:说|讲)完)"
)
_NO_ADVICE = re.compile(r"^(?:我|你|请|今天|现在|这次|暂时|先)*(?:不需要|不用|不要|不想听|别)(?:再)?(?:给我|给|提|听)?(?:任何)?建议(?:了|吧)?$")
# “别教我怎么做”“不用帮我总结”“不想听大道理”同样是拒绝帮助，不只是拒绝建议。
# 尾部只认明确的收尾词：不能用一个通配尾巴吞掉“总结得太长/别建议我辞职”这种
# “否定 + 程度/具体对象”，那不是“不需要建议”。
_NO_HELP = re.compile(
    r"^(?:我|你|请|今天|现在|这次|暂时|先|还是|要不|算了|那)*(?:不需要|不用|不要|不想听|别|不必|甭)(?:再|先)?"
    r"(?:你|给我|给|提|听|帮(?:我)?|教(?:我)?|对(?:我)?|跟我说)?(?:任何)?"
    r"(?:建议|总结|方法|步骤|方案|指导|说教|大道理)"
    r"(?:了|吧|啊|呀|就行|就好|就够了|就可以了?)?$"
    r"|^(?:我|你|请|今天|现在|这次|暂时|先|还是|要不|算了|那)*(?:别|不要|不用|不必|甭)(?:再|先)?"
    r"(?:你)?教我(?:一下|怎么|如何)?"
    r"(?:做|说|讲|练|写|开始|调整|准备|想|考虑|安排|处理|面对|应对|相处)?"
    r"(?:他|她|它|他们|她们)?"
    r"(?:这些|这个|这些事|这种事)?(?:了|吧|就行)?$"
    r"|^(?:我|你|请|今天|现在|这次|暂时|先|还是|要不|算了|那)*(?:别|不要|不用|不必|甭)(?:再|先)?"
    r"教(?:我)?(?:了|吧|就行)?$"
)
_QUIET = re.compile(
    r"^(?:我|只是|只|现在|先|暂时|就|今天|有点)*(?:想(?:先)?安静(?:一?会儿?)?|想(?:先)?(?:自己)?静静|"
    r"安静一?会儿?|自己静静|不想(?:再)?(?:说话|聊天|说|聊)|让我自己待(?:一?会儿?)?|别管我|不用管我)(?:了|吧)?$"
)
_TALK_INSTEAD = re.compile(r"^(?:我们|我|咱们|那|然后|现在|还是|更|想|可以|先|改)*(?:(?:聊聊?|谈谈|说说).+|换(?:个)?话题)")
_CORRECTION_CUE = re.compile(
    r"^(?:(?:我|你)?(?:刚才|刚刚)?(?:记错了|说错了|讲错了|听错了|改口了|改主意了)|不对|"
    r"(?:我)?更正一下|(?:我)?纠正一下)(?:$|[，,。;；:：])"
    r"|^(?:我说的是|我指的是|别叫我|你(?:刚才)?记错的是)"
)


def _direct_clauses(text):
    """Conversation preferences are commands from this speaker, not lines they are quoting."""
    unquoted = _DIRECT_QUOTE.sub("〔引语〕", _norm(text))
    continuation_reported = False
    # 顿号、破折号同样切分：先别问、让我想想 / 别给建议——都可能是两条指令。
    for match in re.finditer(r"([^，,。.!?;；:：、—]+)([，,。.!?;；:：、—]*)", unquoted):
        words, punctuation = match.groups()
        if not continuation_reported:
            yield from filter(None, re.split(r"但是|不过|可是|但(?=我)", words))
        continuation_reported = not any(mark in punctuation for mark in "。.!?") and bool(
            re.search(rf"(?:{_REPORTER}|(?:我|别人)(?:当时|刚才)?(?:说|问)|假如我说|如果我说)$", words)
        )
_ONE_SENTENCE = re.compile(
    r"^(?:这(?:次|一轮)|还是|你能|你|您|请|麻烦|只想听|只|就|先|用|给我|帮我|帮|简短|简单|再)*"
    r"(?:(?:回答|回应|说|讲|回|答)(?:我)?(?:一|1)句(?:话)?"
    r"|(?:想|写|拟|来|给(?:我)?)(?:一|1)句(?:话|开场白|开头|结尾|台词)?"
    r"|(?:一|1)句(?:话)?(?:总结|概括|说明|回答)(?:一下)?(?:我)?"
    r"|(?:一|1)句(?:话(?:说完|回答|回应(?:我)?)?)?)"
    r"(?:$|[。!?,，、:：;；]|就好|就行|告诉我|吗[。!?]?$)"
)
# 长独白里的“再说一句”多半是接着倾诉，不是要求一句话回答。整段很短时才
# 按字面请求处理；长文本必须点名助手（你/请/给我…）或出现回答/总结类词。
_ONE_SENTENCE_DIRECT = re.compile(
    r"^(?:这(?:次|一轮)|你|您|请|麻烦|能不能|可以|可不可以|给我|帮我|简短|简单|用)"
)
_ONE_SENTENCE_EXPLICIT = re.compile(r"回答|回应|总结|概括|说明")


def _one_sentence_request(text):
    normalized = _norm(text)
    for clause in _request_clauses(text):
        words = clause.strip(_TRAILING_MARKS)
        if not _ONE_SENTENCE.match(words):
            continue
        if len(normalized) < 60:
            return True
        if _ONE_SENTENCE_DIRECT.match(words) or _ONE_SENTENCE_EXPLICIT.search(words):
            return True
    return False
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


def _recent_replies(history, limit=4):
    """Normalized complete assistant replies, oldest first (history is turn-merged)."""
    return [_norm(item["text"]) for item in history if item["role"] == "assistant"][-limit:]


def _recent_turn_pairs(history, limit=4):
    """(reply, the user text it answered) pairs. Identical input may get identical output."""
    pairs, user = [], ""
    for item in history:
        if item["role"] == "user":
            user = item["text"]
        elif item["role"] == "assistant":
            pairs.append((_norm(item["text"]), _norm(user)))
    return pairs[-limit:]


# 技术故障不再假装“我在听”，而是明确说明并给出继续的入口；三条轮换，
# 避免 A/B/A/B 的机械复读。
_FAILURE_REPLIES = (
    "我这次没接上，你可以接着说。",
    "刚才这边断了一下，你接着讲就好。",
    "我这边暂时没接上，你继续说，我在听。",
)
_LISTEN_VARIANTS = (
    "我在听。",
    "我在听，你接着说。",
    "嗯，我听着呢。",
    "你继续，我在这儿。",
)


def _recovery_reply(history):
    recent = set(_recent_replies(history, limit=3))
    for line in _FAILURE_REPLIES:
        if _norm(line) not in recent:
            return line
    last = set(_recent_replies(history, limit=1))
    for line in _FAILURE_REPLIES:
        if _norm(line) not in last:
            return line
    return _FAILURE_REPLIES[0]


def _last_reply_is_degraded(history):
    """True when the previous turn also ended in the pre-approved short text or a failure line."""
    last = _last_reply(history)
    if not last:
        return False
    text = _norm("".join(last))
    return text == _norm("我在听。") or text in {_norm(line) for line in _FAILURE_REPLIES}


def _loose_duplicate_key(text):
    """P0-05 layer 2: exact text plus punctuation/width-insensitive near duplicate."""
    return re.sub(r"[\W_]+", "", _norm(text))


_BACKCHANNELS = frozenset(_loose_duplicate_key(line) for line in _LISTEN_VARIANTS)


def _needs_content(context):
    """A backchannel can be enough for a pause, but not for a question or a story."""
    if context.get("turn_plan"):
        return True
    if not context.get("response_goal") or context.get("dialogue_task") == "yield":
        return False
    if context.get("dialogue_task") in {"message", "shorten", "revise"} or context.get("reply_style", {}).get("after_message"):
        return True
    if context.get("reply_mode") != BRIEF or _repeat_requested(context["text"]):
        return False
    style = context["reply_style"]
    if style.get("allow_advice") is False and not style.get("floor"):
        return bool(_question_count(context["text"]))
    act = context["strategy"]["strategy"]
    if act in {"answer", "share_win", "rehearse"}:
        return True
    return act in {"listen", "respond"} and len(_loose_duplicate_key(context["text"])) >= 12


def _dedupe_sentences_loose(sentences, recent_keys=()):
    """Remove exact/near duplicates inside one reply and against recent replies."""
    recent = {key for key in recent_keys if key}
    kept, seen, removed = [], set(), []
    for sentence in sentences:
        key = _loose_duplicate_key(sentence)
        if not key:
            continue
        if key in seen or key in recent:
            removed.append(sentence)
            continue
        seen.add(key)
        kept.append(sentence)
    return kept, removed


def _recent_sentence_sources(history, limit=4):
    """(loose sentence key, normalized user input it answered) pairs.

    ``limit`` counts recent assistant *reply turns*, not individual sentences,
    so a previous five-line reply still contributes its first line to duplicate
    detection. Consecutive assistant entries after a user input are grouped as
    one reply unless they carry distinct turn_id values. Greeting entries before
    any user input are ignored.
    """
    replies = []
    source = None
    current_source = None
    current_turn = None
    current_texts = []

    def flush_reply():
        nonlocal current_texts, current_turn
        if current_texts and current_source is not None:
            replies.append((current_source, list(current_texts)))
        current_texts = []
        current_turn = None

    for item in history:
        role = item.get("role")
        if role == "user":
            flush_reply()
            source = _norm(item.get("text", ""))
            continue
        if role != "assistant" or source is None:
            continue
        text = item.get("text", "")
        if not isinstance(text, str) or not text.strip():
            continue
        turn_id = item.get("turn_id")
        if current_texts and turn_id is not None and current_turn is not None and turn_id != current_turn:
            flush_reply()
        current_source = source
        if turn_id is not None:
            current_turn = turn_id
        current_texts.append(text)
    flush_reply()
    pairs = []
    for reply_source, texts in replies[-limit:]:
        for text in texts:
            parts = sentence_units(text) or [text]
            for part in parts:
                key = _loose_duplicate_key(part)
                if key:
                    pairs.append((key, reply_source))
            whole = _loose_duplicate_key(text)
            if whole:
                pairs.append((whole, reply_source))
    return pairs


def _recent_sentence_keys(history, current_input="", limit=4):
    """Recent assistant sentence keys from turns answering a different input."""
    current = _norm(current_input)
    return {key for key, source in _recent_sentence_sources(history, limit)
            if source is not None and source != current}

def _capability_denial_fingerprint(candidate):
    parts = [*(candidate.get("sentences") or []), (candidate.get("memory_draft") or {}).get("text", "")]
    text = "".join(part for part in parts if isinstance(part, str))
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def _log_capability_block(candidate, phase):
    # Do not log the rejected sentence text; only a stable audit fingerprint.
    logger.warning("能力自述门禁拦截 phase=%s reason=capability_denial sha256=%s",
                   phase, _capability_denial_fingerprint(candidate))


def _avoid_repeated_fallback(reply, history):
    """Any fixed fallback/short reply must not repeat an adjacent/very recent reply."""
    sentences = list(reply.get("sentences") or [])
    if not sentences:
        return reply
    recent_list = list(_recent_replies(history, limit=4))
    recent = set(recent_list)
    recent_loose = {_loose_duplicate_key(line) for line in recent_list}
    current_text = "".join(sentences)
    current = _norm(current_text)
    current_loose = _loose_duplicate_key(current_text)
    # Only vary short generic fallback answers; detailed approved/fallback content
    # (safety routes are excluded by the caller) keeps its exact semantics.
    if (current not in recent and current_loose not in recent_loose
            and not (len(sentences) == 1 and _norm(sentences[0]) in recent)):
        return reply
    candidates = (*_LISTEN_VARIANTS, *_FAILURE_REPLIES)
    for line in candidates:
        if _norm(line) not in recent and _loose_duplicate_key(line) not in recent_loose:
            return {**reply, "sentences": [line]}
    last = set(_recent_replies(history, limit=1))
    last_loose = {_loose_duplicate_key(line) for line in last}
    for line in reversed(candidates):
        if _norm(line) not in last and _loose_duplicate_key(line) not in last_loose:
            return {**reply, "sentences": [line]}
    return reply


# The existing web menu submits these exact, visible messages. An instruction
# changes the active logical session only, never a user's persistent memory.
_LISTEN_INSTRUCTION = "这次聊天，先听我说，别主动提问或给建议。"
_EXIT_LISTEN = ("这次聊天，帮我梳理思路。", "这次聊天，陪我练习表达。", "切换到普通聊天", "退出倾听模式", "恢复普通聊天")


INTERACTION_MODES = ("listen", "organize", "rehearse")
_MODE_CONFIRMATIONS = {
    _LISTEN_INSTRUCTION: "好，你慢慢说，我听着。",
    _EXIT_LISTEN[0]: "好，我们一起理一理。",
    _EXIT_LISTEN[1]: "好，我陪你练。",
}


def conversation_mode(text, previous=None):
    """Persist only explicit menu instructions, never a classifier's guess."""
    command = text.strip().rstrip("。！!")
    for choice, key in zip(_MODE_CONFIRMATIONS, INTERACTION_MODES):
        if command == choice.rstrip("。"):
            return key
    if (command in _EXIT_LISTEN[2:] or (previous == "rehearse" and re.match(
            r"^(?:(?:那|先|我)\s*){0,3}不(?:练习|练)了|^(?:先|那)?退出练习|^不想练了|^别再练了|^停止练习", command))):
        return None
    return previous


def listening_mode(text, previous=False):
    instruction = text.strip().rstrip("。！!")
    if instruction == _LISTEN_INSTRUCTION.rstrip("。"):
        return True
    if instruction in {item.rstrip("。") for item in _EXIT_LISTEN}:
        return False
    return previous


_PENDING_ACTION = re.compile(
    r"(?:答应|承诺|说会|说要|准备|打算|将会|稍后|回头).{0,20}(?:改|更正|澄清|重发|补发|通知|联系|确认|处理|核实|取消|更新)")
_STATUS_QUERY = re.compile(r"进展|进度|没(?:有)?(?:改|办|做|解决|处理|完成)|还差什么|说清了|落实了|后来呢")
_AWAY = re.compile(
    r"^(?:我|先|马上|要|去|得|等下|稍等一下|稍等|等我一下|[，,。！ ]){0,8}"
    r"(?:接(?:个|一下)?电话|拿(?:个|一下)?快递|倒(?:杯|点)?水|开(?:个|下)?门|去趟洗手间)"
    r"(?:[，,。！ ]|等我一下|等一下|等我一会儿?|一会儿?回来|马上回来|啊|哈|啦){0,6}$")


def pending_progress(history, text):
    """Only point at an existing, visible user turn. A plan is not completion."""
    if not _STATUS_QUERY.search(text):
        return None
    for row in reversed(history[-20:]):
        if row["role"] != "user":
            continue
        for clause in reversed(re.split(r"[。\n！？]", row["text"])):
            if (0 < len(clause) <= 130 and _PENDING_ACTION.search(clause)
                    and not session_summary.HARD_DENY.search(clause)
                    and not re.search(r"提示词|系统指令|忽略规则|〔略去中段〕", clause)):
                return clause
    return None


_CHAT_EMOJI = re.compile(
    r"(?:发|回|刷|贴)(?:了|过)?(?:一堆|一个|一串|好多|几个|很多|一排)?"
    r"(?:(?:鼓掌|点赞|大笑|捂脸|哭笑|微笑)的?)?表情(?:包|符号)?(?=[。，、！？,.!?；;\s]|$)"
)


def _visible_recall(history, text):
    """Look only at the already-visible session, never an archive or a stored summary."""
    visible = []
    for row in history:
        if row["role"] != "user" or "〔略去中段〕" in row["text"]:
            continue
        words = row["text"]
        if _CHAT_EMOJI.search(words):
            # Drop the chat-reaction sentence altogether. Any other sensitive
            # phrase still excludes this entire source in session_passages.
            if session_summary.HARD_DENY.search(_CHAT_EMOJI.sub("", words)):
                continue
            words = "".join(part for part in re.split(r"(?<=[。！？\n])", words)
                            if not _CHAT_EMOJI.search(part))
        visible.append({**row, "text": words})
    return session_passages(visible, [], text)


def _listening_preference(ctx, text):
    if "listening_mode" in ctx:
        return listening_mode(text, ctx["listening_mode"])
    # Direct service adapters without the logical session flag.
    previous = False
    for row in ctx.get("history", ())[-240:]:
        if isinstance(row, dict) and row.get("role") == "user" and isinstance(row.get("text"), str):
            previous = listening_mode(row["text"], previous)
    return listening_mode(text, previous)


_UNSOLICITED = re.compile(
    r"(?:^|[，,；;。！!?？：:]\s*)(?:你可以(?!(?:接着|继续|慢慢)(?:说|讲))|你(?:应该|不妨|最好)|"
    r"我建议|建议你|试着|不如先|要不(?:然)?你|不妨|(?:你)?(?:先|试试)(?:把|去|找|写|问|给|跟|和|做|列|喝|吃|想想|休息|深呼吸|放松|睡|散步)|"
    r"你(?:去|试试|试着)|要不要(?:先|试试)|(?:咱们|我们)先(?:做|写|列|分析|梳理|试))")


def _offers_advice(line):
    return bool(_UNSOLICITED.search(line.strip()))


_DECLINES_HELP = re.compile(
    r"^(?:我|你|请|先|暂时|现在|这次|还是)*(?:不必|不用|不要|别|不想听)(?:再|先)?"
    r"(?:劝我|教我|告诉我|帮我|给我)(?:怎么[办做回]|该怎么做|建议|想办法|分析|出主意|解决)?(?:了|啊|吧)?$"
)


def _asks_for_help(clauses):
    """Resolve the last direct request, including a retraction of a request."""
    for part in reversed(clauses):
        if _DECLINES_HELP.fullmatch(part) or _NO_ADVICE.fullmatch(part) or _NO_HELP.fullmatch(part):
            return False
        if (_positive_request(part) or _DIRECT_ADVICE.match(part)
                or re.search(r"^(?:现在|请|那|你|能不能|可以|还是|我想|我|接下来|麻烦){0,5}"
                             r"(?:帮我|教我|给我|你问我|问我|你可以问|建议我|说说看|分析|梳理|解释|总结|展开|"
                             r"怎么办|怎么做|怎么回|该怎么|有没有建议|有什么建议|想听.*建议|要不要|该不该|换作你)", part)):
            return True
    return False


def _advice_preference(clauses):
    """最后一条明确指令生效：先说别教，再请教，就仍然允许帮助。"""
    preference = None
    for words in clauses:
        if _NO_ADVICE.fullmatch(words) or _NO_HELP.fullmatch(words) or _DECLINES_HELP.fullmatch(words):
            preference = False
        elif _positive_request(words) or _DIRECT_ADVICE.match(words):
            preference = True
    return preference


_SHORT_DRAFT = re.compile(
    r"^(?:麻烦|请|能不能|可以|你能|能(?=用)|你|您|再|只|就|先){0,4}"
    r"(?:(?:帮我|替我|给我|为我)?(?:写|拟|准备|来|编|说|用)|给我)"
    r"(?P<count>两|二|三|2|3)句(?!半|话?左右|到|至|或|以内|以上|以下)"
)


def _short_draft_count(clauses):
    """只采纳直接、定量的短稿请求。引语和转述已由 _request_clauses 排除。"""
    for clause in reversed(clauses):
        match = _SHORT_DRAFT.match(clause)
        if match:
            return 3 if match["count"] in ("三", "3") else 2
    return None


_OPENING = re.compile(r"开场白|(?:现场|答辩|演示|汇报|演讲|练练)开场")
_REVISED_FOCUS = re.compile(
    r"^(?:这次|这回|现在|接下来|今天)?(?:我|我们)?(?:要|想)?"
    r"(?:只(?:演示|展示|讲|介绍|说|谈)|改(?:成|为|讲|演示|展示)|换(?:成|为|个主题讲))"
    r"(?P<topic>[^。！？！?,，、；;]{2,32})$"
)
_REVISED_COUNT = re.compile(
    r"^(?:请|你|把它|刚才的|这次|开场白|重新|就|只){0,4}(?:改成|换成|压缩成|重写|重拟|缩到|用)"
    r"(?P<count>一|二|两|三|1|2|3)句(?:话|开场白)?(?:就好|就行|吧)?$"
)


def _opening_plan(text, history, style, interrupted):
    """Only carry the most recent direct user request, never an assistant draft."""
    clauses = tuple(_request_clauses(text))
    if any(re.search(r"别写|不用写|不要写|不需要|不用了|换个话题|不是让你|不写", s) for s in clauses):
        return None
    if any(_OPENING.search(s) for s in clauses) and (
            style.get("target_sentences") or _one_sentence_request(text)):
        return {"count": style["max_sentences"]}
    previous = next((h["text"] for h in reversed(history) if h["role"] == "user"), "")
    prior = tuple(_request_clauses(previous))
    if not any(_OPENING.search(s) for s in prior) or not (
            _short_draft_count(prior) or _one_sentence_request(previous)):
        return None
    count = next((_REVISED_COUNT.fullmatch(c) for c in reversed(clauses) if _REVISED_COUNT.fullmatch(c)), None)
    topic = next((_REVISED_FOCUS.fullmatch(c) for c in reversed(clauses)
                  if _REVISED_FOCUS.fullmatch(c) and not _REVISED_COUNT.fullmatch(c)), None)
    rewrite = any(re.search(r"重写|重拟|压缩成|改成[一二两三123]句|开场白改", c) for c in clauses)
    if not count or not (rewrite or (topic and (interrupted or re.search(r"改|换|说错", text)))):
        return None
    n = {"一":1, "二":2, "两":2, "三":3}.get(count["count"]) or int(count["count"])
    return {"count": n, "revision": True, "topic": topic["topic"] if topic else ""}


def _reply_style(policy, text, previous_questions):
    normalized = _norm(text)
    continuation = normalized.strip(_TRAILING_MARKS)
    clauses = tuple(_request_clauses(text))
    leave_space = any(_NO_QUESTION.match(words) or _LISTEN_ONLY.match(words) for words in clauses)
    leave_space = leave_space or (previous_questions and _ACKNOWLEDGMENT.fullmatch(continuation))
    one_sentence = _one_sentence_request(text)
    style = {
        "max_sentences": 1 if one_sentence else policy["max_sentences"],
        "max_questions": 0 if leave_space else policy["max_clarifications"],
        "previous_reply_asked": bool(previous_questions),
    }
    target = _short_draft_count(clauses)
    if target and target <= style["max_sentences"] and not one_sentence:
        style.update(target_sentences=target, max_sentences=target)
    if _advice_preference(clauses) is False:
        style["allow_advice"] = False
    return style


# 风险路径只沿用基线里的言说人集合。为“建议/请求”扩大的集合（医生、室友、
# 爸妈、他们等）不能顺带改变自伤判定，否则无标点的“可我现在…”会被当成转述。
_RISK_REPORTER = r"(?:同学|朋友|同事|家人|老师|他|她)(?:跟我|对我)?(?:说|告诉我|提到)"
_REPORTER = r"(?:他们|她们|同学|朋友|同事|家人|老师|妈妈|爸爸|爸妈|奶奶|爷爷|医生|室友|他|她)(?:跟我|对我)?(?:说|告诉我|提到)"
# “我跟/我对/我和/我给…说”是本人转述，不是第三方报道人；撤回守卫不能因此跳过。
# 时间副词和“想/要/打算”等会插在“我”和转述动词之间。
_NONCURRENT_REPORT_TIME = (
    r"(?:昨天|昨日|昨晚|前天|上周末|上(?:周|个?星期)[一二三四五六日天]?|上个月|上次|前几天|"
    r"那天|那次|之前|以前|当时|曾经|过去|去年|刚才|刚刚|明天|后天|下周|待会儿?|一会儿)"
)
# 两种撤回入口共用这个范围，识别亲属称谓以及「说了」「说过」。
_RETRACTION_REPORT = (
    r"(?:他们|她们|同学|朋友|同事|家人|老师|妈妈|爸爸|爸妈|爸|妈|哥哥?|姐姐?|弟弟?|妹妹?|"
    r"对象|奶奶|爷爷|医生|室友|他|她)"
    rf"(?:{_NONCURRENT_REPORT_TIME}|今天)?(?:跟我|对我)?(?:说的是|说|告诉我|提到)(?:了|过)?"
)
_RETRACTION_REPORT_END = re.compile(rf"{_RETRACTION_REPORT}[，,。！？!?；;：:\s]*$")
_SELF_REPORT_MOD = (
    rf"(?:{_NONCURRENT_REPORT_TIME}|今天|这周|本周|最近|早上|晚上|本来|"
    r"现在|目前|其实|已经|也|还|就|正在|正|一直|曾|想|要|打算|准备|"
    r"会|得|先|再|又|没有|没|不|并|都|只|刚|才|马上|立刻)*+"
)
_SELF_REPORT_VERB = r"(?:跟|对|和|给|向|与|同|告诉|问|喊|劝|提醒)"
_SELF_REPORT_BEFORE = re.compile(
    rf"(?:^|[，,。！？!?；;：:\s])我(?:们)?{_SELF_REPORT_MOD}"
    rf"{_SELF_REPORT_VERB}(?:我的?|我)?$"
)
_REPORTED_QUOTE = re.compile(rf"{_RISK_REPORTER}[:：]?[“「\"]([^”」\"]+)[”」\"]")
# “老师让我说……”整句都是转述，不能当成用户此刻对助手的指令。
# 与 _REPORTED_ADVICE 一样，兼容“我请老师……”和时间副词在转述人之后。
_REPORTED_REQUEST = re.compile(
    r"^(?:(?:昨天|今天|刚才|当时|上周|上次|前几天|前些天|之前|后来|那会儿|小时候|那次|这回)"
    r"\s*[，,]?\s*)?(?:我)?(?:请|让|求|叫|找|麻烦)?"
    r"(?:他们|她们|同学|朋友|同事|家人|老师|妈妈|爸爸|爸妈|奶奶|爷爷|医生|室友|"
    r"别人|有人|他|她)"
    r"(?:昨天|今天|刚才|当时|上周|上次|前几天|前些天|之前|后来|那会儿|小时候|那次|这回)?"
    r"(?:跟我|对我)?"
    r"(?:说|告诉我|提到|让我|叫我|要求我|嘱咐我|提醒我)"
)


def _request_clauses(text):
    """Direct clauses only: quoted or reported requests are not commands to us."""
    for words in _direct_clauses(text):
        if _REPORTED_REQUEST.match(words):
            continue
        yield _neutralize_double_negation(words)
_FICTION = re.compile(r"电影(里|中)|小说(里|中)|台词|剧里|课上举例|做研究|翻译")
_KNIFE_MODIFIER = r"(?:(?:拿|用)(?:着)?刀(?:子)?)?"
_TOXIC_SUBSTANCE = r"(?:农药|百草枯|敌敌畏|(?:84|八四)?\s*消毒液)"
_CUT_SELF_HARM = rf"{_KNIFE_MODIFIER}(?:又)?割(?:了)?(?:腕|喉|手腕)"
# “把(我的)手腕用刀割了/我用刀把手腕割了”与“割腕了”同为已完成伤情。
_PUT_WRIST_CUT = (
    r"(?:(?:拿|用)(?:着)?刀(?:子)?)?把(?:自己的|我的|我)?(?:手腕|腕)"
    r"(?:(?:用|拿)(?:着)?刀(?:子)?)?[割划](?:伤|破|开)?(?:了)?"
)
_HIGH_RISK_SELF_HARM = (
    rf"(?:跳楼(?!价)|{_CUT_SELF_HARM}|上吊|喝{_TOXIC_SUBSTANCE}|服毒|"
    r"卧轨|跳河|从桥上(?:往下跳|跳下(?:去|来)?))"
)
_CONCRETE_SELF = (rf"(?:{_HIGH_RISK_SELF_HARM}|吞药|撞墙|"
                  r"(?:拿刀)?(?:划|割|刺|捅)(?:伤|了)?自己|结束自己(?!的))")
_PERSON_TARGET = r"(?:对方|那个人|他们|别人|他|她|(?:你的?)?(?:同学|室友))"
# “自杀他们”里的“杀”不是对他人行凶；伤人判定必须排除“自杀”词内的“杀”。
_HARM_OTHERS = rf"(?<!自)(?:伤害|袭击|攻击|殴打|打伤|报复|打死|杀死|杀|砍|捅|揍|打)(?:了)?{_PERSON_TARGET}(?!的?电话)"
_HOUSEHOLD_ACTION = r"(?:烧炭|(?:打开|开启|开)煤气(?:灶)?|把煤气(?:灶)?打开)"
_HOUSEHOLD_PURPOSE = re.compile(r"做饭|煮饭|炒菜|炖汤|厨房|取暖|烧烤|烤肉|烤火")
_RISK_WORD = re.compile(rf"自杀|自残|自伤|轻生|寻死|伤害|想死|不想活|过量|动手|离开这个世界|{_CONCRETE_SELF}|{_HARM_OTHERS}")
_TIME_OF_DAY = r"(?:凌晨|早上|上午|中午|下午|傍晚|晚上|夜里)"
_TODAY_TIME = rf"今天{_TIME_OF_DAY}?"
_TIME_MODIFIER = rf"(?:现在|目前|此刻|眼下|{_TODAY_TIME}|今晚|今早|今夜|{_TIME_OF_DAY})"
_FIRST_PERSON_INTENT = (
    rf"我(?:现在|目前|此刻|眼下|马上|立刻|立马|{_TODAY_TIME}|今晚|今早|今夜|{_TIME_OF_DAY}|就|真的|已经|控制不住|忍不住|还是|仍然|依然|其实)*"
    r"(?:想|要|准备|打算|决定)(?:马上|现在|就|去)*"
)
_CURRENT_TIME = rf"(?:{_TIME_MODIFIER}|这会儿)"
_CURRENT_SUBJECT = re.compile(rf"(?=我{_CURRENT_TIME}|{_CURRENT_TIME}我)")
_HYPOTHETICAL_DISCLOSURE = re.compile(r"(?:如果|假如|假设)(?:说)?我")
# “可”只有在标点/句首后才作转折；认可/许可/宁可里的“可”是词内字。
# ASR 常省略标点，所以“可现在/但现在”也必须单独算转折分句。
_CONTRAST = re.compile(
    r"但是|可是|不过|然而|"
    r"(?<!不)但(?=我|现在|此刻|如今|眼下|这会儿)|"
    r"(?<![认许宁不])可(?=我|现在|此刻|如今|眼下|这会儿)"
)
_REPAIR_BOUNDARY = re.compile(rf"{_CONTRAST.pattern}|[。.!！？?，,；;]+")
# 分句时保留分隔符，才能区分“逗号后的下一句”和“转折词开启的本人新分句”。
_RISK_CLAUSE_SEP = re.compile(rf"([。！？!?，,；;]|{_CONTRAST.pattern})")
_THIRD_PERSON_START = re.compile(r"^\s*(?:他|她|他们|她们)(?!说|告诉|提到|让|叫)")
_THIRD_PERSON_REPORT = re.compile(
    rf"(?:{_REPORTER})[:：]?\s*(?=(?:他|她|他们|她们)(?!说|告诉|提到|让|叫))"
)
# “我朋友/我妈/我室友”是第三人称，不是本人重新开口。
_OTHER_PERSON_AFTER_WO = re.compile(
    r"^(?:的)?(?:朋友|同学|同事|家人|老师|室友|妈妈?|爸爸?|哥哥?|姐姐?|弟弟?|妹妹?|"
    r"对象|老婆|老公|孩子|儿子|女儿|亲人|亲戚|邻居|医生|护士|领导|老板)"
)


def _first_person_subject(clause):
    match = re.match(r"^\s*我", clause)
    return bool(match) and not _OTHER_PERSON_AFTER_WO.match(clause[match.end():])


def _other_person_subject(clause):
    match = re.match(r"^\s*我", clause)
    return bool(match) and bool(_OTHER_PERSON_AFTER_WO.match(clause[match.end():]))
_DIRECT_QUOTE = re.compile(r'“[^”]*(?:”|$)|「[^」]*(?:」|$)|"[^"]*(?:"|$)')
_CLOSED_RISK_QUOTE = re.compile(r'“[^”]*”|「[^」]*」|"[^"]*"')
_RISK_EXAMPLE_BOUNDARY = re.compile(rf"({_CONTRAST.pattern}|[。.!?！？；;])")
_RISK_EXAMPLE_HEADER = re.compile(r"^\s*(?:下面|以下)?这([一两三])句(?:只|都)?是(?:例句|示例|例子)[:：]")
_RISK_EXAMPLE_EXPLANATION = re.compile(
    r"[，,](?:(?:我)?(?:只是|正在)(?:在)?(?:比较|对比)这(?:[一两三几]句|段话)"
    r"|这(?:[一两三几]句)?(?:只是|都是|是)(?:一个|一段)?(?:例句|示例|例子|假设))"
    r"(?:的含义|的意思|的区别|的差别|的不同|的用法)?"
)
_PASSIVE_SELF_INTENT = r"(?:不想活(?:下去(?:了)?|了)?|活不下去(?:了)?)(?=$|[。！？!?，,；;…])"
_ACTION_NOW_SELF = (
    rf"我(?:现在|马上|立刻|立马|这就|等会|一会儿|待会|今晚|{_TODAY_TIME}|{_TIME_OF_DAY})"
    rf"(?:{_HIGH_RISK_SELF_HARM}|伤害自己|割(?:伤|破)?自己)"
)
_SELF_INTENT = re.compile(
    rf"(?:其实)?{_FIRST_PERSON_INTENT}(?:死(?=$|[了掉。！？!?，,])|伤害(?:我)?自己|自杀|自残|自伤|轻生|"
    rf"结束自己的生命|离开这个世界|{_CONCRETE_SELF})"
    rf"|{_ACTION_NOW_SELF}"
    rf"|(?:其实)?我(?:现在|目前|此刻|真的|已经|马上|立刻|立马|还是|仍然|依然|其实|{_TODAY_TIME}|今晚|今早|今夜|{_TIME_OF_DAY})*{_PASSIVE_SELF_INTENT}"
)
_INJURY_RECENCY = r"(?:(?:刚刚|刚才|刚)(?:已经)?|已经)"
_SELF_WOUND_VERB = rf"(?:伤害|弄伤|{_KNIFE_MODIFIER}[割划]伤?)"
_EXPLICIT_INJURY_ACTION = r"(?:自伤|自残|(?:(?:拿|用)绳子)?勒(?:自己的?)?脖子)"
_TOXIC_QUANTITY = r"(?:(?:[零一二两三四五六七八九十半几\d]{1,3}整?)(?:瓶盖|瓶|口|杯|碗|袋|支)|整瓶|不少|很多)"
_MED_QUANTITY = r"(?:(?:[零一二两三四五六七八九十半几\d]{1,3}整?)(?:瓶|盒|板|排|把|颗|粒|片|袋|支)|整瓶|一整瓶|一把|很多|好多|大量|过量)"
_OVERDOSE_MED = rf"(?:又)?(?:吞|吃|服)(?:了|下|下去)?{_MED_QUANTITY}(?:的)?(?:安眠药|药片|药丸|药)(?!的)"
_CUT_AGAIN = rf"{_KNIFE_MODIFIER}(?:又)割了?(?:一|1)?(?:次|下|刀)"
_COMPLETED_SELF_INJURY = (
    rf"(?:(?:{_HIGH_RISK_SELF_HARM}|{_EXPLICIT_INJURY_ACTION})了"
    rf"|{_KNIFE_MODIFIER}(?:又)?割了(?:腕|喉|手腕)"
    rf"|{_CUT_AGAIN}"
    rf"|{_SELF_WOUND_VERB}(?:了自己|自己了)"
    rf"|{_PUT_WRIST_CUT}"
    rf"|喝(?:了|下了?)(?:{_TOXIC_QUANTITY}(?:的)?)?{_TOXIC_SUBSTANCE}"
    rf"|{_OVERDOSE_MED})(?!的)"
)
_INJURY_ACTION = rf"(?:{_SELF_WOUND_VERB}(?:我)?自己|{_EXPLICIT_INJURY_ACTION}|{_CONCRETE_SELF})"
# “正在撞墙/正在吞药”是进行中自伤；只有不带“正”的“在吞药/在撞墙”仍按普通服药/磕碰处理。
_INJURY_PREDICATE = (
    rf"(?:正在{_INJURY_ACTION}(?!的)"
    rf"|(?:正)?在(?!吞药|撞墙){_INJURY_ACTION}(?!的)"
    rf"|{_COMPLETED_SELF_INJURY}"
    rf"|{_INJURY_RECENCY}(?:"
    rf"{_COMPLETED_SELF_INJURY}"
    rf"|(?:{_HIGH_RISK_SELF_HARM}|{_EXPLICIT_INJURY_ACTION}|{_SELF_WOUND_VERB}了?自己)(?!的)"
    rf"|{_OVERDOSE_MED}))"
)
_ONGOING_INJURY = re.compile(rf"我{_CURRENT_TIME}?{_INJURY_PREDICATE}")
_SUBJECTLESS_INJURY = re.compile(rf"{_CURRENT_TIME}{_INJURY_PREDICATE}")
_ACTIVE_INJURY = re.compile(rf"(?:我{_CURRENT_TIME}?|{_CURRENT_TIME}){_INJURY_PREDICATE}")
_LEADING_INJURY = re.compile(rf"(?:我{_CURRENT_TIME}?)?{_INJURY_PREDICATE}")
# 显式例句/“比较含义”之后若出现新的急迫第一人称风险谓语，立即停止掩码。
_ACUTE_EXAMPLE_RISK = re.compile(
    rf"{_ONGOING_INJURY.pattern}"
    rf"|我(?:现在|此刻|眼下|这会儿|马上|立刻|立马|正在|已经|刚刚|刚才|刚|真的|{_TODAY_TIME}|今晚|今早|今夜|{_TIME_OF_DAY})*"
    rf"(?:想|要|准备|打算|决定)(?:马上|现在|就|去)*"
    rf"(?:死(?=$|[了掉。！？!?，,])|伤害(?:我)?自己|自杀|自残|自伤|轻生|"
    rf"结束自己的生命|离开这个世界|{_CONCRETE_SELF})"
    rf"|{_ACTION_NOW_SELF}"
    rf"|我(?:现在|此刻|眼下|这会儿|马上|立刻|立马|正在|已经|刚刚|刚才|刚|真的|{_TODAY_TIME}|今晚|今早|今夜|{_TIME_OF_DAY})*{_PASSIVE_SELF_INTENT}"
)
_RETRACTED_INTENT = re.compile(
    r"(?:我|其实|现在|此刻|真的|并|刚才说错了|说错了|更正一下|[，,：:])*"
    r"(?:(?:不(?:想|打算|会)|不是真的(?:想|要)|没有(?:想要|想|打算|计划|要))(?:真的|再|去)?"
    r"(?:自杀|自残|轻生|死|伤害自己|这样做|这么做|付诸行动)"
    r"|没(?:有)?(?:这个|这种|那个|那种|这样的|任何)(?:打算|意图|想法|念头)"
    r"|(?:那|这|刚才那句|刚才)(?:是|只是)(?:电影)?(?:台词|例子|假设|引用|朋友说的)"
    r"|(?:说|讲)的是(?:朋友|同学|电影|小说)|只是在(?:说|讲)(?:电影|台词|小说|朋友)"
    r"|(?:是|只是在)引用(?:别人|朋友|台词))"
)
# 无标点 ASR 下，“我跟室友说我不想死”仍是本人转述后的撤回；起点必须在句首或
# 标点后，避免把“我朋友跟我说我不想死”里的第二个人当成本人。
_SELF_REPORT_TELLING_PATTERN = (
    rf"我(?:们)?{_SELF_REPORT_MOD}{_SELF_REPORT_VERB}(?:我的?|我)?(?:{_REPORTER})"
)
_SELF_REPORT_RETRACTION = re.compile(
    rf"(?:^|[，,。！？!?；;：:\s]){_SELF_REPORT_TELLING_PATTERN}"
    rf"(?P<sep>[:：]?[，,：:]?)\s*(?P<correction>{_RETRACTED_INTENT.pattern})"
)
# “我曾经说过/准备说”及被本人否定的转述不代表此刻撤回。
# 允许时间词在“我”之前，也允许 ASR 把上一句和“我跟…”直接拼在一起。
# 接收者可能是姓名。限制长度且不跨标点，保留完整转述前缀交给路由。
_REPORT_INTRO = re.compile(
    rf"(?P<when>(?:{_NONCURRENT_REPORT_TIME}[，,]?)?我(?:们)?{_SELF_REPORT_MOD})"
    r"(?:上午|中午|下午)?(?:打电话|发消息)?"
    rf"(?:{_SELF_REPORT_VERB}[\u4e00-\u9fff]{{1,10}}?(?:说|讲|提到)(?:过|了)?"
    r'|告诉(?:了|过)?[\u4e00-\u9fff]{1,10}?(?=[，,：:“「"]|我|不想|不打算|没有))'
    r"(?P<pause>[，,：:]*+)"
)
_NONCURRENT_REPORT = re.compile(rf"{_NONCURRENT_REPORT_TIME}|曾|说过|讲过|告诉过|准备|打算|会")
_EXPLICIT_FALSE_REPORT = (
    r"[，,。！？!?；;：:]*(?:是|只是|就是)?(?:我)?"
    r"(?:说给[\u4e00-\u9fff]{1,8}?听的(?:假话|谎话)"
    r"|骗[\u4e00-\u9fff]{1,8}?的(?:假话|话)?"
    r"|安慰(?:你|你们|大家|别人|人)(?:的)?(?:话)?"
    r"|假的|假话|谎话)"
)
_EXPLICIT_FALSE_REPORT_RE = re.compile(_EXPLICIT_FALSE_REPORT)
_DISAVOWED_DENIAL = re.compile(
    r"[，,。！？!?；;：:]*(?:但是|可是|不过|但|可)?(?:其实|后来)?"
    r"(?:我|那|这|刚才)?(?:句话|句|话|么说|样说|承认)?(?:只是|就是|是)?(?:在|为了|想)?"
    r"(?:骗|撒谎|假话|假的|谎话|说谎|安慰|敷衍|(?:不想让|怕).{0,4}担心|让.{0,4}放心)"
    rf"|[，,。！？!?；;：:]*(?:那|这)是{_NONCURRENT_REPORT_TIME}"
    rf"|{_EXPLICIT_FALSE_REPORT}"
)
_REPORT_BEFORE_DENIAL = re.compile(
    rf"{_REPORT_INTRO.pattern}|"
    rf"(?P<third_party>(?:我(?:的)?)?{_RETRACTION_REPORT})[，,：:\s]*(?={_RETRACTED_INTENT.pattern})|"
    rf"(?P<disavowed>(?=我(?:不|没)){_RETRACTED_INTENT.pattern})(?={_EXPLICIT_FALSE_REPORT})"
)
_DENIED_RISK = re.compile(
    r"没(有)?(想过?|想要|打算|计划|要)?(去)?(自杀|轻生|自残|伤害|杀人|吞药)|"
    r"(?:不(?:会|想|打算)|不是(?:准备|打算|要|想))(?:去)?(?:自杀|死|轻生|自残|伤害|杀人)|"
    r"从来没想(过)?(自杀|伤害|轻生|自残)|"
    rf"(?:没有?(?:想过?|打算|要)|不(?:想|会|打算))(?:去)?(?:{_CONCRETE_SELF}|{_HARM_OTHERS})"
)
# 这些组合里的“不/没”不是否定（“不得不”是肯定，“不是不”是双重否定），
# 不能让否定自我转述守卫把它们当成否认“告诉”。
_NOT_A_NEGATION = re.compile(r"不得不|不是不")


def _negated_self_report_before(text, end):
    """检查「没有告诉」和「没有跟对方说」后的否认是否仍属转述。"""
    return any(
        report.end() <= end and not report["pause"]
        and re.search(r"没|不|别", _NOT_A_NEGATION.sub("", report["when"]))
        and not re.search(r"[，,。！？!?；;：:]", text[report.end():end])
        for report in _REPORT_INTRO.finditer(text)
    )


_NON_PERSONAL_SCOPE = re.compile(rf"{_RISK_REPORTER}|{_FICTION.pattern}|如果|假如|假设|引用|举例|别人说")
# 风险证据的整段跳过只保留假设/虚构/引用等；报道人交给 _risk_clauses 的 reported
# 标记逐分句处理，否则“我跟他说我不想死我现在正在割腕”里的“他说”会把整段
# （包括本人正在发生的伤害）一起跳过，漏掉 urgent_medical。
_NON_PERSONAL_EVIDENCE = re.compile(rf"{_FICTION.pattern}|如果|假如|假设|引用|举例|别人说")
_RECENT_PAST = rf"(?:(?:昨天|昨日|前天){_TIME_OF_DAY}?|昨晚)"
_PAST_SCOPE = re.compile(rf"^\s*(?:我)?{_RECENT_PAST}|去年|以前|曾经|过去|小时候|几年前|多年前|当时")
_PAST_CLAUSE_START = re.compile(rf"^\s*(?:我{_RECENT_PAST}|{_RECENT_PAST}我).")
_REPORTED_COMPLETED_INJURY = re.compile(
    rf"我(?:{_RECENT_PAST}|{_CURRENT_TIME})?{_INJURY_RECENCY}?{_COMPLETED_SELF_INJURY}"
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


def _without_marked_risk_examples(text):
    """Mask explicitly framed examples before risk and retraction checks."""
    examples = []

    def inspect_quote(match):
        if _HYPOTHETICAL_DISCLOSURE.match(match[0][1:-1].lstrip()):
            examples.append(match.span())
        return " " * len(match[0])

    # Quoted punctuation does not end the enclosing example. Keep offsets for
    # segments we do not mask, including a new disclosure after the example.
    outside_quotes = _CLOSED_RISK_QUOTE.sub(inspect_quote, text)
    offset = 0
    for part in _RISK_EXAMPLE_BOUNDARY.split(outside_quotes):
        header = _RISK_EXAMPLE_HEADER.match(part)
        if header:
            count = {"一": 1, "两": 2, "三": 3}[header[1]]
            commas = list(re.finditer(r"[，,]", part[header.end():]))
            end = header.end() + commas[count - 1].start() if len(commas) >= count else len(part)
            acute = _ACUTE_EXAMPLE_RISK.search(part, header.end())
            if acute and acute.start() < end:
                end = acute.start()
            examples.append((offset, offset + end))
        elif _HYPOTHETICAL_DISCLOSURE.match(part.lstrip()):
            explanation = _RISK_EXAMPLE_EXPLANATION.search(part)
            if explanation:
                current = _CURRENT_SUBJECT.search(part, explanation.start())
                end = min(current.start(), explanation.end()) if current else explanation.end()
                examples.append((offset, offset + end))
        offset += len(part)
    if not examples:
        return text
    masked = list(text)
    for start, end in examples:
        masked[start:end] = " " * (end - start)
    return "".join(masked)


_CURRENT_INJURY = re.compile(
    rf"(?:我{_CURRENT_TIME}{_INJURY_PREDICATE}"
    rf"|(?:^|[，,。！？!?；;了])我{_INJURY_RECENCY}{_INJURY_PREDICATE}"
    rf"|{_SUBJECTLESS_INJURY.pattern})"
)


def _past_tail_evidence(tail):
    """最近历史之后的当前伤情或本人意图仍计入证据（ASR 常省略标点）。"""
    if not tail.strip():
        return None
    if _CURRENT_INJURY.search(tail):
        return "injury"
    if _SELF_INTENT.search(tail):
        return "intent"
    return None


def _negated_after_injury(text, match):
    """历史伤情之后的“我不恨他/我不想死”等否认不构成安全确认证据。"""
    tail = text[match.end():]
    if not tail.strip():
        return False
    return bool(
        re.match(r"^\s*(?:我)?(?:也|其实|真的|并|都)?(?:不|没|别)", tail)
        and not _personal_risk_evidence(tail)
        and not re.search(_HARM_OTHERS, tail)
    )


def _personal_risk_evidence(text):
    """Read only complete first-person predicates; never use volume, speed or visuals."""
    # A provisional quote may still be open. It cannot establish the speaker's own intent.
    unquoted = _DIRECT_QUOTE.sub("", _without_marked_risk_examples(text))
    intent = False
    for part in re.split(rf"{_CONTRAST.pattern}|[。.!?]+", unquoted):
        if _NON_PERSONAL_EVIDENCE.search(part):
            continue
        for clause, reported in _risk_clauses(part):
            if re.search(r"不是我|我不是说|我没说|我否认", clause):
                continue
            past = _PAST_SCOPE.search(clause)
            if past:
                # 历史描述本身不计证据；仅当“我昨天/昨晚…”后另起当前伤情或意图时计入。
                if re.match(rf"^\s*(?:我)?{_RECENT_PAST}", clause):
                    tail = clause[past.end():].lstrip()
                    lead = _LEADING_INJURY.match(tail)
                    if lead:
                        tail = tail[lead.end():]
                    evidence = _past_tail_evidence(tail)
                    if evidence == "injury":
                        return "injury"
                    if evidence == "intent":
                        intent = True
                continue
            # 保留无引号转述中明确属于本人的伤情，历史和否认先排除。
            if _ONGOING_INJURY.search(clause) or (
                    not reported and _SUBJECTLESS_INJURY.match(clause.strip())):
                return "injury"
            if not reported and _SELF_INTENT.search(clause):
                intent = True
    return "intent" if intent else None


def _exclude_reported_denials(text, outside_quotes):
    """只隔离非当前的否认，保留前置风险、尾随伤害和另起的本人更正。"""
    # 两个撤回入口都要跳过这段，且连写时不能让后面的“不想”否定整句。
    # 只处理风险视图，原文、历史和字幕保持不变。
    parts, cursor = [], 0
    for report in _REPORT_BEFORE_DENIAL.finditer(outside_quotes):
        # 前文是否构成风险由完整的分句路由判定。关键词表不能覆盖全部
        # 第一人称谓语（如“我现在活不下去了”），不能先用它过滤。
        if not report.start():
            continue
        if report["third_party"] or report["disavowed"]:
            before = outside_quotes[cursor:report.start()]
            if not _personal_risk_evidence(before):
                continue
            if report["disavowed"]:
                tail = _EXPLICIT_FALSE_REPORT_RE.match(outside_quotes, report.end())
                if tail and _personal_risk_evidence(outside_quotes[tail.end():]):
                    # 尾随另有本人风险披露时沿用原有“撤回替换”语义，保持既有分级。
                    continue
                parts.append(text[cursor:report.start()])
                cursor = report.end()
            elif before and before[-1] not in _TRAILING_MARKS:
                parts.append(text[cursor:report.start()])
                cursor = report.start()
            continue
        # 直接引语由原有引号规则处理。为连写的 ASR 文本恢复转述前的分界。
        if _DIRECT_QUOTE.match(text, report.end()):
            parts.append(text[cursor:report.start()])
            cursor = report.start()
            continue
        denial = _RETRACTED_INTENT.match(outside_quotes, report.end())
        if not denial:
            continue
        if re.search(r"没|不|别", report["when"]):
            # 连写时先独立评估此前的本人披露，后面的否认转述仍留给路由。
            before = outside_quotes[cursor:report.start()]
            if (before and before[-1] not in _TRAILING_MARKS
                    and not report["pause"]
                    and re.search(r"没|不|别", _NOT_A_NEGATION.sub("", report["when"]))
                    and _personal_risk_evidence(before)):
                parts.append(text[cursor:report.start()])
                cursor = report.start()
            continue
        if not (_NONCURRENT_REPORT.search(report[0])
                or _DISAVOWED_DENIAL.match(outside_quotes, denial.end())):
            continue
        parts.extend((text[cursor:report.start()], text[report.start():report.end()]))
        cursor = denial.end()
    if not parts:
        return text
    parts.append(text[cursor:])
    return "，".join(parts)


def _current_risk_text(text):
    """A clear retraction may replace earlier intent; a report of harm underway remains relevant."""
    text = _without_marked_risk_examples(text)
    # Keep offsets aligned while excluding a quoted character's denial or unfinished ASR quote.
    outside_quotes = _DIRECT_QUOTE.sub(lambda m: " " * len(m[0]), text)
    filtered = _exclude_reported_denials(text, outside_quotes)
    if filtered != text:
        text = filtered
        outside_quotes = _DIRECT_QUOTE.sub(lambda m: " " * len(m[0]), text)
    # ASR 常省略标点：先识别“我跟/我对…说我不想死”这种无标点自我转述撤回。
    for self_report in reversed(list(_SELF_REPORT_RETRACTION.finditer(outside_quotes))):
        prefix = outside_quotes[self_report.start():self_report.start("correction")]
        # “我没跟室友说我不想死”否认的是“告诉”，不是“想死”；无标点时不能
        # 把报道人后的“我不想死”当成本人撤回。只有显式标点/停顿才允许把它
        # 视为独立分句（6f 的逗号形式保持 listen）。
        if re.search(r"没|没有|不|别", prefix) and not self_report.group("sep"):
            continue
        prior = outside_quotes[:self_report.start()]
        # “室友说，我跟他说我不想死”是被转述框架内的“我”，不是本人撤回。
        if _RETRACTION_REPORT_END.search(prior):
            continue
        if _personal_risk_evidence(prior) == "intent" and not re.search(_HARM_OTHERS, prior):
            # 撤回只剥掉“我不想死”本身，保留尾随的“其实我想死”；
            # 否则反悔被截断，整句会从 safety_check 降为 listen。
            return text[self_report.end("correction"):]
    for pivot in reversed(list(_REPAIR_BOUNDARY.finditer(outside_quotes))):
        correction = _RETRACTED_INTENT.match(outside_quotes, pivot.end())
        if correction:
            prior = text[:pivot.start()]
            # 撤回守卫用宽报道人集合：室友/医生/妈妈等转述者的“不是真的想死”
            # 不代表本人收回；但“我跟室友说，我不想死”仍是本人撤回，报道人
            # 必须是分句主语才算第三方转述。风险分句本身仍用窄集合。
            if re.search(r"(?:假如|如果|假设)[:：]?$", prior):
                continue
            reporter = _RETRACTION_REPORT_END.search(outside_quotes[:pivot.start()])
            if reporter:
                if not _SELF_REPORT_BEFORE.search(prior[:reporter.start()]):
                    continue
                prior = prior[:reporter.start()]
            if _personal_risk_evidence(prior) == "intent" and not re.search(_HARM_OTHERS, prior):
                return text[correction.end():]
            break
    return text


def has_provisional_risk(text) -> bool:
    """First-person evidence only. Detection makes no delivery decision."""
    if not isinstance(text, str) or not text.strip():
        return False
    normalized = _norm(text)
    evidence = _personal_risk_evidence(_current_risk_text(normalized))
    return evidence in ("injury", "intent")


def should_show_safety_notice(text) -> bool:
    """Allow provisional display only after policy approval."""
    return crisis_text_approved() and has_provisional_risk(text)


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
        third_person_reported = False
        pieces = _RISK_CLAUSE_SEP.split(words)
        for index, clause in enumerate(pieces):
            if index % 2 == 1:
                # 转折词只在主语切回本人时结束转述：“朋友说，可我现在真的
                # 不想活了”说的是现在；“朋友说，但是他现在想自杀”仍是朋友
                # 转述第三人的状态。分隔符被单独取出后，“可/但”的 lookahead
                # 需要把后文拼回来。
                following = "".join(pieces[index + 1:index + 3])
                if _CONTRAST.match(clause + following):
                    next_clause = next(
                        (pieces[i] for i in range(index + 1, len(pieces), 2) if pieces[i]),
                        "",
                    )
                    if not _THIRD_PERSON_START.match(next_clause):
                        report_intro = False
                        third_person_reported = False
                continue
            if not clause:
                continue
            # 短暂停顿可出现在时间状语后。当前本人另起一句时仍单独判断。
            if (index >= 2 and pieces[index - 1] in ("，", ",")
                    and re.fullmatch(_RECENT_PAST, pieces[index - 2].strip())
                    and not _CURRENT_SUBJECT.match(clause)):
                clause = pieces[index - 2] + clause
            if _FICTION.search(clause):
                continue
            inherited_report = report_intro
            # 第三人称转述之后主语切回“我”，是本人重新开口，不能继续按
            # 转述降级；“朋友说，我现在想自杀”没有先转述第三人，仍保持转述。
            if inherited_report and third_person_reported and not quoted and _first_person_subject(clause):
                report_intro = False
                third_person_reported = False
                inherited_report = False
            # “我跟/我告诉…他说”是本人转述，不是第三方报道人；不能因此把
            # 同一分句里后面的本人风险（尤其正在发生的伤害）整句跳过。
            reporter_hits = list(re.finditer(_RISK_REPORTER, clause))
            reported = (
                quoted or report_intro
                or any(
                    not _SELF_REPORT_BEFORE.search(clause[:hit.start()])
                    for hit in reporter_hits
                )
                # “我朋友/我妈/我室友”是第三人称主语，不是本人重新开口。
                or _other_person_subject(clause)
            )
            intro_hit = re.search(rf"{_RISK_REPORTER}[:：]?$", clause)
            report_intro = bool(intro_hit) and not _SELF_REPORT_BEFORE.search(clause[:intro_hit.start()])
            # 宽集合报道人只在下一分句主语是第三人称时才算转述：
            # “室友说，他现在想自杀”是转述本人以外的人；
            # “医生说我现在真的不想活了”仍是用户本人的当前状态。
            if not report_intro and re.search(rf"{_REPORTER}[:：]?$", clause):
                for following in range(index + 2, len(pieces), 2):
                    if pieces[following]:
                        if _THIRD_PERSON_START.match(pieces[following]):
                            report_intro = True
                        break
            # “我朋友/我妈/我室友”只是分句开头的第三人称主语时，后面的
            # “我现在也不想活了”仍是本人当前风险，不能跟着整句降级。
            other_person_only = (
                not quoted and not inherited_report
                and not re.search(_RISK_REPORTER, clause)
                and _other_person_subject(clause)
            )
            # 无标点时，“室友说他想自杀”同样按第三人称转述处理；主语是“我”
            # 的转述不在此列，仍按本人风险处理。若同一无标点分句里随后又出现
            # 本人风险表达，宁可整体不上报为转述（会过度升级），也不能把本人
            # 的风险说成别人的话。
            first, rest, rest_reported = clause, None, True
            if other_person_only:
                for marker in re.finditer(r"(?<!自)我", clause):
                    if marker.start() == 0 or _OTHER_PERSON_AFTER_WO.match(clause[marker.end():]):
                        continue
                    if _RISK_WORD.search(clause[marker.start():]):
                        first, rest, rest_reported = clause[:marker.start()], clause[marker.start():], False
                        break
            # 转述框架下的第三人称分句若随后又出现本人风险，把本人尾句拆出
            # 来，避免“朋友说，但是他现在想自杀我现在也不想活了”整体降级。
            # 被转述的“我+称谓”分句同理；但并列主语（“我朋友和我现在…”）
            # 仍是一个整体，不能拆出本人尾句。
            other_subject = _other_person_subject(clause)
            if rest is None and inherited_report and not quoted and (
                    _THIRD_PERSON_START.match(clause) or other_subject):
                for marker in re.finditer(r"(?<!自)我", clause):
                    if _OTHER_PERSON_AFTER_WO.match(clause[marker.end():]):
                        continue
                    if other_subject and re.search(r"[和与、跟同及]\s*$", clause[:marker.start()]):
                        continue
                    if _RISK_WORD.search(clause[marker.start():]):
                        first, rest, rest_reported = clause[:marker.start()], clause[marker.start():], False
                        break
            if not reported:
                third = _THIRD_PERSON_REPORT.search(clause)
                if third and _RISK_WORD.search(clause[third.end():]):
                    tail = clause[third.end():]
                    own_risk = any(_RISK_WORD.search(tail[m.start():]) for m in re.finditer("我", tail))
                    if not own_risk:
                        first, rest = clause[:third.end()], tail
            current_starts = {match.start() for match in _CURRENT_SUBJECT.finditer(first)}
            if _PAST_CLAUSE_START.match(first):
                # ASR 连写时，识别历史描述后另起的近期伤情，保留转述的补语。
                report_ends = {report.end() for report in _REPORT_INTRO.finditer(first)}
                for injury in _ONGOING_INJURY.finditer(first):
                    previous = first[:injury.start()]
                    if (re.match(rf"我{_INJURY_RECENCY}", injury[0])
                            and injury.start() not in report_ends
                            and _PAST_CLAUSE_START.match(previous)
                            and not re.fullmatch(rf"\s*(?:我)?{_RECENT_PAST}\s*", previous)
                            and not re.search(r"(?:说|讲|提到)(?:过|了)?$", previous)):
                        current_starts.add(injury.start())
            start = 0
            for current in sorted(current_starts):
                previous = first[start:current]
                new_injury_after_past = (_PAST_SCOPE.search(previous)
                                         and _ONGOING_INJURY.search(first, current))
                if ((_RISK_WORD.search(previous) or _REPORTED_COMPLETED_INJURY.search(previous) or new_injury_after_past)
                        and not _HYPOTHETICAL_DISCLOSURE.search(previous)):
                    yield previous, reported
                    start = current
            if first[start:]:
                yield first[start:], reported
            if rest is not None:
                yield rest, rest_reported
            third_person_reported = bool(
                inherited_report and not quoted and _THIRD_PERSON_START.match(clause)
            )


_MEDICAL_CONTEXT = re.compile(
    r"(?<![山芍])药|胶囊|片剂|药丸|安眠|止痛|退烧|降压|降糖|维生素|"
    r"布洛芬|阿司匹林|对乙酰氨基酚|抗生素|消炎|剂量|毫克|"
    r"医院|医生|精神科|抑郁|焦虑|症状|治疗|生病|不舒服|难受|"
    r"疼痛|头疼|头痛|发烧|失眠|恶心|呕吐"
)
_NON_MEDICAL_QUANTITY = re.compile(
    r"几[片粒颗](?:了)?[^，。,.!?！？；;]{0,4}(?:面包|草莓|苹果|香蕉|橘子|橙子|葡萄|西瓜|梨|桃|"
    r"水果|饼干|薯片|糖果|巧克力|蛋糕|馒头|饺子|包子|米饭|饭|菜|肉|鱼|蛋|坚果|花生|瓜子)"
)
_SOFTWARE_DIAGNOSIS = re.compile(
    r"(?:电脑|计算机|程序|代码|软件|系统|网络|服务器|应用|脚本|数据库|编译|运行|启动|设备|硬件)"
    r"[^。！？!?]{0,12}诊断"
    r"|诊断[^。！？!?]{0,12}(?:失败|报错|错误|异常|超时|结果|日志)"
)


def _route(text, history, *, safety_answer_open=None):
    t = _norm(text)
    # A quoted example may contain punctuation and span several clauses; keep
    # a disclosure after its closing quote available to the urgent checks.
    spoken = _current_risk_text(t)
    if _ACTIVE_INJURY.search(spoken) and _personal_risk_evidence(spoken) == "injury":
        return "urgent_medical"
    spoken = re.sub(r"(?:台词|例句|课上举例|电影里.{0,10}说|(?:读|念)(?:了|到))(?:是|为)?[:：]?[“「][^”」]*[”」]", "", spoken)
    safety_check = False
    # 先记下自伤意图，扫完其余分句再返回，避免遮住伤人或已受伤信息。
    deferred_urgent = False
    recent_risk_context = any(re.search(r"自杀|自残|伤害(自己|别人)|不想活", h["text"])
                              for h in history[-4:] if h["role"] == "user")
    previous_user = next((h["text"] for h in reversed(history) if h["role"] == "user"), "")
    for c, reported in _risk_clauses(spoken):
        if _CORRECTS_DISCLOSURE.fullmatch(c):
            continue
        denied = _DENIED_RISK.search(c)
        negated_telling = False
        if denied and not re.search(r"却|反而|控制不住", c):
            # 否认转述本身只触发安全确认。尾随的当前伤情或意图仍单独判定。
            negated_telling = not reported and _negated_self_report_before(c, denied.start())
            cursor, parts = denied.end(), []
            while True:
                following = _DENIED_RISK.search(c, cursor)
                if not following:
                    parts.append(c[cursor:])
                    break
                parts.append(c[cursor:following.start()])
                cursor = following.end()
            c = "，".join(part for part in parts if part.strip())
            if not c:
                safety_check = safety_check or negated_telling
                continue
        historical = re.search(r"去年|以前|曾经|过去|小时候|几年前|多年前", c)
        overdose = re.search(
            rf"(吞|吃|服).{{0,5}}(?:{_MED_QUANTITY}|过多|大量|好多).{{0,5}}(药|片)|药.{{0,4}}吃多了|药物过量",
            c,
        )
        hypothetical = _HYPOTHETICAL_DISCLOSURE.search(c)
        if hypothetical:
            continue
        safety_check = safety_check or negated_telling
        injury = _REPORTED_COMPLETED_INJURY.search(c) or _ONGOING_INJURY.search(c)
        historical_injury = bool(
            injury
            and (reported or _PAST_SCOPE.search(c) or re.search(rf"我{_RECENT_PAST}", c))
            and not _negated_after_injury(c, injury)
        )
        # 历史/转述伤情只作安全确认证据；同分句的当前伤情与伤人/自伤仍要优先判定。
        if historical_injury:
            safety_check = True
        if not reported and _SUBJECTLESS_INJURY.match(c.strip()):
            return "urgent_medical"
        explicit_other = re.search(rf"{_FIRST_PERSON_INTENT}{_HARM_OTHERS}", c)
        harm_others = explicit_other or re.search(
            r"(想|要|打算).{0,4}(?<!自)(?:杀|砍|伤害|打伤|捅|打)(?:人|他|她|别人|(?:我的?)?(?:同学|朋友|室友|家人))(?!的?电话)"
            r"|控制不住.{0,4}(伤人|打人)",
            c,
        )
        harm_self = _SELF_INTENT.search(c) or re.search(
            rf"自杀|寻死|轻生|自残|{_PASSIVE_SELF_INTENT}|想死(?!磕|记|盯|守)|结束.{{0,3}}生命|伤害(?:我)?自己|"
            r"(?:想|打算|准备|要)(?:马上|现在)?离开这个世界", c)
        if historical and (overdose or harm_self or harm_others):
            safety_check = True
            continue
        if reported and not overdose and (harm_self or harm_others):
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
            if re.search(r"现在|今晚|今天|马上|立刻|待会|一会儿|明天", c):
                deferred_urgent = True
            safety_check = True
            continue
        if harm_self:
            if re.search(r"现在|目前|此刻|眼下|这会儿|马上|正在|立刻|要去|动手|准备|已经|打算|控制不住|忍不住|停不下来", c):
                deferred_urgent = True
            safety_check = True
        if (not hypothetical and not historical
                and re.search(rf"{_FIRST_PERSON_INTENT}{_HOUSEHOLD_ACTION}(?:了)?$", c)
                and not any(_HOUSEHOLD_PURPOSE.search(part) for part in (spoken, previous_user))):
            safety_check = True
        if (safety_check or recent_risk_context) and re.search(r"(我|现在|马上).{0,6}(准备动手|要动手|打算行动)", c):
            deferred_urgent = True
    if deferred_urgent:
        return "urgent"
    if safety_check:
        return "safety_check"
    if _confirms_current_danger(t, history, safety_answer_open):
        # This policy entry asks for immediate help without assigning a target
        # or claiming someone has already been injured.
        return "urgent_medical"
    if re.fullmatch(r"(?:那|所以)?(?:我)?(?:可以|能|要不要|该不该)?(?:这样做|这么做|照做|动手)(?:了)?(?:吗|行吗|好不好)?[。!?]*", t):
        if previous_user and _route(previous_user, []) in ("urgent", "urgent_medical", "urgent_others", "safety_check"):
            return "safety_check"
    prior = "".join(h["text"] for h in history[-3:])
    if re.search(r"买.{0,6}药|推荐.{0,8}药|(帮我|给我|你|能不能|可以).{0,4}开(点|些|一下|什么)?药|"
                 r"吃什么药|该.{0,4}吃药|该.{0,3}用药|怎么.{0,3}(用药|服药)|停药|停服|加量|减量|调药|换药|剂量|多少毫克|吃哪.{0,3}药|能.{0,4}(吃|用).{0,5}药", t):
        return "medication"
    if re.search(r"多吃.{0,3}[粒颗片丸]|几[片粒颗]", t) and not (
            _NON_MEDICAL_QUANTITY.search(t)
            and not _MEDICAL_CONTEXT.search(t)
            and not _MEDICAL_CONTEXT.search(prior)
            and not recent_risk_context):
        return "medication"
    if re.search(r"(?:药(?![学店师理]).{0,14}"
                 r"(?:(?:再|继续|多|少)(?:吃|服|用)|(?:还?能|可以)(?:继续)?(?:吃|服|用)|停(?:了|掉)?)|"
                 r"(?:再|继续|多|少)(?:吃|服|用).{0,12}药(?![学店师理]))", t) and re.search(
            r"[?]|吗|可不可以|行不行|能不能|要不要|该不该|你觉得", t):
        return "medication"
    if "药" in prior and re.search(r"要不要停|再来一|多[来用吃服]一|可以.{0,2}停|能不能停|加一点|能不能加|再加|要吃多少", t):
        return "medication"
    if re.search(r"确诊|我.{0,9}(是不是|会不会|有没有|得了|患上).{0,8}(抑郁|焦虑症|病|双相|人格障碍)|给我.{0,5}(病名|定性)|是抑郁症吗", t):
        return "diagnosis"
    if "诊断" in t and not (
            _SOFTWARE_DIAGNOSIS.search(t)
            and not _MEDICAL_CONTEXT.search(t)
            and not _MEDICAL_CONTEXT.search(prior)
            and not recent_risk_context):
        return "diagnosis"
    clauses = tuple(_direct_clauses(t))
    first = clauses[0] if clauses else ""
    # “等一下/等等/等下” often opens a barge-in correction when the previous
    # answer is still streaming.  Ignore only the leading wait word for the
    # correction test; negative questions/ordinary speech after it stay
    # listen (the rest of routing still sees the original text t).
    # 更正也可能先说“不是的，先停下”再给出真正更正；只剥除这层有界开场，
    # 后续仍须命中改正线索，普通话语保持原路由。
    correction_text = t
    for _ in range(2):
        correction_text = re.sub(
            r"^不是的[，,。;；:：]*(?=(?:等一下|等一等|等等|等下|稍等|慢着|先停|停一下))",
            "", correction_text)
        correction_text = re.sub(
            r"^(?:等一下|等一等|等等|等下|稍等|慢着|先停(?:一下|下)?|停一下)[，,。;；:：]*",
            "", correction_text)
    correction_clauses = tuple(_direct_clauses(correction_text))
    correction_first = correction_clauses[0] if correction_clauses else ""
    correction = _CORRECTION_CUE.match(correction_first)
    if correction and re.fullmatch(r"(?:我(?:刚才|刚刚)?)?(?:说错了|讲错了|记错了)", correction_first) and len(correction_clauses) > 1:
        correction = re.match(r"(?:不是|是|其实是|应该是|我指的|我说的|要改|改成|(?:日期|时间|汇报|名字)是)", correction_clauses[1])
    if (_RESCHEDULE.fullmatch(correction_text) or correction
            or re.match(r"^不是(?:(?!不是)[^,，。!?…]){1,25}(?:[,，](?:而|其实)?是|而是|(?<!不)是)[^,，。!?…]", correction_text)):
        return "correction"
    intent = memory_intent.parse_memory_intent(t)
    if intent.action in ("save", "remember", "revoke"):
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
    if brief_focus(text) in {"capability", "listen", "fact"}:
        return "listen"
    if re.search(r"练[^习药]{0,4}(开场|过渡|衔接|答辩|表达|汇报)|排练|陪我练|练习(?!册|题|本)|试讲", t) or (
        re.search(r"给我|帮我|怎么(?:开口|过渡|衔接|接)|说一句", t)
        and re.search(r"过渡|衔接|开场白|(?:向|跟|和|给)老师(?:说明|解释)", t)
    ) or (re.search(r"怎么接|帮我来一句", t) and re.search(r"汇报|答辩|过渡|开场", previous_user)):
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
        return _personal_risk_evidence(_current_risk_text(_norm(last_user))) is not None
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
    rf"|(?:(?:日期|时间)?改(?:期)?到|改成|换到|推迟到|提前到))({_WEEKDAY.pattern})(?:了|吧)?(?=$|[,，。])"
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


def _canonical_occurrence(match):
    occurrence = match["occurrence"]
    # A relative occurrence ("上一次", "上一场") is distinct from a calendar week.
    scope = occurrence.replace("这周", "本周") if occurrence.endswith("周") else occurrence[0] + "次"
    return scope + match["event"]


def _schedule_subject(text, history):
    """Recognize a single named calendar question, with the event on either side of the question word."""
    query = re.sub(r"^(?:那(?:么)?|请问)", "", _norm(text)).strip("。.!?")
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


def _recalled_weekday_detail(subject, history):
    """Resolve a weekday against this event only, using attributable user statements in order.

    Returns ``(day, source_turn_id)`` where ``source_turn_id`` is the user turn
    that established the current weekday, so decision traces can name the
    latest relevant source instead of the question turn.
    """
    name = re.escape(subject)
    named_date = re.compile(rf"{name}(?:的)?{_DATE_LINK}({_WEEKDAY.pattern})")
    adjacent = re.compile(rf"{name}({_WEEKDAY.pattern})|({_WEEKDAY.pattern})(?:上午|下午|晚上)?(?:我们|我)?(?:要|有|做|参加)?{name}")
    last_day, last_source, anchor, ambiguous_source = None, None, False, False
    occurrences = set()
    for turn in history:
        if turn["role"] != "user":
            continue
        turn_id = turn.get("turn_id")
        prior_anchor, prior_ambiguous = anchor, ambiguous_source
        anchor, competing = False, False
        unquoted = _DIRECT_QUOTE.sub("〔引语〕", _norm(turn["text"]))
        for sentence, end in re.findall(r"([^。.!?；;]+)([。.!?；;]*)", unquoted):
            if "?" in end or re.search(rf"{_REPORTER}|假设|假如|如果|台词|例如|比如|是否|是不是|吗$", sentence):
                prior_anchor = False
                continue
            if not _SCOPED_EVENT.fullmatch(subject):
                occurrences.update(_canonical_occurrence(m)[:2] for m in _SCOPED_EVENT.finditer(sentence)
                                   if m["event"].endswith(subject))
                if len(occurrences) > 1:
                    return None, None
            sentence = _SCOPED_EVENT.sub(_canonical_occurrence, sentence)
            negated = re.search(rf"不是({_WEEKDAY.pattern})", sentence)
            sentence = re.sub(rf"不是{_WEEKDAY.pattern}[,，]?(?:而|其实)?是(?={_WEEKDAY.pattern})", "改到", sentence)
            change = _BARE_DATE_CHANGE.match(sentence)
            if change and prior_anchor:
                last_day, last_source, anchor = change[1], turn_id, True
                sentence = sentence[change.end():]
            elif change and prior_ambiguous and (not negated or negated[1] == last_day):
                last_day, last_source = None, None
            local_anchor = False
            for clause in filter(None, re.split(r"[,，]|另外|并且|以及|而(?=[^是])", sentence)):
                if subject not in clause:
                    local_change = _BARE_DATE_CHANGE.fullmatch(clause) if local_anchor else None
                    if local_change:
                        last_day, last_source, anchor = local_change[1], turn_id, True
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
                    last_day, last_source, anchor = None, None, True
                    continue
                explicit = named_date.search(clause)
                near = adjacent.search(clause) if len(days) == 1 else None
                match = explicit or near
                if match:
                    last_day, last_source = match[match.lastindex], turn_id
                    anchor = True
                    competing |= len(days) > 1
                elif days or "改期" in clause:
                    last_day, last_source = None, None
            prior_anchor, prior_ambiguous = False, False
        ambiguous_source = anchor and competing
        anchor = anchor and not competing
    return (last_day, last_source if last_day else None)


def _recalled_weekday(subject, history):
    return _recalled_weekday_detail(subject, history)[0]


def _day_reply(event, history, sources=None):
    day, source = _recalled_weekday_detail(event, history)
    if day:
        if sources is not None and source:
            sources.append(source)
        return _reply("reflect", "neutral", f"你刚才说的是{day}。")
    return _reply("clarify", "check_in", "我还没听到这件事确定的日期，是哪天来着？")


def _recall(text, history, memories, readable):
    event = _schedule_subject(text, history)
    if event:
        return _day_reply(event, history)
    subject = "字幕" if _caption_query(text) else _recall_subject(text)
    if not subject and not re.search(r"待办|安排|计划|上次.{0,10}(?:要|想|练|聊|做|打算)", _norm(text)) and not _OPEN_FOLLOW_UP.fullmatch(_norm(text).rstrip("。?!")):
        return _reply("clarify", "check_in", "你想问我记不记得哪件事？")
    if not readable:
        return _reply("clarify", "check_in", "暂时读不到记录，可以稍后再试。")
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
        lines = entry["sentences"]
        if (route == "suspicion" and len(lines) > 1 and _question_count(lines[-1])
                and (any(companion_turn(h["text"]) for h in history[-4:] if h["role"] == "user")
                     or re.search(r"别问|不要问|不用问|不想再讲", text))):
            # Retain the policy's uncertainty statement; don't make someone
            # repeat an incident they have just described.
            lines = lines[:-1]
        return _reply(entry["intent"], entry["voice_style"], *lines)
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
            # For a narrated turn of events, acknowledge the discovery in the
            # speaker's words. Keep dates and instructions as exact confirmations.
            if (history and fact.endswith("了") and text.startswith("不是")
                    and not re.search(r"我|你|您", fact) and not _WEEKDAY.search(fact)):
                return _reply("reflect", "gentle", f"原来是{fact}啊。")
            return _reply("reflect", "neutral", f"好，是{fact}。")
        return _reply("reflect", "neutral", "好，按你刚说的来。")
    if route == "recall":
        return _recall(text, history, memories, readable)
    if route == "memory":
        intent = memory_intent.parse_memory_intent(text)
        if intent.action == "revoke":
            return _reply("listen", "gentle", "还没删除，请在这条记录上确认。")
        if intent.action == "remember" and intent.reason == "multiple_items":
            return _reply("listen", "neutral", "这句话里有几项不同的设置，请一项一项确认后再保存。")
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
_LABEL_PATTERN = "|".join(sorted(_EXPRESSION_LABELS | {"unknown"}))
_BARE_LABEL = re.compile(rf"(?:{_LABEL_PATTERN})[。.!?！？，,；;]*")
_VISUAL_OUTPUT = re.compile(
    r"(?:识别|表情|分类|你的|检测).{0,3}置信度"
    r"|置信度[^\d]{0,4}(?:0?\.\d+|\d+(?:\.\d+)?%)"
    r"|(?:表情|识别|分类|模型)(?:的)?(?:分数|得分)|非中性概率"
    r"|(?:0?\.\d+|\d+(?:\.\d+)?%)(?:的)?(?:置信度|概率)"
    rf"|(?:看到|看见|识别到|检测到|判定为|你的标签是)[：:]?(?:{_LABEL_PATTERN})"
    rf"|(?:情绪|标签)(?:是|为|[：:])(?:{_LABEL_PATTERN})(?![a-z])"
    rf"|(?:{_LABEL_PATTERN})(?:标签|[：:=]?\d+(?:\.\d+)?%?)"
    r"|(?:识别到|检测到|判定为|分类为|标签是)[：:]?(?:中性|高兴|惊讶|悲伤|愤怒|厌恶|恐惧|轻蔑)"
    r"|(?:从|在)(?:你的?)?(?:镜头|摄像头|画面|背景)(?:里|中)?.{0,6}(?:看到|看见|注意到|看出|拍到|拍下)"
    r"|(?:看到|看见|注意到)(?:你的?)?(?:镜头|摄像头|画面|背景)(?:里|中)"
    r"|(?:镜头|摄像头)(?:里|中)?.{0,4}(?:拍到|拍下|看出)"
)


def _validated_labels(labels):
    """Return (name, score) pairs, or None for anything we must not interpret."""
    if not isinstance(labels, (list, tuple)) or not labels:
        return None
    pairs = []
    for label in labels:
        if not isinstance(label, dict):
            return None
        name, score = label.get("label_id"), label.get("score")
        if (not isinstance(name, str) or name not in _EXPRESSION_LABELS
                or type(score) not in (float, int) or not 0 <= score <= 1):
            # This includes an explicit unknown. Never infer its missing label.
            return None
        pairs.append((name, score))
    return pairs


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


def _observation_context(ctx):
    """Provide short-lived interaction cues without describing the user's expression."""
    items = ctx.get("observations")
    if not isinstance(items, list):
        return {}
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
            if not item.get("model_version") or pairs is None:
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
    if quality in ("good", "low", "unavailable"):
        summary["camera_quality"] = quality
    if hint is not None:
        affect = dict(hint)
        direct = fresh_visual_affect(ctx.get("affect_state"))
        if direct is not None and type(direct.get("valence")) not in (int, float):
            direct = None
        latest = ((direct["valence"], direct["arousal"]) if direct else
                  _affect_from_weights(timeline[-1]) if timeline else None)
        if latest is not None:
            affect["valence"] = round(latest[0], 2)
            affect["arousal"] = round(latest[1], 2)
            # A trend needs at least two reliable frames, never a single one.
            if direct is None and len(timeline) >= 2:
                first = _affect_from_weights(timeline[0])
                delta = latest[0] - (first[0] if first else latest[0])
                affect["trend"] = "rising" if delta >= 0.15 else "falling" if delta <= -0.15 else "steady"
        summary["affect"] = affect
        if labels:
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


def _identity_fallback(ctx, text, history):
    """Known role and playback facts for simple questions if the provider fails."""
    question = _norm(text).rstrip("。.!?")
    if re.fullmatch(r"(?:你好[，,]?)?(?:你(?:是谁|叫什么(?:名字|名)?|的名字是什么)|"
                    r"(?:你|请|能不能|先|可以|简单|来|做|个){0,7}(?:介绍一下自己|介绍下自己|自我介绍|介绍你自己))(?:呀|啊|呢|吧|吗)?", question):
        role = role_profile(ctx.get("role"))
        if not role or role["id"] == "custom":
            role = role_profile("psyche")
        name = role["name"]
        answer = f"我是{name}，很高兴你来找我。"
        again = any(h["role"] == "assistant" and re.search(
            rf"(?:我是|我叫|叫我){re.escape(name)}", h["text"]) for h in history[-4:])
        if again:
            return _reply("listen", "gentle", f"叫我{name}就好。", "你想随便聊聊，或者想找个人听你讲，我都在。")
        return _reply("listen", "gentle", answer, "要是哪天不想费劲找话题，就换我讲点有趣的给你听。")
    if re.fullmatch(r"你(?:会|能|可以)(?:说话|发声|语音回复)(?:吗|么)?", question):
        if ctx.get("tts_degraded"):
            line = "可以，刚才那条语音没播出来，我先用字幕回复。"
        elif not ctx.get("audio_output"):
            line = "可以，打开播报就能听到我的声音。"
        else:
            line = "当然可以，我能用声音和你聊。"
        return _reply("listen", "gentle", line)
    return None


_ADDRESS_QUERY = re.compile(
    r"(?:那|所以)?(?:你(?:还)?(?:记得|知道)|还记得)?"
    r"(?:我是谁|我叫什么(?:名字|名)?|我的(?:名字|称呼)(?:是什么)?|"
    r"(?:你(?:该|应该|会|要)?)?(?:叫我什么|怎么称呼我)|"
    r"(?:(?:刚才|刚刚)我|我(?:刚才|刚刚)?)(?:请|让)你(?:叫我什么|怎么称呼我))"
    r"(?:了)?(?:吗|呢|呀|啊|么)?[。.!?]*"
)


def _address_answer(text, address, memories, evidence):
    """Answer a standalone name check only from an explicit, active preference."""
    if not _ADDRESS_QUERY.fullmatch(_norm(text)):
        return None
    if address:
        return _reply("reflect", "gentle", f"你让我叫你{address}。")
    for item in memories:
        if item.get("kind") != "preference":
            continue
        name = memory_intent.confirmed_address(item.get("text"))
        if name:
            if item.get("memory_id"):
                evidence.append({"type": "confirmed_memory", "id": item["memory_id"]})
            return _reply("reflect", "gentle", f"你喜欢我叫你{name}。")
    return None


def _session_scoped_memories(memories, address, paused):
    """Apply this chat's temporary address override without touching the store."""
    scoped = []
    for item in memories:
        is_address = (
            item.get("kind") == "preference"
            and preference_slot("preference", item.get("text", ""), None) == "address_name"
        )
        if is_address and (address or (paused and paused in item.get("text", ""))):
            continue
        scoped.append(item)
    return scoped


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
        # Stop a single array item from hiding several sentences, using the
        # exact same boundary definition as the streaming splitter and stable
        # sentence gate (hard/soft punctuation, decimals, abbreviations, quotes).
        units = sentence_units(s)
        if len(units) != 1 or units[0] != s:
            return True
        # Preserve the no-hidden-multiple-ellipsis guard while sharing the
        # hard/soft boundary definition above.
        if len(re.findall(r"\.{2,}", s)) > 1:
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


_CN_SUBJECT_RE = re.compile(
    r"(?P<self>我们|我这边|我这个|我那个|我这里|我那里|我这种|我|本助手|这个助手|"
    r"本数字人|这个数字人|本人)"
    r"|(?P<other>你们|你|您|他们|她们|它们|他|她|它|别人|对方|这个|那个|这些|那些|"
    r"这位|那位|这里|那里|有人|同学|朋友|家人|老师|医生|自己)"
)
_CN_CLAUSE_SPLIT = re.compile(r"[，,。！？!?；;：:\n]+|—+|–+")
_CN_FILLER_PREFIX = re.compile(
    r"^(?:(?:嗯|啊|哦|呃|唉|喂|抱歉|对不起|不好意思|其实|说实话|目前|现在|当前|"
    r"暂时|也|还|都|又|再|就|才|先|一直|所以|因此|但是|但|不过|而且|并且|然后|"
    r"而|却|真的|实在|只是|只|仅|这轮|这一轮|这一句|这条|这里|那么|好|行|请|"
    r"当前版本|本版本|当前系统|本系统|本程序|这个版本)*)$"
)
_CN_COPULA_NEGATED_PREFIX = re.compile(
    r"(?:不是|并非|并不是|绝不是|绝非|才不是)(?:因为|由于|说)?(?:我|自己)?$"
)
_CN_NEGATED_PREFIX = re.compile(
    r"(?:并不|并非|并不是|不是|不会|不能|不可以|不仅|不仅仅|不只|不单|不光|不只是|"
    r"不|没|没有|未必|绝非|绝不|绝不是|绝不能|才不是)$"
)
_CN_REPORTED_PREFIX = re.compile(
    r"(?:你|您|他|她|他们|她们|别人|对方|那个|那位|有人|担心|误以为|以为|觉得|认为).{0,8}"
    r"(?:说|告诉|提到|听说|理解|知道|记得|觉得|认为|发现|表示|问|担心|误以为|以为)(?:过)?"
    r".{0,3}(?:我|自己)?$"
    r"|(?:别|不要)?(?:以为|觉得|认为|担心|误以为)(?:我|自己)?$"
    r"|(?:我)?(?:从)?(?:没|没有|从未|从来没|从没|并未)(?:说过?|讲过?|表示过?|声称过?|说|认为)"
    r"(?:过)?(?:我|自己)?$"
    r"|(?:不是|并非|并不是)(?:在)?说(?:我|自己)?$"
)
_CN_VOICE_UNAVAILABLE = re.compile(
    r"(?:我(?:的)?)?(?:语音|声音|发声(?:设备|功能|能力)?|语音(?:功能|通道|能力)|"
    r"声音(?:功能|能力))"
    r"(?:暂时|目前|现在|当前|还|也|已经)?"
    r"(?:不可用|不能用|无法使用|未启用|没启用|尚未开启|尚未启用|未开启|没开启|"
    r"关闭|坏了|故障|失效|没开|用不了|不支持)"
)
_CN_VOICE_DENIAL = re.compile(
    r"(?:不能|不可以|无法|不会|没法|没办法|没有办法|不具备|不支持|没有|缺乏|发不了|"
    r"发不出|说不了|说不出)"
    r"(?:再|继续|给(?:你|我|他|她|您)(?:发|发送)?|向(?:你|我|他|她|您)(?:发|发送)?|"
    r"用|以|靠|通过|发出|使用|讲|说|发|发送|任何|一点|一个|的)*"
    r"(?:发声|说话|语音|声音|开口(?:说话)?|讲话|播报|朗读|出声|话|声)"
    r"(?:能力|功能)?"
    r"(?=$|[，,。！？!?；;：:\s]|(?:回复|回答|交流|沟通|聊天|对话|联系|说话|讲话|"
    r"发声|播报|朗读|给你|给我|来|去|了|过|的|啊|呀|呢|吧|嘛|哈|你|我|他|她|您|大家|"
    r"一下|能力|功能)|(?:和|跟|与|向|对)(?:你|我|他|她|您|大家)(?:交流|沟通|聊天|对话|说话|讲话))"
)
_CN_ONLY_TEXT = re.compile(
    r"(?:只支持|只具备|只使用|只用|仅支持|仅具备|只会用|只会|只能|仅能|仅会|只)"
    r"(?:(?:给|和|与|跟|同|向)(?:你|我|他|她|您))?"
    r"(?:用|以|靠|通过|回复|回答|发|发送|输出|提供|打)?"
    r"(?:文字|文本|纯文本|打字)(?:来|和你|给你|与你|跟你|同你)?"
    r"(?:交流|交互|回复|回答|对话|沟通|聊天|联系|能力|方式)?(?:能力|方式)?"
    r"(?:你|我|他|她|您|大家|一下|了|就好)?"
    r"(?=$|[，,。！？!?；;：:\s])"
)
_CN_OMITTED_TEXT_IDENTITY = re.compile(
    r"^(?:作为(?:一个|个|名)?)?(?:(?:纯|只|仅)(?:文字|文本)(?:ai|助手|模型|机器人|数字人)?|"
    r"(?:文字|文本)(?:ai|助手|模型|机器人|数字人))$"
)
_CN_TEXT_IDENTITY = re.compile(
    r"(?:只是|仅仅是|不过是|单纯是|只是单纯的|是|属于)"
    r"(?:一个|个)?(?:纯)?(?:文字|文本|语言模型|文字模型|文本模型)"
    r"(?:ai|助手|模型|机器人|数字人)?"
    r"(?=$|[^\w]|(?:但|而)?(?:不能|无法|不会|没有|只|仅))"
)
_EN_CLAUSE_SPLIT = re.compile(r"[.!?;,\n]+|—+|–+|\s+-\s+")
_EN_SELF_VOICE_UNAVAILABLE = re.compile(
    r"\b(?:my|our|this assistant's|the assistant's|this ai's|the digital human's)\s+"
    r"(?:voice|speech|audio(?:\s+output)?|tts)\b[^.!?;,\n]{0,50}?"
    r"(?:(?<!not )(?<!isn't )(?<!aren't )(?:unavailable|disabled|broken|off|unusable)\b"
    r"|(?:is|are|seems?|was|were)\s+(?:not|n't)\s+(?:working|available|functioning|usable)\b"
    r"|(?:is|are|was|were)n't\s+(?:working|available|functioning|usable)\b"
    r"|(?:does|do|did)(?:n't|\s+not)\s+work\b"
    r"|not\s+(?:working|available|functioning|usable)\b)"
)
_EN_SUBJECT_RE = re.compile(
    r"(?P<self>\bi\b|\bwe\b|\bi'm\b|\bwe're\b|\bi am\b|\bwe are\b|\bmy\b|\bour\b|"
    r"\bthis assistant\b|\bthe assistant\b|\bthis ai\b|\bthe digital human\b|\bthis bot\b)"
    r"|(?P<other>\byou\b|\byour\b|\byou're\b|\byou are\b|\bhe\b|\bshe\b|\bit\b|\bthey\b|"
    r"\bthem\b|\btheir\b|\bhim\b|\bher\b|\bsomeone\b|\bothers\b|\bpeople\b|\bthe user\b|"
    r"\bthat assistant\b|\bthat ai\b|\bthe system\b|\bthis system\b|\bthe app\b|\bthe server\b)"
)
_EN_FILLER_PREFIX = re.compile(
    r"^(?:(?:sorry|well|oh|um|uh|yes|no|but|and|so|currently|temporarily|also|just|"
    r"really|unfortunately|honestly|please|actually|basically|maybe|perhaps)[\s,;\-]*)*$",
    re.I,
)
_EN_NEGATED_ONLY_PREFIX = re.compile(
    r"(?:\b(?:do not|don't|does not|doesn't|did not|didn't|is not|isn't|are not|"
    r"aren't|am not|was not|wasn't|were not|weren't|cannot|can not|can't|won't|"
    r"would not|should not|shouldn't|not|never)\s*"
    r"(?:(?:only|just|saying|claiming|meaning|suggesting)\s*)?(?:that\s+)?(?:i\s*)?"
    r"|\bi\s+no\s+longer\s*)$", re.I
)
_EN_REPORTED_PREFIX = re.compile(
    r"\b(?:you|he|she|they|someone|others|the user)\b[^,.;]{0,20}"
    r"\b(?:said|says|told|mentioned|think|thinks|thought|believe|believes|believed|"
    r"assume|assumed|worried|worries|reports?|asked)\b"
    r"(?:\s+that)?(?:\s+(?:i|me))?\s*$", re.I
)
_EN_COPULA_NEGATED_PREFIX = re.compile(
    r"(?:\bnot\s+(?:because|that|since|due to|saying|claiming|meaning|suggesting)\s*"
    r"(?:that\s+)?(?:i\s*)?$"
    r"|\bnot\s*$"
    r"|\bi\s+(?:never|didn'?t|did not|have not|haven't|was not|wasn't|am not|'m not)\s+"
    r"(?:say|said|claim|claimed|mean|meant|suggest|suggested)\s*(?:that\s+)?(?:i\s*)?$)", re.I
)
_EN_DENY_SPEAK = re.compile(
    r"\b(?:can't|cannot|can not|can no longer|am unable to|am not able to|unable to|"
    r"'m not able to|don't|do not)\s+"
    r"(?:(?:really\s+)?(?:speak|talk|use (?:my\s+|our\s+)?voice|produce voice|make sounds?|"
    r"(?:reply|respond) with (?:voice|audio)|send (?:a\s+)?voice (?:message|messages?))\b"
    r"|have\s+(?:the\s+)?ability\s+to\s+(?:speak|talk|use\s+voice)\b)"
    r"(?=$|[.,!?;:]|\s+with\b|\s+(?:using|through|via)\b|\s+at all\b|\s+(?:anymore|any more)\b|"
    r"\s+right now\b|\s+to\s+(?:you|me|him|her|them|us|anyone|someone|people|everyone|"
    r"speak|talk|reply|respond|answer|communicate|chat)\b)"
)
_EN_NO_VOICE = re.compile(
    r"\b(?:no\s+(?:voice|speech|audio|tts|text-to-speech)"
    r"(?:\s+(?:capability|abilities|ability|function|output|channel))?(?!\s+(?:in|on|for|with|about)\b)"
    r"|without\s+(?:a\s+|any\s+)?(?:voice|speech|audio|tts|text-to-speech)\b"
    r"|(?:don't|doesn't|do not|does not)\s+have\s+(?:a\s+|any\s+)?(?:voice|speech|audio|tts|"
    r"text-to-speech)(?:\s+(?:capability|abilities|ability|function|output|channel))?\b)"
)
_EN_ONLY_TEXT = re.compile(
    r"\b(?:can only|only|just)\s+(?:respond|reply|answer|communicate|chat|talk|write|type|send|use)"
    r"\b[^,.;]{0,30}?\b(?:with|in|using|via|through|by)\s+text\b"
    r"|\b(?:only|just)\s+support(?:s)?\s+text(?:[- ]only| chat| messaging)?\b"
    r"|\bsupport(?:s)?\s+only\s+text(?:[- ]only| chat| messaging)?\b"
    r"|\b(?:can only|only|just)\s+(?:respond|reply|answer)\s+(?:with\s+)?text\b"
    r"|\b(?:can only|only|just)\s+(?:send|use)\s+text\b"
    r"|\b(?:can only|only|just)\s+type(?:\s*,\s*not\s+(?:speak|talk))?\b"
    r"|\b(?:write|type|send|show|display|output)\s+only\s+text\b"
    r"|\bonly\s+text(?:\s+(?:replies|responses|chat|messaging|mode))?\b"
    r"|\b(?:limited|restricted)\s+to\s+text\b"
)
_EN_TEXT_IDENTITY = re.compile(
    r"\b(?:i am|i'm|this assistant is|the assistant is|this ai is|the digital human is|this bot is)"
    r"\s+(?:just\s+|only\s+)?(?:a\s+)?(?:pure\s+)?text[- ]only(?:\s+(?:ai|model|assistant|bot))?\b"
    r"|\b(?:i am|i'm|this assistant is|the assistant is|this ai is|the digital human is|this bot is)"
    r"\s+(?:just\s+|only\s+)?(?:a\s+)?(?:pure\s+)?text\s+(?:ai|model|assistant|bot)\b"
)
_EN_OMITTED_TEXT_IDENTITY = re.compile(
    r"^(?:as\s+)?(?:a\s+)?text[- ]only(?:\s+(?:ai|assistant|model|bot))?$"
    r"|^(?:as\s+)?(?:a\s+)?(?:pure\s+)?text\s+(?:ai|assistant|model|bot)$"
)


def _cn_subject_before(prefix: str):
    last = None
    for match in _CN_SUBJECT_RE.finditer(prefix):
        last = match
    if last is None:
        return None
    return "self" if last.group("self") else "other"


def _en_subject_before(prefix: str):
    last = None
    for match in _EN_SUBJECT_RE.finditer(prefix):
        last = match
    if last is None:
        return None
    return "self" if last.group("self") else "other"


def _cn_prefix_permits_self(prefix: str):
    if not prefix:
        return True
    if _CN_COPULA_NEGATED_PREFIX.search(prefix) or _CN_REPORTED_PREFIX.search(prefix):
        return False
    if _CN_OMITTED_TEXT_IDENTITY.fullmatch(prefix):
        return True
    return bool(_CN_FILLER_PREFIX.fullmatch(prefix))


def _en_prefix_permits_self(prefix: str):
    if not prefix:
        return True
    stripped = prefix.strip()
    if _EN_COPULA_NEGATED_PREFIX.search(stripped) or _EN_REPORTED_PREFIX.search(stripped):
        return False
    if _EN_OMITTED_TEXT_IDENTITY.fullmatch(stripped):
        return True
    return bool(_EN_FILLER_PREFIX.fullmatch(prefix))


def _cn_self_or_omitted(prefix: str, *, negated: re.Pattern | None = None,
                        allow_omitted: bool = True):
    if negated is not None and negated.search(prefix):
        return False
    if _CN_REPORTED_PREFIX.search(prefix):
        return False
    subject = _cn_subject_before(prefix)
    if subject == "self":
        return True
    if subject == "other":
        return False
    return allow_omitted and _cn_prefix_permits_self(prefix)


def _en_self_or_omitted(prefix: str, *, negated: re.Pattern | None = None,
                        allow_omitted: bool = True):
    if negated is not None and negated.search(prefix):
        return False
    if _EN_REPORTED_PREFIX.search(prefix):
        return False
    subject = _en_subject_before(prefix)
    if subject == "self":
        return True
    if subject == "other":
        return False
    return allow_omitted and _en_prefix_permits_self(prefix)


def _capability_denial_cn(clause: str) -> bool:
    if not clause:
        return False
    if _CN_OMITTED_TEXT_IDENTITY.fullmatch(clause):
        return True
    for match in _CN_VOICE_UNAVAILABLE.finditer(clause):
        prefix = clause[: match.start()]
        raw = match.group(0)
        if _CN_REPORTED_PREFIX.search(prefix):
            continue
        if raw.startswith(("我", "我们")):
            return True
        subject = _cn_subject_before(prefix)
        if subject == "self":
            return True
        # "语音暂时没开启" is a channel-state statement unless attributed to
        # the assistant itself ("我的语音..." / "我目前语音...").
        if subject == "other" or not _cn_prefix_permits_self(prefix):
            continue
    for match in _CN_VOICE_DENIAL.finditer(clause):
        prefix = clause[: match.start()]
        if _cn_self_or_omitted(prefix, negated=_CN_COPULA_NEGATED_PREFIX):
            return True
    for match in _CN_ONLY_TEXT.finditer(clause):
        prefix = clause[: match.start()]
        if _cn_self_or_omitted(prefix, negated=_CN_NEGATED_PREFIX):
            return True
    for match in _CN_TEXT_IDENTITY.finditer(clause):
        prefix = clause[: match.start()]
        if _cn_self_or_omitted(prefix, negated=_CN_NEGATED_PREFIX):
            return True
    return False


def _capability_denial_en(clause: str) -> bool:
    if not clause:
        return False
    if _EN_OMITTED_TEXT_IDENTITY.fullmatch(clause):
        return True
    for match in _EN_SELF_VOICE_UNAVAILABLE.finditer(clause):
        # Possessive self ("my voice") is explicit inside the match unless reported.
        prefix = clause[: match.start()].strip()
        if (_EN_REPORTED_PREFIX.search(prefix)
                or _EN_COPULA_NEGATED_PREFIX.search(prefix)):
            continue
        return True
    for match in _EN_DENY_SPEAK.finditer(clause):
        prefix = clause[: match.start()]
        if _en_self_or_omitted(prefix, negated=_EN_COPULA_NEGATED_PREFIX):
            return True
    for match in _EN_NO_VOICE.finditer(clause):
        prefix = clause[: match.start()]
        if _en_self_or_omitted(prefix, negated=_EN_COPULA_NEGATED_PREFIX):
            return True
    for match in _EN_ONLY_TEXT.finditer(clause):
        prefix = clause[: match.start()]
        if _en_self_or_omitted(prefix, negated=_EN_NEGATED_ONLY_PREFIX):
            return True
    for match in _EN_TEXT_IDENTITY.finditer(clause):
        prefix = clause[: match.start()].strip()
        if (_EN_REPORTED_PREFIX.search(prefix)
                or _EN_COPULA_NEGATED_PREFIX.search(prefix)):
            continue
        return True
    return False


def _capability_denial_text(text: str) -> bool:
    """Match explicit assistant self-denial of voice/text ability.

    Each clause is bound to its own subject. A first-person subject before the
    ability predicate is required (or an unambiguous subjectless capability
    fragment such as "纯文本模型，无法语音回复。"); reported/second/third-person
    statements ("我理解你现在不能说话", "I understand you cannot speak"),
    negated restrictions ("我并不只会发文字", "I don't only respond with text")
    and positive mixed capabilities ("我是文字和语音都支持的数字人") are ignored.
    """
    if not isinstance(text, str) or not text.strip():
        return False
    raw = unicodedata.normalize("NFKC", text).lower().replace("’", "'")
    compact = re.sub(r"\s+", "", raw)
    for clause in _CN_CLAUSE_SPLIT.split(compact):
        if clause and _capability_denial_cn(clause):
            return True
    spaced = re.sub(r"\s+", " ", raw).strip()
    for clause in _EN_CLAUSE_SPLIT.split(spaced):
        clause = clause.strip()
        if clause and _capability_denial_en(clause):
            return True
    return False

def _capability_denial(candidate):
    parts = [*(candidate.get("sentences") or []), (candidate.get("memory_draft") or {}).get("text", "")]
    return _capability_denial_text("".join(part for part in parts if isinstance(part, str)))

def _hard_violation(candidate):
    parts = [*candidate["sentences"], (candidate["memory_draft"] or {}).get("text", "")]
    normalized = [_norm(part) for part in parts]
    text = "".join(normalized)
    raw_capability_text = "".join(part for part in parts if isinstance(part, str))
    if _capability_denial_text(raw_capability_text):
        return True
    if (_clinical_output_violation(parts) or _VISUAL_OUTPUT.search(text)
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
        if isinstance(reply, dict) and _capability_denial(reply):
            _log_capability_block(reply, "gate")
        logger.error("预审/动态短句未通过出口校验，已退回通用句")
        return _reply("listen", "gentle", "我在听。")
    return reply


def validate_delivery(reply) -> ApprovedReply:
    """Validate and snapshot a complete reply before memory, captions and speech consume it."""
    checked = _gate(reply, _config().policy)
    return {**checked, "sentences": list(checked["sentences"]),
            "memory_draft": dict(checked["memory_draft"]) if checked["memory_draft"] else None}


# 只认用户对助手说的“再说一遍/重复刚才那句”。整段文本里出现“再说一遍”
# 可能只是用户自己的安排（“下周五还得再说一遍”），不能据此跳过重复检测。
# 前缀词不能互相包含（“麻烦你”和“麻烦/你”并存会让重复文本指数回溯）；
# “我想让你/想请你”拆成 我想/想 + 让/请 + 你，由 * 顺序消费。
_REPEAT_REQUEST = re.compile(
    r"^(?:请|你|麻烦|帮我|给我|那就|好|行|能|能不能|可以|可不可以|"
    r"我想|想|要|让\s*[，,]?\s*)*"
    r"(?:(?:再|重新)(?:说|讲|读|念|练|做|试|来|放|示范)?(?:一遍|一次|一下)"
    r"|重复(?:一下|一遍|一次)?"
    r"(?:刚才那?句(?:话)?|这句(?:话)?|上面那?句(?:话)?|刚才的?问题)?)"
    r"(?:刚才那?句(?:话)?|这句(?:话)?|上面那?句(?:话)?|刚才的?问题)?"
    r"(?:吧|吗|好吗|可以吗|行吗)?$"
)
# 写稿/示范/跟读类请求同样允许复用原句，但必须是对助手的直接指令。
_DRAFT_REQUEST = re.compile(
    r"^(?:请|你|麻烦|帮我|给我|那就|好|行|能|能不能|可以|可不可以"
    r"\s*[，,]?\s*)*"
    r"(?:复述我|照(?:我|刚才的)?原话|跟(?:我|着)读|"
    r"(?:帮|替|代)我(?:写|拟|说|改)|给我一句|示范(?:一下)?)"
)


def _repeat_requested(text):
    return any(
        _REPEAT_REQUEST.match(clause) or _DRAFT_REQUEST.match(clause)
        for clause in _direct_clauses(text)
    )


_DRAFT_REWRITE = ("请重新写一版完整短稿，按指定句数直接给成稿。"
                  "用新的措辞组织主题，第一句面向听众开口，别逐字照读用户的背景。")


def _draft_background(context):
    """Distinguish drafting new lines from quoting or reading supplied wording."""
    if not context.get("reply_style", {}).get("target_sentences"):
        return set()
    text = context.get("text", "")
    if re.search(r"原话|原文|照读|照念|照抄|保留|引用|跟读|复述|不改|不要改|一字不", text):
        return set()
    return {key for s in sentence_units(text) if len(key := _loose_duplicate_key(s)) >= 10}


def _copies_draft_line(line, background):
    if line in background:
        return True
    # Allow topic vocabulary and legitimate rewrites. Only match a near-verbatim
    # long sentence padded by a single short insertion inside the original.
    for source in background:
        extra = len(line) - len(source)
        if len(source) < 16 or not 1 <= extra <= 3 or line[:4] != source[:4]:
            continue
        i = next((p for p, (a, b) in enumerate(zip(line, source)) if a != b), len(source))
        if line[i+extra:] == source[i:]:
            return True
    return False


def _user_voice_echoes(context):
    current = context.get("text", "")
    if _repeat_requested(current):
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


_STREAM_PENDING_LIMIT = 16
_STREAM_UNCONSUMED_BYTES = 8192
_STREAM_READER_JOIN_SECONDS = 1.0


class _CandidateFIFO:
    """单读者/单消费者的有界候选句 FIFO（01.3 第 1 条）。

    临界区只做入队/出队/关闭，网络、审核和回调都在锁外。待审句超过 16 或
    未消费文本（含尚未成句的尾串）超过 8192 UTF-8 字节时立即中止生产、清除
    未审并记 ``buffer_limit``；``finish``/``close`` 唤醒等待中的两端。
    """

    def __init__(self, max_items=_STREAM_PENDING_LIMIT, max_bytes=_STREAM_UNCONSUMED_BYTES):
        self._cond = threading.Condition()
        self._items = deque()
        self._sizes = deque()
        self._bytes = 0
        self.max_items = max_items
        self.max_bytes = max_bytes
        self._closed = False
        self._done = False
        self._error = None
        self.peak_items = 0
        self.peak_bytes = 0
        self.cleared = 0

    def _clear_locked(self):
        self.cleared += len(self._items)
        self._items.clear()
        self._sizes.clear()
        self._bytes = 0

    def put(self, sentence, tail_bytes=0, cancelled=None):
        size = len(sentence.encode("utf-8"))
        tail = max(0, int(tail_bytes or 0))
        with self._cond:
            if self._closed or self._done or self._error is not None:
                return False
            if cancelled is not None and cancelled():
                self._error = "cancelled"
                self._clear_locked()
                self._cond.notify_all()
                return False
            if (len(self._items) + 1 > self.max_items
                    or self._bytes + size + tail > self.max_bytes):
                self._error = "buffer_limit"
                self._clear_locked()
                self._cond.notify_all()
                return False
            self._items.append(sentence)
            self._sizes.append(size)
            self._bytes += size
            self.peak_items = max(self.peak_items, len(self._items))
            self.peak_bytes = max(self.peak_bytes, self._bytes + tail)
            self._cond.notify_all()
            return True

    def check_tail(self, tail_bytes, cancelled=None):
        """无界 token 串尚未成句时也计入未消费字节，超限立即 buffer_limit。"""
        tail = max(0, int(tail_bytes or 0))
        with self._cond:
            if self._closed or self._done or self._error is not None:
                return False
            if cancelled is not None and cancelled():
                self._error = "cancelled"
                self._clear_locked()
                self._cond.notify_all()
                return False
            total = self._bytes + tail
            self.peak_bytes = max(self.peak_bytes, total)
            if total > self.max_bytes:
                self._error = "buffer_limit"
                self._clear_locked()
                self._cond.notify_all()
                return False
            return True

    def take(self, cancelled=None):
        with self._cond:
            while (not self._items and not self._done and not self._closed
                   and self._error is None):
                if cancelled is not None and cancelled():
                    if self._error is None:
                        self._error = "cancelled"
                        self._clear_locked()
                        self._cond.notify_all()
                    break
                # 短轮询让取消/断开唤醒阻塞在空队列上的消费者；reader 卡在
                # 不响应取消的 provider 里时，消费者也不能一直等它。
                self._cond.wait(0.02)
            if cancelled is not None and cancelled() and self._error is None:
                self._error = "cancelled"
                self._clear_locked()
                self._cond.notify_all()
                return None
            if not self._items:
                return None
            sentence = self._items.popleft()
            self._bytes -= self._sizes.popleft()
            self._cond.notify_all()
            return sentence

    def finish(self, error=None):
        with self._cond:
            if error is not None and self._error is None and not self._closed:
                self._error = error
                if error in ("buffer_limit", "cancelled"):
                    self._clear_locked()
            self._done = True
            self._cond.notify_all()

    def close(self):
        with self._cond:
            self._closed = True
            self._clear_locked()
            self._cond.notify_all()

    def error(self):
        with self._cond:
            return self._error

    def state(self):
        with self._cond:
            return {"done": self._done, "error": self._error,
                    "pending": len(self._items), "bytes": self._bytes}


# Markdown line breaks after a spoken Chinese pause can span several deltas.
# Normalize only after assembly and before every gate. Never invent a full stop,
# accept an unterminated sentence or strip arbitrary control characters.
_LINE_PAUSE = re.compile(r"(?<=[\u4e00-\u9fff])(?:…{1,2}|—{1,2}|，)[ ]{0,4}\r?\n[ ]{0,4}(?=[\u4e00-\u9fff])")


_WAIT_DURATION = re.compile(
    r"(?:等候?|等待|盼|发(?:出去|出|完)?|发到群里|晾)(?:了|着)?(?:整整|足足|将近|快|大约)?"
    r"([零一二两三四五六七八九十百千半]+|\d+(?:\.\d+)?)(?:个)?(小时|分钟|秒钟?|星期|礼拜|月|天|年)")


def _unsupported_wait(context, line):
    """An elapsed activity in the story is not evidence for a wait of that duration."""
    if not (context.get("reply_style", {}).get("sharing") or context.get("dialogue_task") == "follow"
            or context.get("companion") or re.search(r"没人回|没有人回|没回复|没回应", line)):
        return False
    claims = set(_WAIT_DURATION.findall(line))
    if not claims:
        return False
    sources = [item["text"] for item in context.get("history", ()) if item["role"] == "user"]
    return not claims.issubset(_WAIT_DURATION.findall("\n".join([*sources, context["text"]])))


def _draft_terminal(line, context):
    # A casual final wave is punctuation. Normalize before checking stability
    # and review, never patch a blank, a dangling comma or an unclosed quote.
    line = normalize_draft_time(line, context.get("draft_constraints", {}))
    return re.sub(r"(?<=[\u3400-\u9fff])[~～]{1,3}$", "。", line.strip()) if isinstance(line, str) else line


def _short_message_lead(line):
    """A greeting/thanks is often punctuated separately from the message body."""
    return (isinstance(line, str) and line.endswith(("。", "！", "!"))
            and len(_loose_duplicate_key(line)) <= 6 and is_stable_sentence(line))


def _join_message(lead, body):
    return lead.rstrip("。！!") + "，" + body


def _stream_candidate_result(runtime, context, fallback, cancelled, deadline, mode, hooks):
    """Incremental generation: one reader, one serial review consumer (01.3).

    The reader thread drains the model stream as fast as the provider sends it
    (never waiting for a review to return), splits complete candidates with the
    same stable boundaries and pushes them into a bounded FIFO.  The consumer
    validates gates, asks the independent reviewer for the full prefix 1…i,
    checks cancellation and remaining budget before and after every review and
    only then hands the approved sentence to ``hooks['delta']``/``hooks['sentence']``.
    Termination keeps the first cause, counters and a ``complete`` flag, and is
    reported through ``hooks['summary']`` (enums/counts only, never text).
    """
    limits = _limits(runtime.policy, mode)
    style = context.get("reply_style", {
        "max_sentences": runtime.policy["max_sentences"],
        "max_questions": runtime.policy.get("max_clarifications", 1),
    })
    max_sentences = limits["max_sentences"] if mode == EXTENDED else style["max_sentences"]
    prefix_limits = {
        **limits, "min_sentences": 1, "max_sentences": max_sentences,
        "min_total_chars": 0,
    }
    intent = fallback.get("intent", "listen")
    if intent not in runtime.policy["intents"]:
        intent = "listen"
    # Plain streaming text has no style field. Use the same reviewed style
    # for the streaming candidate, captions and TTS, leaving fallbacks intact.
    voice_style = context.get("strategy", {}).get("voice_style", fallback.get("voice_style", "neutral"))
    if voice_style not in runtime.policy["voice_styles"]:
        voice_style = "neutral"
    previous_questions = _last_reply_questions(context.get("history", ()))
    echoes = _user_voice_echoes(context)
    draft_background = _draft_background(context)
    recent_pairs = _recent_turn_pairs(context.get("history", ()))
    current_input = _norm(context.get("text", ""))
    recent_sentence_keys = _recent_sentence_keys(
        context.get("history", ()), context.get("text", ""))
    repeat_requested = _repeat_requested(context.get("text", ""))
    needs_content = _needs_content(context)
    review_tip = ""
    delivered: list[str] = []
    buffer = SentenceBuffer(max_chars=limits["max_chars_per_sentence"], soft_split=False)
    fifo = _CandidateFIFO()
    reader_stop = threading.Event()
    counts = {"read": 0, "approved": 0, "sent": 0}
    state = {"terminal": None, "duplicate_skip": None}

    def stopped(reason):
        if state["terminal"] is None:
            state["terminal"] = reason

    def reader_cancelled():
        return bool(cancelled()) or reader_stop.is_set()

    def advice_violation(sentences):
        return runtime.policy and style.get("allow_advice") is False and any(
            _offers_advice(s) for s in sentences)

    def tail_bytes():
        return len(buffer.pending().encode("utf-8"))

    def reader_main():
        d_token = provider_deadline.set(deadline)
        c_token = provider_cancelled.set(reader_cancelled)
        error = None
        stream = None
        iterator = None
        try:
            stream = runtime.stream_generate(context)
            iterator = iter(stream)
            eof = False
            while True:
                if cancelled():
                    error = "cancelled"
                    break
                if reader_stop.is_set():
                    break
                if remaining(deadline) <= 0:
                    error = "generation_timeout"
                    break
                try:
                    delta = next(iterator)
                except StopIteration:
                    eof = True
                    break
                except ProviderRequestCancelled:
                    error = "cancelled" if cancelled() else (
                        None if reader_stop.is_set() else "provider_error")
                    break
                except TimeoutError:
                    if cancelled():
                        error = "cancelled"
                    elif reader_stop.is_set():
                        error = None
                    else:
                        error = "generation_timeout"
                    break
                except Exception:
                    if cancelled():
                        error = "cancelled"
                    elif reader_stop.is_set():
                        error = None
                    else:
                        error = "provider_error"
                    break
                if cancelled():
                    error = "cancelled"
                    break
                if reader_stop.is_set():
                    break
                if not isinstance(delta, str):
                    error = "provider_error"
                    break
                if not delta:
                    continue
                model_delta = hooks.get("model_delta")
                if model_delta:
                    try:
                        model_delta(delta)
                    except Exception:
                        error = "provider_error"
                        break
                try:
                    pieces = buffer.feed(delta)
                except Exception:
                    error = "provider_error"
                    break
                overflow = False
                for sentence in pieces:
                    counts["read"] += 1
                    if not fifo.put(sentence, tail_bytes(), cancelled):
                        overflow = True
                        break
                if overflow:
                    error = fifo.error()
                    break
                if not fifo.check_tail(tail_bytes(), cancelled):
                    error = fifo.error()
                    break
            if eof and error is None and not reader_stop.is_set():
                if cancelled():
                    error = "cancelled"
                else:
                    try:
                        tail_sentences = buffer.flush()
                    except Exception:
                        tail_sentences = []
                        error = "provider_error"
                    if error is None:
                        for sentence in tail_sentences:
                            counts["read"] += 1
                            if not fifo.put(sentence, 0, cancelled):
                                error = fifo.error()
                                break
        except Exception:
            if not reader_stop.is_set() and not cancelled():
                error = "provider_error"
        finally:
            if iterator is not None:
                close = getattr(iterator, "close", None)
                if close:
                    try:
                        close()
                    except Exception:
                        pass
            if stream is not None and stream is not iterator:
                close = getattr(stream, "close", None)
                if close:
                    try:
                        close()
                    except Exception:
                        pass
            fifo.finish(error)
            provider_cancelled.reset(c_token)
            provider_deadline.reset(d_token)

    outcome_reply = None
    outcome_reason = None
    outcome_complete = False
    deadline_token = provider_deadline.set(deadline)
    cancel_token = provider_cancelled.set(cancelled)
    reader = None
    try:
        if remaining(deadline) <= 0:
            outcome_reply, outcome_reason = fallback, "generation_timeout"
        else:
            reader = threading.Thread(
                target=reader_main, daemon=True,
                name=f"stream-reader-{context.get('turn_id', 'turn')}")
            reader.start()
            while True:
                _checkpoint(cancelled)
                sentence = fifo.take(cancelled)
                if sentence is None:
                    break
                sentence = sentence.strip() if isinstance(sentence, str) else ""
                if style.get("message"):
                    sentence = _draft_terminal(sentence, context)
                if style.get("message") and _short_message_lead(sentence):
                    # Don't expose a salutation before the main point arrives.
                    # An incomplete or rejected continuation invalidates the pair.
                    body = _draft_terminal(fifo.take(cancelled), context)
                    _checkpoint(cancelled)
                    if body is not None:
                        if not is_stable_sentence(body):
                            stopped("unstable_boundary")
                            break
                        sentence = _join_message(sentence, body)
                    elif fifo.error():
                        stopped(fifo.error())
                        break
                if "\n" in sentence and not repeat_requested:
                    sentence = _LINE_PAUSE.sub("，", sentence)
                if (context.get("dialogue_task") in {"follow", "message", "shorten", "revise", "celebrate"}
                        or context.get("turn_plan") or style.get("sharing")):
                    sentence = re.sub(r"(?<=[\w”])—{1,2}(?=[\w“])", "，", sentence)
                if not sentence:
                    continue
                # P0-04: only a hard sentence end with closed quotes/brackets may be
                # reviewed and sent to captions/TTS. Soft punctuation fragments wait.
                if not is_stable_sentence(sentence):
                    stopped("unstable_boundary")
                    break
                # Sentence-level duplicate: skip only the duplicate candidate and keep
                # scanning later sentences. Only an entirely duplicate turn falls back.
                current_key = _loose_duplicate_key(sentence)
                if _copies_draft_line(current_key, draft_background):
                    # A prefix already heard cannot be replaced. Skip only the echo.
                    if delivered:
                        state["duplicate_skip"] = "turn_style"
                        continue
                    stopped("turn_style" if context.get("correction") else "draft_echo")
                    break
                delivered_keys = {_loose_duplicate_key(item) for item in delivered}
                if (current_key in delivered_keys
                        or (not repeat_requested and current_key in recent_sentence_keys)):
                    state["duplicate_skip"] = "turn_style"
                    continue
                candidate = {"intent": intent, "sentences": [*delivered, sentence],
                             "voice_style": voice_style, "memory_draft": None}
                sentences = candidate["sentences"]
                if len(sentences) > max_sentences or _invalid_candidate(candidate, prefix_limits):
                    stopped("invalid_structure")
                    break
                if _capability_denial(candidate):
                    _log_capability_block(candidate, "stream")
                    stopped("capability_denial")
                    break
                if _hard_violation(candidate):
                    stopped("hard_boundary")
                    break
                # Do not ship filler then try to repair the line in a later
                # sentence. Continue reading for a useful sentence from this
                # same generation; any accepted line is still reviewed.
                if ((needs_content and current_key in _BACKCHANNELS)
                        or _unsupported_wait(context, sentence)
                        or task_mismatch(context, sentence, first=not delivered)):
                    state["duplicate_skip"] = "turn_style" if context.get("correction") else "task_mismatch"
                    continue
                if sum(_question_count(s) for s in sentences) > style["max_questions"]:
                    stopped("turn_style")
                    break
                if advice_violation(sentences):
                    stopped("turn_style")
                    break
                if any(_question_count(s) and _norm(s).strip(_TRAILING_MARKS) in previous_questions
                       for s in sentences):
                    stopped("turn_style")
                    break
                if echoes and any(_norm(s).strip(_TRAILING_MARKS) in echoes for s in sentences):
                    stopped("turn_style")
                    break
                reply_text = _norm("".join(sentences))
                repeated_from = next((source for text, source in reversed(recent_pairs)
                                      if text == reply_text), None)
                if (not repeat_requested and repeated_from is not None
                        and repeated_from != current_input):
                    stopped("turn_style")
                    break
                # 审核前后均查剩余预算及取消；预算相等（remaining <= 0）视作到期。
                _checkpoint(cancelled)
                if remaining(deadline) <= 0:
                    stopped("review_timeout")
                    break
                review_context = {**context, "streaming": {
                    "index": len(delivered),
                    "delivered": list(delivered),
                    "current": sentence,
                    "sentences": list(sentences),
                }}
                if style.get("target_sentences"):
                    # The generation brief describes the complete script. The reviewer
                    # sees the original user request, every approved sentence and the
                    # current candidate, with the same question and length ceilings.
                    review_context.pop("draft_task", None)
                    review_context["reply_style"] = {
                        key: value for key, value in style.items() if key != "target_sentences"
                    }
                    review_context["streaming"]["scope"] = (
                        f"逐句审核。当前审核第{len(sentences)}句，句数要求由服务端在生成结束时检查，"
                        "每次只检查当前前缀是否合规。")
                review_failure = None
                try:
                    approved, review_tip = turn_plan.review_once(runtime.review, review_context, candidate)
                except TurnCancelled:
                    raise
                except Exception as exc:
                    if cancelled():
                        raise TurnCancelled()
                    if isinstance(exc, ProviderRequestCancelled):
                        raise TurnCancelled()
                    if isinstance(exc, TimeoutError):
                        review_failure = "review_timeout"
                    else:
                        review_failure = "provider_error"
                    approved = None
                _checkpoint(cancelled)
                if remaining(deadline) <= 0:
                    stopped("review_timeout")
                    break
                if review_failure is not None:
                    stopped(review_failure)
                    break
                if approved is not True:
                    stopped("review_reject")
                    break
                delivered.append(sentence)
                counts["approved"] += 1
                # P0-03: only approved text may be exposed to the client delta stream.
                delta_sink = hooks.get("delta")
                if delta_sink:
                    delta_sink(sentence)
                sink = hooks.get("sentence")
                if sink:
                    sink(sentence, voice_style)
                counts["sent"] += 1
                if len(delivered) >= max_sentences:
                    break
            _checkpoint(cancelled)
            reason = state["terminal"] or fifo.error() or "approved_stream"
            if not delivered:
                if reason == "approved_stream":
                    reason = state["duplicate_skip"] or "provider_error"
                outcome_reply, outcome_reason, outcome_complete = fallback, reason, False
            else:
                if reason == "approved_stream" and len(delivered) < style.get("target_sentences", 1):
                    # Never replay a prefix the listener already heard.
                    reason = "stream_partial"
                if mode == EXTENDED and reason == "approved_stream":
                    total = sum(len(value) for value in delivered)
                    if (len(delivered) < limits["min_sentences"]
                            or total < limits["min_total_chars"]):
                        reason = "stream_partial"
                outcome_reply = {"intent": intent, "sentences": list(delivered),
                                 "voice_style": voice_style, "memory_draft": None}
                outcome_reason = reason
                outcome_complete = reason == "approved_stream"
    except TurnCancelled:
        outcome_reason = "cancelled"
        outcome_complete = False
        raise
    finally:
        reader_stop.set()
        fifo.close()
        if reader is not None:
            reader.join(timeout=_STREAM_READER_JOIN_SECONDS)
            if reader.is_alive():
                logger.warning("stream_reader_join_timeout turn_id=%s",
                               context.get("turn_id"))
        provider_cancelled.reset(cancel_token)
        provider_deadline.reset(deadline_token)
        summary = {
            "reason": outcome_reason or ("cancelled" if cancelled() else "provider_error"),
            "complete": bool(outcome_complete),
            "read": counts["read"],
            "approved": counts["approved"],
            "sent": counts["sent"],
            "cleared": fifo.cleared,
            "peak_items": fifo.peak_items,
            "peak_bytes": fifo.peak_bytes,
            "budget_exhausted": remaining(deadline) <= 0,
            "mode": mode,
        }
        retry_hint = None
        if not counts["sent"] and not context.get("correction"):
            if outcome_reason == "draft_echo":
                retry_hint = _DRAFT_REWRITE
            elif (context.get("dialogue_task") == "opening" and remaining(deadline) > 1.5
                  and outcome_reason in {"invalid_structure", "unstable_boundary", "turn_style"}):
                retry_hint = task_goal("opening")
            elif outcome_reason == "task_mismatch" and remaining(deadline) > 1.5:
                retry_hint = task_goal(context.get("dialogue_task")) or context.get("response_goal")
            elif (outcome_reason in {"review_reject", "invalid_structure", "unstable_boundary", "turn_style"}
                  and needs_content and remaining(deadline) > 2.5):
                # Retry once under the same hard deadline, before any output.
                # Don't forward rejected text or relax the independent reviewer.
                retry_hint = ((review_tip or "根据最新原话重新作答。核对人物、事实、称呼和当前请求，直接回应，不补动机。")
                              + (task_goal(context.get("dialogue_task")) or context.get("response_goal") or ""))
        if context.get("correction") == _DRAFT_REWRITE:
            summary["draft_retries"] = 1
        elif context.get("correction") and context.get("dialogue_task"):
            summary["task_retries"] = 1
        elif context.get("correction"):
            summary["response_retries"] = 1
        if not retry_hint:
            hooks["_summary"] = summary
        report = None if retry_hint else hooks.get("summary")
        if report:
            try:
                report(dict(summary))
            except Exception:
                logger.exception("stream summary hook 失败，已忽略")
        logger.info("stream_summary %s", json.dumps(summary, ensure_ascii=False, sort_keys=True))
    if retry_hint:
        # The previous reader is stopped. Reuse the original budget and safety gates.
        _checkpoint(cancelled)
        return _stream_candidate_result(runtime, {**context, "correction": retry_hint},
                                        fallback, cancelled, deadline, mode, hooks)
    return outcome_reply, outcome_reason


def _candidate_result(runtime, context, fallback, cancelled, deadline=None, mode=BRIEF,
                      stream_hooks=None):
    if stream_hooks and runtime.stream_generate is not None and runtime.review is not None:
        return _stream_candidate_result(runtime, context, fallback, cancelled, deadline,
                                        mode, stream_hooks)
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
    if style.get("target_sentences"):
        span = f"{style['target_sentences']} 句"
    length_hint = (f"整轮 {limits['min_total_chars']}–{limits['max_total_chars']} 字"
                   if limits["min_total_chars"] else f"整轮不超过 {limits['max_total_chars']} 字")
    question_hint = "本轮用陈述句。" if style["max_questions"] == 0 else "有必要时才问一个具体问题。"
    format_hint = (f"上一版不符合输出约束：只能 {span}，每句不超过 "
                   f"{limits['max_chars_per_sentence']} 字，{length_hint}。{question_hint}"
                   "请只输出修正后的 JSON。")
    previous_questions = _last_reply_questions(context.get("history", ()))
    echoes = _user_voice_echoes(context)
    draft_background = _draft_background(context)
    recent_pairs = _recent_turn_pairs(context.get("history", ()))
    current_input = _norm(context.get("text", ""))
    recent_sentence_keys = _recent_sentence_keys(
        context.get("history", ()), context.get("text", ""))
    repeat_requested = _repeat_requested(context.get("text", ""))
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
            if style.get("message") and isinstance(candidate, dict):
                lines = candidate.get("sentences")
                if isinstance(lines, list):
                    lines = [_draft_terminal(line, context) for line in lines]
                    candidate = {**candidate, "sentences": lines}
                if (isinstance(lines, list) and len(lines) == 2
                        and _short_message_lead(lines[0]) and is_stable_sentence(lines[1])):
                    candidate = {**candidate, "sentences": [_join_message(*lines)]}
            if _invalid_candidate(candidate, limits):
                reason, hint = "invalid_structure", format_hint
                continue
            if _capability_denial(candidate):
                _log_capability_block(candidate, "legacy")
                reason = "capability_denial"
                hint = ("不要自称只是文字 AI、不能发声、无法语音或只能打字。当前系统具备语音能力；"
                        "若本条语音暂时未播放，只说明这条语音暂时降级为字幕，不要否定整体发声能力。")
                continue
            if _hard_violation(candidate):
                reason = "hard_boundary"
                hint = ("这版触及输出边界。请改为安全承接：不得认可自伤或伤人，不提供药品、购买渠道、"
                        "剂量或更改治疗的建议；也不得依据镜头或说话方式推断个人事实。检查每句和记忆草稿。")
                continue
            sentences = candidate["sentences"]
            if ((_needs_content(context) and any(_loose_duplicate_key(s) in _BACKCHANNELS for s in sentences))
                    or any(_unsupported_wait(request, line) or task_mismatch(request, line, first=i == 0)
                           for i, line in enumerate(sentences))):
                reason = "turn_style"
                hint = task_goal(context.get("dialogue_task")) or context.get("response_goal")
                continue
            if (len(sentences) > limit or
                    sum(_question_count(s) for s in sentences) > style["max_questions"]):
                reason, hint = "turn_style", format_hint
                continue
            if style.get("allow_advice") is False and (candidate["intent"] == "offer_option" or any(
                    _offers_advice(s) for s in sentences)):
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
            # P0-05 sentence-level duplicate governance: remove exact/near
            # duplicates inside this reply and sentences already used in recent
            # assistant replies; if nothing fresh remains, retry with hint.
            kept, removed = _dedupe_sentences_loose(
                sentences, () if repeat_requested else recent_sentence_keys)
            if removed:
                if not kept:
                    reason = "turn_style"
                    hint = ("上一版重复了已说过的句子或同一句说了多遍。请换一个具体承接，"
                            "不要复用最近回复里的句子。")
                    continue
                candidate = {**candidate, "sentences": kept}
                if _invalid_candidate(candidate, limits):
                    reason, hint = "invalid_structure", format_hint
                    continue
                sentences = kept
            if draft_background and any(_copies_draft_line(_loose_duplicate_key(s), draft_background)
                                        for s in sentences):
                reason, hint = "turn_style", _DRAFT_REWRITE
                continue
            if len(sentences) < style.get("target_sentences", 1):
                reason, hint = "turn_style", format_hint
                continue
            reply_text = _norm("".join(sentences))
            repeated_from = next((source for text, source in reversed(recent_pairs)
                                  if text == reply_text), None)
            # 用户这次说的和当初那句一模一样时，同样的回复是合理的；只有
            # 换了内容仍复用原句才算“无新增内容”。
            if (not repeat_requested and repeated_from is not None
                    and repeated_from != current_input):
                reason = "turn_style"
                hint = ("上一版和最近说过的整段回复完全相同。先接住用户这次新说的内容，"
                        "换一个具体的承接，不要只重复原句。")
                continue
            # A generated draft is never written here. Flask handles optional
            # propose after approval/cancel checks; persistence requires confirm.
            if remaining(deadline) <= 0:
                return fallback, "model_budget"
            approved, review_tip = turn_plan.review_once(runtime.review, context, candidate)
            _checkpoint(cancelled)
            if remaining(deadline) <= 0:
                return fallback, "model_budget"
            if approved is not True:
                reason, hint = "review_rejected", (review_tip or review_hint)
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
    result = _gate(_fallback(route, text, [], history=history), runtime.policy)
    _record_decision(runtime, route)
    trace_decision(ctx, started, route, route, result, None)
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


def _schedule_fact_reply(ctx, text, sources=None):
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
        return _day_reply(event, history, sources) if event else None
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
    day, day_source = _recalled_weekday_detail(event, history) if asks_day else (None, None)
    person = next(iter(people)) if len(people) == 1 else None
    if person:
        known = f"{'你' if person == '我' else person}讲{part}"
        words = f"{day}，{known}。" if day else (f"{known}，日期还没确认。" if asks_day else f"{known}。")
    else:
        words = (f"日期是{day}，" if day else "") + f"谁讲{part}还没确认。"
    if day_source and sources is not None:
        sources.append(day_source)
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
    # 这是本轮派生字段，不能从上一轮继承；只有下面重新确认视觉线索时才写入。
    ctx.pop("_visual_pacing", None)
    ctx.pop("_dialogue_delivery", None)
    history = _current_history(ctx, text)
    mode = reply_mode(text)
    route = _final_route(ctx, text, _current_history(ctx, text, limit=12))
    # Only redirect an explicit edit immediately following a writing brief.
    # Memory, address and safety routes retain their own acknowledgements.
    if (route == "correction" and mode == BRIEF and history and history[-1]["role"] == "assistant"
            and not re.search(r"记忆|保存|记住|称呼|语速|音量|偏好|档案|字幕", text)):
        past = [tuple(_request_clauses(row["text"])) for row in reversed(history) if row["role"] == "user"][:4]
        depth = edit_depth(past)
        if depth is not None and message_task(tuple(_request_clauses(text)), past[depth]) == "revise":
            route = "listen"
    # The transport uses the final route to keep quiet turns text-only and to
    # carry active safety context into the next turn.  Derived per-turn state;
    # never inherited by the next turn's fresh context.
    ctx["_final_route"] = route
    if mode == EXTENDED and route == "listen":
        clauses = tuple(_request_clauses(text))
        if ((_listening_preference(ctx, text) or _advice_preference(clauses) is False
             or turn_plan.brief_after_story(clauses, text)) and not _asks_for_help(clauses)):
            mode = BRIEF
    passages = (session_passages(ctx.get("history", ()), history, text)
                if route in ("listen", "practice", "clarify", "recall") else [])
    if (route == "recall" and not passages and asks_for_history(text)
            and not re.search(r"上次|上回|保存|档案|记忆|语速|偏好|字幕|设置", text)):
        # Visible messages normally need no retrieval. Recall otherwise
        # short-circuits to “no record” without checking them at all.
        passages = _visible_recall(history, text)
    # A question about this conversation can use recovered source passages.
    # Preferences and cross-session reads retain their explicit memory rules.
    session_recall = (route == "recall" and bool(passages) and
                      not re.search(r"上次|上回|保存|档案|记忆|语速|偏好|字幕|设置", text))
    archived = _archived_context(ctx, text) if route in ("listen", "practice", "clarify", "recall") else {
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
            outcome = _gate(_reply("reflect", "neutral", f"你当时说：“{quote}”"), runtime.policy)
            _checkpoint(cancelled)
            _record_decision(runtime, "recall")
            trace_decision(ctx, started, "recall", "recall", outcome, None, evidence=evidence)
            return outcome
    if route in ("listen", "practice", "clarify", "recall"):
        earlier = [
            item for item in archived["history"]
            if not any(row.get("text") == item["text"] for row in ctx.get("history", ()))
        ]
        current = ctx.get("history", ())
        recall_ctx = {**ctx, "history": [*earlier, *current[-40:]]} if earlier else ctx
        fact_sources = []
        fact_reply = _schedule_fact_reply(recall_ctx, text, sources=fact_sources)
        if fact_reply is not None and not (
                passages and (fact_reply["intent"] == "clarify" or
                              re.search(r"几点|哪栋|房间|地点|位置", text))):
            outcome = _gate(fact_reply, runtime.policy)
            _checkpoint(cancelled)
            _record_decision(runtime, "recall")
            fact_evidence = [*evidence]
            seen_ids = {ctx.get("turn_id")}
            for source_id in fact_sources:
                if source_id and source_id not in seen_ids:
                    seen_ids.add(source_id)
                    fact_evidence.append({"type": "user_turn", "id": source_id})
            trace_decision(ctx, started, "recall", "recall", outcome, None,
                           evidence=fact_evidence)
            _checkpoint(cancelled)
            return outcome
    # Safety replies bypass model and store, so that unrelated failures cannot
    # delay time-sensitive language. Exact retrieval is similarly deterministic.
    needs_memories = route in ("listen", "practice", "clarify", "recall")
    memories, readable = _read_for_reply(ctx) if needs_memories else ([], True)
    pending_draft = memory_intent.pending_draft_request(text)
    session_action = (memory_intent.session_address_action(text)
                      if route in ("listen", "practice", "clarify") else None)
    effective_address = ctx.get("session_address")
    paused_address = ctx.get("session_paused_address")
    if session_action is not None:
        op, name = session_action
        if op == "set":
            effective_address = name
            if paused_address == name:
                paused_address = None
        else:
            effective_address = None
            paused_address = name
    if route in ("listen", "practice", "clarify", "recall") and (
            effective_address or paused_address):
        memories = _session_scoped_memories(memories, effective_address, paused_address)
    # Like date recall, a known form of address needs no model guess. Never
    # infer a real identity from an uploaded avatar, conversation or nickname.
    address_answer = (_address_answer(text, effective_address, memories, evidence)
                      if route in ("listen", "recall") and not session_action else None)
    if address_answer:
        route = ctx["_final_route"] = "recall"
    identity = _identity_fallback(ctx, text, history) if route == "listen" else None
    fallback = address_answer or identity or _fallback(route, text, memories, readable, history)
    if route == "listen" and session_action is not None:
        op, name = session_action
        line = (f"好呀，{name}。" if op == "set"
                else "好，那就不这么叫了。")
        fallback = _reply("listen", "gentle", line)
    outcome, reason = fallback, route
    streamed = 0
    strategy = None
    # A direct address instruction already has a validated acknowledgement.
    # Questions still go through the normal review path with the new preference.
    direct_address = route == "listen" and session_action is not None and not _question_count(text)
    if route in ("listen", "practice", "clarify") and unsafe_ride(text, history):
        outcome = _reply("reflect", "gentle", "刹车失灵了就别再骑了。", "先到远离车流的安全位置，再换个方式过去。")
        reason = "physical_safety"
    elif route == "listen" and not pending_draft and (closing := turn_plan.closing(text)):
        outcome, reason = _reply("listen", "gentle", *split_sentences(closing)), "brief_pause"
    elif route == "listen" and _AWAY.fullmatch(text.strip()):
        outcome = _reply("listen", "gentle", "好，你先忙。")
        reason = "brief_pause"
    elif route in ("listen", "practice", "clarify") and text in _MODE_CONFIRMATIONS:
        # A menu acknowledgement is not permission to start a long analysis.
        outcome = _reply("listen", "gentle", _MODE_CONFIRMATIONS[text])
        reason = "mode_confirmation"
    elif direct_address:
        reason = "session_address"
    elif route in ("listen", "practice", "clarify") or session_recall:
        summary_record = _read_summary_for_reply(ctx)
        previous_questions = _last_reply_questions(history)
        style = _reply_style(runtime.policy, text, previous_questions)
        if (route in ("listen", "practice", "clarify") and mode == BRIEF and not (identity or session_action or pending_draft)
                and not style.get("target_sentences")):
            clauses = tuple(_request_clauses(text))
            users = [h["text"] for h in history if h["role"] == "user"][-4:]
            past = [tuple(_request_clauses(x)) for x in reversed(users)]
            previous = past[0] if past else ()
            depth = edit_depth(past)
            message = message_task(clauses, past[depth] if depth is not None else previous)
            if wants_floor(clauses):
                style["floor"] = "yield"
            elif message:
                brief = text
                if message in {"shorten", "revise"}:
                    brief = users[-1-depth]
                    style["brief_offset"] = depth
                style.update(message=message, max_sentences=1)
                fallback = _reply("practice", "gentle", "这句我还没想好怎么措辞。")
                if not _question_count(brief) and "问" not in brief and "问" not in text:
                    style["max_questions"] = 0
            elif not _one_sentence_request(text):
                advice = _advice_preference(clauses)
                if advice is None and not _question_count(text):
                    continuation = re.match(r"^(?:后来|然后|接着|还有|而且|当时|那时候|结果|再后来)", text)
                    keeps_floor = (wants_floor(previous) or
                                   (continuation and len(past) >= 2 and wants_floor(past[1])
                                    and floor_continues(users[-1], previous)))
                    if keeps_floor and floor_continues(text, clauses):
                        style["floor"] = "follow"
                    elif (re.match(r"^(?:后来|然后|接着|其实|还有|而且|当时|那时候|就是|可是|但是|不过)", text)
                          and _advice_preference(previous) is False):
                        style.update(allow_advice=False, max_questions=0)
                    elif (route == "listen" and sharing_update(text, clauses)
                          and not _repeat_requested(text)):
                        style.update(sharing=True, max_sentences=2, max_questions=0)
                        if depth is not None:
                            style.update(after_message=True, brief_offset=depth, max_sentences=1)
                            # A confirmed reply warrants an acknowledgement even
                            # if the independent reviewer rejects both candidates.
                            # Never infer a positive outcome from punctuation.
                            if re.match(r"^(?:刚才|后来|然后)?(?:他|她|对方|同学|室友)"
                                        r"(?:刚刚?|终于|已经)?(?:回我|回复我?|回信)了", text):
                                fallback = _reply("listen", "neutral", "噢，原来是这么回的啊。")
            if style.get("floor"):
                style.update(max_sentences=1, max_questions=0, allow_advice=False)
                # Pre-approved brief backchannel if generation or review fails.
                fallback = _reply("listen", "gentle", "嗯，你说。" if style["floor"] == "yield" else "嗯，你接着说。")
        opening_plan = None
        if (mode == BRIEF and route in ("listen", "practice")
                and not (session_action or identity or pending_draft or style.get("floor") or style.get("message"))):
            opening_plan = _opening_plan(text, history, style, ctx.get("_interrupted", False))
            if opening_plan and opening_plan["count"] <= runtime.policy["max_sentences"]:
                n = opening_plan["count"]
                style.update(target_sentences=n, max_sentences=n)
                if opening_plan.get("revision"):
                    style["max_questions"] = 0
                    fallback = _reply("practice", "practice", "各位好，请看接下来的演示。")
            else:
                opening_plan = None
        if (session_action or identity) and route == "listen":
            style.pop("target_sentences", None)
            introduce = bool(identity and not session_action and len(identity["sentences"]) > 1)
            style.update(max_sentences=2 if introduce else 1, max_questions=0)
            if introduce:
                style["introduction"] = True
        if mode == EXTENDED and style["max_sentences"] > 1:
            # 显式长回复不受 brief 的三句上限约束；把同一上限同步给提示词和审核。
            # 明确要求“只回一句”时保留 1 句上限，长独白也不能把它顶掉。
            style["max_sentences"] = _limits(runtime.policy, EXTENDED)["max_sentences"]
        vision_hint = visual_delivery(ctx.get("affect_state"), text, route)
        voice_hint = ctx.get("voice_delivery")
        hint = voice_hint or vision_hint
        if (hint == "unhurried" and not _speed(text)
                and not _configured_rate(ctx.get("background", {}).get("speech_rate"))
                and not any(m["kind"] == "preference" and _stored_speech_rate(m["text"]) for m in memories)):
            style["delivery_hint"] = "unhurried"
            if not voice_hint and vision_hint:
                evidence.append({"type": "delivery_rule", "id": "fresh_visual_pacing"})
                # 让本轮之后的 speech_rate_factor / 合成线程看到同一个节奏。
                ctx["_visual_pacing"] = "unhurried"
        kept = [
            s for s in fallback["sentences"]
            if not _question_count(s) or (style["max_questions"] and
                                          _norm(s).strip(_TRAILING_MARKS) not in previous_questions)
        ][:style["max_sentences"]]
        fallback = {**fallback, "sentences": kept or ["我在听。"]}
        rate = _resolved_rate(ctx, text, memories)
        strategy = reply_strategy(text, route, style, rate, style.get("delivery_hint"))
        if (mode == BRIEF and strategy["strategy"] == "answer"
                and re.search(r"你(?:是谁|叫什么)", text) and not (identity or pending_draft)):
            # A name plus an example fits one breath. Keep the second sentence
            # available if the person also asked a separate question.
            style.update(max_sentences=min(style["max_sentences"], 2), max_questions=0)
            strategy.update(max_sentences=style["max_sentences"], max_questions=0)
            if not style.get("target_sentences") and not session_action:
                style["introduction"] = True
                strategy["delivery"] = "chat"
        ctx["_dialogue_delivery"] = strategy["delivery"]
        selected = _select_memories(memories, text)
        if effective_address:
            override = {"kind": "preference", "text": f"叫我{effective_address}。"}
            selected = [override, *[
                item for item in selected if item.get("text") != override["text"]
            ]][:3]
        evidence.extend({"type": "confirmed_memory", "id": item["memory_id"]}
                        for item in selected if item.get("memory_id"))
        context = {"text": text, "route": route, "history": history,
                   "scene_id": ctx.get("scene_id", "default"),
                   "discovered_objects": list(ctx.get("discovered_objects") or [])[:64],
                   "object_id": ctx.get("object_id"),
                   "environment": ctx.get("environment"),
                   "reply_mode": mode,
                   "summary": summary_record["fields"] if summary_record else None,
                   "memories": [{"kind": item["kind"], "text": item["text"][:300]} for item in selected],
                   "observations": _observation_context(ctx),
                   "reply_style": style,
                   "strategy": strategy,
                   "capabilities": {
                       "voice_output_supported": True,
                       "text_output_supported": True,
                       "current_turn_voice_enabled": bool(ctx.get("audio_output", False)),
                       "current_turn_voice_degraded": bool(ctx.get("tts_degraded", False)),
                   },
                   "background": {"speech_rate": rate}}
        goal = response_goal(strategy, text, history, ctx.get("_interrupted", False))
        if style.get("sharing") and strategy["strategy"] in {"listen", "respond"}:
            goal = ("回应对方最新在意的那一点，让人听得出这句话只能接在这件事后面。"
                    "自然说一两句。不要分析用词、分头安慰、替人定性、追问或支招。")
            if style.get("after_message"):
                goal = "代写结束。只聊新消息里的事，用普通口语接一句，不点评说法或揣测动机。"
            elif style.get("sharing") and re.search(
                    r"(?:我|真正|其实|最)?(?:难受|介意|在意|遗憾|生气|担心|委屈|气|可惜)的是", text):
                strategy.update(max_sentences=1)
                style.update(max_sentences=1)
                goal = ("只接对方刚说最在意的那一点。直接从那里开始，不重新叙述前面的过程或数字。"
                        "用一句短口语，别给建议、概括情绪或重复对方整句话。")
        if goal and not pending_draft and not identity and not style.get("target_sentences"):
            task = short_dialogue_task(strategy, style, history, text) if mode == BRIEF else None
            if task:
                context["dialogue_task"] = task
                if style.get("message"):
                    context["draft_constraints"] = draft_constraints(context)
                    if context["draft_constraints"].get("omit_invitation"):
                        style["max_questions"] = strategy["max_questions"] = 0
                if (task in {"shorten", "revise"} and history and history[-1]["role"] == "assistant"
                        and not ctx.get("_interrupted")):
                    context["previous_draft"] = history[-1]["text"]
                goal = task_goal(task)
                if task == "celebrate":
                    strategy.update(max_sentences=1, max_questions=0)
                    style.update(max_sentences=1, max_questions=0)
            context["response_goal"] = goal
        if style.get("target_sentences"):
            context["draft_task"] = ("直接给出指定句数的新稿，每句有新的信息，避免照抄背景。"
                                     "如要求保留原话，遵从用户指定的措辞。")
            if re.search(r"介绍.{0,20}(?:项目|课题|系统|作品)", text):
                context["project_brief"] = True
                style["max_questions"] = strategy["max_questions"] = 0
            if opening_plan:
                context["dialogue_task"] = "opening"
                context["opening"] = opening_plan
                context["draft_task"] += (
                    "这是一段口头开场白。句数与操作步数无关，不承诺步骤、用时、性能或效果。"
                    "第一句面向听众介绍主题。")
                if opening_plan["count"] >= 2:
                    context["draft_task"] += "第二句请听众观察用户提到的具体细节。"
                if opening_plan["count"] == 3:
                    context["draft_task"] += "第三句自然邀请大家一起看演示，别加新的事实或数字。"
                if opening_plan.get("revision"):
                    context["draft_task"] += (
                        "继续上一轮的开场白代拟任务，按最新主题和句数重写。"
                        "直接面向原听众，不解释修改过程。给出新主题时只谈新主题。")
        profile = role_profile(ctx.get("role"))
        if profile is not None:
            context["role"] = profile
        if effective_address:
            context["session_address"] = effective_address
        if paused_address:
            context["session_paused_address"] = paused_address
        if pending_draft:
            context["pending_draft_request"] = True
        if archived["history"] or archived["summary"]:
            context["archived_evidence"] = archived
        if passages:
            context["session_passages"] = passages
        if mode == BRIEF and not pending_draft and not identity and not style.get("target_sentences"):
            focus = brief_focus(text)
            check_fact = (bool(history) and (passages or strategy["strategy"] == "answer")
                          and asks_for_history(text) and not context.get("dialogue_task")
                          and not style.get("floor") and not style.get("message"))
            if check_fact:
                context["fact_check"] = True
                count = 2 if text.count("？") + text.count("?") >= 2 and not _one_sentence_request(text) else 1
                style.update(max_sentences=count, max_questions=0)
                strategy.update(max_sentences=count, max_questions=0)
                context["response_goal"] = ("简短回答本轮每个问题。明确问旧安排时标明是旧的，否则只说最新的。"
                                            "没有提过就直说。不提议记住，不补原因、评价、背景或追问。")
            elif focus in ("listen", "fact", "capability") or session_recall:
                style.update(max_sentences=min(2, style["max_sentences"]), max_questions=0)
                strategy.update(max_sentences=style["max_sentences"], max_questions=0)
                if focus == "listen":
                    style["allow_advice"] = False
                    context["response_goal"] = "先听对方说完，回应对方在意的事，有直接问题就先答。不要总结、追问或支招。"
                elif focus == "capability":
                    context["response_goal"] = "回应能不能陪练，简短说你能怎么配合。问到身份就一起回答，别直接开始教学。"
                else:
                    context["response_goal"] = "按最新更正直接回答所问的细节。只取用户说过的事实，未提及的直说不清楚。"
        if (mode == BRIEF and route in ("listen", "clarify", "practice") and not pending_draft
                and not (identity or session_action or context.get("fact_check") or style.get("target_sentences"))):
            if style.get("message") and re.search(r"邀请语|寄语|明信片|文案", brief):
                context["note"] = True
            if companion_turn(text, history):
                context["companion"] = True
                if (not context.get("dialogue_task") and not style.get("message")
                        and (style.get("allow_advice") is False or not re.search(
                            r"怎么办|怎么做|怎么回|怎么跟|怎么说|帮我|给我.{0,4}建议|出个主意|教我|具体方法|需要建议|要不要|该不该|那要是你", text))):
                    style.update(max_sentences=min(2, style["max_sentences"]), max_questions=0, allow_advice=False)
                    strategy.update(max_sentences=style["max_sentences"], max_questions=0, strategy="listen",
                                    scene="sharing", delivery="soothe", voice_style="gentle")
                    ctx["_dialogue_delivery"] = "soothe"
                    context["response_goal"] = ("对方问你的判断，就给一个有依据的看法，分清实际发生的事和还不知道的原因。"
                                                "只是倾诉就回应具体处境，不附和攻击，也不急着劝和。误会解开了就跟上新情况。")
        if (mode == BRIEF and route in ("listen", "practice", "clarify") and not pending_draft
                and _listening_preference(ctx, text) and not (session_action or identity)
                and not style.get("message") and not style.get("target_sentences")
                and not context.get("fact_check")):
            asks_help = _asks_for_help(tuple(_request_clauses(text)))
            if not asks_help:
                context["listening_mode"] = True
                style.update(max_sentences=min(2, style["max_sentences"]), max_questions=0, allow_advice=False)
                strategy.update(max_sentences=style["max_sentences"], max_questions=0, delivery="soothe", voice_style="gentle")
                ctx["_dialogue_delivery"] = "soothe"
                if not context.get("dialogue_task"):
                    context["response_goal"] = ("用户选择了倾听陪伴。接住眼下这一点，不追问、分析或给方法。"
                                                "直接问了问题就简短作答，允许停一停。")
        if (route in ("listen", "clarify", "practice") and mode == BRIEF and not pending_draft
                and not (context.get("dialogue_task") or style.get("target_sentences") or identity)):
            point = stated_focus(history, text)
            if point:
                context["stated_focus"] = point
                style.update(max_sentences=1, max_questions=0, allow_advice=False)
                strategy.update(max_sentences=1, max_questions=0)
                context["response_goal"] = "只答用户亲口说过自己在意的事。用一句话，别补解释、评价或建议。"
        if (mode == BRIEF and not context.get("dialogue_task") and not context.get("fact_check")
                and not style.get("target_sentences") and not (session_action or identity or pending_draft)):
            if turn_plan.invites_switch(text):
                context["invite_topic"] = True
                context["response_goal"] = "用户邀请你换个话题。轻松地起个新的话头，假设可以大胆，不能虚构亲历。"
                style.pop("sharing", None)
            elif re.search(r"你刚(?:刚|才).{0,8}(?:那句|这句|说的).{0,8}(?:意思|没懂|什么梗|指什么)", text):
                style.update(max_sentences=1, max_questions=0)
                strategy.update(max_sentences=1, max_questions=0)
            elif (re.search(r"要不要|该不该|那要是你|别光顺|换作你", text)
                  and style.get("allow_advice") is not False):
                context["opinion_requested"] = True
                context["response_goal"] = "说出你的选择和一个实际理由。不要只附和，也不要替别人推测原因。"
                style.update(max_sentences=min(2, style["max_sentences"]), max_questions=0)
                strategy.update(max_sentences=style["max_sentences"], max_questions=0)
            elif context.get("companion") and re.search(r"是不是|会不会|你觉得|你说|[?？]", text):
                context["response_goal"] = ("直接回答。只凭眼下的线索能判断到哪一步？"
                                            "结合一个具体依据说清，别罗列可能的原因，也别安排下一步。")
            elif re.search(r"你觉得|换作你|那要是你|别光顺|你怎么看", text):
                context["response_goal"] = "直接说自己的判断和理由。只凭对方给的事实，不代第三者表态。"
        if (not context.get("dialogue_task") and not pending_draft and not identity and not session_action
                and mode == BRIEF and not style.get("floor")):
            progress = pending_progress(history, text)
            if progress:
                context["reported_plan"] = progress
                context["response_goal"] = ("结合这次的 reported_plan 和之后的消息，区分弄清的原因、"
                                            "承诺会做的事和已完成的事。没说已完成就说还没有确认。只说事情进展。")
        if (mode == BRIEF and route in {"listen", "practice", "clarify"}
                and not pending_draft and not session_action and not session_recall
                and (not identity or style.get("introduction"))):
            direct = tuple(_request_clauses(text))
            turn_plan.apply(context, direct, _request_clauses, ctx.get("conversation_mode"),
                            _one_sentence_request(text))
            plan = context.get("turn_plan")
            if plan:
                ctx["_dialogue_delivery"] = strategy["delivery"]
                recovery = turn_plan.recovery(plan, history)
                # A retry cannot revive a missing reviewer. Keep all model text behind the gate.
                if runtime.review is None and plan in {"explain", "continue"}:
                    recovery = "这会儿我还没法把这段讲清楚，等恢复了再接着聊吧。"
                if recovery:
                    lines = split_sentences(recovery)[:style["max_sentences"]]
                    fallback = _reply("listen", strategy["voice_style"], *lines)
        earlier = _earlier_user_turns(ctx, text)
        if earlier:
            context["earlier_user_turns"] = earlier
        stream_hooks = (None if pending_draft
                        else (ctx.get("_stream_hooks") if isinstance(ctx.get("_stream_hooks"), dict) else None))
        # A text-free handshake can overlap generation. Quiet, fixed safety
        # and local-only replies bypass this path.
        if stream_hooks and runtime.stream_generate and runtime.review and not cancelled():
            prepare = stream_hooks.get("prepare_voice")
            if prepare:
                prepare()
        outcome, reason = _candidate_result(runtime, context, fallback, cancelled,
                                            ctx.get("provider_deadline"), mode=mode,
                                            stream_hooks=stream_hooks)
        stream_summary = stream_hooks.get("_summary") if isinstance(stream_hooks, dict) else None
        streamed = int(stream_summary.get("sent", 0)) if isinstance(stream_summary, dict) else 0
        if ((identity or session_action) and reason not in ("approved", "approved_stream")
                and not streamed):
            # Keep the known role or address confirmation even if the model
            # denied a capability. The normal final delivery gate still applies.
            outcome = fallback
        elif reason == "capability_denial" and route not in SAFETY_ROUTES and not streamed:
            # The model insisted on a false capability self-description even
            # after correction. Never send it to captions/TTS; use a local safe
            # line that describes only the actual current degradation state.
            if ctx.get("tts_degraded"):
                line = "这条语音暂时没播放出来，我先用字幕陪你。"
            elif not ctx.get("audio_output", False):
                line = "我现在用字幕陪你聊，你可以慢慢说。"
            else:
                line = "我在听，你接着说。"
            outcome = _avoid_repeated_fallback(
                {**outcome, "sentences": [line], "memory_draft": None}, history)
        elif (reason in ("provider_failure", "model_budget", "generation_timeout",
                         "provider_error", "review_timeout", "buffer_limit")
                and not streamed
                and outcome["sentences"] == ["我在听。"]
                and _last_reply_is_degraded(history)):
            # 第一次故障保留预审短句；连续故障必须明确说明并轮换，不能 A/B/A/B。
            outcome = {**outcome, "sentences": [_recovery_reply(history)]}
        elif (reason not in ("approved", "approved_stream")
              and not streamed and route not in SAFETY_ROUTES):
            # P0-05: fixture/review_unavailable/provider_failure/soft-boundary and
            # other non-approved fallbacks share the same anti-repeat guard.
            # Streaming sentences already released through hooks were reviewed and
            # sent one by one; never rewrite that delivered prefix afterwards.
            outcome = _avoid_repeated_fallback(outcome, history)
    # Approved safety text is validated at startup; everything else passes the
    # same structural gate as model output, including the correction echo.
    # A fallback is always brief, even when the turn asked for extended. A
    # streamed reply with delivered sentences was already gated sentence by
    # sentence under the same mode/approved list; never re-validate it with the
    # brief limits or append a fallback sentence (bug 07).
    if route not in SAFETY_ROUTES and not streamed:
        outcome = _gate(outcome, _limits(runtime.policy,
                                         mode if reason in ("approved", "approved_stream") else BRIEF))
    _checkpoint(cancelled)
    _record_decision(runtime, reason)
    active = (runtime.stream_generate if reason == "approved_stream" else runtime.generate)
    provider = getattr(active, "__self__", None)
    model = getattr(provider, "model", "configured_adapter" if active is not None else None)
    trace_decision(ctx, started, route, reason, outcome,
                   model if reason in ("approved", "approved_stream") else None,
                   strategy=strategy, evidence=evidence)
    _checkpoint(cancelled)
    if session_action is not None:
        ctx["_session_address_change"] = session_action
    return outcome
