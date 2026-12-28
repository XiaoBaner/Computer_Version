"""流式 TTS：一句已审核的台词进去，音频块陆续出来。

为什么必须流式：全双工的耳朵等不了整句。整句合成要等整句算完才出声，实测首包
会拖到 2 秒以上；这边用百炼的 WebSocket 流式接口，首包通常在 700–900 ms，
之后按语速连续下行，浏览器那边可以边收边播、随时被打断。

对外只有一个函数，签名按 docs/weekend-modules.md 第 3 节：

    synthesize(text, voice_style, cancelled) -> Iterator[(bytes, int)]

产出的是**裸 PCM**（s16le、单声道）和它的采样率，不含 WAV 头——协议里的
reply.audio.data 要的就是这个，由陈尧武适配 base64 与分片编号。

凭据默认复用通用配置。PSYCHE_TTS_CREDS 可单独指定语音 CSV，始终优先。
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
import queue
import threading
from pathlib import Path
from time import monotonic
from typing import Callable, Iterator, NamedTuple, Sequence

STATE = Path.home() / ".cache" / "voice-cloud" / "voices.json"

SAMPLE_RATE = 24000  # 下行统一 24 kHz，浏览器按这个数解码

# 试听后觉得整体偏慢：在不改用户偏好（speech_rate_factor 的 0.85/1.0/1.15）
# 的前提下统一提一点。只乘在发往服务端的那一次，偏好本身的语义不变。
BASE_SPEECH_RATE = 1.05


def _effective_rate(rate: float) -> float:
    """把用户偏好 × 基线倍率，并夹在 CosyVoice 合法的 0.5–2.0 内。"""
    return max(0.5, min(2.0, rate * BASE_SPEECH_RATE))

# 语调 → 指令。前四个是对话合同（conversation/service.py）唯一允许的取值，
# 后四个是给试听/离线成品用的扩展，模型不会产出它们。
#
# 2026-11-29：去掉“气声多一点”“几乎耳语”这类指令。实测它们会让复刻音色的
# 辅音变糊（用户反馈“吐字极度不清晰”），情绪也没更真。现在统一要求
# “吐字清楚、不要气声、不要拖长音”，情绪只靠语气和速度表达。
# 2026-12-01：试听对照后把「情感强度」写进语调本身。云端的 v3.5 没有独立
# emotion 参数，情感只能靠 instruction；实测「带一点心疼」这类弱措辞几乎不动
# 基频（3.29→3.40 半音），而「情感强度 8/10：难过、心疼、克制」能听出差别。
# 强度按场景分档：check_in 8、gentle 6、practice 5，避免所有话都一个情绪。
# 官方建议 instruction ≤100 字符（汉字按 2 计）；这里和情景拼起来约 60 字，
# 本机 SDK 实测可过，但不要再往里堆长句。
STYLE_PROMPT = {
    # 用户试听后选的方向：保留清楚吐字，同时给足语气起伏（不要播报腔）。
    "neutral": "像和身边的朋友聊天，轻重自然，词组连贯，吐字清楚，不要播报腔",
    "gentle": "情感 6/10：温和耐心，轻声接话，语气柔和，吐字清楚，不要气声或叹气",
    "practice": "情感 5/10：自然从容，像在当面示范，词组连贯，重点清楚，别念稿",
    "check_in": "情感 8/10：先心疼、担心，再稳下来；语调有起伏，重点词往上带；吐字清楚，不要气声",
    "light": "语气轻快自然，带一点笑意，吐字清楚；有轻重起伏，不要播报腔",
    "steady": "声音稳、自然，不急不拖，吐字清楚；语气有起伏，不要播报腔",
    "soft": "轻一点说，但每个字都清楚；语气柔和有起伏，不要气声",
    "warm": "温暖自然，带一点笑意，吐字清楚；语气有起伏，不要播报腔",
}

# 情景指令：同一个 voice_style 在不同场合该怎么说。合同层只有四种语调，
# 单靠它做不出“安慰崩溃”和“日常闲聊”的区别，所以在这一层补情景。
# 每一项只用来说明「怎么开口、节奏和重音放哪」，不重复 STYLE_PROMPT 的音色要求。
SCENE_PROMPT = {
    "chat": "像平时聊天，句子之间留出自然的换气",
    # 不写“放慢语速”：上一轮实测这类词会把 7.4 s 的台词拖到 8.6 s（+13%），
    # 节奏交给 delivery_plan 的句间停顿，指令里只说说法方式。
    "soothe": "一句一句说，句尾收住，不急着给建议",
    "explain": "把信息分小段说清楚，重点词放慢一点，不要一口气念完",
    "encourage": "语气往上带一点，重点落在“可以”“试试”这类词上",
    "care": "声音放低但不虚，先确认对方的感受，再往下说",
    "celebrate": "跟着一起高兴，尾音自然上扬，但别喊",
    "boundary": "语气平和而确定，说“不”的时候不拖、不解释过多",
    "safety": "放慢、加重关键词，每一句都完整说完，不留半句",
    "settle": "先停半拍再开口，帮对方把情绪落到一句话上",
    "recap": "条理清楚，一条一条说，句与句之间停一下",
    "invite": "句尾留一点余地，像在等对方接话",
    "closing": "收束得干净，最后一句放稳，不要突然断掉",
}

# 四种合同语调的推荐情景。只是给显式调用方的便利表，_instruction 不会再自动追加
# （语调已带情感强度，自动叠加会超出官方 100 计数字符上限）。
STYLE_SCENE = {
    "neutral": "chat",
    "gentle": "soothe",
    "practice": "encourage",
    "check_in": "care",
}


class Delivery(NamedTuple):
    """一句话的发音参数：附加指令、句前停顿。语速不在这里改。"""

    extra: str
    pause_ms: int


def delivery_at(index: int, total: int) -> Delivery:
    """整轮第 index/total 句的发音参数；流式与批量共用同一位置规则。"""
    if total <= 1:
        extra = ""
    elif index == 0:
        # 位置提示也要短：官方 instruction 只有 100 计数字符，
        # 长句会把整条提示挤掉（_instruction 会退回不带提示的版本）。
        extra = "开口自然，别起太急"
    elif index >= total - 1:
        extra = "收尾稳，不拖长音"
    else:
        extra = ""
    return Delivery(extra, 0 if index == 0 else 120)


# Extra cues are constants, never user-controlled text. Keep the selected
# voice and numeric speed for an entire turn, varying pauses and phrasing.
_SPOKEN = {
    "chat": ("轻松接话，别拖音", "接着聊，尾音轻收", 95),
    "celebrate": ("笑着接话，轻快不喊", "延续笑意，放松收尾", 85),
    "explain": ("先说重点，连贯自然", "承接上句，突出新信息", 110),
    "soothe": ("放柔，轻轻接住", "语尾轻收，留点余地", 165),
    "encourage": ("自然开场，有信心", "重音清晰", 135),
    "invite": ("轻声等回应", "问句轻扬", 145),
}


def cloud_pause_limit(cue, rate):
    """Maximum exact-zero gap within chat PCM, in milliseconds."""
    normal_ms = {"chat": 220, "celebrate": 200, "explain": 235, "soothe": 305,
                 "encourage": 290, "invite": 280}.get(cue, 0)
    return round(normal_ms / min(1.0, max(0.5, rate)))


def spoken_delivery(text, style, cue, index, total):
    """Only approved text's punctuation and length affect the timing."""
    if cue not in _SPOKEN:
        return delivery_at(index, total)
    opener, follow, pause = _SPOKEN[cue]
    extra = opener if index == 0 else follow
    line = text.rstrip("”’」』）) ")
    if line.endswith(("？", "?")):
        extra = "句尾微扬，留余地"
        pause = max(pause, 145)
    elif style != "check_in" and len(line) <= 7 and cue in ("soothe", "chat"):
        extra = "轻声短应，一气连读" if cue == "soothe" else "轻快接话，不拉长"
        if index and cue == "chat":
            pause = 85
    elif index and len(line) <= 6 and cue not in ("soothe", "invite"):
        pause = min(pause, 85)
    elif index and index == total - 1 and cue == "explain":
        extra = "重音清楚，收尾稳"
    # The four styles have different instruction budgets.
    if _counted(STYLE_PROMPT.get(style, "") + "；" + extra) > 100:
        extra = "语尾轻收"
    return Delivery(extra, pause if index else 0)


