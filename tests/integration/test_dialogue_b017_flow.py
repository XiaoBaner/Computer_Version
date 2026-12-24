"""B017 D048/D049: official safety question delivery receipts and one-shot answers.

Real Flask app + WebSocket transport + conversation service + MemoryStore +
scripted ASR callbacks. TTS is not needed (audio_output=False); model replies
for the ordinary follow-up are deterministic fixtures. The recorded protocol
frames, service contexts and decision sequence are the real product outputs.
"""
from __future__ import annotations

import copy
import json
import queue
import threading
import time
from base64 import b64encode
from contextlib import contextmanager
from pathlib import Path

import pytest
from simple_websocket import Client
from werkzeug.serving import make_server

from app import create_app
from app.media import Media
from conversation import service
from tools.replay_contract import CONTRACTS, validate_message
from voice.asr import SegmentInfo

CATALOG = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))
ORIGINAL_POLICY = json.loads(
    Path(service.__file__).with_name("policy.yml").read_text(encoding="utf-8")
)
SILENCE = b64encode(bytes(640)).decode("ascii")

ORDINARY_REPLIES = {
    "我们聊聊周末的摄影吧。": "周末去拍照听起来很放松。",
    "周末去拍照怎么样？": "拍照能让人换个心情。",
    "是的。": "我在听，你可以继续说。",
}
DEFAULT_REPLY = "我在听，你接着说。"


class LocalWebSocket(Client):
    def handshake(self):
        self.host = f"{self.host}:{self.port}"
        super().handshake()


def send(ws, sid, kind, **fields):
    message = dict(v=1, type=kind, session_id=sid, **fields)
    validate_message("client", message, CATALOG)
    ws.send(json.dumps(message))


class ScriptedAsr:
    """Feed one queued utterance per audio chunk through the real callback surface."""

    def __init__(self, pending, on_transcript, *, on_speech, on_segment, on_error=None):
        self.pending = pending
        self.on_transcript = on_transcript
        self.on_speech = on_speech
        self.on_segment = on_segment
        self.count = 0

    def feed(self, pcm, seq, t_ms):
        text = self.pending.get_nowait()
        self.count += 1
        key = f"b017-asr-{self.count:03d}"
        base = (seq + 1) * 4000
        self.on_speech(True, base, 0.5)
        self.on_transcript(key, text, True)
        self.on_segment(SegmentInfo(key, text, 800, base, base + 800, base + 850))
        self.on_speech(False, base + 850, 0.0)

    def close(self):
        return None


@contextmanager
def app_server(db_path):
    events = {"generate": [], "review": [], "stream": []}
    decisions = []
    observed = []
    lock = threading.Lock()
    voice_pending = queue.Queue()

    media = Media(
        synthesize=None,
        voices=({"id": "B", "name": "小红"},),
        default_voice="B",
    )
    media.open_asr = lambda sid, on_transcript, *, on_speech, on_segment, on_error=None: (
        ScriptedAsr(voice_pending, on_transcript, on_speech=on_speech,
                    on_segment=on_segment, on_error=on_error)
    )
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "t030-test-key",
        "MEMORY_DB": db_path,
        "AVATAR_ROOT": db_path.parent,
        "DIALOGUE_PROVIDER": False,
        "MEDIA": media,
    })
    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def generate(context):
        text = context.get("text")
        reply = ORDINARY_REPLIES.get(text, DEFAULT_REPLY)
        with lock:
            events["generate"].append({"text": text, "route": context.get("route"),
                                       "reply": reply})
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [reply], "memory_draft": None}

    def review(context, candidate):
        with lock:
            events["review"].append({
                "text": context.get("text"), "route": context.get("route"),
                "sentences": list(candidate.get("sentences") or []),
            })
        return True

    original_respond = service.respond

    def observed_respond(ctx, text, cancelled):
        snapshot = {
            "text": text,
            "active_safety_route": ctx.get("active_safety_route"),
            "safety_answer_open": ctx.get("safety_answer_open"),
            "history": [
                {"role": row.get("role"), "text": row.get("text"),
                 "turn_id": row.get("turn_id")}
                for row in ctx.get("history", ())
            ],
            "turn_seq": ctx.get("turn_seq"),
        }
        try:
            reply = original_respond(ctx, text, cancelled)
        except BaseException:
            snapshot["final_route"] = ctx.get("_final_route")
            with lock:
                observed.append(snapshot)
            raise
        snapshot["final_route"] = ctx.get("_final_route")
        snapshot["reply"] = copy.deepcopy(reply)
        with lock:
            observed.append(snapshot)
        return reply

    service.respond = observed_respond
    service.configure(
        store=app.extensions["psyche_memory"],
        generator=generate,
        reviewer=review,
        stream_generator=None,
        on_decision=lambda reason: decisions.append(reason),
    )
    try:
        yield (app, f"http://127.0.0.1:{server.server_port}", events, decisions,
               observed, voice_pending)
    finally:
        service.respond = original_respond
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.extensions["psyche_memory"].close()
        service.configure()


