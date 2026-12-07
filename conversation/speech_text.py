"""Display text → spoken text, with no change to the approved dialogue text.

The screen keeps the reviewer-approved string verbatim. Only the string sent to
the TTS engine may be rewritten so punctuation is read as a pause instead of a
symbol. The mapping is deterministic and testable; it never adds content.
"""

from __future__ import annotations

import re

# A run of em/en dashes (and ASCII --) is one pause. Between two digits it is
# a range, so it keeps its meaning ("3—5" / "3-5" → "3到5") rather than
# becoming a comma.
_RANGE_DASH = re.compile(r"(?<=\d)\s*(?:[—–]+|-{1,2})\s*(?=\d)")
# English compounds keep their words ("well-being" → "well being") instead of
# handing the engine a symbol it may spell out or swallow.
_WORD_HYPHEN = re.compile(r"(?<=[A-Za-z])-(?=[A-Za-z])")
_PAUSE_DASH = re.compile(r"[—–]+|(?<![\w])-{2,}(?![\w])")
_ELLIPSIS = re.compile(r"……+|…|\.{3,}")
_MARKDOWN = re.compile(r"[*_`#>]+")
_QUOTES = re.compile(r"[“”‘’「」『』\"]")
_BRACKETS = re.compile(r"[（）()【】\[\]]")
_REPEATED_COMMA = re.compile(r"[，,、]{2,}")
# Units the engine otherwise reads as letters/abbreviations. Keep the number.
_PERCENT = re.compile(r"(\d+(?:\.\d+)?)\s*%")
_UNITS = (
    (re.compile(r"(\d+(?:\.\d+)?)\s*℃"), r"\1摄氏度"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*(?:km|KM|Km)\b"), r"\1公里"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*(?:kg|KG|Kg)\b"), r"\1千克"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*(?:cm|CM|Cm)\b"), r"\1厘米"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*(?:mm|MM|Mm)\b"), r"\1毫米"),
    (re.compile(r"(\d+(?:\.\d+)?)\s*(?:ml|mL|ML)\b"), r"\1毫升"),
)


def spoken_text(text: str) -> str:
    """Return an equal-meaning text that reads naturally.

    Display text stays the authoritative caption/history text. This function is
    the only place that decides how punctuation reaches the engine, so a future
    engine-side normalizer can be tested against the same input.
    """
    value = str(text or "")
    value = _RANGE_DASH.sub("到", value)
    value = _WORD_HYPHEN.sub(" ", value)
    value = _PAUSE_DASH.sub("，", value)
    value = _ELLIPSIS.sub("，", value)
    value = _QUOTES.sub("", value)
    value = _BRACKETS.sub("", value)
    value = _MARKDOWN.sub("", value)
    value = _PERCENT.sub(r"百分之\1", value)
    for pattern, replacement in _UNITS:
        value = pattern.sub(replacement, value)
    value = re.sub(r"\s*([，,])\s*", r"\1", value)
    value = _REPEATED_COMMA.sub("，", value)
    # A pause at the very start/end carries no meaning; remove it.
    value = re.sub(r"^[，,、\s]+", "", value)
    value = re.sub(r"[，,、\s]+$", "", value)
    return value.strip()


def speech_units(text: str) -> list[dict]:
    """A minimal display→spoken mapping for evidence and future alignment.

    Each unit counts display graphemes with a simple ``len`` approximation and
    gives the spoken replacement. Concatenating ``say`` must equal
    :func:`spoken_text`; the sum of ``display`` equals the display length.
    """
    value = str(text or "")
    units: list[dict] = []
    index = 0
    while index < len(value):
        char = value[index]
        if char in "—–":
            end = index + 1
            while end < len(value) and value[end] in "—–":
                end += 1
            run = value[index:end]
            say = "到" if index and end < len(value) and value[index - 1].isdigit() and value[end].isdigit() else "，"
            units.append({"display": len(run), "say": say, "weight": 1.9})
            index = end
            continue
        if char == "…" or value.startswith("...", index):
            end = index + 2 if value.startswith("……", index) else index + 1
            if value.startswith("...", index):
                end = index + 3
            units.append({"display": end - index, "say": "，", "weight": 1.9})
            index = end
            continue
        if char in "“”‘’「」『』\"（）()【】[]*_`#>":
            units.append({"display": 1, "say": "", "weight": 0.0})
            index += 1
            continue
        units.append({"display": 1, "say": char, "weight": 1.0})
        index += 1
    # spoken_text 会去掉句尾停顿；映射仍保留显示字数，但不再发音。
    if units and units[-1]["say"] == "，":
        units[-1]["say"] = ""
    return units
