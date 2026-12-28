"""Conservative overrides of the long-monologue heuristic, before generation.

These signals change reply length only. Safety routing and approval still own
the original utterance. Do not infer a small request from a question mark.
"""
from __future__ import annotations

import re
import unicodedata

from .strategy import wants_floor


# Preserve clause boundaries outside quotations. A reported request following
# a colon or comma is still part of the report until the next sentence.
_QUOTE = re.compile(r'“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|‘[^’]*(?:’|$)')
_REPORT = re.compile(r"(?:他|她|老师|同学|朋友|室友|妈妈|爸爸|对方|同事|我|如果我|假如我)"
                     r"(?:当时|刚才|昨天)?(?:对我|跟我)?(?:说|问|告诉我|提醒我|要求我|写道|提到)(?:过|了)?$")
_END = re.compile(r"(?:谢谢你?|好吗|行吗|可以吗|就这样|就行|就好)")
_ASK = r"(?:请你|麻烦你|请|你|您|现在|这次|就|先|只|能不能|可以){0,4}"
_CAPABILITY = re.compile(
    r"(?:你|您)?(?:能不能|能|会不会|会|可以|可不可以|支持)"
    r"(?:陪我|帮我)?(?:练习?|排练|模拟)(?:一下)?"
    r"(?:演讲|表达|口语|答辩|汇报|面试|对话|发音|开场白?)"
    r"(?:吗|么|嘛|不|吗呀)?"
)
_LISTEN = re.compile(
    _ASK + r"(?:我(?:只是|只|就)?想|只想|想|让我)?(?:先)?"
    r"(?:说完|讲完|说说而已|听我说完?|听我讲完?|听着就好|听我说就好|听我说就行)"
    r"(?:吧|啊|呀|好吗|可以吗)?"
)
_NO_ADVICE = re.compile(
    _ASK + r"(?:不用|不必|不需要|别|不要)(?:再|先)?(?:给我|给|提|出)?"
    r"(?:建议|主意|方案|讲道理|说教|分析|总结|指导)(?:了|吧|啊)?"
)
_CONCISE = re.compile(
    _ASK + r"(?:(?:不用|不必|不要|别|不需要)(?:写|讲|说|回答)?(?:长篇(?:大论)?|太长|展开|说太多|讲太多)"
    r"|(?:简短|简洁|简单)(?:点|一点|说说?|回答|回复|答|回)(?:一下|几句)?)"
    r"(?:了|吧|就好|就行|即可|可以吗)?"
)
_CONFIRM = re.compile(
    _ASK + r"(?:我(?:只|就)?想)?(?:请你|让你|帮我|麻烦你)?(?:确认|核对|核实)"
    r"(?:一下|下)?(?:一个|个|一件|这件)?(?:简单的?)?(?:事实|信息|事情|事|问题|时间|日期|名字|数字)?"
)
_FACT = re.compile(r"是不是|对不对|对吗|没错吧|是否|哪天|几点|多少|谁|叫什么|在哪|是.{1,24}吗$")
_DETAILED = re.compile(r"步骤|一步步|逐步|详细|具体怎么|展开|怎么做|如何|教我|分析|解释|练一遍|从头")


def brief_focus(text: str) -> str | None:
    """Classify a final, direct short turn. None leaves existing policy intact."""
    normalized = _QUOTE.sub("〔引语〕", unicodedata.normalize("NFKC", text))
    parts = []
    for sentence in re.split(r"[。.!?;；\n]", normalized):
        for raw in re.split(r"[,、:—]|但是|不过|可是", sentence):
            clause = "".join(raw.split())
            if not clause:
                continue
            if _REPORT.search(clause) and not _LISTEN.fullmatch(clause):
                break
            if not _END.fullmatch(clause):
                parts.append(clause)
    if not parts:
        return None
    last = parts[-1]
    if _CAPABILITY.fullmatch(last):
        return "capability"
    if wants_floor((last,)) or _LISTEN.fullmatch(last) or _NO_ADVICE.fullmatch(last):
        return "listen"
    if _CONCISE.fullmatch(last):
        return "concise"
    if _CONFIRM.fullmatch(last):
        return "fact"
    if _FACT.search(last) and not _DETAILED.search(last):
        if len(parts) > 1 and _CONFIRM.fullmatch(parts[-2]):
            return "fact"
        marker = _CONFIRM.match(last)
        if marker and len(last) - marker.end() <= 48:
            return "fact"
    return None


def prefer_brief(text: str) -> bool:
    return brief_focus(text) is not None
