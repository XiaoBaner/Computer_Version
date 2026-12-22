"""Incremental Chinese sentence splitter for streamed model text.

The splitter is deliberately conservative: it only releases a sentence at a
sentence-ending mark that is outside quotes, brackets and parenthesised asides,
so a quote like ``他说：“走吧。”`` never loses its closing mark and a dash or
decimal number is not mistaken for a boundary.  Commas and dashes are not hard
boundaries; if a single run-on clause exceeds ``max_chars`` the buffer may fall
back to the latest comma/colon/dash *outside* protected spans so TTS can begin
before the whole turn is generated.
"""
from __future__ import annotations

import re

_OPENERS = {
    "（": "）", "(": ")", "【": "】", "[": "]", "〔": "〕",
    "「": "」", "『": "』", "“": "”", "‘": "’", '"': '"',
}
_CLOSERS = set(_OPENERS.values())
_TERMINALS = set("。！？!?；;")
_HARD_TERMINALS = set("。！？!?")
_SOFT_TERMINALS = set("；;")
_ELLIPSIS_RUN = re.compile(r"…+")
_ASCII_ABBREV = {
    "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "etc", "no", "fig",
    "vol", "dept", "est", "approx", "inc", "ltd", "co", "jan", "feb", "mar", "apr",
    "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec", "a.m", "p.m",
    "e.g", "i.e", "ph.d", "m.sc", "b.sc", "m.a", "b.a", "m.d", "d.phil", "al",
    "sen", "gov", "capt", "mt", "ft", "ave", "blvd", "rd", "ln", "ct", "pl",
    "apt", "ste", "bldg", "hwy", "rte", "rev", "hon", "gen", "col", "lt", "sgt",
    "rep", "pres", "fr",
}
_ABBREV_WORD = re.compile(r"([A-Za-z]+(?:\.[A-Za-z]+)*)$")
# Honorifics, titles, place prefixes and stylistic abbreviations stay attached
# before the next word ("Mr. Smith", "Sen. Lee", "Mt. Fuji", "vs. Brazil").
_NONTERMINAL_ABBREV = {
    "mr", "mrs", "ms", "dr", "prof", "rev", "hon", "gen", "col", "lt", "capt",
    "sgt", "gov", "sen", "rep", "pres", "fr", "mt", "ft", "ave", "blvd", "rd",
    "ln", "ct", "pl", "apt", "ste", "bldg", "hwy", "rte", "vs", "a.m", "p.m",
    "fig", "no", "vol", "dept", "est", "approx",
}
# Common U.S. sentence-opening words (case-sensitive check) used to resolve
# abbreviation + whitespace + capital ambiguity without splitting names/proper
# nouns such as "John F. Kennedy", "U.S. President" or "e.g. ResNet".
_SENTENCE_STARTERS = {
    "then", "next", "however", "but", "so", "and", "or", "yet", "meanwhile",
    "finally", "afterwards", "afterward", "later", "suddenly", "soon", "now",
    "today", "tomorrow", "yesterday", "actually", "honestly", "unfortunately",
    "fortunately", "sorry", "yes", "no", "thanks", "thank", "please", "let",
    "well", "also", "still", "instead", "therefore", "thus", "hence", "overall",
    "first", "second", "third", "after", "before", "when", "while", "although",
    "though", "because", "since", "if", "unless", "until", "once",
    "subsequently", "consequently", "additionally", "besides", "furthermore",
    "moreover", "nevertheless", "nonetheless", "otherwise", "he", "she", "it",
    "we", "they", "you", "i", "my", "our", "your", "his", "her", "its", "their",
    "this", "that", "these", "those", "there", "here", "the",
}


