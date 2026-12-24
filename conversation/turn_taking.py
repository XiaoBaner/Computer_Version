"""长对话优先的轮转策略：等多久、怎么把 ASR 片段拼成一段话。

心理陪伴不是客服：用户说 3 分钟、中间停 2 秒想事情，都是正常的。这里只放
纯函数，不碰 WebSocket 和计时器，方便先用单测把口径固定下来。

设计见 docs/long-dialogue-adaptive-design-2026-12-09.md。
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field

# 只看话轮末尾这么多个字来判断“然后/我说完了”等标记；整段太长时，
# 尾部标记仍然有效，但不会因为句中偶然出现“因为”就误判。
_TAIL_CHARS = 24
_MIN_PAUSE_MS = 300

# 句尾话语标记：用户还在组织语言，不要急着接。ASR 把一句话切成“没说完，”
# 这种带逗号的片段时，也按继续处理——逗号本身就是“后面还有”的提示。
_CONTINUE = re.compile(
    r"(然后|还有|就是说|我想想|我想一下|其实|因为|所以|但是|不过|而且|另外|"
    r"后来|接着|就是|呃|嗯|[，,、])[，,。.！!？?、\s]*$"
)
# 用户在问助手，通常希望马上有反应。
_ASKING = re.compile(r"(你觉得呢|你说呢|你听懂了吗|你明白吗|是不是|好吗|行吗|可以吗)[？?]?$")
# 用户明确表示说完了。
_DONE = re.compile(r"(我说完了|说完了|就这些|没有了|先这样|先到这儿)[。.!！]?$")
# 否定（“我还没说完”）与转述（“他说我说完了”）不是本人的明确结束。
_NEGATED_DONE = re.compile(
    r"(?:还没|还没有|没有|没|未|不)(?:有)?(?:说|讲)完"
)
_REPORTER = (
    r"(?:他|她|它|他们|她们|别人|人家|对方|大家|朋友|同学|老师|妈妈|爸爸|"
    r"医生|室友|同事|哥哥|姐姐|弟弟|妹妹|爷爷|奶奶|领导|老板|有人)"
)
_REPORTED_DONE = re.compile(
    _REPORTER + r"(?:"
    r"[^，。,.!?！？；;\n]{0,4}?(?:说|讲|告诉|问|喊|叫)(?:过|道)?[，,：:\s]*"
    r"[\"“'‘]?(?:我|你)?(?:说完了|说完了|就这些|没有了|先这样|先到这儿)"
    r"|(?:刚才|刚刚|已经|都)?(?:说|讲)完了"
    r")"
)


def _explicit_done(tail_text: str) -> bool:
    """尾语是否属于本人明确结束（否定与转述保护）。

    “我还没说完”表示还要继续；“他说我说完了”是转述别人/被转述的话，
    都不能按 0 ms 立即提交。
    """
    text = (tail_text or "").strip()
    if not text or not _DONE.search(text):
        return False
    if _NEGATED_DONE.search(text):
        return False
    if _REPORTED_DONE.search(text):
        return False
    return True


@dataclass(frozen=True)
class HoldPolicy:
    """等待用户继续说的时长；所有值单位毫秒。"""

    short_ms: int = 900
    medium_ms: int = 1600
    long_ms: int = 2200
    min_ms: int = 600
    max_ms: int = 3000
    # 这段话里出现过较长停顿、用户又继续：说明他习惯边说边想。
    returned_pause_ms: int = 800
    returned_bonus_ms: int = 300
    continue_bonus_ms: int = 600
    asking_penalty_ms: int = 400


DEFAULT_POLICY = HoldPolicy()


def hold_ms(
    speech_ms: int,
    *,
    pause_history_ms: tuple[int, ...] = (),
    tail_text: str = "",
    explicit_end: bool = False,
    asking_assistant: bool | None = None,
    policy: HoldPolicy = DEFAULT_POLICY,
) -> int:
    """用户停止发声后，等多久再提交这一轮。

    ``speech_ms`` 是这一段已说出的有声时长，不是墙钟时长；沉默不算。
    ``explicit_end`` 为真时立即提交（返回 0），用于“我说完了”。
    """
    if explicit_end or _explicit_done(tail_text):
        return 0

    if speech_ms < 10_000:
        base = policy.short_ms
    elif speech_ms < 60_000:
        base = policy.medium_ms
    else:
        base = policy.long_ms

    if any(p >= policy.returned_pause_ms for p in pause_history_ms):
        base += policy.returned_bonus_ms
    if _CONTINUE.search(tail_text.strip()):
        base += policy.continue_bonus_ms
    asks = _ASKING.search(tail_text.strip()) if asking_assistant is None else asking_assistant
    if asks:
        base -= policy.asking_penalty_ms
    return max(policy.min_ms, min(policy.max_ms, base))


def _strip_dup_punct(text: str) -> str:
    text = re.sub(r"[，,]{2,}", "，", text)
    text = re.sub(r"[。.]{2,}", "。", text)
    text = re.sub(r"[！!]{2,}", "！", text)
    text = re.sub(r"[？?]{2,}", "？", text)
    return text.strip()


_SENTENCE_END = frozenset("。！？!?.")
_CONNECTING_END = frozenset("，,、；;：:—–-…")
_CONNECTING_START = frozenset("，,、；;：:。！？!?—–-….)]）】」』》”’\"'")
_QUOTE_PAIRS = {"“": "”", "‘": "’", "「": "」", "『": "』", '"': '"'}
_PUNCT_STRIP_CHARS = " \t\r\n，,。.！!？?、；;：:"
# 引号未闭合时，只有下列明显开启新分句的片段才补逗号，不能把转述/引语
# 内本人的风险表述粘进同一分句。
_QUOTE_CLAUSE_START = (
    "其实", "但是", "不过", "然后", "后来", "所以", "因为", "而且",
    "可是", "然而", "并且", "另外", "但", "可",
)
_QUOTE_SUBJECT_START = ("我们", "你们", "他们", "咱们", "我", "你", "他", "她")
_QUOTE_COMPLETE_END = frozenset("死活了吧啊呢吗的走去来好行是有想要")
# 数字后面直接跟单位/日期/量词时，ASR 断句不能补逗号。
# “第/对”不在此列：它们常是序数或介词（“3第一次”“3对我来说”），
# 并进去会把两句粘坏。
#
# 单字量词很容易误伤普通词：只按“首字命中”判断会把“3分享”“3周末”
# “3条件”“3支持”都粘成一句。这里按“量词+后一个字”的双字组合排除普通
# 词；像“本书/月份/年级/号线/周年/分内”这类真正的数量表达要放行。
# 多字单位本身不会混淆，直接放行。
_UNIT_LONG = ("公里", "小时", "公斤", "厘米", "毫米", "千米", "分钟", "秒钟",
              "星期", "礼拜", "章节", "条款")
_UNIT_CHARS = frozenset(
    "年月日号点时分秒岁个只件次倍元块毛角斤克吨米里度℃%％章页题组项多来余周"
    "层楼人位名张台辆本篇章首条根支把份套双包盒箱杯瓶碗万亿天朵")
_UNIT_BLOCKED = {
    "分": frozenset("享开配别数析工子明离裂解外布量类支隔"),
    "周": frozenset("末围边游转全刊报遭长"),
    "多": frozenset("久少种样次个位些数方重"),
    "本": frozenset("来身意质人地土国能性科行命"),
    "余": frozenset("下数地外生年光弦热震音"),
    "层": frozenset("次级面叠林"),
    "人": frozenset("们民生间格性才数心员工际群道权情"),
    "名": frozenset("字义下额称单气家人声校誉言牌胜"),
    "条": frozenset("件款例目文理形约纹子码线幅块规陈"),
    "支": frozenset("持援出付配部流柱线票架队撑开解离教书行"),
    "组": frozenset("织成员合装队件曲数团建别稿"),
    "项": frozenset("目链圈羽背上内外前后级标式款"),
    "只": frozenset("有是能要会好得剩管顾敢怕"),
    "个": frozenset("性别案股头"),
    "包": frozenset("括含围装裹办厢邮袱间租管销赔容揽抄"),
    "双": frozenset("击方手边向赢输打重层人眼脚膝"),
    "点": frozenset("心子头名击滴燃亮缀化评赞菜歌数状"),
    "时": frozenset("候间代刻期光常而装尚差区段"),
    "里": frozenset("面边头程外应手弄昂拉斯约"),
    "米": frozenset("饭粉色兰老尺字线粒"),
    "度": frozenset("假过量日数外娘者身"),
    "题": frozenset("目材库型字海记名意外干"),
    "年": frozenset("轻纪头底初末月代份龄华画会糕夜终"),
    "月": frozenset("亮光色饼刊台票租子球"),
    "日": frozenset("子常本记期报光后前夜内程落益元产军"),
    "号": frozenset("称码角召令子手外型哭叫"),
    "岁": frozenset("月末数寒修"),
    "秒": frozenset("表针懂杀数"),
    "克": frozenset("服制复拉星隆"),
    "吨": frozenset("位级"),
    "张": frozenset("开望罗嘴口贴扬力家老三灯榜挂"),
    "台": frozenset("词湾风面灯阶上下球北南"),
    "篇": frozenset("幅章目名"),
    "首": frozenset("先次都领要饰页相批创映日长飞播发个位条期届轮演场"),
    "根": frozenset("本据源部系基治深除号"),
    "把": frozenset("握关戏持守风舵脉位玩柄式手"),
    "份": frozenset("儿"),
    "章": frozenset("程法鱼印节"),
    "页": frozenset("眉眼脚数"),
    "楼": frozenset("上下道梯盘价市"),
    "天": frozenset("气真空使才性边堂鹅敌线亮明文地道府津山河哪啊呀呢吧分赋"),
    "来": frozenset("不自回到临往着信电访宾年日源头历潮"),
}
_CHINESE_NUMERALS = frozenset("零一二三四五六七八九十百千万亿两")
_NUMBER_PREFIX_END = re.compile(r"(?:约|大约|大概|近|将近|超过|不到|不足|共|第|剩|差|负|零下)$")
# “把手”后接名词时仍是量词“3把”+名词（手枪/手术刀/手电筒）；
# 只有后接谓词或没有后文时，才按名词“把手”拆开（把手放下/把手提包）。
# 不收入“提/工/风”这类动词或地名开头，避免把“把手提包/把手风琴”误合。
_HAND_OBJECT_START = frozenset("枪术电机套榴表链镯帕纸巾刀剪伞梳刷扇壶琴鼓锯钳锤杖")
# “天分”后接动词/数量词时仍是“3天”+谓语（分两批/分3组/分头行动/分享/分配）；
# 只有后接程度词或没有后文时，才按名词“天分”拆开（天分不错/天分很高）。
_DAY_PREDICATE_START = frozenset("两享配开析工类批组到给出发完做干离分头别阶期第项")
_DAY_NUMERAL_START = frozenset("零一二三四五六七八九十百千万亿两")
# “天分”后的数词必须跟量词/谓语宾语，不能把“天分一般/一流/十分”误当数量。
_DAY_MEASURE_START = frozenset(
    "组批类项人次轮场份段波台套张个名位天周月年"
    "块" "条" "件" "本" "页" "层" "楼" "秒" "号" "点"
    "米" "元" "碗" "杯" "首" "朵" "双" "包" "盒" "瓶" "箱" "斤" "级"
)
_DAY_MEASURE_LONG = ("分钟", "小时", "公里", "公斤", "厘米", "毫米", "千米", "秒钟")
# “天分”后接这些名词性续接时不是“3天+分…”（天分别人/天分发挥/天分头等）。
_DAY_NOUN_CONTINUATIONS = (
    "发挥", "开始", "配合", "头等", "完了",
    "别人", "别的", "别处", "别家", "别提", "别管", "别想",
)
_DAY_APPROX = frozenset("多余来几")
_DAY_RANGE = frozenset("到至-−–—~～、")


def _consume_day_numeral(text: str, start: int) -> int | None:
    index = start
    if text[index:index + 1].isdigit():
        while text[index:index + 1].isdigit():
            index += 1
    elif text[index:index + 1] in _DAY_NUMERAL_START:
        while text[index:index + 1] in _DAY_NUMERAL_START:
            index += 1
    else:
        return None
    return index


def _starts_day_measure(text: str) -> bool:
    return text.startswith(_DAY_MEASURE_LONG) or text[:1] in _DAY_MEASURE_START


def _day_numeral_before_measure(text: str, start: int = 2) -> bool:
    """``text[start:]`` 以“数词(+范围/约数)+量词”开头时才算数量表达。"""
    index = start
    tail = text[index:]
    for approx in ("若干", "多少", "数十"):
        if tail.startswith(approx):
            index += len(approx)
            break
    else:
        if text[index:index + 1] == "几":
            index += 1
            while text[index:index + 1] in _DAY_NUMERAL_START:
                index += 1
        else:
            index = _consume_day_numeral(text, index)
            if index is None:
                return False
            if text[index:index + 1] in _DAY_RANGE:
                following = _consume_day_numeral(text, index + 1)
                if following is not None:
                    index = following
            while text[index:index + 1] in _DAY_APPROX:
                index += 1
    return _starts_day_measure(text[index:])


def _starts_with_unit(text: str, *, at_end: bool = False) -> bool:
    """``text`` 开头是不是一个数量单位（用于判断要不要补逗号）。

    ``at_end`` 表示这是最后一个片段：裸“把手”只有在句尾时才按量词处理，
    中间片段仍可能是名词“把手”。
    """
    if text.startswith(_UNIT_LONG):
        return True
    first = text[:1]
    if first not in _UNIT_CHARS:
        return False
    # “把手/天分”是歧义双字词：看第三个字是开启名词/谓语，还是程度词。
    if first == "把" and text[1:2] == "手":
        if len(text) == 2:
            return at_end
        if text[2:3] in _HAND_OBJECT_START:
            return True
        # 最后一段的“把手。”仍是裸“把手”，后面只有句末标点。
        return at_end and not text[2:].strip(_PUNCT_STRIP_CHARS)
    if first == "天" and text[1:2] == "分":
        if text[2:].startswith(_DAY_NOUN_CONTINUATIONS):
            return False
        third = text[2:3]
        if third in _DAY_PREDICATE_START or _day_numeral_before_measure(text):
            return True
        # “天分成3组/天分为3组”是数量读法；“天分成为负担”仍是名词。
        return third in "成为" and _day_numeral_before_measure(text, 3)
    blocked = _UNIT_BLOCKED.get(first)
    return not (blocked and text[1:2] in blocked)


def _open_quote_index(text: str) -> int | None:
    opening = None
    start = -1
    for index, char in enumerate(text):
        if opening is None:
            if char in _QUOTE_PAIRS:
                opening = char
                start = index
        elif char == _QUOTE_PAIRS[opening]:
            opening = None
            start = -1
    return start if opening is not None else None


def _has_open_quote(text: str) -> bool:
    return _open_quote_index(text) is not None


def _quote_clause_break(quoted_tail: str, current: str) -> bool:
    """引号未闭合时，current 是否明显是另一个分句的开头。"""
    if current.startswith(_QUOTE_CLAUSE_START):
        return True
    if current.startswith(_QUOTE_SUBJECT_START):
        tail = quoted_tail.rstrip()
        return bool(tail) and tail[-1] in _QUOTE_COMPLETE_END
    return False


def _needs_separator(previous: str, current: str, *, current_is_last: bool = False) -> bool:
    """两个 ASR 片段之间是否需要补一个逗号。

    时间、日期、负数、范围、千分位、引号内、破折号和数字单位跨片段时
    都不能插入标点；只在两段普通语句之间补逗号。
    """
    if not previous or not current:
        return False
    if previous[-1] in _SENTENCE_END or previous[-1] in _CONNECTING_END:
        return False
    if current[0] in _CONNECTING_START:
        return False
    open_quote = _open_quote_index(previous)
    if open_quote is not None and not _quote_clause_break(previous[open_quote + 1:], current):
        return False
    if previous[-1].isdigit():
        if (current[0].isdigit() or current[0] in "-−~～"
                or _starts_with_unit(current, at_end=current_is_last)):
            return False
    # 中文数字和阿拉伯数字一样：“我买了三”+“个人”不能拆成“三，个人”。
    if previous[-1] in _CHINESE_NUMERALS and _starts_with_unit(current, at_end=current_is_last):
        return False
    if previous[-1] in "-−" and current[0].isdigit():
        return False
    # 范围连接符在片段末尾时（下午3到 + 5点），下一段以数字开头仍属同一范围。
    if previous[-1] in "到至~～" and (current[0].isdigit() or current[0] in _CHINESE_NUMERALS):
        return False
    if _NUMBER_PREFIX_END.search(previous) and current[0].isdigit():
        return False
    return True


def _overlap(previous: str, current: str, max_chars: int = 40) -> int:
    """返回 previous 的后缀与 current 的前缀最长重合字数。"""
    limit = min(len(previous), len(current), max_chars)
    for size in range(limit, 1, -1):
        if previous[-size:] == current[:size]:
            return size
    return 0


def merge_segments(segments: list[str]) -> str:
    """把 ASR 的多个 final 片段拼成一段用户原话。

    规则刻意保守：只去掉完全重复和明显的前后重合，不改写、不摘要。
    """
    kept: list[str] = []
    for raw in segments:
        current = _strip_dup_punct(raw or "")
        if not current:
            continue
        if kept and current == kept[-1]:
            continue
        if kept:
            size = _overlap(kept[-1], current)
            if size:
                current = current[size:].lstrip("，,。.！!？?、 ")
                if not current:
                    continue
        kept.append(current)

    if not kept:
        return ""
    # 句末纯标点片段（['门上有3','把手','。']）不算“后面还有内容”，
    # 否则裸“把手”会被误判成中间片段的名词。
    last_content = max(
        (index for index, segment in enumerate(kept) if segment.strip(_PUNCT_STRIP_CHARS)),
        default=len(kept) - 1,
    )
    out = kept[0]
    for position, current in enumerate(kept[1:], start=1):
        is_last = position == last_content
        out += ("，" if _needs_separator(out, current, current_is_last=is_last) else "") + current
    return _strip_dup_punct(out)


def last_voice_at_from_media(arrival_at: float, arrival_t_ms: int,
                             last_voice_t_ms: int) -> float:
    """把 ASR 的媒体时间戳换算成服务端 ``monotonic`` 秒。

    ``arrival_at`` 是收到该块时的服务端时刻，``arrival_t_ms`` 是同一块的媒体
    时间戳，``last_voice_t_ms`` 是这段语音最后一次有声的媒体时间戳。转换只在
    这一处做，``Utterance`` 内部始终用 monotonic 秒。
    """
    trailing_ms = max(0, int(arrival_t_ms) - int(last_voice_t_ms))
    return arrival_at - trailing_ms / 1000.0


@dataclass
class Utterance:
    """一段用户话语；ASR 可以切很多段，这里只留一个逻辑回合。"""

    input_id: str
    started_at: float
    segments: list[str] = field(default_factory=list)
    segment_times: list[tuple[float, float]] = field(default_factory=list)
    speech_ms: int = 0
    pause_history_ms: list[int] = field(default_factory=list)
    last_voice_at: float = 0.0
    explicit_end: bool = False
    committed: bool = False

    def add(self, text: str, *, now: float, voiced_ms: int = 0,
            pause_ms: int = 0, last_voice_at: float | None = None,
            explicit_end: bool = False) -> str:
        """加入一个 ASR final 片段。

        ``now`` 是片段到达时刻；``last_voice_at`` 是这段语音真正停止发声的
        monotonic 时刻。二者必须分开，否则 endpoint 的 700 ms 尾静音会被算成
        “用户还在说”，把 hold 白白吃掉。调用方不传时退回 ``now``，仅用于
        文字输入和旧测试。
        """
        clean = _strip_dup_punct(text or "")
        if clean:
            self.segments.append(clean)
            self.segment_times.append((now, voiced_ms))
        self.speech_ms += max(0, voiced_ms)
        # pause_ms 只表示“上一段结束到这一段重新开口”的间隔；尾静音不算。
        if pause_ms >= _MIN_PAUSE_MS:
            self.pause_history_ms.append(pause_ms)
        voice_at = now if last_voice_at is None else min(now, last_voice_at)
        if voice_at > self.last_voice_at:
            self.last_voice_at = voice_at
        self.explicit_end = self.explicit_end or explicit_end
        return self.text

    @property
    def text(self) -> str:
        return merge_segments(self.segments)

    def wait_ms(self, now: float, policy: HoldPolicy = DEFAULT_POLICY) -> int:
        """距离可以提交还差多少毫秒；已到期返回 0。"""
        hold = hold_ms(
            self.speech_ms,
            pause_history_ms=tuple(self.pause_history_ms),
            tail_text=self.text[-_TAIL_CHARS:],
            explicit_end=self.explicit_end,
            policy=policy,
        )
        elapsed_ms = max(0.0, (now - self.last_voice_at) * 1000.0)
        # Do not truncate a positive fraction of a millisecond to zero.
        return max(0, math.ceil(hold - elapsed_ms - 1e-6))


@dataclass
class UtteranceBuffer:
    """把连续的 ASR 片段聚成一个逻辑话轮，只在合适的时候提交一次。

    时间全部由调用方传入，方便测试用假时钟回放；这里不启动线程/定时器。
    """

    policy: HoldPolicy = DEFAULT_POLICY
    max_utterance_ms: int = 300_000
    current: Utterance | None = None
    turn_id: str | None = None

    def begin(self, *, now: float, input_id: str, turn_id: str) -> Utterance:
        self.current = Utterance(input_id=input_id, started_at=now)
        self.turn_id = turn_id
        return self.current

    def add(self, text: str, *, now: float, voiced_ms: int = 0,
            pause_ms: int = 0, last_voice_at: float | None = None,
            explicit_end: bool = False) -> str:
        if self.current is None:
            raise RuntimeError("UtteranceBuffer.add() 前必须先 begin()")
        return self.current.add(
            text, now=now, voiced_ms=voiced_ms, pause_ms=pause_ms,
            last_voice_at=last_voice_at, explicit_end=explicit_end,
        )

    def due(self, now: float) -> bool:
        if self.current is None:
            return False
        if (now - self.current.started_at) * 1000 >= self.max_utterance_ms:
            return True
        return self.current.wait_ms(now, self.policy) == 0

    def take(self) -> tuple[str, str, str] | None:
        """取出 ``(input_id, text, turn_id)`` 并清空；没有内容时返回 None。"""
        current, turn_id = self.current, self.turn_id
        self.clear()
        if current is None or turn_id is None or not current.text:
            return None
        current.committed = True
        return current.input_id, current.text, turn_id

    def clear(self) -> None:
        self.current = None
        self.turn_id = None
