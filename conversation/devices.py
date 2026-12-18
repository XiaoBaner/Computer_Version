"""Dialogue-side view of the current, server-validated device snapshot."""

import re

_FIELDS = {
    "input_source": ("text", "voice"),
    "microphone": ("on", "off", "denied", "disconnected"),
    "speech_recognition": ("ready", "unavailable"),
    "camera": ("active", "off", "denied", "disconnected", "low"),
    "spoken_output": ("on", "off", "unavailable"),
}
_ASKS = re.compile(r"[?？]|吗|么|能不能|有没有|是否|可不可以|开(?:了|着)没|什么状态|怎么|为何|为什么")
_CLAUSES = re.compile(r"[^。！？!?；;，,\n]+[。！？!?；;，,]?")
_SENTENCES = re.compile(r"[^。！？!?；;\n]+[。！？!?；;]?")
_IMPLICIT_QUESTION_END = re.compile(r"(?<=吗)(?=\s*(?:我|你|现在))")
_PAST = r"(?:刚才|刚刚|上一轮|上轮|前一轮|上一次|上次)"
_CURRENT = r"(?:现在|目前|这轮|今天|这会儿)"
_PAST_LEAD = re.compile(rf"(?:在)?({_PAST})")
_ASK_LEAD = re.compile(r"^(?:请问|麻烦问一下)\s*")
_DIRECT_QUESTION_TRANSITION = re.compile(r"^(?:但(?:是)?|不过|可是|另外)(?=(?:我|你|现在|目前))")
_QUOTED_TEXT = re.compile(r'“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)')
_REPORTED_QUESTION = re.compile(
    r"(?:^|(?<=[。！？!?；;，,\n]))\s*"
    r"(?:我们?的?)?(?:老师|同学|同事|朋友|室友|家人|他|她|有人|别人|对方)"
    r"(?:刚才|刚刚|之前|昨天|又|还)?(?:问了?(?:我们?)?|追问(?:我们?)?|(?:跟我们?|对我们?)?说|提到)[，,:：]\s*"
    r"[^。！？!?；;\n]+?(?:[。！？!?；;]"
    r"|(?=[，,]\s*(?:但是?|不过)?我(?:现在|另外)?(?:想|要)问你)|$)"
)
_WORDING_REQUEST = re.compile(
    r"(?:这句(?:话)?|这个问题|这段话)[^，。！？!?；;\n]{0,8}(?:怎(?:么|样)|如何)(?:说|问|读|翻译)"
    r"|(?:^|(?<=[。！？!?；;\n]))\s*(?:请|帮我)?(?:翻译|改写|润色)(?:一下)?[：:]"
)
_MIC_NAME = r"(?:麦克风|话筒)"
_CAMERA_NAME = r"(?:摄像头|相机)"
_DEVICE_OWNER = r"(?:我的|你的|我这边的|你这边的|这个|这台)?"
_MIC_SUBJECT = rf"{_DEVICE_OWNER}{_MIC_NAME}"
_CAMERA_SUBJECT = rf"{_DEVICE_OWNER}{_CAMERA_NAME}"
_HEAR = r"听(?:到|见)"
_SEE = r"(?:看见|看到|拍到|拍下)"
_SWITCH = r"(?:打开|开启|开着|关掉|关上|关闭|启用|断开|开|关)"
_QUESTION_END = r"(?:了|过)?(?:吗|么|没|没有)?[？?]?"
_CONFIRM = r"(?:到底|真的|确实)?(?:有没有|是否|是不是|有没)?"
_PRIOR_SPEECH_LEAD = re.compile(rf"我{_PAST}说的(?:话|内容)")


def _past_subject(subject, *, implicit=False):
    subject = rf"(?:{subject})"
    before = subject + "?" if implicit else subject
    return rf"(?:{_PAST}(?:的)?{before}|{subject}{_PAST})"


def _current_subject(subject):
    subject = rf"(?:{subject})"
    return rf"(?:{subject}{_CURRENT}?|{_CURRENT}{subject}?)?"