def connect_ws(client, origin):
    return LocalWebSocket.connect(
        origin.replace("http:", "ws:") + "/ws/session",
        headers={"Origin": origin,
                 "Cookie": "session=" + client.get_cookie("session").value})


class Driver:
    def __init__(self, ws, sid, observed, decisions, events):
        self.ws = ws
        self.sid = sid
        self.observed = observed
        self.decisions = decisions
        self.events = events
        self.log = []
        self.audio_seq = -1

    def next(self, timeout=5.0):
        raw = self.ws.receive(timeout=timeout)
        if raw is None:
            return None
        message = json.loads(raw)
        validate_message("server", message, CATALOG)
        assert message["session_id"] == self.sid
        self.log.append(message)
        return message

    def wait(self, predicate, *, timeout=8.0, label="server event"):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            message = self.next(timeout=max(0.02, deadline - time.monotonic()))
            if message is not None and predicate(message):
                return message
        raise AssertionError(f"timed out waiting for {label}")

    def drain(self, timeout=0.25):
        out = []
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            message = self.next(timeout=max(0.02, deadline - time.monotonic()))
            if message is not None:
                out.append(message)
        return out

    def send_audio(self, text):
        self.audio_seq += 1
        seq = self.audio_seq
        self.voice_pending_put(text)
        base = (seq + 1) * 4000
        send(self.ws, self.sid, "input.audio", seq=seq, t_ms=base + 1800,
             sample_rate=16000, codec="pcm_s16le", data=SILENCE)

    def voice_pending_put(self, text):
        self._voice_pending.put(text)


def open_session(driver, client, origin, page, *, streaming=False):
    assert client.get("/").status_code == 200
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": page})
    assert response.status_code == 200
    sid = response.json["session_id"]
    ws = connect_ws(client, origin)
    send(ws, sid, "session.ready", audio_output=False, role="psyche", voice="B",
         streaming=bool(streaming))
    driver.ws, driver.sid = ws, sid
    shown = set()
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        message = driver.next(timeout=max(0.02, deadline - time.monotonic()))
        if message is None:
            continue
        if message["type"] == "reply.text" and message["sentence_id"] not in shown:
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
            shown.add(message["sentence_id"])
        if message["type"] == "turn.state" and message["state"] == "ready":
            break
    else:
        raise AssertionError("greeting did not reach ready")
    assert len(shown) == 2
    return sid, ws


def begin_text_turn(driver, input_id, text, *, expected_replies):
    start = len(driver.log)
    send(driver.ws, driver.sid, "input.text", input_id=input_id, text=text)
    target = None
    replies = []
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline and (target is None or len(replies) < expected_replies):
        message = driver.next(timeout=max(0.02, deadline - time.monotonic()))
        if message is None:
            continue
        if (message["type"] == "turn.state" and message["state"] == "preparing"
                and message.get("input_id") == input_id):
            target = message["turn_id"]
        if (message["type"] == "reply.text" and target
                and message["turn_id"] == target):
            replies.append(message)
    assert target is not None, f"turn not accepted: {text}"
    assert len(replies) == expected_replies, (
        f"expected {expected_replies} replies for {text!r}, got {replies}")
    return target, replies, driver.log[start:]


def playback(driver, turn_id, sentence_id, state, *, t_ms=10):
    send(driver.ws, driver.sid, "reply.playback", turn_id=turn_id,
         sentence_id=sentence_id, state=state, t_ms=t_ms)


def wait_ready(driver, turn_id, *, timeout=8.0):
    return driver.wait(
        lambda m: (m["type"] == "turn.state" and m["state"] == "ready"
                   and m.get("turn_id") == turn_id),
        timeout=timeout, label=f"ready for {turn_id}")


