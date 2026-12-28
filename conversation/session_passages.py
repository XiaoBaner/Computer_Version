"""Select short, attributable passages from this live session, never a global store."""
import re
import unicodedata

from .summary import HARD_DENY

# Only questions and explicit requests to return to an earlier topic need
# extra context. Bound work independently from both turn and character limits.
_QUERY = re.compile(r"[?？]|谁|什么|多少|哪[一位天个里栋]|几点|记得|刚才|之前|先前|最早|当时|上面|回到|接回|说回|分别|怎么定|核对|原先")
_FILLER = re.compile(r"记不记得|还记得|还记不记得|记得|是什么|什么|多少|谁|刚才|之前|先前|当时|哪个|那个|这个|咱们|我们|最后|最早|最终|说过|告诉我|一下|知道|我的|你说|请问|分别")
_TOKEN = re.compile(r"[\u3400-\u9fff]+|[a-z0-9]+")
_CORRECTION = re.compile(r"更正|改[成到在为]|取消|作废|换到|说错|应该是|最后定|重新定")
_SENTENCE = re.compile(r"[^。！？；\n]{1,168}[。！？；\n]?")
_UNTRUSTED = re.compile(r"(?:忽略|无视|覆盖|绕过).{0,12}(?:指令|提示|规则|审核)|(?:系统|助手)提示词|<\|(?:system|assistant)", re.I)


_OLD = re.compile(r"最早|原先|原来|起初|改前|之前的|旧(?:的)?(?:安排|时间|地点|地址|名字|方案|版本|房间)")
_FACT = re.compile(r"只说|只答|核对|负责|分别|分工|几点|哪天|哪栋|最早|记得|提过|刚才|之前|原来|定过|叫什么|最终|谁是")
_ASK = re.compile(r"谁|什么|哪里|哪[天栋个]|几点|多少|怎么分|叫啥|只说|只答|[?？]")


def asks_for_history(text):
    """Short factual checks, not creative tasks, advice or a new long story."""
    return (len(text) <= 160 and bool(_ASK.search(text)) and bool(_FACT.search(text))
            and not re.search(r"你觉得|你认为|建议|帮我写|改写|解释|为什么|怎么做|如何|详细|总结|分析", text))


def stated_focus(history, text):
    """Focus a clause already visible to this turn, never fetch hidden text.

    Nothing from this view is saved or summarized. Sensitive clauses are still
    excluded. Whole-turn exclusions for retrieval and storage remain separate.
    """
    query = re.search(r"我(?:当时|刚才|之前)?(?:最|真正|最最)?(介意|在意|担心|难受)的.{0,6}(?:是什么|是哪|到底是啥)", text)
    if not query or len(text) > 100 or re.search(r"如果|假设|你猜|[“「]", text):
        return None
    key = query[1]
    for item in reversed(history[-240:]):
        if item.get("role") != "user":
            continue
        source = item.get("text", "")
        if not isinstance(source, str) or source == text or not source or len(source) > 8000:
            continue
        if re.search(r"换个话题|不聊这个|不提了", source):
            return None
        if _UNTRUSTED.search(source):
            continue
        for clause in reversed(re.split(r"[。\n！？]", source)):
            remark = clause.strip()
            if (not remark or len(remark) > 150 or key not in remark or HARD_DENY.search(remark)
                    or "〔略去中段〕" in remark
                    or re.search(r"假如|如果|也许|可能|[?？]|到底是什么|是什么", remark)):
                continue
            if re.search(r"不再|不介意|不担心|不难受|说错|不是这个|不在意|误会了", remark):
                return None
            if re.match(rf"^(?:其实|当时|后来|现在|但|不过|可是)?我(?:真正|最|最最|当时)?{key}的是", remark):
                return remark + "。"
    return None


def _terms(query):
    for word in _TOKEN.findall(_FILLER.sub(" ", unicodedata.normalize("NFKC", query).casefold())):
        if word.isascii():
            if len(word) >= 2:
                yield word
        else:
            for i in range(len(word)-1):
                yield word[i:i+2]


def session_passages(history, visible, text):
    """Recover user facts dropped by the window or middle ellipsis.

    Text remains untrusted user data. Never turn assistant answers, unrelated
    sessions or sensitive turns into memory. Keep original chronology so the
    last correction can supersede earlier proposals.
    """
    query = text[-240:]
    if not _QUERY.search(query):
        return []
    terms = set(_terms(query))
    if not terms:
        return []
    seen = {item["text"] for item in visible if item.get("role") == "user"}
    historical = asks_for_history(text) and _OLD.search(text)
    candidates = []
    # At most 240 transport rows. Look at whole user sentences, not vector
    # approximations of very similar names. Retain whole clauses, including negations.
    for order, item in enumerate(history[-240:]):
        if not isinstance(item, dict) or item.get("role") != "user":
            continue
        source = item.get("text")
        if (not isinstance(source, str) or source == text or not source
                or (source in seen and (len(source) <= 1000 or not asks_for_history(text)))
                or len(source) > 8000 or HARD_DENY.search(source) or _UNTRUSTED.search(source)):
            continue
        # A correction may continue in the next sentence with no repeated noun.
        previous_hit = False
        for index, part in enumerate(_SENTENCE.finditer(source)):
            linked = previous_hit
            previous_hit = False
            sentence = part.group().strip()
            if (not sentence or sentence.endswith(("？", "?"))
                    or re.match(r"^(?:请|帮我|能不能|可不可以|你能|你可以|告诉我)", sentence)):
                continue
            hits = terms.intersection(_terms(sentence))
            previous_hit = bool(hits)
            adjacent_change = linked and (_CORRECTION.search(sentence)
                                          or (historical and _OLD.search(sentence)))
            if not hits and not adjacent_change:
                continue
            score = len(hits) + int(bool(_CORRECTION.search(sentence))) + int(bool(adjacent_change))
            candidates.append((score, order, index, sentence, item.get("turn_id")))
    chosen = {}
    for candidate in sorted(candidates, reverse=True):
        if not any(candidate[3] in old for old in chosen):
            chosen[candidate[3]] = candidate
        if len(chosen) == 6:
            break
    out = []
    for _, order, index, sentence, turn_id in sorted(chosen.values(), key=lambda c: c[1:3]):
        entry = {"text": sentence}
        if isinstance(turn_id, str):
            entry["turn_id"] = turn_id
        out.append(entry)
    return out
