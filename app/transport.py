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
from unicodedata import normalize

from conversation.deadline import (
    DELIVERY_MARGIN_SECONDS,
    EXTENDED_TURN_SECONDS,
    TURN_SECONDS,
)
from uuid import uuid4

from simple_websocket import ConnectionClosed

from conversation import service
from conversation.memory import DomainError
from conversation.summary import HARD_DENY
from conversation.turn_taking import (
    DEFAULT_POLICY,
    UtteranceBuffer,
    last_voice_at_from_media,
)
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
    archived: bool = False


class LogicalSession:
    def __init__(self, user_id):
        self.id = uuid4().hex
        self.user_id = user_id
        self.lock = Lock()
        self.owner = None
        self.last_seen = monotonic()
        self.opened = False
        self.archive_enabled = False
        self.last_turn_id = None
        self.active = None
        self.inputs = {}
        self.voice = None
        # 一条消息对应一句助手文本；extended 一轮就有 6–12 句。240 条能覆盖
        # 两次摘要刷新之间的 10 个长回合，避免中途把用户刚说的目标挤掉。
        self.history = deque(maxlen=240)
        self.turn_seq = 0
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
    legacy_asr = False
    saw_segment = False
    asr_events = SimpleQueue()
    voice_ids = {v["id"] for v in media.voices}
    # 一段用户话语可以跨很多 ASR 片段；只在 hold 到期/明确结束时提交一次。
    utterance = UtteranceBuffer(policy=DEFAULT_POLICY)
    speech_active = False
    voice_anchor = None          # (收到该块时的 monotonic 秒, 该块的媒体时间戳 ms)
    last_segment_voice_ms = None  # 上一段最后有声的媒体时间戳，用于段间停顿
    emitted = {"key": None}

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

    def cancel(turn_id, reason):
        if logical.active is not None and logical.active.id == turn_id:
            logical.stop_turn()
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
        return not any(HARD_DENY.search(re.sub(r"\s+", "", normalize("NFKC", text)))
                       for text in [turn.text, *reply["sentences"]])

    def publish(turn, reply):
        # 生成线程可能在取消后的同一 tick 才完成；取消后不能再吐字幕/音频。
        if logical.active is not turn or turn.cancelled.is_set():
            return
        if can_archive(turn, reply):
            turn.archived = archive("archive_turn", turn.id, turn.text)
        for sentence in reply["sentences"]:
            sentence_id = uuid4().hex
            turn.pending[sentence_id] = sentence
            send("reply.text", turn_id=turn.id, sentence_id=sentence_id,
                 text=sentence, voice_style=reply["voice_style"])
        trace = turn.ctx["decision_trace_sink"]
        if trace:
            logger.info("对话审计 session_id=%s turn_id=%s decision=%s sentence_ids=%s",
                        logical.id, turn.id, trace[-1]["outcome"], ",".join(turn.pending))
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
        logical.archive_enabled = archive("start_archive_session")
        logical.last_turn_id = turn.id
        logical.active = turn
        turn.ctx = logical.context(turn.id)
        state(turn.id, "preparing", "greeting")
        publish(turn, service.opening(turn.ctx))

    def accept_text(input_id, text, reason, *, turn_id=None):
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
        turn = Turn() if turn_id is None else Turn(id=turn_id)
        if logical.active is not None and logical.active.id != turn.id:
            cancel(logical.active.id, "barge_in" if reason == "voice_input" else "new_input")
        logical.turn_seq += 1
        turn.ctx = logical.context(turn.id, input_id)
        turn.text = text
        seconds = (EXTENDED_TURN_SECONDS
                   if service.reply_mode(text) == service.EXTENDED else TURN_SECONDS)
        turn.deadline = monotonic() + seconds
        turn.ctx["provider_deadline"] = turn.deadline - DELIVERY_MARGIN_SECONDS
        turn.future = registry.submit(service.respond, turn.ctx, text, turn.cancelled.is_set)
        if turn.future is None:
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
            history_snapshot = list(logical.history)

            def refresh():
                try:
                    service.refresh_summary(turn.ctx, text, history_snapshot)
                except Exception:
                    # 摘要是下一轮的背景增强，写入失败不能丢当前回复。
                    logger.exception("摘要刷新失败，已忽略")
            # 不在 WebSocket 循环里等 SQLite；槽位用满时跳过本轮，下个
            # 十轮或断开时仍会落盘。
            registry.submit(refresh)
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
            if turn.archived:
                archive("archive_sentence", turn.id, sentence_id, text)
            logical.history.append({"role": "assistant", "text": text,
                                    "turn_id": turn.id, "ts": time.time()})
            if not turn.pending:
                logical.stop_turn()
                state(turn.id, "ready", receipt)

    def enqueue_transcript(input_id, text, is_final):
        asr_events.put(("transcript", (input_id, text, is_final)))

    def enqueue_speech(active, t_ms, level):
        asr_events.put(("speech", (active, t_ms, level)))

    def enqueue_segment(info):
        asr_events.put(("segment", info))

    def enqueue_asr_error(code, message, retryable):
        asr_events.put(("error", (code, message, retryable)))

    def audio_input(frame):
        nonlocal asr, asr_failed, legacy_asr, voice_anchor
        if frame["seq"] <= logical.audio_seq:
            return
        logical.audio_seq = frame["seq"]
        # 媒体时间戳和 monotonic 的锚点；ASR 元数据只带媒体时钟，转换在此完成。
        voice_anchor = (monotonic(), frame["t_ms"])
        if media.open_asr is None or asr_failed:
            if not asr_failed:
                error("ASR_UNAVAILABLE", "语音识别暂不可用，请继续使用文字。")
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
                    error("ASR_UNAVAILABLE", "语音识别暂不可用，请继续使用文字。")
                    asr_failed = True
                    return
            except Exception:
                error("ASR_UNAVAILABLE", "语音识别暂不可用，请继续使用文字。")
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
        # 真实适配器的回调顺序是 transcript(final) → segment。连接后的第一段
        # 若走了 “没有 segment” 的兜底，这里会再收到同一个 input_id 的文本；
        # 不再二次入缓冲，否则一句话会被提交成两轮、生成两条回复。
        if logical.inputs.get(info.input_id) is not None:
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

    def deliver_asr():
        nonlocal speech_active, last_segment_voice_ms, saw_segment
        for _ in range(32):
            try:
                kind, fields = asr_events.get_nowait()
            except Empty:
                break
            if kind == "error":
                code, message, retryable = fields
                if code == "AUDIO_GAP":
                    # 音频断了，当前这段不可信；让用户重说，不要把半段提交。
                    utterance.clear()
                    last_segment_voice_ms = None
                # 识别服务不可用时上游不会再补 speech(False)；不主动释放，
                # 一段已经 final 的话会卡 5 分钟硬上限才提交。
                if code in ("AUDIO_GAP", "ASR_UNAVAILABLE"):
                    speech_active = False
                error(code, message, retryable=retryable)
                continue
            if kind == "speech":
                active, _t_ms, _level = fields
                speech_active = bool(active)
                if active:
                    current = open_utterance(monotonic())
                    state(utterance.turn_id, "listening", "voice_started",
                          input_id=current.input_id)
                elif utterance.current is not None:
                    state(utterance.turn_id, "waiting", "silence")
                continue
            if kind == "segment":
                saw_segment = True
                info = fields
                if ignore_echo_or_backchannel(info.text):
                    continue
                accept_segment(info)
                continue

            input_id, text, final = fields
            if final:
                # final 文本和真实发声时刻由 on_segment 一起送达，避免重复。
                # 只接受 on_transcript 的旧适配器没有 segment，仍需兜底。
                if (legacy_asr or not saw_segment) and text.strip() \
                        and not ignore_echo_or_backchannel(text):
                    # 语音开始时可能已开了一个空的逻辑话轮；这次 final 既已
                    # 直接提交，就清掉它，避免之后对旧 turn_id 再发 waiting。
                    utterance.clear()
                    last_segment_voice_ms = None
                    accept_text(input_id, text, "voice_input")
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
        if hard_cap or (not speech_active and utterance.due(now)):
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
                deliver_utterance()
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
            # A session that ends between the every-10 cadence must still
            # persist what it already said; a failure here is non-fatal.
            try:
                if logical.last_turn_id and any(
                        item.get("role") == "user" for item in logical.history):
                    service.refresh_summary(logical.context(logical.last_turn_id),
                                            "", list(logical.history))
            except Exception:
                logger.exception("会话结束时摘要落盘失败，已忽略")
        if asr is not None:
            asr.close()
