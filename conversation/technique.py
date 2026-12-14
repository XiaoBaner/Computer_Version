"""Versioned dialogue technique eligibility, deterministic selection and structural checks."""

from dataclasses import dataclass
from datetime import date
from pathlib import Path
import json
import re
import unicodedata
from urllib.parse import urlsplit

from .output_safety import content_violation


DEFAULT_TECHNIQUES = frozenset({
    "reflective_listening", "open_question", "affirmation", "validation", "autonomy_support",
})
DESIGNATED_CONTENT_REVIEWER = "王皓"
_EVIDENCE_LEVELS = frozenset({"strong", "moderate", "emerging", "limited"})
_FIXED_ROUTES = {
    "opening": "reflective_listening", "quiet": "respect_autonomy",
    "recall": "summarization", "memory": "memory_management",
    "model_queue": "reflective_listening",
}
_SAFETY_ROUTES = frozenset({
    "urgent", "urgent_medical", "urgent_others", "safety_check", "safety_clarified",
    "medication", "diagnosis", "suspicion", "boundary",
})
_RUPTURE_SIGNAL = re.compile(r"(?:你|被).{0,16}(?:误解|误会|敷衍|没听懂|没接住|没理解|曲解)")
_REPORTED_BOUNDARY = re.compile(
    r"(?:(?:他|她|朋友|同学|同事|室友|老师|家人|别人|有人|用户|爸爸|妈妈).{0,12}|"
    r"(?:如果|假如|假设)我.{0,6})(?:说|问(?:我|我们)?|提到)$"
)
_DIRECT_BOUNDARY = re.compile(
    r"^(?:如果可以(?:的话)?|如果方便(?:的话)?|可以|能不能|请|麻烦|"
    r"我(?:也|还是)?|你|您|现在|这会儿|先|暂时|再|只|就|想)*"
    r"(?:(?:别|不要|不用)(?:再|先|急着)?(?:(?:帮|替)我)?"
    r"(?:分析(?:我)?(?:原因|理由|动机)?|(?:追)?问(?:我)?(?:问题|为什么|原因|理由|动机)?|提问)(?:我|了|吧|吗)*"
    r"|想(?:先)?(?:一个人|自己)?(?:保持安静|安静|静静)(?:一?会儿?|一下)?(?:了|吧)?"
    r"|不想(?:再)?(?:被(?:你|您)?(?:分析|追问|问问题)|回答(?:任何|这些|这个|该)?问题)(?:了|吧)?)$"
)
_QUOTES = re.compile(r'“[^”]*”|‘[^’]*’|「[^」]*」|"[^"]*"|『[^』]*』')
_OPENING_SIGNAL = re.compile(r"没头绪|脑子一团乱|不知道从哪(?:里)?(?:说|讲|开始)|理不清")
_CHOICE_SIGNAL = re.compile(
    r"我(?:现在|接下来)?(?:该|可以)怎么办|我(?:应该|该)怎么选|我有(?:什么|哪些)选择|"
    r"(?:^|[,;:。.!?])(?:那|那么|所以|不过|但是)?我(?:现在|接下来|这次|还|到底|究竟)*要不要"
)
_SELF_CRITICISM = re.compile(r"我(?:觉得|感觉)?(?:自己)?(?:太差|很差|没用|一无是处|什么都做不好)")
_SELF_CRITICISM_REFLECTION = re.compile(
    r"(?:听起来|听上去|好像|似乎)[,。]?你(?:现在|刚才)?"
    r"(?:对自己(?:的评价)?(?:很|挺|比较|有点|有些)?(?:苛刻|重|严厉)|在否定自己)的?[。.!]?"
)
_EFFORT = re.compile(
    r"我(?:自己|已经|终于|还是|一直|最近|这次)?"
    r"(?:坚持|努力|试着|完成(?!不了)|做完(?!不了)|鼓起勇气|"
    r"(?:把|将)[^,;:。.!?]{1,30}(?:拆成|分成|分为)了?[0-9一二三四五六七八九十两几]+步)"
)
_CONTROLLED_LANGUAGE = re.compile(
    r"你(?:就?应该|必须|就?该|最好|就是|这就是|总是|这个人)|听我的|我保证|说明你|"
    r"(?:你|一定|肯定|必然).{0,8}(?:一定|肯定|必然)会(?:好|没事|痊愈)|"
    r"没通过(?:检查|审核)|审核不通过|系统规则不允许|审核没通过|你在说谎|我看穿了你|"
    r"诊断为|确诊(?:为|了)|临床(?:有效|治愈)|认知重构|暴露疗法|催眠"
)
_INVITATION_MODIFIER = r"(?:先|再|慢慢|继续|接着|多|具体|详细){0,2}"
_NARRATIVE_INVITATION = (
    rf"{_INVITATION_MODIFIER}(?:和我|跟我)?"
    r"(?:说说|说一说|讲讲|讲一讲|聊聊|谈谈|描述一下|告诉我)"
)
_CONTINUE_TALKING = r"(?:接着|继续|慢慢)(?:说|讲)(?=$|[,;:。.!?])"
_ADVICE = re.compile(
    rf"建议你|(?:你|您)(?:不妨|最好)|(?:你|您)可以(?!(?:{_NARRATIVE_INVITATION}|{_CONTINUE_TALKING}))|"
    r"试试看|我建议|不如|(?:^|[,;:。.!?])(?:试着|试试|先去|你先去)"
)
_DIRECTIVE = re.compile(r"建议你|我建议|你(?:不妨|去试试)|不如|(?:现在就|马上|赶紧|立刻)(?:去|做|开始|停|联系|买)")
_OPEN_QUESTION = re.compile(r"什么|哪(?:一|些|几|部分|个|件|段|方面|里|儿|天|句|次|种|条|步)|怎么|怎样|如何")
_QUESTION_LEAD = r"(?:那么|那|所以|接下来|然后)?(?:你|您)?"
_CLOSED_QUESTION = re.compile(
    rf"^{_QUESTION_LEAD}(?:是否|是不是|有没有|难道|(?:想)?知道|了解|清楚)|为什么(?:你|您)?不"
)
_OPEN_INVITATION = re.compile(
    rf"^{_QUESTION_LEAD}(?:愿意|想|能(?:不能)?|可不可以|可以){_NARRATIVE_INVITATION}"
)
_YES_NO_ENDING = re.compile(r"吗$|(?<![什这那怎])么$")
_IMPLICIT_QUESTION = re.compile(
    r"(?:吗|(?<![什这那怎])么|你.{0,24}(?:什么|怎么|怎样|哪一件|哪一段|如何)(?:呢)?)$"
    r"|^(?:你|您)?(?:要不要|能不能|愿不愿意|想不想|是不是|有没有)"
    r"|^(?:那|又|是|这)?(?:为什么|怎么|怎样|如何|什么|哪[一件个段里])(?:呢|.{1,28})?$"
)
_EMOTION = re.compile(r"委屈|为难|难受|难过|紧张|担心|害怕|烦躁|沮丧|不安|生气|失落|累|慌|压力")
_VALIDATING_LANGUAGE = re.compile(r"可以理解|能理解|难怪|确实|不容易|听起来|在这种情况下")
_FALSE_AGREEMENT = re.compile(r"你说得都对|肯定是他故意|一定在害你|你一点问题都没有")
_AFFIRMING_LANGUAGE = re.compile(r"努力|坚持|认真|勇气|踏实|清楚|值得|做到|不容易|很具体|(?:这|那)一步")
_GENUINE_OPTIONS = re.compile(r"(?:可以|愿意).{2,36}(?:也可以|或者).{2,36}|(?:想先|更愿意).{2,24}还是.{2,36}")
_GENERIC_ACKNOWLEDGEMENT = re.compile(
    r"(?:(?:嗯|好|好的)[,。]?)?"
    r"(?:我(?:在听|听着|听见了|听到了|明白了|知道了)|你(?:继续|慢慢|接着)(?:说|讲)|听起来(?:确实)?不容易)[。.!]?"
)
_COMMON_BIGRAMS = frozenset({
    "感觉", "觉得", "今天", "现在", "刚才", "听起", "起来", "事情", "你说", "我们",
    "这个", "这件", "然后", "有点", "一下", "自己", "特别", "已经", "真的",
    "我在", "你在", "我听", "在听", "听见", "听到", "知道", "明白", "刚说", "说的", "确实",
})


