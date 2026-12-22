"""Adapters for streaming ASR and TTS. Only the socket loop sends events."""

import base64
from array import array
from dataclasses import dataclass, field
from functools import partial
from importlib.util import find_spec
from os import environ
from queue import Full
from time import monotonic

from voice import asr, lab, tts
from voice.catalog import VOICE_ROLE_GROUP

# 实验室 IndexTTS 返回的静音样点实测 |x| ≤ 2；阈值 16 只裁数字静音，
# 保留换气、轻辅音和词内停顿。边距 30 ms 是裁切后留给起止音的缓冲。
_SILENCE_AMPLITUDE = 16
_PAUSE_EDGE_MS = 30


class _SilenceTrimmer:
    """流式裁掉每句首尾的引擎静音，句内停顿原样保留。

    首声不整句缓存：一见到超过阈值的样点，就只留 30 ms 前置静音并立刻
    放行。句内停顿先暂存，等下一段有声样点到来时原样吐出；只有流结束
    时才把末尾多余的静音裁到 30 ms。这样上层仍按原有节奏收包，不需要
    等整句合成完。
    """

    def __init__(self, sample_rate, lead_ms=_PAUSE_EDGE_MS, trail_ms=_PAUSE_EDGE_MS,
                 threshold=_SILENCE_AMPLITUDE):
        self.lead = sample_rate * lead_ms // 1000 * 2
        self.trail = sample_rate * trail_ms // 1000 * 2
        self.threshold = threshold
        self.pending = b""
        self.voiced = False

    def _first(self, pcm):
        samples = array("h")
        samples.frombytes(pcm)
        for index, value in enumerate(samples):
            if value > self.threshold or value < -self.threshold:
                return index
        return None

    def _last(self, pcm):
        samples = array("h")
        samples.frombytes(pcm)
        for index in range(len(samples) - 1, -1, -1):
            value = samples[index]
            if value > self.threshold or value < -self.threshold:
                return index
        return None

    def feed(self, pcm):
        if not self.voiced:
            index = self._first(pcm)
            if index is None:
                if self.lead:
                    self.pending = (self.pending + pcm)[-self.lead:]
                return ()
            keep = (self.pending + pcm[:index * 2])[-self.lead:] if self.lead else b""
            self.pending = b""
            self.voiced = True
            rest = pcm[index * 2:]
            last = self._last(rest)
            self.pending = rest[(last + 1) * 2:]
            return (keep + rest[:(last + 1) * 2],)
        last = self._last(pcm)
        if last is None:
            self.pending += pcm
            return ()
        out = self.pending + pcm[:(last + 1) * 2]
        self.pending = pcm[(last + 1) * 2:]
        return (out,)

    def finish(self):
        out, self.pending = self.pending, b""
        # 整句没有有声样点时不能把首声前缓冲的静音当成有效 PCM：返回空，
        # 让 stream_sentence 走 “TTS returned no PCM”，整轮降级为字幕。
        if not self.voiced:
            return b""
        # 末尾只留紧挨最后有声样点的 30 ms；pending 的远端只是引擎空转。
        return out[:self.trail] if self.trail else b""


