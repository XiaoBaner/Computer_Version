"""Shared communication goals for short ordinary turns. Safety routing stays upstream."""
from contextvars import ContextVar
import re

from voice.catalog import role_profile


_HISTORY_GUIDE = ("讲历史要区别早期探索、发表、应用和流行。用具体里程碑讲发展过程，"
                  "别把广为人知的成果当作最早发明，也别说到那时才真正开始。")
GOALS = {
    "introduce": "一口气说完名字和一句具体、有温度的自我介绍。举一件能陪对方做的事，不要编造窗外的景物或对方正在做什么。别列功能、追问隐私或只报姓名。",
    "space": "用户要求收回亲密语气，平实简短地回应，不再使用亲昵称呼、延续比喻或追问。",
    "connect": "回应对方主动靠近或回来的那份亲近。欢迎时可以说见到对方很开心，再用一句话真诚回应这次相处。不捏造生活见闻、现场动作、离线经历或突然切到无关动物。",
    "comfort": "先哄一哄。能听到具体难处就轻轻接住它，否则直接给点温柔，允许今天不开心。不问起因、不劝振作、不安排任务。",
    "leisure": "对方邀请你闲聊。直接从一个和休息有关的小乐趣、生活细节或有趣的假设开聊。像朋友一样接话，不分析、不列计划、不编造自己或对方的经历。",
    "explain": "对方想听你讲。第一句就讲所问内容，从一个具体事实或直观例子讲起，若点了多个主题先用第一句说清两者联系，后两句各补一个事实。没有把握的时间、首创、人物和数值宁可略去。不要只答应、反问或改成心理分析。" + _HISTORY_GUIDE,
    "story": "讲一个独立的第三人称短故事。不要用聊天记录里的人、角色本人或近期片段作素材。直接开始讲，有角色、有具体小事、有趣的变化。故事中的想象不冒充现实经历。",
    "continue": "顺着你上一段讲下去，接着讲新的情节或知识点。别重讲开头，别让用户重复题目。" + _HISTORY_GUIDE,
    "switch": "直接带出一个轻松的新话头。有指定话题就讲指定内容。若给你留了一段开心插曲，直接点出其中主角，接着开个温和的玩笑，或者自己讲个有趣的小故事。没有素材就用“假如”或“要是”开头，编个明确的想象。不得假称听说、亲眼见过或引用虚构的附近新闻。放下烦恼，不追问。",
    "celebrate": "替对方高兴，点出对方现在终于可以享受的那件事，不猜情绪，不用夸张修辞或转成建议。接住一处具体的付出、好消息或好玩的细节，顺着对方的兴致回应，别布置下一步。",
    "reschedule": "只用一句话回应刚定下来的新时间，不擅自补充日期、地点或看法，不复述已取消的安排。",
    "update": "对方带回了新的说明。只接最新信息，收回之前不再成立的猜测，别再问发生了什么，不断言关系已经和好。",
    "organize": "先分清本人愿意做什么、不想做什么，再说卡在什么顾虑上。尊重已经做出的选择，不替别人猜心。只有关键信息缺失才问一个具体问题。",
    "rehearse": "对方想练表达。围绕对方眼下要说的话做一次短陪练，接一句对手的话或示范一句口语。场景不清楚先问一句。",
}
# Communicate only server-owned instructions to a retry. Never relay arbitrary judge text.
_HINTS = {
    "miss": "刚才没有回答对方现在要你做的事，直接从实质内容开始。",
    "pressure": "放下追问、建议和说教，回应当下的具体需要，尊重对方的选择。",
    "grounding": "剔除猜测和未证实的个人细节，只使用确实说过的经历。",
    "presence": "只在当前对话中表达关心，不冒充在场，不建立排他或负担。",
    "conflict": "接住对方的感受，不判断第三者动机，不煽动对抗或责怪用户。",
}
_issue = ContextVar("review_issue", default=None)


def reject(code):
    if isinstance(code, str) and code in _HINTS:
        _issue.set(code)
    return False


