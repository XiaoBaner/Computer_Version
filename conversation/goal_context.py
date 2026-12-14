"""Keep an explicit user goal revision distinct from historical goals."""
from __future__ import annotations

import re
import unicodedata
from os.path import commonprefix

from .summary_privacy import HARD_DENY


_REVISION_LEAD = r"(?P<lead>(?:我(?:们)?|刚才|现在|目前|这会儿){0,2})"
_CHANGE_MIND = re.compile(rf"^{_REVISION_LEAD}(?:改主意了?|改变主意了?|改口了?)")
_CHANGE_TARGET = re.compile(
    rf"^{_REVISION_LEAD}(?:想要?|打算|决定)?(?:把)?(?:(?:我|我们)的)?目标"
    r"(?:改成|改为|换成|换为)(?P<target>.+)$"
)
_PLAN = re.compile(r"^(?:我|我们)?(?:现在|接下来|还是|先)*(?:想要?|打算|计划|决定|准备)(.+)$")
_REPLACEMENT = re.compile(r"^(?:我|我们)?(?:现在|接下来|还是|先)*(?:改成|改为|换成|换为)(.+)$")
_ACTIVE_PLAN = re.compile(r"^(?:我|我们)(?:现在|接下来)(?:就|先)?(?:想|打算|准备|计划)")
_HISTORICAL_PLAN = re.compile(r"^(?:我们|我)?(?:先前|此前|之前|以前|原先|原来|最初|原本|本来)(?:我们|我)?")
_CONTRAST = re.compile(r"^(?:但(?:是)?|不过|可是)")
_HYPOTHETICAL = re.compile(r"^(?:如果|假如|假设|要是|比如|例如)")
_REPORTED_INTRO = re.compile(
    r"^(?:我(?:们)?的?)?(?:同学|同事|老师|朋友|爸爸|妈妈|家人|他|她|别人|有人)"
    r"(?:刚才|刚刚|刚)?(?:说|提到|告诉我|问我?)$"
)
_CURRENT = re.compile(r"^(?:请问|你还记得)?(?:我|我的)?(?:现在|当前|目前|接下来)(?:的)?"
                      r"(?:目标(?:是)?(?:什么|哪个|哪一个)|(?:想|要|打算|准备)(?:先)?(?:做)?什么)(?:吗|呢|来着)?$")
_PAST = re.compile(r"^(?:你|之前|以前|原先|原来|最初)*(?:先前|之前|以前|原先|原来|最初|原本|本来)"
                   r"|(?:先前|之前|以前|原先|原来|最初|原本|本来)(?:想|打算|计划|的目标|说的是)"
                   r"|(?:不再|不想再|不(?:用|必)再|放弃|暂不)")
_ACTIVE = re.compile(r"现在|当前|目前|接下来|优先|仍然|还是要")
_CONVERSATION_PLAN = re.compile(r"^(?:先|接着|继续|再)*(?:聊|谈|说(?:说|一下|完)?|问(?:问|一下)?)")
_QUOTED = re.compile(r'“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)')


def _text(value):
    return "".join(character for character in unicodedata.normalize("NFKC", value)
                   if not character.isspace() and not unicodedata.category(character).startswith("C"))


def _key(value):
    return re.sub(r"^(?:先|准备|做|一下|一遍|一点)+", "", value).replace("的", "")


def _valid_goal(target):
    if not 2 <= len(target) <= 38 or "〔引语〕" in target or _CONVERSATION_PLAN.match(target):
        return ""
    return target


def _plan(clause):
    match = _PLAN.fullmatch(clause) or _REPLACEMENT.fullmatch(clause)
    return _valid_goal(match[1]) if match else ""