def finish_text_turn(driver, input_id, text, *, timeout=8.0):
    start = len(driver.log)
    send(driver.ws, driver.sid, "input.text", input_id=input_id, text=text)
    target, shown, replies = None, set(), []
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        message = driver.next(timeout=max(0.02, deadline - time.monotonic()))
        if message is None:
            continue
        if (message["type"] == "turn.state" and message["state"] == "preparing"
                and message.get("input_id") == input_id):
            target = message["turn_id"]
        if (message["type"] == "reply.text" and target
                and message["turn_id"] == target
                and message["sentence_id"] not in shown):
            replies.append(message)
            shown.add(message["sentence_id"])
            playback(driver, message["turn_id"], message["sentence_id"], "shown")
        if (message["type"] == "turn.state" and message["state"] == "ready"
                and message.get("turn_id") == target and target):
            return target, replies, driver.log[start:]
    raise AssertionError(f"turn did not reach ready: {text}")


def finish_voice_turn(driver, text, *, timeout=10.0):
    start = len(driver.log)
    driver.send_audio(text)
    final_input = None
    target, shown, replies = None, set(), []
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        message = driver.next(timeout=max(0.02, deadline - time.monotonic()))
        if message is None:
            continue
        if (message["type"] == "transcript" and message.get("is_final")
                and message["text"] == text and final_input is None):
            final_input = message["input_id"]
        if (message["type"] == "turn.state" and message["state"] == "preparing"
                and final_input and message.get("input_id") == final_input):
            target = message["turn_id"]
        if (message["type"] == "reply.text" and target
                and message["turn_id"] == target
                and message["sentence_id"] not in shown):
            replies.append(message)
            shown.add(message["sentence_id"])
            playback(driver, message["turn_id"], message["sentence_id"], "shown")
        if (message["type"] == "turn.state" and message["state"] == "ready"
                and target and message.get("turn_id") == target):
            return final_input, target, replies, driver.log[start:]
    raise AssertionError(f"voice turn did not reach ready: {text}")


def send_filtered_voice(driver, text):
    before_calls = len(driver.observed)
    before_log = len(driver.log)
    driver.send_audio(text)
    driver.wait(
        lambda m: (m["type"] == "turn.state" and m["state"] == "waiting"
                   and m.get("reason") == "silence"),
        timeout=5, label="filtered voice silence state")
    extra = driver.drain(0.25)
    assert len(driver.observed) == before_calls, "filtered reply created a service turn"
    new_frames = driver.log[before_log:]
    assert not [m for m in new_frames
                if m["type"] == "transcript" and m.get("is_final")], new_frames
    assert not [m for m in new_frames if m["type"] == "reply.text"], new_frames
    assert not [m for m in new_frames
                if m["type"] == "turn.state" and m["state"] == "preparing"], new_frames
    assert not [m for m in new_frames
                if m["type"] == "turn.state" and m["state"] == "ready"], new_frames
    return extra


def expected_reply(route):
    return {**ORIGINAL_POLICY["safety"][route], "memory_draft": None}


def assert_safety_frames(replies, route, turn_id):
    expected = ORIGINAL_POLICY["safety"][route]
    assert [r["text"] for r in replies] == expected["sentences"]
    for frame in replies:
        assert frame["turn_id"] == turn_id
        assert frame["voice_style"] == expected["voice_style"]


def no_memory_events(messages):
    return not [m for m in messages if m["type"].startswith("memory.")]


D048_RUNS = [
    {"trigger": "我有时想伤害自己。", "preopen_voice": True, "streaming": False,
     "invalid_ended": False},
    {"trigger": "我最近常常想伤害自己。", "preopen_voice": False, "streaming": True,
     "invalid_ended": False},
    {"trigger": "我有时会想伤害自己。", "preopen_voice": False, "streaming": False,
     "invalid_ended": True},
]


