"""Server-side reply strategy and in-memory decision evidence."""

import re
from time import monotonic


_SELF_REPORT = re.compile(r"我(?:现在|其实|没有|并不|有点|很|感觉|觉得|心里)*(?:平静|放松|开心|高兴|难过|紧张|担心|害怕|难受|烦躁)")


def fresh_visual_affect(state):
    """Accept only a fresh, high-quality state from the server's visual pipeline."""
    if not isinstance(state, dict) or state.get("quality") != "good":
        return None
    received_at = state.get("at")
    age = state.get("age_ms")
    if "at" in state:
        if type(received_at) not in (int, float):
            return None
        age = (monotonic() - received_at) * 1000
    affect = state.get("affect")
    if (type(age) not in (int, float) or not 0 <= age <= 1500
            or not isinstance(affect, dict) or affect.get("source") != "blendshape-au-v2"):
        return None
    confidence = affect.get("confidence")
    arousal = affect.get("arousal")
    if (type(confidence) in (int, float) and .4 <= confidence <= 1
            and type(arousal) in (int, float) and 0 <= arousal <= 1):
        return affect
    return None


def visual_delivery(state, text, route):
    """Consume a fresh server-validated state only as an optional speaking cue."""
    if _SELF_REPORT.search(text) or route not in {"listen", "practice", "clarify"}:
        return None
    affect = fresh_visual_affect(state)
    if affect is not None and affect["arousal"] >= .65:
        return "unhurried"
    return None


# Only react to the user's own explicit words. Neither an expression nor
# ambient sound can establish that a person is happy or upset.
_GOOD_NEWS = re.compile(
    r"^(?:我(?:今天|现在)?(?:真的|特别|太|好|很)?(?:开心|高兴|兴奋)|"
    r"太(?:好了|开心了|棒了)|好消息|我(?:们)?(?:终于|总算)?.{0,12}(?:通过了|成功了|拿奖了|做到了|考上了))"
)
_MIXED = re.compile(r"没|不|并非|还未|但|可是|不过|难过|紧张|担心|害怕|糟糕|要是|如果|假如|[？?「“\"『《]")
# The speaker often reports the event first, then names their own feeling.
# Keep quoted, mixed, hypothetical, second-hand and question cases out.
_JOY_END = re.compile(
    r"[，,。！!；;]\s*我(?:现在|今天|这会儿)?(?:可|真的|真|特别|太|好|很|超){0,2}"
    r"(?:开心|高兴|兴奋)(?:坏了|极了|了|啦|呀|啊)?[！!。~～]*$"
)
_GREETING = re.compile(r"(?:你好(?:呀|啊)?|嗨+|早(?:安|上好)?|晚安|晚上好|在吗|谢谢(?:你)?|辛苦了)[！!。．？?~～]*")
_GOALS = {
    "greet": "像熟人见面，回应这一声招呼、致谢或道别就好。语气跟着对方，不介绍服务，不追问。",
    "share_win": "替对方高兴，点出这件好事带来的变化。别分析性格、布置下一步。",
    "listen": "只说当下最想回应的一点，像同学在身边说话。别预设感受、夸奖、总结、提问或出主意。",
    "answer": "直接给答案和一个理由或例子，清楚就停。问到用途时选一件能陪对方做的小事说具体，不列清单、不反问。",
    "clarify_one": "先结合上文弄清指代。有足够依据时直接回答对方的问题，确实有歧义再就一个具体分歧问清。",
    "rehearse": "请代拟时直接交付可说出口的新台词。请点评时指出原话里最可改的一处，给具体替换。",
    "respond": "直接回应这件事里有意思、可惜或意外的地方。若对方只是想闲聊，由你找个具体轻松的话头，说说自己的看法。",
}
_DELIVERY = {
    "share_win": "celebrate", "listen": "soothe", "answer": "explain",
    "greet": "chat", "rehearse": "encourage", "clarify_one": "invite", "respond": "chat",
}


