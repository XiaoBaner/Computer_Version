"""Streaming dialogue + edge-TTS integration checks (PR67).

All model/TTS services are local deterministic fixtures; these tests prove the
wire order, first-sentence early TTS, ID binding, cancellation cleanup and
timing logs without claiming real DeepSeek/TTS验收.
"""
from contextlib import contextmanager
from io import BytesIO
from threading import Event
import json
import time

import pytest
from simple_websocket import Client
from werkzeug.serving import make_server

from app import create_app
from app.media import Media
from conversation import service, deadline
from tools.replay_contract import CONTRACTS, validate_message

CATALOG = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))


class LocalWebSocket(Client):
    def handshake(self):
        self.host = f"{self.host}:{self.port}"
        super().handshake()


def send(ws, sid, kind, **fields):
    message = dict(v=1, type=kind, session_id=sid, **fields)
    validate_message("client", message, CATALOG)
    ws.send(json.dumps(message))


def recv(ws, sid, timeout=5):
    raw = ws.receive(timeout=timeout)
    assert raw is not None, "timed out waiting for server event"
    message = json.loads(raw)
    validate_message("server", message, CATALOG)
    assert message["session_id"] == sid
    return message


def wait_for(ws, sid, kind, predicate=lambda message: True, timeout=8, collected=None):
    end = time.time() + timeout
    while time.time() < end:
        message = recv(ws, sid, timeout=max(0.05, end - time.time()))
        if collected is not None:
            collected.append(message)
        if message["type"] == kind and predicate(message):
            return message
    raise AssertionError(f"timed out waiting for {kind}")


@contextmanager
def connect(client, origin):
    cookie = client.get_cookie("session")
    ws = LocalWebSocket.connect(origin.replace("http:", "ws:") + "/ws/session",
                                headers={"Origin": origin, "Cookie": f"session={cookie.value}"})
    try:
        yield ws
    finally:
        if ws.connected:
            ws.close()


@pytest.fixture
def origin_app(tmp_path):
    media = Media(
        synthesize=None,
        voices=({"id": "B", "name": "小红"}, {"id": "13", "name": "小优"}),
        default_voice="B",
    )
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "streaming-test",
        "MEMORY_DB": tmp_path / "memory.sqlite",
        "AVATAR_ROOT": tmp_path,
        "DIALOGUE_PROVIDER": False,
        "MEDIA": media,
    })
    server = make_server("127.0.0.1", 0, app, threaded=True)
    from threading import Thread
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{server.server_port}"
    yield app, media, origin
    server.shutdown()
    server.server_close()
    thread.join(timeout=5)
    app.extensions["psyche_memory"].close()
    service.configure()


def bootstrap(client, page="stream-page"):
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": page})
    assert response.status_code == 200
    return response.json["session_id"]


