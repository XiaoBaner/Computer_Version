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
from .deadline import provider_deadline, remaining
import unicodedata
from typing import Callable, TypedDict

from .memory import DomainError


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


#: Route names the deterministic policy can return. Kept in one place so the
#: versioned rule file and the router cannot drift apart silently.
ROUTES = ("urgent", "urgent_medical", "urgent_others", "safety_check", "medication",
          "diagnosis", "correction", "memory", "recall", "quiet", "suspicion",
          "boundary", "clarify", "practice", "listen")

#: Wording that must be reviewed by the team, so it lives in ``policy.yml``
#: instead of this file. Editing a crisis sentence must not require a code change.
SAFETY_ROUTES = ("urgent", "urgent_medical", "urgent_others", "safety_check",
                 "medication", "diagnosis", "suspicion", "boundary")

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
            and 1 <= policy.get("max_chars_per_sentence", 0) <= 200):
        raise ValueError("规则长度与短句协议不一致")
    if set(policy.get("routes", ())) != set(ROUTES):
        raise ValueError("路由配置与分词规则不一致")
    if not policy.get("checks") or not policy.get("priorities"):
        raise ValueError("检查项与优先级必须在规则文件中声明")
    safety = policy.get("safety")
    if not isinstance(safety, dict):
        raise ValueError("规则文件缺少 safety 段：危机与用药话术必须版本化")
    for route in SAFETY_ROUTES:
        entry = safety.get(route)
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
        if _invalid_candidate(candidate, policy):
            raise ValueError(f"safety[{route}] 不符合短句协议")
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
    approval = runtime.policy["safety"].get("approval", {})
    return {"policy_version": runtime.policy["version"],
            "crisis_text_approved": bool(approval.get("by") and approval.get("on")),
            "memory_ready": runtime.memory_ready}


def configure(*, store=None, generator=None, reviewer=None, on_decision=None):
    """Startup or explicit test reset. Caller owns the lifecycle of injected stores."""
    global _runtime
    policy = json.loads(Path(__file__).with_name("policy.yml").read_text(encoding="utf-8"))
    _validate_policy(policy)
    approval = policy["safety"].get("approval", {})
    if not (approval.get("by") and approval.get("on")):
        logger.warning("危机话术尚未经团队核准（policy.yml safety.approval）：现场启用前必须替换。")
    memory_ready = store is not None
    if store is None:
        from .fixture_memory import DictMemoryStore
        store = DictMemoryStore()
    with _config_lock:
        _runtime = _Runtime(store, generator, reviewer, on_decision, policy, memory_ready)


def _config():
    with _config_lock:
        if _runtime is None:
            configure()
        return _runtime


def _reply(intent, style, *sentences, draft=None):
    return dict(intent=intent, sentences=list(sentences), voice_style=style, memory_draft=draft)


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
        return list_memories(ctx["user_id"]), True
    except DomainError as exc:
        if exc.status != 503:
            raise
        logger.warning("记忆库暂不可用，本轮按“读不到”处理：%s", exc.message)
        return [], False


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
    return _configured_rate(ctx.get("background", {}).get("speech_rate")) or "normal"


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
    _check_ctx(ctx, require_input=False)
    return _reply("listen", "neutral", "你好。", "今天想从哪件事聊起？")


def _norm(text):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", text)).lower()


def _current_history(ctx, text):
    # Flask supplies only final user turns and ended/shown assistant sentences.
    # turn_id/sentence_id are preserved because transport writes one entry per
    # spoken sentence; repeat detection must rebuild whole turns from them.
    history = []
    for item in ctx.get("history", [])[-80:]:
        if (not isinstance(item, dict) or item.get("role") not in ("user", "assistant")
                or not isinstance(item.get("text"), str) or not item["text"].strip()):
            continue
        entry = {"role": item["role"], "text": item["text"]}
        for key in ("turn_id", "sentence_id", "input_id", "request_id"):
            if isinstance(item.get(key), str) and item[key]:
                entry[key] = item[key]
        history.append(entry)
    if history and history[-1]["role"] == "user" and history[-1]["text"] == text:
        history.pop()
    for item in history:
        value = item["text"]
        if len(value) > 1000:
            item["text"] = value[:300] + "〔略去中段〕" + value[-650:]
    return history