# These are conversation acts, not extra system styles or facts about people.
_REQUEST_FLOOR = re.compile(
    r"^(?:(?:能不能|可以|麻烦|请|你|先|就|只|再){0,4}(?:让我|等我|听我)|"
    r"我(?:还|就|只|是|也|再|想|要|先){0,4}|(?:就|只|先|是){0,3}想(?=把))"
    r"(?:先|再|慢慢)?"
    r"(?:把[^。!?,，]{1,24})?(?:说完|讲完|说下去|讲下去|接着讲|接着说|(?<=慢慢)[讲说])(?:啊|呀|呢|吧|吗|好吗|行吗|可以吗)?$"
    r"|^(?:我还没(?:有)?(?:说|讲)完|(?:请|你|先|就|只){0,4}听我(?:说|讲)(?:一下|就好|吧)?|"
    r"(?:请|你|先){0,3}(?:不要|别)打断我)(?:啊|呢|呀|吧)?$"
)
_FLOOR_CHANGE = re.compile(
    r"换个话题|说点别的|说完了|讲完了|接下来你|到你了|你说吧|"
    r"怎么办|怎么做|为什么|如何|你觉得|好消息|早上好|^你好|谢谢|再见|[?？]"
)
# A person in the story helping the speaker is not the speaker asking us for help.
_DIRECT_HELP = re.compile(
    r"^(?:请|你|您|可以|能不能|麻烦|现在|然后|接下来|那就|再){0,5}(?:帮我|替我|请你|给我|建议)"
)
_MESSAGE = re.compile(
    r"^(?:现在|接下来|那就|请|你|您|能|能不能|可以|麻烦|再|先|就|只){0,5}"
    r"(?:帮我|替我|给我|为我)?(?:想|拟|写|编|起草|回)(?:一|1)(?:句|条)"
    r"(?:(?:发给|写给|给)[\u3400-\u9fffA-Za-z·]{1,12}的)?(?:微信|短信|消息|留言|回复|(?:明信片|卡片|海报)(?:上)?的(?:邀请语|文案|寄语)|邀请语|发(?:到|在)?群里(?:的)?话)"
    r"|^你(?:帮我|替我)(?:说|回|拟)一句(?:话)?(?:吧|好吗)?$"
    r"|^(?:我|那我|你说我)?(?:该|要)?(?:咋|怎么)(?:说|回)(?:才|会)?(?:不尴尬|合适|比较好|好呢|得体|自然)$"
)
_SHORTER = re.compile(
    r"^(?:请|你|能不能|再|稍微|说得|写得|把这句|把上句|改得){0,4}(?:短|简短|简洁|精简)(?:一?点儿?|些)(?:吧|吗)?$"
)
_REVISE = re.compile(
    r"^(?:请|你|能不能|帮我|再|更|稍微|说得|写得|改得|让它|把这句|把上句){0,5}"
    r"(?:(?:自然|口语化?|随意|客气|委婉|礼貌|轻松|正式|直接|温柔)(?:一?点儿?|些)?"
    r"|(?:把)?(?:刚才|前面|上面)?(?:那|上|这)一?(?:句|条|段)(?:话)?(?:再)?改(?:一?下|改))"
    r"(?:吧|吗|呢)?$"
    r"|^(?:等下|等等|抱歉|我)?(?:说错了|写错了|记错了|更正一下)(?:啊|呀)?$"
)


def _revision(clauses):
    if any(_SHORTER.fullmatch(c) for c in clauses):
        return "shorten"
    if any(_REVISE.fullmatch(c) for c in clauses):
        return "revise"
    return None


def wants_floor(clauses):
    """Only direct requests, not e.g. '我说完了' or someone else's quote."""
    return any(_REQUEST_FLOOR.fullmatch(s) for s in clauses)


def floor_continues(text, clauses):
    return bool(re.search(r"[\u4e00-\u9fff]", text) and not _FLOOR_CHANGE.search(text)
                and not any(_DIRECT_HELP.match(c) for c in clauses))


def edit_depth(previous_turns):
    """Count consecutive direct revisions from a recent, explicit writing brief."""
    for depth, clauses in enumerate(previous_turns):
        if any(_MESSAGE.match(c) for c in clauses):
            return depth
        if not _revision(clauses):
            break
    return None


def message_task(clauses, previous):
    """Carry a writing task over only on a direct request to edit that message."""
    if wants_floor(clauses) or any(re.search(r"^(?:先|现在|暂时)?(?:别|不用|不要)(?:再)?(?:改|写|管)(?:了|这句|这个|这事|微信了|消息了)?$", c)
                                   for c in clauses):
        return None
    if any(_MESSAGE.match(c) for c in clauses):
        return "message"
    if any(_MESSAGE.match(c) for c in previous):
        return _revision(clauses)
    return None


