"""会话状态和 WebSocket 收发。"""

from base64 import b64decode
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from copy import deepcopy
from dataclasses import dataclass, field
from functools import partial
import json
from queue import Empty, Queue, SimpleQueue
import re
from threading import BoundedSemaphore, Event, Lock
import time
from time import monotonic

from conversation.deadline import (
    DELIVERY_MARGIN_SECONDS,
    EXTENDED_TURN_SECONDS,
    TURN_SECONDS,
)
from uuid import uuid4

from simple_websocket import ConnectionClosed

from conversation import service
from conversation.memory import DomainError
from conversation.turn_taking import (
    DEFAULT_POLICY,
    UtteranceBuffer,
    last_voice_at_from_media,
)
from tools.replay_contract import declared_fields, validate_message
from voice.asr import SegmentInfo
from voice.catalog import normalize_role, role_allows_voice, VOICE_ROLE_GROUP

from .archive_privacy import excluded_from_archive
from .chat_memory import memory_event
from .media import enqueue_audio, synthesize_reply


_MODEL_RESULT_MAX_AGE_S = 1.5
# final 转写到达后等待对应 segment 的宽限期。真实适配器在同一个回调里先发
# final 再发 segment（间隔为 0），这里留足一个事件循环的余量即可。
_FINAL_GRACE_SECONDS = 1.0
# 首句语音的交付期限。必须比 provider 自己的首包超时更长（实验室 15 s），
# 否则长句/男声 LoRA 还在推理时就被 app 提前取消：实测小奥/小林 26–30 字
# 首包接近 8 s，旧的 3 s 交付期限会把正常回复误杀成纯字幕。这里留 2 s 余量，
# 让 provider 先按自己的超时报错；真正卡死时再由这个兜底期限降级并取消合成。
AUDIO_DEADLINE_SECONDS = 17.0
UI_SCENES = {'lake', 'room', 'rainy', 'urban', 'dian', 'forest', 'hills', 'fog', 'dawn', 'sunset', 'night', 'city', 'rain', 'snow'}


@dataclass
class Turn:
    id: str = field(default_factory=lambda: uuid4().hex)
    cancelled: Event = field(default_factory=Event)
    pending: dict[str, str] = field(default_factory=dict)
    future: Future | None = None
    deadline: float = 0.0
    ctx: dict = field(default_factory=dict)
    text: str = ""
    audio: Queue = field(default_factory=lambda: Queue(maxsize=32))
    audio_future: Future | None = None
    audio_wait: deque = field(default_factory=deque)
    audio_deadline: float = 0.0
    audio_failed: bool = False
    audio_delivered: set = field(default_factory=set)
    playing: set = field(default_factory=set)
    archived: bool = False
    # --- incremental streaming (PR67) ---
    streaming: bool = False
    stream_events: Queue = field(default_factory=Queue)
    stream_sentences: list[str] = field(default_factory=list)
    sentence_ids: list[str] = field(default_factory=list)
    delta_seq: int = 0
    delta_started: bool = False
    delta_finished: bool = False
    generation_done: bool = False
    tts_queue: deque = field(default_factory=deque)
    tts_active: bool = False
    tts_future: Future | None = None
    voice_id: str | None = None
    voice_style: str = "neutral"
    intent: str | None = None
    tts_index: int = 0
    timing: dict = field(default_factory=dict)
    sentences_timing: dict = field(default_factory=dict)
    finished_logged: bool = False


@dataclass
class _PendingAsrSegment:
    text: str
    received_at: float
    speech_epoch: int
    segment: SegmentInfo | None = None


class LogicalSession:
    def __init__(self, user_id, page_id):
        self.id = uuid4().hex
        self.user_id = user_id
        self.page_id = page_id
        self.lock = Lock()
        self.summary_lock = Lock()
        self.summary_sealed = False
        self.owner = None
        self.last_seen = monotonic()
        self.opened = False
        self.archive_enabled = False
        self.last_turn_id = None
        self.active = None
        self.scene_id = "default"
        self.client_scene = "default"
        self.discovered = []
        self.object_id = ""
        self.environment = ""
        self.inputs = {}
        # ASR 分段适配器可能把同一个 input_id 的 segment 补发两次；只保留
        # 最近一批，既挡住重复入缓冲，又不随会话无限增长。
        self.seen_segments = deque(maxlen=64)
        self.voice = None
        self.role = "psyche"
        self.tts_degraded = False
        # 一条消息对应一句助手文本；extended 一轮就有 6–12 句。240 条能覆盖
        # 两次摘要刷新之间的 10 个长回合，避免中途把用户刚说的目标挤掉。
        self.history = deque(maxlen=240)
        self.turn_seq = 0
        self.audio_seq = -1
        self.audio_epoch = 0
        self.vision_seq = -1
        self.vision_revoked_ms = -1
        self.vision_model_ms = -1
        self.vision_motion_ms = -1
        self.vision_at = 0.0
        # 最近一批视觉判据，只作为下一轮对话的弱线索；不落库、不回传页面。
        # 4 Hz 的表情结果会和行为事件抢位置：8 条只够 1–2 秒，留 24 条才能
        # 覆盖 12 秒窗口里的嘴部/转头证据。
        self.observations = deque(maxlen=24)
        self.affect_state = None
        self.affect_history = deque(maxlen=24)
        self.affect_summary = None

    def record_affect(self, state):
        self.affect_state = state
        self.affect_history.append(state)
        affect = state["affect"]
        summary = self.affect_summary
        if summary is None:
            self.affect_summary = {
                "samples": 1, "start_ms": state["captured_ms"], "end_ms": state["captured_ms"],
                "mean_valence": affect["valence"], "mean_arousal": affect["arousal"],
            }
            return
        summary["samples"] += 1
        summary["end_ms"] = state["captured_ms"]
        for key in ("valence", "arousal"):
            mean = "mean_" + key
            summary[mean] += (affect[key] - summary[mean]) / summary["samples"]

    def clear_live_vision(self):
        self.vision_at = 0.0
        self.affect_state = None
        self.observations.clear()

    def stop_turn(self):
        if self.active is not None:
            self.active.cancelled.set()
            if self.active.future is not None:
                self.active.future.cancel()
            if self.active.audio_future is not None:
                self.active.audio_future.cancel()
            if self.active.tts_future is not None:
                self.active.tts_future.cancel()
            self.active.tts_queue.clear()
            self.active = None

    def refresh_summary(self, logger, ctx, text, history):
        # SQLite I/O stays off the WebSocket lock. Explicit close serializes
        # deletion with every refresh, including work already in the executor.
        try:
            with self.summary_lock:
                if not self.summary_sealed:
                    service.refresh_summary(ctx, text, history)
        except Exception:
            logger.exception("摘要刷新失败，已忽略")

    def context(self, turn_id, input_id=None):
        now = monotonic()
        state = self.affect_state
        if state is not None and now - state["at"] > _MODEL_RESULT_MAX_AGE_S:
            self.affect_state = state = None
        return {
            "user_id": self.user_id, "session_id": self.id, "turn_id": turn_id,
            "input_id": input_id, "role": self.role,
            "background": {}, "history": list(self.history),
            "archive_enabled": self.archive_enabled, "decision_trace_sink": [],
            "turn_seq": self.turn_seq,
            "affect_state": deepcopy(state),
            "affect_history": deepcopy(list(self.affect_history)),
            "affect_summary": dict(self.affect_summary) if self.affect_summary else None,
            # 分类线索比行为事件更易过时，使用更短的有效期。
            "observations": [dict(item) for item in self.observations
                             if now - item["at"] <= (
                                 _MODEL_RESULT_MAX_AGE_S if item["event"] == "model_result" else 12
                             )],
        }