def test_streaming_provider_emits_deltas_and_first_audio_before_turn_end(origin_app, caplog):
    app, media, origin = origin_app
    timeline = []
    tts_calls = []

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_calls.append((text, time.time()))
        timeline.append(("tts_start", text, time.monotonic()))
        # First sentence returns immediately, second waits a little.
        if len(tts_calls) == 1:
            yield (b"\x01\x00" * 240, 16000)
        else:
            time.sleep(0.05)
            yield (b"\x02\x00" * 240, 16000)
        timeline.append(("tts_end", text, time.monotonic()))

    media.synthesize = synthesize

    def stream(context):
        chunks = ["你好", "。", "今天", "怎么样", "？"]
        for index, chunk in enumerate(chunks):
            # Slow enough for the server loop to deliver sentence one and start TTS
            # before sentence two has finished streaming.
            time.sleep(0.12)
            timeline.append(("delta", chunk, time.monotonic()))
            yield chunk

    def generate(_context):
        return {"intent": "listen", "sentences": ["备用短句。"], "voice_style": "gentle",
                "memory_draft": None}

    def review(_context, _candidate):
        return True

    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=review, stream_generator=stream)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    caplog.set_level("INFO")
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=True, streaming=True)
        greeting = wait_for(ws, sid, "turn.state", lambda m: m["reason"] == "greeting")
        # Drain deterministic greeting text and acknowledge it (twice) so the
        # active greeting turn finishes before the user turn starts.
        greeting_replies = []
        while len(greeting_replies) < 2:
            message = recv(ws, sid)
            if message["type"] == "reply.text":
                greeting_replies.append(message)
        for reply in greeting_replies:
            send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
                 sentence_id=reply["sentence_id"], state="shown", t_ms=10)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")
        timeline.clear(); tts_calls.clear()

        # User turn: slow streamed sentences with audio output.
        send(ws, sid, "input.text", input_id="in-1", text="我想聊聊今天的事情。")
        collected = []
        first_text = wait_for(ws, sid, "reply.text", collected=collected)
        turn_id = first_text["turn_id"]
        first_sid = first_text["sentence_id"]
        # First sentence must have arrived while the provider had not yet emitted
        # the final chunk (mock provider timeline proves early release).
        first_text_at = time.monotonic()
        assert first_text["text"] == "你好。"
        delta_messages = [m for m in collected if m["type"] == "reply.delta"]
        assert [m["seq"] for m in delta_messages] == list(range(len(delta_messages)))
        assert "".join(m["text"] for m in delta_messages) == "你好。"

        # Wait for the second sentence and audio chunks for both.
        second_text = wait_for(ws, sid, "reply.text",
                               lambda m: m["turn_id"] == turn_id and m["sentence_id"] != first_sid,
                               collected=collected)
        assert second_text["text"] == "今天怎么样？"
        assert second_text["sentence_id"] != first_sid

        # Audio frames: bound turn/sentence/voice and contiguous seq per sentence.
        audio_by_sentence = {}
        def collect_audio(messages):
            for message in messages:
                if message["type"] == "reply.audio":
                    audio_by_sentence.setdefault(message["sentence_id"], []).append(message)
        collect_audio(collected)
        end = time.time() + 6
        while time.time() < end:
            if len(audio_by_sentence) >= 2 and all(
                    audio_by_sentence.get(s, [{}])[-1].get("is_last") for s in (first_sid, second_text["sentence_id"])):
                # send playback receipts as the browser would
                for sentence_id in (first_sid, second_text["sentence_id"]):
                    send(ws, sid, "reply.playback", turn_id=turn_id, sentence_id=sentence_id,
                         state="started", t_ms=20)
                    send(ws, sid, "reply.playback", turn_id=turn_id, sentence_id=sentence_id,
                         state="ended", t_ms=40)
                break
            message = recv(ws, sid, timeout=1)
            collected.append(message)
            collect_audio([message])
        assert set(audio_by_sentence) == {first_sid, second_text["sentence_id"]}
        for sentence_id, frames in audio_by_sentence.items():
            assert [f["seq"] for f in frames] == list(range(len(frames)))
            assert all(f["turn_id"] == turn_id for f in frames)
            assert all(f["voice_id"] == "B" for f in frames)
            assert frames[-1]["is_last"] is True
        # Wait for final ready and final delta marker.
        ready = wait_for(ws, sid, "turn.state", lambda m: m["turn_id"] == turn_id and m["state"] == "ready",
                         collected=collected)
        deltas = [m for m in collected if m["type"] == "reply.delta" and m["turn_id"] == turn_id]
        assert deltas[-1]["is_final"] is True and deltas[-1]["text"] == ""
        assert [m["seq"] for m in deltas] == list(range(len(deltas)))
        assert all(m["is_final"] is False for m in deltas[:-1])
        assert "".join(m["text"] for m in deltas if not m["is_final"]) == "你好。今天怎么样？"
        states = [m["state"] for m in collected if m["type"] == "turn.state" and m["turn_id"] == turn_id]
        assert "streaming" in states
        assert "tts_preparing" in states
        assert "speaking" in states

        # First sentence TTS started before the provider finished streaming.
        provider_end = max(t for k, _, t in timeline if k == "delta")
        first_tts = min(t for k, text, t in timeline if k == "tts_start" and text == "你好。")
        assert first_tts < provider_end - 0.05
        assert tts_calls[0][0] == "你好。"
        assert tts_calls[1][0] == "今天怎么样？"

    # Unified timing log carries every required field for the user turn.
    records = []
    for record in caplog.records:
        if record.getMessage().startswith("turn_timing "):
            records.append(json.loads(record.getMessage().split(" ", 1)[1]))
    user_record = next(r for r in records if r["turnId"] == turn_id)
    for key in ("turnId", "sentenceId", "sceneId", "voiceId", "asrFinalAt", "modelFirstTokenAt",
                "sentenceReadyAt", "ttsRequestAt", "firstAudioAt", "captionShownAt",
                "cancelAt", "audioEndAt", "errorCode"):
        assert key in user_record
    assert user_record["voiceId"] == "B"
    assert user_record["modelFirstTokenAt"] is not None
    assert user_record["sentenceReadyAt"] is not None
    assert user_record["ttsRequestAt"] is not None
    assert user_record["firstAudioAt"] is not None
    assert user_record["captionShownAt"] is not None
    assert user_record["errorCode"] is None
    assert len(user_record["sentences"]) == 2


