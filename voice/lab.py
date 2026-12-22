"""实验室 IndexTTS-2.5 流式 TTS（HTTP）。

云端 CosyVoice 的替代后端：模型和音色都放在实验室服务器（2×5090）上，
本机只发一句台词、收回裸 PCM。接口对外与 ``tts.synthesize`` 完全一致，
``app/media.py`` 按 ``PSYCHE_TTS_BACKEND=lab`` 选择它，上层无需感知。

    synthesize(text, voice_style, cancelled, *, voice, extra, speech_rate)
        -> Iterator[(pcm_s16le, 22050)]

为什么是 22050：IndexTTS 的原生采样率。``media.stream_sentence`` 已放行这个
采样率，浏览器按 ``reply.audio.sample_rate`` 解码，不需要在上层重采样。

情绪方案（2026-12-02 用户定稿）：
  * 三个音色**每个语调都带感情向量**，不再有 emo=None 的请求；参考音决定
    主要音色，向量只做小幅修饰；
  * **逐句选情绪**：安慰/道歉用 calm，玩笑/被夸用轻 happy，意外用
    surprised；没有线索才退回整轮语调。陪伴系统以安慰贴心为主，自动档不会
    给对白套 sad/angry/afraid 等重情绪，8 维其余情感只通过 ``emotion=``
    显式调用；
  * 小红 B、小优 13 用零样本，小卡 01 用 LoRA 合并模型（服务端按音色切换，
    并给小卡固定 ×1.2 的时长补偿）；小奥 ao、小林 lin 是男声零样本，
    服务端需同时支持这两个音色，本模块只传 voice id；
  * 强度沿用试听选中的 calm 0.24（alpha 0.4 × 服务端 0.6 权重），不同语调
    略有差异；neutral/steady 也给一点 calm，避免“干声”回到试听前的状态。

实验室的 8430 只对 SSH 开放，所以默认地址是**本机隧道**的端口：
``tools/lab_tts_tunnel.py`` 把 ``127.0.0.1:8430`` 转到服务器的 8430，应用只连本机。

地址与令牌都从环境变量读，不写进仓库：
  PSYCHE_TTS_URL    默认 http://127.0.0.1:8430（SSH 隧道）
  PSYCHE_TTS_TOKEN  服务端设置了 PSYCHE_TTS_TOKEN 时才需要
"""

from __future__ import annotations

import json
import os
import queue
import re
import threading
import urllib.error
import urllib.parse
import urllib.request
from time import monotonic
from typing import Callable, Iterator

from .catalog import VOICE_ROLE_GROUP

SAMPLE_RATE = 22050

# 试听后“语速有一点点慢”：与云端 ``tts.BASE_SPEECH_RATE`` 对齐，统一提 1.05×。
# 用户偏好 ``speech_rate`` 的语义不变（0.85/1.0/1.15），只在发往服务端时乘一次，
# 避免上层已经按偏好降速后又被悄悄放大。
BASE_SPEECH_RATE = 1.05

# 2026-12-09 试听定稿：小卡的 LoRA 模型本身偏快。服务端对 01 还会再乘固定
# ×1.2，这里再给小卡一个音色内时长系数，使常速（speech_rate=1.0）的最终
# duration_factor = 1.30 —— 用户在六档试听里选定的速度，约 4.6 字/秒，
# 接近小红的 4.7，明显低于原来线上 01 的约 5.3–6.9 字/秒。
# 只作用于 01，小红和小优 的语速语义不变。
VOICE_DURATION_SCALE = {"01": 1.1375}

# 五个音色与人设一一对应，和云端版本同名，页面换音色时只传 id。
# 前三个是女声；ao/lin 是男角色专用的男声（前端按角色限定可选范围）。
VOICES = {"B": "小红", "01": "小卡", "13": "小优", "ao": "小奥", "lin": "小林"}