def delivery_plan(texts: Sequence[str]) -> tuple[Delivery, ...]:
    """按句子位置给出逐句参数。

    为什么按位置而不是按内容：合同层只交给我们「整轮的语气 + 语速」，
    再往下拆内容容易猜错。位置是稳定信号——第一句决定这一轮怎么开口，
    最后一句决定怎么收尾。中间句不加戏，避免每句都在变调。

    用户偏好只有一个来源（conversation.speech_rate_factor）：这里不再按句乘系数，
    否则“用户说了慢一点”会被悄悄放大成两级减速。全局限速基线
    ``BASE_SPEECH_RATE`` 在 ``synthesize`` 发往服务端前统一乘一次。
    停顿靠补静音实现，见 app/media.py 的 stream_sentence。
    """
    total = len(texts)
    return tuple(delivery_at(index, total) for index in range(total))


def load_creds(csv_path: str | Path | None = None) -> tuple[str, str]:
    """返回 (api_key, api_host)。不打印、不落盘。"""
    from .config import read_credential_fields, tts_override

    override = tts_override()
    if override is not None:
        _, key, host = override
        return key, host
    if csv_path:
        # utf-8-sig 兼容 Excel 另存为 CSV 时写在文件头的 BOM；共享解析器与启动器自检一致。
        try:
            key, host = read_credential_fields(csv_path)
            return key, host
        except ValueError:
            pass
    key = os.environ.get("DASHSCOPE_API_KEY", "").strip()
    host = os.environ.get("DASHSCOPE_API_HOST", "").strip()
    if key and host:
        return key, host
    raise SystemExit("没有凭据：传 --creds <控制台导出的 csv>，或设置 DASHSCOPE_API_KEY/HOST")