_PAST_DEVICE_PERIOD = re.compile(
    rf"{_past_subject(_CAMERA_SUBJECT + '|' + _MIC_SUBJECT)}{_SWITCH}(?:的)?(?:时候|期间|那会儿)"
)
_CAMERA = re.compile(rf"{_CAMERA_NAME}|开镜|关镜|看(?:得到|得见|不见|见|到)(?:我|我的)")
_INPUT = re.compile(
    rf"{_current_subject('你')}(?:收到|接收|识别)(?:到|了)?(?:的)?(?:是)?"
    rf"(?:文字还是语音|语音还是文字){_QUESTION_END}"
    rf"|{_current_subject('你')}(?:能不能|能|可以|有没有|是否)?(?:看到|收到|接收|读到)(?:了)?"
    rf"我(?:刚才|刚刚|这轮)?(?:发|写)(?:的|来)?(?:文字|消息|问题){_QUESTION_END}"
    rf"|我这轮说的话(?:你)?(?:听到|听见|收到|识别到){_QUESTION_END}"
)
_PRIOR_SOURCE = re.compile(
    rf"{_past_subject('你', implicit=True)}(?:收到|接收|识别)(?:到|了)?(?:的)?(?:是)?"
    rf"(?:文字还是语音|语音还是文字){_QUESTION_END}"
)
_OUTPUT = re.compile(r"播报|扬声器|你(?:的)?声音|你.{0,5}(?:出声|念出来|读出来|说出声)")
_VOICE = re.compile(r"麦克风|话筒|语音|收音|打字|听(?:得到|得见|不见|见|到)(?:我|我的)")
_OUTPUT_CAPABILITY = re.compile(
    rf"{_current_subject('我')}(?:能不能|能|可以){_HEAR}你(?:说话|的声音){_QUESTION_END}"
)
_PRIOR_MIC = re.compile(rf"{_past_subject(_MIC_SUBJECT)}{_CONFIRM}{_SWITCH}{_QUESTION_END}")
_PRIOR_CAMERA_SWITCH = re.compile(rf"{_past_subject(_CAMERA_SUBJECT)}{_CONFIRM}{_SWITCH}{_QUESTION_END}")
_PRIOR_CAMERA = re.compile(
    rf"{_past_subject('你|' + _CAMERA_SUBJECT)}{_CONFIRM}(?:能不能|能|可以)?{_SEE}(?:了)?"
    rf"(?:我(?:了)?|(?:我的)?画面|什么(?:画面)?)?{_QUESTION_END}"
    rf"|你(?:有没有|是否)?拍(?:到|下)(?:了)?我{_QUESTION_END}"
)
_PRIOR_PLAYBACK_SWITCH = re.compile(
    rf"{_past_subject('(?:语音)?播报|扬声器')}{_CONFIRM}{_SWITCH}{_QUESTION_END}"
)
_PRIOR_PLAYBACK = re.compile(
    rf"{_past_subject('你', implicit=True)}{_CONFIRM}(?:实际)?(?:播报|播放|播出|出声|念出来|读出来)(?:了)?"
    rf"(?:声音|语音|(?:什么|哪段)(?:声音|语音|内容)?)?{_QUESTION_END}"
    rf"|{_past_subject('我')}(?:能|有没有)?{_HEAR}你(?:说话|的声音){_QUESTION_END}"
)
_PRIOR_HEARING = re.compile(
    rf"{_past_subject('你')}{_CONFIRM}(?:能)?{_HEAR}(?:了)?"
    rf"(?:我(?:说话|说的(?:话|内容)|的(?:语音|声音))?|声音|语音)?{_QUESTION_END}"
    rf"|{_past_subject('我')}说的(?:话|内容)(?:你)?{_CONFIRM}(?:{_HEAR}|收到|识别到){_QUESTION_END}"
)
_CURRENT_RECEIPT = re.compile(rf"(?:你)?(?:这轮)?{_HEAR}(?:了)?我(?:说话|的声音)?{_QUESTION_END}")
_TWO_WAY_VOICE = re.compile(
    rf"{_current_subject('我(?:们)?|你|这个(?:页面|系统|会话)')}"
    rf"(?:能不能|能否|能|可不可以|可以|支不支持|是否支持|支持)(?:用)?"
    rf"(?:双向语音(?:聊天|通话)?|语音(?:聊天|通话)){_QUESTION_END}"
    rf"|双向语音(?:现在|目前)?(?:能不能用|能用|可用|开着|打开|开启){_QUESTION_END}"
)
_TWO_WAY_EXCHANGE = re.compile(
    r"(?:^|[。！？!?；;，,\n])\s*(?:"
    rf"你(?:能)?{_HEAR}我(?:[，,]|(?:吗|么)?[？?])\s*我(?:也|又)?(?:能)?{_HEAR}你"
    rf"|我(?:能)?{_HEAR}你(?:[，,]|(?:吗|么)?[？?])\s*你(?:也|又)?(?:能)?{_HEAR}我"
    rf"){_QUESTION_END}\s*$"
)
_DEVICE_STATUS_QUESTION = re.compile(
    rf"(?:(?:我(?:这边)?|你(?:这边)?)?{_CURRENT})?{_DEVICE_OWNER}"
    rf"(?:{_MIC_NAME}|{_CAMERA_NAME}|语音识别|(?:语音)?播报|扬声器)"
    r"(?:的)?(?:权限|开关|画质)?(?:当前|这次|现在|已经|还|是否|是不是|有没有|能不能|能否|有|被){0,5}"
    rf"(?:{_SWITCH}|工作|用|可用|连接|授权|拒绝|画质|(?:是)?什么状态){_QUESTION_END}$"
)
_DIRECT_CAPABILITY_QUESTION = re.compile(
    rf"{_current_subject('你|这个(?:页面|系统|会话)')}"
    r"(?:能不能|能否|能|可不可以|可以|是否|只(?:能|会)|支持)"
    rf"(?:(?:接收|收到|识别)(?:实时)?(?:我的)?语音(?:输入)?|(?:用)?(?:语音(?:输入|交流)?|打字)|收音|"
    rf"{_HEAR}我(?:说话|的声音)?|(?:看见|看到|看得见|看得到)我(?:本人)?|"
    rf"(?:{_SWITCH})(?:我的|你的)?(?:{_CAMERA_NAME}|{_MIC_NAME})|"
    rf"(?:语音)?(?:播报|出声|发声|出声回复|出声说话)){_QUESTION_END}"
    rf"|你(?:听不听得见|看不看得见)我{_QUESTION_END}"
)