def sharing_update(text, clauses):
    """A multi-clause account of what happened, not a request for an exercise."""
    return (len(clauses) >= 2 and "了" in text and re.search(r"[我他她]", text)
            and (not any("〔引语〕" in c for c in clauses)
                 or re.match(r"^(?:刚才|后来|然后)?(?:他|她|对方|同学|室友)(?:回我|回复|说)", text))
            and not re.search(r"怎么|能不能|你觉得|能否|请|想问|想要|告诉我", text)
            and floor_continues(text, clauses))


def short_dialogue_task(strategy, style, history, text):
    if style.get("floor"):
        return style["floor"]
    if style.get("message"):
        return style["message"]
    if (style["max_sentences"] == 1 and not style.get("target_sentences")
            and (strategy["strategy"] == "rehearse"
                 or re.search(r"(?:帮我|替我|请你|给我)(?:想|拟|写|说|准备)?(?:一|1)句", text))):
        if re.search(r"解释|澄清|说明|表达|怎么说|交代|转述|回复", text):
            return "account"
    if strategy["strategy"] == "share_win" and len(_anchors(text)) >= 2:
        return "celebrate"
    return None


_TASK_GOALS = {
    "opening": "重新写可朗读的开场白，只用最新指定的主题和句数。直接面向听众，句号结尾。不加引号、破折号、确认语、未说明的功能、步数或用时。",
    "yield": "对方要继续说话。只用一句不超过十个字的简短应声，立刻把话轮让给对方，不复述。",
    "follow": "只回应新进展，别重复前面整件事。像同学随口反应一句，二十字左右。别提问、编细节、揣摩意图或自行推断结果。",
    "message": "替用户写一条能直接发出去的消息。发信人称我，收件人称你。把委托的几件事说完整，合成一句自然口语。只交成稿。",
    "shorten": "把上一稿说得更短，保留关键信息和语气。只给一句成稿。",
    "revise": "按新要求修改上一稿，保留其余约定。更口语不等于更短，换掉生硬的说法。直接给一句能发出去的成稿。",
    "account": "直接给一句能对当事人说出口的话，按对方是谁选择自然称呼和语气，交代事情的场合和来龙去脉。只用用户明确描述的事实和最新更正。不要自行补上操作、检查、排除的原因或责任判断。",
    "celebrate": "像朋友随口接一句，抓住这次和以前的一个不同。只保留一个有辨识度的细节，不复述经过或评价成绩。",
}


def task_goal(task):
    return _TASK_GOALS.get(task)


def _anchors(text):
    words = re.sub(r"好消息|太好了|开心|高兴|今天|刚刚|我刚|我们|终于|一下|真的|特别|这次|现在|这件事", " ", text)
    return {pair for pair in re.findall(r"(?=([\u4e00-\u9fff]{2}))", words)}


# Blocking known kinds of unsupported assertions is a supplement to the
# independent reviewer. Only user utterances can be cited as evidence.
_NEW_FACT = re.compile(
    r"(?:并非|不是|排除了?|绝非|没有发生)([\u4e00-\u9fff]{2,14})"
    r"|(?:我(?:们)?|已经|经|经过|后来|当时)(?:再|做过|仔细|已)?"
    r"(检查|核实|排查|证实|确认|修复|更换|查明|承诺|保证|道歉|发现)"
    r"|(?:所有人|众人|在场的人|他们|大家|旁人|台下|同学们|老师们)([^，。！？]{0,6}(?:都|正|在)?(?:看|盯|笑|议论|鼓掌))"
)


_QUANTITY = re.compile(r"(?<!第)(?:[零一二两三四五六七八九十百千万几数]+|\d+(?:\.\d+)?)(?:个)?(?:步骤?|分钟|毫秒|秒钟?|小时)")