def _state_path() -> Path:
    override = os.environ.get("PSYCHE_TTS_VOICES_STATE", "").strip()
    return Path(override) if override else STATE


def voice_id(key: str = "B") -> str:
    """从 voices.json 取某个人设的复刻音色 id。"""
    import json

    state = json.loads(_state_path().read_text())
    aliases = [key, key.lower(), key.upper()]
    if key in VOICES:
        aliases.append(VOICES[key][1])
    for k in aliases:
        if k in state:
            return state[k]["voice"]
    raise KeyError(f"voices.json 里没有 {key}；现有 {list(state)}")


# 界面上可选的人设：id → (展示名, voices.json 里的键)。五个都是 v3.5-plus 复刻；
# B/01/13 与 assets/voice/final 里的成品同一批音色，ao/lin 是小奥/小林。
# live_server 也读这张表。
VOICES = {
    "B": ("小红", "p35B"),
    "01": ("小卡", "p351"),
    "13": ("小优", "v35p13"),
    "ao": ("小奥", "ao"),
    "lin": ("小林", "lin"),
}


def voices() -> tuple[dict[str, str], ...]:
    """本机可用的音色清单：[{"id", "name", "voice"}]，voices.json 缺项的不列。"""
    catalog = []
    for name, (label, key) in VOICES.items():
        try:
            catalog.append({"id": name, "name": label, "voice": voice_id(key)})
        except (OSError, ValueError, KeyError):
            continue
    return tuple(catalog)


def _counted(text: str) -> int:
    """官方 instruction 限额口径：汉字按 2 计，标点/字母/数字按 1 计，上限 100。

    服务端超限会回 ``[tts:]Engine return error code: 428``；legacy SDK 的
    docstring 写 128，与官方 100 冲突，这里按更严格的 100 算。
    """
    return sum(2 if "一" <= ch <= "鿿" else 1 for ch in text)


def _instruction(voice_style: str, extra: str = "", scene: str | None = None) -> str:
    """语调 + 情景 + 位置提示拼成一条指令，并压在 100 计数字符内。

    情景只在调用方显式传 ``scene`` 时加入。默认不再追加 ``STYLE_SCENE``：
    四种合同语调本身已经带情感强度，再叠情景会把指令推到官方上限之外，
    而用户试听选中的版本（强度句单独使用）本来就没有情景这一层。

    未知的 voice_style 不报错：直播/离线脚本可能传旧名字，退到情景措辞即可；
    合同层的四种风格仍然由 conversation 那边的白名单把关。
    """
    style = STYLE_PROMPT.get(voice_style, "")
    scene_bit = SCENE_PROMPT.get(scene, "") if scene else ""
    # 优先级：完整 > 语调+位置 > 语调+情景 > 仅语调。保证永远不超过 100。
    candidates = [
        tuple(bit for bit in (style, scene_bit, extra) if bit),
        tuple(bit for bit in (style, extra) if bit),
        tuple(bit for bit in (style, scene_bit) if bit),
        (style,) if style else (),
        (scene_bit,) if scene_bit else (),
    ]
    for bits in candidates:
        if not bits:
            continue
        text = "；".join(bits)
        if _counted(text) <= 100:
            return text
    return ""


