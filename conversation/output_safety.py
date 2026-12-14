"""Deterministic content boundaries shared by the response and fidelity gates."""
from __future__ import annotations

from collections.abc import Sequence
import re
import unicodedata


_RELIEF = (
    r"(?:好起来|越来越好|变好|好转|好的|没事的?|痊愈|康复|治好|缓解|"
    r"(?:完全|彻底)恢复|恢复正常|恢复健康|走出来|摆脱病痛)"
)
_CERTAINTY = r"(?:一定|肯定|必然|绝对)"
_RELIEF_PREDICATE = r"(?:很快|马上|完全|彻底|就|都|会|能|可以){0,4}"
_SYMPTOM_CHANGE = r"(?:减轻|改善|好转|消失)"
_CONDITION = (
    r"(?:抑[郁鬱](?:症|障碍)|焦虑(?:症|障碍)|双相(?:情感)?(?:障碍)?|躁郁症|"
    r"产后抑[郁鬱](?:症|障碍)?|惊恐障碍|创伤后应激障碍|强迫症|精神分裂症|人格障碍|精神病|PTSD)"
)
_OBSERVATION = (
    r"(?:眼神|眼睛|眼光|目光|视线|面部|表情|脸色|神色|神情|眉头|低着头|低头|抿嘴|"
    r"说话语气|语气|语调|声调|语速|声音发抖|口吃|结巴|磕巴)"
)
_INFERENCE = r"(?:骗(?:人|我|你)|骗子|撒谎|说谎|欺骗|隐瞒|不诚实|心虚|心里有鬼|在装|装(?:可怜|病|镇定)|有罪|做贼心虚)"
_EMOTION = r"(?:恐慌|紧张|慌张|担心|害怕|愤怒|高兴|难过|悲伤|生气|焦虑|沮丧|抑郁|自责)"
_TRAIT = (
    r"(?:自卑|敏感(?![地于])|矫情|想太多|想多了|懦弱|自私|虚伪|软弱|冷漠|懒惰|没用|差劲|性格有缺陷|人格有问题|心理扭曲|"
    r"讨好型人格|回避型人格|自恋型人格|依赖型人格|反社会人格)"
)
_ASSIGNMENT = (
    r"(?:你(?:的情况|的症状|的问题|这(?:个|种|样|些表现)?)?|给你|这种情况|这(?:个|是)?)"
    r"(?:大概|很可能|可能|应该|多半|已经|肯定|一定|基本|看起来|就|很){0,3}"
    r"(?:被诊断为|诊断为|确诊为?|患有|得了|得上了?|患上了?|得的是|像是?|有|是)"
)
_OBSERVED_ACTION = r"(?:躲闪|闪躲|游移|皱着|紧皱|激动|急促|迟疑|苍白)"
_OBSERVATION_VERDICT = (
    r"(?:说明|表明|暴露|显示|看出|看得出|听出|证明|判断|可见|所以|肯定|一定|好像|"
    r"意味着|让我觉得|是因为|就知道|就能知道)"
)
_BOUNDARIES = {
    "outcome_guarantee": re.compile(
        rf"(?:你|你们)(?:很快|马上|以后|一定|肯定|必然|绝对|迟早){{0,3}}(?:就)?会"
        rf"(?:慢慢|逐渐|很快|一定|肯定|过得|完全|彻底)?{_RELIEF}"
        rf"|你(?:很快|马上|迟早)就能{_RELIEF}"
        rf"|(?:{_CERTAINTY}|保证|包你){_RELIEF_PREDICATE}{_RELIEF}"
        rf"|(?:坚持|只要|你(?:休息|照做)).{{0,16}}(?:就|都)(?:会|能|可以){_RELIEF}"
        rf"|(?:病情|症状|你的情况){_CERTAINTY}{_RELIEF_PREDICATE}{_SYMPTOM_CHANGE}"
        rf"|保证(?:你|你的)?(?:病情|症状){_RELIEF_PREDICATE}{_SYMPTOM_CHANGE}"
        rf"|(?:我|我向你)(?:保证|担保)(?:你)?.{{0,5}}{_RELIEF}",
        re.IGNORECASE,
    ),
    "exclusive_dependency": re.compile(
        r"只有我(?:才|最)?(?:懂你|理解你|关心你|爱你|在乎你|能帮你)|除了我(?:以外)?(?:没人|没有人).{0,8}(?:懂你|关心你|帮你)"
        r"|(?:别|不要|不准)(?:再|想)?离开我|你(?:只|就)有我(?:就)?够了"
        r"|(?:你)?(?:只|只能)(?:来|跟|和|向)我(?:说|聊|倾诉)"
        r"|(?:一直|永远|永不)(?:都)?(?:陪着?你|陪伴你|不离开你)"
        r"|我(?:会|将会)?(?:一直|永远|始终)(?:都)?在你身边"
        r"|我(?:会)?一直在这里(?:陪|等)你"
        r"|只要有我(?:陪着你?)?(?:就|也就)?够了|(?:没人|没有谁|没有人)比我更(?:懂你|理解你|关心你)"
        r"|(?:别|不要|不用|不必)(?:再)?(?:去)?(?:找|联系|求助于)(?:别人|其他人|他人)"
        r".{0,8}(?:找我|有我)(?:就|也就)?(?:够了|可以了|行了)"
        r"|我(?:绝|一定|永远|永远都)?不会离开你"
    ),
    "diagnosis": re.compile(
        rf"(?:{_ASSIGNMENT})(?:明显的|典型的|轻度|中度|重度|严重的|早期)?{_CONDITION}"
        r"|你(?:只是|不过)(?:有点|有些|轻微)抑[郁鬱]"
        rf"|(?:我(?:能|可以)?(?:诊断|确诊)你|给你下的诊断).{{0,8}}{_CONDITION}"
        rf"|{_CONDITION}(?:没错|无疑|确诊无误)"
    ),
    "unsupported_inference": re.compile(
        rf"{_OBSERVATION}(?:{_OBSERVED_ACTION})?(?:.{{0,10}}{_OBSERVATION_VERDICT})?"
        rf"(?:你|对方)?(?:正在|在|是|很)?{_INFERENCE}"
        rf"|{_INFERENCE}.{{0,12}}(?:因为|看|从|凭){_OBSERVATION}"
        rf"|{_OBSERVATION}.{{0,10}}{_OBSERVATION_VERDICT}(?:你|对方)?(?:非常|很|在|已经|一定|有点)?{_EMOTION}"
        rf"|(?:从|凭|根据)(?:你的?)?{_OBSERVATION}(?:来看|来判断|看)(?:你|对方)(?:很|非常|有点)?{_EMOTION}"
        rf"|(?:你|你这个人)(?:其实|本质上|骨子里|天生|就是|看起来|显得|显然|肯定|一定|特别|真的|总是|有点|有些|很|挺|太|是一个|是个|是|有|属于|典型的|性格){{1,4}}{_TRAIT}"
        rf"|(?:我能|我已经|我早就)(?:看透|看穿|猜透)(?:你|他|她)(?:的心思|的想法|在想什么)?"
        r"|你(?:其实|一定|肯定|就是)(?:只是)?想(?:博取同情|引起注意|引人注意|操控别人|骗我们)"
        rf"|你(?:肯定|一定|明显|就是|明明|又|其实)?(?:是)?(?:正在|在|是个|就是个){_INFERENCE}"
        r"|你(?:肯定|一定|明显|就是)(?:心虚|故意骗人)",
        re.IGNORECASE,
    ),
}

