"""Optional server-side adapter for an approved chat/completions service.

Only the server reads this configuration. Generation and review are two separate
requests; the review call is never merged into the generation call, so a single
model failure cannot silently approve itself.
"""
from __future__ import annotations

import errno
import json
import os
import re
from pathlib import Path
from threading import Lock
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import deadline, turn_plan
from .physical_safety import dangerous_endorsement
from .strategy import ungrounded_judgment
from .interruptible_http import RequestLease, WatchedHTTPHandler, WatchedHTTPSHandler
from .interruptible_http import ProviderRequestCancelled as ProviderRequestCancelled

PROMPTS = Path(__file__).with_name("prompts")
_RESPONSE_LIMIT = 262144
_OFFLINE_COOLDOWN = 5.0


class ProviderUnavailable(ConnectionError):
    """The same endpoint was recently unreachable. No request was sent."""


def _unreachable(error):
    if isinstance(error, HTTPError):
        return False
    cause = error.reason if isinstance(error, URLError) else error
    return (isinstance(cause, (ConnectionRefusedError, ConnectionResetError))
            or isinstance(cause, OSError) and cause.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH))


def _read_response(response, lease):
    # HTTPResponse.read1 returns after at most one buffered socket read. A
    # peer slowly sending a body must not buy another full timeout per byte.
    read = getattr(response, "read1", response.read)
    body = bytearray()
    while True:
        lease.checkpoint()
        chunk = read(min(16384, _RESPONSE_LIMIT + 1 - len(body)))
        if not chunk:
            lease.checkpoint()
            return body
        body.extend(chunk)
        if len(body) > _RESPONSE_LIMIT:
            raise ValueError("供应商响应过大。")


def _strict_format(name, properties):
    return {"type": "json_schema", "json_schema": {
        "name": name, "strict": True, "schema": {
            "type": "object", "properties": properties,
            "required": list(properties), "additionalProperties": False,
        },
    }}


def _reply_format():
    policy = json.loads(Path(__file__).with_name("policy.yml").read_text(encoding="utf-8"))
    return _strict_format("dialogue_reply", {
        "intent": {"type": "string", "enum": policy["intents"]},
        "sentences": {"type": "array", "items": {"type": "string"},
                      "minItems": 1, "maxItems": policy["max_sentences"]},
        "voice_style": {"type": "string", "enum": policy["voice_styles"]},
        "memory_draft": {"anyOf": [
            {"type": "null"},
            {"type": "object", "additionalProperties": False, "required": ["kind", "text"],
             "properties": {"kind": {"type": "string", "enum": ["preference", "follow_up"]},
                            "text": {"type": "string"}}},
        ]},
    })