def _turn_goal(text):
    """Return the plan, any explicitly prior plan and whether a revision owns it."""
    normalized = _text(text)
    if HARD_DENY.search(normalized) or "?" in normalized or _HYPOTHETICAL.match(normalized):
        return "", "", False
    clauses = re.split(r"[,。.!;:]+", _QUOTED.sub("〔引语〕", normalized))
    prior = plan = ""
    changed = looking_for_target = own_prior = reported = False
    for index, clause in enumerate(clauses):
        contrast = _CONTRAST.match(clause)
        if contrast:
            clause = clause[contrast.end():]
            if clause.startswith("我"):
                reported = False
        if _REPORTED_INTRO.fullmatch(clause):
            reported, looking_for_target = True, False
        if reported:
            continue
        historical = _HISTORICAL_PLAN.match(clause)
        if historical:
            old_plan = _plan(clause[historical.end():])
            if old_plan and (not prior or not changed):
                prior = old_plan
                own_prior = index == 0 or "我" in historical[0]
            continue
        marker = _CHANGE_TARGET.fullmatch(clause) or _CHANGE_MIND.match(clause)
        if marker and (index == 0 or own_prior or "我" in marker["lead"]):
            direct_target = "target" in marker.groupdict()
            proposal = (_valid_goal(marker["target"]) if direct_target
                        else _plan(clause[marker.end():]))
            if direct_target and not proposal:
                continue
            if plan and (changed or not prior):
                prior = plan
            if proposal:
                plan, changed, looking_for_target = proposal, True, False
            else:
                looking_for_target = True
            continue
        proposal = _plan(clause)
        if proposal and looking_for_target:
            plan, changed, looking_for_target = proposal, True, False
        elif proposal and not changed:
            plan = proposal
            own_prior |= index == 0 or clause.startswith("我")
        elif clause:
            looking_for_target = False
    return plan, prior, changed


def current_query(text):
    return bool(_CURRENT.fullmatch(_text(text).strip("。?!")))


def current_reply_text(update):
    """Read back the goal without adding an action to a short target label."""
    target = update["current"]
    if re.match(r"^(?:先|再|继续)?(?:准备|练习|做)", target):
        return f"你现在想{target}。"
    return f"你现在的目标是{target}。"


def revision(history, text, fields, *, turn_id=None):
    """Find a direct revision, including a verified correction outside the raw window."""
    old = ""
    current = ""
    last = ""
    source = None
    user_turns = [item for item in history if isinstance(item, dict) and item.get("role") == "user"]
    recent_ids = {item.get("turn_id") for item in user_turns}
    goals = (fields or {}).get("goals", [])
    earlier_goals = [
        {"text": item["text"], "turn_id": item["turn_ids"][-1]}
        for item in sorted(goals, key=lambda item: item["ts"])
        if recent_ids.isdisjoint(item["turn_ids"])
    ]
    for item in [*earlier_goals, *user_turns, {"text": text, "turn_id": turn_id}]:
        spoken = item.get("text")
        if not isinstance(spoken, str):
            continue
        plan, prior, changed = _turn_goal(spoken)
        if not plan:
            continue
        if changed:
            earlier = current or prior or last
            if _key(earlier) != _key(plan):
                old = earlier
            current = plan
            source = item.get("turn_id")
        elif current and _ACTIVE_PLAN.match(_text(spoken)) and _key(plan) != _key(current):
            old, current = current, plan
            source = item.get("turn_id")
        elif not current:
            last = plan
    if not current:
        return None
    if not old:
        for item in reversed(goals):
            plan, prior, _ = _turn_goal(item["text"])
            earlier = prior or plan
            if earlier and _key(earlier) != _key(current):
                old = earlier
                break
    return {"previous": old, "current": current, "turn_id": source}


def asserts_superseded_goal(update, sentences):
    if not update or not update["previous"]:
        return False
    old, new = (_key(update[field]) for field in ("previous", "current"))
    if len(old) < 2 or len(new) < 2 or old in new or new in old:
        return False
    shared = commonprefix((old, new))
    old_suffix, new_suffix = old[len(shared):], new[len(shared):]
    use_abbreviation = len(shared) >= 2 and all(
        re.fullmatch(r"[\u4e00-\u9fff]{2,4}", suffix) for suffix in (old_suffix, new_suffix)
    )
    for sentence in sentences:
        for clause in re.split(r"[,。.!;]+|(?<!不)但(?:是)?|不过|而是", _text(sentence)):
            if _PAST.search(clause) or re.search(r"(?:没有|不再|不用|暂时不|不)准备", clause):
                continue
            words = _key(clause)
            active = _ACTIVE.search(clause)
            if old in words and (active or new not in words):
                return True
            if (use_abbreviation and active and old_suffix in words and new_suffix not in words):
                return True
    return False