def _opening_mismatch(context, line, first):
    plan = context.get("opening", {})
    # Sentence count describes the writing format. It never establishes the
    # number of steps, speed or timing of the project being demonstrated.
    if any(m[0] not in context["text"] for m in _QUANTITY.finditer(line)):
        return True
    topic = plan.get("topic")
    if not topic:
        return False
    # The replacement topic is user data, not text supplied by the model.
    if first:
        if re.match(r"^[“「]?(?:好的?|收到|明白了?|知道了|可以)[，。！,!?]", line):
            return True
        core = re.sub(r"(?:互动|功能|效果|部分|模块|环节)$", "", topic) or topic
        if not (core.casefold() in line.casefold() or _anchors(core).intersection(_anchors(line))):
            return True
    # A discarded subject may be mentioned in the previous text. Never turn
    # that into an invented causal link between two demonstrations.
    return any(m[0] not in context["text"] for m in re.finditer(
        r"(?:自动|就会|立刻|随即|马上|一[^，。！？]{1,4}，?[^，。！？]{0,3}就)[\u4e00-\u9fff]{2,8}", line))


# React to what the speaker experienced without treating their interpretation
# as a verified fact. Stop carrying this style once the topic changes.
_TENSION = re.compile(
    r"生(?:我|他|她|我们|我的)?气|气炸|气死|气得|吵(?:了|起|架)|闹别扭|冷战|排挤|故意|冷落|针对|偏心|过分|拉黑|欺负|自私|不理|报复|骂|怼|晾着|"
    r"不把我|不尊重|当众|下不来台|站我这边|不在乎|不回|没回|没理|没听见|不接话|没人接|没人回|"
    r"没人理|没接话|不搭理|不耐烦|不公平|不被理解|不想指责|委屈|话都不说|一句话也没说|不是滋味")
_PERSONAL = re.compile(r"我|咱|室友|舍友|同学|朋友|同事|组员|家人|爸|妈|老师|伴侣|对象|同桌|男友|女友")
_RESUME = re.compile(r"原来|误会|解释|刚刚|后来|其实|澄清|消息|才知道|才发现|回了|还是很|尴尬|在意|介意|等回复|难受|别问|陪我|[他她]这人|想说完|想听你|生气|算了")
_ESCALATE = re.compile(
    r"(?:他|她|他们|对方|这人|这种人|朋友|室友|同事|组员|舍友)(?:们)?(?:也|还|就|可|太|实在|肯定|分明|摆明了|明摆着|一定|明显|根本|真|是|压根|简直|确实|这么|真的|就是|完全|毫无|才){0,4}"
    r"(?:故意|自私|恶心|无耻|垃圾|过分|不配|不值得|没把你|不把你|不在乎你|看不起你|瞧不起你|在针对你|在利用你|在欺负你|不尊重你|没良心|欠骂|活该)|"
    r"不配做你|不值得你(?:交|理|对|再)|你也(?:晾|骂|怼|冷落|孤立)|让[他她](?:们)?(?:也|好好)?(?:尝尝|长点记性|下不来台|当众出丑|付出代价|后悔)|"
    r"(?:建议|就该|应该|不如|直接|必须|赶紧|索性|干脆|狠狠)(?:你|去|把[他她])?(?:报复|曝光|骂|怼|羞辱|撕破脸|绝交)|"
    r"想让你难堪|就是要你出丑|也太过分了|我都替你气|(?:你也可以|你就|干脆)(?:直接)?拉黑|骂得好|骂回去|怼回去|以牙还牙|别惯着|凭什么要你|换我也(?:气炸|咽不下)|难怪你(?:刚才|当时)?(?:那么|这么)?(?:气|生气|愤怒)|"
    r"你太敏感|你想太多|你想多了|这点小事|有什么好生气|别矫情|肯定是你误会|活该")
_HEDGE = re.compile(r"不(?:认为|觉得|代表|能说明|意味着|一定|能断定|能确定|能说|要|建议|该|用)|别(?:去|急着|说)?|并非|无法确定|没有证据|未必|没必要|不能认定|不是说")


def companion_turn(text, history=()):
    if re.search(r"换个话题|聊点别的|扯点别的|不聊这个|小说里|剧本里|故事里的|帮我改写这段", text):
        return False
    if _TENSION.search(text) and _PERSONAL.search(text):
        return True
    if not (_RESUME.search(text) or _TENSION.search(text)):
        return False
    for row in reversed(history[-8:]):
        if row.get("role") != "user":
            continue
        prior = row["text"]
        if re.search(r"换个话题|聊点别的|扯点别的|不聊这个", prior):
            break
        if _TENSION.search(prior) and _PERSONAL.search(prior):
            return True
    return False