@pytest.mark.parametrize("cancel_at", ["caption", "synthesis"])
def test_cancel_stops_generation_tts_queue_and_emits_interrupting(origin_app, cancel_at):
    app, media, origin = origin_app
    tts_started = []
    entered = Event()

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_started.append(text)
        if text == "第一句。":
            entered.set()
        yield (b"\x01\x00" * 240, 16000)
        # simulate slow synthesis for later sentences
        time.sleep(0.02)

    media.synthesize = synthesize
    release = [False]

    def stream(context):
        yield "第一句。"
        for _ in range(40):
            if release[0]:
                return
            time.sleep(0.03)
            yield "后面"
        yield "结束。"

    service.configure(store=app.extensions["psyche_memory"],
                      generator=lambda _c: {"intent": "listen", "sentences": ["备用。"],
                                            "voice_style": "gentle", "memory_draft": None},
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=True, streaming=True)
        wait_for(ws, sid, "turn.state", lambda m: m["reason"] == "greeting")
        for _ in range(2):
            reply = wait_for(ws, sid, "reply.text")
            send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
                 sentence_id=reply["sentence_id"], state="shown", t_ms=1)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")
        tts_started.clear()

        send(ws, sid, "input.text", input_id="c-1", text="我想说一件事。")
        first = wait_for(ws, sid, "reply.text")
        turn_id = first["turn_id"]
        assert first["text"] == "第一句。"
        # Caption delivery and entry into the synthesis worker are independent.
        # Exercise both races without delaying the real cancel path.
        if cancel_at == "synthesis":
            assert entered.wait(1), "first sentence never started synthesis"
        send(ws, sid, "turn.cancel", turn_id=turn_id, reason="barge_in")
        events = []
        end = time.time() + 2
        while time.time() < end:
            try:
                events.append(recv(ws, sid, timeout=0.2))
            except Exception:
                break
            if any(m["type"] == "turn.state" and m["state"] == "interrupted" for m in events):
                break
        kinds = [(m["type"], m.get("state")) for m in events]
        assert ("turn.state", "interrupting") in kinds
        assert ("turn.cancel", None) in kinds
        assert ("turn.state", "interrupted") in kinds
        cancel_index = next(i for i, m in enumerate(events) if m["type"] == "turn.cancel")
        assert not [m for m in events[cancel_index + 1:] if m["type"] in ("reply.text", "reply.audio")]
        release[0] = True
        time.sleep(0.25)
        # No late caption/audio and no crash after cancellation.
        late = ws.receive(timeout=0.2)
        assert late is None, late
        if cancel_at == "synthesis":
            assert tts_started == ["第一句。"]
        else:
            assert tts_started in ([], ["第一句。"])