# 语调 → (情绪名, alpha)。alpha 再乘服务端向量里的 0.6 权重，得到最终强度。
# 每个语调都带向量（用户 2026-12-02 定稿）；neutral/steady/soft 用轻 calm，
# gentle/check_in 用 calm 收住语速与尾音，light/warm 给一点 happy，
# practice 保持鼓励感但不甜。
# 字面“哈哈/嘿嘿/呵呵”在 IndexTTS 里会被念成两个字，三个音色都不自然。
# 用户 2026-12-02 试听 30 条候选后，只认可“快乐参考音”这一条；因此带笑声
# 的句子改走 emo_audio_prompt，不再用 happy 向量。参考音放在服务端
# EMO_REFS 目录，客户端只传文件名。
LAUGH_CUES = ("哈哈", "嘿嘿", "呵呵")
LAUGH_EMO_AUDIO = "happy_s11.wav"

STYLE_EMO: dict[str, tuple[str | None, float]] = {
    # 合同层的四个语调
    "neutral": ("calm", 0.30),
    "gentle": ("calm", 0.35),
    "practice": ("calm", 0.30),
    "check_in": ("calm", 0.40),
    # 非合同语调（试听/离线可用）
    "light": ("happy", 0.30),
    "steady": ("calm", 0.30),
    "soft": ("calm", 0.30),
    "warm": ("happy", 0.20),
    # 8 维情感的其余六种；不自动用于对白，只给显式调用方
    "happy": ("happy", 0.30),
    "sad": ("sad", 0.30),
    "angry": ("angry", 0.20),
    "afraid": ("afraid", 0.20),
    "disgusted": ("disgusted", 0.15),
    "melancholic": ("melancholic", 0.30),
    "surprised": ("surprised", 0.25),
}

# 逐句自动情绪（2026-12-02 用户要求）：不能整轮只用一种情绪，也不能把
# “生气/难过”硬套到安慰的话上。陪伴系统以安慰贴心为主，所以自动档只在
# calm/happy/surprised 里选；sad/angry/afraid 等只留给显式调用。
# 顺序即优先级：先安慰，再道歉，再惊讶/玩笑，最后才是温暖、鼓励、提问。
_COMFORT = ("没关系", "别急", "不急", "慢慢", "我在呢", "我在陪你", "陪着你",
            "辛苦", "抱抱", "歇一歇", "歇会儿", "歇一会儿", "先休息", "放松",
            "放心", "别怕", "不用怕", "会好的", "已经很好")
_APOLOGY = ("对不起", "抱歉", "不好意思", "是我不好", "怪我")
_SURPRISE = ("真的吗", "没想到", "居然", "竟然", "天哪")
_PLAYFUL = ("哈哈", "开玩笑", "逗你", "有趣", "好玩")
_WARM = ("谢谢你", "喜欢你", "想你", "真好", "可爱", "开心", "高兴", "温暖")
_PRAISE = ("很好", "真棒", "很棒", "进步", "不错", "你可以的", "做到了",
           "试试看", "加油")
_QUESTION = ("要不要", "好吗", "怎么样", "是不是", "呢？", "呢?", "？", "?")

LINE_RULES: tuple[tuple[str, tuple[str, ...], float], ...] = (
    ("calm", _COMFORT, 0.40),
    ("calm", _APOLOGY, 0.38),
    ("surprised", _SURPRISE, 0.20),
    ("happy", _PLAYFUL, 0.25),
    ("happy", _WARM, 0.15),
    ("happy", _PRAISE, 0.18),
    ("calm", _QUESTION, 0.35),
)

AUTO_EMOTIONS = frozenset({"calm", "happy", "surprised"})