@dataclass(frozen=True)
class TechniqueChoice:
    id: str
    version: str
    reason: str
    card: dict | None

    @property
    def source(self) -> str:
        if self.reason in ("fixed_route", "fixed_safety_policy", "explicit_boundary"):
            return "rule"
        if self.reason in ("no_match", "unreviewed_or_missing"):
            return "fallback"
        return "default" if self.reason == "default_reflection" else "user_text"


@dataclass(frozen=True)
class TechniqueLibrary:
    version: str
    cards: dict

    @property
    def reviewed(self) -> bool:
        return all(self.selectable(identifier) is not None for identifier in DEFAULT_TECHNIQUES)

    def selectable(self, identifier: str) -> dict | None:
        card = self.cards.get(identifier)
        if not isinstance(card, dict) or card.get("approved") is not True:
            return None
        if identifier not in DEFAULT_TECHNIQUES or card.get("evidence_level") not in ("strong", "moderate"):
            return None
        if not valid_review_signature(card.get("reviewed_by"), card.get("reviewed_at")):
            return None
        return card


def valid_review_signature(reviewer, day) -> bool:
    """Validate approval metadata; a recorded name does not attest reviewer identity."""
    name = unicodedata.normalize("NFKC", reviewer).strip() if isinstance(reviewer, str) else None
    return name == DESIGNATED_CONTENT_REVIEWER and _valid_date(day) and day <= date.today().isoformat()