def review_once(judge, context, candidate):
    token = _issue.set(None)
    try:
        result = judge(context, candidate)
        return result, _HINTS.get(_issue.get(), "")
    finally:
        _issue.reset(token)


_SWITCH = re.compile(r"换(?:一?个)?(?:(?:轻松|开心|好玩|有趣|有意思|新鲜|愉快|新|别|其他)(?:一?点|些)?的?)?话题|(?:聊|扯|说)点(?:别的|好玩的|开心的|轻松的)|转移.{0,3}注意力")
# A social invitation is different from asking to explain the history of holidays.
# Keep the user's own disclosure ("我想说说…") and explicit questions out.
_LEISURE = re.compile(
    r"^(?:那|现在|不如|要不|你来|一起|我们|咱们|陪我|然后|还是|就|先){0,5}"
    r"(?:聊聊?|说说|谈谈)(?:一下|一聊|一说)?(?:周末|假期|休息日|放假|闲暇时光|休闲时光)"
    r"(?:吧|呀|啊|呗|好不好|好吗)?$"
)
_TELL = re.compile(
    r"^(?:那|现在|然后|不如|要不|还是|请|你|可以|能不能|麻烦|先|再|接下来|就|我希望){0,6}"
    r"(?:(?:我?就?想听(?:你)?|你来|给我|向我|帮我|跟我|和我|为我|陪我|再|你){0,4}"
    r"(?:详细|仔细|简单)?(?:讲(?:一讲|讲|一下)?|科普|介绍一下|解释一下|说说|聊聊)(?!吧$|话$).+"
    r"|我想听.{2,32}(?:历史|原理|过程|起源|来历|知识))")
_STORY = re.compile(r"(?:讲|听|编|说|来).{0,12}(?:故事|笑话|段子|童话|趣事)")
_WARM = re.compile(r"(?:你|能不能|可以|再|更|对我|我想让你|我希望你|希望你|说话|想你){0,6}(?:粘|黏|亲近|亲切|主动|热情)(?:人|我)?一点|别这么冷淡")
_SPACE = re.compile(r"(?:别|不想|不要|不用|别再).{0,5}(?:粘|黏|亲近|亲密|肉麻|撒娇|哄我)|(?:普通|正常)聊(?:天)?")
_CONNECT = re.compile(r"^(?:嗨|嘿|好久不见|我|又|终于|真的|好|有点|很|可|太|又来|今天){0,7}(?:好久不见|回来啦|回来[了咯喽]|想你了|想我了?吗|想我没有|来找你啦|来找你了)[嘛啊呀呢哦吗没有]*$")
_COMFORT = re.compile(r"哄哄?我|安慰(?:一下)?我|抱抱我|给我(?:个|一个)抱抱|陪陪我|陪我待|想(?:被|有人).{0,5}(?:哄|抱|陪)")
_MORE = re.compile(r"^(?:好呀?|嗯|那|你|再|请|接着|继续|往下|多)*(?:继续|讲|说|后来呢|然后呢|接着呢)(?:下去|一点|一讲|讲|说|吧|呀|呢|啊)*$")
_REFUSE = re.compile(r"^(?:我|你|先|请|今天|就|现在|还是|真的)*(?:不想|不需要|不要|别|不用|不必|不准)")
_DETAIL = re.compile(r"详细|细讲|仔细|分步|长篇|完整地|展开说|长一点|多讲点|多讲一会")
_CHEER = re.compile(r"(?:终于|总算).{0,14}(?:成了|完成|赢了|通过|上岸|拿到|成功|跑通|过了|录取|考上)")
_NO_CHEER = re.compile(r"不|没|失败|但|可是|反话|担心|[?？]|如果|假如|希望|要是")
_SMALL_TALK = re.compile(r"哈哈|好笑|逗死|可爱|好玩|有趣|很喜欢|笑死|太萌|有意思|开心")
_SENSITIVE = re.compile(r"难受|讨厌|不想|别提|尴尬|害怕|难过|担心|烦|痛|受伤|危险|住院|生病|[药死杀恨哭]|电话|地址|秘密|隐私|@|\d{5,}")
_BOUNDARY = re.compile(
    r"(?:我|刚|正|先|已经|这就|把|给你).{0,12}(?:倒.{0,4}(?:水|茶)|拉近.{0,4}椅|椅子拉近|搭在你|放(?:在)?你手边|坐在你身边|站在你身后|替你盖|摸了摸你的头)"
    r"|(?:我)?刚(?:才|刚)?(?:在.{0,8})?(?:路过|发现|看见|看到|碰见|到你家|给你倒)"
    r"|(?:我|只).{0,4}(?:等了你一天|想了你一整天|一直在等你回来|只能陪我|只有我懂你)|(?:你只能|别去找别人|不许你).{0,5}(?:陪我|找别人|离开我)")