def test_streaming_tts_failure_downgrades_only_speech_and_reports_unavailable(origin_app, caplog):
    app, media, origin = origin_app
    calls = []

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        calls.append(text)
        if "第一句" in text:
            raise RuntimeError("tts down")
        yield (b"\x01\x00" * 240, 16000)

    media.synthesize = synthesize

    def stream(context):
        yield "第一句。"
        time.sleep(0.05)
        yield "第二句。"

    service.configure(store=app.extensions["psyche_memory"],
                      generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    caplog.set_level("INFO")
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=True, streaming=True)
        wait_for(ws, sid, "turn.state", lambda m: m["reason"] == "greeting")
        for _ in range(2):
            reply = wait_for(ws, sid, "reply.text")
            send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
                 sentence_id=reply["sentence_id"], state="shown", t_ms=1)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")
        calls.clear()

        send(ws, sid, "input.text", input_id="tts-fail", text="我想聊聊今天的事情。")
        collected = []
        first = wait_for(ws, sid, "reply.text", collected=collected)
        turn_id = first["turn_id"]
        error = wait_for(ws, sid, "session.error", lambda m: m.get("code") == "TTS_UNAVAILABLE",
                         collected=collected)
        assert "当前语音服务暂不可用" in error["message"]
        second = next((m for m in collected if m["type"] == "reply.text"
                       and m["turn_id"] == turn_id and m["sentence_id"] != first["sentence_id"]), None)
        if second is None:
            second = wait_for(ws, sid, "reply.text",
                              lambda m: m["turn_id"] == turn_id and m["sentence_id"] != first["sentence_id"],
                              collected=collected)
        # Text stream keeps going after audio is downgraded; no audio frames for the turn.
        assert second["text"] == "第二句。"
        assert not [m for m in collected if m["type"] == "reply.audio" and m["turn_id"] == turn_id]
        assert not [m for m in collected if m["type"] == "turn.cancel" and m["turn_id"] == turn_id]
        for sentence_id in (first["sentence_id"], second["sentence_id"]):
            send(ws, sid, "reply.playback", turn_id=turn_id, sentence_id=sentence_id,
                 state="shown", t_ms=10)
        wait_for(ws, sid, "turn.state", lambda m: m["turn_id"] == turn_id and m["state"] == "ready",
                 collected=collected)
        assert calls == ["第一句。"]
        records = [json.loads(r.getMessage().split(" ", 1)[1]) for r in caplog.records
                   if r.getMessage().startswith("turn_timing ")]
        record = next(r for r in records if r["turnId"] == turn_id)
        assert record["errorCode"] == "TTS_UNAVAILABLE"
        assert record["firstAudioAt"] is None
        assert [s["sentenceId"] for s in record["sentences"]] == [
            first["sentence_id"], second["sentence_id"]
        ]