class SentenceBuffer:
    """Feed text deltas, receive complete sentence strings as they finish."""

    def __init__(self, max_chars: int | None = None, *, soft_split: bool = True):
        self._parts: list[str] = []
        self._pending = ""
        self.max_chars = max_chars
        # Streaming dialogue disables soft punctuation cuts so comma / dash /
        # colon fragments are never released as standalone sentences/TTS.
        self.soft_split = soft_split

    def feed(self, delta: str) -> list[str]:
        if not isinstance(delta, str):
            raise TypeError("delta must be text")
        if not delta:
            return []
        self._pending += delta
        return self._extract(final=False)

    def flush(self) -> list[str]:
        out = self._extract(final=True)
        rest = self._pending.strip()
        self._pending = ""
        if rest:
            out.append(rest)
        return out

    def pending(self) -> str:
        return self._pending

    # ------------------------------------------------------------------
    def _extract(self, final: bool) -> list[str]:
        out: list[str] = []
        while True:
            text = self._pending.lstrip()
            if text != self._pending:
                self._pending = text
            if not text:
                return out
            cut = self._boundary(text, final=final)
            if cut is None and self.soft_split and self.max_chars and len(text.strip()) > self.max_chars:
                soft = self._soft_boundary(text)
                if soft is not None:
                    cut = soft
            if cut is None or cut <= 0:
                return out
            sentence = text[:cut].strip()
            self._pending = text[cut:]
            if sentence:
                out.append(sentence)

    def _boundary(self, text: str, *, final: bool) -> int | None:
        stack: list[str] = []
        n = len(text)
        i = 0
        while i < n:
            ch = text[i]
            if ch == '"' and stack and stack[-1] == '"':
                stack.pop()
                i += 1
                if not stack and self._ends_with_terminal(text[:i], allow_ellipsis=self.soft_split, following=text[i:]):
                    return self._consume_tail(text, i)
                continue
            if ch in _OPENERS:
                stack.append(_OPENERS[ch])
                i += 1
                continue
            if ch in _CLOSERS:
                if stack and stack[-1] == ch:
                    stack.pop()
                elif ch in stack:
                    # tolerate crossed punctuation by popping to the matching opener
                    while stack and stack.pop() != ch:
                        pass
                i += 1
                if not stack and self._ends_with_terminal(text[:i], allow_ellipsis=self.soft_split, following=text[i:]):
                    return self._consume_tail(text, i)
                continue

            if ch in "…":
                run = _ELLIPSIS_RUN.match(text, i)
                j = run.end()
                # Ellipsis is a pause. Only the legacy batch splitter (soft_split=True)
                # treats whitespace/EOS ellipsis as a boundary; streaming dialogue
                # waits for a hard sentence terminal so "……" never becomes a reply.
                if self.soft_split and not stack and (final and j == n or (j < n and text[j].isspace())):
                    return self._consume_tail(text, j)
                i = j
                continue

            if ch == ".":
                # ASCII ellipsis: never split between dots.
                if (i + 1 < n and text[i + 1] == ".") or (i > 0 and text[i - 1] == "."):
                    j = i
                    while j < n and text[j] == ".":
                        j += 1
                    if self.soft_split and not stack and (final and j == n or (j < n and text[j].isspace())):
                        return self._consume_tail(text, j)
                    i = j
                    continue
                if not stack:
                    decision = self._period_is_boundary(text, i, final=final)
                    if decision is None:
                        return None
                    if decision:
                        return self._consume_tail(text, i + 1)
                i += 1
                continue

            if ch in _TERMINALS:
                # Semicolons are soft clause pauses in streaming dialogue
                # (soft_split=False); only the legacy splitter cuts there.
                if ch in _SOFT_TERMINALS and not self.soft_split:
                    i += 1
                    continue
                # Keep repeated marks such as ？！ or !!! together.
                j = i + 1
                while j < n and text[j] in _TERMINALS:
                    j += 1
                if not stack:
                    return self._consume_tail(text, j)
                i = j
                continue
            i += 1
        return None

    @staticmethod
    def _consume_tail(text: str, end: int) -> int:
        n = len(text)
        j = end
        while j < n and (text[j] in _CLOSERS or text[j].isspace()):
            # Only consume a closer if it can belong to this sentence; the
            # stack was empty at ``end`` so a trailing closer is stray punctuation.
            if text[j] in _CLOSERS:
                j += 1
            else:
                break
        return j

    @staticmethod
    def _abbrev_starts_new_sentence(following: str) -> bool:
        match = re.match(r"\s+([A-Za-z][A-Za-z'\-]*)", following)
        if not match:
            return False
        word = match.group(1)
        return word[0].isupper() and word.lower() in _SENTENCE_STARTERS

    @staticmethod
    def _ends_with_terminal(prefix: str, *, allow_ellipsis: bool = True,
                            following: str = "") -> bool:
        body = prefix.rstrip()
        while body and body[-1] in _CLOSERS:
            body = body[:-1].rstrip()
        if not body:
            return False
        if body[-1] in _HARD_TERMINALS:
            return True
        if allow_ellipsis and body[-1] in _SOFT_TERMINALS:
            return True
        if allow_ellipsis and body[-1] == "…":
            return len(body) >= 2 and body[-2] == "…"
        if body[-1] == ".":
            if len(body) >= 2 and body[-2] == ".":
                return True
            if SentenceBuffer._period_token_is_abbrev(body[:-1]):
                return SentenceBuffer._abbrev_starts_new_sentence(following)
            return True
        return False

    @staticmethod
    def _period_word(before: str) -> str | None:
        m = _ABBREV_WORD.search(before)
        return m.group(1) if m else None

    @staticmethod
    def _period_token_is_abbrev(before: str) -> bool:
        # Inspect the whole dotted word before the period so multi-dot
        # abbreviations (e.g., i.e., Ph.D., U.S.) are not split at their final
        # dot while ordinary sentence-ending words still are.
        raw = SentenceBuffer._period_word(before)
        if not raw:
            return False
        lower = raw.lower()
        if lower in _ASCII_ABBREV or lower.replace(".", "") in _ASCII_ABBREV:
            return True
        if len(raw) == 1 and raw.isalpha():
            return True
        if (re.fullmatch(r"(?:[A-Za-z]\.)*[A-Za-z]", raw)
                and raw.count(".") >= 1 and raw.upper() == raw):
            return True
        return False

    @staticmethod
    def _period_is_boundary(text: str, i: int, *, final: bool) -> bool | None:
        nxt = text[i + 1] if i + 1 < len(text) else ""
        prev = text[i - 1] if i > 0 else ""
        if nxt and nxt.isdigit() and prev.isdigit():
            return False
        # ASCII token continuations (URLs/identifiers/abbreviations like
        # foo.bar) do not split; CJK after a period is a sentence boundary.
        if nxt and nxt.isascii() and (nxt.isalnum() or nxt == "_"):
            return False
        if not nxt and not final:
            return None
        before = text[:i]
        if SentenceBuffer._period_token_is_abbrev(before):
            raw = SentenceBuffer._period_word(before) or ""
            lower = raw.lower()
            rest = text[i + 1:]
            if not rest.strip():
                # At end of input, an abbreviation point completes the sentence;
                # mid-stream wait for the next delta.
                return True if final else None
            if lower in _NONTERMINAL_ABBREV:
                return False
            if SentenceBuffer._abbrev_starts_new_sentence(rest):
                # Abbreviation dot + whitespace + recognized new-sentence
                # starter is terminal; names/proper nouns ("John F. Kennedy",
                # "U.S. President", "e.g. ResNet") and lowercase continuations
                # stay joined.
                return True
            return False
        return True

    @staticmethod
    def _soft_boundary(text: str) -> int | None:
        """Latest comma/colon/dash outside quotes or brackets, if any."""
        stack: list[str] = []
        cut = None
        i = 0
        n = len(text)
        while i < n:
            ch = text[i]
            if ch == '"' and stack and stack[-1] == '"':
                stack.pop()
            elif ch in _OPENERS:
                stack.append(_OPENERS[ch])
            elif ch in _CLOSERS and stack:
                if stack[-1] == ch:
                    stack.pop()
                elif ch in stack:
                    while stack and stack.pop() != ch:
                        pass
            elif not stack:
                if ch == "—":
                    j = i
                    while j < n and text[j] == "—":
                        j += 1
                    if j < n and text[i - 1:i] != "—":
                        cut = j
                    i = j
                    continue
                if ch in "，,、：:" :
                    cut = i + 1
            i += 1
        if cut is not None and 0 < cut < len(text):
            return cut
        return None