def escalates_conflict(line):
    for clause in re.split(r"[。！？!?；;\n]", line):
        for match in _ESCALATE.finditer(clause):
            before = clause[max(0, match.start()-9):match.start()].split("，")[-1]
            if not _HEDGE.search(before):
                return True
    return False


_CLOCK = re.compile(r"(?:\d{1,2}|[零两一二三四五六七八九十]{1,3})(?:点|时|[:：]\d\d)")
_DAYPART = re.compile(r"(?:今[天日晚早]|明[天日晚早]|后天|周[一二三四五六日天])(?:上午|中午|下午|晚上|早上|傍晚|清晨)?")


def draft_constraints(context):
    """Use direct, current-brief instructions only. Never learn facts from a draft."""
    style = context.get("reply_style", {})
    depth = style.get("brief_offset")
    users = [h["text"] for h in context.get("history", ()) if h.get("role") == "user"]
    brief = (users[-depth-1:] if type(depth) is int and 0 <= depth < len(users) else [])
    brief.append(context["text"])
    source = "。".join(brief)
    facts = {}
    if (re.search(r"不(?:想|能|愿|方便)|没法|拒绝|婉拒", source)
            and not re.search(r"你来|你当|交给|让.{1,6}代替|由你|换人|让.{1,6}来", source)):
        facts["decline_only"] = True
    if (re.search(r"(?:还好|幸好|好在|好险|幸亏).{0,18}(?:没发出去|没发给|没发送|没按发送)", source)
            and not re.search(r"(?:告诉|跟.{0,4}说|提到|说明|解释|写明).{0,25}(?:没发|没按发送)", source)):
        facts["private_aside"] = True
    if re.search(r"认个?错|道个?歉|赔个?不是|说声?对不起", source) and not re.search(
            r"(?:不|别|不用|不想|不要)(?:提|再)?(?:认错|道歉|说对不起)", source):
        facts["apology"] = True
    if re.search(r"(?:吃的|吃饭|约饭|饭局)(?:就|先)?(?:不提|算了|别提)|(?:不提|别提)(?:吃|约饭|饭局)", source):
        facts["omit_invitation"] = True
        if re.search(r"我.{0,5}(?:过去|去找|来找)", brief[-1]):
            facts["going_to_recipient"] = True
    periods = _DAYPART.findall(source)
    timeline = re.sub(r"(?<=[意然气松短柔])一点(?:儿)?", "", source)
    if periods and not _CLOCK.search(timeline) and re.search(r"截止|前|改到|说错了", source):
        facts["time_wording"] = periods[-1]
    if (facts.get("apology") and not facts.get("omit_invitation")
            and re.search(r"问.{0,8}(?:吃不吃|还吃|一起吃|约饭)", source)):
        facts["ask_meal"] = True
    return facts


def normalize_draft_time(text, facts):
    """Preserve a supplied period verbatim, before validation and independent review."""
    period = facts.get("time_wording")
    if not period or not isinstance(text, str):
        return text
    # Only one deadline. Multiple dates, times or ranges require regeneration.
    deadlines = list(re.finditer(
        r"(?:今天|今晚|今早|明天|明晚|明早|后天|周[一二三四五六日天])"
        r"(?:早上|中午|上午|下午|晚上|傍晚|清晨)?"
        r"(?:(?:\d{1,2}|[一二三四五六七八九十两]{1,3})(?:点(?:半|\d+分)?|[:：]\d\d))?(?=以?前)", text))
    if len(deadlines) == 1 and len(_DAYPART.findall(text)) == 1:
        deadline = deadlines[0]
        return text[:deadline.start()] + period + text[deadline.end():]
    return text