# 引号内的内容常是转述/引用（“他说‘哈哈’，我却难受”），不是说话人此刻的
# 情绪。先做等长遮蔽再匹配线索词，位置和标点保持不变。
_QUOTE_PAIRS = {"“": "”", "‘": "’", "「": "」", "『": "』", '"': '"'}
_NEGATION_CHARS = "不没别无非未莫勿"
# 否定词和情绪线索之间允许出现的“程度/判断/假装”类填充字。
# “不用假装开心”“没有觉得好玩”“不是很开心”“不觉得这很好玩”都算否定。
_NEGATION_FILLERS = "太很挺算是就会要想用该假装作觉得有在能可以真的一直么怎那样把给对说讲来去这那件种样"
_CLAUSE_BREAKS = frozenset("，,。！？!?;；：:")
_CONTRAST_BREAK = re.compile(r"但|却|不过|可是|然而")
_NEGATION_WINDOW = 8
_SUBJECTS = re.compile(
    r"我|我们|咱们|你|您|你们|他|她|他们|她们|别人|对方|人家|有人|隔壁|"
    r"老师|同学|朋友|家人|同事|室友|妈妈|爸爸|家长|孩子|儿子|女儿"
)
# “他说你哈哈大笑”里最后一个主语是“你”，但整句是转述，不是说话人
# 自己在笑；主语前出现第三人称 + 言说动词时按他人转述处理。
# “听说/据说”没有明示主语，同样属于转述来源。
_REPORTED_SPEECH = re.compile(
    r"(?:他|她|他们|她们|别人|对方|人家|有人|隔壁|老师|同学|朋友|家人|同事|室友|妈妈|爸爸|家长)"
    r"(?:说|告诉|讲|问|提到)"
    r"|(?:听说|据说|听人说|听别人说)"
)
# 媒体里的笑声不是说话人此刻的情绪；只有媒体明确作为笑声来源时才判他人。
# “看电影很开心”“听广播特别高兴”仍以说话人为主体。
_MEDIA_SOURCE = re.compile(
    r"(?:电视|广播|节目|电影|视频|录音|收音机|手机里|网上|新闻|小说里|书里|剧里)"
    r"(?:里|中|上)?[^，,。！？!?；;]{0,8}"
    r"(?:有人|大家|观众|主持|演员|别人|传来|传出|在放|在播|在笑|的笑声|笑声)"
)
_THIRD_PERSON = frozenset({
    "他", "她", "他们", "她们", "别人", "对方", "人家", "有人", "隔壁",
    "老师", "同学", "朋友", "家人", "同事", "室友",
    "妈妈", "爸爸", "家长", "孩子", "儿子", "女儿",
})


def _spoken(text: str) -> str:
    """把成对引号内的文字替换成等长占位符；未闭合的引号遮蔽到句尾。"""
    chars = list(text)
    opening = None
    for index, char in enumerate(text):
        if opening is None:
            if char in _QUOTE_PAIRS:
                opening = index
        elif char == _QUOTE_PAIRS[text[opening]]:
            for pos in range(opening, index + 1):
                if not chars[pos].isspace():
                    chars[pos] = "〇"
            opening = None
    if opening is not None:
        for pos in range(opening, len(chars)):
            if not chars[pos].isspace():
                chars[pos] = "〇"
    return "".join(chars)


def _clause_start(text: str, start: int) -> int:
    index = start - 1
    while index >= 0 and text[index] not in _CLAUSE_BREAKS:
        index -= 1
    return index + 1


def _negation_is_word_internal(text: str, index: int) -> bool:
    """“特别/告别/区别/类别/性别/级别/别人/别的”里的“别”不是否定。"""
    char = text[index]
    if char == "未":
        return index + 1 < len(text) and text[index + 1] == "来"
    if char != "别":
        return False
    previous = text[index - 1] if index else ""
    following = text[index + 1] if index + 1 < len(text) else ""
    # 空字符串对任何字符串都是子串；窗口在句首截断时不能因此把“别”判成词内。
    return bool(previous and previous in "特告区类性级个分差派离") or bool(
        following and following in "人的致")


