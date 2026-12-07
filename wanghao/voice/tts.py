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

import queue
import threading
from pathlib import Path
from time import monotonic
from typing import Callable, Iterator

STATE = Path.home() / ".cache" / "voice-cloud" / "voices.json"

SAMPLE_RATE = 24000  # 下行统一 24 kHz，浏览器按这个数解码

# 语调 → 指令。合同要求的四种在前，后面四种是给"音调更丰富"加的扩展。
#
# 2026-11-29：去掉“气声多一点”“几乎耳语”这类指令。实测它们会让复刻音色的
# 辅音变糊（用户反馈“吐字极度不清晰”），情绪也没更真。现在统一要求
# “吐字清楚、不要气声、不要拖长音”，情绪只靠语气和速度表达。
STYLE_PROMPT = {
    # 用户试听后选的方向：保留清楚吐字，同时给足语气起伏（不要播报腔）。
    "neutral": "自然口语，像真人聊天，语气有轻重缓急和情绪起伏，不要播报腔",
    "gentle": "温和自然，像面对面轻声安慰，吐字清楚；语气有起伏，带一点心疼，不要气声、不要播报腔",
    "practice": "像陪练，语气自然、有鼓励，吐字清楚；节奏稍快，有轻重起伏，不要播报腔",
    "check_in": "带着关心和一点心疼，声音放低但每个字都清楚；语气有起伏，像真的在担心他，不要耳语、不要气声",
    "light": "语气轻快自然，带一点笑意，吐字清楚；有轻重起伏，不要播报腔",
    "steady": "声音稳、自然，不急不拖，吐字清楚；语气有起伏，不要播报腔",
    "soft": "轻一点说，但每个字都清楚；语气柔和有起伏，不要气声",
    "warm": "温暖自然，带一点笑意，吐字清楚；语气有起伏，不要播报腔",
}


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


def voice_id(key: str = "B") -> str:
    """从 voices.json 取某个人设的复刻音色 id。"""
    import json

    state = json.loads(STATE.read_text())
    for k in (key, key.lower(), key.upper()):
        if k in state:
            return state[k]["voice"]
    raise KeyError(f"voices.json 里没有 {key}；现有 {list(state)}")


# 界面上可选的人设：id → (展示名, voices.json 里的键)。三个都是 v3.5-plus 复刻，
# 与 assets/voice/final 里的成品同一批音色。live_server 也读这张表。
VOICES = {"B": ("红红", "p35B"), "01": ("小卡", "p351"), "13": ("小U", "v35p13")}


def voices() -> tuple[dict[str, str], ...]:
    """本机可用的音色清单：[{"id", "name", "voice"}]，voices.json 缺项的不列。"""
    catalog = []
    for name, (label, key) in VOICES.items():
        try:
            catalog.append({"id": name, "name": label, "voice": voice_id(key)})
        except (OSError, ValueError, KeyError):
            continue
    return tuple(catalog)


def _instruction(voice_style: str, extra: str = "") -> str:
    bit = STYLE_PROMPT.get(voice_style, "")
    if extra:
        bit = f"{bit}，{extra}" if bit else extra
    return bit


def synthesize(
    text: str,
    voice_style: str = "neutral",
    cancelled: Callable[[], bool] | None = None,
    *,
    voice: str | None = None,
    model: str = "cosyvoice-v3.5-plus",
    creds: str | Path | None = None,
    extra: str = "",
    speech_rate: float = 1.0,
    timeout_s: float = 20.0,
    first_packet_timeout_s: float = 3.0,
    request_id: str | None = None,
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
    prompt = _instruction(voice_style, extra)
    if prompt:
        kw["instruction"] = prompt
    if abs(speech_rate - 1.0) > 1e-3:
        # 0.5–2.0 是 CosyVoice 的合法区间；变速在服务端做，音高不变，
        # 比在浏览器里改 playbackRate 好（后者会把音色一起拖低）。
        kw["speech_rate"] = max(0.5, min(2.0, speech_rate))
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
            if cancelled and cancelled():
                synth.streaming_cancel(150)
        except Exception:
            pass
        finally:
            synth.close()


def synthesize_text(text: str, voice_style: str = "neutral", **kw) -> bytes:
    """便利函数：一次拿完整段 PCM（测试和离线预生成用）。"""
    return b"".join(chunk for chunk, _ in synthesize(text, voice_style, **kw))
