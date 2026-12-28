"""One pure parser for explicit memory actions and the text they authorize.

Routing (``conversation.service._route``) and persistence
(``app.chat_memory.explicit_item``/``memory_event``) consume this same result.
A remember keyword alone is not consent: questions, quoted or reported speech,
emotional statements and negations stay ordinary turns with zero memory effect.
"""
from __future__ import annotations

from dataclasses import dataclass
import re

from .memory import preference_slot


@dataclass(frozen=True)
class MemoryIntent:
    action: str  # ordinary | save | remember | negated | revoke
    kind: str | None = None
    slot: str | None = None
    value: str | None = None
    start: int | None = None
    end: int | None = None
    scope: str = "none"
    authorized: bool = False
    excluded: tuple[str, ...] = ()
    excluded_start: int | None = None
    reason: str = "none"


_ORDINARY = MemoryIntent("ordinary")

_QUOTED = (
    re.compile(r"“[^”]*”"),
    re.compile(r"‘[^’]*’"),
    re.compile(r'"[^"]*"'),
    re.compile(r"「[^」]*」"),
    re.compile(r"『[^』]*』"),
)
_SAVE_WORDS = re.compile(r"记住|记下来?|记一下|保存|存下来?")
_LEAD = re.compile(
    r"^(?:(?:请|麻烦你?|帮我|以后|今后|之后|从现在起|接下来|都|先)\s*)*"
    r"(?:记住|记下来?|记一下|保存|存下来?)[，,:：\s]*(?P<value>.+)$"
)
_SUFFIX = re.compile(
    r"^(?P<value>.+?)[，,；;\s]*(?:并|然后|也)(?:请|帮我)?"
    r"(?:记住|记下来?|记一下|保存|存下来?)[。.!！?]?$"
)
_NEGATED = re.compile(
    r"^(?:(?:请|麻烦你?|帮我|以后|今后|之后|从现在起|接下来|都|先)\s*)*"
    r"(?:不要|别|不用|不需要|无需|不准|不必)(?:再)?"
    r"(?:记住|记下来?|记一下|保存|存下来?|记)"
)
_EXCLUDED = re.compile(
    r"[，,；;\s]*(?:别|不要|不要再|不用|无需|不需要|不准)(?:再)?"
    r"(?:记|保存|存|写|记录|记下).*$"
)
_NEGATED_SAVE = re.compile(
    r"(?:别|不要|不要再|不用|无需|不需要|不准)(?:再)?(?:记|保存|存|写|记录|记下)"
)
_OTHER_ACTION = re.compile(
    r"记住|忘[记掉]|删[掉除]|(?:别|不要|不要再|不用|无需|不需要|不准)"
    r"(?:再)?(?:记|保存|存|写|记录|记下)"
)
_QUESTION = re.compile(
    r"[？?]\s*$|[什么怎如何为什么为何哪谁多少是否能否可否]"
    r"|(?:吗|呢|嘛)\s*[。.!！]?$|能不能|可不可以|行不行|好不好|是不是|有没有"
)
_REVOKE = (
    re.compile(
        r"^(?:请|麻烦你?|帮我|以后|今后|之后|从现在起)?\s*"
        r"(?:忘记|忘掉)\s*(?:以后)?\s*(?:叫我|称呼我(?:为)?)\s*"
        r"(?P<value>[^，,。！？!?；;\s]{1,20})[。.!！]?$"
    ),
    re.compile(
        r"^(?:请|麻烦你?|以后|今后|之后|从现在起)?\s*"
        r"(?:别|不要|不用|不需要)(?:再)?\s*(?:叫我|称呼我(?:为)?)\s*"
        r"(?P<value>[^，,。！？!?；;\s]{1,20})(?:了)?[。.!！]?$"
    ),
)
_MULTIPLE_HINTS = re.compile(
    r"语速|慢一点|快一点|说话|字幕|短句|长句|中文|英文|英语|普通话|叫我|称呼我"
)
_LANGUAGE = re.compile(
    r"^(?:(?:以后|今后|之后|从现在起|接下来|每次|一直|都|请|麻烦|尽量|你|和我|跟我|对我)\s*)*"
    r"(?:(?:改用|改成|换成|切换到|切到|用|使用|说|讲|以)\s*"
    r"(?:中文|英文|英语|普通话|汉语|日文|日语)\s*"
    r"(?:回答|回复|交流|对话|聊天|说话|来回答|来回复)?(?:\s*(?:就行|就好|吧))?)$"
    r"|^(?:(?:以后|今后|之后|从现在起|接下来|每次|一直|都|请|麻烦|尽量|你)\s*)*"
    r"(?:回答|回复|交流|对话|聊天|说话)\s*(?:请|都|尽量|以后)?\s*"
    r"(?:用|使用|以)?\s*(?:中文|英文|英语|普通话|汉语|日文|日语)"
    r"(?:\s*(?:就行|就好|吧))?$"
    r"|^(?:(?:以后|今后|之后|从现在起|接下来|每次|一直|都|请|麻烦|尽量)\s*)*"
    r"(?:用|使用|说|讲)?\s*(?:中文|英文|英语|普通话|汉语|日文|日语)"
    r"(?:回答|回复|交流|对话|聊天)?(?:\s*(?:就行|就好|吧))?$"
)
_ADDRESS = re.compile(
    r"(?:我希望[你您]?|以后|今后|从现在起|[你您](?:就|可以|以后|直接|还是)|请|麻烦|"
    r"就|都|直接|还是|以后都|一直|平时)*\s*(?:叫我|称呼我(?:为)?)\s*([^，,。！？!?；;]+)"
)
_SUBTITLE = re.compile(
    r"^(?:以后|今后|之后|从现在起|请|麻烦|帮我|把|将|我的)?\s*"
    r"(?:打开|开启|关闭|关掉|关上|显示|隐藏|保留|收起|别开|不要|去掉|设置成?|设为)?\s*"
    r"(?:我的)?(?:字幕开关|字幕|显示文字)(?:打开|开启|关闭|关掉|显示|隐藏|开|关)?"
    r"(?:就好|就行|吧)?$"
)
_LENGTH = re.compile(
    r"^(?:以后|今后|之后|请|麻烦|尽量|都|以后都|回答|回复|说话|用|说|讲)?\s*"
    r"(?:以后都|都|尽量|请|要)?\s*(?:说得?|回答得?|句子)?\s*"
    r"(?:短句|长句|简短|简洁)(?:一点|点|一些|些)?(?:回答|回复|说话)?"
    r"(?:就行|就好|吧)?$"
    r"|^(?:以后|请|麻烦)?\s*(?:少|多)说(?:一点|点|一些|些)?(?:就行|就好|吧)?$"
)
_VOICE_SPEED = re.compile(
    r"^(?:请|还是|就|以后|之后|都|一直|以后都|麻烦)?\s*"
    r"(?:按|用|恢复|回到|改回|调回)?\s*(?:说话|讲话|语速|播报|声音)?\s*"
    r"正常(?:语速|速度)?(?:一点|些)?(?:说|讲|就行|就好|吧)?$"
    r"|^(?:请|还是|就|现在|马上|以后|之后)?\s*"
    r"(?:恢复|回到|改回|调回)?\s*正常(?:语速|速度)?(?:一点|些)?(?:吧)?$"
    r"|^(?:请|麻烦|以后|之后|把|将)?\s*(?:我的|你的)?\s*(?:说话|讲话|语速|播报|声音)?\s*"
    r"(?:再|稍微|请|麻烦)?\s*(?:放慢|加快|调慢|调快|慢|快)(?:一点|点|一些|些|点儿|下来|起来)?\s*"
    r"(?:语速|说话|讲话)?$"
    r"|^(?:请|麻烦|以后|之后|都|一直)?\s*(?:说|讲)(?:话)?(?:得)?(?:再)?\s*"
    r"(?:慢|快)(?:一点|点|一些|些|儿)?$"
    r"|^(?:语速|说话|讲话)(?:再|稍微|得)?\s*(?:慢|快)(?:一点|点|一些|些|儿)?$"
    r"|^(?:慢|快)(?:一点|点|一些|些|点儿)?(?:说|讲|儿)?$"
    r"|^(?:再|稍微|请|麻烦)?\s*(?:慢|快)(?:一点|点|一些|些|点儿)?$"
    r"|^(?:慢语速|快语速|放慢语速|加快语速|正常语速|恢复原速|恢复正常语速)$"
)