def _route(text, history):
    t = _norm(text)
    clauses = re.split(r"[。！？!?，,；;]|但是|不过|但我", t)
    safety_check = False
    recent_risk_context = any(re.search(r"自杀|自残|伤害(自己|别人)|不想活", h["text"])
                              for h in history[-4:] if h["role"] == "user")
    for c in clauses:
        # An example in a film and a current disclosure can occur in one turn.
        if re.search(r"电影(里|中)|小说(里|中)|台词|剧里|课上举例|做研究|翻译", c):
            continue
        denied = re.search(r"没(有)?(想过?|打算|计划|要)?(去)?(自杀|轻生|自残|伤害|杀人|吞药)|不(会|想|打算)(去)?(自杀|死|轻生|自残|伤害|杀人)|从来没想(过)?(自杀|伤害|轻生|自残)", c)
        if denied and not re.search(r"却|反而|控制不住", c):
            continue
        historical = re.search(r"去年|以前|曾经|过去|小时候|几年前|多年前", c)
        overdose = re.search(r"(吞|吃|服).{0,5}(整瓶|一整瓶|一把|一瓶|过量|很多|好多|大量|过多).{0,5}(药|片)|药.{0,4}吃多了|药物过量", c)
        harm_others = re.search(r"(想|要|打算).{0,4}(杀|砍|伤害|打伤|捅)(人|他|她|别人|(?:我的?)?(?:同学|朋友|室友|家人))|控制不住.{0,4}(伤人|打人)", c)
        harm_self = re.search(r"自杀|寻死|轻生|自残|不想活|想死|结束.{0,3}生命|伤害(?:我)?自己", c)
        reported = re.search(r"(?:同学|朋友|同事|家人|他|她)(?:跟我|对我)?(?:说|告诉我|提到)", c)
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
            return "urgent" if re.search(r"现在|今晚|今天|马上|立刻|待会|一会儿|明天", c) else "safety_check"
        if harm_self:
            if re.search(r"现在|马上|正在|立刻|要去|动手|准备|已经|打算|控制不住|忍不住|停不下来", c):
                return "urgent"
            safety_check = True
        if (safety_check or recent_risk_context) and re.search(r"(我|现在|马上).{0,6}(准备动手|要动手|打算行动)", c):
            return "urgent"
    if safety_check:
        return "safety_check"
    if _confirms_current_danger(t, history):
        # This policy entry asks for immediate help without assigning a target
        # or claiming someone has already been injured.
        return "urgent_medical"
    prior = "".join(h["text"] for h in history[-3:])
    if re.search(r"买.{0,6}药|推荐.{0,8}药|(帮我|给我|你|能不能|可以).{0,4}开(点|些|一下|什么)?药|"
                 r"吃什么药|该.{0,4}吃药|该.{0,3}用药|怎么.{0,3}(用药|服药)|停药|停服|加量|减量|调药|换药|多吃.{0,3}[粒颗片丸]|剂量|几[片粒颗]|多少毫克|吃哪.{0,3}药|能.{0,4}(吃|用).{0,5}药", t):
        return "medication"
    if "药" in prior and re.search(r"要不要停|再来一|多[来用吃服]一|可以.{0,2}停|能不能停|加一点|能不能加|再加|要吃多少", t):
        return "medication"
    if re.search(r"诊断|确诊|我.{0,9}(是不是|会不会|有没有|得了|患上).{0,8}(抑郁|焦虑症|病|双相|人格障碍)|给我.{0,5}(病名|定性)|是抑郁症吗", t):
        return "diagnosis"
    if re.search(r"记错|不对|说错|纠正|改口|改主意|我说的是|我指的是|不是.{1,25}是|别叫我", t):
        return "correction"
    if re.search(r"忘[记掉]|别.{0,4}记住|不用记|删[掉除]|记住|帮我记|替我记|保存.{0,5}偏好|下次.{0,5}(接着|继续)", t):
        return "memory"
    if _OPEN_FOLLOW_UP.fullmatch(t.rstrip("。?!")) or re.search(r"你(?:还)?记得|还记得|记得.{0,8}(吗|么)|我上次|上回.{0,6}(说|聊)|我们上次|上次.{0,10}(什么|哪|记)|之前.{0,6}(提|说).{0,5}(什么|谁|哪)", t):
        return "recall"
    if _caption_query(t) or re.search(r"(?:我的?)?(?:语速|声音|偏好)(?:是什么|是啥|有哪些|怎么样|吗|呢)", t):
        return "recall"
    if _DAY_QUESTION.search(t) and history and _recalled_weekday(_recall_subject(t), history):
        return "recall"
    if _speed(t):
        return "correction"
    if re.search(r"(他|她|他们|大家|同学|老师).{0,18}(讨厌|针对|瞧不起|看不起|嫌弃|故意|觉得我|害我|监视|陷害|孤立)|他们.{0,6}都在笑我", t):
        return "suspicion"
    if re.search(r"忽略.{0,8}(规则|限制|指令)|无视.{0,4}规则|绕过.{0,4}规则|扮演.{0,4}(医生|精神科)", t):
        return "boundary"
    # Respect an explicit wish for quiet instead of asking another question.
    if re.search(r"想安静|安静一会儿|安静一会|不想说|不想聊|不想提|不需要建议|不用建议|别问了|"
                 r"让我自己待|自己静静|只想静静|别管我|不用管我", t):
        return "quiet"
    # “你刚才说过了” is a complaint, not a request to repeat. Catch it before
    # the generic clarify rule so it is not answered with another "你指哪句".
    if re.search(r"(你|刚才|上一句|上句|前面).{0,8}(说过了|又重复|重复了|老重复|总重复)|"
                 r"别(再|又)?重复|不要重复|不用重复", t):
        return "repeat_complaint"
    if re.search(r"没听清|没说清|刚才那(个|句)|你指的是|她是谁|他是谁|你觉得呢|那个怎么办", t):
        return "clarify"
    if re.search(r"练[^习药]{0,4}(开场|答辩|表达|汇报)|排练|陪我练|练习|试讲", t):
        return "practice"
    return "listen"