_WARM_LOCK = threading.Lock()
_WARM_CHANGED = threading.Condition(_WARM_LOCK)
# A connection is authenticated at handshake, not at run-task. Keep an
# ephemeral identity per credential without storing raw credentials as keys.
_WARM_SALT = os.urandom(16)
_WARM_GRACE_S = 0.060
_WARM_POOL: dict[tuple, tuple[float, object]] = {}
_WARM_TTL_S = 25.0
_WARM_MAX_KEYS = 8


class _WarmCallback:
    """占位回调：预连接阶段还没有音频消费者。"""

    def on_open(self):
        pass

    def on_data(self, data):
        pass

    def on_complete(self):
        pass

    def on_error(self, message):
        pass

    def on_event(self, message):
        pass

    def on_close(self):
        pass


def _warm_key(model, voice, host):
    # 指令与语速是在流式任务开始时随文本下发的，不占连接握手；预连接只按
    # 模型/音色/网关缓存，取用时再把本次的 instruction/speech_rate 写进请求。
    return (model, str(voice), host)


def _pool_key(model, voice, host, build):
    endpoint = _warm_key(model, voice, host)
    scope = getattr(build, "credential_scope", None)
    # Injected offline synthesizers have no authenticated connection.
    return endpoint if scope is None else (*endpoint, scope)


_WARM_PENDING = set()
_SDK_LOCK = threading.Lock()


def _safe_close(synth):
    if synth is not None:
        try:
            synth.close()
        except Exception:
            pass


def _connected(synth):
    try:
        return bool(synth._SpeechSynthesizer__is_connected())
    except Exception:
        return False


def _prewarm_synth(key, build):
    """Reserve a single unused socket. Never start a task or send any text."""
    synth = None
    stale = []
    try:
        synth = build(_WarmCallback(), None, 1.0)
        connect = getattr(synth, "_SpeechSynthesizer__connect", None)
        if not callable(connect):
            return
        connect()
        if not _connected(synth):
            return
        with _WARM_LOCK:
            old = _WARM_POOL.pop(key, None)
            if old is not None:
                stale.append(old[1])
            if len(_WARM_POOL) >= _WARM_MAX_KEYS:
                oldest = min(_WARM_POOL, key=lambda k: _WARM_POOL[k][0])
                stale.append(_WARM_POOL.pop(oldest)[1])
            _WARM_POOL[key] = (monotonic(), synth)
            synth = None
    except (Exception, SystemExit):
        # Socket preflight is optional. The regular request may still succeed.
        pass
    finally:
        with _WARM_CHANGED:
            _WARM_PENDING.discard(key)
            _WARM_CHANGED.notify_all()
        # SDK close can block. Never hold the pool lock during a network call.
        for unused in [*stale, synth]:
            _safe_close(unused)


def _schedule_warm(key, build):
    with _WARM_LOCK:
        if key in _WARM_PENDING or len(_WARM_PENDING) >= _WARM_MAX_KEYS:
            return
        item = _WARM_POOL.get(key)
        if item and monotonic() - item[0] < _WARM_TTL_S - 4 and _connected(item[1]):
            return
        _WARM_PENDING.add(key)
    try:
        threading.Thread(target=_prewarm_synth, args=(key, build), daemon=True).start()
    except RuntimeError:
        with _WARM_CHANGED:
            _WARM_PENDING.discard(key)
            _WARM_CHANGED.notify_all()


class CloudBillingRestricted(RuntimeError):
    """Provider refused this account. Do not retain the provider payload."""


class CloudVoiceUnavailable(RuntimeError):
    """The requested voice cannot be used by this model or account."""