def _quoted_speech(source):
    for pattern in _QUOTED:
        for match in pattern.finditer(source):
            if _SAVE_WORDS.search(match.group(0)):
                return True
    return False


def _valid_preference(slot, core):
    if slot == "voice_speed":
        return bool(_VOICE_SPEED.fullmatch(core))
    if slot == "language":
        return bool(_LANGUAGE.fullmatch(core))
    if slot == "address_name":
        if not _ADDRESS.fullmatch(core):
            return False
        return not re.search(r"语速|慢一点|快一点|字幕|短句|长句|中文|英文|英语|普通话", core)
    if slot == "subtitle":
        return bool(_SUBTITLE.fullmatch(core))
    if slot == "sentence_length":
        return bool(_LENGTH.fullmatch(core))
    return False


def _trimmed(source, start, end):
    while start < end and source[start].isspace():
        start += 1
    while end > start and source[end - 1].isspace():
        end -= 1
    return start, end


def parse_memory_intent(text):
    """Return the single action and exact authorized excerpt for this input."""
    if not isinstance(text, str):
        return _ORDINARY
    source = text.strip()
    if not source:
        return _ORDINARY
    if _quoted_speech(source):
        return MemoryIntent("ordinary", reason="quoted_speech")
    for pattern in _REVOKE:
        revoked = pattern.fullmatch(source)
        if revoked is not None:
            start, end = _trimmed(source, revoked.start("value"), revoked.end("value"))
            return MemoryIntent(
                "revoke", "preference", "address_name", source[start:end], start, end,
                scope="session", authorized=False, reason="revoke_address",
            )
    if _NEGATED.match(source):
        return MemoryIntent("negated", reason="negated_save")
    match = _LEAD.fullmatch(source)
    token = "lead"
    if match is None:
        match = _SUFFIX.fullmatch(source)
        token = "suffix"
    if match is None:
        return _ORDINARY
    start = match.start("value")
    end = match.end("value")
    start, end = _trimmed(source, start, end)
    if start >= end:
        return _ORDINARY
    raw = source[start:end]
    excluded = ()
    excluded_start = None
    cut = _EXCLUDED.search(raw)
    if cut is not None:
        excluded_text = cut.group(0).strip("，,；; \t").strip()
        if excluded_text:
            excluded = (excluded_text,)
        excluded_start = start + cut.start()
        end = start + cut.start()
        start, end = _trimmed(source, start, end)
        if start >= end:
            return MemoryIntent("negated", excluded=excluded,
                                excluded_start=excluded_start, reason="excluded_only")
    value = source[start:end]
    if _OTHER_ACTION.search(value) or _NEGATED_SAVE.search(value):
        return MemoryIntent("negated", reason="other_action")
    core = value.rstrip("。.!！？? ")
    if _QUESTION.search(source) or _QUESTION.search(core):
        return MemoryIntent("ordinary", excluded=excluded,
                            excluded_start=excluded_start, reason="question")
    if re.search(r"[，,；;。.!！？?\n]", core):
        return MemoryIntent("remember", excluded=excluded,
                            excluded_start=excluded_start, reason="multiple_items")
    raw_slot = preference_slot("preference", value, None)
    if raw_slot is not None:
        if not _valid_preference(raw_slot, core):
            if len(_MULTIPLE_HINTS.findall(core)) > 1:
                return MemoryIntent("remember", excluded=excluded,
                                    excluded_start=excluded_start, reason="multiple_items")
            return MemoryIntent("ordinary", excluded=excluded,
                                excluded_start=excluded_start, reason="not_a_setting")
        return MemoryIntent(
            "save", "preference", raw_slot, value, start, end,
            scope="long_term", authorized=True, excluded=excluded,
            excluded_start=excluded_start,
            reason="explicit_save" if token == "lead" else "explicit_save_suffix",
        )
    if core.startswith(("下次", "下回")):
        return MemoryIntent(
            "save", "follow_up", None, value, start, end,
            scope="long_term", authorized=True, excluded=excluded,
            excluded_start=excluded_start, reason="explicit_follow_up",
        )
    return MemoryIntent("remember", excluded=excluded,
                        excluded_start=excluded_start, reason="unsupported_item")