_PRIOR_PATTERNS = (
    (_PRIOR_MIC, "prior_microphone"),
    (_PRIOR_CAMERA_SWITCH, "prior_camera_switch"),
    (_PRIOR_CAMERA, "prior_camera"),
    (_PRIOR_PLAYBACK_SWITCH, "prior_playback_switch"),
    (_PRIOR_PLAYBACK, "prior_playback"),
    (_PRIOR_HEARING, "prior_hearing"),
)

# These statements require the current connection's state or claim the assistant
# directly observed the user. Give device status through the fixed status path.
_UNSUPPORTED_CLAIM = re.compile(
    r"我(?:们)?(?:现在|目前|这边|暂时)?(?:只(?:能|会|支持|有)|仅(?:能|支持))"
    r"(?:通过|用)?(?:打字|文字|文本)(?:(?:与|和)你)?(?:交流|聊天|输入|回复)?"
    r"|我(?:现在|目前|完全|本身|暂时)?(?:不能|无法|不支持)(?:用)?语音(?:交流|聊天|输入|回复)"
    r"|我(?:(?:现在|刚才|刚刚|能|可以|直接|已经|清楚)){0,3}"
    r"(?:(?:通过|用|从)(?:麦克风|话筒|摄像头|相机))?"
    r"(?:看见|看到|看得见|看得到|观察到|拍到|拍下)(?:了)?(?:你|用户)(?!说|写|提到|发来)"
    r"|我(?:刚才|已经|已|能|可以|清楚){0,3}(?:听到|听见|听得见|听得到|听清)(?:了)?你"
    r"(?:的(?:语音|声音)|(?:在)?说话|说的|(?=[。！？!?，,；;]|$))"
    r"|我(?:刚才|已经|已|能|可以|清楚){0,3}收到(?:了)?你的(?:语音|声音)"
    r"|我(?:现在|刚才|已经|已)(?:用|通过)语音(?:回复|回答|回应|播报)(?:了)?(?:你)?"
    rf"|(?:^|[。！？!?；;，,])\s*(?:{_PAST}我?|我?(?:{_PAST}|已经|已))"
    r"(?:已经|已)?(?:给你)?(?:播报|播出|播放)(?:了)?(?:声音|语音|音频)?(?=[。！!；;]|$)"
    r"|你(?:现在|刚才|已|已经|肯定|一定|会|能){1,3}"
    r"(?:听到|听见)(?:了)?(?:我(?:的)?(?:语音|声音|播报)|(?:语音|声音|播报))"
    r"|我(?:可以|能|已经|已|刚才|正在)(?:帮你|为你)?"
    r"(?:控制|开启|打开|关闭|关掉)(?:你(?:的)?|当前|这次)?(?:麦克风|话筒|摄像头|相机)"
    r"|(?:麦克风|摄像头|话筒)权限(?:现在|目前|已经|已)?(?:被拒绝|未授权|授权成功|授权失败)"
    r"|(?:你(?:的)?|当前|这次|本次|现在|刚才|已经)"
    r"[^。！？!?；，、]{0,18}(?:麦克风|话筒|摄像头|相机|语音识别|播报)"
    r"(?:目前|现在|全都|都|均|已|已经|仍然|并|就|被){0,3}"
    r"(?:没(?:有)?开启|未开启|未打开|未授权|开启|打开|关闭|断开|断线|可用|不可用|暂不可用|正常|"
    r"授权(?:成功|失败)|被拒绝|被禁用)"
    r"|(?:这次|当前|现在)(?:没有|未取得)(?:麦克风|摄像头)权限"
)

