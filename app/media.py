"""Adapters for streaming ASR and TTS. Only the socket loop sends events."""

import base64
from array import array
from dataclasses import dataclass, field
from functools import partial
from importlib.util import find_spec
from os import environ
from queue import Full
import threading
from time import time

from voice import asr, lab, tts
from voice.config import normalize_tts_backend, resolve_tts_credentials
from voice.catalog import VOICE_ROLE_GROUP

# Cloud probe success is cached for 300 s; failed probes (lab health or real
# cloud synthesis) cool down briefly so /ready and bootstrap refreshes do not
# block or burn quota on every request.
_TTS_PROBE_SUCCESS_TTL_S = 300.0
_TTS_FAILURE_COOLDOWN_S = 5.0

# 实验室 IndexTTS 返回的静音样点实测 |x| ≤ 2；阈值 16 只裁数字静音，
# 保留换气、轻辅音和词内停顿。边距 30 ms 是裁切后留给起止音的缓冲。
_SILENCE_AMPLITUDE = 16
_PAUSE_EDGE_MS = 30


class _CloudPacing:
    """Shorten only digital silence from streamed cloud speech.

    Keep every non-zero s16 sample, including ±1 and quiet breaths. The first
    38 ms after speech are sent immediately. Only the count of further zeros
    is held until speech resumes, so EOF can discard excess engine padding
    without buffering speech, delaying the first packet or clipping a word.
    """

    def __init__(self, hz, gap_ms):
        self.lead = hz * 12 // 1000
        self.trail = hz * 38 // 1000
        self.limit = hz * gap_ms // 1000
        self.zeros = 0
        self.voiced = False

    def feed(self, pcm):
        start, pieces = 0, []
        zeros = self.zeros
        for i, sample in enumerate(array("h", pcm)):
            if sample:
                if not self.voiced:
                    self.voiced = True
                    if zeros:
                        pieces.append(bytes(2 * min(zeros, self.lead)))
                elif zeros > self.trail:
                    pieces.append(bytes(2 * (zeros - self.trail)))
                zeros = 0
            else:
                zeros = min(self.limit, zeros + 1)
                if not self.voiced or zeros > self.trail:
                    if i > start:
                        pieces.append(pcm[2 * start:2 * i])
                    start = i + 1
        self.zeros = zeros
        if start < len(pcm) // 2:
            pieces.append(pcm[2 * start:])
        return (b"".join(pieces),) if pieces else ()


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
    tts_config: dict = field(default_factory=dict, repr=False)
    _tts_lock: object = field(default_factory=threading.RLock, repr=False)
    _tts_probe: dict = field(default_factory=dict, repr=False)
    _lab_probe_cache: dict = field(default_factory=dict, repr=False)

    @classmethod
    def from_environment(cls, logger):
        backend = environ.get("VOICE_ASR_BACKEND")
        backend_name = (backend or "").strip()
        open_asr = None
        if not backend_name:
            asr_status = {"backend": None, "status": "unavailable", "configured": False,
                          "verified": False, "ready": False, "reason": "not_configured"}
        elif backend_name.lower() == "fixture":
            # The fixture is a documented test double, never production readiness.
            try:
                asr.warmup(backend_name)
                open_asr = partial(asr.open_stream, backend=backend_name)
            except Exception:
                open_asr = None
            asr_status = {"backend": backend_name, "status": "test_only", "test_only": True,
                          "configured": True, "verified": False, "ready": False,
                          "reason": "test_only_backend"}
        else:
            try:
                asr.warmup(backend_name)
                open_asr = partial(asr.open_stream, backend=backend_name)
                asr_status = {"backend": backend_name, "status": "ready",
                              "configured": True, "verified": True, "ready": True,
                              "reason": None}
            except Exception as exc:
                asr_status = {"backend": backend_name, "status": "unavailable",
                              "configured": True, "verified": False, "ready": False,
                              "reason": type(exc).__name__}
                logger.warning("ASR 预热失败，当前仅可用键盘输入。")
        default_cloud = environ.get("PSYCHE_TTS_VOICE")
        backend_pref = normalize_tts_backend(environ.get("PSYCHE_TTS_BACKEND"))
        cloud_model = environ.get("PSYCHE_TTS_CLOUD_MODEL", "").strip()
        # Use the same normalized credential resolution as launcher/self-check
        # (env values trimmed; PSYCHE_CREDS supported; a complete provider env
        # still causes auto-discovered CSV to be ignored). Desktop auto-scan is
        # left to the launcher; direct app runs honor env/PSYCHE_CREDS.
        credentials_ok, cloud_creds = resolve_tts_credentials()
        cloud_configured = bool(credentials_ok and find_spec("dashscope"))
        tts_config = {
            "backend_pref": backend_pref,
            "lab_recovery": backend_pref in {"lab", "auto"},
            "cloud_configured": cloud_configured,
            "cloud_model": cloud_model or None,
            "cloud_creds": cloud_creds,
        }
        now = time()
        lab_state = None
        if backend_pref in {"auto", "lab"}:
            lab_state = cls._probe_lab(1.5 if backend_pref == "auto" else 2.0)
        media = cls(open_asr=open_asr, asr_status=asr_status, default_cloud=default_cloud,
                    tts_config=tts_config)
        if backend_pref == "lab":
            media.tts_status = media._apply_lab_state(lab_state, now)
        elif backend_pref == "auto" and lab_state["ready"]:
            media.tts_status = media._apply_lab_state(lab_state, now)
        elif cloud_configured:
            media.tts_status = media._apply_cloud_config(tts_config, now)
        elif backend_pref == "cloud":
            media.tts_status = media._apply_cloud_unconfigured(now)
        else:
            media.tts_status = media._apply_auto_unavailable(lab_state, now)
        return media

    @staticmethod
    def _probe_lab(timeout_s):
        try:
            info = lab.health(timeout_s=timeout_s)
        except Exception as exc:
            info = {"ok": False, "loaded": False, "error": type(exc).__name__}
        catalog, info = lab.voice_catalog(info)
        available = [entry for entry in catalog if entry["available"]]
        queue = info.get("queue") if isinstance(info, dict) else None
        worker_alive = queue.get("worker_alive") if isinstance(queue, dict) else None
        loaded = bool(info.get("loaded")) if isinstance(info, dict) else False
        loaded_ok = bool(isinstance(info, dict) and info.get("ok") is True and info.get("loaded") is True)
        ready = bool(available and worker_alive is True and loaded)
        if ready:
            reason = None
        elif not loaded_ok:
            reason = "server_unhealthy"
        elif worker_alive is not True:
            reason = "worker_not_alive"
        else:
            reason = "no_deployed_voices"
        return {"catalog": catalog, "available": available, "info": info,
                "worker_alive": worker_alive, "loaded": loaded,
                "ready": ready, "reason": reason,
                "detail": info.get("error") if isinstance(info, dict) else None}

    def _clear_tts(self):
        self.synthesize = None
        self.voices = ()
        self.default_voice = None
        self.cloud_voices = {}
        self.trim_silence = False

    def _apply_lab_state(self, state, now):
        self.voice_catalog = tuple(state["catalog"])
        self.cloud_voices = {}
        if state["ready"]:
            available = state["available"]
            self.synthesize = partial(lab.synthesize)
            self.voices = tuple({"id": e["id"], "name": e["name"]} for e in available)
            self.default_voice = self.voices[0]["id"] if self.voices else None
            self.trim_silence = environ.get("PSYCHE_TTS_TRIM_SILENCE", "").strip() == "1"
            return {
                "backend": "lab", "status": "ready", "reason": None,
                "configured": True, "verified": True, "ready": True,
                "loaded": True, "worker_alive": True,
                "available_voices": [e["id"] for e in available],
                "probed_at": round(now, 3),
            }
        self._clear_tts()
        return {
            "backend": "lab", "status": "unavailable", "configured": True,
            "verified": False, "ready": False, "reason": state["reason"],
            "detail": state["detail"], "loaded": state["loaded"],
            "worker_alive": state["worker_alive"], "available_voices": [],
            "probed_at": round(now, 3),
        }

    def _cloud_bundle(self):
        try:
            catalog = tts.voices()
        except Exception:
            catalog = []
        voices = tuple({"id": v["id"], "name": v["name"]} for v in catalog)
        cloud_voices = {v["id"]: v["voice"] for v in catalog}
        default_voice = next(
            (v["id"] for v in catalog if v["voice"] == self.default_cloud),
            voices[0]["id"] if voices else None,
        )
        voice_catalog = tuple({
            "id": v["id"], "name": v["name"], "voice": v["id"],
            "model": v["voice"], "backend": "cloud", "ref": None,
            "deployed": True, "available": True,
            "role_group": VOICE_ROLE_GROUP.get(v["id"], "all"),
            "health": "configured", "reason": None,
        } for v in catalog)
        return voices, cloud_voices, default_voice, voice_catalog

    def _record_cloud_failure(self, voice, failure_type):
        """A real synthesis may fail while the default probe is still cached."""
        with self._tts_lock:
            # An unusable optional voice does not invalidate the other voices.
            if failure_type is tts.CloudVoiceUnavailable and voice != self.cloud_voice(self.default_voice):
                return
            self._tts_probe = {"verified": False, "at": time(), "error": failure_type.__name__}

    def _apply_cloud_config(self, config, now):
        cloud_kwargs = {"timeout_s": 20, "first_packet_timeout_s": 8,
                        "on_cloud_failure": self._record_cloud_failure}
        cloud_model = config.get("cloud_model")
        if cloud_model:
            cloud_kwargs["model"] = cloud_model
        if config.get("cloud_creds"):
            cloud_kwargs["creds"] = config["cloud_creds"]
        self.synthesize = partial(tts.synthesize, **cloud_kwargs)
        voices, cloud_voices, default_voice, voice_catalog = self._cloud_bundle()
        self.voices = voices
        self.cloud_voices = cloud_voices
        self.default_voice = default_voice
        self.voice_catalog = voice_catalog
        self.trim_silence = False
        return {
            "backend": "cloud", "status": "configured" if voices else "unavailable",
            "configured": True, "verified": False, "ready": False,
            "reason": None if voices else "no_voices",
            "available_voices": [v["id"] for v in voices],
            "probed_at": round(now, 3),
        }

    def _apply_cloud_unconfigured(self, now):
        self._clear_tts()
        self.voice_catalog = ()
        return {
            "backend": "cloud", "status": "unavailable", "configured": False,
            "verified": False, "ready": False,
            "reason": "credentials_or_sdk_missing", "available_voices": [],
            "probed_at": round(now, 3),
        }

    def _apply_auto_unavailable(self, state, now):
        self._clear_tts()
        self.voice_catalog = tuple(state["catalog"]) if state else ()
        return {
            "backend": "auto", "status": "unavailable", "configured": False,
            "verified": False, "ready": False,
            "reason": state["reason"] if state else "not_configured",
            "detail": state["detail"] if state else None,
            "loaded": state["loaded"] if state else False,
            "worker_alive": state["worker_alive"] if state else None,
            "available_voices": [], "probed_at": round(now, 3),
        }

    @staticmethod
    def _probe_cache_fresh(cache, now):
        if not isinstance(cache, dict) or "verified" not in cache:
            return False
        at = cache.get("at")
        if not isinstance(at, (int, float)):
            return False
        age = now - at
        ttl = (_TTS_PROBE_SUCCESS_TTL_S if cache.get("verified") is True
               else _TTS_FAILURE_COOLDOWN_S)
        return 0 <= age < ttl

    def _lab_state_for_refresh(self, now, *, force=False, timeout_s=1.0):
        cache = self._lab_probe_cache
        at = cache.get("at")
        state = cache.get("state")
        if (not force and isinstance(state, dict) and state.get("ready") is False
                and isinstance(at, (int, float)) and 0 <= now - at < _TTS_FAILURE_COOLDOWN_S):
            return state, at, True
        state = self._probe_lab(timeout_s)
        completed = time()
        self._lab_probe_cache = {"state": state, "at": completed}
        return state, completed, False

    def _probe_cloud(self, config, status, now, *, force=False):
        if self.synthesize is not None and self.voices:
            cache = self._tts_probe
            if force or not self._probe_cache_fresh(cache, now):
                ok, error = False, None
                gen = None
                try:
                    voice = self.cloud_voice(self.default_voice)
                    gen = self.synthesize("你好。", "neutral", lambda: False,
                                          speech_rate=1.0, voice=voice)
                    pcm, hz = next(iter(gen))
                    ok = (isinstance(pcm, (bytes, bytearray)) and len(pcm) > 0
                          and hz in (16000, 22050, 24000))
                except (Exception, SystemExit) as exc:
                    error = type(exc).__name__
                finally:
                    close = getattr(gen, "close", None)
                    if callable(close):
                        try:
                            close()
                        except Exception:
                            pass
                # Cooldown is measured from probe completion so concurrent
                # callers queued on the lock share this result instead of
                # immediately re-probing after a long timeout.
                cache = {"verified": ok, "at": time(), "error": error}
                self._tts_probe = cache
            verified = bool(cache.get("verified"))
            return {
                **status, "backend": "cloud", "configured": True,
                "verified": verified, "ready": verified,
                "status": "ready" if verified else "unavailable",
                "reason": None if verified else {
                    tts.CloudBillingRestricted.__name__: "cloud_billing_restricted",
                    tts.CloudVoiceUnavailable.__name__: "cloud_voice_unavailable",
                }.get(cache.get("error"), "cloud_probe_failed"),
                "error": cache.get("error"),
                "available_voices": [v["id"] for v in self.voices] if verified else [],
                "probed_at": round(cache.get("at", now), 3),
            }
        return {
            **status, "backend": "cloud",
            "configured": bool(config.get("cloud_configured")),
            "verified": False, "ready": False, "status": "unavailable",
            "reason": status.get("reason") or (
                "no_voices" if config.get("cloud_configured") else "cloud_not_configured"),
            "available_voices": [],
            "probed_at": round(now, 3),
        }

    def invalidate_tts_probes(self):
        """Explicitly clear cached probe results so the next refresh re-probes."""
        with self._tts_lock:
            self._tts_probe = {}
            self._lab_probe_cache = {}

    def refresh_tts_readiness(self, *, force: bool = False):
        """Re-probe the configured backend and recover/disable synth dynamically.

        In ``auto`` mode lab health is probed again after a failed probe's
        short cooldown (or immediately with ``force=True``), even when the
        current fallback is cloud. Failed lab/cloud probes are cached for the
        cooldown; concurrent callers serialize on the lock and share the first
        result instead of each issuing real network/TTS calls.
        """
        with self._tts_lock:
            status = dict(self.tts_status or {})
            config = self.tts_config or {}
            if not config:
                if not status and self.synthesize is not None:
                    status = {"status": "ready", "configured": True, "verified": True,
                              "ready": True, "reason": None,
                              "available_voices": [v["id"] for v in self.voices]}
                elif status and "ready" not in status:
                    ready = bool(self.synthesize is not None
                                 and status.get("status") == "ready")
                    status.update({"configured": True, "verified": ready, "ready": ready})
                self.tts_status = status
                return status
            now = time()
            pref = config.get("backend_pref") or "auto"
            cloud_configured = bool(config.get("cloud_configured"))
            if pref == "lab":
                state, probed_at, _lab_cached = self._lab_state_for_refresh(now, force=force)
                status = self._apply_lab_state(state, probed_at)
            elif pref == "cloud":
                if not cloud_configured:
                    status = self._apply_cloud_unconfigured(now)
                else:
                    if (status.get("backend") != "cloud" or self.synthesize is None
                            or not self.cloud_voices or force):
                        status = self._apply_cloud_config(config, now)
                    status = self._probe_cloud(config, status, now, force=force)
            else:
                state, probed_at, lab_cached = self._lab_state_for_refresh(now, force=force)
                if state["ready"]:
                    status = self._apply_lab_state(state, probed_at)
                elif cloud_configured:
                    if (status.get("backend") != "cloud" or self.synthesize is None
                            or not self.cloud_voices or force):
                        status = self._apply_cloud_config(config, now)
                    status = self._probe_cloud(config, status, now, force=force)
                    # Keep the lab failure cooldown aligned with the end of the
                    # full refresh cycle (cloud probe may itself have taken
                    # seconds), so queued concurrent callers share both results.
                    if not lab_cached and isinstance(self._lab_probe_cache.get("state"), dict):
                        self._lab_probe_cache["at"] = time()
                else:
                    status = self._apply_auto_unavailable(state, probed_at)
            self.tts_status = status
            return status

    def prewarm_voice(self, voice):
        """Only the actual cloud provider may create a text-free connection."""
        provider = self.synthesize
        if (voice and isinstance(provider, partial) and provider.func is tts.synthesize
                and voice in self.cloud_voices.values()):
            cfg = provider.keywords
            tts.prepare_connection(voice, model=cfg.get("model"), creds=cfg.get("creds"))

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
    cue = (plan_context or {}).get("delivery")
    plan = tuple(tts.spoken_delivery(text, style, cue, position + offset, total)
                 for offset, (_, text) in enumerate(items))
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
            "voice_style=%s speech_rate=%s voice_id=%s streaming=%s delivery=%s pause_ms=%s",
            sentence_id, plan_index, plan_total, plan_context.get("role"),
            plan_context.get("scene_id"), plan_context.get("intent"), style, rate,
            voice_id, plan_context.get("streaming"), plan_context.get("delivery"), pause_ms)
    tail = b""
    sample_rate = None
    seq = 0
    padded = False
    trimmer = None
    # Browser traces show successive delays from the engine's zero tail,
    # browser queue transition, our pause and the next audio lead. Bound only
    # the digital padding we own. Lab, safety and intentional pauses keep
    # their existing paths. The provider is bound in Media._apply_cloud_config.
    cue = (plan_context or {}).get("delivery")
    cloud = isinstance(provider, partial) and provider.func is tts.synthesize
    gap_ms = 0
    if (cloud and not trim_silence and style != "check_in"
            and "…" not in text and "..." not in text):
        gap_ms = tts.cloud_pause_limit(cue, rate)
        if gap_ms:
            pause_ms = max(0, pause_ms - 85)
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
            if gap_ms:
                if trimmer is None:
                    trimmer = _CloudPacing(hz, gap_ms)
                pieces = trimmer.feed(pcm)
            elif trim_silence:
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