def _negated(text: str, start: int) -> bool:
    """线索词是否处在否定范围内。

    只看同一分句、线索词前 8 个字；中间只能是程度/判断类填充字。
    “忍不住开心”的“住”不算填充字，所以仍然算开心。出现两个否定词
    按双重否定处理（“不能不开心”“不是不开心”）。
    """
    begin = max(_clause_start(text, start), start - _NEGATION_WINDOW)
    window = text[begin:start]
    for match in _CONTRAST_BREAK.finditer(window):
        # “但/却”之后是新分句，前面的否定不再作用。
        window = window[match.end():]
    # “这没什么好高兴的”里否定词和线索词之间是“什么好”，不是程度填充字。
    if re.search(r"没(?:什么|啥)(?:好|可)?$", window):
        return True
    # “未来很开心”里的“未”是词的一部分，不是否定；只排除这一种常见组合。
    positions = [index for index, char in enumerate(window)
                 if char in _NEGATION_CHARS
                 and not _negation_is_word_internal(window, index)]
    if not positions:
        return False
    if len(positions) >= 2:
        span = window[positions[0]:positions[-1] + 1]
        # 只有这些固定组合是双重否定（“不能不开心”＝可以开心）；
        # “别不开心”“不要不开心”仍是在劝人别难过，按否定处理。
        return not re.fullmatch(r"不是不|并不是不|并非不|不能不|不得不|不会不|没有不", span)
    return all(char in _NEGATION_FILLERS for char in window[positions[0] + 1:])


def _other_subject(text: str, start: int) -> bool:
    """线索词前最后一个主语是不是第三人称（“你说他哈哈大笑”是转述）。"""
    begin = _clause_start(text, start)
    window = text[max(begin, start - 12):start]
    subjects = list(_SUBJECTS.finditer(window))
    # “老师让我说开心的事”是转述请求，不是说话人此刻开心；“他说的话让你
    # 这么开心”里情绪主体仍是“你”，保留原来的因果分支。
    if subjects and re.search(r"让|使|令", window):
        # “我朋友让我说开心的事”里第三个主语才是转述人，不能只看第一个。
        if (any(subject.group() in _THIRD_PERSON for subject in subjects)
                and re.search(r"(?:让|使|令)(?:我|我们)(?:说|讲|问|告诉|提|聊|写|读|念)",
                              window)):
            return True
        return False
    # 先认转述：“他说我被老师逗得哈哈大笑”仍是转述，不是说话人自己的情绪。
    if _REPORTED_SPEECH.search(window):
        return True
    # “老师被我逗得……”：笑的人是老师；“老师把我逗得……”仍是说话人在笑。
    if re.search(
            r"(?:他|她|他们|她们|别人|对方|人家|有人|隔壁|老师|同学|朋友|家人|同事|"
            r"室友|妈妈|爸爸|家长|孩子|儿子|女儿)(?:被|让|给)(?:我|我们)",
            window):
        return True
    # 被动句：“我被老师逗得哈哈大笑”里情绪主体是“我”，不是老师。
    if re.search(r"(?:我|我们)被", window):
        return False
    if _MEDIA_SOURCE.search(window):
        return True
    if subjects and subjects[-1].group() in _THIRD_PERSON:
        return True
    return False


# “开心不起来/高兴不了”是否定在线索词之后；前置窗口覆盖不到。
_POST_NEGATION = re.compile(r"^(?:不起来|不了|不出来|不到(?:哪|哪里)去)")


def _post_negated(text: str, end: int) -> bool:
    return bool(_POST_NEGATION.match(text[end:end + 6]))


def _has_cue(text: str, cue: str, *, other_aware: bool = False) -> bool:
    """至少出现一次未被否定（且非转述他人）的线索词。"""
    start = text.find(cue)
    while start != -1:
        if (not _negated(text, start) and not _post_negated(text, start + len(cue))
                and not (other_aware and _other_subject(text, start))):
            return True
        start = text.find(cue, start + 1)
    return False