_DIRECT_STATUS_CLAIM = re.compile(
    rf"(?:^|[。！？!?；;，,])\s*(?:当前|目前|现在|这次|本次|你的|本会话|{_PAST})?"
    r"(?:麦克风|话筒|摄像头|相机|语音识别|播报|扬声器)"
    rf"(?:的)?(?:开关|权限)?(?:现在|当前|已|已经|被|设置为|{_PAST}){{0,3}}"
    r"(?:开启|打开|开着|开了|关了|关掉|关闭|断开|已停用|没开启|未开启|"
    r"未授权|被拒绝|可用|正常|暂不可用|不可用|正在录音|授权成功|授权失败)"
    r"|(?:^|[。！？!?；;，,])\s*(?:当前|目前|现在|这里|本会话)(?:系统|会话)?"
    r"(?:只(?:能|支持)|仅(?:能|支持))(?:用|通过)?(?:打字|文字|文本)"
)
_BARE_CLAIM = re.compile(
    rf"(?:^|[。！？!?；;，,])\s*(?:{_PAST}我?|我?(?:{_PAST}|已经|已)?)"
    r"(?:听见|听到|看见|看到|播报|播放|播出)(?:了)?(?:[。！？!?；;，,]|$)"
)

_MIC = {
    "off": "这次麦克风没开启。",
    "denied": "这次没有麦克风权限。",
    "disconnected": "当前麦克风已断开。",
}
_CAMERA_STATUS = {
    "active": "当前摄像头可用。",
    "off": "这次摄像头没开启。",
    "denied": "这次没有摄像头权限。",
    "disconnected": "当前摄像头已断开。",
    "low": "当前摄像头画质不足。",
}
_SPEECH = {
    "on": "当前已打开语音播报选项。",
    "off": "当前语音播报已关闭。",
    "unavailable": "当前语音播报暂不可用。",
}
_TEXT_OPTION = "你可以继续用文字交流。"


def snapshot(value):
    """Keep known statuses only. Missing or invalid data remains unknown."""
    data = value if isinstance(value, dict) else {}
    return {name: data[name] if data.get(name) in allowed else "unknown"
            for name, allowed in _FIELDS.items()}


def _clauses(text):
    """Carry a time or prior-utterance lead to the next clause in the same question."""
    prefix = ""
    for part in _CLAUSES.findall(text):
        clause = part.strip().rstrip("。！!；;，,")
        clause = _DIRECT_QUESTION_TRANSITION.sub("", clause)
        clause = _ASK_LEAD.sub("", clause)
        lead = _PAST_LEAD.fullmatch(clause)
        if part.endswith(("，", ",")):
            if lead or _PAST_DEVICE_PERIOD.fullmatch(clause):
                prefix = lead[1] if lead else "刚才"
                continue
            if _PRIOR_SPEECH_LEAD.fullmatch(clause):
                prefix = clause
                continue
        if re.search(_CURRENT, clause):
            prefix = ""
        yield prefix + clause
        prefix = ""


def _prior_kind(clause):
    return next((kind for pattern, kind in _PRIOR_PATTERNS if pattern.fullmatch(clause)), None)


def _question_text(text):
    """Remove quoted questions and wording examples before reading device intent."""
    text = _REPORTED_QUESTION.sub("。", _QUOTED_TEXT.sub("。", text))
    if not _WORDING_REQUEST.search(text):
        return text
    remaining = []
    for sentence in _SENTENCES.findall(text):
        wording = _WORDING_REQUEST.search(sentence)
        if wording is None:
            remaining.append(sentence)
        elif remaining and not sentence[:wording.start()].strip(" ，,"):
            # A separate “how do I say that?” refers to the preceding example.
            remaining.pop()
    return "".join(remaining)