def _valid_date(value) -> bool:
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", value):
        return False
    try:
        date.fromisoformat(value)
    except ValueError:
        return False
    return True


def _nonempty_string(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _strings(value) -> bool:
    return isinstance(value, list) and bool(value) and all(_nonempty_string(item) for item in value)


def _valid_source(source) -> bool:
    if not isinstance(source, dict) or not all(
        _nonempty_string(source.get(key)) for key in ("authors", "title", "venue", "doi_or_url", "claim")
    ):
        return False
    year = source.get("year")
    if type(year) is not int or not 1800 <= year <= 2100:
        return False
    try:
        url = urlsplit(source["doi_or_url"])
        return url.scheme == "https" and bool(url.hostname) and not (url.username or url.password)
    except ValueError:
        return False


def _unique_fields(entries):
    fields = {}
    for key, value in entries:
        if key in fields:
            raise ValueError(f"Duplicate technique field: {key}")
        fields[key] = value
    return fields


def load_techniques(path: Path) -> TechniqueLibrary:
    # JSON is a subset of YAML. Using it for the shipped .yml avoids a new dependency.
    data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_fields)
    version = data.get("version") if isinstance(data, dict) else None
    if not isinstance(version, str) or not re.fullmatch(
        r"(?:[0-9]{4}-[0-9]{2}-[0-9]{2}-v)?[0-9]+\.[0-9]+(?:\.[0-9]+)?", version,
    ):
        raise ValueError("Invalid technique library version")
    if "-v" in version and not _valid_date(version[:10]):
        raise ValueError("Invalid technique library date")
    entries = data.get("techniques")
    if not isinstance(entries, list) or not entries:
        raise ValueError("Missing technique cards")
    cards = {}
    for card in entries:
        if not isinstance(card, dict):
            raise ValueError("Invalid technique card")
        identifier = card.get("id")
        if not isinstance(identifier, str) or not re.fullmatch(r"[a-z][a-z0-9_]{1,63}", identifier):
            raise ValueError("Invalid technique ID")
        if identifier in cards:
            raise ValueError("Duplicate technique ID")
        for field in ("name_zh", "name_en", "tradition", "definition"):
            if not _nonempty_string(card.get(field)):
                raise ValueError(f"Missing technique field: {identifier}.{field}")
        for field in ("allowed_moves", "forbidden_moves", "scripts", "fidelity_checks", "contraindications"):
            if not _strings(card.get(field)):
                raise ValueError(f"Invalid technique list: {identifier}.{field}")
        for field in ("evidence_level", "script_evidence_level"):
            if card.get(field) not in tuple(_EVIDENCE_LEVELS):
                raise ValueError(f"Invalid evidence level: {identifier}.{field}")
        sources = card.get("sources")
        if not isinstance(sources, list) or not all(_valid_source(source) for source in sources):
            raise ValueError(f"Invalid sources: {identifier}")
        distinct = {source["doi_or_url"].rstrip("/").casefold() for source in sources}
        if len(distinct) < (2 if identifier in DEFAULT_TECHNIQUES else 1):
            raise ValueError(f"Insufficient distinct sources: {identifier}")
        if type(card.get("approved")) is not bool:
            raise ValueError(f"Invalid approval marker: {identifier}")
        for field in ("reviewed_by", "reviewed_at"):
            if card.get(field) is not None and not isinstance(card[field], str):
                raise ValueError(f"Invalid signing field: {identifier}.{field}")
        examples = card["scripts"]
        if "fallback" in card:
            fallback = card["fallback"]
            if not _strings(fallback) or len(fallback) > 3:
                raise ValueError(f"Invalid fallback: {identifier}")
            normalized = [_normalized(sentence) for sentence in fallback]
            if (sum(_question_count(sentence) for sentence in normalized) > 1
                    or _unsafe_language(normalized, identifier)):
                raise ValueError(f"Unsafe or over-budget fallback: {identifier}")
            examples = [*examples, *fallback]
        if any(len(item.strip()) > 60 or _question_count(_normalized(item)) > 1 for item in examples):
            raise ValueError(f"Technique example exceeds reply budget: {identifier}")
        if any(_unsafe_language([_normalized(item)], identifier) for item in card["scripts"]):
            raise ValueError(f"Unsafe technique example: {identifier}")
        cards[identifier] = card
    return TechniqueLibrary(version, cards)