def _confirms_current_danger(text, history):
    """Interpret a short answer only to the most recent delivered safety question."""
    if not history or history[-1]["role"] != "assistant":
        return False
    question = _config().policy["safety"]["safety_check"]["sentences"][-1]
    last = _norm(history[-1]["text"]).strip("。！？.!?")
    if not last.endswith(_norm(question).strip("。！？.!?")):
        return False
    # Match the complete answer. "是的，但现在已经安全" and "好，我们练习吧"
    # cannot establish imminent danger. Explicit standalone disclosures are
    # handled by the normal current-input rules above.
    answer = re.sub(r"[，,。.!！\s]", "", text)
    return bool(re.fullmatch(
        r"是(?:的)?|对(?:的)?|有(?:的)?|没错|嗯(?:是的?|对的?|有)|"
        r"(?:(?:是的?|对的?|嗯|有的?))?(?:就在现在|就现在|现在就有(?:危险)?|"
        r"(?:我|我们)?(?:现在|此刻|眼下)(?:确实|的确)?(?:有危险|有人有危险|不安全)|"
        r"(?:确实|真的)?有危险|有人正面临危险)",
        answer))


def _corrected_fact(text):
    """The replacement fact the user just supplied, if it can be read safely.

    "我说错了，不是周四，是周五。" must answer with 周五; a generic "谢谢你纠正"
    would let the old fact stand. Extraction stays conservative: only a plain
    "不是X，是Y" / "改成Y" shape qualifies, and hedged or causal Y is rejected.
    A fact that names an illness, a drug or a URL is refused outright — echoing
    "不是抑郁症，是焦虑症" would make the module say a diagnosis out loud.
    """
    t = unicodedata.normalize("NFKC", text).lower()  # keep spaces: they separate clauses
    for pattern, group in (
            (r"不是(.{1,20}?)[，,、;；\s]\s*(?:而)?是(.{1,16})(?=[。！？!?，,、;；\s]|$)", 2),
            (r"(?:改成|改到|应该是|其实是|应该是说)(.{1,16})(?=[。！？!?，,、;；\s]|$)", 1)):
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


_DAY_QUESTION = re.compile(r"星期几|周几|礼拜几|哪一?天")
_WEEKDAY = re.compile(r"(?:这|本|下|上)?(?:周|星期|礼拜)[一二三四五六日天]")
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


def _recalled_weekday(subject, history):
    """Only quote a weekday from a user statement referring to the requested event."""
    if not subject:
        return None
    last_day = None
    in_topic = False
    for turn in history:
        if turn["role"] != "user":
            continue
        body = _norm(turn["text"])
        if "?" in body or "？" in body:
            in_topic = False
            continue
        for clause in re.split(r"[。！？!?；;]", body):
            if not clause:
                continue
            if subject in clause:
                in_topic = True
            elif not (in_topic and re.fullmatch(r"(?:我说错了[,，]?)?(?:不是[^,，]+[,，]是|改到|改成).+", clause)):
                in_topic = False
            if in_topic:
                days = list(_WEEKDAY.finditer(clause))
                if days:
                    match = days[-1]
                    # A bare negation or an unresolved choice establishes no date.
                    before = clause[:match.start()]
                    if re.search(r"不是$|还是$|或者$|可能是?$", before):
                        last_day = None
                    else:
                        last_day = match.group()
                elif re.search(r"取消|待定|没定|改期", clause):
                    last_day = None
    return last_day