def line_emotion(text: str, voice_style: str) -> tuple[str, float]:
    """按这一句在说什么选情绪；没有线索时退回整轮语调的基线。

    安慰类如果和基线同为 calm，就沿用整轮语调的 alpha（neutral 0.30 /
    gentle 0.35 / check_in 0.40），这样逐句适配不会把三种语调抹平。
    """
    base_emotion, base_alpha = STYLE_EMO.get(voice_style, ("calm", 0.30))
    spoken = _spoken(text)
    for emotion, cues, alpha in LINE_RULES:
        # 高兴/惊讶类线索若来自“他说/她觉得”，不是说话人此刻的情绪。
        other_aware = emotion in ("happy", "surprised")
        if any(_has_cue(spoken, cue, other_aware=other_aware) for cue in cues):
            if emotion == "calm" and base_emotion == "calm":
                return emotion, base_alpha
            return emotion, alpha
    return base_emotion, base_alpha


DEFAULT_URL = "http://127.0.0.1:8430"
# 服务端返回的 X-Task-ID 是 uuid4().hex；只接受十六进制，防止拼进 URL 时注入。
_TASK_ID = re.compile(r"^[0-9a-f]{16,64}$")
# 实验室长句/男声首包实测接近 7–8 s，8 s 会误杀正常请求；
# 15 s 只是卡死兜底，外层 AUDIO_DEADLINE_SECONDS 再留 2 s 余量。
FIRST_PACKET_TIMEOUT_S = 15.0
# 单句上限：整段合成实测 RTF≈0.7–1.5，30 s 足够覆盖合同层最长一句。
CHUNK_TIMEOUT_S = 30.0


def _token() -> str:
    return os.environ.get("PSYCHE_TTS_TOKEN", "").strip()


def url() -> str:
    value = os.environ.get("PSYCHE_TTS_URL", DEFAULT_URL).rstrip("/")
    token = _token()
    parsed = urllib.parse.urlsplit(value)
    host = (parsed.hostname or "").lower()
    loopback = host in {"127.0.0.1", "localhost", "::1"}
    if token and parsed.scheme != "https" and not loopback:
        raise ValueError("PSYCHE_TTS_TOKEN 不允许发往非回环明文 HTTP；请改用 HTTPS 隧道")
    return value


def voices() -> tuple[dict[str, str], ...]:
    """与 tts.voices() 同形，只返回服务端真实健康且已部署的音色。

    目录以服务端 /health 为唯一事实源；未知音色（例如服务端只注册了
    B/01/13 时的 ao/lin）绝不在这里假装可用。
    """
    catalog, _ = voice_catalog(timeout_s=2.0)
    return tuple({"id": e["id"], "name": e["name"], "voice": e["voice"]}
                 for e in catalog if e["available"])


def health(timeout_s: float = 2.0) -> dict:
    with urllib.request.urlopen(url() + "/health", timeout=timeout_s) as r:
        return json.loads(r.read())


def voice_catalog(info: dict | None = None, timeout_s: float = 2.0):
    """返回 (catalog, health_info)。

    每条包含 id/name/voice/model/backend/ref/deployed/available/role_group/
    health/reason。可用必须是服务端 /health 明确 ok=true、loaded=true、
    worker 存活且该音色出现在 voices 清单里；拒绝把 HTTP 200 当作可用。
    """
    if info is None:
        try:
            info = health(timeout_s=timeout_s)
        except Exception as exc:
            info = {"ok": False, "loaded": False, "error": type(exc).__name__}
    if not isinstance(info, dict):
        info = {"ok": False, "loaded": False, "error": "invalid_health"}
    loaded_ok = info.get("ok") is True and info.get("loaded") is True
    queue = info.get("queue")
    worker_alive = queue.get("worker_alive") if isinstance(queue, dict) else None
    worker_ok = worker_alive is True
    ok = loaded_ok and worker_ok
    advertised = info.get("voices") if isinstance(info.get("voices"), dict) else {}
    models = info.get("models") if isinstance(info.get("models"), list) else None
    entries = []
    for vid, display in VOICES.items():
        meta = advertised.get(vid) if isinstance(advertised.get(vid), dict) else None
        deployed = meta is not None
        if deployed and models is not None:
            backend = meta.get("backend")
            deployed = not backend or backend in models
        available = bool(ok and deployed)
        if available:
            reason = None
        elif loaded_ok and not worker_ok:
            reason = "worker_not_alive"
        elif not ok:
            reason = "server_unhealthy"
        elif not deployed:
            reason = "not_deployed"
        else:
            reason = "unavailable"
        entries.append({
            "id": vid,
            "name": (meta or {}).get("name") or display,
            "voice": vid,
            "model": (meta or {}).get("backend") or None,
            "backend": (meta or {}).get("backend") or None,
            "ref": (meta or {}).get("ref") or None,
            "deployed": bool(deployed),
            "available": available,
            "role_group": VOICE_ROLE_GROUP.get(vid, "all"),
            "health": "ready" if available else ("degraded" if ok else "unavailable"),
            "reason": reason,
        })
    return entries, info