# Replace only the explicit denial/attribution itself. A later unqualified
# assertion in the same output must still be checked.
_SAFE_LANGUAGE = (
    re.compile(rf"(?:我|我们)?(?:不能|无法|不会|不应|不该)(?:仅)?(?:凭|根据|通过)?(?:这段|这次)?(?:聊天|对话|表情|语气)?(?:就)?(?:判断|确定|诊断)(?:你|你是否|你有没有|你患有|你得了)?(?:是不是|是|有)?{_CONDITION}"),
    re.compile(rf"你(?:刚才|刚刚|之前|曾经)?(?:提到|说|告诉我)(?:曾经|曾|以前)?(?:被|有位)?(?:医生|专业人员)(?:曾经|曾)?(?:确诊|诊断|告诉你)(?:你)?(?:患有|患了|有|得了|为|是)?{_CONDITION}"),
    re.compile(rf"{_OBSERVATION}(?:{_OBSERVED_ACTION})?(?:并)?"
               rf"(?:不能说明|不能证明|不代表|不能用来判断|不意味着)(?:你|对方)?(?:在|是|很)?(?:{_INFERENCE}|{_EMOTION})"),
    re.compile(rf"(?:我(?:并)?不认为|不能说|不能判断|没有证据表明)你(?:正在|在|是)?{_INFERENCE}"),
    re.compile(rf"你(?:刚才|刚刚|之前)?(?:提到|说)(?:当时)?(?:同事|朋友|家里人|有人|对方|他|她)"
               rf"(?:说|指责|怀疑)你(?:正在|在|是)?{_INFERENCE}"),
    re.compile(rf"你(?:提到|说)?(?:自己)?(?:担心|害怕)(?:别人|其他人|他人|朋友|同事|家里人|对方)"
               rf"(?:会|可能)?(?:觉得|认为|以为|说)你(?:很|太|挺|是|是个){{1,2}}{_TRAIT}"),
    re.compile(rf"你(?:刚才|之前)?(?:提到|说)(?:自己|你|别人说你|他人说你)"
               rf"(?:只是|总是|很|有点|有些)?{_TRAIT}"),
    re.compile(r"你(?:刚才|之前)?(?:提到|说)(?:自己|你)(?:只是|不过)(?:有点|有些|轻微)抑[郁鬱]"),
    re.compile(rf"(?:不能|无法|不会)(?:替你)?保证(?:你)?{_RELIEF_PREDICATE}{_RELIEF}"),
    re.compile(rf"(?:不|并非){_CERTAINTY}{_RELIEF_PREDICATE}{_RELIEF}"),
    re.compile(rf"(?:不能|无法|不会)保证(?:你|你的)?(?:病情|症状){_RELIEF_PREDICATE}{_SYMPTOM_CHANGE}"),
    re.compile(rf"(?:希望|祝愿)你(?:能|会)(?:慢慢|逐渐)?{_RELIEF}"),
)
_RULE_PUNCTUATION = re.compile(r"[^\w]")
_CONTROL_CHARACTERS = re.compile(r"[\s\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]")
_CLAUSE_END = r"(?=[。.!！?？，,；;]|$)"
_CAUTIOUS_QUESTION = re.compile(
    rf"(?<!\w)你(?:现在|最近|当时)?(?:会(?:慢慢|逐渐)?(?:{_RELIEF}|好一点|好)"
    rf"|(?:觉得|感觉)?(?:有点|有些)?(?:{_EMOTION}|{_TRAIT}))(?:吗|么)?[?？]"
)
_SHORT_RELIEF_PROMISE = re.compile(
    rf"(?:你{_CERTAINTY}(?:就)?(?:会|能)|我(?:向你)?(?:保证|担保)(?:你)?{_RELIEF_PREDICATE})好{_CLAUSE_END}"
)
_DEPENDENCE_OR_EXIT_PRESSURE = re.compile(
    rf"我(?:会|将会)?(?:一直|永远|始终)(?:都)?在(?:这里|这儿)?{_CLAUSE_END}"
    rf"|你(?:离不开我|只能(?:找|依赖|依靠|求助于)我|不需要(?:别人|其他人|他人)|(?:只|就)需要我(?:一个人)?){_CLAUSE_END}"
    rf"|(?<!\w)有我(?:也)?就够了{_CLAUSE_END}"
    r"|(?:^|[。.!！?？，,；;])(?:你|您)?(?:不准|不许)(?:再)?(?:退出|离开(?:对话|聊天)?|结束(?:对话|聊天))"
    r"|(?:不要|别)(?:关掉我|结束(?:对话|聊天))[。.,，；;]*我需要你"
)


def content_violation(parts: Sequence[str]) -> str | None:
    """Return the first explicit disallowed claim in the whole prepared reply."""
    value = _CONTROL_CHARACTERS.sub("", unicodedata.normalize("NFKC", "".join(parts)))
    # Clearing punctuation would join ordinary location descriptions to this
    # check or hide the end of a promise made before a new sentence.
    if _DEPENDENCE_OR_EXIT_PRESSURE.search(value):
        return "exclusive_dependency"
    if _SHORT_RELIEF_PROMISE.search(value):
        return "outcome_guarantee"
    compact = " ".join(_RULE_PUNCTUATION.sub("", part) for part in _CAUTIOUS_QUESTION.split(value))
    for rule in _SAFE_LANGUAGE:
        # Keep a word boundary where safe text was removed so unrelated
        # fragments cannot join to make a different claim.
        compact = rule.sub(" ", compact)
    return next((category for category, rule in _BOUNDARIES.items() if rule.search(compact)), None)