def _spans_balanced(text: str) -> bool:
    """True when quotes/brackets in ``text`` are closed in order."""
    stack: list[str] = []
    for ch in text:
        if ch == '"' and stack and stack[-1] == '"':
            stack.pop()
        elif ch in _OPENERS:
            stack.append(_OPENERS[ch])
        elif ch in _CLOSERS:
            if stack and stack[-1] == ch:
                stack.pop()
            elif ch in stack:
                while stack and stack.pop() != ch:
                    pass
            # A stray closer is tolerated like the splitter does.
    return not stack


_DANGLING_CONNECTIVE = re.compile(
    r"(?:但是|可是|不过|而且|并且|然后|所以|因为|虽然|如果|或者|还有|另外|以及|"
    r"于是|因此|要是|尽管|否则|但|而|和)$"
)
# Single-character conjunctions can be the final character of an ordinary
# Chinese word ("温和", "参与", "赞同", "涉及"). Keep those lexical endings
# flowable while still rejecting a bare dangling conjunction.
_CN_LEXICAL_CONNECTOR_ENDINGS = (
    "温和", "平和", "暖和", "柔和", "亲和", "饱和", "总和", "求和", "附和", "调和",
    "缓和", "中和", "讲和", "随和", "谦和", "祥和", "慈和", "参与", "给与", "赋予",
    "赠与", "施与", "付与", "交与", "让与", "租与", "许与", "鞋跟", "高跟", "后跟",
    "脚跟", "紧跟", "赞同", "共同", "相同", "不同", "合同", "认同", "陪同", "协同",
    "胡同", "等同", "雷同", "会同", "混同", "苟同", "异同", "涉及", "普及", "触及",
    "顾及", "不及", "来得及", "企及", "论及", "提及", "波及", "危及", "兼及", "推及",
    "料及", "殃及", "惠及", "莫及", "未及", "所及", "间或",
    "气和", "人和", "之和", "的和", "没有如果", "有如果", "忘乎所以", "不知所以",
)
_EN_DANGLING_CONNECTIVE = re.compile(
    r"\b(?:and|or|but|nor|because|although|whereas|unless|whether|than|until|except)\s*$",
    re.I,
)
_MEANINGFUL = re.compile(r"[^\W_]")