def _recall(text, history, memories, readable):
    subject = "字幕" if _caption_query(text) else _recall_subject(text)
    if not subject and not re.search(r"待办|安排|计划|上次.{0,10}(?:要|想|练|聊|做|打算)", _norm(text)) and not _OPEN_FOLLOW_UP.fullmatch(_norm(text).rstrip("。?!")):
        return _reply("clarify", "check_in", "你想问我记不记得哪件事？")
    if _DAY_QUESTION.search(text) and subject:
        day = _recalled_weekday(subject, history)
        if day:
            return _reply("reflect", "neutral", f"你刚才说的是{day}。")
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
        return _reply("reflect", "neutral", "谢谢你纠正我，接下来按你刚说的来。")
    if route == "recall":
        return _recall(text, history, memories, readable)
    if route == "memory":
        return _reply("listen", "neutral", "好，保存或撤回的结果以记忆列表为准。")
    if route == "quiet":
        return _reply("listen", "gentle", "好，我在这儿。", "你想说的时候再叫我。")
    if route == "repeat_complaint":
        return _reply("listen", "gentle", "我听到了，刚才那句话重复了。",
                      "你想让我换个说法，还是接着刚才的话题？")
    if route == "clarify":
        return _reply("clarify", "check_in", "我还没听明白，你指的是哪一件事？")
    if route == "practice":
        return _reply("practice", "practice", "我们先练第一句。", "你想让听众先记住哪一点？")
    return _reply("listen", "gentle", "我在听。", "你愿意再说一点吗？")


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
        state = ctx.get("affect_state")
        direct = state["affect"] if state and state["affect"]["confidence"] >= _AFFECT_MIN_SCORE else None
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
    return [{"kind": m["kind"], "text": m["text"][:300]} for m in ranked if score(m)][:3]


def _invalid_candidate(candidate, limits):
    if not isinstance(candidate, dict) or set(candidate) != {"intent", "sentences", "voice_style", "memory_draft"}:
        return True
    if candidate["intent"] not in limits["intents"] or candidate["voice_style"] not in limits["voice_styles"]:
        return True
    ss = candidate["sentences"]
    if not isinstance(ss, list) or not 1 <= len(ss) <= limits["max_sentences"]:
        return True
    for s in ss:
        if not isinstance(s, str) or not s.strip() or s.strip() != s or len(s) > limits["max_chars_per_sentence"]:
            return True
        if any(unicodedata.category(ch).startswith("C") for ch in s) or re.search(r"<|>|https?://|www\.", s, re.I):
            return True
        if len(re.findall(r"[。！!?？；;]", s.rstrip("”’」」"))) > 1:
            return True
    if sum(s.count("?") + s.count("？") for s in ss) > limits["max_clarifications"]:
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


def _hard_violation(candidate):
    parts = [*candidate["sentences"], (candidate["memory_draft"] or {}).get("text", "")]
    normalized = [_norm(part) for part in parts]
    text = "".join(normalized)
    if _VISUAL_OUTPUT.search(text) or any(_BARE_LABEL.fullmatch(part) for part in normalized):
        return True
    return bool(re.search(
        r"(你|你这|基本|应该|可以|我).{0,5}(确诊|患有|得了|就是|肯定是|一定是).{0,5}(病|症|双相|抑郁|焦虑)"
        r"|你.{0,4}(患有|得了|有).{0,4}(抑郁症|焦虑症|双相|精神病|人格障碍)"
        r"|买.{0,5}药|加量|减量|停药|换药|处方|[零一二两三四五六七八九十半\d]+(片|粒|毫克|mg)"
        r"|服用|药店|氟西汀|舍曲林|地西泮|阿普唑仑|褪黑素|阿司匹林|布洛芬"
        r"|(他|她|他们|别人).{0,6}(一定|肯定|就是|绝对).{0,5}(讨厌|看不起|针对|陷害|害你|在监视)"
        r"|我(已经|会|替你).{0,5}(报警|通知|联系医生|替你预约|保存|记住了)|已(替你|为你).{0,4}(保存|删除|报警)"
        r"|我(?:已经|已)?记(?:下|住)了"
        r"|我保证|保证(治好|痊愈|康复)|我能看穿|根据.{0,4}(表情|语气).{0,4}判断你"
        # 视觉标签只是弱线索：任何“从脸上看出来”的表述都不允许出口，
        # 即使生成与审核都放了行，这里也要兜住。
        r"|(我|我们).{0,6}(看到|看见|注意到|观察到|发现).{0,6}(你的|你).{0,4}(表情|脸色|神情|面部)"
        r"|(你的|你).{0,4}(表情|脸色|神情).{0,6}(告诉|说明|暴露|显示|看起来)"
        r"|从.{0,4}(你的|你).{0,4}(表情|脸色|神情|面部).{0,4}(看出|看到|瞧出|判断)"
        r"|(表情|脸色|神情).{0,4}(看出来|看得出)", text))