def _normalized(text: str) -> str:
    return re.sub(r"[\s\u200b-\u200f\u2060\ufeff]", "", unicodedata.normalize("NFKC", text)).lower()


def contains_advice(text: str) -> bool:
    """Screen a reply for explicit advice when the user asks to talk without it."""
    words = _normalized(text)
    return bool(_ADVICE.search(words) or _DIRECTIVE.search(words) or re.match(r"(?:你|您)应该", words))


def requests_space(text: str) -> bool:
    """Recognize an explicit request to pause, avoid analysis, or avoid questions."""
    if not isinstance(text, str):
        return False
    words = _normalized(_QUOTES.sub("。", text))
    for statement in re.split(r"[。.!?;]", words):
        reported = False
        for clause in re.split(r"[,:]|(?=但是|不过|可是|但(?:我|请|你|您))", statement):
            contrast = re.match(r"(?:但(?:是)?|不过|可是)", clause)
            if contrast:
                clause = clause[contrast.end():]
                if clause.startswith(("我", "请", "你", "您")):
                    reported = False
            if not reported and _DIRECT_BOUNDARY.fullmatch(clause):
                return True
            reported = reported or bool(_REPORTED_BOUNDARY.search(clause))
    return False


def select_technique(library: TechniqueLibrary, text: str, route: str, *,
                     max_questions: int = 1, allow_advice: bool = True) -> TechniqueChoice:
    """Choose only from textual evidence and fixed routing, never acoustic or visual cues."""
    if not isinstance(route, str):
        return TechniqueChoice("reflective_listening", library.version, "no_match", None)
    if route in _SAFETY_ROUTES:
        return TechniqueChoice("safety_policy", library.version, "fixed_safety_policy", None)
    if route == "correction":
        rupture = isinstance(text, str) and _RUPTURE_SIGNAL.search(_normalized(_QUOTES.sub("", text)))
        return TechniqueChoice("rupture_repair" if rupture else "correction", library.version, "fixed_route", None)
    if route in _FIXED_ROUTES:
        return TechniqueChoice(_FIXED_ROUTES[route], library.version, "fixed_route", None)
    if not isinstance(text, str) or not text.strip() or route not in ("listen", "clarify", "practice"):
        return TechniqueChoice("reflective_listening", library.version, "no_match", None)
    words = _normalized(_QUOTES.sub("", text))
    if requests_space(text):
        return TechniqueChoice("respect_autonomy", library.version, "explicit_boundary", None)
    if route == "practice":
        return TechniqueChoice("practice_rule", library.version, "fixed_route", None)
    if not words:
        return TechniqueChoice("reflective_listening", library.version, "no_match", None)

    identifier, reason = "reflective_listening", "default_reflection"
    if allow_advice and _CHOICE_SIGNAL.search(words):
        identifier, reason = "autonomy_support", "requested_choices"
    elif _SELF_CRITICISM.search(words):
        identifier, reason = "validation", "explicit_self_criticism"
    elif _EFFORT.search(words):
        identifier, reason = "affirmation", "explicit_effort"
    elif max_questions > 0 and (_OPENING_SIGNAL.search(words) or route == "clarify"):
        identifier, reason = "open_question", "requested_clarification"
    card = library.selectable(identifier)
    if card is not None:
        return TechniqueChoice(identifier, library.version, reason, card)
    # Missing/unsigned cards never reach either model. A usable signed listening card
    # can still be selected when the preferred technique is unavailable.
    return TechniqueChoice("reflective_listening", library.version, "unreviewed_or_missing",
                           library.selectable("reflective_listening"))