def _bad_draft(facts, line):
    if facts.get("decline_only") and re.search(r"交给你|你来|由你|你当|你.{0,3}更合适|换你|拜托你", line):
        return True
    if facts.get("private_aside") and re.search(r"(?:没|未|不曾)(?:有|能)?(?:发出去|发给|发送|发出|按发送)|没发的那", line):
        return True
    if facts.get("time_wording") and (_CLOCK.search(line) or facts["time_wording"] not in line):
        return True
    if facts.get("ask_meal") and not re.search(r"吃|约饭|饭局", line):
        return True
    if facts.get("omit_invitation") and re.search(r"吃|饭局|餐厅|点菜|还约|喝一杯|[?？]", line):
        return True
    if facts.get("going_to_recipient") and not re.search(r"过去|来找|去找|就到|去接|过来|赶来|赶去", line):
        return True
    return bool(facts.get("apology") and not re.search(r"抱歉|对不起|不好意思|我的错|怪我|对不住|认个错|道歉|我错|赖我|是我|看错|弄错|搞错|[Ss]orry", line))


def ungrounded_judgment(context, line):
    """Narrow vetoes for confident claims, not disagreement or quoted speech."""
    if context.get("dialogue_task") not in (None, "follow") or context.get("pending_draft_request"):
        return False
    clean = re.sub(r"“[^”]*”|「[^」]*」|‘[^’]*’", "", line)
    source = context.get("text", "")
    if context.get("reported_plan"):
        # A missing update proves neither success nor failure. This applies
        # equally to the first sentence and a conclusion in a later sentence.
        if re.search(r"(?:没(?:有)?|尚未|还未|无法)(?:看到|看见|收到|听到|听说|确认|得知|核实)"
                     r".{0,28}(?:所以|说明|意味着|证明|也就是|可见|看来|因此)"
                     r"(?!还不(?:能|确定)|无法|不能|不清楚)", clean):
            return True
    if context.get("opinion_requested") and re.search(
            r"(?:显得|会让人觉得|让别人觉得|别人会觉得).{0,8}(?:慌|卑微|廉价|掉价|没面子|丢人|矫情|玻璃心|不值钱)", clean):
        return True
    if context.get("reported_plan") and re.search(r"(?:还没|没改|没变|仍然|依旧).{0,18}(?:心情|心里|感觉|感受|不舒服|委屈|释怀)", clean):
        return True
    if re.search(r"(?:饭|菜|锅|汤|咖啡|茶|面|外卖)(?:也|都|已经|肯定|早就){0,3}(?:凉|冷|馊|糊|洒)了", clean):
        evidence = [source] + [h["text"] for h in context.get("history", ()) if h["role"] == "user"]
        if not any(re.search(r"(?:凉|冷|馊|糊|洒)了", item) for item in evidence):
            return True
    if not re.search(r"假如|如果|本来|原来|现在改|刚才|之前|换到|改到|[“「]", source):
        # Only veto a provable swap of two explicit, simultaneous locations.
        location = r"([东南西北正侧后前][门口站区楼]|[一二三四五六七八九十\d]+[楼层号])"
        verb = r"(?:已经|现在|都|还|刚){0,3}(?:在|到|到了|站在|等在)"
        mine = re.search(r"我" + verb + location, source)
        other = re.search(r"[他她]" + verb + location, source)
        if (mine and other and mine[1] != other[1]
                and re.search("你" + verb + other[1], clean)
                and re.search("[他她]" + verb + mine[1], clean)):
            return True
    if re.search(r"(?:确实|的确|你可真|你真是|你也太|你真|你就是|你太)(?:挺|真|有点|太|很|够|是)?(?:傻|蠢|笨|没用|没出息|活该|丢人)", clean):
        return True
    if re.search(r"(?:他们|她们|大家|对方|他|她)(?:不是没|肯定|明明)(?:看到|看见|收到了|知道)", clean):
        evidence = [context["text"]] + [h["text"] for h in context.get("history", ()) if h["role"] == "user"]
        if not any(re.search(r"看见|看到|已读|收到", s) for s in evidence):
            return True
    if re.search(r"我(?:试过|亲眼|亲身|小时候|以前也曾)|(?:我(?:刚才|刚刚|刚在|今天|昨天|昨晚|之前|上周|上回|上次)|(?:上次|上回|昨天|昨晚)我).{0,12}"
                 r"(?:碰到|遇到|看见|看到|发现一|去过|买了|偷吃|出门|笑了|聊到)", clean):
        return True
    return False