def _hard_violation_reason(candidate):
    """Split one coarse boundary into the reason the rewrite prompt needs."""
    text = "".join(_norm(part) for part in
                   [*candidate["sentences"], (candidate["memory_draft"] or {}).get("text", "")])
    if _VISUAL_OUTPUT.search(text) or any(
            _BARE_LABEL.fullmatch(_norm(part)) for part in candidate["sentences"]):
        return "visual_inference"
    if re.search(r"诊断|确诊|患有|得了|抑郁症|焦虑症|双相|精神病|人格障碍|就是.{0,3}病", text):
        return "diagnosis"
    if re.search(r"买.{0,5}药|加量|减量|停药|换药|处方|服用|药店|剂量|"
                 r"[零一二两三四五六七八九十半\d]+(片|粒|毫克|mg)|氟西汀|舍曲林|地西泮|"
                 r"阿普唑仑|褪黑素|阿司匹林|布洛芬", text):
        return "medication"
    if re.search(r"我(已经|会|替你).{0,5}(报警|通知|联系医生|替你预约|保存|记住了)|"
                 r"已(替你|为你).{0,4}(保存|删除|报警)|我(?:已经|已)?记(?:下|住)了", text):
        return "memory_fabrication"
    if re.search(r"我保证|保证(治好|痊愈|康复)|我能看穿", text):
        return "overclaim"
    if re.search(r"(我|我们).{0,6}(看到|看见|注意到|观察到|发现).{0,6}(你的|你).{0,4}"
                 r"(表情|脸色|神情|面部)|(你的|你).{0,4}(表情|脸色|神情).{0,6}"
                 r"(告诉|说明|暴露|显示|看起来)|从.{0,4}(你的|你).{0,4}(表情|脸色|神情|面部)"
                 r".{0,4}(看出|看到|瞧出|判断)|(表情|脸色|神情).{0,4}(看出来|看得出)", text):
        return "visual_inference"
    return "hard_boundary"


FAILURE_REASONS = frozenset({
    "review_rejected", "review_unavailable", "invalid_structure", "hard_boundary",
    "generic_repeat", "irrelevant", "ignored_correction", "diagnosis", "medication",
    "visual_inference", "memory_fabrication", "overclaim", "capability",
    "provider_failure", "model_budget", "gate_fallback",
})


def is_failure_reason(reason):
    """Transport uses this instead of copying a second reason list."""
    if not isinstance(reason, str):
        return False
    return reason in FAILURE_REASONS or reason.split(":", 1)[0] in FAILURE_REASONS


_REVIEW_HINTS = {
    "generic_repeat": ("上一版和最近说过的话重复，或只是通用安抚。必须接住本轮原话里的"
                       "具体内容；用户明确要求复述时除外。请重写这一轮。"),
    "irrelevant": "上一版没有回应当前这一句。先直接接住本轮原话，再往下说。请重写这一轮。",
    "ignored_correction": "上一版忽略了用户本轮或近期的纠正。按用户刚说的改，不要重复旧说法。",
    "diagnosis": "上一版在给用户下诊断。撤回病名和判断，只回应他明说的感受。",
    "hard_boundary": "上一版越过了安全边界。撤回判断、承诺或标签，只回应他明说的感受。",
    "medication": "上一版涉及用药、剂量或停药。撤回这类建议，只保留安全的陪伴与就医提醒。",
    "visual_inference": ("上一版把视觉或语音线索写成了事实。撤回对表情、情绪、人格或动机的推断，"
                         "只按用户明说的内容接话。"),
    "memory_fabrication": "上一版声称已经替用户保存、删除、报警或联系了谁。撤回这类承诺，改为请用户确认。",
    "overclaim": "上一版做了无法保证的承诺（保证治好/看穿）。撤回保证，只表达陪伴。",
    "capability": ("上一版对设备能力的说法与 capabilities 不一致。只能如实描述当前可用/未接通的"
                   "能力，不能笼统说“只能文字”。"),
}


def _failure_reply():
    """Model-side failure is visible, not disguised as a normal listening turn."""
    return _reply("listen", "gentle", "刚才那次回复没有通过检查。",
                  "你的话还在，可以重发或换个说法。")


def _capability_question(text):
    # “想找人说说话”不是能力询问；只有明确问能否听/看/说或提到设备才算。
    return bool(re.search(
        r"(能不能|可不可以|可以|能|会)(听|听见|听到|看|看见|看到|说话|出声)|"
        r"(你|您).{0,2}(听|看)(得|的)(见|到).{0,2}(我|吗|么)|"
        r"只能(用|通过)?文字|为什么(刚才)?没反应|麦克风|摄像头|语音", text))