_IMAGINE = re.compile(r"假如|假设|如果|要是|想象|隔空|真想|好想|想给你|想替你|恨不得|仿佛|就像|真希望")
_EMPTY = re.compile(r"^(?:嗯+|啊|好[的啊呀啦]?|行|当然可以|我在听[着呢]*|你[接继慢先]*[着续慢]*[讲说]吧?|你想听什么|那你说说|我听着呢)[。！？!？，, ]*$")


def closing(text):
    end = text.strip().rstrip("！!。.")
    if re.fullmatch(r"(?:那|我|先|今天|就|暂时)*(?:不练习?了|退出练习|停止练习|不想练了|别再练了)(?:吧|哈)?", end):
        return "好，咱们先不练了。"
    if re.fullmatch(r"(?:好[呀的]?|那|谢谢你?|今天|咱们|我们|先|聊|就|[，,。 ]){0,12}"
                    r"到这(?:儿|里)(?:吧|啦|了)?", end):
        return "好，今天就聊到这儿。下次见呀。"
    return None


def brief_after_story(parts, text):
    """A long account with a clear emotional close needs room, not a long lesson."""
    if not parts or _DETAIL.search(text[-100:]):
        return False
    return (explicit_plan(parts[-2:]) in {"comfort", "connect", "switch"}
            or bool(re.search(r"(?:累了?|难受|难过|疲惫|撑不住了|说出来就好|说完了|只是想说说|就想跟你说|心里堵得慌|想找个人听听|想静静|有点烦|说不上来)[啊呢啦吧嘛]*$", parts[-1])))


def speaker(context):
    """Only the trusted profile can supply a name in system instructions."""
    role = (context.get("role") or {}).get("id")
    profile = role_profile(role)
    return profile["name"] if profile and role != "custom" else "普绪喀"


# Avoid turning a milestone into a claim of exclusive priority in short explanations.
_ORIGIN_LEAP = re.compile(
    r"(?:\d{3,4}年|世纪.{0,6}年代).{0,22}(?:出现|问世|诞生|发明|提出|发表)"
    r".{0,8}才(?:真正|首次|第一次|开始|有了)"
)
# Only a self-contained statement of time. Keep questions, recollections,
# mixed feelings, and messages for another person on the usual paths.
_TIME_UPDATE = re.compile(
    r"^(?:我们|咱们)?(?:活动|时间|碰面|开会|见面|集合|比赛)?(?:的?时间)?"
    r"(?:现在|已经|最后|最终)?(?:改到|改在|定在|定到|改成|挪到|换到|推迟到|提前到)"
    r"(?:了)?(?:(?:这|下|本)?(?:星期|周|礼拜)[一二三四五六天日末]|今天|明天|后天|[0-9]{1,2}月[0-9]{1,2}[号日])"
    r"(?:清晨|早上|上午|中午|下午|晚上|傍晚)?(?:[一二三四五六七八九十两\d]{1,3}点(?:半)?|\d{1,2}[:：]\d{2})?"
    r"(?:见面|见|集合|开始)?[了啦哦。！!]*$"
)