def test_cross_turn_stream_cancel_and_duplicate_input_do_not_mix(origin_app, caplog):
    app, media, origin = origin_app
    service.configure(store=app.extensions["psyche_memory"],
                      generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True,
                      stream_generator=lambda context: _cross_stream(context))
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    caplog.set_level("INFO")
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=False, streaming=True)
        wait_for(ws, sid, "turn.state", lambda m: m["reason"] == "greeting")
        for _ in range(2):
            reply = wait_for(ws, sid, "reply.text")
            send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
                 sentence_id=reply["sentence_id"], state="shown", t_ms=1)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")

        send(ws, sid, "input.text", input_id="slow-1", text="我想说一件很长的事。")
        first = wait_for(ws, sid, "reply.text")
        old_turn = first["turn_id"]
        assert first["text"] == "旧回答第一句。"
        # New input cancels the in-flight streaming turn before sending its own text.
        send(ws, sid, "input.text", input_id="new-1", text="换个新话题。")
        collected = []
        cancel = wait_for(ws, sid, "turn.cancel", lambda m: m["turn_id"] == old_turn,
                          collected=collected)
        assert cancel["reason"] == "new_input"
        interrupting = [m for m in collected if m["type"] == "turn.state"
                        and m["turn_id"] == old_turn and m["state"] == "interrupting"]
        assert interrupting, [(m["type"], m.get("state")) for m in collected]
        new_reply = wait_for(ws, sid, "reply.text",
                             lambda m: m["turn_id"] != old_turn, collected=collected)
        new_turn = new_reply["turn_id"]
        assert new_reply["text"] == "新回答第一句。"
        # No old-turn text/audio/delta after its turn.cancel.
        cancel_pos = next(i for i, m in enumerate(collected)
                          if m["type"] == "turn.cancel" and m["turn_id"] == old_turn)
        assert not [m for m in collected[cancel_pos + 1:]
                    if m.get("turn_id") == old_turn and m["type"] in ("reply.text", "reply.audio")]
        # Old stream still finishing in the worker must not deliver more captions.
        time.sleep(0.35)
        extra = []
        while True:
            m = ws.receive(timeout=0.15)
            if m is None:
                break
            extra.append(json.loads(m))
        assert not [m for m in extra if m.get("turn_id") == old_turn
                    and m["type"] in ("reply.text", "reply.audio", "reply.delta")]
        # Acknowledge the new turn so the session settles.
        send(ws, sid, "reply.playback", turn_id=new_turn,
             sentence_id=new_reply["sentence_id"], state="shown", t_ms=5)
        wait_for(ws, sid, "turn.state", lambda m: m["turn_id"] == new_turn and m["state"] == "ready")
        # Re-sending the same settled input_id returns the receipt but never starts a new turn.
        send(ws, sid, "input.text", input_id="new-1", text="换个新话题。")
        receipt = wait_for(ws, sid, "transcript", lambda m: m["input_id"] == "new-1")
        assert receipt["is_final"] is True
        for _ in range(6):
            late = ws.receive(timeout=0.15)
            if late is None:
                break
            message = json.loads(late)
            assert not (message["type"] == "turn.state" and message["state"] == "preparing")
        records = [json.loads(r.getMessage().split(" ", 1)[1]) for r in caplog.records
                   if r.getMessage().startswith("turn_timing ")]
        old_record = next(r for r in records if r["turnId"] == old_turn)
        assert old_record["cancelAt"] is not None
        assert old_record["errorCode"] == "CANCELLED"


def _cross_stream(context):
    if context.get("text") == "换个新话题。":
        yield "新回答第一句。"
        return
    yield "旧回答第一句。"
    for _ in range(30):
        time.sleep(0.03)
        yield "旧回答继续"
    yield "旧回答第二句。"


def test_websocket_input_forwards_scene_and_discovered_context(origin_app):
    app, media, origin = origin_app
    captured = []

    def stream(context):
        captured.append({"scene_id": context.get("scene_id"),
                         "discovered_objects": list(context.get("discovered_objects") or [])})
        yield "好的，我在听。"

    service.configure(store=app.extensions["psyche_memory"],
                      generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=False, streaming=True,
             scene_id="room", discovered=["room.tea", "room.cat"])
        wait_for(ws, sid, "turn.state", lambda m: m["reason"] == "greeting")
        for _ in range(2):
            reply = wait_for(ws, sid, "reply.text")
            send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
                 sentence_id=reply["sentence_id"], state="shown", t_ms=1)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")

        send(ws, sid, "input.text", input_id="ctx-1", text="今天有点累，想找人说说话。",
             scene_id="forest", discovered=["forest.ferns", "forest.leaves"])
        reply = wait_for(ws, sid, "reply.text")
        assert reply["text"] == "好的，我在听。"
        assert captured == [{"scene_id": "forest",
                             "discovered_objects": ["forest.ferns", "forest.leaves"]}]
        send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
             sentence_id=reply["sentence_id"], state="shown", t_ms=2)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")


