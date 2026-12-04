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
from time import monotonic

from conversation.deadline import DELIVERY_MARGIN_SECONDS, TURN_SECONDS
from uuid import uuid4

from simple_websocket import ConnectionClosed

from conversation import service
from conversation.memory import DomainError
from tools.replay_contract import declared_fields, validate_message

from .chat_memory import memory_event
from .media import enqueue_audio, synthesize_reply


_MODEL_RESULT_MAX_AGE_S = 1.5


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
    audio_delivered: set = field(default_factory=set)
    playing: set = field(default_factory=set)


class LogicalSession:
    def __init__(self, user_id):
        self.id = uuid4().hex
        self.user_id = user_id
        self.lock = Lock()
        self.owner = None
        self.last_seen = monotonic()
        self.opened = False
        self.last_turn_id = None
        self.active = None
        self.inputs = {}
        self.voice = None
        self.history = deque(maxlen=80)
        self.audio_seq = -1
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
            self.active = None

    def context(self, turn_id, input_id=None):
        now = monotonic()
        state = self.affect_state
        if state is not None and now - state["at"] > _MODEL_RESULT_MAX_AGE_S:
            self.affect_state = state = None
        return {
            "user_id": self.user_id, "session_id": self.id, "turn_id": turn_id,
            "input_id": input_id, "background": {}, "history": list(self.history),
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
                        del self.pages[key]
                        del self.sessions[session.id]
            key = (user_id, page_id)
            if key not in self.pages:
                session = LogicalSession(user_id)
                self.pages[key] = session
                self.sessions[session.id] = session
            session = self.pages[key]
            with session.lock:
                session.last_seen = monotonic()
            return session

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

    def submit(self, fn, *args):
        if not self.slots.acquire(blocking=False):
            return None
        try:
            future = self.executor.submit(fn, *args)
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
    asr_events = SimpleQueue()
    voice_ids = {v["id"] for v in media.voices}

    def send(event_type, **fields):
        ws.send(json.dumps(dict(v=1, type=event_type, session_id=session_id, **fields),
                           ensure_ascii=False))

    def error(code, message, *, retryable=False, **fields):
        send("session.error", code=code, message=message, retryable=retryable, **fields)

    def state(turn_id, name, reason, **fields):
        send("turn.state", turn_id=turn_id, state=name, reason=reason, **fields)

    def cancel(turn_id, reason):
        if logical.active is not None and logical.active.id == turn_id:
            logical.stop_turn()
            send("turn.cancel", turn_id=turn_id, reason=reason)
            state(turn_id, "interrupted", reason)

    def publish(turn, reply):
        for sentence in reply["sentences"]:
            sentence_id = uuid4().hex
            turn.pending[sentence_id] = sentence
            send("reply.text", turn_id=turn.id, sentence_id=sentence_id,
                 text=sentence, voice_style=reply["voice_style"])
        if audio_output and turn.pending:
            turn.audio_wait.extend(turn.pending)
            turn.audio_deadline = monotonic() + 3
            rate = service.speech_rate_factor(turn.ctx, turn.text)
            turn.audio_future = registry.submit(
                synthesize_reply, media.synthesize, tuple(turn.pending.items()),
                reply["voice_style"], rate, turn.cancelled.is_set,
                partial(enqueue_audio, turn.audio, turn.cancelled.is_set),
                media.cloud_voice(logical.voice),
            )
            if turn.audio_future is None:
                while turn.audio_wait:
                    audio_error(turn.id, turn.audio_wait.popleft())

    def audio_error(turn_id, sentence_id):
        error("TTS_UNAVAILABLE", "语音暂不可用，已切换到字幕。", retryable=True,
              turn_id=turn_id, sentence_id=sentence_id)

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
            if sentence in turn.pending:
                send(kind, turn_id=turn.id, **fields)
            if kind == "session.error" or fields.get("is_last"):
                if fields.get("is_last"):
                    turn.audio_delivered.add(sentence)
                turn.audio_wait.remove(sentence)
            turn.audio_deadline = monotonic() + 3
        if turn.audio_wait and monotonic() >= turn.audio_deadline:
            audio_error(turn.id, turn.audio_wait.popleft())
            turn.audio_deadline = monotonic() + 3

    def begin():
        if logical.opened:
            state(logical.last_turn_id, "ready", "reconnected")
            return
        turn = Turn()
        logical.opened = True
        logical.last_turn_id = turn.id
        logical.active = turn
        turn.ctx = logical.context(turn.id)
        state(turn.id, "preparing", "greeting")
        publish(turn, service.opening(turn.ctx))

    def accept_text(input_id, text, reason):
        text = text.strip()
        if not text or len(text) > 2000 or not input_id.strip() or len(input_id) > 128:
            error("INVALID_EVENT", "文字或输入标识格式无效。")
            return
        previous = logical.inputs.get(input_id)
        if previous is not None:
            if previous == text:
                send("transcript", input_id=input_id, text=text, is_final=True)
            else:
                error("CONFLICT", "同一个 input_id 已用于其他文字。")
            return
        turn = Turn()
        if logical.active is not None:
            cancel(logical.active.id, "barge_in" if reason == "voice_input" else "new_input")
        turn.ctx = logical.context(turn.id, input_id)
        turn.text = text
        turn.deadline = monotonic() + TURN_SECONDS
        turn.ctx["provider_deadline"] = turn.deadline - DELIVERY_MARGIN_SECONDS
        turn.future = registry.submit(service.respond, turn.ctx, text, turn.cancelled.is_set)
        if turn.future is None:
            error("MODEL_TIMEOUT", "服务繁忙，请重试。", retryable=True)
            return
        logical.active = turn
        logical.last_turn_id = turn.id
        logical.inputs[input_id] = text
        logical.history.append({"role": "user", "text": text})
        send("transcript", input_id=input_id, text=text, is_final=True)
        expression = {"expression": "attentive"} if logical.vision_at > monotonic() - 1.5 else {}
        state(turn.id, "preparing", reason, input_id=input_id, **expression)

    def deliver_result():
        turn = logical.active
        if turn is None or turn.future is None:
            return
        if monotonic() >= turn.deadline:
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
            logical.stop_turn()
            state(turn.id, "ready", "reply_failed")
            error("MODEL_TIMEOUT", "暂时无法回复，请重新提交。", retryable=True, turn_id=turn.id)
        else:
            turn.future = None
            try:
                result = memory_event(turn.ctx, turn.text, reply.get("memory_draft"))
            except DomainError as exc:
                error(exc.code, exc.message, retryable=exc.retryable, turn_id=turn.id)
            else:
                if result:
                    send(result[0], **result[1])
            if reply.get("intent") == "practice":
                send("scene.set", turn_id=turn.id, scene_id="practice",
                     transition_ms=350, reason="practice")
            publish(turn, reply)

    def playback(frame):
        turn = logical.active
        sentence_id = frame["sentence_id"]
        if turn is None or turn.id != frame["turn_id"] or sentence_id not in turn.pending:
            return
        receipt = frame["state"]
        if receipt == "started" and sentence_id not in turn.playing:
            turn.playing.add(sentence_id)
            state(turn.id, "speaking", "playback_started")
        if receipt == "shown" or (receipt == "ended" and sentence_id in turn.audio_delivered):
            text = turn.pending.pop(sentence_id)
            turn.playing.discard(sentence_id)
            logical.history.append({"role": "assistant", "text": text})
            if not turn.pending:
                logical.stop_turn()
                state(turn.id, "ready", receipt)

    def enqueue_transcript(input_id, text, is_final):
        asr_events.put(("transcript", (input_id, text, is_final)))

    def enqueue_asr_error(code, message, retryable):
        asr_events.put(("error", (code, message, retryable)))

    def audio_input(frame):
        nonlocal asr, asr_failed
        if frame["seq"] <= logical.audio_seq:
            return
        logical.audio_seq = frame["seq"]
        if media.open_asr is None or asr_failed:
            if not asr_failed:
                error("ASR_UNAVAILABLE", "语音识别暂不可用，请继续使用文字。")
                asr_failed = True
            return
        if asr is None:
            try:
                asr = media.open_asr(logical.id, enqueue_transcript, on_error=enqueue_asr_error)
            except Exception:
                error("ASR_UNAVAILABLE", "语音识别暂不可用，请继续使用文字。")
                asr_failed = True
                return
        asr.feed(b64decode(frame["data"], validate=True), frame["seq"], frame["t_ms"])

    def deliver_asr():
        for _ in range(16):
            try:
                kind, fields = asr_events.get_nowait()
            except Empty:
                break
            if kind == "error":
                code, message, retryable = fields
                error(code, message, retryable=retryable)
                continue
            input_id, text, final = fields
            if not text.strip():
                continue
            heard = re.sub(r"[\W_]+", "", text).casefold()
            turn = logical.active
            if turn and turn.playing:
                targets = (re.sub(r"[\W_]+", "", turn.pending[key]).casefold()
                           for key in turn.playing)
                if heard in {"", "嗯", "啊", "哦", "好", "嗯嗯"} or any(heard in line for line in targets):
                    continue
            if final:
                accept_text(input_id, text, "voice_input")
            else:
                send("transcript", input_id=input_id, text=text, is_final=False)
                if turn and len(heard) >= 3:
                    cancel(turn.id, "barge_in")

    def select_voice(voice_id):
        if voice_id is None:
            return
        if not isinstance(voice_id, str) or voice_id not in voice_ids:
            error("INVALID_EVENT", "未知音色。")
            return
        logical.voice = voice_id

    def handle(frame):
        nonlocal audio_output
        if frame["session_id"] != logical.id:
            error("SESSION_EXPIRED", "请重新初始化当前页面。", retryable=True)
            return
        kind = frame["type"]
        if kind == "input.text":
            accept_text(frame["input_id"], frame["text"], "input")
        elif kind == "turn.cancel":
            cancel(frame["turn_id"], frame["reason"])
        elif kind == "reply.playback":
            playback(frame)
        elif kind == "session.ready":
            audio_output = frame["audio_output"] and media.synthesize is not None
            select_voice(frame.get("voice"))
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
                audio_output = frame["audio_output"] and media.synthesize is not None
                select_voice(frame.get("voice"))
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
                deliver_result()
                deliver_audio()
    except (ConnectionClosed, ConnectionError):
        pass
    finally:
        if logical is not None:
            with logical.lock:
                if logical.owner is owner:
                    logical.stop_turn()
                    logical.owner = None
                    logical.clear_live_vision()
                    logical.last_seen = monotonic()
        if asr is not None:
            asr.close()
