"""把一句话拆成“首块短、后续整句”的流式计划。

为什么需要它：IndexTTS-2.5 是自回归模型，首包要等第一段文本生成完才出声。
整句 24–37 字做一段时，实测首包 3.4–4.9 s；把 `max_text_tokens_per_segment`
降到 18 又会被切成 3–5 段，段间静音把一句话变成“一个词一个词”（见
`docs/voice-naturalness-report-2026-12-07.md`）。

折中方案是只切一次：首块 5–16 字，尽量落在逗号/句号上；剩下的原文作为
第二块整句合成。首块短，用户更早听到声音；后续块长，句内韵律不被反复重置。
两段仍是同一个音色、同一组情感参数，服务端会复用参考音缓存。

这里只做**文本规划**，不碰音频；没有标点、切不出自然边界的句子保持整句，
宁可首包慢一点，也不把人话切成两半。
"""

from __future__ import annotations

import re
import unicodedata

# 首块的目标区间。6 字是“嗯，我在。”这种短回应；16 字是上限，
# 再长首包收益就小了，反而增加一次段落边界。
FIRST_MIN_CHARS = 5
FIRST_MAX_CHARS = 16
FIRST_TARGET_CHARS = 10

# 强边界：句末标点。弱边界：逗号/顿号/冒号/分号。
_STRONG = "。！？!?…"
_WEAK = "，,、：:；;"
_ALL_BOUNDARY = _STRONG + _WEAK
_TRAILING = "”’」』）)】]"

_ZERO_WIDTH = re.compile("[​-‏⁠﻿]")
_SPACES = re.compile(r"[ \t　]+")


def normalize_text(text: str) -> str:
    """轻量归一化：只做不会改变语义的事。

    IndexTTS 自己有文本正则（数字、日期、单位），这里不重复做；只把全角/
    半角、零宽字符和连续空白收干净，避免同一句话因为输入法差异得到不同
    的停顿。
    """
    # 用 NFC 而不是 NFKC：NFKC 会把中文全角逗号/冒号改成 ASCII，
    # IndexTTS 的标点停顿是按中文标点训练的，不能在这里改掉。
    text = unicodedata.normalize("NFC", text or "")
    text = _ZERO_WIDTH.sub("", text)
    text = _SPACES.sub(" ", text).strip()
    # 中文里不需要空格；英文单词之间的空格保留。
    text = re.sub(r"\s*([，。！？；：、])\s*", r"\1", text)
    return text


def _boundary_after(text: str, index: int) -> int:
    """标点后可能跟着右引号/右括号，切点要带上它们。"""
    end = index + 1
    while end < len(text) and text[end] in _TRAILING:
        end += 1
    return end


def split_first_chunk(
    text: str,
    min_chars: int = FIRST_MIN_CHARS,
    max_chars: int = FIRST_MAX_CHARS,
    target: int = FIRST_TARGET_CHARS,
) -> tuple[str | None, str]:
    """返回 ``(首块, 剩余)``；切不出自然边界时返回 ``(None, 原文)``。

    规则：
    1. 只在标点后切，优先句末标点，其次逗号/顿号；
    2. 切点长度落在 ``[min_chars, max_chars]``，尽量接近 ``target``；
    3. 没有候选就不切。长句无标点时硬切会把词/短语劈开，听感损失大于
       首包收益。
    """
    text = normalize_text(text)
    if len(text) <= max_chars:
        return None, text

    candidates: list[tuple[int, int]] = []  # (优先级, 切点)
    for i, ch in enumerate(text):
        if ch not in _ALL_BOUNDARY:
            continue
        end = _boundary_after(text, i)
        if min_chars <= end <= max_chars:
            # 0 = 句末，1 = 逗号类；同优先级取离 target 最近的。
            candidates.append((0 if ch in _STRONG else 1, end))
        if end > max_chars:
            break

    if not candidates:
        return None, text

    candidates.sort(key=lambda item: (item[0], abs(item[1] - target), item[1]))
    cut = candidates[0][1]
    first, rest = text[:cut].strip(), text[cut:].strip()
    # 剩余不足两个字时不值得再发一次请求，整句更自然。
    if not first or len(rest) < 2:
        return None, text
    return first, rest
