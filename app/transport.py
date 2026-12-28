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
from threading import BoundedSemaphore, Event, Lock, RLock, Thread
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
from .context_guard import apply_context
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
# Routes whose safety question/answer context must survive into the next turn.
_ACTIVE_SAFETY_ROUTES = ("urgent", "urgent_medical", "urgent_others", "safety_check")


class AsrEpochQueue:
    """按 ASR 流代次隔离的回调队列（01.2 第 3 条 / T009–T010）。

    每次打开 ASR 调用 ``open()`` 分配不可变代次；关闭/重置先 ``invalidate()``
    再清理旧流。回调入队（``put``）与消费（``take``）两端都校验代次，旧流
    迟到或与作废并发的事件既写不进当前流，也不会被当前流读到。
    """

    def __init__(self) -> None:
        self._queue: SimpleQueue = SimpleQueue()
        # 单调递增的流代次序号：invalidate() 后旧代次号永不复用，否则新流
        # 拿到与旧流相同的编号，旧回调会重新匹配上。
        self._seq = 0
        self.epoch = 0

    def open(self) -> int:
        self._seq += 1
        self.epoch = self._seq
        return self.epoch

    def invalidate(self) -> None:
        self.epoch = 0
        self.clear()

    def clear(self) -> None:
        while True:
            try:
                self._queue.get_nowait()
            except Empty:
                return

    def put(self, epoch: int, kind: str, fields: object) -> bool:
        if epoch <= 0 or epoch != self.epoch:
            return False
        self._queue.put((epoch, kind, fields))
        return True

    def take(self):
        """取出下一条仍属于当前代次的事件；过期事件直接丢弃。"""
        while True:
            try:
                epoch, kind, fields = self._queue.get_nowait()
            except Empty:
                return None
            if self.epoch > 0 and epoch == self.epoch:
                return epoch, kind, fields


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
    archive_decided: bool = False
    archived_sentences: set = field(default_factory=set)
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
    # 流式流水线：上一句一送出第一块音频，就允许开始下一句的合成（见 pump_tts）。
    tts_futures: list = field(default_factory=list)  # [(Future, sentence_id), ...]
    tts_awaiting_first: str | None = None
    voice_id: str | None = None
    # Per-turn frozen playback identity/rate snapshot (01.5 声线冻结): later
    # session.ready changes apply to the next turn, never to this one.
    role: str | None = None
    voice: str | None = None
    voice_param: str | None = None
    speech_rate: float | None = None
    voice_style: str = "neutral"
    intent: str | None = None
    tts_index: int = 0
    timing: dict = field(default_factory=dict)
    sentences_timing: dict = field(default_factory=dict)
    finished_logged: bool = False
    # 流式终止摘要（枚举与计数，不含正文）与已回执呈现的句子标识。
    stream_summary: dict = field(default_factory=dict)
    presented: set = field(default_factory=set)