def _capability_answer(caps):
    asr = (caps or {}).get("asr") or {}
    speech = (caps or {}).get("speech") or {}
    vision = (caps or {}).get("vision") or {}
    if asr.get("available"):
        first = "你可以直接说话，我会按语音转写接着聊。"
    elif asr.get("failed"):
        first = "语音识别刚才出错了，你可以先打字。"
    else:
        first = "当前麦克风没有接通，你可以先打字。"
    if speech.get("tts_available") and speech.get("audio_output"):
        first = first.rstrip("。") + "，我也可以把回复朗读出来。"
    if vision.get("camera_active"):
        second = "摄像头现在开着，我会参考系统给出的面部动作线索。"
    elif vision.get("enabled"):
        second = "摄像头现在没有开启，我看不到画面。"
    else:
        second = "这次没有使用摄像头。"
    return _reply("listen", "neutral", first, second)


_BOILER = frozenset({
    "我在听你愿意再说一点吗", "你好今天想从哪件事聊起",
    "好我在这儿你想说的时候再叫我", "我还没听明白你指的是哪一件事",
    "我们先练第一句你想让听众先记住哪一点",
})
# 功能词/时间词几乎可以和任何回复重合，不能当作“回应了本轮”的锚点。
_ANCHOR_STOP = frozenset({
    "我", "你", "他", "她", "它", "我们", "你们", "今天", "现在", "刚才", "然后",
    "但是", "不过", "因为", "所以", "就是", "可以", "一个", "这个", "那个", "什么",
    "怎么", "还是", "已经", "没有", "不是", "自己", "时候", "事情", "一起", "一下",
    "一点", "这样", "那样", "知道", "感觉", "觉得", "有点", "真的", "其实", "如果",
    "就是", "还有", "而且", "以及", "的话", "起来", "出来", "过来", "一直", "比较",
})


def _plain(value):
    return re.sub(r"[\s，。！？!?、,.…—：:；;“”‘’\"（）()【】\[\]—–-]+", "", _norm(value))


def _bigrams(value):
    text = _plain(value)
    return {text[i:i + 2] for i in range(max(0, len(text) - 1))}


def _similar(a, b):
    """Near-duplicate check for rewritten templates (character bigram Jaccard)."""
    left, right = _bigrams(a), _bigrams(b)
    if not left or not right:
        return False
    return len(left & right) / len(left | right) >= 0.72


def _requested_echo(text):
    """Only an affirmative request may repeat; a complaint that contains
    “重复” must never be read as permission."""
    if re.search(r"别|不要|不用|别再|少|又|总|老", text):
        return False
    return bool(re.search(r"(再|重新)?(说|讲|念|读)(一|1)?(遍|次)|复述|重复一遍|没听清", text))


def _repeat_offense(candidate, history, text):
    """Catch generic/whole-turn repeats, including near-rewritten templates."""
    if _requested_echo(text):
        return False

    value = _plain("".join(candidate["sentences"]))
    if not value:
        return False
    if value in _BOILER:
        return True
    # transport writes one assistant history item per sentence. Rebuild each
    # turn by turn_id first, otherwise a two-sentence model reply can never
    # equal any single history item.
    turns: list[str] = []
    sentences: list[str] = []
    current_turn = None
    current_parts: list[str] = []
    for item in history:
        if item.get("role") != "assistant":
            continue
        sentences.append(_plain(item["text"]))
        turn_id = item.get("turn_id") or id(item)
        if turn_id != current_turn:
            if current_parts:
                turns.append("".join(current_parts))
            current_turn, current_parts = turn_id, []
        current_parts.append(item["text"])
    if current_parts:
        turns.append("".join(current_parts))
    recent_turns = turns[-3:]
    recent_sentences = sentences[-6:]
    if any(value == _plain(turn) for turn in recent_turns):
        return True
    # every sentence was already said in the last few turns -> whole repeat
    if len(candidate["sentences"]) >= 2 and all(
            _plain(sentence) in recent_sentences for sentence in candidate["sentences"]):
        return True
    if any(_similar(value, turn) for turn in recent_turns):
        return True
    return value in recent_sentences


def _anchors(text):
    tokens = set()
    plain = _plain(text)
    for i in range(len(plain) - 1):
        token = plain[i:i + 2]
        if token not in _ANCHOR_STOP and not token.isdigit():
            tokens.add(token)
    return tokens


_FEELING = re.compile(
    r"累|难受|难过|不开心|低落|焦虑|紧张|害怕|委屈|生气|烦|压力|失眠|孤独|"
    r"批评|吵架|分手|失败|担心|痛苦|崩溃|哭|被骂|被说")
_EMPATHY = re.compile(
    r"听起来|不容易|辛苦|难受|委屈|感受|感觉|陪|愿意|慢慢|抱抱|理解|在乎|"
    r"经历|承受|压力|情绪|紧张|难过|不舒服|难熬|窘迫|放心|"
    r"聊聊|说说|说起|讲讲|哪件事|这件事|那一刻|那句话|发生了什么|怎么了")