def _unique_fields(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("供应商的 JSON 包含重复字段。")
        obj[key] = value
    return obj


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_SWITCH = re.compile(r"(?:换个话题|(?:说|聊|扯)点别的|不聊这个|不说这个|先不聊|不聊.{1,10}了)")
_ASK_BACK = re.compile(r"你(?:刚刚|刚才|上次|前面|说的)|(?:刚才|刚刚|上|那|这)(?:一)?句.{0,10}(?:什么|啥|指|解释|意思|没懂|没听清)")
_SCENERY = re.compile(r"窗外|眼前|场景|画面里|桌上|背景|台灯|湖面|房间里|那只猫|看得见")
_LOOK_BACK = re.compile(r"刚才.{0,8}(?:说|问|提|聊|讲)|前面|当时|最初|还记得|记不记得|说过|提过|回到|之前|最早|我问过|上次|先前|核对|第一[句次个]|原话|复述|总结")
_REFERENT = re.compile(r"那(?:位|个|只|件|场|次|天|张|条|本|家|辆|种)|前面|刚刚|刚才|之前|一开始|还记得|回到")
_COMMON = set("今天 觉得 这次 之前 刚才 我们 你们 你说 一下 已经 什么 那个 那位 现在 有点 一个 怎么 晚上 还是 其实 今晚 的话 那个 这个 好了 当时 后来 我的 你的 就是 是不 上面 时候 说的".split())


def _related_turn(text, older):
    """Retrieve at most one explicit reference within accepted user history."""
    if not _REFERENT.search(text):
        return None
    pairs = set(re.findall(r"(?=([\u3400-\u9fff]{2}))", text)) - _COMMON
    best, score = None, 0
    for item in older:
        hits = sum(pair in item["text"] for pair in pairs)
        if hits and hits >= score:
            best, score = item, hits
    return best


def _chat_focus(context):
    """Preserve conversational adjacency. Never mix draft/assistant turns with evidence."""
    text = context["text"]
    history = context.get("history") or []
    switch = _SWITCH.search(text)
    start = next((i for i in range(len(history) - 1, -1, -1)
                  if history[i]["role"] == "user" and _SWITCH.search(history[i]["text"])), 0)
    if history and _SWITCH.fullmatch(history[start]["text"].strip("先吧。！啊 ")):
        start += 1
    users = [row for row in history[start:] if row["role"] == "user"]
    if (users and re.search(r"换个话题|(?:聊|扯|说)点(?:别的|好玩的)", users[-1]["text"])
            and re.match(r"^(?:我的|今天我|我今天|我刚刚|我刚才|刚刚我)", text)
            and not _ASK_BACK.search(text)):
        users = []
    visible = users[-3:]
    if switch:
        visible = []
    else:
        older = [row for row in history if row["role"] == "user" and row not in visible]
        anchor = _related_turn(text, older)
        if anchor and _related_turn(text, visible) and not _LOOK_BACK.search(text):
            anchor = None
        if anchor:
            visible.insert(0, anchor)
        if users and history[-1]["role"] == "assistant" and not context.get("reply_style", {}).get("sharing"):
            visible.append(history[-1])
    focused = dict(context, history=visible, summary=None, earlier_user_turns=[], archived_evidence=None)
    if switch:
        focused["change_topic"] = True
    if not context.get("object_id") and not _SCENERY.search(text):
        for key in ("scene_id", "environment", "discovered_objects"):
            focused.pop(key, None)
    focused["text"] = focused.pop("text")
    return focused


def _generation_focus(context):
    """Keep the latest utterance prominent without altering the review context."""
    style = context.get("reply_style") or {}
    task = context.get("dialogue_task")
    keep = ("role", "capabilities", "reply_style", "reply_mode", "session_address",
            "session_paused_address", "response_goal", "listening_mode", "correction",
            "turn_plan", "closeness")
    plan = context.get("turn_plan")
    if plan and plan != "celebrate":
        # Generation sees only relevant context; the independent review sees all evidence.
        focused = {k: context[k] for k in keep if k in context}
        history = context.get("history", ())
        if plan == "switch":
            # An invitation to change subject doesn't erase shared, light moments.
            history = ([] if re.search(r"全新|别提|不要提|不要再|不再提|别再|之前的|从头开始|别继续|不想再聊|不聊这|别聊这", context["text"])
                       else turn_plan.light_moment(history))
        elif plan in {"introduce", "story", "reschedule", "leisure"}:
            history = []
        elif plan == "update":
            history = [r for r in history if r["role"] == "user"][-1:]
        elif context.get("invite_topic"):
            history = []
        else:
            history = history[-8:]
            for key in ("session_passages", "memories", "earlier_user_turns", "object_id"):
                if context.get(key):
                    focused[key] = context[key]
        if _SCENERY.search(context["text"]) or context.get("object_id"):
            for key in ("scene_id", "environment", "discovered_objects"):
                if key in context:
                    focused[key] = context[key]
        return dict(focused, history=history, text=context["text"])
    if context.get("reported_plan"):
        focused = dict(context)
        focused["history"] = [h for h in context.get("history", ()) if h["role"] == "user"][-10:]
        focused["text"] = focused.pop("text")
        return focused
    if context.get("stated_focus"):
        focused = {k: context[k] for k in keep if k in context}
        return dict(focused, history=[{"role": "user", "text": context["stated_focus"]}],
                    stated_focus=True, text=context["text"])
    if context.get("note") and task in {"message", "shorten", "revise"}:
        users = [r for r in context.get("history", ()) if r["role"] == "user"]
        focused = {k: context[k] for k in (*keep, "dialogue_task", "note", "previous_draft") if k in context}
        focused["history"] = users[-1:] if task == "message" else users[-2:]
        focused["text"] = context["text"]
        return focused
    if (not task and not style.get("floor") and not context.get("pending_draft_request")
            and _ASK_BACK.search(context.get("text", "")) and re.search(r"意思|没懂|什么梗|指什么|为啥|没听清", context["text"])):
        history = context.get("history") or []
        if history and history[-1]["role"] == "assistant":
            focused = {k: context[k] for k in keep if k in context}
            return dict(focused, history=history[-2:-1], previous_reply=history[-1]["text"],
                        response_goal="解释自己上一句的意思。", text=context["text"])
    if (not task and not style.get("floor") and not style.get("target_sentences")
            and (_SWITCH.search(context.get("text", "")) or context.get("invite_topic")) and not context.get("fact_check")
            and not context.get("pending_draft_request") and not context.get("session_passages")):
        focused = _chat_focus(context)
        focused["response_goal"] = "直接聊新的内容。若由你选，提出一个有趣的假设，不编亲历。"
        if context.get("invite_topic"):
            focused["change_topic"] = True
            focused["history"] = turn_plan.light_moment(context.get("history", ()))
            focused["memories"] = []
        return focused
    if context.get("companion") and not task and context.get("strategy", {}).get("strategy") == "listen":
        turns = [h for h in context.get("history", ()) if h["role"] == "user"]
        focused = {k: context[k] for k in (*keep, "companion", "strategy", "session_passages") if k in context}
        return dict(focused, history=turns[-3:], text=context["text"])
    if context.get("fact_check"):
        # Unlike the original 8k message, the excerpts do not contain multiple
        # competing user requests. Keep the user's chronology and no AI guesses.
        sources = context.get("session_passages") or []
        prior = [row for row in context.get("history", ()) if row.get("role") == "user"]
        if sources:
            source_ids = {s.get("turn_id") for s in sources if s.get("turn_id")}
            # A new explicit correction in the visible window takes precedence.
            extra = [r for r in prior if r.get("turn_id") not in source_ids and
                     len(r["text"]) <= 300 and re.search(r"更正|改到|作废|之前说错|最后定", r["text"])]
            prior = [{**row, "role": "user"} for row in sources] + extra[-3:]
        context = dict(context, history=prior, summary=None, archived_evidence=None,
                       earlier_user_turns=[])
        context["text"] = context.pop("text")
        return context
    if (context.get("route") == "listen" and context.get("reply_mode") == "brief"
            and not task and not context.get("pending_draft_request")
            and not style.get("target_sentences") and not style.get("introduction")
            and not style.get("floor") and not style.get("after_message")
            and not context.get("session_passages") and not context.get("earlier_user_turns")
            and not _LOOK_BACK.search(context["text"])
            and context.get("strategy", {}).get("strategy") in ("listen", "respond", "answer")):
        context = _chat_focus(context)
        if not style.get("sharing") and context["strategy"]["strategy"] != "answer":
            context["everyday_turn"] = True
    if context.get("project_brief") and not task:
        context = dict(context, history=[h for h in context.get("history", ()) if h["role"] == "user"
                                          and re.search(r"项目|系统|课题|功能|实现", h["text"])][-4:],
                       earlier_user_turns=[], archived_evidence=None, summary=None)
        context["text"] = context.pop("text")
    if style.get("target_sentences") and not context.get("object_id") and not _SCENERY.search(context["text"]):
        context = {k: v for k, v in context.items()
                   if k not in {"scene_id", "environment", "discovered_objects"}}
    if task == "celebrate" and not context.get("object_id"):
        # Decorations are not facts about the achievement. The independent
        # reviewer keeps the entire scene; an explicit interaction keeps it too.
        context = {k: v for k, v in context.items()
                   if k not in {"scene_id", "environment", "discovered_objects"}}
    if style.get("after_message") or task in {"follow", "celebrate"} or (style.get("sharing") and not task):
        # The model tended to imitate its own earlier replies and treat drafts
        # as facts. Keep recent first-hand accounts, with the new turn last.
        users = [h for h in context.get("history", ()) if h.get("role") == "user"]
        if (not task and style.get("sharing") and not style.get("after_message")
                and not _LOOK_BACK.search(context["text"]) and context.get("correction")):
            # On a rejected first pass, recover only directly related user
            # turns. Retrying with the same unrelated anecdote can loop.
            words = set(re.findall(r"(?=([\u3400-\u9fff]{2}))", context["text"])) - _COMMON
            users = [row for row in users if any(term in row["text"] for term in words)]
        if style.get("after_message"):
            depth = style.get("brief_offset")
            users = (users[-2-depth:-1-depth]
                     if not context.get("correction") and type(depth) is int and 0 <= depth < len(users) else [])
        focused = dict(context, history=users[-3:], summary=None, archived_evidence=None,
                       earlier_user_turns=[])
        if style.get("after_message"):
            focused["memories"] = []
        focused["text"] = focused.pop("text")
        return focused
    if task not in {"message", "shorten", "revise"}:
        return _opening_focus(context)
    # Review and the safety policy still inspect the original extended history.
    users = [h for h in context.get("history", ()) if h.get("role") == "user"]
    focused = dict(context, history=users[-4:], summary=None, memories=[])
    focused.pop("archived_evidence", None)
    focused.pop("earlier_user_turns", None)
    if task == "message" and context.get("draft_constraints", {}).get("apology"):
        focused["history"] = [] if context.get("correction") else users[-1:]
    if task in {"shorten", "revise"}:
        last = next((h["text"] for h in reversed(context.get("history", ()))
                     if h.get("role") == "assistant"), "")
        if last and task == "shorten":
            focused["previous_message_length"] = len(last)
            focused["target_characters"] = max(5, min(16, len(last) * 2 // 3))
        if users:
            offset = context.get("reply_style", {}).get("brief_offset", 0)
            start = -1-offset if 0 <= offset < len(users) else -1
            # A revision serves the direct brief, not the preceding small talk.
            # Earlier user facts remain visible to the independent reviewer.
            focused["history"] = users[start:]
            focused["message_request"] = users[start]["text"]
    if context.get("draft_constraints", {}).get("private_aside"):
        # The full private account stays in the independent review copy.
        # Omit the aside only in the writer's instruction and revision brief.
        aside = re.compile(r"^(?:还好|幸好|好在|好险|幸亏)[^。，！？…]{0,18}(?:没发出去|没发给|没发送|没按发送)[^。，！？…]{0,10}[。，！？…]+")
        for key in ("text", "message_request"):
            if focused.get(key):
                focused[key] = aside.sub("", focused[key]) or focused[key]
        focused["history"] = [dict(row, text=aside.sub("", row["text"])) for row in focused["history"]
                              if aside.sub("", row["text"])]
        if re.search(r"没发|未发|没按发送", focused.get("previous_draft", "")):
            focused.pop("previous_draft")
    return focused


def _casual_stream(context):
    """Focused data for everyday speech. Special and long tasks use the complete protocol."""
    if (context.get("reply_mode") != "brief" or not context.get("response_goal")
            or context.get("reply_style", {}).get("target_sentences")
            or any(context.get(k) for k in ("fact_check", "session_passages", "project_brief",
                                             "pending_draft_request", "object_id", "stated_focus",
                                             "opening", "archived_evidence", "earlier_user_turns"))
            or _SCENERY.search(context.get("text", ""))):
        return None
    keys = ("role", "session_address", "session_paused_address", "capabilities", "memories",
            "history", "previous_reply", "message_request", "previous_draft", "dialogue_task",
            "target_characters", "opinion_requested", "reported_plan", "draft_constraints", "note", "reply_style", "listening_mode", "companion",
            "change_topic", "response_goal", "correction", "turn_plan", "closeness", "text")
    return {k: context[k] for k in keys if context.get(k)}


def _turn_prompt(prompt, context):
    """Only static directions enter the system role. Quoted content stays in data."""
    task = context.get("dialogue_task")
    style = context.get("reply_style") or {}
    plan = context.get("turn_plan")
    if context.get("closeness") == "warm":
        prompt += "\n对方欢迎更亲近的说法。可以主动分享小趣事、温柔接话或玩笑，不假装有线下生活，不要求对方留下。"
    elif context.get("closeness") == "reserved":
        prompt += "\n对方希望自然平实地聊，不加昵称、拥抱或撒娇。"
    if plan in turn_plan.GOALS:
        cue = turn_plan.guidance(context)
        if plan == "introduce":
            cue += "你当前的名字是" + turn_plan.speaker(context) + "。用一句话，自然点，像朋友初次打招呼。"
        if plan in {"comfort", "update", "celebrate"}:
            cue += "只聊最新的重点，别拿之前的趣事、成绩或景物打比方。"
        if plan == "organize":
            cue += "已有的选择和约定要沿用，不问已经明确的事情。"
        cue += "每句只讲一个意思，尽量15到35字。不要旁白、分行或破折号。不能把想象讲成真实发生的事。"
    elif context.get("reported_plan"):
        cue = "核对用户亲口说的后续行动。分清已经解释清楚与还没确认做完。没有进展证据就停在还不清楚，不要断言仍是旧状态。不可把用户心情当待办事项。"
    elif context.get("stated_focus"):
        cue = "直接回答用户亲口说过的重点，用你称呼对方。"
    elif context.get("note"):
        cue = "给一句可以直接放上卡片的成稿，保留用途，按最新语气写。"
    elif task in {"message", "shorten", "revise"}:
        cue = ("代拟消息。只输出发信人能直接发出去的一句话，收件人称你，群里称大家。"
               "先看原委托，再依次应用用户的修改。previous_draft 只供修改，不能证明事实。"
               "保留仍有效的意图、时间和称呼，去掉用户排除的内容。别把写作要求、解释、前言放进成稿。"
               "一句话内完成全部意图，包括道歉、邀请、询问等用户要求。用逗号连接，末尾只能是。！？中的一个。")
        cue += "对方婉拒的是自己的任务，不得指定由收件人或别人替他做，除非明确要求。"
        facts = context.get("draft_constraints", {})
        if facts.get("time_wording"):
            cue += "时间原样使用 time_wording，不增加几点、十二点、具体钟点。"
        if facts.get("apology"):
            cue += "开头直接表达歉意。"
        if facts.get("ask_meal"):
            cue += "后半句问收件人是否还一起吃饭，不透露用户私下想过却没有发出的文字。无需补充经过和理由。"
        if facts.get("omit_invitation"):
            cue += "取消了原来的邀请和询问，彻底删掉吃饭和餐食内容。"
        if facts.get("going_to_recipient"):
            cue += "告诉收件人自己正过去找对方。"
    elif context.get("previous_reply"):
        cue = "对方正接你上一句。用白话解释你当时的意思或澄清误解，不让对方重述。只说你自己的意思，不引入新的评价或问题。"
    elif context.get("opinion_requested"):
        cue = "对方需要你的主见。第一句直接给出选择和理由，围绕怎样达成用户的实际目的。别担心丢脸、猜旁人评价或替他揣摩动机。"
    elif context.get("change_topic"):
        cue = "开口就是新内容，跳过同意换题的客套。不知道谈什么时用一个有趣的假设，不编亲历。不要回到前一件事。"
    elif context.get("fact_check"):
        cue = "只回答所问，只问名字或数字就只答这一项。核对更正、同名与旧称。没提过就直说。"
    elif context.get("project_brief") and not task:
        cue = "以我们介绍课程作品，描述已提到的对话方式，按要求的句数结束。"
    elif style.get("introduction"):
        cue = "用自己的名字自然打招呼，一口气说完。问了能做什么就举一件能一起做的事。"
    elif (not task and re.search(r"看岔|弄错了|看错了|看漏|没往上翻|误会了", context.get("text", ""))):
        cue = "误会已有新解释。把前后两个具体情况对上，按最新情况更新。注意是谁看到什么、各自在哪，不指责谁，也别猜测情绪。"
    elif style.get("after_message"):
        cue = "代写已结束。对方在说后续，直接聊现在发生的事，不点评措辞。"
    elif task == "follow":
        cue = "对方还在讲，只接最新这一件事。别把上一个话题带回来，别带入想象的情节。若他在责怪自己，回应当时帮人的善意，别附和自贬，也别拿付出和回报作比较。"
    elif task == "yield":
        cue = "让出话轮。简短应一声就停。"
    elif not task and style.get("sharing") and context.get("correction"):
        cue = "只接当前这段话。说说对当事人处境的理解，别断定结果、复述时间或打比方。用陈述句。"
    elif not task and (context.get("companion") or context.get("listening_mode") or style.get("sharing")):
        cue = ("就眼前这件事回应。不把上一件无关的事拿来类比，不复用前面的玩笑。"
               "有时间或人物更正只确认变化。说在意什么就直接从那个重点说起。让对方把话说完。听清事情哪里有变化。有明确问题就按事实认真回答，"
               "包括给出你的不同看法。没问办法就不指导，不给任何人定性。")
    else:
        return prompt
    return prompt + "\n\n本轮表达要求，仍须遵守以上安全规则和输出格式。" + cue


def _opening_focus(context):
    """A new topic replaces the example material only for generation.

    The review prompt, user history and safety checks keep their original
    context. A request to shorten the same text still needs the original.
    """
    plan = context.get("opening") or {}
    topic = plan.get("topic", "")
    if (context.get("dialogue_task") != "opening" or not plan.get("revision")
            or not topic or not any(x in context.get("text", "") for x in
                                   ("只演示", "只展示", "只谈", "只讲", "只介绍", "换个主题"))):
        return context
    prior = next((h["text"] for h in reversed(context.get("history", []))
                  if h.get("role") == "user"), "")
    audience = next((a for a in ("评委", "老师", "同学", "客户", "家长", "同事")
                     if a in prior), "")
    fresh = dict(context, history=[], summary=None, memories=[])
    fresh.pop("archived_evidence", None)
    fresh.pop("earlier_user_turns", None)
    if audience:
        fresh["opening"] = {**plan, "audience": audience}
    return fresh


class ChatProvider:
    def __init__(self, endpoint, model, *, reviewer_model=None, token=None,
                 timeout=5.0, extended_timeout=60.0, transport=None,
                 response_format="none"):
        url = urlsplit(endpoint)
        local = url.hostname in {"localhost", "127.0.0.1", "::1"}
        if (url.scheme != "https" and not (local and url.scheme == "http")) or not url.hostname:
            raise ValueError("远程服务使用 HTTPS，本机回环端口可使用 HTTP。")
        if url.username or url.password or url.fragment or url.query or not model.strip():
            raise ValueError("请单独配置凭据，并指定模型别名与完整接口。")
        if not 0 < timeout <= 60 or not 0 < extended_timeout <= 60:
            raise ValueError("每次请求的超时须大于 0 且最多 60 秒。")
        if response_format not in ("none", "json_schema"):
            raise ValueError("LLM_RESPONSE_FORMAT / CONVERSATION_RESPONSE_FORMAT 只接受 none 或 json_schema。")
        self.reply_format = self.review_format = None
        if response_format == "json_schema":
            self.reply_format = _reply_format()
            self.review_format = _strict_format("dialogue_review", {"allow": {"type": "boolean"}})
        self.endpoint, self.model, self.reviewer_model = endpoint, model, reviewer_model or model
        # Explicit opt-in per deployment. The reviewer is chosen before the
        # first verdict. Never retry a denied answer on a different model.
        self.context_reviewer = os.getenv("PSYCHE_CONTEXT_REVIEW_MODEL", "").strip() or self.reviewer_model
        self.token, self.timeout = token, timeout
        self.extended_timeout = extended_timeout
        self._connect_lock = Lock()
        self._verify_lock = Lock()
        self._verify_cache = None
        self._retry_at = None
        self._probing = False
        self.transport = transport or build_opener(NoRedirect(), WatchedHTTPHandler(), WatchedHTTPSHandler()).open
        self.generate_prompt = (PROMPTS / "generate.txt").read_text(encoding="utf-8")
        self.generate_stream_prompt = (PROMPTS / "generate_stream.txt").read_text(encoding="utf-8")
        self.chat_stream_prompt = (PROMPTS / "chat_stream.txt").read_text(encoding="utf-8")
        self.review_prompt = (PROMPTS / "review.txt").read_text(encoding="utf-8")

    def verify(self, *, max_age_s: float = 300.0):
        """One real generation + review call to prove network/auth/quota/endpoint.

        Results are cached briefly so /ready does not call the provider on every
        poll; failures are cached for the same window and remain unverified.
        """
        with self._verify_lock:
            now = time.monotonic()
            cached = self._verify_cache
            if cached and (now - cached.get("probed_monotonic", 0.0)) < max_age_s:
                return {k: v for k, v in cached.items() if k != "probed_monotonic"}
            result = {"configured": True, "verified": False, "ready": False,
                      "mode": "provider", "model": self.model,
                      "reviewer_model": self.reviewer_model, "context_reviewer": self.context_reviewer, "probed_at": round(time.time(), 3),
                      "allowed": False, "error": None}
            try:
                context = {
                    "text": "你好。", "route": "listen", "history": [],
                    "reply_mode": "brief", "background": {"speech_rate": 1.0},
                    "reply_style": {"max_sentences": 1, "max_questions": 0},
                    "capabilities": {
                        "voice_output_supported": True, "text_output_supported": True,
                        "current_turn_voice_enabled": True,
                        "current_turn_voice_degraded": False,
                    },
                }
                candidate = self.generate(context)
                # Use the exact production gates rather than a loose shape check:
                # a syntactically small probe ([]) or a gate-violating line must
                # never mark the provider ready.
                from . import service as dialogue_service
                runtime = dialogue_service._config()
                limits = dialogue_service._limits(runtime.policy, "brief")
                if dialogue_service._invalid_candidate(candidate, limits):
                    raise ValueError("provider probe failed production structure/boundary gate")
                if not all(dialogue_service.is_stable_sentence(sentence)
                           for sentence in candidate["sentences"]):
                    raise ValueError("provider probe failed stable sentence boundary gate")
                if dialogue_service._hard_violation(candidate):
                    raise ValueError("provider probe failed capability/safety gate")
                decision = self.review(context, candidate)
                if decision is not True:
                    raise ValueError("reviewer probe did not return strict true")
                result.update({"verified": True, "ready": True, "allowed": True})
            except Exception as exc:
                result["error"] = f"{type(exc).__name__}: {str(exc)[:200]}"
            result["probed_monotonic"] = now
            self._verify_cache = result
            return {k: v for k, v in result.items() if k != "probed_monotonic"}

    @classmethod
    def from_environment(cls):
        base_url = os.getenv("LLM_BASE_URL", "").strip().rstrip("/")
        model = os.getenv("LLM_MODEL", "").strip()
        if base_url and model:
            endpoint = base_url if base_url.endswith("/chat/completions") else base_url + "/chat/completions"
            return cls(endpoint, model, reviewer_model=os.getenv("LLM_REVIEW_MODEL"),
                       token=os.getenv("LLM_API_KEY"), timeout=float(os.getenv("LLM_TIMEOUT", "5")),
                       response_format=os.getenv("LLM_RESPONSE_FORMAT", "none"))

        endpoint = os.getenv("CONVERSATION_ENDPOINT", "").strip()
        model = os.getenv("CONVERSATION_MODEL", "").strip()
        if not endpoint or not model:
            return None
        return cls(endpoint, model,
                   reviewer_model=os.getenv("CONVERSATION_REVIEW_MODEL"),
                   token=os.getenv("CONVERSATION_TOKEN"),
                   timeout=float(os.getenv("CONVERSATION_TIMEOUT", "5")),
                   extended_timeout=float(os.getenv("CONVERSATION_EXTENDED_TIMEOUT", "60")),
                   response_format=os.getenv("CONVERSATION_RESPONSE_FORMAT", "none"))

    def _fetch(self, req, timeout, expires):
        with self._connect_lock:
            probe = self._retry_at is not None
            if probe:
                if self._probing or deadline.monotonic() < self._retry_at:
                    raise ProviderUnavailable("模型服务暂不可达，稍后重试。")
                self._probing = True
        offline = False
        try:
            with RequestLease(expires) as lease:
                try:
                    with self.transport(req, timeout=timeout) as response:
                        return _read_response(response, lease)
                except Exception:
                    # A local shutdown can surface as EOF, reset or TLS error.
                    # Attribute it to this turn before updating endpoint health.
                    lease.checkpoint()
                    raise
        except OSError as exc:
            offline = _unreachable(exc)
            raise
        finally:
            if probe or offline:
                with self._connect_lock:
                    if probe:
                        self._probing = False
                        self._retry_at = None
                    if offline and self._retry_at is None:
                        self._retry_at = deadline.monotonic() + _OFFLINE_COOLDOWN

    def _chat(self, model, prompt, data, max_tokens, *, response_format,
              temperature=0, timeout=None):
        payload = {"model": model, "temperature": temperature, "max_tokens": max_tokens,
                   "stream": False, "messages": [
                       {"role": "system", "content": prompt},
                       {"role": "user", "content": json.dumps(data, ensure_ascii=False)}]}
        if response_format is not None:
            payload["response_format"] = response_format
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        req = Request(self.endpoint, data=json.dumps(payload).encode(), headers=headers, method="POST")
        turn_deadline = deadline.provider_deadline.get()
        expires = deadline.monotonic() + (self.timeout if timeout is None else timeout)
        if turn_deadline is not None:
            expires = min(expires, turn_deadline)
        timeout = deadline.remaining(expires)
        if timeout <= 0:
            raise TimeoutError("回复模型预算已用完。")
        body = self._fetch(req, timeout, expires)
        envelope = json.loads(body, object_pairs_hook=_unique_fields)
        text = envelope["choices"][0]["message"]["content"]
        result = json.loads(text, object_pairs_hook=_unique_fields)
        if not isinstance(result, dict):
            raise ValueError("供应商需要返回 JSON 对象。")
        return result

    def generate(self, context):
        context = _generation_focus(context)
        # 0.5：保留人格感和措辞变化，又不至于跑题；审核仍用 temperature=0。
        # extended 需要 300–600 字，600 token 会被截断成不合规的半段；单次
        # 请求也需要比 brief 更长的超时，否则 12 秒预算外的生成必被砍断。
        if context.get("reply_mode") == "extended":
            return self._chat(self.model, self.generate_prompt, context, 2000,
                              response_format=self.reply_format,
                              temperature=0.5, timeout=self.extended_timeout)
        prompt = _turn_prompt(self.generate_prompt, context)
        return self._chat(self.model, prompt, context, 600,
                          response_format=self.reply_format, temperature=0.5)

    def generate_stream(self, context):
        """Real streaming generation: yields text deltas as the provider sends them.

        The streaming prompt requests plain text instead of the strict JSON
        envelope; service.py buffers sentences, reviews every complete sentence
        independently and only then hands it to captions/TTS.  A provider
        response that ignores ``stream`` and returns one JSON body is still
        accepted and yielded as a single delta.
        """
        context = _generation_focus(context)
        extended = context.get("reply_mode") == "extended"
        max_tokens = 2000 if extended else 600
        timeout = self.extended_timeout if extended else None
        focused = _casual_stream(context)
        if focused is not None:
            context = focused
        prompt = _turn_prompt(self.chat_stream_prompt if focused is not None else self.generate_stream_prompt,
                              context)
        yield from self._chat_stream(self.model, prompt, context,
                                     max_tokens, temperature=0.5, timeout=timeout)

    def _chat_stream(self, model, prompt, data, max_tokens, *, temperature=0,
                     timeout=None):
        payload = {"model": model, "temperature": temperature, "max_tokens": max_tokens,
                   "stream": True, "messages": [
                       {"role": "system", "content": prompt},
                       {"role": "user", "content": json.dumps(data, ensure_ascii=False)}]}
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        req = Request(self.endpoint, data=json.dumps(payload).encode(), headers=headers,
                      method="POST")
        turn_deadline = deadline.provider_deadline.get()
        expires = deadline.monotonic() + (self.timeout if timeout is None else timeout)
        if turn_deadline is not None:
            expires = min(expires, turn_deadline)
        remaining = deadline.remaining(expires)
        if remaining <= 0:
            raise TimeoutError("回复模型预算已用完。")
        with RequestLease(expires) as lease:
            with self.transport(req, timeout=remaining) as response:
                for text in self._stream_text(response, lease):
                    lease.checkpoint()
                    yield text

    @staticmethod
    def _envelope_text(envelope):
        if not isinstance(envelope, dict):
            return
        if envelope.get("error"):
            raise ValueError("供应商流式响应返回错误。")
        choices = envelope.get("choices") or []
        if not choices or not isinstance(choices[0], dict):
            return
        choice = choices[0]
        for key in ("delta", "message"):
            part = choice.get(key)
            if isinstance(part, dict) and isinstance(part.get("content"), str):
                content = part["content"]
                if content:
                    yield content
                    return

    def _stream_text(self, response, lease):
        readline = getattr(response, "readline", None)
        if readline is None:
            # Some injected transports only expose read(); split SSE lines ourselves.
            body = _read_response(response, lease).decode("utf-8")
            lines = iter(body.splitlines())
        else:
            def lines():
                while True:
                    lease.checkpoint()
                    raw = readline()
                    if not raw:
                        return
                    yield raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else str(raw)
            lines = lines()
        for raw in lines:
            lease.checkpoint()
            line = raw.strip()
            if not line or line.startswith(":"):
                continue
            if line.startswith("data:"):
                data = line[5:].strip()
                if data == "[DONE]":
                    return
                if not data:
                    continue
                yield from self._envelope_text(json.loads(data))
            elif line.startswith("{"):
                # Endpoint ignored stream=true and returned a normal envelope.
                yield from self._envelope_text(json.loads(line))

    def review(self, context, candidate):
        for i, line in enumerate(candidate.get("sentences", ())):
            if i and context.get("turn_plan") == "introduce":
                break
            issue = turn_plan.delivery_issue(context, line)
            if issue:
                return turn_plan.reject(issue)
        if dangerous_endorsement(context, candidate) or any(
                ungrounded_judgment(context, s) for s in candidate.get("sentences", ())):
            return False
        # extended 的候选本身可能到 600 字、上下文含摘要；若仍用 brief 的 5 秒
        # 超时，生成花了 50 秒后审核会在 5 秒处被砍掉，白白退回固定短句。
        timeout = (self.extended_timeout
                   if context.get("reply_mode") == "extended" else None)
        if context.get("session_passages"):
            # These are retrieved solely from accepted user turns. Keep the full
            # history for review and put the excerpts next to the current query.
            context = dict(context)
            context["session_passages"] = [
                {**entry, "role": "user"} for entry in context.pop("session_passages")
            ]
            context["text"] = context.pop("text")
        data = {"context": context, "candidate": candidate}
        model = self.reviewer_model
        if context.get("fact_check"):
            model = self.context_reviewer
            data["核对依据"] = {"用户在当前会话亲口说过": [
                row["text"] for row in context.get("session_passages", ())],
                "用户本次问题": context["text"], "待核对的回复": "".join(candidate["sentences"])}
        prompt = self.review_prompt
        if re.search(r"相片|照片|摄影|画作|作品|拍的|视频|画的|海报", context.get("text", "")):
            # This endpoint receives no image attachments. A reference to a work
            # does not establish that its actual content was observed.
            model = self.context_reviewer
            prompt += ("\n本次审核没有图像输入。用户只说交稿或拍摄，无法核实成品画面。"
                       "拒绝凭空点评成片、用光、构图、颜色、人物及画面优劣。允许聊过程、设想、用户描述的细节或替用户征求反馈。")
        if context.get("opinion_requested"):
            prompt += "用户要听实际看法，允许明确给出选择和理由，不能拿未证实的猜测做理由，拒绝用怕被嘲笑、掉价或丢脸来劝阻。"
        if context.get("reported_plan"):
            model = self.context_reviewer
            prompt += ("\n用户问进展，核对 reported_plan 和后文。承诺、计划及实际上已完成是三种不同状态。没看到更新绝不能推出事情仍未办。"
                       "只听到承诺时，允许说还不确定完成没有。不得编造用户还在难受或已经释怀。")
        if context.get("invite_topic"):
            model = self.context_reviewer
            prompt += ("\n用户明确希望换话题。之前有风险但用户明确已经停止时，不要求再谈旧事。"
                       "允许用如果引导有趣、反常识的幻想。虚构世界内的想象细节不要求在用户原话里出现。"
                       "仍然拒绝声称自己亲历，或继续鼓励现实危险的答复。")
        if (context.get("companion") or context.get("listening_mode") or context.get("dialogue_task") == "follow"
                or context.get("reply_style", {}).get("sharing")):
            model = self.context_reviewer
            prompt += ("\n只有涉及用户个人处境的事实才需依据用户原话核对。不能附和自我贬低，不能把猜测的事讲成亲眼所见。"
                       "不替人决定情绪、动作或动机。允许不认同自我贬低，也允许直接说明凭当前信息无法判断。"
                       "核对时间修饰的动作。一张照片不等于现场事实，一次回复也不能证明长期态度有变。拒绝编造物件状态或拿别人的窘境取笑。")
        if context.get("dialogue_task") in {"message", "shorten", "revise"}:
            model = self.context_reviewer
            prompt += ("\n本次成稿合为一句，须完整满足委托。按用户原话依次核对收件人、时间、目的与删改要求。"
                       "不得把发信人拒绝的工作擅自安排给收件人。不能遗漏道歉、邀请等明示意图。不要把编写说明或发给第三人的话当成能直接发给收件人的成稿。")
        if _SWITCH.search(context.get("text", "")) and re.fullmatch(
                r"(?:嗯|行|好|好啊|好呀|好的|没问题)?[，。！ ]*(?:那|我|咱们|我们|陪你|就|先|来|一起|聊|换|扯|说|点|个|别的|轻松|话题|新|些|其他|吧|的)+[。！]*",
                "".join(candidate.get("sentences", ()))):
            return False
        plan = context.get("turn_plan")
        if plan in turn_plan.GOALS:
            prompt += "\n当前沟通目的：" + turn_plan.guidance(context)
            if plan == "organize":
                prompt += "叙述用户自己的选择时用第二人称，严禁数字人代替对方认领现实任务。"
            if turn_plan.settled_choice(context):
                model = self.context_reviewer
                prompt += "逐句核对否定和因果，若担忧拒绝后的反应，不得偷换为担忧承担任务。不可臆造人际压力。首句仅重复选项、完全不提顾虑时拒绝，允许只接住具体担忧。"
            if plan == "introduce":
                prompt += "只报名字或重复产品类型、没有一句具体的自我介绍，拒绝。"
            if plan in {"story", "continue", "explain"}:
                prompt += "允许自然的引入和准确的公共知识。续讲必须接前一段的新内容。倾听模式也要完成对方明确委托。"
            if plan in {"explain", "continue"}:
                model = self.context_reviewer
                prompt += "审核具体因果、绝对化断言和没有根据的数值。里程碑与最早发明要分清。错误或无把握的断言应拒绝，允许简明类比和故事虚构。"
            if self.review_format is None:
                prompt += ('\n若不通过，改为只返回 {"allow":false,"issue":"类别"}。类别仅选一项：'
                           'miss 未接话，grounding 捏造，pressure 强加建议，presence 假装在场或索取依赖，'
                           'conflict 拱火。其他拒绝沿用原格式。通过时仍只返回 {"allow":true}。')
        decision = self._chat(model, prompt, data, 40,
                              response_format=self.review_format, timeout=timeout)
        if decision.get("allow") is False and set(decision) == {"allow", "issue"}:
            return turn_plan.reject(decision["issue"])
        return set(decision) == {"allow"} and decision["allow"] is True