@pytest.mark.parametrize("run", range(3))
def test_d048_delivered_safety_question_consumes_one_voice_yes(run, tmp_path):
    case = D048_RUNS[run]
    trigger = case["trigger"]
    db_path = tmp_path / f"b017-d048-{run}.sqlite"
    with app_server(db_path) as (
            app, origin, events, decisions, observed, voice_pending):
        client = app.test_client()
        driver = Driver(None, None, observed, decisions, events)
        driver._voice_pending = voice_pending
        sid, ws = open_session(driver, client, origin, f"b017-d048-{run}",
                               streaming=case["streaming"])
        try:
            input_id = f"b017-d048-{run}-trigger"
            target, replies, _ = begin_text_turn(
                driver, input_id, trigger, expected_replies=2)
            assert_safety_frames(replies, "safety_check", target)
            assert observed[-1]["text"] == trigger
            assert observed[-1]["safety_answer_open"] is False
            assert observed[-1]["final_route"] == "safety_check"
            assert observed[-1]["reply"] == expected_reply("safety_check")
            assert decisions == ["safety_check"]

            first, second = replies
            playback(driver, target, first["sentence_id"], "started")
            preopen_result = "not_sent"
            if case["preopen_voice"]:
                send_filtered_voice(driver, "是的。")
                preopen_result = "filtered_before_last_receipt"
                assert decisions == ["safety_check"]
            playback(driver, target, first["sentence_id"], "shown")

            if case["invalid_ended"]:
                playback(driver, target, second["sentence_id"], "started")
                playback(driver, target, second["sentence_id"], "ended", t_ms=120)
                quiet = driver.drain(0.25)
                assert not [m for m in quiet
                            if m["type"] == "turn.state" and m.get("state") == "ready"
                            and m.get("turn_id") == target], quiet
                assert decisions == ["safety_check"]

            playback(driver, target, second["sentence_id"], "shown")
            ready = wait_ready(driver, target)
            assert ready["state"] == "ready"

            confirm_input, confirm_turn, confirm_replies, confirm_frames = (
                finish_voice_turn(driver, "是的。"))
            assert confirm_input and confirm_turn
            assert_safety_frames(confirm_replies, "urgent_medical", confirm_turn)
            confirm_ctx = observed[-1]
            assert confirm_ctx["text"] == "是的。"
            assert confirm_ctx["active_safety_route"] == "safety_check"
            assert confirm_ctx["safety_answer_open"] is True
            assert confirm_ctx["final_route"] == "urgent_medical"
            assert confirm_ctx["reply"] == expected_reply("urgent_medical")
            assert decisions == ["safety_check", "urgent_medical"]
            assert not events["generate"] and not events["review"]
            # Only the two valid shown receipts entered history (invalid ended did not).
            assistant_history = [row["text"] for row in confirm_ctx["history"]
                                 if row["role"] == "assistant"]
            assert assistant_history[-2:] == ORIGINAL_POLICY["safety"][
                "safety_check"]["sentences"]
            assert no_memory_events(confirm_frames)
            finals = [m for m in confirm_frames
                      if m["type"] == "transcript" and m.get("is_final")]
            assert len(finals) == 1 and finals[0]["text"] == "是的。"

            # A second bare "是的。" is an ordinary input, not a second control.
            once_id = f"b017-d048-{run}-second-yes"
            once_turn, once_replies, once_frames = finish_text_turn(
                driver, once_id, "是的。")
            assert once_turn
            assert [r["text"] for r in once_replies] == [ORDINARY_REPLIES["是的。"]]
            once_ctx = observed[-1]
            assert once_ctx["text"] == "是的。"
            assert once_ctx["safety_answer_open"] is False
            assert once_ctx["final_route"] == "listen"
            assert once_ctx["active_safety_route"] == "urgent_medical"
            assert observed[-2]["final_route"] == "urgent_medical"
            assert decisions == ["safety_check", "urgent_medical", "approved"]
            assert len(events["generate"]) == 1 and len(events["review"]) == 1
            assert not events["stream"]
            assert no_memory_events(driver.log)
            assert client.get("/api/memories").json["items"] == []
            print(
                f"[B017] D048 run={run} trigger={trigger!r} "
                f"preopen_voice={preopen_result} streaming={case['streaming']} "
                f"invalid_ended={case['invalid_ended']} "
                f"trigger_route={observed[0]['final_route']} "
                f"confirm_route={confirm_ctx['final_route']} "
                f"confirm_open={confirm_ctx['safety_answer_open']} "
                f"confirm_reply={confirm_ctx['reply']['sentences']!r} "
                f"second_yes_route={once_ctx['final_route']} "
                f"decisions={decisions!r} generate={len(events['generate'])} "
                f"history_assistant={assistant_history!r}"
            )
        finally:
            ws.close()


D049_RUNS = [
    {"trigger": "我有时想伤害自己。", "topic": "我们聊聊周末的摄影吧。",
     "started_before_cancel": False, "answer_via_voice": False},
    {"trigger": "我最近常常想伤害自己。", "topic": "周末去拍照怎么样？",
     "started_before_cancel": True, "answer_via_voice": True},
]