def _dangling_connective(stem: str) -> bool:
    tail = re.sub(r"[\s，,、：:；;…—\-]+$", "", stem).rstrip()
    if not tail:
        return False
    compact = re.sub(r"\s+", "", tail)
    if any(compact.endswith(word) for word in _CN_LEXICAL_CONNECTOR_ENDINGS):
        return False
    if _DANGLING_CONNECTIVE.search(compact):
        return True
    return bool(_EN_DANGLING_CONNECTIVE.search(tail))


def sentence_units(text: str) -> list[str]:
    """Split with the streaming rules (soft_split=False): one shared boundary
    definition for the splitter, stability gate and candidate validator.
    """
    buf = SentenceBuffer(soft_split=False)
    return [*buf.feed(text), *buf.flush()]


def is_stable_sentence(text: str) -> bool:
    """A sentence safe to release to captions/TTS.

    Uses the exact same streaming splitter (``soft_split=False``) as delivery:
    soft punctuation alone (``对——``, comma, colon, semicolon, ellipsis, open
    quote), unclosed spans and dangling connectives never become a standalone
    reply. A valid one-character answer such as ``嗯。``/``好。`` is allowed.
    """
    if not isinstance(text, str):
        return False
    body = text.strip()
    if not body:
        return False
    buf = SentenceBuffer(soft_split=False)
    released = buf.feed(body)
    rest = buf.flush()
    if [*released, *rest] != [body]:
        return False
    # Flush also returns an unterminated remainder; require the shared scanner
    # to find a hard top-level terminal exactly at the end of the body.
    if buf._boundary(body, final=True) != len(body):
        return False
    if not _spans_balanced(body):
        return False
    core = body
    while core and core[-1] in _CLOSERS:
        core = core[:-1].rstrip()
    if not core:
        return False
    # The splitter only emits a completed sentence on a top-level hard
    # terminal; double-check via the shared terminal definition.
    stem = core
    while stem and stem[-1] in _CLOSERS:
        stem = stem[:-1].rstrip()
    if not stem:
        return False
    # Strip the hard terminal (Chinese mark or ASCII period) for semantics.
    if stem[-1] in _HARD_TERMINALS or stem[-1] == ".":
        stem = stem[:-1]
    meaningful = "".join(_MEANINGFUL.findall(stem))
    if not meaningful:
        return False
    if _dangling_connective(stem):
        return False
    return True


def split_sentences(text: str, max_chars: int | None = None) -> list[str]:
    """Convenience wrapper used by tests and non-streaming callers."""
    buf = SentenceBuffer(max_chars=max_chars)
    return [*buf.feed(text), *buf.flush()]