class SessionRegistry:
    def __init__(self):
        self.lock = Lock()
        self.pages = {}
        self.sessions = {}
        self.executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="psyche")
        self.slots = BoundedSemaphore(8)

    def bootstrap(self, user_id, page_id):
        with self.lock:
            cutoff = monotonic() - 1800
            for key, session in list(self.pages.items()):
                with session.lock:
                    if session.owner is None and session.last_seen < cutoff:
                        with session.summary_lock:
                            session.summary_sealed = True
                        del self.pages[key]
                        del self.sessions[session.id]
            key = (user_id, page_id)
            if key not in self.pages:
                session = LogicalSession(user_id, page_id)
                self.pages[key] = session
                self.sessions[session.id] = session
            session = self.pages[key]
            with session.lock:
                session.last_seen = monotonic()
            return session

    def close_session(self, user_id, session_id, store):
        with self.lock:
            session = self.sessions.get(session_id)
            if session is not None and session.user_id == user_id:
                with session.lock, session.summary_lock:
                    store.delete_summary(user_id, session_id)
                    session.summary_sealed = True
                    session.stop_turn()
                    session.owner = None
                    del self.pages[(user_id, session.page_id)]
                    del self.sessions[session_id]
                return
        # A summary may outlive the registry after expiry or restart. Only the
        # caller's row can be deleted, regardless of whether the ID is known.
        store.delete_summary(user_id, session_id)

    def claim(self, user_id, session_id, owner):
        with self.lock:
            session = self.sessions.get(session_id)
            if session is None or session.user_id != user_id:
                return None
            with session.lock:
                if session.owner is None and monotonic() - session.last_seen >= 1800:
                    return None
                session.stop_turn()
                session.clear_live_vision()
                session.owner = owner
            return session

    def submit(self, fn, *args, **kwargs):
        if not self.slots.acquire(blocking=False):
            return None
        try:
            future = self.executor.submit(fn, *args, **kwargs)
        except RuntimeError:
            self.slots.release()
            raise
        future.add_done_callback(lambda _: self.slots.release())
        return future


def parse_frame(raw, catalog):
    if not isinstance(raw, str):
        raise ValueError("请发送 JSON 文本帧。")
    frame = json.loads(raw)
    if not isinstance(frame, dict):
        raise ValueError("事件必须是 JSON 对象。")
    if type(frame.get("v")) is int and frame["v"] != catalog["version"]:
        return frame, "UNSUPPORTED_VERSION"
    validate_message("client", frame, catalog)
    return frame, None