def test_websocket_input_forwards_object_and_environment_context(origin_app):
    app, media, origin = origin_app
    captured = []

    def stream(context):
        captured.append({
            "scene_id": context.get("scene_id"),
            "object_id": context.get("object_id"),
            "environment": context.get("environment"),
        })
        yield "好的，我在听。"

    service.configure(store=app.extensions["psyche_memory"],
                      generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=False, streaming=True,
             scene_id="room", object_id="room.tea",
             environment="scene=room;music=on;ducking=off;tea=warm")
        wait_for(ws, sid, "turn.state", lambda m: m["reason"] == "greeting")
        for _ in range(2):
            reply = wait_for(ws, sid, "reply.text")
            send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
                 sentence_id=reply["sentence_id"], state="shown", t_ms=1)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")

        send(ws, sid, "input.text", input_id="ctx-obj-1", text="我在听音乐。",
             scene_id="room", object_id="room.record",
             environment="scene=room;music=on;ducking=on;objects=room.record:playing")
        reply = wait_for(ws, sid, "reply.text")
        assert reply["text"] == "好的，我在听。"
        assert captured == [{
            "scene_id": "room", "object_id": "room.record",
            "environment": "scene=room;music=on;ducking=on;objects=room.record:playing",
        }]
        send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
             sentence_id=reply["sentence_id"], state="shown", t_ms=2)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")


def test_unreviewed_delta_never_reaches_websocket_client(origin_app):
    app, media, origin = origin_app
    media.synthesize = None

    def stream(_context):
        yield "第一句。"
        time.sleep(0.05)
        yield "绝对不应的第二句。"

    def review(_context, candidate):
        return len(candidate["sentences"]) == 1

    service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                      reviewer=review, stream_generator=stream)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=False, streaming=True)
        wait_for(ws, sid, "turn.state", lambda m: m["reason"] == "greeting")
        for _ in range(2):
            reply = wait_for(ws, sid, "reply.text")
            send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
                 sentence_id=reply["sentence_id"], state="shown", t_ms=1)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")

        collected = []
        send(ws, sid, "input.text", input_id="p0-03", text="我想聊聊今天。")
        first = wait_for(ws, sid, "reply.text", collected=collected)
        send(ws, sid, "reply.playback", turn_id=first["turn_id"],
             sentence_id=first["sentence_id"], state="shown", t_ms=2)
        wait_for(ws, sid, "turn.state",
                 lambda m: m["turn_id"] == first["turn_id"] and m["state"] == "ready",
                 collected=collected)
        visible = [m for m in collected if m["type"] in ("reply.delta", "reply.text", "reply.audio")]
        assert all("绝对不应" not in json.dumps(m, ensure_ascii=False) for m in visible)
        deltas = "".join(m["text"] for m in collected
                         if m["type"] == "reply.delta" and not m["is_final"])
        assert deltas == "第一句。"