def _question_kind(text):
    # Match only the clause asking about this device. A time marker in an
    # unrelated clause cannot turn a current question into a historical one.
    text = _question_text(text)
    exchange = _TWO_WAY_EXCHANGE.search(text)
    if exchange and _ASKS.search(exchange[0]):
        return "two_way_voice"
    sentences = [question for sentence in _SENTENCES.findall(text)
                 for question in _IMPLICIT_QUESTION_END.split(sentence)]
    for sentence in reversed(sentences):
        exchange = _TWO_WAY_EXCHANGE.search(sentence)
        if exchange and _ASKS.search(exchange[0]):
            return "two_way_voice"
        for clause in reversed(tuple(_clauses(sentence))):
            if not _ASKS.search(clause):
                continue
            prior = _prior_kind(clause)
            if prior:
                return prior
            if _PRIOR_SOURCE.fullmatch(clause):
                return "prior_source"
            if _INPUT.fullmatch(clause):
                return "source"
            if _CURRENT_RECEIPT.fullmatch(clause):
                return "voice_receipt"
            if _TWO_WAY_VOICE.fullmatch(clause):
                return "two_way_voice"
            if _OUTPUT_CAPABILITY.fullmatch(clause):
                return "output"
            if _DEVICE_STATUS_QUESTION.fullmatch(clause) or _DIRECT_CAPABILITY_QUESTION.fullmatch(clause):
                if _CAMERA.search(clause):
                    return "camera"
                if _OUTPUT.search(clause):
                    return "output"
                if _VOICE.search(clause):
                    return "voice"
    return None


def _voice_status(state):
    microphone = state["microphone"]
    recognition = state["speech_recognition"]
    if microphone in _MIC:
        return _MIC[microphone]
    if microphone == "on" and recognition == "ready":
        return "当前麦克风已开启，语音识别可用。"
    if microphone == "on" and recognition == "unavailable":
        return "当前麦克风已开启，语音识别暂不可用。"
    if microphone == "on":
        return "当前麦克风已开启，暂时无法确认语音识别状态。"
    if recognition == "unavailable":
        return "当前语音识别暂不可用。"
    return "我目前无法确认这次会话的麦克风和语音识别状态。"


def answer(text, state):
    """Answer a direct device question without asking a model to infer state."""
    kind = _question_kind(text)
    if kind is None:
        return None
    if kind == "source":
        source = state["input_source"]
        if source == "text":
            return ("这轮收到的是文字输入。",)
        if source == "voice":
            return ("这轮收到的是语音转写。",)
        return ("我目前无法确认这轮输入的来源。",)
    if kind == "prior_microphone":
        return ("我无法确认刚才麦克风是否开启。", _TEXT_OPTION)
    if kind == "prior_camera_switch":
        return ("我无法确认刚才摄像头是否开启。", _TEXT_OPTION)
    if kind == "prior_camera":
        return ("我无法确认刚才的摄像头画面。", _TEXT_OPTION)
    if kind == "prior_playback_switch":
        return ("我无法确认刚才是否开启了语音播报。", _TEXT_OPTION)
    if kind == "prior_playback":
        return ("我无法确认刚才有没有实际播放。", _TEXT_OPTION)
    if kind == "prior_hearing":
        return ("我无法确认刚才的语音是否被接收。", _TEXT_OPTION)
    if kind == "prior_source":
        return ("我无法确认先前那轮输入的来源。", _TEXT_OPTION)
    if kind == "voice_receipt":
        if state["input_source"] == "voice":
            return ("这轮收到的是语音转写。",)
        return ("我无法确认刚才的语音是否被接收。", _TEXT_OPTION)
    if kind == "camera":
        sentence = _CAMERA_STATUS.get(state["camera"], "我目前无法确认摄像头的状态。")
        return sentence, _TEXT_OPTION
    if kind in ("output", "two_way_voice"):
        output = _SPEECH.get(state["spoken_output"], "我目前无法确认语音播报的状态。")
        if kind == "two_way_voice":
            return _voice_status(state), output
        return output, _TEXT_OPTION
    sentence = _voice_status(state)
    if state["microphone"] == "on" and state["speech_recognition"] == "ready":
        return (sentence,)
    return sentence, _TEXT_OPTION


def unsupported_claim(text, question=""):
    return bool(
        _UNSUPPORTED_CLAIM.search(text)
        or _DIRECT_STATUS_CLAIM.search(text)
        or (_BARE_CLAIM.search(text) and (
            _question_kind(question)
            or any(_prior_kind(clause) for clause in _clauses(question))
        ))
    )