def serve(ws, user_id, registry, catalog, logger, media, vision_enabled):
    logical = None
    owner = object()
    session_id = None
    audio_output = False
    asr = None
    asr_failed = False
    legacy_asr = False
    # 按首次收到 final 或 segment 的次序入队，后一句有分段时也不能越过
    # 等待分段的前一句。对应 segment 到达时补上时长和媒体时间戳。
    pending_asr: dict[str, _PendingAsrSegment] = {}
    speech_epoch = 0
    speech_onset_ms = -1
    asr_events = SimpleQueue()
    voice_ids = {v["id"] for v in media.voices}
    # 一段用户话语可以跨很多 ASR 片段；只在 hold 到期/明确结束时提交一次。
    utterance = UtteranceBuffer(policy=DEFAULT_POLICY)
    speech_active = False
    voice_anchor = None          # (收到该块时的 monotonic 秒, 该块的媒体时间戳 ms)
    last_segment_voice_ms = None  # 上一段最后有声的媒体时间戳，用于段间停顿
    emitted = {"key": None}
    streaming_mode = False

    def send(event_type, **fields):
        ws.send(json.dumps(dict(v=1, type=event_type, session_id=session_id, **fields),
                           ensure_ascii=False))

    def error(code, message, *, retryable=False, **fields):
        send("session.error", code=code, message=message, retryable=retryable, **fields)

    def state(turn_id, name, reason, **fields):
        # 50 ms 的循环里同一个状态会反复出现；只在状态真正变化时发一次。
        key = (turn_id, name)
        if emitted["key"] == key:
            return
        emitted["key"] = key
        send("turn.state", turn_id=turn_id, state=name, reason=reason, **fields)

    def _now_ms():
        return int(time.time() * 1000)

    def timing_mark(turn, key):
        if turn.timing and turn.timing.get(key) is None:
            turn.timing[key] = _now_ms()

    def timing_sentence(turn, sentence_id, key, chars=None):
        item = turn.sentences_timing.setdefault(sentence_id, {"sentenceId": sentence_id})
        if chars is not None:
            item.setdefault("chars", chars)
        if item.get(key) is None:
            item[key] = _now_ms()

    def init_timing(turn, reason):
        turn.voice_id = (media.cloud_voice(logical.voice)
                         or logical.voice or media.default_voice or "")
        turn.timing = {
            "turnId": turn.id, "sentenceId": None,
            "sceneId": logical.client_scene or logical.scene_id,
            "voiceId": turn.voice_id,
            "asrFinalAt": _now_ms() if reason == "voice_input" else None,
            "modelFirstTokenAt": None, "sentenceReadyAt": None, "ttsRequestAt": None,
            "firstAudioAt": None, "captionShownAt": None, "cancelAt": None,
            "audioEndAt": None, "errorCode": None,
        }
        turn.sentences_timing = {}

    def finish_timing(turn, error_code=None):
        if turn is None or turn.finished_logged or not turn.timing:
            return
        turn.finished_logged = True
        if error_code and not turn.timing.get("errorCode"):
            turn.timing["errorCode"] = error_code
        record = dict(turn.timing)
        if record.get("sentenceId") is None and turn.sentence_ids:
            record["sentenceId"] = turn.sentence_ids[0]
        sentences = list(turn.sentences_timing.values())
        record["sentences"] = sentences
        record["audioQueue"] = [item for item in sentences if item.get("ttsRequestAt") is not None]
        logger.info("turn_timing %s", json.dumps(record, ensure_ascii=False))

    def cancel(turn_id, reason):
        turn = logical.active
        if turn is None or turn.id != turn_id:
            return
        if turn.streaming:
            turn.timing["cancelAt"] = _now_ms()
            state(turn_id, "interrupting", reason)
            finish_delta(turn)
            logical.stop_turn()
            finish_timing(turn, "CANCELLED")
            send("turn.cancel", turn_id=turn_id, reason=reason)
            state(turn_id, "interrupted", reason)
        else:
            logical.stop_turn()
            finish_timing(turn, "CANCELLED")
            send("turn.cancel", turn_id=turn_id, reason=reason)
            state(turn_id, "interrupted", reason)

    def archive(op, *args):
        try:
            return service.archive_operation(op, user_id, logical.id, *args)
        except DomainError as exc:
            logger.warning("会话存档操作失败 operation=%s session_id=%s code=%s",
                           op, logical.id, exc.code)
            return False

    def can_archive(turn, reply):
        if not logical.archive_enabled or not turn.text:
            return False
        # Use the summary policy for the entire archived turn, including the
        # approved sentences that may later be acknowledged as delivered.
        return not any(excluded_from_archive(text)
                       for text in [turn.text, *reply["sentences"]])

    def publish(turn, reply):
        # Legacy (non-streaming) delivery path: kept byte-for-byte compatible for
        # old clients that did not opt into session.ready.streaming=true.
        if logical.active is not turn or turn.cancelled.is_set():
            return
        turn.intent = reply.get("intent")
        if can_archive(turn, reply):
            turn.archived = archive("archive_turn", turn.id, turn.text)
        for sentence in reply["sentences"]:
            sentence_id = uuid4().hex
            turn.pending[sentence_id] = sentence
            turn.sentence_ids.append(sentence_id)
            send("reply.text", turn_id=turn.id, sentence_id=sentence_id,
                 text=sentence, voice_style=reply["voice_style"])
            timing_mark(turn, "sentenceReadyAt")
            if turn.timing.get("sentenceId") is None:
                turn.timing["sentenceId"] = sentence_id
            timing_sentence(turn, sentence_id, "sentenceReadyAt", len(sentence))
        trace = turn.ctx["decision_trace_sink"]
        if trace:
            logger.info("对话审计 session_id=%s turn_id=%s decision=%s sentence_ids=%s",
                        logical.id, turn.id, trace[-1]["outcome"], ",".join(turn.pending))
        if audio_output and turn.pending:
            timing_mark(turn, "ttsRequestAt")
            for sentence_id in turn.pending:
                timing_sentence(turn, sentence_id,
                                "ttsRequestAt", len(turn.pending[sentence_id]))
            turn.audio_wait.extend(turn.pending)
            turn.audio_deadline = monotonic() + AUDIO_DEADLINE_SECONDS
            rate = service.speech_rate_factor(turn.ctx, turn.text)
            plan_context = {
                "reply_id": turn.id, "role": logical.role,
                "scene_id": turn.ctx.get("scene_id", logical.client_scene),
                "intent": reply.get("intent"), "voice_style": reply["voice_style"],
                "speech_rate": rate, "streaming": turn.streaming,
                "voice_id": turn.voice_id or logical.voice,
            }
            turn.audio_future = registry.submit(
                synthesize_reply, media.synthesize, tuple(turn.pending.items()),
                reply["voice_style"], rate, turn.cancelled.is_set,
                partial(enqueue_audio, turn.audio, turn.cancelled.is_set),
                media.cloud_voice(logical.voice),
                trim_silence=media.trim_silence,
                voice_id=turn.voice_id or None,
                plan_context=plan_context, position=0,
                total_hint=len(turn.pending),
            )
            if turn.audio_future is None:
                while turn.audio_wait:
                    audio_error(turn.id, turn.audio_wait.popleft())

    # ------------------------------------------------------------------
    # Streaming delivery (PR67): the model worker pushes raw deltas and
    # approved sentences into turn.stream_events; only this WebSocket loop
    # sends frames and schedules per-sentence TTS in order.
    def emit_delta(turn, text):
        if logical.active is not turn or turn.cancelled.is_set():
            return
        if not turn.delta_started:
            turn.delta_started = True
            state(turn.id, "streaming", "model_stream")
        send("reply.delta", turn_id=turn.id, seq=turn.delta_seq, text=text, is_final=False)
        turn.delta_seq += 1

    def finish_delta(turn):
        if turn.delta_started and not turn.delta_finished and not turn.cancelled.is_set():
            turn.delta_finished = True
            send("reply.delta", turn_id=turn.id, seq=turn.delta_seq, text="", is_final=True)
            turn.delta_seq += 1

    def pump_tts(turn):
        if (logical.active is not turn or turn.cancelled.is_set() or turn.audio_failed
                or turn.tts_active or not turn.tts_queue
                or not audio_output or media.synthesize is None):
            return
        sentence_id, text = turn.tts_queue.popleft()
        if sentence_id not in turn.pending:
            return pump_tts(turn)
        turn.tts_active = True
        timing_mark(turn, "ttsRequestAt")
        timing_sentence(turn, sentence_id, "ttsRequestAt", len(text))
        if turn.timing.get("firstAudioAt") is None:
            state(turn.id, "tts_preparing", "tts_request")
        if sentence_id not in turn.audio_wait:
            turn.audio_wait.append(sentence_id)
        turn.audio_deadline = monotonic() + AUDIO_DEADLINE_SECONDS
        rate = service.speech_rate_factor(turn.ctx, turn.text)
        voice_param = media.cloud_voice(logical.voice)
        cancelled_audio = lambda: turn.cancelled.is_set() or turn.audio_failed
        index = turn.tts_index
        turn.tts_index += 1
        # 生成尚未结束时至少保留“后面还有一句”的整轮位置，避免第一句被
        # 误当成 total==1 的孤立首句；流结束后按队列剩余数给出准确 total。
        if turn.generation_done:
            total_hint = index + 1 + len(turn.tts_queue)
        else:
            total_hint = index + 1 + max(1, len(turn.tts_queue))
        plan_context = {
            "reply_id": turn.id, "role": logical.role,
            "scene_id": turn.ctx.get("scene_id", logical.client_scene),
            "intent": turn.intent or "pending", "voice_style": turn.voice_style,
            "speech_rate": rate, "streaming": turn.streaming,
            "voice_id": turn.voice_id or logical.voice,
        }
        turn.tts_future = registry.submit(
            synthesize_reply, media.synthesize, ((sentence_id, text),),
            turn.voice_style, rate, cancelled_audio,
            partial(enqueue_audio, turn.audio, cancelled_audio),
            voice_param, trim_silence=media.trim_silence,
            voice_id=turn.voice_id or None,
            plan_context=plan_context, position=index, total_hint=total_hint,
        )
        if turn.tts_future is None:
            turn.tts_active = False
            degrade_audio(turn)

    def deliver_sentence(turn, sentence_id, text, voice_style):
        if logical.active is not turn or turn.cancelled.is_set():
            return
        if sentence_id in turn.pending:
            return
        voice_style = voice_style or "neutral"
        turn.pending[sentence_id] = text
        turn.voice_style = voice_style
        turn.stream_sentences.append(text)
        turn.sentence_ids.append(sentence_id)
        send("reply.text", turn_id=turn.id, sentence_id=sentence_id, text=text,
             voice_style=voice_style)
        timing_mark(turn, "sentenceReadyAt")
        if turn.timing.get("sentenceId") is None:
            turn.timing["sentenceId"] = sentence_id
        timing_sentence(turn, sentence_id, "sentenceReadyAt", len(text))
        if audio_output and media.synthesize is not None and not turn.audio_failed:
            turn.tts_queue.append((sentence_id, text))

    def drain_stream(turn):
        if turn is None or not turn.streaming:
            return
        while True:
            try:
                item = turn.stream_events.get_nowait()
            except Empty:
                break
            if logical.active is not turn or turn.cancelled.is_set():
                continue
            if item[0] == "model_token":
                timing_mark(turn, "modelFirstTokenAt")
            elif item[0] == "delta":
                emit_delta(turn, item[1])
            elif item[0] == "sentence":
                _, sentence_id, text, voice_style = item
                deliver_sentence(turn, sentence_id, text, voice_style)
        if logical.active is turn and not turn.cancelled.is_set():
            pump_tts(turn)

    def deliver_stream():
        turn = logical.active
        if turn is None or not turn.streaming:
            return
        drain_stream(turn)
        if turn.tts_active and turn.tts_future is not None and turn.tts_future.done():
            try:
                turn.tts_future.result()
            except Exception:
                pass
            turn.tts_future = None
            turn.tts_active = False
            # A failed sentence leaves its session.error in turn.audio. Drain
            # it before considering the next queued sentence, otherwise a fast
            # worker could start TTS for sentence two right after sentence one
            # failed and before degrade_audio runs.
            deliver_audio()
        if not turn.tts_active:
            pump_tts(turn)

    def publish_streaming(turn, reply):
        if logical.active is not turn or turn.cancelled.is_set():
            return
        if can_archive(turn, reply):
            turn.archived = archive("archive_turn", turn.id, turn.text)
        voice_style = reply.get("voice_style", "neutral")
        turn.intent = reply.get("intent")
        turn.generation_done = True
        already = list(turn.stream_sentences)
        matched = 0
        for sentence in reply["sentences"]:
            if matched < len(already) and already[matched] == sentence:
                matched += 1
                continue
            deliver_sentence(turn, uuid4().hex, sentence, voice_style)
        pump_tts(turn)
        trace = turn.ctx["decision_trace_sink"]
        if trace:
            logger.info("对话审计 session_id=%s turn_id=%s decision=%s sentence_ids=%s",
                        logical.id, turn.id, trace[-1]["outcome"], ",".join(turn.sentence_ids))
        finish_delta(turn)
        if not turn.pending and not turn.tts_active and not turn.tts_queue:
            logical.stop_turn()
            timing_mark(turn, "audioEndAt")
            finish_timing(turn)
            state(turn.id, "ready", "stream_complete")

    def audio_error(turn_id, sentence_id, reason=None):
        error("TTS_UNAVAILABLE", reason or "当前语音服务暂不可用，已切换到字幕。", retryable=True,
              turn_id=turn_id, sentence_id=sentence_id)

    def degrade_audio(turn, reason=None):
        # 一句没有声音，整轮都不再发声：已经播出的保留，后面的句子只显示
        # 字幕。超时、显式错误、断流和空音频都走这一条路径。reason 保留
        # provider 的具体原因（例如“语音首包等待超时”）给 UI 和日志。
        if turn.audio_failed:
            return
        turn.audio_failed = True
        turn.ctx["tts_degraded"] = True
        logical.tts_degraded = True
        if turn.timing:
            turn.timing["errorCode"] = "TTS_UNAVAILABLE"
            if reason:
                turn.timing["errorMessage"] = reason
        waiting = list(turn.audio_wait)
        if turn.streaming:
            # Keep the model stream alive: only speech is downgraded. The
            # remaining text sentences still arrive as captions.
            turn.tts_queue.clear()
            turn.audio_wait.clear()
            for sentence in waiting:
                turn.sentences_timing.setdefault(sentence, {"sentenceId": sentence})["errorCode"] = "TTS_UNAVAILABLE"
                audio_error(turn.id, sentence, reason)
        else:
            turn.cancelled.set()
            for sentence in waiting:
                turn.sentences_timing.setdefault(sentence, {"sentenceId": sentence})["errorCode"] = "TTS_UNAVAILABLE"
                audio_error(turn.id, sentence, reason)

    def deliver_audio():
        turn = logical.active
        if turn is None or not turn.audio_wait:
            return
        for _ in range(4):
            try:
                kind, fields = turn.audio.get_nowait()
            except Empty:
                break
            sentence = fields["sentence_id"]
            if sentence not in turn.audio_wait:
                continue
            if turn.audio_failed:
                # 整轮语音已降级为字幕：继续排空队列，合成线程才不会卡在
                # 满队列上；但不再向前端发任何音频块。
                if kind == "session.error" or fields.get("is_last"):
                    turn.audio_wait.remove(sentence)
                continue
            if kind == "session.error":
                # 显式 TTS 错误立即让整轮降级；失败句和后面所有句子都发
                # 一次统一的字幕回执，不能只丢一句后继续播下一句。
                degrade_audio(turn, fields.get("message"))
                continue
            if sentence in turn.pending:
                send(kind, turn_id=turn.id, **fields)
                if kind == "reply.audio":
                    logical.tts_degraded = False
                    timing_mark(turn, "firstAudioAt")
                    timing_sentence(turn, sentence, "firstAudioAt")
            if fields.get("is_last"):
                turn.audio_delivered.add(sentence)
                turn.audio_wait.remove(sentence)
            turn.audio_deadline = monotonic() + AUDIO_DEADLINE_SECONDS
        if (not turn.audio_failed and turn.audio_wait
                and monotonic() >= turn.audio_deadline):
            # 队首句子缺音频时不能跳过它去播第二句。整轮语音一起降级为
            # 字幕（文字已单独送达），迟到的音频块在下面被丢弃。已经出过
            # 首包后中途卡住属于合成超时，不和首包等待超时混为一谈。
            had_audio = bool(turn.audio_delivered or (turn.timing and turn.timing.get("firstAudioAt") is not None))
            degrade_audio(turn, "语音合成超时，已切换到字幕。" if had_audio
                          else "语音首包等待超时，已切换到字幕。")

    def remember_context(frame):
        scene_id = frame.get("scene_id")
        if isinstance(scene_id, str) and scene_id in UI_SCENES:
            logical.client_scene = scene_id
        discovered = frame.get("discovered")
        if isinstance(discovered, list):
            logical.discovered = [item for item in discovered
                                  if isinstance(item, str) and 0 < len(item) <= 80][:64]
        object_id = frame.get("object_id")
        if isinstance(object_id, str) and 0 < len(object_id) <= 80:
            logical.object_id = object_id
        environment = frame.get("environment")
        if isinstance(environment, str) and 0 < len(environment) <= 240:
            logical.environment = environment

    def begin():
        if logical.opened:
            state(logical.last_turn_id, "ready", "reconnected")
            return
        turn = Turn()
        turn.streaming = streaming_mode
        logical.opened = True
        logical.archive_enabled = archive("start_archive_session")
        logical.last_turn_id = turn.id
        logical.active = turn
        turn.ctx = logical.context(turn.id)
        turn.ctx["scene_id"] = logical.client_scene
        turn.ctx["discovered_objects"] = list(logical.discovered)
        turn.ctx["object_id"] = logical.object_id or None
        turn.ctx["environment"] = logical.environment or None
        turn.ctx["audio_output"] = audio_output
        turn.ctx["tts_degraded"] = bool(logical.tts_degraded)
        init_timing(turn, "greeting")
        state(turn.id, "preparing", "greeting")
        reply = service.opening(turn.ctx)
        if turn.streaming:
            publish_streaming(turn, reply)
        else:
            publish(turn, reply)

    def accept_text(input_id, text, reason, *, turn_id=None, context_frame=None):
        text = text.strip()
        # 键盘仍有 2000 字上限；语音独白可以长得多，不能因为 3 分钟就被拒。
        limit = 8_000 if reason == "voice_input" else 2_000
        if not text or len(text) > limit or not input_id.strip() or len(input_id) > 128:
            error("INVALID_EVENT", "文字或输入标识格式无效。")
            return
        previous = logical.inputs.get(input_id)
        if previous is not None:
            if previous == text:
                send("transcript", input_id=input_id, text=text, is_final=True)
            else:
                error("CONFLICT", "同一个 input_id 已用于其他文字。")
            return
        if context_frame is not None:
            remember_context(context_frame)
        turn = Turn() if turn_id is None else Turn(id=turn_id)
        turn.streaming = streaming_mode
        if logical.active is not None and logical.active.id != turn.id:
            cancel(logical.active.id, "barge_in" if reason == "voice_input" else "new_input")
        logical.turn_seq += 1
        turn.ctx = logical.context(turn.id, input_id)
        turn.ctx["scene_id"] = logical.client_scene
        turn.ctx["discovered_objects"] = list(logical.discovered)
        turn.ctx["object_id"] = logical.object_id or None
        turn.ctx["environment"] = logical.environment or None
        turn.ctx["audio_output"] = audio_output
        turn.ctx["tts_degraded"] = bool(logical.tts_degraded)
        turn.text = text
        init_timing(turn, reason)
        if turn.streaming:
            observed_model_token = {"seen": False}
            def push_model_delta(fragment, target=turn, seen=observed_model_token):
                # Timing-only observation of the raw model stream; the fragment
                # itself is never forwarded before independent review approves it.
                if not seen["seen"]:
                    seen["seen"] = True
                    target.stream_events.put(("model_token",))
            def push_delta(fragment, target=turn):
                target.stream_events.put(("delta", fragment))
            def push_sentence(sentence, style, target=turn):
                target.stream_events.put(("sentence", uuid4().hex, sentence, style))
            turn.ctx["_stream_hooks"] = {
                "model_delta": push_model_delta,
                "delta": push_delta,
                "sentence": push_sentence,
            }
        seconds = (EXTENDED_TURN_SECONDS
                   if service.reply_mode(text) == service.EXTENDED else TURN_SECONDS)
        turn.deadline = monotonic() + seconds
        turn.ctx["provider_deadline"] = turn.deadline - DELIVERY_MARGIN_SECONDS
        turn.future = registry.submit(service.respond, turn.ctx, text, turn.cancelled.is_set)
        if turn.future is None:
            turn.timing["errorCode"] = "MODEL_TIMEOUT"
            finish_timing(turn)
            error("MODEL_TIMEOUT", "服务繁忙，请重试。", retryable=True)
            return
        logical.active = turn
        logical.last_turn_id = turn.id
        logical.inputs[input_id] = text
        logical.history.append({"role": "user", "text": text,
                                "turn_id": turn.id, "ts": time.time()})
        if logical.turn_seq % 10 == 0:
            # 快照必须在 WebSocket 线程里取：后台线程 list(deque) 与主循环的
            # append 并发时会抛 "deque mutated during iteration"。
            # 不在 WebSocket 循环里等 SQLite；槽位用满时跳过本轮，下个
            # 十轮或断开时仍会落盘。
            registry.submit(logical.refresh_summary, logger, turn.ctx, text,
                            list(logical.history))
        send("transcript", input_id=input_id, text=text, is_final=True)
        expression = {"expression": "attentive"} if logical.vision_at > monotonic() - 1.5 else {}
        state(turn.id, "preparing", reason, input_id=input_id, **expression)

    def deliver_result():
        turn = logical.active
        if turn is None or turn.future is None:
            return
        if monotonic() >= turn.deadline:
            turn.timing["errorCode"] = "MODEL_TIMEOUT"
            timing_mark(turn, "audioEndAt")
            finish_timing(turn)
            logical.stop_turn()
            state(turn.id, "ready", "reply_failed")
            error("MODEL_TIMEOUT", "回复等待超时，请重新发送。", retryable=True, turn_id=turn.id)
            return
        if not turn.future.done():
            return
        try:
            reply = turn.future.result()
        except Exception:
            logger.exception("文字回复失败")
            turn.timing["errorCode"] = "MODEL_TIMEOUT"
            timing_mark(turn, "audioEndAt")
            finish_timing(turn)
            logical.stop_turn()
            state(turn.id, "ready", "reply_failed")
            error("MODEL_TIMEOUT", "暂时无法回复，请重新提交。", retryable=True, turn_id=turn.id)
        else:
            turn.future = None
            if turn.streaming:
                drain_stream(turn)
            try:
                result = memory_event(turn.ctx, turn.text, reply.get("memory_draft"))
            except DomainError as exc:
                error(exc.code, exc.message, retryable=exc.retryable, turn_id=turn.id)
            else:
                if result:
                    send(result[0], **result[1])
            if reply.get("intent") == "practice":
                logical.scene_id = "practice"
                if turn.timing:
                    turn.timing["sceneId"] = "practice"
                send("scene.set", turn_id=turn.id, scene_id="practice",
                     transition_ms=350, reason="practice")
            if turn.streaming:
                publish_streaming(turn, reply)
            else:
                publish(turn, reply)

    def playback(frame):
        turn = logical.active
        sentence_id = frame["sentence_id"]
        if turn is None or turn.id != frame["turn_id"] or sentence_id not in turn.pending:
            return
        receipt = frame["state"]
        if receipt in ("started", "shown"):
            timing_mark(turn, "captionShownAt")
            timing_sentence(turn, sentence_id, "captionShownAt")
        if receipt == "started" and sentence_id not in turn.playing:
            turn.playing.add(sentence_id)
            state(turn.id, "speaking", "playback_started")
        if receipt == "shown" or (receipt == "ended" and sentence_id in turn.audio_delivered):
            text = turn.pending.pop(sentence_id)
            turn.playing.discard(sentence_id)
            if receipt == "ended":
                timing_sentence(turn, sentence_id, "audioEndAt")
            if turn.archived:
                archive("archive_sentence", turn.id, sentence_id, text)
            logical.history.append({"role": "assistant", "text": text,
                                    "turn_id": turn.id, "ts": time.time()})
            if not turn.pending:
                if not turn.streaming or turn.generation_done:
                    logical.stop_turn()
                    timing_mark(turn, "audioEndAt")
                    finish_timing(turn)
                    state(turn.id, "ready", receipt)

    def enqueue_transcript(input_id, text, is_final):
        asr_events.put(("transcript", (input_id, text, is_final)))

    def enqueue_speech(active, t_ms, level):
        asr_events.put(("speech", (active, t_ms, level)))

    def enqueue_segment(info):
        asr_events.put(("segment", info))

    def enqueue_asr_error(code, message, retryable):
        asr_events.put(("error", (code, message, retryable)))

    def reset_audio_ingest():
        nonlocal asr, asr_failed, legacy_asr, voice_anchor, last_segment_voice_ms
        nonlocal speech_active, speech_onset_ms
        old = asr
        asr = None
        legacy_asr = False
        asr_failed = False
        utterance.clear()
        pending_asr.clear()
        speech_active = False
        speech_onset_ms = -1
        voice_anchor = None
        last_segment_voice_ms = None
        # Drop any queued callbacks/transcripts from the previous audio epoch.
        while not asr_events.empty():
            try:
                asr_events.get_nowait()
            except Empty:
                break
        if old is not None:
            try:
                old.close()
            except Exception:
                logger.exception("关闭旧 ASR 流失败，已忽略")

    def audio_input(frame):
        nonlocal asr, asr_failed, legacy_asr, voice_anchor
        epoch = frame.get("epoch", 0)
        if epoch != logical.audio_epoch:
            logical.audio_epoch = epoch
            logical.audio_seq = -1
            reset_audio_ingest()
        if frame["seq"] <= logical.audio_seq:
            return
        logical.audio_seq = frame["seq"]
        # 媒体时间戳和 monotonic 的锚点；ASR 元数据只带媒体时钟，转换在此完成。
        voice_anchor = (monotonic(), frame["t_ms"])
        if media.open_asr is None or asr_failed:
            if not asr_failed:
                error("ASR_UNAVAILABLE", "语音识别暂不可用，请稍后重试或检查麦克风权限。")
                asr_failed = True
            return
        if asr is None:
            try:
                asr = media.open_asr(
                    logical.id, enqueue_transcript,
                    on_speech=enqueue_speech, on_segment=enqueue_segment,
                    on_error=enqueue_asr_error,
                )
            except TypeError:
                # 旧注入实现只有 on_transcript；退回“每个 final 立即提交”，
                # 至少不会整条语音链路失效。
                try:
                    asr = media.open_asr(logical.id, enqueue_transcript,
                                         on_error=enqueue_asr_error)
                    legacy_asr = True
                except Exception:
                    error("ASR_UNAVAILABLE", "语音识别暂不可用，请稍后重试或检查麦克风权限。")
                    asr_failed = True
                    return
            except Exception:
                error("ASR_UNAVAILABLE", "语音识别暂不可用，请稍后重试或检查麦克风权限。")
                asr_failed = True
                return
        asr.feed(b64decode(frame["data"], validate=True), frame["seq"], frame["t_ms"])

    def heard_text(text):
        return re.sub(r"[\W_]+", "", text or "").casefold()

    def ignore_echo_or_backchannel(text):
        """回接词不算话轮；正在播的句子被 ASR 原样听见时按回声丢弃。

        回声过滤不能只看“是不是子串”：真实打断常常只是复述句中几个字
        （如“工作很累”），整句丢弃会让用户说了话却没有任何反应。整句
        相同仍按回声处理（短句如“我在听”也拦得住）；子串则要求够长且
        覆盖播出句的大部分。
        """
        heard = heard_text(text)
        if heard in {"", "嗯", "啊", "哦", "好", "嗯嗯", "对", "是的", "好的"}:
            return True
        turn = logical.active
        if turn is not None and turn.playing:
            targets = [heard_text(turn.pending[key]) for key in turn.playing
                       if key in turn.pending]
            for line in targets:
                if heard == line:
                    return True
                if (len(heard) >= 8 and heard in line
                        and len(heard) * 10 >= len(line) * 6):
                    return True
        return False

    def open_utterance(now):
        if utterance.current is None:
            utterance.begin(now=now, input_id=uuid4().hex, turn_id=uuid4().hex)
        return utterance.current

    def accept_segment(info):
        nonlocal last_segment_voice_ms
        text = (info.text or "").strip()
        if not text:
            return
        now = monotonic()
        current = open_utterance(now)
        pause_ms = 0
        if last_segment_voice_ms is not None:
            pause_ms = max(0, int(info.onset_t_ms) - last_segment_voice_ms)
        last_voice_at = now
        if voice_anchor is not None:
            anchor_at, anchor_ms = voice_anchor
            last_voice_at = last_voice_at_from_media(
                anchor_at, anchor_ms, info.last_voice_t_ms)
        utterance.add(
            text, now=now, voiced_ms=info.voiced_ms, pause_ms=pause_ms,
            last_voice_at=last_voice_at,
        )
        last_segment_voice_ms = int(info.last_voice_t_ms)
        # 中间片段只作为字幕预览；真正的 final 在 hold 到期时提交一次。
        send("transcript", input_id=current.input_id, text=current.text, is_final=False)
        name = "listening" if speech_active else "waiting"
        state(utterance.turn_id, name, "voice_segment")

    def flush_asr(*, force=False):
        nonlocal speech_active
        now = monotonic()
        while pending_asr:
            input_id = next(iter(pending_asr))
            item = pending_asr[input_id]
            if item.segment is None and not force and now - item.received_at < _FINAL_GRACE_SECONDS:
                break
            del pending_asr[input_id]
            if input_id in logical.inputs or input_id in logical.seen_segments:
                continue
            logical.seen_segments.append(input_id)
            if item.segment is not None:
                accept_segment(item.segment)
                continue
            # 缺 segment 时也可能缺 speech(False)。只结束该 final 对应的
            # 发声阶段，不能中断随后已经开始的一段话。
            if item.speech_epoch == speech_epoch:
                speech_active = False
            current = open_utterance(now)
            utterance.add(item.text, now=now)
            send("transcript", input_id=current.input_id,
                 text=current.text, is_final=False)

    def deliver_asr():
        nonlocal speech_active, last_segment_voice_ms, speech_epoch, speech_onset_ms
        for _ in range(32):
            try:
                kind, fields = asr_events.get_nowait()
            except Empty:
                break
            if kind == "error":
                code, message, retryable = fields
                if code == "AUDIO_GAP":
                    # 音频丢块后本段不可信；丢弃文本和迟到的 segment。
                    utterance.clear()
                    last_segment_voice_ms = None
                    speech_active = False
                    logical.seen_segments.extend(pending_asr)
                    pending_asr.clear()
                elif code == "ASR_UNAVAILABLE":
                    # 识别服务断开后可能没有 segment 或 speech(False)。
                    # 已完成的 final 仍可用，按原顺序补入缓冲。
                    speech_active = False
                    flush_asr(force=True)
                error(code, message, retryable=retryable)
                continue
            if kind == "speech":
                active, _t_ms, _level = fields
                if _t_ms < speech_onset_ms:
                    continue
                speech_active = bool(active)
                if active:
                    speech_epoch += 1
                    speech_onset_ms = _t_ms
                    current = open_utterance(monotonic())
                    state(utterance.turn_id, "listening", "voice_started",
                          input_id=current.input_id)
                elif utterance.current is not None:
                    state(utterance.turn_id, "waiting", "silence")
                continue
            if kind == "segment":
                info = fields
                input_id = info.input_id
                if input_id in logical.seen_segments or input_id in logical.inputs:
                    continue
                pending = pending_asr.get(input_id)
                if pending is not None and pending.segment is not None:
                    continue
                if info.end_t_ms >= speech_onset_ms:
                    speech_active = False
                if ignore_echo_or_backchannel(info.text):
                    logical.seen_segments.append(input_id)
                    pending_asr.pop(input_id, None)
                elif pending is None:
                    pending_asr[input_id] = _PendingAsrSegment(info.text, monotonic(), speech_epoch, info)
                else:
                    pending.segment = info
                flush_asr()
                continue

            input_id, text, final = fields
            if input_id in logical.seen_segments or input_id in logical.inputs:
                continue
            if final:
                text = (text or "").strip()
                if input_id in pending_asr or not text or ignore_echo_or_backchannel(text):
                    continue
                if legacy_asr:
                    # 只接受 on_transcript 的旧适配器没有 segment，每个 final
                    # 都是一段完整的话，只能立即提交。
                    utterance.clear()
                    last_segment_voice_ms = None
                    accept_text(input_id, text, "voice_input")
                else:
                    # 分段适配器：final 先到、segment 紧随其后。这里只登记，
                    # 不提交——否则一句话会在 hold 到期前被拆成两轮回复。
                    pending_asr[input_id] = _PendingAsrSegment(text, monotonic(), speech_epoch)
                continue
            if not text.strip() or ignore_echo_or_backchannel(text):
                continue
            # 一旦进入逻辑话轮，预览也用它稳定的 input_id，提交时前后一致。
            preview_id = utterance.current.input_id if utterance.current else input_id
            send("transcript", input_id=preview_id, text=text, is_final=False)
            heard = heard_text(text)
            turn = logical.active
            if turn and len(heard) >= 3:
                cancel(turn.id, "barge_in")

        flush_asr()

    def deliver_utterance():
        nonlocal last_segment_voice_ms
        if utterance.current is None:
            return
        now = monotonic()
        # 能量 VAD 仍报“有声”时不提交：ASR 20 秒切段之间用户可能一直在说，
        # 只看 final 到达会让 hold 提前到期，把一段独白劈成多轮。硬上限
        # 仍然优先，避免 VAD 卡住时永远不回复。
        hard_cap = ((now - utterance.current.started_at) * 1000
                    >= utterance.max_utterance_ms)
        if hard_cap or (not pending_asr and not speech_active and utterance.due(now)):
            item = utterance.take()
            last_segment_voice_ms = None
            if item is not None:
                input_id, text, turn_id = item
                accept_text(input_id, text, "voice_input", turn_id=turn_id)
            return
        current = utterance.current
        name = "listening" if (
            speech_active or now - current.last_voice_at < 0.25
        ) else "waiting"
        state(utterance.turn_id, name, "voice_active" if name == "listening" else "silence")

    def apply_ready(frame):
        """原子校验角色与音色；非法组合不改变当前角色/音色。"""
        nonlocal audio_output, streaming_mode
        requested_role = frame["role"] if "role" in frame else logical.role
        role = normalize_role(requested_role)
        if role is None:
            error("INVALID_ROLE", "未知角色。")
            return
        requested_voice = frame.get("voice")
        voice_id = requested_voice if requested_voice is not None else logical.voice
        if requested_voice is not None:
            if not isinstance(requested_voice, str) or requested_voice not in voice_ids:
                if requested_voice in VOICE_ROLE_GROUP:
                    error("VOICE_NOT_AVAILABLE", "这个音色当前未部署或未通过服务端自检。",
                          voice=requested_voice)
                else:
                    error("INVALID_EVENT", "未知音色。")
                return
            if not role_allows_voice(role, requested_voice):
                error("VOICE_NOT_ALLOWED", "当前角色不能使用这个音色。",
                      role=role, voice=requested_voice)
                return
        if voice_id is not None and voice_id not in voice_ids:
            voice_id = None
        if requested_voice is None and voice_id is not None and not role_allows_voice(role, voice_id):
            # 切换角色不静默换声：旧音色与新角色不兼容时清空，等待前端显式选择。
            voice_id = None
        wants_audio = bool(frame["audio_output"] and media.synthesize is not None)
        if wants_audio and voice_ids:
            effective_voice = voice_id or media.default_voice
            if effective_voice is None or not role_allows_voice(role, effective_voice):
                fields = {"role": role}
                if requested_voice:
                    fields["voice"] = requested_voice
                error("VOICE_NOT_ALLOWED", "当前角色没有已部署的可用音色，无法开启语音。",
                      **fields)
                return
        logical.role = role
        logical.voice = voice_id
        audio_output = wants_audio
        streaming_mode = bool(frame.get("streaming"))
        remember_context(frame)

    def handle(frame):
        nonlocal audio_output, streaming_mode
        if frame["session_id"] != logical.id:
            error("SESSION_EXPIRED", "请重新初始化当前页面。", retryable=True)
            return
        kind = frame["type"]
        if kind == "input.text":
            accept_text(frame["input_id"], frame["text"], "input", context_frame=frame)
        elif kind == "turn.cancel":
            cancel(frame["turn_id"], frame["reason"])
        elif kind == "reply.playback":
            playback(frame)
        elif kind == "session.ready":
            apply_ready(frame)
        elif kind == "input.audio":
            audio_input(frame)
        elif kind == "vision.event" and vision_enabled and frame["seq"] > logical.vision_seq:
            logical.vision_seq = frame["seq"]
            event, quality = frame["event"], frame["quality"]
            captured_at = frame["t_ms"]
            if captured_at <= logical.vision_revoked_ms:
                return
            if event == "model_result" and captured_at <= logical.vision_model_ms and quality == "good":
                return
            received_at = monotonic()
            summary = {"event": event, "quality": quality, "at": received_at, "captured_ms": captured_at}
            if quality != "good" or event == "unavailable":
                logical.vision_revoked_ms = captured_at
                if logical.vision_motion_ms <= captured_at:
                    logical.vision_at = 0.0
                if logical.affect_state is not None and logical.affect_state["captured_ms"] <= captured_at:
                    logical.affect_state = None
                # A camera loss can itself arrive after frames captured on a new
                # camera run. Revoke only the observations on or before it.
                newer = [item for item in logical.observations if item["captured_ms"] > captured_at]
                logical.observations.clear()
                logical.observations.append(summary)
                logical.observations.extend(newer)
                return
            optional = catalog["events"]["vision.event"]["optional"]
            summary.update(declared_fields(frame, optional, catalog["types"]))
            if event == "affect_state":
                if not logical.affect_history or captured_at > logical.affect_history[-1]["captured_ms"]:
                    logical.record_affect(summary)
                return
            if event in {"mouth_motion", "head_turn"} and captured_at >= logical.vision_motion_ms:
                logical.vision_motion_ms = captured_at
                logical.vision_at = received_at if frame["confidence"] >= 0.5 else 0.0
            if event == "model_result":
                logical.vision_model_ms = captured_at
            logical.observations.append(summary)

    try:
        raw = ws.receive(timeout=5)
        try:
            frame, code = parse_frame(raw, catalog)
        except (ValueError, OverflowError, RecursionError):
            # Without a valid ready frame no session ID has been established.
            ws.close(reason=1008, message="session.ready required")
            return
        session_id = frame.get("session_id")
        if not isinstance(session_id, str) or not session_id:
            ws.close(reason=1008, message="session_id required")
            return
        if code:
            error(code, "仅支持 v1 事件。")
            return
        if frame["type"] != "session.ready":
            error("INVALID_EVENT", "请先发送 session.ready。")
            return
        logical = registry.claim(user_id, session_id, owner)
        if logical is None:
            error("SESSION_EXPIRED", "会话已失效，请重新初始化。", retryable=True)
            return
        with logical.lock:
            if logical.owner is owner:
                apply_ready(frame)
                begin()
        while True:
            raw = ws.receive(timeout=0.05)
            with logical.lock:
                if logical.owner is not owner:
                    return
                if raw is not None:
                    try:
                        frame, code = parse_frame(raw, catalog)
                    except (ValueError, OverflowError, RecursionError):
                        error("INVALID_EVENT", "事件格式无效。")
                    else:
                        if code:
                            error(code, "仅支持 v1 事件。")
                        else:
                            handle(frame)
                deliver_asr()
                deliver_utterance()
                # Drain any finished TTS frames/errors before considering the
                # next queued sentence for synthesis.
                deliver_audio()
                deliver_stream()
                deliver_result()
                deliver_audio()
    except (ConnectionClosed, ConnectionError):
        pass
    finally:
        checkpoint = None
        if logical is not None:
            with logical.lock:
                if logical.owner is owner:
                    if logical.active is not None:
                        timing_mark(logical.active, "cancelAt")
                        finish_timing(logical.active, "CONNECTION_CLOSED")
                    logical.stop_turn()
                    logical.owner = None
                    logical.clear_live_vision()
                    logical.last_seen = monotonic()
                    if logical.last_turn_id and any(
                            item.get("role") == "user" for item in logical.history):
                        checkpoint = logical.context(logical.last_turn_id)
        # A dropped socket may reconnect to the same logical session. Save
        # its checkpoint unless an explicit close has already sealed it.
        if checkpoint is not None:
            logical.refresh_summary(logger, checkpoint, "", checkpoint["history"])
        if asr is not None:
            asr.close()