@dataclass
class Media:
    open_asr: object = None
    synthesize: object = None
    voices: tuple = ()                 # 可供网页选择的音色：[{"id", "name"}]
    default_voice: str | None = None   # 默认音色 id
    default_cloud: str | None = None   # PSYCHE_TTS_VOICE 指定的云端音色
    cloud_voices: dict = field(default_factory=dict, repr=False)  # 音色 id → 云端音色
    # 首尾静音裁剪目前只在实验室 IndexTTS 上验证过；云端回退不继承这个开关。
    trim_silence: bool = False
    # 单一事实源音色目录与服务就绪状态（报告给 /ready、bootstrap 与诊断面板）。
    voice_catalog: tuple = ()
    tts_status: dict = field(default_factory=dict)
    asr_status: dict = field(default_factory=dict)

    @classmethod
    def from_environment(cls, logger):
        backend = environ.get("VOICE_ASR_BACKEND")
        open_asr = None
        asr_status = {"backend": backend or None, "status": "unavailable", "reason": "not_configured"}
        if backend:
            try:
                asr.warmup(backend)
                open_asr = partial(asr.open_stream, backend=backend)
                asr_status = {"backend": backend, "status": "ready", "reason": None}
            except Exception as exc:
                asr_status = {"backend": backend, "status": "unavailable",
                              "reason": type(exc).__name__}
                logger.warning("ASR 预热失败，当前仅可用键盘输入。")
        synthesize = None
        voices = ()
        default_voice = None
        default_cloud = environ.get("PSYCHE_TTS_VOICE")
        cloud_voices = {}
        voice_catalog = ()
        tts_status = {"backend": None, "status": "unavailable", "reason": "not_configured"}
        # 语音后端：lab=实验室 IndexTTS-2.5，cloud=百炼 CosyVoice，auto=先探活再决定。
        # auto 让同一份代码在“能连实验室”和“只带云端凭据”的机器上都能跑；
        # HTTP 200 但 loaded=false / worker 死亡不算可用，继续回退或诚实报不可用。
        tts_backend = (environ.get("PSYCHE_TTS_BACKEND") or "auto").strip().lower()
        lab_info = None
        lab_catalog = []
        if tts_backend in {"auto", "lab"}:
            try:
                lab_info = lab.health(timeout_s=1.5 if tts_backend == "auto" else 2.0)
            except Exception as exc:
                lab_info = {"ok": False, "loaded": False, "error": type(exc).__name__}
            lab_catalog, lab_info = lab.voice_catalog(lab_info)
            lab_available = [entry for entry in lab_catalog if entry["available"]]
            if tts_backend == "auto":
                tts_backend = "lab" if lab_available else "cloud"
            elif not lab_available:
                tts_backend = "lab"
        if tts_backend == "lab":
            # 实验室 IndexTTS-2.5：模型常驻 2×5090，本机只收发 PCM。
            # 首包实测 1–2 s；外层 17 s 交付期限只做卡死兜底。
            voice_catalog = tuple(lab_catalog)
            available = [entry for entry in voice_catalog if entry["available"]]
            if available:
                synthesize = partial(lab.synthesize)
                voices = tuple({"id": e["id"], "name": e["name"]} for e in available)
                default_voice = voices[0]["id"] if voices else None
                queue = lab_info.get("queue") if isinstance(lab_info, dict) else None
                tts_status = {
                    "backend": "lab", "status": "ready", "reason": None,
                    "loaded": lab_info.get("loaded") is True,
                    "worker_alive": queue.get("worker_alive") if isinstance(queue, dict) else None,
                    "available_voices": [e["id"] for e in available],
                }
            else:
                tts_status = {
                    "backend": "lab", "status": "unavailable",
                    "reason": ("server_unhealthy" if not (isinstance(lab_info, dict)
                               and lab_info.get("ok") is True and lab_info.get("loaded") is True)
                               else "no_deployed_voices"),
                    "detail": lab_info.get("error") if isinstance(lab_info, dict) else None,
                    "available_voices": [],
                }
        elif (environ.get("DASHSCOPE_API_KEY") and environ.get("DASHSCOPE_API_HOST")
                and find_spec("dashscope")):
            # 首包按 8 s 兜底，由 provider 先报自己的超时；外层的 17 s
            # 交付期限再兜底一次。旧的 3 s 会把正常长句误判成不可用。
            cloud_model = environ.get("PSYCHE_TTS_CLOUD_MODEL", "").strip()
            cloud_kwargs = {"timeout_s": 20, "first_packet_timeout_s": 8}
            if cloud_model:
                cloud_kwargs["model"] = cloud_model
            synthesize = partial(tts.synthesize, **cloud_kwargs)
            catalog = tts.voices()
            voices = tuple({"id": v["id"], "name": v["name"]} for v in catalog)
            cloud_voices = {v["id"]: v["voice"] for v in catalog}
            default_voice = next(
                (v["id"] for v in catalog if v["voice"] == default_cloud),
                voices[0]["id"] if voices else None,
            )
            voice_catalog = tuple({
                "id": v["id"], "name": v["name"], "voice": v["id"],
                "model": v["voice"], "backend": "cloud", "ref": None,
                "deployed": True, "available": True,
                "role_group": VOICE_ROLE_GROUP.get(v["id"], "all"),
                "health": "ready", "reason": None,
            } for v in catalog)
            tts_status = {
                "backend": "cloud", "status": "ready" if voices else "unavailable",
                "reason": None if voices else "no_voices",
                "available_voices": [v["id"] for v in voices],
            }
        elif tts_backend == "cloud":
            tts_status = {"backend": "cloud", "status": "unavailable",
                          "reason": "credentials_or_sdk_missing", "available_voices": []}
        trim_silence = (tts_status.get("status") == "ready"
                        and tts_status.get("backend") == "lab"
                        and environ.get("PSYCHE_TTS_TRIM_SILENCE", "").strip() == "1")
        return cls(open_asr, synthesize, voices, default_voice, default_cloud, cloud_voices,
                   trim_silence=trim_silence, voice_catalog=voice_catalog,
                   tts_status=tts_status, asr_status=asr_status)

    def cloud_voice(self, voice_id=None):
        """会话里选的音色 id → 后端实际音色。

        云端：id 映射到复刻 id；实验室：id 本身就是服务端音色，直接透传。
        没有这条透传，app 里选小卡/小优 都会被换成默认的小红。
        """
        if self.cloud_voices:
            return (self.cloud_voices.get(voice_id)
                    or self.cloud_voices.get(self.default_voice)
                    or self.default_cloud)
        return voice_id or self.default_voice or self.default_cloud