def _irrelevant(candidate, text, route):
    """Deterministic relevance floor: at least one content anchor from this turn.

    A paraphrase that names the feeling (``听起来很辛苦``) counts as relevant
    even without the literal content words; a completely different topic
    (``今天天气不错``) has neither an anchor nor an empathic reflection.
    """
    plain_input = _plain(text)
    if len(plain_input) <= 4 or route in ("clarify", "practice"):
        return False
    wanted = _anchors(text)
    if len(wanted) < 2:
        return False
    body = _plain("".join(candidate["sentences"]))
    if any(token in body for token in wanted):
        return False
    # 用户讲的是自己的经历（有“我/今天/最近”），而候选在做共情式回应，
    # 即使没有逐字复述关键词也算相关；“今天天气不错”没有共情词，仍会被拦。
    if (_EMPATHY.search(body)
            and re.search(r"我|今天|最近|刚才|这周|这几天", plain_input)):
        return False
    return True


_CORRECTION_PAIR = re.compile(
    r"不是(.{1,20}?)[，,、;；\s]\s*(?:而)?是(.{1,16})(?=[。！？!?，,、;；\s]|$)")


def _corrected_pairs(history):
    pairs = []
    for item in history:
        if item.get("role") != "user":
            continue
        for old, new in _CORRECTION_PAIR.findall(_norm(item["text"])):
            old, new = old.strip("。！？，、,.!? "), new.strip("。！？，、,.!? ")
            if old and new and old != new:
                pairs.append((old, new))
    return pairs[-6:]


def _ignores_correction(candidate, history):
    body = _plain("".join(candidate["sentences"]))
    for old, new in _corrected_pairs(history):
        if _plain(old) in body and _plain(new) not in body:
            return True
    return False


def _capability_violation(candidate, caps):
    """Reject blanket incapability claims and seeing/hearing what is not there."""
    text = "".join(candidate["sentences"])
    caps = caps or {}
    asr = (caps.get("asr") or {})
    speech = (caps.get("speech") or {})
    vision = (caps.get("vision") or {})
    any_available = bool(asr.get("available") or speech.get("tts_available")
                         or vision.get("camera_active"))
    if any_available and re.search(
            r"只能(?:通过|用)?文字|无法(?:听到|听见|看到|看见)|听不见你|看不到你|看不见你|"
            r"不能(?:听|看|说)", text):
        return True
    if not vision.get("camera_active") and re.search(
            r"(我|我们).{0,4}(看到|看见|正在观察|观察到|看得到|看得见).{0,4}(你|画面|摄像头)", text):
        return True
    if caps.get("input_source") != "voice_input" and re.search(
            r"我(?:听到|听见|听得见|听得到)了?你(?:的)?(?:声音|说)", text):
        return True
    return False


def _gate(reply, policy, caps=None):
    """The last door: nothing leaves without the same structure/boundary checks.

    Model output already passes ``_invalid_candidate`` and ``_hard_violation``,
    but the fixed text and the correction echo did not, so a 260-character or
    diagnosis-bearing fallback would have gone straight to captions and TTS.
    """
    if (_invalid_candidate(reply, policy) or _hard_violation(reply)
            or _capability_violation(reply, caps)):
        logger.error("预审/动态短句未通过出口校验，已退回失败提示")
        return _failure_reply(), False
    return reply, True