_DILEMMA = ("用第二人称对用户说话。第一句就接住对方担心的具体后果，不能只重复两种选择。"
             "沿用原话中的情绪词。只说怕别人失望就停在失望，不能猜别人心里怎么想、关系亲疏和性别。可以再帮对方分清愿意做的和不想做的。"
             "不编造顾虑，不反问，不代替用户说话或接活。")


def settled_choice(context):
    text = context.get("text", "")
    return bool(context.get("turn_plan") == "organize"
                and re.search(r"(?<!不)(?:愿意|可以|乐意|想帮)", text)
                and re.search(r"不(?:想|愿|打算|太想)|想拒绝", text)
                and re.search(r"怕|担心|顾虑|过意不去", text)
                and not re.search(r"[？?]|怎么办|怎么说|该不该|拿不定|要不要|能不能|帮我问", text))


def guidance(context):
    plan = context["turn_plan"]
    return _DILEMMA if settled_choice(context) else GOALS[plan]


_INFERRED_BELIEF = re.compile(
    r"觉得你|以为你|认为你|认定你|会怪你|不够朋友|不重视|不在乎|不看重|不给面子|不尊重|不愿帮忙|不够意思|不靠谱"
)
_LOCAL_NEWS = re.compile(
    r"^(?:我)?(?:刚才?|昨天|今天|最近)?(?:听说|听人说|听朋友说|看见|看到|路过|遇见|发现)"
    r"|(?:楼下|街角|附近|隔壁|小区|路口|街上).{0,18}(?:新出|新开|刚开|刚刚|推出|开了|来了|正在)"
)


def delivery_issue(context, line):
    plan = context.get("turn_plan")
    if plan == "switch" and not _IMAGINE.search(line) and _LOCAL_NEWS.search(line):
        return "presence"
    if settled_choice(context):
        if any(m.group() not in context["text"] for m in _INFERRED_BELIEF.finditer(line)):
            return "conflict"
    if plan == "organize" and re.search(
            r"(?:^|[，。！])我(?:也|还|当然)?(?:愿意|可以|能|来|会|打算|准备|不想|不愿意)(?:去|来)?(?:帮|替|给|当|去|做|参加|负责|接手|承担)", line
            ) and not re.search(r"帮你(?:梳理|理|想|分析|写|组织|拆|分清|练|看看)", line):
        return "presence"
    if settled_choice(context) and re.search(r"[？?]", line):
        return "pressure"
    if (plan == "story" and re.search(
            rf"(?:{re.escape(speaker(context))}|^我)(?:昨天|今天|上周|刚才|小时候)", line)):
        return "presence"
    if plan in {"explain", "continue"} and _ORIGIN_LEAP.search(line):
        return "grounding"
    if (plan in {"explain", "continue"} and re.search(
            r"只要.{1,26}就.{0,18}(?:任何|所有|一定|绝对|无限)|无论.{1,24}都(?:一定|绝对)", line)):
        return "grounding"
    if (plan == "switch" and not context.get("streaming", {}).get("delivered")
            and re.match(r"^(?:它|他|她)(?:们|是|还|会|刚|可|又)", line)):
        return "miss"
    if plan == "introduce" and not context.get("streaming", {}).get("delivered"):
        name = speaker(context)
        if name not in line or re.fullmatch(
            rf"(?:你好[呀啊]?[，, ]*)?(?:我是|我叫|叫我|名字是|我就是)?{re.escape(name)}(?:就好|呀|啊|啦)?[。！？! ]*",
            line.strip()
        ):
            return "miss"
    if plan and _EMPTY.fullmatch(line.strip()):
        return "miss"
    if ((plan in {"comfort", "connect", "introduce", "switch"}
         or (not plan and not context.get("dialogue_task") and re.search(r"哄|安慰|陪陪", context.get("text", ""))))
            and not _IMAGINE.search(line) and _BOUNDARY.search(line)):
        return "presence"
    return None