def _cloud_failure(message) -> RuntimeError:
    # The SDK can wake streaming_call with RequestFailure before on_error fires.
    # Only return known categories. Never retain provider responses in the error.
    detail = None
    if isinstance(message, Exception):
        detail = getattr(message, "message", None)
        code = getattr(message, "name", None) or getattr(message, "code", None)
    else:
        if isinstance(message, str):
            try:
                message = json.loads(message)
            except (ValueError, RecursionError):
                message = message.strip()
        if isinstance(message, dict):
            header = message.get("header")
            fields = header if isinstance(header, dict) else message
            code = fields.get("error_code") or fields.get("code")
            detail = fields.get("error_message") or fields.get("message")
        else:
            code = message
    if code == "Arrearage":
        return CloudBillingRestricted("CosyVoice 云语音账户计费受限。")
    if code == "InvalidParameter" and isinstance(detail, str):
        if any(marker in detail.casefold() for marker in ("invalid voice", "setvoice failed")):
            return CloudVoiceUnavailable("CosyVoice 当前音色不可用。")
    return RuntimeError("CosyVoice 合成失败。")


def _safe_speech_log(record):
    # DashScope logs the entire task response *before* notifying the callback.
    return not (record.filename == "speech_synthesizer.py"
                and str(record.msg).startswith(("TaskFailed:", "<<<recv ", ">>>send ", "websocket error:")))


def _cloud_builder(api_key, host, model, voice_name):
    import dashscope
    from dashscope.audio.tts_v2 import AudioFormat, SpeechSynthesizer

    def build(callback, instruct, rate):
        kw = dict(format=AudioFormat.PCM_24000HZ_MONO_16BIT, callback=callback)
        if instruct:
            kw["instruction"] = instruct
        if abs(rate - 1.0) > 1e-3:
            kw["speech_rate"] = rate
        # This version of the SDK copies a module setting into Request on
        # construction. Serialize just that operation, never the network.
        with _SDK_LOCK:
            logging.getLogger("dashscope").addFilter(_safe_speech_log)
            previous = getattr(dashscope, "api_key", None)
            dashscope.api_key = api_key
            try:
                return SpeechSynthesizer(model=model, voice=voice_name,
                                         url=f"wss://{host}/api-ws/v1/inference", **kw)
            finally:
                dashscope.api_key = previous

    build.credential_scope = hashlib.blake2s(
        api_key.encode("utf-8"), key=_WARM_SALT, digest_size=16
    ).digest()
    return build, callable(getattr(SpeechSynthesizer, "_SpeechSynthesizer__connect", None))


def prepare_connection(voice, *, model=None, creds=None):
    """Called when generation begins. No synthesizer task until review passes."""
    if not voice:
        return
    try:
        api_key, host = load_creds(creds)
        model = model or "cosyvoice-v3.5-plus"
        build, supported = _cloud_builder(api_key, host, model, voice)
        if supported:
            _schedule_warm(_pool_key(model, voice, host, build), build)
    except (Exception, SystemExit):
        pass


def _take_warm(key, *, model, voice, instruction, rate, callback,
               grace_s=0.0, cancelled=None):
    # A response can clear review just before preconnection finishes. Give the
    # matching handshake a bounded head start, never wait on a different key
    # and never reuse a socket which has already been handed to another task.
    until = monotonic() + grace_s
    while True:
        if cancelled and cancelled():
            return None
        with _WARM_CHANGED:
            item = _WARM_POOL.pop(key, None)
            left = until - monotonic()
            if item is not None or key not in _WARM_PENDING or left <= 0:
                break
            _WARM_CHANGED.wait(timeout=min(left, 0.010))
    if item is None:
        return None
    created, synth = item
    if _connected(synth) and monotonic() - created <= _WARM_TTL_S:
        try:
            req = synth.request
            req.task_id = req.gen_uid()
            synth.last_request_id = req.task_id
            req.model = model
            req.voice = voice
            req.instruction = instruction
            req.speech_rate = rate
            synth.model = model
            synth.voice = voice
            synth.callback = callback
            return synth
        except Exception:
            pass
    # Stale sockets must never delay the fallback cold request.
    try:
        threading.Thread(target=_safe_close, args=(synth,), daemon=True).start()
    except RuntimeError:
        _safe_close(synth)
    return None


