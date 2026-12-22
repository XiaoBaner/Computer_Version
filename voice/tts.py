"""流式 TTS：一句已审核的台词进去，音频块陆续出来。

为什么必须流式：全双工的耳朵等不了整句。整句合成要等整句算完才出声，实测首包
会拖到 2 秒以上；这边用百炼的 WebSocket 流式接口，首包通常在 700–900 ms，
之后按语速连续下行，浏览器那边可以边收边播、随时被打断。

对外只有一个函数，签名按 docs/weekend-modules.md 第 3 节：

    synthesize(text, voice_style, cancelled) -> Iterator[(bytes, int)]

产出的是**裸 PCM**（s16le、单声道）和它的采样率，不含 WAV 头——协议里的
reply.audio.data 要的就是这个，由陈尧武适配 base64 与分片编号。

凭据：与云端页面同一套，读控制台导出的 CSV；不写进仓库、不打印。
"""

from __future__ import annotations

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
    "neutral": "自然口语，像真人聊天，语调有起伏，重点词往上带，不要播报腔",
    "gentle": "情感 6/10：温和、耐心，带一点心疼；语调有起伏，重点词往上带；吐字清楚，不要气声",
    "practice": "情感 5/10：耐心、鼓励，带一点期待；语调有起伏，重点词往上带；吐字清楚",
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
    import os

    if csv_path:
        fields = {}
        # utf-8-sig 兼容 Excel 另存为 CSV 时写在文件头的 BOM；否则首列会变成
        # "﻿apiKey"，凭据明明存在却被判成“没有凭据”。
        for line in Path(csv_path).read_text(encoding="utf-8-sig").splitlines():
            if "," in line:
                k, v = line.split(",", 1)
                fields[k.strip().lstrip("﻿")] = v.strip().strip('"')
        key = fields.get("apiKey", "").strip()
        host = fields.get("apiHost", "").strip()
        if key and host:
            return key, host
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


# 界面上可选的人设：id → (展示名, voices.json 里的键)。三个都是 v3.5-plus 复刻，
# 与 assets/voice/final 里的成品同一批音色。live_server 也读这张表。
VOICES = {"B": ("小红", "p35B"), "01": ("小卡", "p351"), "13": ("小优", "v35p13")}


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
) -> Iterator[tuple[bytes, int]]:
    """把一句台词流式合成出来。

    每次产出 ``(pcm_bytes, sample_rate)``，pcm 为 s16le 单声道裸数据。
    ``cancelled()`` 返回 True 时立即停止拉取并关闭会话——被打断的句子不该再占带宽。

    首包超过 ``first_packet_timeout_s`` 抛 TimeoutError，交给集成层按
    ``TTS_UNAVAILABLE`` 转文字（协议第 4 节）。
    """
    import dashscope
    from dashscope.audio.tts_v2 import AudioFormat, SpeechSynthesizer

    key, host = load_creds(creds)
    dashscope.api_key = key

    chunks: queue.Queue[bytes | Exception | None] = queue.Queue()

    class _Cb:
        def on_open(self) -> None:  # noqa: D401
            pass

        def on_data(self, data: bytes) -> None:
            chunks.put(data)

        def on_complete(self) -> None:
            chunks.put(None)

        def on_error(self, message) -> None:  # noqa: ANN001
            chunks.put(RuntimeError("CosyVoice 合成失败。"))

        def on_event(self, message) -> None:  # noqa: ANN001
            pass

        def on_close(self) -> None:
            pass

    kw = dict(format=AudioFormat.PCM_24000HZ_MONO_16BIT, callback=_Cb())
    prompt = _instruction(voice_style, extra, scene)
    # CosyVoice v2 built-in voices reject the `instruction` field (engine 428);
    # keep the v3.5 prompter behaviour for the repo's cloned voices.
    if prompt and not model.startswith("cosyvoice-v2"):
        kw["instruction"] = prompt
    effective_rate = _effective_rate(speech_rate)
    if abs(effective_rate - 1.0) > 1e-3:
        # 0.5–2.0 是 CosyVoice 的合法区间；变速在服务端做，音高不变，
        # 比在浏览器里改 playbackRate 好（后者会把音色一起拖低）。
        kw["speech_rate"] = effective_rate
    synth = SpeechSynthesizer(model=model, voice=voice or voice_id(),
                              url=f"wss://{host}/api-ws/v1/inference", **kw)

    def write():
        try:
            synth.streaming_call(text)
            synth.streaming_complete(int((first_packet_timeout_s + timeout_s + 20) * 1000))
        except Exception as exc:
            chunks.put(exc)

    writer = threading.Thread(target=write, daemon=True)
    writer.start()

    got_first = False
    completed = False
    deadline = monotonic() + first_packet_timeout_s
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