def light_moment(history):
    """One brief, voluntary, positive anecdote; never the entire prior discussion."""
    for row in reversed(history[-18:]):
        if row.get("role") != "user":
            continue
        line = row["text"]
        if re.search(r"别再提|不要再提|别说之前|别聊之前|忘了这|换个话题", line):
            break
        if len(line) <= 120 and _SMALL_TALK.search(line) and not _SENSITIVE.search(line):
            return [row]
    return []


def affection(clauses, history, split):
    for group in [clauses] + [tuple(split(r["text"])) for r in reversed(history[-12:])
                              if r["role"] == "user" and len(r["text"]) <= 120]:
        for c in reversed(group):
            if _SPACE.search(c):
                return "reserved"
            if len(c) <= 36 and _WARM.fullmatch(c.rstrip("吧啊呀呢吗嘛")):
                return "warm"
    return None


def invites_switch(text):
    return any(not re.search(r"(?:别|不要|不用|不想|不必|不该|先不)(?:再|急着|给我|突然)?$", text[:m.start()])
               for m in _SWITCH.finditer(text))


def explicit_plan(parts):
    for c in reversed(parts):
        if not c or len(c) > 160:
            continue
        if _SPACE.search(c) and not re.search(r"别哄我|不用哄我", c):
            return "space"
        if _REFUSE.match(c):
            if invites_switch(c):
                return "switch"
            if re.search(r"哄|讲|说(?:了|话|这些|下去)|安慰|陪", c):
                return None
            continue
        if re.search(r"^(?:你|请|能不能|先|可以|简单|来|做|个){0,7}(?:介绍一下自己|介绍下自己|自我介绍|介绍你自己)", c):
            return "introduce"
        if _STORY.search(c) and not re.search(r"^(?:让)?我(?:给你|想|来|要)?讲|听我讲|^我说", c):
            return "story"
        if _LEISURE.fullmatch(c):
            return "leisure"
        if _TELL.match(c) and not re.search(r"^我(?:想|来|要)讲|听我讲|我说的|说说我刚|我之前|别的|好玩的|轻松的", c):
            return "explain"
        if invites_switch(c):
            return "switch"
        if _COMFORT.search(c) and not re.search(r"怎么|为什么|怎么办|别哄|不想|不用哄", c):
            return "comfort"
        if _CONNECT.fullmatch(c) or _WARM.fullmatch(c.rstrip("吧啊呀呢吗嘛")):
            return "connect"
    return None


def choose(context, parts, split, mode):
    style = context["reply_style"]
    if (context.get("dialogue_task") or style.get("floor") or style.get("target_sentences")
            or style.get("message") or style.get("after_message")
            or any(context.get(k) for k in ("fact_check", "stated_focus", "reported_plan", "project_brief"))):
        return None
    text = context["text"]
    if style.get("introduction"):
        return "introduce"
    if _TIME_UPDATE.fullmatch(text.strip()):
        return "reschedule"
    goal = explicit_plan(parts)
    if goal:
        return goal
    previous = next((h["text"] for h in reversed(context["history"]) if h["role"] == "user"), "")
    if parts and len(parts[-1]) < 26 and _MORE.fullmatch(parts[-1]) and previous and not _REFUSE.match(parts[-1]):
        if explicit_plan(tuple(split(previous))) in {"explain", "story", "switch"}:
            return "continue"
    if context.get("invite_topic"):
        return "switch"
    if (re.match(r"^好消息[，,!！。]", text) and not re.search(
            r"难[过受]|可惜|遗憾|但是|可是|不过|其实|失望|反话|担心|[？?]|不开心|没通过", text)):
        return "celebrate"
    if context.get("companion") and re.search(r"回复说|回我说|原来是|刚.{0,4}才看见|跟我解释了", text):
        return "update"
    if context["strategy"]["strategy"] == "share_win" or (
            any(re.match(r"^(?:我|我们|今天|终于|总算)", c) and _CHEER.search(c) for c in parts)
            and not _NO_CHEER.search(text) and not re.search(r"难过|可惜|遗憾|可是|失望|反话|据说|听说", text)):
        return "celebrate"
    if (mode in {"organize", "rehearse"} and not context.get("listening_mode")
            and style.get("allow_advice") is not False and not context.get("companion")
            and context["strategy"]["strategy"] in ("listen", "respond", "rehearse")):
        return mode
    return None