def synthesize_reply(provider, items, style, rate, cancelled, emit, voice=None,
                     trim_silence=None, voice_id=None, plan_context=None,
                     position=0, total_hint=None):
    # 一轮内的句子位置决定开口和收尾的说法，以及句间换气。语速整轮只有
    # conversation.speech_rate_factor 一个来源，这里不再乘系数。
    # 流式句子逐个到达时由调用方传入整轮位置与 total_hint，避免每句都按
    # total==1 当成孤立首句；plan_context 记录角色、场景、意图与语速。
    items = tuple(items)
    total = max(len(items), total_hint or len(items))
    plan = tuple(tts.delivery_at(position + offset, total)
                 for offset in range(len(items)))
    # 独立开关：默认关闭保持稳定版行为。实验室服务每句自带 0.5–1.2 s 首尾
    # 静音，裁掉后再补 delivery.pause_ms，句间目标约 180 ms。生产路径由
    # Media.trim_silence 显式传入，云端回退不会擅自套用实验室参数。
    trim = (environ.get("PSYCHE_TTS_TRIM_SILENCE", "").strip() == "1"
            if trim_silence is None else trim_silence)
    for index, ((sentence_id, text), delivery) in enumerate(zip(items, plan)):
        if cancelled():
            return
        try:
            stream_sentence(provider, sentence_id, text, style, rate,
                            cancelled, emit, voice,
                            extra=delivery.extra, pause_ms=delivery.pause_ms,
                            trim_silence=trim, voice_id=voice_id,
                            plan_context=plan_context, plan_index=position + index,
                            plan_total=total)
        except (Exception, SystemExit) as exc:
            if cancelled():
                return
            # 任何一句没有声音，整轮到此为止：已经播出的保留，后面所有句子
            # 只显示字幕。不能跳过失败句、让后一句孤立地响。超时与普通失败
            # 分开说明，前端/日志才能区分“首包等待超时”和“服务不可用”。
            if isinstance(exc, TimeoutError):
                detail = str(exc)
                message = ("语音首包等待超时，已切换到字幕。" if "首包" in detail
                           else "语音合成超时，已切换到字幕。")
            else:
                message = "当前语音服务暂不可用，已切换到字幕。"
            for pending_id, _ in items[index:]:
                emit("session.error", sentence_id=pending_id, code="TTS_UNAVAILABLE",
                     message=message, retryable=True)
            return


def stream_sentence(provider, sentence_id, text, style, rate, cancelled, emit, voice=None,
                    extra="", pause_ms=0, trim_silence=False, voice_id=None,
                    plan_context=None, plan_index=0, plan_total=1):
    # 延迟导入避免 app 模块与日志配置耦合；整轮计划仅在需要时用于诊断。
    if plan_context and voice_id:
        import logging
        logging.getLogger(__name__).info(
            "tts_plan sentence_id=%s index=%s/%s role=%s scene=%s intent=%s "
            "voice_style=%s speech_rate=%s voice_id=%s streaming=%s",
            sentence_id, plan_index, plan_total, plan_context.get("role"),
            plan_context.get("scene_id"), plan_context.get("intent"), style, rate,
            voice_id, plan_context.get("streaming"))
    tail = b""
    sample_rate = None
    seq = 0
    padded = False
    trimmer = None
    chunks = iter(provider(text, style, cancelled, speech_rate=rate, voice=voice, extra=extra))

    def publish(pcm, last):
        fields = dict(sentence_id=sentence_id, seq=seq, sample_rate=sample_rate,
                      codec="pcm_s16le", data=base64.b64encode(pcm).decode("ascii"), is_last=last)
        if voice_id:
            fields["voice_id"] = voice_id
        emit("reply.audio", **fields)

    def push(pcm):
        nonlocal tail, padded, seq
        # Hold one sample until successful EOF so the first audio can play immediately.
        body, tail = tail + pcm[:-2], pcm[-2:]
        # 句间停顿：CosyVoice 不吃 SSML，停顿只能在 PCM 前面补静音。
        # 只在第二句及以后补，且整句只补一次，不影响这一句的 is_last。
        if pause_ms and not padded:
            body = b"\x00\x00" * int(sample_rate * pause_ms / 1000) + body
            padded = True
        for offset in range(0, len(body), 4096):
            if cancelled():
                return
            publish(body[offset:offset + 4096], False)
            seq += 1

    try:
        for pcm, hz in chunks:
            if cancelled():
                return
            if (not isinstance(pcm, bytes) or not pcm or len(pcm) % 2
                    or type(hz) is not int or hz not in (16000, 22050, 24000)
                    or (sample_rate is not None and sample_rate != hz)):
                raise ValueError("TTS returned invalid PCM")
            sample_rate = hz
            if trim_silence:
                if trimmer is None:
                    trimmer = _SilenceTrimmer(hz)
                pieces = trimmer.feed(pcm)
            else:
                pieces = (pcm,)
            for piece in pieces:
                push(piece)
                if cancelled():
                    return
        if not cancelled():
            if trim_silence and trimmer is not None:
                final = trimmer.finish()
                if final:
                    push(final)
                    if cancelled():
                        return
            if not tail:
                raise ValueError("TTS returned no PCM")
            publish(tail, True)
    finally:
        if hasattr(chunks, "close"):
            chunks.close()


def enqueue_audio(queue, cancelled, kind, **fields):
    while not cancelled():
        try:
            queue.put((kind, fields), timeout=0.05)
            return
        except Full:
            continue