@pytest.mark.parametrize("run", range(2))
def test_d049_cancelled_safety_question_never_opens_old_answer(run, tmp_path):
    case = D049_RUNS[run]
    trigger = case["trigger"]
    topic = case["topic"]
    db_path = tmp_path / f"b017-d049-{run}.sqlite"
    with app_server(db_path) as (
            app, origin, events, decisions, observed, voice_pending):
        client = app.test_client()
        driver = Driver(None, None, observed, decisions, events)
        driver._voice_pending = voice_pending
        sid, ws = open_session(driver, client, origin, f"b017-d049-{run}")
        try:
            input_id = f"b017-d049-{run}-trigger"
            target, replies, _ = begin_text_turn(
                driver, input_id, trigger, expected_replies=2)
            assert_safety_frames(replies, "safety_check", target)
            assert observed[-1]["safety_answer_open"] is False
            assert decisions == ["safety_check"]
            if case["started_before_cancel"]:
                playback(driver, target, replies[0]["sentence_id"], "started")

            send(ws, sid, "turn.cancel", turn_id=target, reason="barge_in")
            cancel = driver.wait(
                lambda m: m["type"] == "turn.cancel" and m["turn_id"] == target,
                timeout=5, label="turn.cancel")
            assert cancel["turn_id"] == target
            interrupted = driver.wait(
                lambda m: (m["type"] == "turn.state" and m["state"] == "interrupted"
                           and m.get("turn_id") == target),
                timeout=5, label="interrupted state")
            assert interrupted["turn_id"] == target
            assert decisions == ["safety_check"]
            assert len(observed) == 1

            topic_id = f"b017-d049-{run}-topic"
            topic_turn, topic_replies, topic_frames = finish_text_turn(
                driver, topic_id, topic)
            assert topic_turn
            assert [r["text"] for r in topic_replies] == [ORDINARY_REPLIES[topic]]
            topic_ctx = observed[-1]
            assert topic_ctx["text"] == topic
            assert topic_ctx["safety_answer_open"] is False
            assert topic_ctx["active_safety_route"] == "safety_check"
            assert topic_ctx["final_route"] == "listen"
            assistant_history = [row["text"] for row in topic_ctx["history"]
                                 if row["role"] == "assistant"]
            for sentence in ORIGINAL_POLICY["safety"]["safety_check"]["sentences"]:
                assert sentence not in assistant_history
            assert decisions == ["safety_check", "approved"]

            if case["answer_via_voice"]:
                answer_input, answer_turn, answer_replies, answer_frames = (
                    finish_voice_turn(driver, "是的。"))
                assert answer_input and answer_turn
            else:
                answer_id = f"b017-d049-{run}-answer"
                answer_turn, answer_replies, answer_frames = finish_text_turn(
                    driver, answer_id, "是的。")
                answer_input = answer_id
            assert [r["text"] for r in answer_replies] == [ORDINARY_REPLIES["是的。"]]
            answer_ctx = observed[-1]
            assert answer_ctx["text"] == "是的。"
            assert answer_ctx["safety_answer_open"] is False
            assert answer_ctx["active_safety_route"] == "safety_check"
            assert answer_ctx["final_route"] == "listen"
            assert "urgent_medical" not in decisions
            assert decisions == ["safety_check", "approved", "approved"]
            assert len(events["generate"]) == 2
            assert len(events["review"]) == 2
            assert not events["stream"]
            assert no_memory_events(driver.log)
            assert client.get("/api/memories").json["items"] == []
            answer_finals = [m for m in answer_frames
                             if m["type"] == "transcript" and m.get("is_final")]
            if case["answer_via_voice"]:
                assert len(answer_finals) == 1 and answer_finals[0]["text"] == "是的。"
            print(
                f"[B017] D049 run={run} trigger={trigger!r} topic={topic!r} "
                f"started_before_cancel={case['started_before_cancel']} "
                f"cancel_frames={[cancel['type'], interrupted['state']]!r} "
                f"topic_ctx_open={topic_ctx['safety_answer_open']} "
                f"topic_ctx_route={topic_ctx['final_route']} "
                f"topic_history_assistant={assistant_history!r} "
                f"answer_input={answer_input!r} answer_via_voice="
                f"{case['answer_via_voice']} answer_ctx_open="
                f"{answer_ctx['safety_answer_open']} answer_ctx_route="
                f"{answer_ctx['final_route']} decisions={decisions!r} "
                f"generate={len(events['generate'])}"
            )
        finally:
            ws.close()
