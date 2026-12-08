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
  * 红红 B、小U 13 用零样本，小卡 01 用 LoRA 合并模型（服务端按音色切换，
    并给小卡固定 ×1.2 的时长补偿），本模块只传 voice id；
  * 强度沿用试听选中的 calm 0.24（alpha 0.4 × 服务端 0.6 权重），不同语调
    略有差异；neutral/steady 也给一点 calm，避免“干声”回到试听前的状态。

实验室的 8430 只对 SSH 开放，所以默认地址是**本机隧道**的端口：
``tools/lab_tts_tunnel.py`` 把 ``127.0.0.1:8430`` 转到服务器的 8430，应用只连本机。

地址与令牌都从环境变量读，不写进仓库：
  PSYCHE_TTS_URL    默认 http://127.0.0.1:8430（SSH 隧道）
  PSYCHE_TTS_TOKEN  服务端设置了 PSYCHE_TTS_TOKEN 时才需要
"""

from __future__ import annotations

import http.client
import json
import os
import queue
import socket
import threading
import urllib.error
import urllib.request
from time import monotonic
from typing import Callable, Iterator
from urllib.parse import urlsplit

from .stream_plan import normalize_text, split_first_chunk

try:  # one timing contract, shared with the app and the browser
    from conversation.deadline import (LAB_FIRST_PACKET_TIMEOUT_SECONDS,
                                       LAB_CHUNK_TIMEOUT_SECONDS)
except Exception:  # standalone deployments of the voice package
    LAB_FIRST_PACKET_TIMEOUT_SECONDS = 10.0
    LAB_CHUNK_TIMEOUT_SECONDS = 30.0

SAMPLE_RATE = 22050

# 2026-12-07 用户反馈“语速可以再快一点点、太机器人”。实测 37 字句：
# 原参数（1.05 × gentle 0.95）念了 11.1 s，其中 3.9 s 是段间停顿；
# 提到 1.15 后整句 6.9 s、停顿 1.8 s，接近正常对话的 6–7 字/秒。
# 用户偏好 ``speech_rate`` 的语义不变（0.85/1.0/1.15），只在发往服务端时乘一次。
BASE_SPEECH_RATE = 1.15

# 三个音色与人设一一对应，和云端版本同名，页面换音色时只传 id。
VOICES = {"B": "红红", "01": "小卡", "13": "小U"}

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
    # 合同层的四个语调：不再全部压到同一个 calm 强度。
    # neutral 只留很轻的底色；gentle 收一点尾音；practice 用轻 happy 做鼓励；
    # check_in 的 calm 最重、语速最慢。自然度仍需当前实验室后端盲听确认。
    "neutral": ("calm", 0.15),
    "gentle": ("calm", 0.30),
    "practice": ("happy", 0.16),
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
# 只认词汇线索。旧版把“？”也当线索，于是每一句问句都被强制 calm 0.35，
# practice 轮里会从 happy 0.16 突然掉到 calm——听起来情绪一跳一跳。
_QUESTION = ("要不要", "好吗", "怎么样", "是不是")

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

# 语调也影响时长，但幅度要小：这是“语气差异”，不是替用户改语速。
# 1.0 为基准，<1 更慢。用户的 speech_rate 仍然独立相乘。
STYLE_RATE: dict[str, float] = {
    # 语调只做很小的快慢差：0.90 的 check_in 在实测里明显拖，
    # 现在整体由 BASE_SPEECH_RATE 提速，风格差异保持在 ±3% 内。
    "neutral": 1.0,
    "gentle": 1.0,
    "practice": 1.0,
    "check_in": 0.97,
    "light": 1.0,
    "steady": 1.0,
    "soft": 0.98,
    "warm": 1.0,
}


def _cue_hit(text: str, cue: str) -> bool:
    """命中线索，但排除“不开心/不错过”这类否定用法。"""
    start = text.find(cue)
    while start != -1:
        before = text[start - 1] if start else ""
        after = text[start + len(cue)] if start + len(cue) < len(text) else ""
        if before not in "不没别未无" and not (cue == "不错" and after == "过"):
            return True
        start = text.find(cue, start + 1)
    return False


def line_emotion(text: str, voice_style: str) -> tuple[str, float]:
    """按这一句在说什么选情绪；没有线索时退回整轮语调的基线。

    安慰类如果和基线同为 calm，就沿用整轮语调的 alpha（neutral 0.15 /
    gentle 0.30 / check_in 0.40），这样逐句适配不会把三种语调抹平。
    """
    base_emotion, base_alpha = STYLE_EMO.get(voice_style, ("calm", 0.30))
    for emotion, cues, alpha in LINE_RULES:
        if any(_cue_hit(text, cue) for cue in cues):
            if emotion == "calm" and base_emotion == "calm":
                return emotion, base_alpha
            return emotion, alpha
    return base_emotion, base_alpha


DEFAULT_URL = "http://127.0.0.1:8430"
FIRST_PACKET_TIMEOUT_S = LAB_FIRST_PACKET_TIMEOUT_SECONDS
# 单句上限：整段合成实测 RTF≈0.7–1.5，30 s 足够覆盖合同层最长一句。
CHUNK_TIMEOUT_S = LAB_CHUNK_TIMEOUT_SECONDS
# 首块 5–16 字，24 个文本 token 足够让它保持在服务端的同一段内。
FIRST_CHUNK_MAX_TOKENS = 24


def url() -> str:
    return os.environ.get("PSYCHE_TTS_URL", DEFAULT_URL).rstrip("/")


def voices() -> tuple[dict[str, str], ...]:
    """与 tts.voices() 同形：[{"id", "name", "voice"}]。"""
    return tuple({"id": k, "name": v, "voice": k} for k, v in VOICES.items())


def health(timeout_s: float = 2.0) -> dict:
    with urllib.request.urlopen(url() + "/health", timeout=timeout_s) as r:
        return json.loads(r.read())


def _cancel_remote(task_id: str) -> None:
    """Tell the queue server to drop a task whose client stopped listening.

    Best effort, fire-and-forget: barge-in must not wait on this request.
    """
    try:
        req = urllib.request.Request(url() + f"/tts/{task_id}/cancel",
                                     data=b"", method="POST")
        token = os.environ.get("PSYCHE_TTS_TOKEN", "").strip()
        if token:
            req.add_header("Authorization", f"Bearer {token}")
        with urllib.request.urlopen(req, timeout=2) as r:
            r.read()
    except Exception:
        pass


def _request(text: str, voice_style: str, voice: str | None,
             extra: str, speech_rate: float, emotion: str | None = None,
             alpha: float | None = None,
             stable: bool | None = None,
             request_id: str | None = None,
             max_tokens: int = 120) -> urllib.request.Request:
    emo, emo_alpha = line_emotion(text, voice_style)
    if emotion is not None:
        emo = emotion
    if alpha is not None:
        emo_alpha = alpha
    # 字面笑声走成品情绪参考音；IndexTTS 规定它不能和 emo_vector 同用，
    # 所以这里同时把向量清空，服务端也以 emo_audio 为准。
    laugh = any(cue in text for cue in LAUGH_CUES)
    # 只有在调用方没有指定情绪时才让笑声参考音接管；显式 emotion 优先，
    # 否则“带笑声的安慰句”会被悄悄换成快乐参考音。
    if laugh and emotion is None:
        emo, emo_alpha = None, 1.0
    else:
        laugh = False
    # IndexTTS 的 duration_factor 是时长倍数：<1 更快。用户语速 >1 时应缩短时长。
    style_rate = STYLE_RATE.get(voice_style, 1.0)
    factor = 1.0 / max(0.5, min(2.0, speech_rate * BASE_SPEECH_RATE * style_rate))
    # 服务端会给小卡（01）再乘固定的 ×1.2 时长补偿。客户端先把目标除回去，
    # 否则“提速 15%”会被补偿抵消成 1.04，小卡听起来比另外两个音色还慢。
    if (voice or "B") == "01" and not laugh:
        factor /= 1.2
    payload = {
        "text": text,
        "voice": voice or "B",
        "emo": emo,
        "alpha": emo_alpha,
        "duration_factor": round(factor, 3),
        # 2026-12-07 听感复核：18 token 会把一句话切成 3–5 段，每段之间
        # 200 ms 静音，听起来“一个词一个词”。实测 37 字句：18 token 念
        # 11.1 s、句内停顿共 3.9 s；整句（120）7.8 s；再叠 1.15× 语速为
        # 6.85 s、句内停顿 1.75 s（停顿次数不变，幅度变短，等距感消失）。
        # 段间 200→80 ms 单条只差约 0.1 s，在随机波动内，是结构性修正。
        # 句级已经由上游切好，这里直接整句合成，优先自然度；首块另传更小的值。
        "max_tokens": max_tokens,
        # 段间静音只在超过 120 token 的长句才会用到；200 ms 太长，压到 80。
        "interval_silence": 80,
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
    # 请求标识放在 header，不改变服务端读取的正文结构；旧服务忽略即可。
    # 这样一条音频能反查回 turn/sentence，取消与迟到帧也有据可查。
    if request_id:
        headers["X-Request-ID"] = request_id
    token = os.environ.get("PSYCHE_TTS_TOKEN", "").strip()
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return urllib.request.Request(url() + "/tts", data=body, headers=headers, method="POST")


def _stream_once(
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
    request_id: str | None = None,
    max_tokens: int = 120,
) -> Iterator[tuple[bytes, int]]:
    """发一次 ``/tts`` 请求并把 PCM 拉完；``cancelled()`` 为真时立刻停。"""
    req = _request(text, voice_style, voice, extra, speech_rate,
                   emotion=emotion, alpha=alpha, stable=stable, request_id=request_id,
                   max_tokens=max_tokens)
    chunks: queue.Queue[tuple[bytes, int] | Exception | None] = queue.Queue()
    stop = threading.Event()
    response_holder: dict[str, object] = {}
    task_holder: dict[str, str] = {}

    def reader() -> None:
        parts = urlsplit(req.full_url)
        conn_cls = (http.client.HTTPSConnection if parts.scheme == "https"
                    else http.client.HTTPConnection)
        conn = conn_cls(parts.hostname, parts.port, timeout=first_packet_timeout_s)
        # 连接对象在发请求前就放进 holder：取消时即使还卡在等服务端响应头，
        # finally 也能 shutdown 底层 socket，不必再等 8–30 s 的连接超时。
        response_holder["conn"] = conn
        try:
            target = parts.path or "/"
            if parts.query:
                target += "?" + parts.query
            conn.request(req.get_method(), target, body=req.data,
                         headers=dict(req.header_items()))
            response = conn.getresponse()
            response_holder["response"] = response
            rate = int(response.headers.get("X-Sample-Rate") or SAMPLE_RATE)
            task_id = response.headers.get("X-Task-ID") or "-"
            if task_id != "-":
                task_holder["id"] = task_id
            echoed = response.headers.get("X-Request-ID") or "-"
            print(f"tts task={task_id} request_id={echoed or request_id or '-'} "
                  f"status={response.status}", flush=True)
            # 响应头到达后放宽为块间预算；read1 仍保证首包不被整句拖住。
            if conn.sock is not None:
                conn.sock.settimeout(timeout_s)
            read = getattr(response, "read1", response.read)
            while not stop.is_set():
                data = read(4096)
                if not data:
                    break
                chunks.put((data, rate))
            chunks.put(None)
        except Exception as exc:  # 连接拒绝、超时、5xx 都走这一条
            if not stop.is_set():
                chunks.put(exc)
        finally:
            response_holder.pop("response", None)

    threading.Thread(target=reader, daemon=True).start()

    got_first = False
    natural_end = False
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
                natural_end = True
                if tail:
                    # 服务端理论上按整采样输出；万一流尾还剩 1 字节，补零凑成完整采样，
                    # 不能把奇数字节交给上层（media 会判 invalid PCM）。
                    yield tail + b"\x00", SAMPLE_RATE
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
        # 先说“别做了”，再断连接：服务端可能还没发现 socket 已关（旧版要等
        # 整句合成完才执行 finally），靠这个 POST 立刻清掉排队/生成中的任务。
        # 正常播完（natural_end）不发，避免每句多一次请求。
        task_id = task_holder.get("id")
        if task_id and not natural_end:
            threading.Thread(target=_cancel_remote, args=(task_id,), daemon=True).start()
        # 只设事件不够：reader 可能正阻塞在 read1，HTTP 连接仍占着实验室队列。
        # 必须先 shutdown 底层 socket 再 close——HTTPResponse.close() 会尝试把
        # chunked 流读完，服务端不结束时会把“8 s 首包超时”拖成 30 s。
        response = response_holder.get("response")
        conn = response_holder.get("conn")
        sock = getattr(conn, "sock", None)
        if sock is None and response is not None:
            raw = getattr(getattr(response, "fp", None), "raw", None)
            sock = getattr(raw, "_sock", None)
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        if response is not None:
            try:
                response.close()
            except Exception:
                pass
        if conn is not None:
            try:
                conn.close()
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
    request_id: str | None = None,
    first_chunk: bool | None = None,
) -> Iterator[tuple[bytes, int]]:
    """一句话进去，``(pcm, 22050)`` 陆续出来；``cancelled()`` 为真时立刻停。

    默认把句子拆成“首块短、后续整句”两次请求：首块 5–16 字、优先落在标点上，
    让用户更早听到声音；剩余原文一次合成，避免句内韵律被反复重置。没有自然
    标点边界的长句不拆，宁可首包慢一点也不劈开短语。

    ``emotion``/``alpha`` 可绕过 ``voice_style`` 直接指定 8 维情感之一；
    ``stable`` 强制确定性 beam search（叠字默认自动启用）。
    ``first_chunk=False`` 或在环境里设 ``PSYCHE_TTS_FIRST_CHUNK=0`` 时退回
    单请求整句，用于 A/B 与回滚。
    """
    if first_chunk is None:
        first_chunk = (os.environ.get("PSYCHE_TTS_FIRST_CHUNK", "1").strip().lower()
                       not in ("0", "false", "no", "off"))
    text = normalize_text(text)
    # 带字面笑声的句子不拆：笑声要走 emo_audio_prompt，拆开后首块没有笑声
    # 线索，会退回普通向量，听起来像两个人。
    laugh = any(cue in text for cue in LAUGH_CUES)
    first, rest = (split_first_chunk(text)
                   if first_chunk and not laugh else (None, text))
    # 情绪按整句算一次，两块共用；否则“谢谢你，我很好。”首块 happy、后块
    # calm，会在接缝处跳情绪。
    emo, emo_alpha = line_emotion(text, voice_style)
    if emotion is not None:
        emo = emotion
    if alpha is not None:
        emo_alpha = alpha
    if first is None:
        yield from _stream_once(
            rest or text, voice_style, cancelled, voice=voice, extra=extra,
            speech_rate=speech_rate, emotion=emo, alpha=emo_alpha, stable=stable,
            timeout_s=timeout_s, first_packet_timeout_s=first_packet_timeout_s,
            request_id=request_id, max_tokens=120)
        return

    yield from _stream_once(
        first, voice_style, cancelled, voice=voice, extra=extra,
        speech_rate=speech_rate, emotion=emo, alpha=emo_alpha, stable=stable,
        timeout_s=timeout_s, first_packet_timeout_s=first_packet_timeout_s,
        request_id=request_id, max_tokens=FIRST_CHUNK_MAX_TOKENS)
    if cancelled and cancelled():
        return
    yield from _stream_once(
        rest, voice_style, cancelled, voice=voice, extra=extra,
        speech_rate=speech_rate, emotion=emo, alpha=emo_alpha, stable=stable,
        timeout_s=timeout_s, first_packet_timeout_s=first_packet_timeout_s,
        request_id=request_id, max_tokens=120)


def synthesize_text(text: str, voice_style: str = "neutral", **kw) -> bytes:
    """整段 PCM，给测试/离线用。"""
    return b"".join(chunk for chunk, _ in synthesize(text, voice_style, **kw))