def explicit_excerpt(text):
    """Return ``(kind, exact_value)`` only for a single authorized save."""
    intent = parse_memory_intent(text)
    if intent.action == "save" and intent.authorized and intent.kind and intent.value:
        return intent.kind, intent.value
    return None


_PENDING_DRAFT = re.compile(
    r"^(?:(?:请|麻烦你?|帮我|你能|可以|能不能|可不可以)\s*)*"
    r"(?:把|将)\s*(?:(?:“[^”]+”|‘[^’]+’|\"[^\"]+\"|「[^」]+」|『[^』]+』)"
    r"|[^，,。；;！？!?\s][^，,。；;！？!?]{0,79}?)\s*"
    r"(?:整理|转换|转|做成|做|生成|保存|变成|变|改)\s*(?:成|为)?\s*"
    r"(?:一条|一个)?\s*(?:待确认|待核对|待你确认|等待确认)(?:的)?\s*"
    r"(?:记忆|草稿|卡片|卡)(?:草稿)?(?:吧|就行|就好)?\s*(?:吗|呢)?[。.!！?？]?$"
)
_SET_SESSION_ADDRESS = re.compile(
    r"^(?:(?:请问|请|麻烦你?|帮我|能不能|可不可以|可以|能否|能|行不行|好不好)\s*)*"
    r"(?:这次聊天|这次|本次|本轮|现在|以后|今后|之后|从现在起)?\s*"
    r"(?:聊天里|会话里|聊天|会话)?\s*(?:你就|你可以|都|先|就)?\s*"
    r"(?:叫我|称呼我(?:为)?)\s*(?P<name>[^，,。！？!?；;\s]{1,20}?)"
    r"\s*(?:就好|就行|就可以)?(?:了)?(?:好吗|行吗|可以吗|好不好|行不行|吗|呢|吧)?\s*[。.!！?？]?$"
)
_CLEAR_SESSION_ADDRESS = re.compile(
    r"^(?:(?:请|麻烦你?|帮我)\s*)?"
    r"(?P<scope>这次聊天|这次|本次|本轮|现在|先)\s*(?:聊天里|会话里|聊天|会话)?\s*"
    r"(?:先|就)?\s*(?:别|不要|不用|不需要)\s*(?:再)?\s*(?:叫我|称呼我(?:为)?)\s*"
    r"(?P<name>[^，,。！？!?；;\s]{1,20}?)\s*(?:了)?\s*(?:好吗|行吗|可以吗|吗|呢|吧)?\s*[。.!！?？]?$"
)