def _request(text: str, voice_style: str, voice: str | None,
             extra: str, speech_rate: float, emotion: str | None = None,
             alpha: float | None = None,
             stable: bool | None = None) -> urllib.request.Request:
    emo, emo_alpha = line_emotion(text, voice_style)
    if emotion is not None:
        emo = emotion
    if alpha is not None:
        emo_alpha = alpha
    # 字面笑声走成品情绪参考音；IndexTTS 规定它不能和 emo_vector 同用，
    # 所以这里同时把向量清空，服务端也以 emo_audio 为准。引用里的“哈哈”
    # 是转述，不触发笑声参考音。
    laugh = any(_has_cue(_spoken(text), cue, other_aware=True) for cue in LAUGH_CUES)
    if laugh:
        emo, emo_alpha = None, 1.0
    # IndexTTS 的 duration_factor 是时长倍数：<1 更快。用户语速 >1 时应缩短时长。
    factor = 1.0 / max(0.5, min(2.0, speech_rate * BASE_SPEECH_RATE))
    factor = min(2.0, factor * VOICE_DURATION_SCALE.get(voice or "B", 1.0))
    payload = {
        "text": text,
        "voice": voice or "B",
        "emo": emo,
        "alpha": emo_alpha,
        "duration_factor": round(factor, 3),
    }
    if laugh:
        payload["emo_audio"] = LAUGH_EMO_AUDIO
        # 用户选中的候选是采样解码；叠字的自动 beam 会把小卡的“哈哈”读成“啊”。
        if stable is None:
            payload["stable"] = False
        # 试听候选没有乘小卡 LoRA 的 ×1.2 时长补偿，成品按同一条件复现。
        if (voice or "B") == "01":
            payload["compensate"] = False
    if stable is not None:
        payload["stable"] = stable
    if extra:
        # 位置提示（“开口自然/收尾稳”）暂不映射到 2.5 的参数：它的情感只认
        # 向量或参考音，硬塞文字不如不加。保留字段以便服务端后续扩展。
        payload["extra"] = extra
    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    token = os.environ.get("PSYCHE_TTS_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return urllib.request.Request(url() + "/tts", data=body, headers=headers, method="POST")


def _close_quietly(response) -> None:
    try:
        response.close()
    except Exception:
        pass


def _cancel_remote(task_id: str) -> None:
    """尽力调用实验室队列的取消接口；失败不影响本地停播与字幕降级。"""
    req = urllib.request.Request(url() + f"/tts/{task_id}/cancel",
                                 data=b"", method="POST")
    token = os.environ.get("PSYCHE_TTS_TOKEN", "").strip()
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=1.0) as response:
            response.read(2048)
    except Exception:
        pass