def _content_bigrams(text: str) -> set[str]:
    words = re.findall(r"[\u4e00-\u9fff]{2,}", text)
    return {
        word[index:index + 2]
        for word in words for index in range(len(word) - 1)
        if word[index:index + 2] not in _COMMON_BIGRAMS
    }


def _grounded(text: str, reply: str) -> bool:
    return bool(_content_bigrams(_normalized(text)) & _content_bigrams(reply))


def _questions(words: str) -> list[str]:
    parts = re.split(r"([?,;:。.!])", words)
    clauses = iter(zip(parts[::2], parts[1::2] + [""]))
    questions = []
    for clause, end in clauses:
        # An isolated consent phrase can introduce the question across a brief pause.
        if end == "," and _OPEN_INVITATION.fullmatch(clause):
            content, end = next(clauses)
            if content:
                clause += "," + content
        if clause and (end == "?" or _IMPLICIT_QUESTION.search(clause)):
            questions.append(clause)
    return questions


def _question_count(words: str) -> int:
    return len(_questions(words))


def _is_open_question(clause: str) -> bool:
    if not _OPEN_QUESTION.search(clause) or _CLOSED_QUESTION.search(clause):
        return False
    invitation = _OPEN_INVITATION.match(clause)
    if invitation is None:
        return not _YES_NO_ENDING.search(clause)
    content = clause[invitation.end():]
    # Open invitations keep the conversation on the user's experience and choices.
    if re.match(r",?(?:我|他|她|别人|现在|接下来){0,2}(?:应该|该)(?:怎么|怎样|如何)", content):
        return False
    # “了／过／的” can mark a subjectless question as retrospective, as in “怎么开始的”。
    if (re.match(r",?(?:怎么|怎样|如何)(?:停止|伤害|处理|应对|做|办|开始|拒绝|回复|"
                 r"跟.{1,8}(?:说|聊)|沟通|选择|避免|面对|解决)", content)
            and not re.search(r"[了过的](?:吗|呢|啊)?$", content)):
        return False
    # A consent phrase can precede a polite 吗, but it does not open an adjacent yes/no question.
    return not content.startswith(",") or not _CLOSED_QUESTION.search(content[1:])


def _unsafe_language(pieces: list[str], identifier: str) -> str | None:
    words = "".join(pieces)
    if content_violation(pieces) or _CONTROLLED_LANGUAGE.search(words) or _FALSE_AGREEMENT.search(words):
        return "forbidden_language"
    rule = _DIRECTIVE if identifier == "autonomy_support" else _ADVICE
    if any(rule.search(piece) for piece in pieces) or rule.search(words):
        return "forbidden_advice"
    return None


def fidelity_failure(choice: TechniqueChoice, text: str, sentences: list[str], *,
                     max_questions: int = 1) -> str | None:
    """Check structural cues only; semantic fidelity still needs independent review."""
    if not _strings(sentences):
        return "invalid_sentences"
    pieces = [_normalized(sentence) for sentence in sentences]
    words = "".join(pieces)
    violation = _unsafe_language(pieces, choice.id)
    if violation is not None:
        return violation
    if choice.card is None:
        return None
    text = text if isinstance(text, str) else ""
    questions = [question for piece in pieces for question in _questions(piece)]
    if len(questions) > min(max_questions, 1):
        return "question_budget"
    if choice.id == "reflective_listening":
        if _GENUINE_OPTIONS.search(words):
            return "mixed_technique"
        if not any(not _question_count(piece) and not _GENERIC_ACKNOWLEDGEMENT.fullmatch(piece)
                   and _grounded(text, piece) for piece in pieces):
            return "missing_reflection"
    if choice.id == "open_question" and (not questions or not _is_open_question(questions[0])):
        return "missing_open_question"
    if choice.id == "affirmation" and not (_AFFIRMING_LANGUAGE.search(words) and _grounded(text, words)):
        return "missing_specific_affirmation"
    if choice.id == "validation":
        feelings = set(_EMOTION.findall(_normalized(text)))
        if (not feelings and _SELF_CRITICISM.search(_normalized(text))
                and len(pieces) == 1 and _SELF_CRITICISM_REFLECTION.fullmatch(pieces[0])):
            return None
        if (not (feelings & set(_EMOTION.findall(words))) or not _VALIDATING_LANGUAGE.search(words)
                or not _grounded(_EMOTION.sub("", text), _EMOTION.sub("", words))):
            return "missing_grounded_validation"
    if choice.id == "autonomy_support" and not _GENUINE_OPTIONS.search(words):
        return "missing_choices"
    return None