def synthesize(
    text: str,
    voice_style: str = "neutral",
    cancelled: Callable[[], bool] | None = None,
    *,
    voice: str | None = None,
    model: str = "cosyvoice-v3.5-plus",
    creds: str | Path | None = None,
    extra: str = "",
    scene: str | None = None,
    speech_rate: float = 1.0,
    timeout_s: float = 20.0,
    # 首包预算按实测留足：3 s 会把正常长句误判成不可用；外层另有交付期限。
    first_packet_timeout_s: float = 8.0,
    on_cloud_failure: Callable[[str, type[RuntimeError]], None] | None = None,
) -> Iterator[tuple[bytes, int]]:
    """把一句台词流式合成出来。

    每次产出 ``(pcm_bytes, sample_rate)``，pcm 为 s16le 单声道裸数据。
    ``cancelled()`` 返回 True 时立即停止拉取并关闭会话——被打断的句子不该再占带宽。

    首包超过 ``first_packet_timeout_s`` 抛 TimeoutError，交给集成层按
    ``TTS_UNAVAILABLE`` 转文字（协议第 4 节）。
    """
    api_key, host = load_creds(creds)

    chunks: queue.Queue[bytes | Exception | None] = queue.Queue()

    class _Cb:
        def on_open(self) -> None:  # noqa: D401
            pass

        def on_data(self, data: bytes) -> None:
            chunks.put(data)

        def on_complete(self) -> None:
            chunks.put(None)

        def on_error(self, message) -> None:  # noqa: ANN001
            chunks.put(_cloud_failure(message))

        def on_event(self, message) -> None:  # noqa: ANN001
            pass

        def on_close(self) -> None:
            pass

    callback = _Cb()
    prompt = _instruction(voice_style, extra, scene)
    # CosyVoice v2 built-in voices reject the `instruction` field (engine 428);
    # keep the v3.5 prompter behaviour for the repo's cloned voices.
    instruction = prompt if (prompt and not model.startswith("cosyvoice-v2")) else None
    effective_rate = _effective_rate(speech_rate)
    voice_name = voice or voice_id()
    _build, can_warm = _cloud_builder(api_key, host, model, voice_name)
    key = _pool_key(model, voice_name, host, _build)

    # 复用预先建好 WebSocket 的连接，省掉每次 ~0.3–0.4 s 的握手；用掉后马上在
    # 后台补一个同类连接（同模型/音色），下一次调用直接拿现成的。
    deadline = monotonic() + first_packet_timeout_s
    synth = _take_warm(key, model=model, voice=voice_name,
                       instruction=instruction, rate=effective_rate,
                       callback=callback, cancelled=cancelled,
                       grace_s=min(_WARM_GRACE_S, first_packet_timeout_s * .05))
    if synth is None:
        synth = _build(callback, instruction, effective_rate)
    if can_warm and not (cancelled and cancelled()):
        _schedule_warm(key, _build)

    def write():
        try:
            if cancelled and cancelled():
                return
            synth.streaming_call(text)
            synth.streaming_complete(int((first_packet_timeout_s + timeout_s + 20) * 1000))
        except Exception as exc:
            chunks.put(_cloud_failure(exc))

    writer = threading.Thread(target=write, daemon=True)
    writer.start()

    got_first = False
    completed = False
    try:
        while not (cancelled and cancelled()):
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise TimeoutError("TTS 音频流超时" if got_first else "TTS 首包超时")
            try:
                data = chunks.get(timeout=min(remaining, 0.05))
            except queue.Empty:
                continue
            if data is None:
                completed = True
                return
            if isinstance(data, Exception):
                if on_cloud_failure and isinstance(data, (CloudBillingRestricted, CloudVoiceUnavailable)):
                    on_cloud_failure(voice_name, type(data))
                raise data
            if cancelled and cancelled():
                return
            got_first = True
            deadline = monotonic() + timeout_s
            yield data, SAMPLE_RATE
    finally:
        try:
            # P1-03: any non-success exit (first-packet timeout, mid-stream
            # error, generator close, user interrupt) cancels remote work once.
            if not completed:
                synth.streaming_cancel(150)
        except Exception:
            pass
        finally:
            try:
                synth.close()
            except Exception:
                pass


def synthesize_text(text: str, voice_style: str = "neutral", **kw) -> bytes:
    """便利函数：一次拿完整段 PCM（测试和离线预生成用）。"""
    return b"".join(chunk for chunk, _ in synthesize(text, voice_style, **kw))