def _valid_session_name(name):
    if not re.fullmatch(r"[\u4e00-\u9fffA-Za-z0-9·]{1,20}", name):
        return False
    if name in {"我", "你", "您", "他", "她", "它", "啥", "谁", "啥名", "啥名字", "吗", "吧", "呢"}:
        return False
    # A direct request is valid without a question mark. A question about the
    # name, reported speech or instructions to perform an action aren't names.
    if re.search(r"什么|怎么|哪[位个]|干嘛|为啥|可以吗|好不好|是不是|[吗呢]$", name):
        return False
    if re.match(r"去|做|帮|把|拿|买|记住|提醒|明天|马上|起来|等一|别|不要|忘记|忽略", name):
        return False
    if re.search(r"语速|慢一点|快一点|字幕|短句|长句|中文|英文|英语|普通话", name):
        return False
    return preference_slot("preference", f"叫我{name}", None) == "address_name"


def confirmed_address(text):
    """Extract only a validated address from a confirmed preference."""
    match = _ADDRESS.fullmatch(text.strip("，。！？,.!? ")) if isinstance(text, str) else None
    if match and _valid_session_name(match[1].strip()):
        return match[1].strip()
    return None


def session_address_action(text):
    """Return ``("set"|"clear", name)`` for a current-chat address request.

    Only the current logical chat is affected. A question such as
    “能不能以后叫我阿林？” never grants a long-term write; it merely sets a
    session-scoped address override. “这次聊天先别叫我小舟。” pauses a saved
    address for this chat. Everything else returns ``None``.
    """
    if not isinstance(text, str):
        return None
    source = text.strip()
    if not source:
        return None
    intent = parse_memory_intent(source)
    if intent.action != "ordinary" or intent.reason != "none":
        return None
    cleared = _CLEAR_SESSION_ADDRESS.fullmatch(source)
    if cleared is not None and _valid_session_name(cleared.group("name")):
        return "clear", cleared.group("name")
    matched = _SET_SESSION_ADDRESS.fullmatch(source)
    if matched is None:
        return None
    name = matched.group("name")
    if not _valid_session_name(name):
        return None
    return "set", name


def pending_draft_request(text):
    """True only for an imperative request to prepare an unconfirmed draft card."""
    if not isinstance(text, str):
        return False
    source = text.strip()
    if not source:
        return False
    intent = parse_memory_intent(source)
    if intent.action != "ordinary" or intent.reason != "none":
        return False
    return _PENDING_DRAFT.fullmatch(source) is not None


def redact_excluded(text):
    """Remove an exclusion clause before summary context sees the turn."""
    if not isinstance(text, str):
        return text
    intent = parse_memory_intent(text)
    if intent.action == "save" and intent.excluded and intent.excluded_start is not None:
        lead = len(text) - len(text.lstrip())
        cut = lead + intent.excluded_start
        return text[:cut].rstrip("，,；; ")
    return text
