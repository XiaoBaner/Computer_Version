"""会话状态和 WebSocket 收发。"""

from base64 import b64decode
from collections import deque
from concurrent.futures import Future, ThreadPoolExecutor
from copy import deepcopy
from dataclasses import dataclass, field
from functools import partial
from hashlib import sha256
import json
from queue import Empty, Queue, SimpleQueue
import re
from threading import BoundedSemaphore, Event, Lock
from time import monotonic

from conversation.deadline import (
    AUDIO_CHUNK_TIMEOUT_SECONDS, AUDIO_FIRST_TIMEOUT_SECONDS,
    DELIVERY_MARGIN_SECONDS, TURN_SECONDS,
)
from uuid import uuid4

from simple_websocket import ConnectionClosed

from conversation import service
from conversation.memory import DomainError
from conversation.speech_text import spoken_text
from tools.replay_contract import declared_fields, validate_message

from . import timing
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
    audio_cancelled: set = field(default_factory=set)
    audio_deadline: float = 0.0
    audio_delivered: set = field(default_factory=set)
    playing: set = field(default_factory=set)
    spoken: dict[str, str] = field(default_factory=dict)
    text_hashes: dict[str, str] = field(default_factory=dict)
    voice_style: str = "neutral"
    started_at: float = 0.0
    published_at: float = 0.0
    first_audio_at: float = 0.0
    decision: str | None = None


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
        self.input_turns = {}
        self.published_inputs = set()
        self.completed_inputs = set()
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
            # 取消后队列里已经排好的旧 PCM 不能再被下一轮误投递。
            while True:
                try:
                    self.active.audio.get_nowait()
                except Empty:
                    break
            self.active.audio_wait.clear()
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
        # 模型与 TTS 分池：慢生成/取消中的模型请求不能把下一句合成堵在队尾。
        self.executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="psyche-model")
        self.tts_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="psyche-tts")
        self.slots = BoundedSemaphore(10)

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

    def submit(self, fn, *args, stage="model", **kwargs):
        if not self.slots.acquire(blocking=False):
            return None
        turn_id = kwargs.get("turn_id")
        if not turn_id and args and isinstance(args[0], dict):
            turn_id = args[0].get("turn_id")
        executor = self.tts_executor if stage == "tts" else self.executor
        submitted_at = monotonic()

        def run():
            started = monotonic()
            timing.record("executor_start", stage=stage, turn_id=turn_id,
                          queue_ms=round((started - submitted_at) * 1000))
            try:
                return fn(*args, **kwargs)
            except BaseException:
                timing.record("executor_error", stage=stage, turn_id=turn_id)
                raise
            finally:
                timing.record("executor_done", stage=stage, turn_id=turn_id,
                              run_ms=round((monotonic() - started) * 1000))

        try:
            future = executor.submit(run)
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

    def schedule_audio(turn, items=None):
        """Start (or resume) synthesis for sentences that still have text."""
        if not audio_output or media.synthesize is None:
            return
        if items is None:
            items = [(sid, text) for sid, text in turn.pending.items()
                     if turn.spoken.get(sid) and sid not in turn.audio_cancelled]
        items = [(sid, text) for sid, text in items
                 if sid not in turn.audio_cancelled and turn.spoken.get(sid)]
        if not items or turn.audio_future is not None:
            return
        turn.audio_wait = deque(sid for sid, _ in items)
        turn.audio_deadline = monotonic() + AUDIO_FIRST_TIMEOUT_SECONDS
        rate = service.speech_rate_factor(turn.ctx, turn.text)
        turn.audio_future = registry.submit(
            synthesize_reply, media.synthesize, tuple(items),
            turn.voice_style, rate, turn.cancelled.is_set,
            partial(enqueue_audio, turn.audio, turn.cancelled.is_set),
            media.cloud_voice(logical.voice), turn_id=turn.id,
            cancelled_sentences=turn.audio_cancelled, stage="tts",
        )
        if turn.audio_future is None:
            while turn.audio_wait:
                audio_error(turn.id, turn.audio_wait.popleft())
        timing.record("audio_scheduled", turn_id=turn.id, sentences=len(items))

    def publish(turn, reply):
        turn.published_at = monotonic()
        turn.voice_style = reply["voice_style"]
        input_id = turn.ctx.get("input_id")
        for sentence in reply["sentences"]:
            sentence_id = uuid4().hex
            said = spoken_text(sentence)
            request_id = f"{turn.id}:{sentence_id}"
            text_hash = sha256(said.encode("utf-8")).hexdigest()[:16]
            turn.pending[sentence_id] = sentence
            turn.spoken[sentence_id] = said
            turn.text_hashes[sentence_id] = text_hash
            fields = {"turn_id": turn.id, "sentence_id": sentence_id,
                      "text": sentence, "voice_style": reply["voice_style"],
                      "request_id": request_id, "text_sha256": text_hash,
                      "speechable": bool(said)}
            # 可选字段不能以 null 出现：契约只接受非空字符串。
            if input_id:
                fields["input_id"] = input_id
            if said:
                fields["spoken_text"] = said
            send("reply.text", **fields)
            timing.record("reply_text", turn_id=turn.id, sentence_id=sentence_id,
                          request_id=request_id, text_sha256=text_hash,
                          voice_style=reply["voice_style"])
        # published 与 completed 分开：已发过文字的重连不能再生成一遍，
        # 但只有真正 shown/ended 过的才算完整交付、供历史与计数使用。
        if input_id:
            logical.published_inputs.add(input_id)
        schedule_audio(turn)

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
                # 超时/取消后才到的旧音频不再假装是本轮；留日志便于取证。
                if kind == "reply.audio":
                    logger.info("TTS stale audio dropped turn=%s sentence=%s", turn.id, sentence)
                continue
            if sentence in turn.pending:
                if kind == "reply.audio" and not turn.first_audio_at:
                    turn.first_audio_at = monotonic()
                    logger.info(
                        "TTS first audio turn=%s sentence=%s after_publish_ms=%d",
                        turn.id, sentence,
                        round((turn.first_audio_at - turn.published_at) * 1000),
                    )
                    timing.record(
                        "transport_first_audio", turn_id=turn.id,
                        sentence_id=sentence,
                        request_id=f"{turn.id}:{sentence}",
                        after_publish_ms=round(
                            (turn.first_audio_at - turn.published_at) * 1000),
                    )
                send(kind, turn_id=turn.id, **fields)
            if kind == "session.error" or fields.get("is_last"):
                if fields.get("is_last"):
                    turn.audio_delivered.add(sentence)
                turn.audio_wait.remove(sentence)
                # 下一句在串行合成里马上开始；给它完整的首包窗口。
                turn.audio_deadline = monotonic() + AUDIO_FIRST_TIMEOUT_SECONDS
            else:
                # 已收到首块，块间等待按实验室的 30 s 预算，避免 3 s 误杀。
                turn.audio_deadline = monotonic() + AUDIO_CHUNK_TIMEOUT_SECONDS
        if turn.audio_wait and monotonic() >= turn.audio_deadline:
            failed = turn.audio_wait.popleft()
            # 让这一段 lab 流立刻收尾；否则它会继续合成并把 PCM 塞进队列。
            turn.audio_cancelled.add(failed)
            logger.info("TTS first audio timeout turn=%s sentence=%s", turn.id, failed)
            timing.record("audio_timeout", turn_id=turn.id, sentence_id=failed,
                          request_id=f"{turn.id}:{failed}")
            audio_error(turn.id, failed)
            if turn.audio_wait:
                turn.audio_deadline = monotonic() + AUDIO_FIRST_TIMEOUT_SECONDS
        if (turn.audio_future is not None and turn.audio_future.done()
                and not turn.audio_wait):
            turn.audio_future = None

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

    def capabilities(reason):
        """本轮真正可核验的设备状态；不拿“适配器存在”冒充“这轮听见了”。"""
        latest = logical.observations[-1] if logical.observations else None
        fresh = logical.vision_at > monotonic() - 1.5
        quality = latest.get("quality") if latest and fresh else "unavailable"
        return {
            "input_source": "voice_input" if reason == "voice_input" else "text_input",
            "asr": {
                "available": media.open_asr is not None and not asr_failed,
                "failed": bool(asr_failed),
                "used_this_turn": reason == "voice_input",
            },
            "speech": {
                "tts_available": media.synthesize is not None,
                "audio_output": bool(audio_output),
            },
            "vision": {
                "enabled": bool(vision_enabled),
                "camera_active": fresh,
                "quality": quality,
                "fresh": fresh,
            },
        }

    def accept_text(input_id, text, reason):
        text = text.strip()
        if not text or len(text) > 2000 or not input_id.strip() or len(input_id) > 128:
            error("INVALID_EVENT", "文字或输入标识格式无效。")
            return
        previous = logical.inputs.get(input_id)
        retry = False
        if previous is not None:
            if previous != text:
                error("CONFLICT", "同一个 input_id 已用于其他文字。")
                return
            # 已完整交付的同一 input_id 只回执一次；失败/断线后重发则重新生成。
            if input_id in logical.completed_inputs or input_id in logical.published_inputs:
                send("transcript", input_id=input_id, text=text, is_final=True,
                     turn_id=logical.input_turns.get(input_id))
                return
            # 同一输入还在生成/播放时重发，只是网络重连，不是新一轮。
            if (logical.active is not None
                    and logical.active.ctx.get("input_id") == input_id):
                send("transcript", input_id=input_id, text=text, is_final=True,
                     turn_id=logical.active.id)
                return
            retry = True
        turn = Turn()
        if logical.active is not None:
            cancel(logical.active.id, "barge_in" if reason == "voice_input" else "new_input")
        turn.ctx = logical.context(turn.id, input_id)
        turn.ctx["input_source"] = "voice_input" if reason == "voice_input" else "text_input"
        turn.ctx["capabilities"] = capabilities(reason)
        turn.text = text
        turn.started_at = monotonic()
        timing.record("turn_start", turn_id=turn.id, input_id=input_id,
                      source=reason, chars=len(text), retry=retry)
        turn.deadline = monotonic() + TURN_SECONDS
        turn.ctx["provider_deadline"] = turn.deadline - DELIVERY_MARGIN_SECONDS
        turn.future = registry.submit(service.respond, turn.ctx, text, turn.cancelled.is_set)
        if turn.future is None:
            error("MODEL_TIMEOUT", "服务繁忙，请重试。", retryable=True)
            return
        logical.active = turn
        logical.last_turn_id = turn.id
        logical.inputs[input_id] = text
        logical.input_turns[input_id] = turn.id
        if not retry:
            logical.history.append({"role": "user", "text": text,
                                    "session_id": logical.id,
                                    "input_id": input_id, "turn_id": turn.id})
        else:
            # 重试沿用同一条用户历史，但把 turn_id 指向真正生成这一轮的回合，
            # 否则历史里的用户句和助手句属于两个不同的 turn。
            for item in reversed(logical.history):
                if item.get("role") == "user" and item.get("input_id") == input_id:
                    item["turn_id"] = turn.id
                    break
        send("transcript", input_id=input_id, text=text, is_final=True, turn_id=turn.id)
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
            decision = turn.ctx.pop("_decision", None)
            turn.decision = decision
            if service.is_failure_reason(decision):
                # 失败必须可见、可重试；不要把“我在听”伪装成正常回答。
                error("REPLY_FALLBACK", "本轮回复没有通过检查，已保留你的输入，可以直接重发。",
                      retryable=True, turn_id=turn.id, reason=decision)
                failed_input = turn.ctx.get("input_id")
                logical.inputs.pop(failed_input, None)
                logical.input_turns.pop(failed_input, None)
            logger.info(
                "turn reply decision=%s turn=%s model_ms=%d",
                decision, turn.id,
                round((monotonic() - turn.started_at) * 1000) if turn.started_at else -1,
            )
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
        timing.record(
            "playback", turn_id=turn.id, sentence_id=sentence_id, state=receipt,
            request_id=frame.get("request_id") or f"{turn.id}:{sentence_id}",
            t_ms=frame.get("t_ms"), queue_ms=frame.get("queue_ms"),
            first_sound_ms=frame.get("first_sound_ms"),
            stopped_ms=frame.get("stopped_ms"), measured=frame.get("measured"),
        )
        if receipt == "started" and sentence_id not in turn.playing:
            turn.playing.add(sentence_id)
            state(turn.id, "speaking", "playback_started")
        if receipt == "shown" or (receipt == "ended" and sentence_id in turn.audio_delivered):
            text = turn.pending.pop(sentence_id)
            turn.playing.discard(sentence_id)
            input_id = turn.ctx.get("input_id")
            # 历史与字幕/音频共用同一组标识，事后能一句一句回查。
            entry = {
                "role": "assistant", "text": text,
                "session_id": logical.id,
                "turn_id": turn.id, "sentence_id": sentence_id,
                "request_id": f"{turn.id}:{sentence_id}",
                "voice_style": turn.voice_style,
                "spoken_text": turn.spoken.get(sentence_id, ""),
                "text_sha256": turn.text_hashes.get(sentence_id, ""),
            }
            if input_id:
                entry["input_id"] = input_id
            logical.history.append(entry)
            if not turn.pending:
                if input_id:
                    logical.completed_inputs.add(input_id)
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
            was_audio = audio_output
            audio_output = frame["audio_output"] and media.synthesize is not None
            select_voice(frame.get("voice"))
            # 先发文字、后点“声音”：当前回合里还没送出的句子要补合成。
            turn = logical.active
            if (not was_audio and audio_output and turn is not None
                    and turn.pending and (turn.audio_future is None
                                          or turn.audio_future.done())):
                turn.audio_future = None
                schedule_audio(turn)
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