def _delivery_wait(turn):
    """Bound handoff delay while workers produce a reply, without idle spinning.

    A zero timeout is a nonblocking inbound check before a *known* drainable
    batch. Interrupts therefore retain priority even when PCM fills the queue.
    Queue emptiness is a scheduling hint only. All delivery/cancellation gates
    remain in the single socket loop.
    """
    if turn is None or turn.cancelled.is_set():
        return 0.05
    if ((turn.streaming and not turn.stream_events.empty())
            or (turn.audio_wait and not turn.audio.empty())):
        return 0
    if turn.audio_wait or (turn.future is not None and not turn.generation_done):
        return 0.010
    return 0.05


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
        # 归档开关/代次/待决回执由独立短锁保护，撤销不必等待 WebSocket
        # 主循环持有的 self.lock（它可能正阻塞在慢归档事务上）。
        self.archive_lock = RLock()
        self.archive_generation = 0
        # 待决归档回执：仅在已授权时暂存 (turn_id, sentence_id) → 正文/次序，
        # 等最终资格确定后按原句序落库；撤销、退出、失效或轮次终止即清除。
        self.archive_pending = {}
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
        self.interrupted = False
        # Withdrawn-but-not-deleted records stay visible in the store, yet this
        # session must stop offering them to recall or the model until the user
        # explicitly authorizes the same record again.
        self.paused_memory_ids = set()
        # Chat-scoped address overrides derived from explicit current-chat
        # requests; kept only in this process and never written to the store.
        self.session_address = None
        self.session_paused_address = None
        self.active_safety_route = None
        self.safety_answer_open = False
        # 当前待答的官方核实问题绑定轮号、句子标识与输入世代；只有逐句有效
        # 交付完成才置 safety_answer_open，下一条正式输入消费一次即清。
        self.safety_question_turn_id = None
        self.safety_question_sentence_ids = set()
        self.safety_question_generation = None
        # 一条消息对应一句助手文本；extended 一轮就有 6–12 句。240 条能覆盖
        # 两次摘要刷新之间的 10 个长回合，避免中途把用户刚说的目标挤掉。
        self.history = deque(maxlen=240)
        self.turn_seq = 0
        self.listening_mode = False
        self.conversation_mode = None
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

    def clear_archive_pending(self, turn_id=None):
        with self.archive_lock:
            if turn_id is None:
                self.archive_pending = {}
                return
            for key in [key for key in self.archive_pending if key[0] == turn_id]:
                del self.archive_pending[key]

    def revoke_archive(self):
        """立即撤权并丢弃未提交回执，不等 WebSocket 主循环的 self.lock。"""
        with self.archive_lock:
            self.archive_enabled = False
            self.archive_generation += 1
            self.archive_pending = {}

    def clear_safety_question(self):
        self.safety_question_turn_id = None
        self.safety_question_sentence_ids = set()
        self.safety_question_generation = None

    def stop_turn(self):
        if self.active is not None:
            self.clear_archive_pending(self.active.id)
            self.active.cancelled.set()
            if self.active.future is not None:
                self.active.future.cancel()
            if self.active.audio_future is not None:
                self.active.audio_future.cancel()
            for future, _ in self.active.tts_futures:
                future.cancel()
            self.active.tts_futures.clear()
            self.active.tts_queue.clear()
            if self.safety_question_turn_id == self.active.id:
                self.safety_answer_open = False
                self.clear_safety_question()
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
        context = {
            "user_id": self.user_id, "session_id": self.id, "turn_id": turn_id,
            "input_id": input_id, "role": self.role,
            "background": {}, "history": list(self.history),
            "active_safety_route": self.active_safety_route,
            "safety_answer_open": self.safety_answer_open,
            "archive_enabled": self.archive_enabled, "decision_trace_sink": [],
            "turn_seq": self.turn_seq, "listening_mode": self.listening_mode,
            "conversation_mode": self.conversation_mode,
            "affect_state": deepcopy(state),
            "affect_history": deepcopy(list(self.affect_history)),
            "affect_summary": dict(self.affect_summary) if self.affect_summary else None,
            # 分类线索比行为事件更易过时，使用更短的有效期。
            "observations": [dict(item) for item in self.observations
                             if now - item["at"] <= (
                                 _MODEL_RESULT_MAX_AGE_S if item["event"] == "model_result" else 12
                             )],
        }
        if self.paused_memory_ids:
            context["paused_memory_ids"] = sorted(self.paused_memory_ids)
        if self.session_address:
            context["session_address"] = self.session_address
        if self.session_paused_address:
            context["session_paused_address"] = self.session_paused_address
        return context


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

    def clear_archive_pending(self, *, user_id=None, session_id=None, disable=False):
        """清除匹配会话的待决归档并可选关闭其存档；不触碰其他用户/会话。"""
        with self.lock:
            sessions = list(self.sessions.values())
        for session in sessions:
            if user_id is not None and session.user_id != user_id:
                continue
            if session_id is not None and session.id != session_id:
                continue
            if disable:
                session.revoke_archive()
            else:
                with session.lock:
                    session.clear_archive_pending()

    def close_session(self, user_id, session_id, store):
        with self.lock:
            session = self.sessions.get(session_id)
            if session is not None and session.user_id == user_id:
                with session.lock, session.summary_lock:
                    store.delete_summary(user_id, session_id)
                    session.summary_sealed = True
                    session.stop_turn()
                    session.revoke_archive()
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
    # 每次打开 ASR 分配独立代次；0 表示当前没有有效流。旧流的四类回调在
    # 入队和消费两端都按代次作废，关闭不等待旧回调（01.2 第 3 条 / T009–010）。
    asr_events = AsrEpochQueue()
    # 按首次收到 final 或 segment 的次序入队，后一句有分段时也不能越过
    # 等待分段的前一句。对应 segment 到达时补上时长和媒体时间戳。
    pending_asr: dict[str, _PendingAsrSegment] = {}
    speech_epoch = 0
    speech_onset_ms = -1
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

    def voice_silent(turn):
        # Quiet is text-only by policy (01.4): no synthesis, audio frames or
        # fallback notice even though the page may be in voice-output mode.
        return turn.ctx.get("_final_route") == "quiet"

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
        turn.role = logical.role
        turn.voice = logical.voice
        turn.voice_param = media.cloud_voice(logical.voice)
        turn.voice_id = (turn.voice_param or logical.voice
                         or media.default_voice or "")
        # 语速因子不能在 service.respond 之前固化：视觉节奏（_visual_pacing）
        # 与最终路由都在本轮 respond 内才写入 ctx。首次真正合成前再计算并缓存。
        turn.speech_rate = None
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
        if turn.stream_summary:
            # 已读/已批/已送由服务端流式摘要给出，已呈现取本连接的真实回执。
            record["stream"] = {**turn.stream_summary, "presented": len(turn.presented)}
        logger.info("turn_timing %s", json.dumps(record, ensure_ascii=False))

    def cancel(turn_id, reason):
        turn = logical.active
        if turn is None or turn.id != turn_id:
            return
        logical.interrupted = True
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

    def route_excluded_from_archive(turn):
        return turn.ctx.get("_final_route") in service.SAFETY_ROUTES

    def can_archive(turn, reply):
        if (not logical.archive_enabled or not turn.text
                or route_excluded_from_archive(turn)):
            return False
        # Use the summary policy for the entire archived turn, including the
        # approved sentences that may later be acknowledged as delivered.
        return not any(excluded_from_archive(text)
                       for text in [turn.text, *reply["sentences"]])

    def archive_receipt(turn, sentence_id, text):
        """处理一条已确认呈现（shown/ended）的句子回执。

        最终资格尚未确定时，只在已授权会话内存暂存回执键与正文；资格确定
        且通过后才按原句序落库。未授权或资格被拒时不缓存/不写入正文。
        """
        with logical.archive_lock:
            if not logical.archive_enabled:
                return
            if route_excluded_from_archive(turn):
                logical.clear_archive_pending(turn.id)
                turn.archived = False
                return
            generation = logical.archive_generation
            if turn.archive_decided:
                if not turn.archived or sentence_id in turn.archived_sentences:
                    return
                if excluded_from_archive(turn.text) or excluded_from_archive(text):
                    return
                decided = True
            else:
                decided = False
                if excluded_from_archive(turn.text) or excluded_from_archive(text):
                    logical.clear_archive_pending(turn.id)
                    return
                key = (turn.id, sentence_id)
                if key in logical.archive_pending:
                    return
                order = (turn.sentence_ids.index(sentence_id)
                         if sentence_id in turn.sentence_ids else len(turn.sentence_ids))
                logical.archive_pending[key] = {
                    "turn_id": turn.id, "sentence_id": sentence_id,
                    "text": text, "order": order,
                }
                return
        if not decided:
            return
        if archive("archive_sentence", turn.id, sentence_id, text):
            with logical.archive_lock:
                if (logical.archive_enabled
                        and logical.archive_generation == generation):
                    turn.archived_sentences.add(sentence_id)
                else:
                    logical.clear_archive_pending(turn.id)
                    turn.archived = False
        else:
            with logical.archive_lock:
                logical.clear_archive_pending(turn.id)
                turn.archived = False

    def archive_decide(turn, reply):
        """最终资格与有效回执两条件齐备后，按原句序落库。"""
        with logical.archive_lock:
            if turn.archive_decided:
                return
            turn.archive_decided = True
            if not logical.archive_enabled:
                logical.clear_archive_pending(turn.id)
                turn.archived = False
                return
            generation = logical.archive_generation
        if not can_archive(turn, reply):
            with logical.archive_lock:
                logical.clear_archive_pending(turn.id)
                turn.archived = False
            return
        if not archive("archive_turn", turn.id, turn.text):
            with logical.archive_lock:
                logical.clear_archive_pending(turn.id)
                turn.archived = False
            return
        with logical.archive_lock:
            if (not logical.archive_enabled
                    or logical.archive_generation != generation):
                logical.clear_archive_pending(turn.id)
                turn.archived = False
                return
            turn.archived = True
            pending = sorted(
                (item for key, item in logical.archive_pending.items()
                 if key[0] == turn.id),
                key=lambda item: (item["order"], item["sentence_id"]),
            )
        for item in pending:
            with logical.archive_lock:
                if (not logical.archive_enabled
                        or logical.archive_generation != generation):
                    logical.clear_archive_pending(turn.id)
                    turn.archived = False
                    break
            if archive("archive_sentence", turn.id, item["sentence_id"], item["text"]):
                with logical.archive_lock:
                    if (logical.archive_enabled
                            and logical.archive_generation == generation):
                        turn.archived_sentences.add(item["sentence_id"])
                        logical.archive_pending.pop(
                            (turn.id, item["sentence_id"]), None)
                    else:
                        logical.clear_archive_pending(turn.id)
                        turn.archived = False
                        break
            else:
                with logical.archive_lock:
                    logical.clear_archive_pending(turn.id)
                    turn.archived = False
                    break

    def publish(turn, reply):
        # Legacy (non-streaming) delivery path: kept byte-for-byte compatible for
        # old clients that did not opt into session.ready.streaming=true.
        if logical.active is not turn or turn.cancelled.is_set():
            return
        turn.intent = reply.get("intent")
        archive_decide(turn, reply)
        silent = voice_silent(turn)
        for sentence in reply["sentences"]:
            sentence_id = uuid4().hex
            turn.pending[sentence_id] = sentence
            turn.sentence_ids.append(sentence_id)
            fields = dict(turn_id=turn.id, sentence_id=sentence_id,
                          text=sentence, voice_style=reply["voice_style"])
            if silent:
                fields["voice_silent"] = True
            send("reply.text", **fields)
            timing_mark(turn, "sentenceReadyAt")
            if turn.timing.get("sentenceId") is None:
                turn.timing["sentenceId"] = sentence_id
            timing_sentence(turn, sentence_id, "sentenceReadyAt", len(sentence))
        trace = turn.ctx["decision_trace_sink"]
        if trace:
            logger.info("对话审计 session_id=%s turn_id=%s decision=%s sentence_ids=%s",
                        logical.id, turn.id, trace[-1]["outcome"], ",".join(turn.pending))
        if audio_output and turn.pending and not silent:
            timing_mark(turn, "ttsRequestAt")
            for sentence_id in turn.pending:
                timing_sentence(turn, sentence_id,
                                "ttsRequestAt", len(turn.pending[sentence_id]))
            turn.audio_wait.extend(turn.pending)
            turn.audio_deadline = monotonic() + AUDIO_DEADLINE_SECONDS
            if turn.speech_rate is None:
                turn.speech_rate = service.speech_rate_factor(turn.ctx, turn.text)
            rate = turn.speech_rate
            plan_context = {
                "reply_id": turn.id, "role": turn.role or "psyche",
                "scene_id": turn.ctx.get("scene_id", logical.client_scene),
                "intent": reply.get("intent"), "voice_style": reply["voice_style"],
                "delivery": turn.ctx.get("_dialogue_delivery"),
                "speech_rate": rate, "streaming": turn.streaming,
                "voice_id": turn.voice_id or turn.voice,
            }
            turn.audio_future = registry.submit(
                synthesize_reply, media.synthesize, tuple(turn.pending.items()),
                reply["voice_style"], rate, turn.cancelled.is_set,
                partial(enqueue_audio, turn.audio, turn.cancelled.is_set),
                turn.voice_param,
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

    MAX_TTS_INFLIGHT = 3

    def pump_tts(turn):
        if (logical.active is not turn or turn.cancelled.is_set() or turn.audio_failed
                or voice_silent(turn) or not turn.tts_queue
                or not audio_output or media.synthesize is None):
            return
        # 上一句还没送出第一块音频前不开下一句：上一句一旦失败就能立刻整轮
        # 降级，不会白合成后面的句子；上一句一出首包就由 deliver_audio 调回
        # 这里开始下一句，句间不再等上一句整句生成完。
        if turn.tts_awaiting_first is not None:
            return
        while turn.tts_queue and len(turn.tts_futures) < MAX_TTS_INFLIGHT:
            sentence_id, text = turn.tts_queue.popleft()
            if sentence_id not in turn.pending:
                continue
            timing_mark(turn, "ttsRequestAt")
            timing_sentence(turn, sentence_id, "ttsRequestAt", len(text))
            if turn.timing.get("firstAudioAt") is None:
                state(turn.id, "tts_preparing", "tts_request")
            if sentence_id not in turn.audio_wait:
                turn.audio_wait.append(sentence_id)
            turn.audio_deadline = monotonic() + AUDIO_DEADLINE_SECONDS
            if turn.speech_rate is None:
                turn.speech_rate = service.speech_rate_factor(turn.ctx, turn.text)
            rate = turn.speech_rate
            voice_param = turn.voice_param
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
                "reply_id": turn.id, "role": turn.role or "psyche",
                "scene_id": turn.ctx.get("scene_id", logical.client_scene),
                "intent": turn.intent or "pending", "voice_style": turn.voice_style,
                "delivery": turn.ctx.get("_dialogue_delivery"),
                "speech_rate": rate, "streaming": turn.streaming,
                "voice_id": turn.voice_id or turn.voice,
            }
            future = registry.submit(
                synthesize_reply, media.synthesize, ((sentence_id, text),),
                turn.voice_style, rate, cancelled_audio,
                partial(enqueue_audio, turn.audio, cancelled_audio),
                voice_param, trim_silence=media.trim_silence,
                voice_id=turn.voice_id or None,
                plan_context=plan_context, position=index, total_hint=total_hint,
            )
            if future is None:
                degrade_audio(turn)
                return
            turn.tts_futures.append((future, sentence_id))
            turn.tts_awaiting_first = sentence_id
            return

    def deliver_sentence(turn, sentence_id, text, voice_style):
        if logical.active is not turn or turn.cancelled.is_set():
            return
        if sentence_id in turn.pending:
            return
        voice_style = voice_style or "neutral"
        silent = voice_silent(turn)
        turn.pending[sentence_id] = text
        turn.voice_style = voice_style
        turn.stream_sentences.append(text)
        turn.sentence_ids.append(sentence_id)
        fields = dict(turn_id=turn.id, sentence_id=sentence_id, text=text,
                      voice_style=voice_style)
        if silent:
            fields["voice_silent"] = True
        send("reply.text", **fields)
        timing_mark(turn, "sentenceReadyAt")
        if turn.timing.get("sentenceId") is None:
            turn.timing["sentenceId"] = sentence_id
        timing_sentence(turn, sentence_id, "sentenceReadyAt", len(text))
        if audio_output and media.synthesize is not None and not turn.audio_failed and not silent:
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
        finished = [(f, sid) for f, sid in turn.tts_futures if f.done()]
        if finished:
            for future, sid in finished:
                try:
                    future.result()
                except Exception:
                    pass
                if (future, sid) in turn.tts_futures:
                    turn.tts_futures.remove((future, sid))
                if (turn.tts_awaiting_first == sid
                        and sid not in turn.audio_wait):
                    turn.tts_awaiting_first = None
            # A failed sentence leaves its session.error in turn.audio. Drain
            # it before considering the next queued sentence, otherwise a fast
            # worker could start TTS for sentence two right after sentence one
            # failed and before degrade_audio runs.
            deliver_audio()
        if not turn.audio_failed:
            pump_tts(turn)

    def publish_streaming(turn, reply):
        if logical.active is not turn or turn.cancelled.is_set():
            return
        archive_decide(turn, reply)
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
        if not turn.pending and not turn.tts_futures and not turn.tts_queue:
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
                    if turn.tts_awaiting_first == sentence:
                        # 这一句已经出声：流水线可以开始下一句的合成了。
                        turn.tts_awaiting_first = None
            if fields.get("is_last"):
                turn.audio_delivered.add(sentence)
                turn.audio_wait.remove(sentence)
            turn.audio_deadline = monotonic() + AUDIO_DEADLINE_SECONDS
        if not turn.audio_failed and turn.tts_awaiting_first is None and turn.tts_queue:
            pump_tts(turn)
        if (not turn.audio_failed and turn.audio_wait
                and monotonic() >= turn.audio_deadline):
            # 队首句子缺音频时不能跳过它去播第二句。整轮语音一起降级为
            # 字幕（文字已单独送达），迟到的音频块在下面被丢弃。已经出过
            # 首包后中途卡住属于合成超时，不和首包等待超时混为一谈。
            had_audio = bool(turn.audio_delivered or (turn.timing and turn.timing.get("firstAudioAt") is not None))
            degrade_audio(turn, "语音合成超时，已切换到字幕。" if had_audio
                          else "语音首包等待超时，已切换到字幕。")

    def remember_context(frame):
        apply_context(logical, frame)

    def begin():
        if logical.opened:
            state(logical.last_turn_id, "ready", "reconnected")
            return
        turn = Turn()
        turn.streaming = streaming_mode
        logical.opened = True
        with logical.archive_lock:
            archive_generation = logical.archive_generation
        archive_started = archive("start_archive_session")
        with logical.archive_lock:
            # A revocation that raced the delayed start must not be undone by
            # its late result.
            if logical.archive_generation == archive_generation:
                logical.archive_enabled = archive_started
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
        # A final keyboard message and a voice monologue share the same budget.
        limit = 8_000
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
        logical.listening_mode = service.listening_mode(text, logical.listening_mode)
        logical.conversation_mode = service.conversation_mode(text, logical.conversation_mode)
        turn.ctx = logical.context(turn.id, input_id)
        # Every accepted formal input consumes the delivered safety question
        # exactly once; the snapshot above carries the pre-consumption value.
        logical.safety_answer_open = False
        logical.clear_safety_question()
        turn.ctx["scene_id"] = logical.client_scene
        turn.ctx["discovered_objects"] = list(logical.discovered)
        turn.ctx["object_id"] = logical.object_id or None
        turn.ctx["environment"] = logical.environment or None
        turn.ctx["audio_output"] = audio_output
        turn.ctx["tts_degraded"] = bool(logical.tts_degraded)
        turn.text = text
        turn.ctx["_interrupted"] = logical.interrupted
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
            def push_summary(summary, target=turn):
                target.stream_summary = dict(summary or {})
            turn.ctx["_stream_hooks"] = {
                "prepare_voice": (lambda: media.prewarm_voice(turn.voice_param))
                if audio_output and hasattr(media, "prewarm_voice") else None,
                "model_delta": push_model_delta,
                "delta": push_delta,
                "sentence": push_sentence,
                "summary": push_summary,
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
        logical.interrupted = False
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
            route = turn.ctx.get("_final_route")
            if route in _ACTIVE_SAFETY_ROUTES:
                logical.active_safety_route = route
                logical.safety_answer_open = False
                logical.clear_safety_question()
            elif route == "safety_clarified":
                logical.active_safety_route = None
                logical.safety_answer_open = False
                logical.clear_safety_question()
            elif route is not None:
                logical.safety_answer_open = False
                logical.clear_safety_question()
            change = turn.ctx.get("_session_address_change")
            if isinstance(change, tuple) and len(change) == 2:
                op, name = change
                if op == "set":
                    logical.session_address = name
                    if logical.session_paused_address == name:
                        logical.session_paused_address = None
                elif op == "clear":
                    logical.session_address = None
                    logical.session_paused_address = name
            if turn.streaming:
                drain_stream(turn)
            if route in service.SAFETY_ROUTES:
                result = None
            else:
                try:
                    result = memory_event(turn.ctx, turn.text, reply.get("memory_draft"))
                except DomainError as exc:
                    error(exc.code, exc.message, retryable=exc.retryable, turn_id=turn.id)
                    reply = {**reply, "intent": "listen", "voice_style": "neutral",
                             "sentences": ["这次没保存成功，可以稍后重试。"], "memory_draft": None}
                else:
                    if result:
                        if result[0] == "memory.revoke":
                            logical.paused_memory_ids.add(result[1].get("memory_id"))
                        elif result[0] == "memory.saved":
                            logical.paused_memory_ids.discard(result[1].get("memory_id"))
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
            if (route == "safety_check" and logical.active is turn
                    and not turn.cancelled.is_set() and turn.sentence_ids):
                logical.safety_question_turn_id = turn.id
                logical.safety_question_sentence_ids = set(turn.sentence_ids)
                logical.safety_question_generation = turn.ctx.get("turn_seq")

    def playback(frame):
        turn = logical.active
        sentence_id = frame["sentence_id"]
        if turn is None or turn.id != frame["turn_id"] or sentence_id not in turn.pending:
            return
        receipt = frame["state"]
        if sentence_id in turn.sentence_ids:
            turn.presented.add(sentence_id)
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
            archive_receipt(turn, sentence_id, text)
            logical.history.append({"role": "assistant", "text": text,
                                    "turn_id": turn.id, "ts": time.time()})
            if not turn.pending:
                if not turn.streaming or turn.generation_done:
                    if (logical.safety_question_turn_id == turn.id
                            and logical.safety_question_generation == turn.ctx.get("turn_seq")
                            and logical.safety_question_generation == logical.turn_seq
                            and logical.safety_question_sentence_ids
                            and set(turn.sentence_ids) == logical.safety_question_sentence_ids
                            and all(sid not in turn.pending
                                    for sid in logical.safety_question_sentence_ids)):
                        logical.safety_answer_open = True
                        logical.clear_safety_question()
                    logical.stop_turn()
                    timing_mark(turn, "audioEndAt")
                    finish_timing(turn)
                    state(turn.id, "ready", receipt)

    def enqueue_asr_event(epoch, kind, fields):
        asr_events.put(epoch, kind, fields)  # 入队端按代次作废

    def stream_callbacks(epoch):
        def on_transcript(input_id, text, is_final):
            enqueue_asr_event(epoch, "transcript", (input_id, text, is_final))

        def on_speech(active, t_ms, level):
            enqueue_asr_event(epoch, "speech", (active, t_ms, level))

        def on_segment(info):
            enqueue_asr_event(epoch, "segment", info)

        def on_error(code, message, retryable):
            enqueue_asr_event(epoch, "error", (code, message, retryable))

        return on_transcript, on_speech, on_segment, on_error

    def close_asr_discard(old):
        # 丢弃式关闭放在后台线程：旧流关闭慢或回调迟到都不能挡住新输入。
        def run():
            try:
                old.close()
            except Exception:
                logger.exception("关闭旧 ASR 流失败，已忽略")

        Thread(target=run, name="asr-close", daemon=True).start()

    def reset_audio_ingest():
        nonlocal asr, asr_failed, legacy_asr, voice_anchor, last_segment_voice_ms
        nonlocal speech_active, speech_onset_ms
        old = asr
        asr = None
        # 先作废代次，再清队列、关旧流：旧流在 close 期间发出的任何回调都
        # 无法写进新流，也不会闪现到界面或被提交。
        asr_events.invalidate()
        legacy_asr = False
        asr_failed = False
        utterance.clear()
        pending_asr.clear()
        speech_active = False
        speech_onset_ms = -1
        voice_anchor = None
        last_segment_voice_ms = None
        if old is not None:
            close_asr_discard(old)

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
            stream_epoch = asr_events.open()
            on_transcript, on_speech, on_segment, on_error = stream_callbacks(stream_epoch)
            try:
                asr = media.open_asr(
                    logical.id, on_transcript,
                    on_speech=on_speech, on_segment=on_segment,
                    on_error=on_error,
                )
            except TypeError:
                # 旧注入实现只有 on_transcript；退回“每个 final 立即提交”，
                # 至少不会整条语音链路失效。
                try:
                    asr = media.open_asr(logical.id, on_transcript,
                                         on_error=on_error)
                    legacy_asr = True
                except Exception:
                    asr_events.invalidate()
                    error("ASR_UNAVAILABLE", "语音识别暂不可用，请稍后重试或检查麦克风权限。")
                    asr_failed = True
                    return
            except Exception:
                asr_events.invalidate()
                error("ASR_UNAVAILABLE", "语音识别暂不可用，请稍后重试或检查麦克风权限。")
                asr_failed = True
                return
        asr.feed(b64decode(frame["data"], validate=True), frame["seq"], frame["t_ms"])

    def heard_text(text):
        return re.sub(r"[\W_]+", "", text or "").casefold()

    def ignore_echo_or_backchannel(text):
        """回接词不算话轮；正在播的句子被 ASR 原样听见时按回声丢弃。

        过滤顺序：可靠回声、仍在播报的纯回接、已完整交付的正式核实问题
        （完整肯定回答必须放行）、普通新输入。不能按字数一律丢弃，也不能
        有待答问题就接受回声。回声过滤不能只看“是不是子串”：真实打断
        常常只是复述句中几个字（如“工作很累”），整句丢弃会让用户说了话却
        没有任何反应。整句相同仍按回声处理（短句如“我在听”也拦得住）；
        子串则要求够长且覆盖播出句的大部分。
        """
        heard = heard_text(text)
        if not heard:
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
            if heard in {"嗯", "啊", "哦", "好", "嗯嗯", "对", "是的", "好的"}:
                return True
        if logical.safety_answer_open and service._confirms_current_danger(
                text, (), True):
            return False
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
            item = asr_events.take()
            if item is None:
                break
            _epoch, kind, fields = item  # take() 已按当前代次过滤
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
        # The active catalog can recover while the socket stays connected.
        voice_ids = {v["id"] for v in media.voices}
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
            raw = ws.receive(timeout=_delivery_wait(logical.active))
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
                    logical.clear_archive_pending()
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
            asr_events.invalidate()  # 先作废，再丢弃式关闭
            asr.close()