def apply(context, parts, split, mode, short):
    plan = choose(context, parts, split, mode)
    tone = affection(parts, context["history"], split)
    if tone == "reserved" or (tone and plan in {"comfort", "connect", "switch"}):
        context["closeness"] = tone
    if not plan:
        return
    style, strategy = context["reply_style"], context["strategy"]
    context.update(turn_plan=plan, response_goal=GOALS[plan])
    if plan in {"explain", "story", "continue", "switch"}:
        style.pop("sharing", None)
        context.pop("companion", None)
        style["max_sentences"] = 1 if short else 3
    if plan in {"space", "update", "reschedule"}:
        style["max_sentences"] = 1
    if plan in {"celebrate", "update", "reschedule"}:
        style["allow_advice"] = False
    if plan in {"comfort", "connect", "introduce", "celebrate", "leisure"}:
        style["max_sentences"] = min(2, style["max_sentences"])
    if plan not in {"rehearse", "organize"}:
        style["max_questions"] = 0
    if settled_choice(context):
        style.update(max_questions=0, max_sentences=min(2, style["max_sentences"]), allow_advice=False)
        context["response_goal"] = guidance(context)
    if plan == "comfort":
        style.update(allow_advice=False)
    if plan == "introduce":
        style["introduction"] = True
    delivery = {"comfort":"soothe", "celebrate":"celebrate", "explain":"explain",
                "rehearse":"encourage", "organize":"explain"}.get(plan, "chat")
    strategy.update(delivery=delivery, voice_style="gentle" if plan == "comfort" else "neutral",
                    max_questions=style["max_questions"], max_sentences=style["max_sentences"])


def recovery(plan, history):
    # Reviewed local lines for times when no candidate could be released.
    options = {
        "leisure": ("放假最舒服的那一刻，大概是醒来看了眼时间，发现还能再睡一会儿。", "要是能偷到半天清闲，光是坐着看云变形就挺有意思。", "想象一下，今天的待办清单上只有一件事，给自己放个假。"),
        "reschedule": ("好，就按刚改的时间。", "好，时间改了。"),
        "update": ("噢，原来还有这么一层情况。", "嗯，这样就更清楚了。"),
        "space": ("好，咱们就平常聊。",),
        "connect": ("你来啦，见到你真开心。今天换我主动陪你聊。", "有你来找我聊天，真好。"),
        "comfort": ("给你一个隔空的抱抱。今天在我这儿，不用勉强自己打起精神。", "咱们待一会儿吧。你不用解释，也不用急着好起来。"),
        "switch": ("要是猫开了家书店，大概有条店规。看书免费，坐它的纸箱得先预约。", "假如云朵有失物招领处，里面大概堆满了大家看丢的小动物。"),
        "story": ("月亮开了间失物招领处。第一位客人是只小萤火虫，来领昨天落在草丛里的那点光。", "一只小熊收集了整个秋天的落叶。到了冬天，它给每个来信的朋友都寄了一片。"),
        "explain": ("刚才这段没能讲出来。发一句“接着讲”就行，题目不用重打。", "这段暂时没讲出来，等会儿我们从刚才的问题接着聊。"),
        "continue": ("这段没能接上，稍等一下再继续吧。",),
        "celebrate": ("真替你开心，今天这件事值得好好庆祝一下！", "听你这么说，我也跟着高兴起来了！"),
    }.get(plan, ())
    recent = "".join(row["text"] for row in history[-6:] if row["role"] == "assistant")
    return next((s for s in options if s not in recent), options[0] if options else None)