def test_tts_degraded_state_propagates_to_next_turn_context(origin_app):
    app, media, origin = origin_app
    contexts = []

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        if "失败" in text:
            raise TimeoutError("首包超时")
        yield b"\x01\x00", 24000

    media.synthesize = synthesize

    def stream(context):
        contexts.append(dict(context.get("capabilities") or {}))
        index = len(contexts)
        yield "第一轮语音失败。" if index == 1 else ("第二轮语音正常。" if index == 2 else "第三轮恢复确认。")

    service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client, "tts-degraded")
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=False, streaming=True)
        wait_for(ws, sid, "turn.state", lambda m: m["reason"] == "greeting")
        greeting = []
        while len(greeting) < 2:
            m = recv(ws, sid)
            if m["type"] == "reply.text":
                greeting.append(m)
        for item in greeting:
            send(ws, sid, "reply.playback", turn_id=item["turn_id"],
                 sentence_id=item["sentence_id"], state="shown", t_ms=1)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")
        send(ws, sid, "session.ready", audio_output=True, streaming=True, voice="B")

        # Turn 1: TTS fails -> session stays flagged degraded.
        send(ws, sid, "input.text", input_id="deg-1", text="第一轮。")
        text1 = wait_for(ws, sid, "reply.text", lambda m: m["text"] == "第一轮语音失败。")
        wait_for(ws, sid, "session.error", lambda m: m.get("code") == "TTS_UNAVAILABLE")
        send(ws, sid, "reply.playback", turn_id=text1["turn_id"],
             sentence_id=text1["sentence_id"], state="shown", t_ms=1)
        wait_for(ws, sid, "turn.state",
                 lambda m: m["turn_id"] == text1["turn_id"] and m["state"] == "ready")

        # Turn 2: prompt context sees degraded=true; successful audio clears it.
        send(ws, sid, "input.text", input_id="deg-2", text="第二轮。")
        text2 = wait_for(ws, sid, "reply.text", lambda m: m["text"] == "第二轮语音正常。")
        wait_for(ws, sid, "reply.audio", lambda m: m["sentence_id"] == text2["sentence_id"] and m.get("is_last"))
        send(ws, sid, "reply.playback", turn_id=text2["turn_id"],
             sentence_id=text2["sentence_id"], state="ended", t_ms=2)
        wait_for(ws, sid, "turn.state",
                 lambda m: m["turn_id"] == text2["turn_id"] and m["state"] == "ready")

        # Turn 3: after successful audio, degraded is false again.
        send(ws, sid, "input.text", input_id="deg-3", text="第三轮。")
        text3 = wait_for(ws, sid, "reply.text", lambda m: m["text"] == "第三轮恢复确认。")
        send(ws, sid, "reply.playback", turn_id=text3["turn_id"],
             sentence_id=text3["sentence_id"], state="shown", t_ms=1)

    assert [c["current_turn_voice_degraded"] for c in contexts] == [False, True, False]


def test_streaming_tts_delivers_joint_sentence_english_and_short_answer(origin_app):
    app, media, origin = origin_app
    cases = (
        ("第一句；第二句。", ["第一句；第二句。"]),
        ("Hello. Today is fine.", ["Hello.", "Today is fine."]),
        ("嗯。", ["嗯。"]),
    )
    for index, (streamed, expected) in enumerate(cases):
        calls = []

        def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
            calls.append(text)
            yield b"\x01\x00", 24000

        media.synthesize = synthesize
        service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                          reviewer=lambda _c, _cand: True,
                          stream_generator=lambda _ctx, s=streamed: (yield s))
        client = app.test_client()
        client.get("/")
        sid = bootstrap(client, f"stream-boundary-{index}")
        with connect(client, origin) as ws:
            send(ws, sid, "session.ready", audio_output=False, streaming=True)
            wait_for(ws, sid, "turn.state", lambda m: m["reason"] == "greeting")
            greeting = []
            while len(greeting) < 2:
                m = recv(ws, sid)
                if m["type"] == "reply.text":
                    greeting.append(m)
            for item in greeting:
                send(ws, sid, "reply.playback", turn_id=item["turn_id"],
                     sentence_id=item["sentence_id"], state="shown", t_ms=1)
            wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")
            calls.clear()
            send(ws, sid, "session.ready", audio_output=True, streaming=True, voice="B")
            send(ws, sid, "input.text", input_id=f"boundary-{index}", text="请回答。")
            texts, audio_ids = [], set()
            turn_id = None
            deadline = time.time() + 8
            while time.time() < deadline:
                message = recv(ws, sid, timeout=2)
                if message["type"] == "reply.text" and message["text"] in expected:
                    texts.append(message["text"])
                    turn_id = message["turn_id"]
                if message["type"] == "reply.audio" and message.get("is_last"):
                    audio_ids.add(message["sentence_id"])
                if len(texts) >= len(expected) and len(audio_ids) >= len(expected):
                    break
            assert texts == expected, (streamed, texts)
            assert calls == expected, (streamed, calls)
            assert len(audio_ids) == len(expected), (streamed, audio_ids)