def synthesize(
    text: str,
    voice_style: str = "neutral",
    cancelled: Callable[[], bool] | None = None,
    *,
    voice: str | None = None,
    extra: str = "",
    speech_rate: float = 1.0,
    emotion: str | None = None,
    alpha: float | None = None,
    stable: bool | None = None,
    timeout_s: float = CHUNK_TIMEOUT_S,
    first_packet_timeout_s: float = FIRST_PACKET_TIMEOUT_S,
) -> Iterator[tuple[bytes, int]]:
    """一句话进去，``(pcm, 22050)`` 陆续出来；``cancelled()`` 为真时立刻停。

    ``emotion``/``alpha`` 可绕过 ``voice_style`` 直接指定 8 维情感之一；
    ``stable`` 强制确定性 beam search（叠字默认自动启用）。
    """
    req = _request(text, voice_style, voice, extra, speech_rate,
                   emotion=emotion, alpha=alpha, stable=stable)
    chunks: queue.Queue[tuple[bytes, int] | Exception | None] = queue.Queue()
    stop = threading.Event()
    state = {"response": None, "task_id": None, "finished": False}

    def abort() -> None:
        """本地打断时立刻通知服务端，并在后台关闭阻塞中的读取。

        关闭 ``HTTPResponse`` 在 Windows 上可能等阻塞的 ``read1`` 返回，
        不能让它拖住生成器退出。先调用取消接口拿回执（快），再用后台线程
        关闭本地连接；即使 close 慢，也不影响字幕降级和上层继续工作。
        """
        task_id = state["task_id"]
        if task_id and _TASK_ID.match(task_id):
            _cancel_remote(task_id)
        response = state["response"]
        if response is not None:
            threading.Thread(target=_close_quietly, args=(response,),
                             daemon=True).start()

    def reader() -> None:
        try:
            with urllib.request.urlopen(req, timeout=max(timeout_s, first_packet_timeout_s)) as r:
                state["response"] = r
                task_id = r.headers.get("X-Task-ID")
                state["task_id"] = task_id
                if stop.is_set() and task_id and _TASK_ID.match(task_id):
                    # 首包到达前生成器已退出（上层降级取消），当时 abort() 还没拿到
                    # task_id；在这里补发远端取消，别让队列继续合成没人要的音频。
                    _cancel_remote(task_id)
                rate = int(r.headers.get("X-Sample-Rate") or SAMPLE_RATE)
                # 必须用 read1：read(n) 会一直等满 n 字节才返回，首包会被整句拖住。
                read = getattr(r, "read1", r.read)
                while not stop.is_set():
                    data = read(4096)
                    if not data:
                        break
                    chunks.put((data, rate))
            chunks.put(None)
        except Exception as exc:  # 连接拒绝、超时、5xx 都走这一条
            chunks.put(exc)
        finally:
            state["response"] = None

    threading.Thread(target=reader, daemon=True).start()

    got_first = False
    deadline = monotonic() + first_packet_timeout_s
    tail = b""  # 奇数字节先攥着，和下一块拼起来
    try:
        while not (cancelled and cancelled()):
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise TimeoutError("TTS 音频流超时" if got_first else "TTS 首包超时")
            try:
                item = chunks.get(timeout=min(remaining, 0.05))
            except queue.Empty:
                continue
            if item is None:
                if tail:
                    # 服务端理论上按整采样输出；万一流尾还剩 1 字节，补零凑成完整采样，
                    # 不能把奇数字节交给上层（media 会判 invalid PCM）。
                    yield tail + b"\x00", SAMPLE_RATE
                state["finished"] = True
                return
            if isinstance(item, Exception):
                raise item
            data, rate = item
            if cancelled and cancelled():
                return
            got_first = True
            deadline = monotonic() + timeout_s
            data = tail + data
            even = len(data) - (len(data) % 2)
            tail = data[even:]
            if even:
                yield data[:even], rate
    finally:
        stop.set()
        if not state["finished"]:
            abort()


def synthesize_text(text: str, voice_style: str = "neutral", **kw) -> bytes:
    """整段 PCM，给测试/离线用。"""
    return b"".join(chunk for chunk, _ in synthesize(text, voice_style, **kw))