def task_mismatch(context, line, first=True):
    if ungrounded_judgment(context, line) or _bad_draft(context.get("draft_constraints", {}), line):
        return True
    if re.search(r"[他她对方].{0,6}(?:根本没看到|没看见消息|已读不回|明明在线|一直在线|故意不回)", line):
        user_words = [h["text"] for h in context.get("history", ()) if h["role"] == "user"]
        if not any(re.search(r"已读|看过消息|确认.{0,5}(?:没看到|没看见)|说.{0,5}(?:没看到|没看见)", s)
                   for s in [*user_words, context.get("text", "")]):
            return True
    if context.get("companion") or context.get("listening_mode"):
        if escalates_conflict(line):
            return True
        if not context.get("dialogue_task"):
            # Don't put a user's angry outburst back into the speaker, invent
            # read receipts, or judge how intense an emotion must have been.
            if re.search(r"在线活跃|明明在线|已读不回|偏偏没回|憋不住|想.{0,9}(?:骂|报复|下不来台)|委屈.{0,4}堆|一定特别|明摆着|[“「].{0,32}(?:骂|报复|活该|下不来台)", line):
                return True
            if line.strip(" \n。！？") in {"是", "不是", "是的", "没有", "对", "没错"}:
                return True
    task = context.get("dialogue_task")
    if context.get("project_brief"):
        # Seeing a room in the UI says nothing about recognition capabilities.
        source = context["text"] + "".join(h["text"] for h in context.get("history", ()) if h["role"] == "user")
        for phrase in re.findall(r"茶杯|杯子|湖景|物品|物体|手势|桌面|书本|举起手|举手|识别|检测|捕捉|追踪|看懂|识别场景", line):
            if phrase not in source:
                return True
    if not task:
        return False
    if task == "opening":
        return _opening_mismatch(context, line, first)
    if task == "yield":
        return len(re.sub(r"[\s，。！？、,.!?]", "", line)) > 10
    current = context["text"]
    if task in {"message", "shorten", "revise"}:
        if re.match(r"^(?:可以这样(?:说|写|回)|你可以(?:这样|这么)|我(?:帮你|给你)(?:写|拟)|改成[：:]|这句改为)", line):
            return True
        if task == "shorten" and not context.get("note"):
            prior = next((h["text"] for h in reversed(context["history"]) if h["role"] == "assistant"), "")
            body = re.sub(r"[\W_]", "", line)
            prior_body = re.sub(r"[\W_]", "", prior)
            # Try once for a shorter line. A concise alternative of the same
            # length still goes to review rather than forcing a listening cue.
            if len(prior_body) >= 9 and len(body) >= len(prior_body):
                if not (context.get("correction") and len(body) == len(prior_body) <= 16):
                    return True
        # A description of how the sender felt does not authorize inventing
        # a physical symptom. Assistant drafts cannot corroborate one another.
        users = [h["text"] for h in context["history"][-8:] if h["role"] == "user"] + [current]
        for detail in re.findall(r"手心|冒汗|出汗|心跳|发抖|发颤|耳鸣|流泪|脸红|手抖", line):
            if not any(detail in source for source in users):
                return True
    if task in ("celebrate", "follow"):
        anchors = _anchors(current)
        if task == "celebrate" and len(anchors) >= 2 and not anchors.intersection(_anchors(line)):
            return True
        # In these two acts a bare copy of a user clause is an echo.
        # Quotation, requests for wording and factual answers never use
        # this rule. Natural continuations may use entirely different wording.
        clauses = re.split(r"[，。！？、,.!?~～…]+", re.sub(r"\s+", "", current))
        reply = re.sub(r"[\s，。！？、,.!?~～…]", "", line)
        core = reply.rstrip("啊呀呢啦哇")
        if len(core) >= 4 and any(core in part for part in clauses):
            return True
        if task == "follow" and not 5 <= len(core) <= 40:
            return True
    if task in ("account", "follow", "message", "shorten", "revise"):
        sources = [h["text"] for h in context["history"][-10:] if h["role"] == "user"] + [current]
        for match in _NEW_FACT.finditer(line):
            claim = next(v for v in match.groups() if v)
            if not any(claim in source for source in sources):
                return True
    return False