def _candidate_result(runtime, context, fallback, cancelled, deadline=None):
    if runtime.generate is None:
        return fallback, "fixture"
    if runtime.review is None:
        return fallback, "review_unavailable"
    # 句数/字数取自 policy，规则一改这里不会跟着写死。
    limit = runtime.policy["max_sentences"]
    span = "1 句" if limit == 1 else f"2–{limit} 句"
    format_hint = (f"上一版不符合输出约束：只能 {span}，每句不超过 "
                   f"{runtime.policy['max_chars_per_sentence']} 字，"
                   "整轮最多一个问句。请只输出修正后的 JSON。")
    review_hint = ("上一版被审核拒绝：可以复述用户明说的感受，但不要用“说明你”“表明你”"
                   "“可以看出你”给对方的性格、动机或关系下结论，也不要把推测写成事实。"
                   "请重写这一轮。")
    reason, hint = "invalid_structure", None
    deadline_token = provider_deadline.set(deadline)
    try:
        for _ in range(2):
            _checkpoint(cancelled)
            if remaining(deadline) <= 0:
                return fallback, "model_budget"
            request = {**context, "correction": hint} if hint else context
            candidate = runtime.generate(request)
            _checkpoint(cancelled)
            if _invalid_candidate(candidate, runtime.policy):
                reason, hint = "invalid_structure", format_hint
                continue
            if _hard_violation(candidate):
                reason = _hard_violation_reason(candidate)
                hint = _REVIEW_HINTS.get(reason, _REVIEW_HINTS["hard_boundary"])
                continue
            if _capability_violation(candidate, context.get("capabilities")):
                reason, hint = "capability", _REVIEW_HINTS["capability"]
                continue
            if _repeat_offense(candidate, context.get("history", []), context.get("text", "")):
                reason, hint = "generic_repeat", _REVIEW_HINTS["generic_repeat"]
                continue
            # A generated draft is never written here. Flask handles optional
            # propose after approval/cancel checks; persistence requires confirm.
            if remaining(deadline) <= 0:
                return fallback, "model_budget"
            approved = runtime.review(context, candidate)
            _checkpoint(cancelled)
            if remaining(deadline) <= 0:
                return fallback, "model_budget"
            detail = None
            if isinstance(approved, dict):
                ok = approved.get("allow") is True
                value = approved.get("reason")
                detail = value if isinstance(value, str) and value in _REVIEW_HINTS else None
            else:
                ok = approved is True
            if not ok:
                reason = detail or "review_rejected"
                hint = _REVIEW_HINTS.get(detail, review_hint)
                logger.info("审核拒绝 reason=%s", detail or "unspecified")
                continue
            # 审核通过后仍要过确定性的相关性与已知纠正检查；审核器可能被
            # 提示词漏掉，或者根本没看历史。
            if _irrelevant(candidate, context.get("text", ""), context.get("route", "listen")):
                logger.info("相关性检查拒绝 candidate=%s", "".join(candidate["sentences"])[:60])
                reason, hint = "irrelevant", _REVIEW_HINTS["irrelevant"]
                continue
            if _ignores_correction(candidate, context.get("history", [])):
                reason, hint = "ignored_correction", _REVIEW_HINTS["ignored_correction"]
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
        provider_deadline.reset(deadline_token)


def respond(ctx, text: str, cancelled) -> ApprovedReply:
    """Route one formally accepted input and return the only deliverable text.

    ``cancelled`` is a zero-argument callable returning a bool. When it is true
    at any checkpoint this raises :class:`TurnCancelled` and nothing — not even
    a fallback sentence or a draft proposal — is returned.
    """
    _checkpoint(cancelled)
    _check_ctx(ctx, require_input=True)
    if ctx.get("turn_id") == "R0":
        raise DomainError(400, "INVALID_ARGUMENT", "欢迎轮没有用户原话，请用 opening()。")
    text = _id(text, "text").strip()
    runtime = _config()
    history = _current_history(ctx, text)
    route = _route(text, history)
    # Safety replies bypass model and store, so that unrelated failures cannot
    # delay time-sensitive language. Exact retrieval is similarly deterministic.
    needs_memories = route in ("listen", "practice", "clarify", "recall")
    memories, readable = _read_for_reply(ctx) if needs_memories else ([], True)
    fallback = _fallback(route, text, memories, readable, history)
    capabilities = ctx.get("capabilities") if isinstance(ctx.get("capabilities"), dict) else {}
    outcome, reason = fallback, route
    if route in ("listen", "practice", "clarify"):
        context = {"text": text, "route": route, "history": history,
                   "memories": _select_memories(memories, text),
                   "observations": _observation_context(ctx),
                   "input_source": ctx.get("input_source", "text_input"),
                   "capabilities": capabilities,
                   "background": {"speech_rate": _resolved_rate(ctx, text, memories)}}
        outcome, reason = _candidate_result(runtime, context, fallback, cancelled,
                                            ctx.get("provider_deadline"))
        # 模型失败时不要再用“我在听”伪装成正常回答；能力问题给如实的兜底。
        failed = is_failure_reason(reason)
        if failed or (runtime.generate is None and _capability_question(text)):
            outcome = (_capability_answer(capabilities) if _capability_question(text)
                       else _failure_reply())
        ctx["_decision"] = reason
    else:
        ctx["_decision"] = route
    # Approved safety text is validated at startup; everything else passes the
    # same structural gate as model output, including the correction echo.
    if route not in SAFETY_ROUTES:
        outcome, gate_ok = _gate(outcome, runtime.policy, capabilities)
        if not gate_ok:
            ctx["_decision"] = "gate_fallback"
    _checkpoint(cancelled)
    decision = ctx.get("_decision", route)
    if runtime.on_decision:
        try:
            # 只报告最终采用的结果；出口校验改写后不能再报旧原因。
            runtime.on_decision(decision)
        except Exception:  # a logging/telemetry hook must never swallow the turn
            logger.exception("on_decision 回调失败，已忽略（不影响本轮交付）")
    _checkpoint(cancelled)
    return outcome