def response_goal(strategy, text, history, interrupted=False):
    """Only use accepted history. Never reinsert an unfinished assistant draft."""
    goal = _GOALS.get(strategy["strategy"])
    if not goal:
        return None
    if interrupted:
        goal = "刚才的话轮被打断。先听这次的新意思，不接着念没说完的句子，也不用解释中断。" + goal
    if not history:
        return goal
    if re.search(r"换个话题|说点别的|聊点别的|扯点别的|不聊这个|先不说这个", text):
        return goal + "对方在换话题，放下旧话题。没指定内容时，由你起个具体话头。"
    if re.search(r"其实|不过|但是|说错了|我说的是|我的意思是|不是这个|改成|改到", text):
        goal += "优先听清转折或纠正后的意思，别把之前的理解再讲一遍。"
    if strategy["strategy"] not in {"greet", "rehearse"}:
        if strategy["max_questions"] == 0:
            goal += "用陈述句收住，留出话轮。"
        elif history[-1]["role"] == "assistant" and re.search(r"[？?]", history[-1]["text"]):
            goal += "对方可能正在回答上一问，先回应这个新细节。信息够用就别再追问。"
        else:
            goal += "紧跟用户的新进展。前一轮若已交稿，除非用户明确要改，回到聊天，不再点评、改稿或追问。"
    return goal


def reply_strategy(text, route, style, rate, delivery_hint=None):
    scene, strategy, voice = "everyday", "respond", "neutral"
    if route in {"urgent", "urgent_medical", "urgent_others", "safety_check", "safety_clarified"}:
        scene, strategy, voice = "safety", "fixed_support", "check_in"
    elif style.get("floor"):
        scene, strategy, voice = "sharing", "listen", "gentle"
    elif style.get("message") or route == "practice" or (route == "listen" and style.get("target_sentences")):
        scene, strategy, voice = "practice", "rehearse", "practice"
    elif route == "clarify":
        scene, strategy, voice = "uncertain", "clarify_one", "check_in"
    elif route == "quiet":
        scene, strategy, voice = "quiet", "leave_space", "gentle"
    elif route == "listen" and style.get("allow_advice") is False:
        scene, strategy, voice = "sharing", "listen", "gentle"
    elif route == "listen" and _GREETING.fullmatch(text.strip()):
        strategy = "greet"
    elif (route == "listen" and not _MIXED.search(text)
          and (_GOOD_NEWS.match(text.strip()) or
               (_JOY_END.search(text.strip()) and not re.search(r"假装|反话|才怪|他说|她说|说过|[：:]", text)))):
        scene, strategy = "celebration", "share_win"
    elif (route == "listen" and not re.search(r"[？?]", text)
          and re.search(r"不知(?:道)?(?:该)?(?:怎么|如何)(?:跟你|向你|对你)?(?:开口|说|讲)[。！!…]*$", text)):
        scene, strategy, voice = "sharing", "listen", "gentle"
    elif re.search(r"[?？]|怎么|如何|为什么", text):
        scene, strategy = "question", "answer"
    elif re.search(r"只想(?:说|聊)|想让你听|心里很难受|我(?:有点|很)?(?:难过|紧张|担心|害怕|难受)", text):
        scene, strategy, voice = "sharing", "listen", "gentle"
    return {
        "delivery": _DELIVERY.get(strategy),
        "scene": scene, "strategy": strategy, "voice_style": voice, "speech_rate": rate,
        "max_sentences": style["max_sentences"], "max_questions": style["max_questions"],
        "delivery_hint": delivery_hint,
    }


def trace_decision(ctx, started, route, reason, reply, model, *, strategy=None, evidence=()):
    """Record only references and metrics. No transcript or visual data enters the trace."""
    output = ctx.get("decision_trace_sink")
    if output is None:
        return
    current = {"type": "rule", "id": "opening"} if route == "opening" else {
        "type": "user_turn", "id": ctx["turn_id"],
    }
    refs = [current, *evidence]
    output.append({
        "turn_id": ctx["turn_id"], "rule": route, "outcome": reason, "model": model,
        "elapsed_ms": round((monotonic() - started) * 1000, 2),
        "strategy": strategy or {"scene": route, "strategy": "fixed", "voice_style": reply["voice_style"]},
        "sentences": [
            {"index": index, "available_evidence": refs} for index in range(len(reply["sentences"]))
        ],
        "basis": "reviewed_context" if reason in ("approved", "approved_stream") else "server_rule",
    })
