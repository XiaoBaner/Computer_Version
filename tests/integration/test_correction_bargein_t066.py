"""B007 T066: a correction typed while the old answer is still generating.

Real Flask app + WebSocket transport + streaming model adapter fixture + real
TTS adapter spy.  The old stream yields one sentence (with 周四) and then blocks;
its first sentence TTS is also held open.  The next user input
“等一下，不是周四，是周五” must cancel the old turn (no late old text/audio),
be accepted exactly once, and be answered with 周五 only.
"""
import json
import threading
import time
from contextlib import contextmanager

import pytest
from simple_websocket import Client
from werkzeug.serving import make_server

from app import create_app
from app.media import Media
from conversation import service
from tools.replay_contract import CONTRACTS, validate_message

CATALOG = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))
OLD_INPUT = "明天周四我要汇报。"
OLD_FIRST = "明天是周四，汇报在下午。"
OLD_SECOND = "周四下午记得别迟到。"
NEW_INPUT = "等一下，不是周四，是周五"
NEW_REPLY = "好，是周五。"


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
    if raw is None:
        return None
    message = json.loads(raw)
    validate_message("server", message, CATALOG)
    assert message["session_id"] == sid
    return message


class BlockingProvider:
    """First streamed turn yields one sentence, then waits to leak a second."""

    def __init__(self, events):
        self.events = events
        self.calls = []
        self.lock = threading.Lock()

    def generate(self, context):
        with self.lock:
            self.calls.append(("generate", context.get("text")))
        return {"intent": "listen", "sentences": ["不应该走到这里。"],
                "voice_style": "neutral", "memory_draft": None}

    def generate_stream(self, context):
        text = context.get("text")
        with self.lock:
            self.calls.append(("stream", text))
        if text == OLD_INPUT:
            self.events["provider_started"].set()
            yield OLD_FIRST
            # The next model token is deliberately late: it must never reach the
            # user after the correction has replaced this turn.
            self.events["release_provider"].wait(5)
            yield OLD_SECOND
            return
        yield "不应该走到这里。"

    def review(self, context, candidate):
        return True


@contextmanager
def live_server(tmp_path, events):
    provider = BlockingProvider(events)

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        if text == OLD_FIRST:
            with provider.lock:
                provider.calls.append(("tts", text))
            events["tts_started"].set()
            # Simulate an adapter that produces this frame late, after the turn
            # cancellation has already fired.  The transport still must not send it.
            events["release_tts"].wait(5)
            yield (b"\x01\x00" * 400, 16000)
            return
        with provider.lock:
            provider.calls.append(("tts", text))
        yield (b"\x02\x00" * 400, 16000)

    media = Media(synthesize=synthesize,
                  voices=({"id": "B", "name": "小红"},), default_voice="B",
                  tts_status={"backend": "fixture", "status": "test_only", "test_only": True,
                              "configured": True, "verified": False, "ready": True,
                              "reason": "test_only_backend", "available_voices": ["B"],
                              "probed_at": time.time()})
    app = create_app({
        "TESTING": True, "SECRET_KEY": "t030-test-key",
        "MEMORY_DB": tmp_path / "memory.sqlite", "AVATAR_ROOT": tmp_path,
        "DIALOGUE_PROVIDER": provider, "MEDIA": media,
    })
    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield app, f"http://127.0.0.1:{server.server_port}", provider
    finally:
        for key in ("release_provider", "release_tts"):
            events[key].set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.extensions["psyche_memory"].close()
        service.configure()


def open_page(app, origin, page):
    client = app.test_client()
    assert client.get("/").status_code == 200
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": page})
    assert response.status_code == 200
    sid = response.json["session_id"]
    ws = LocalWebSocket.connect(
        origin.replace("http:", "ws:") + "/ws/session",
        headers={"Origin": origin,
                 "Cookie": f"session={client.get_cookie('session').value}"})
    send(ws, sid, "session.ready", audio_output=True, streaming=True, role="psyche", voice="B")
    # Greeting is fixed text; acknowledge it so the session becomes ready.
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        message = recv(ws, sid, timeout=0.2)
        if message is None:
            continue
        if message["type"] == "reply.text":
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
        if message["type"] == "turn.state" and message["state"] == "ready":
            return client, ws, sid
    raise AssertionError("greeting did not complete")


@pytest.mark.parametrize("text,expected", [
    ("等一下，不是周四，是周五", "correction"),
    ("等等，不是周四，是周五", "correction"),
    ("等下，不是周四，是周五", "correction"),
    ("等一下，我说错了，不是周四，是周五", "correction"),
    ("等一下，不是周四，而是周五。", "correction"),
    # Negative controls: leading wait words do not turn ordinary speech or a
    # genuine question into a correction.
    ("等一下，周四汇报还是周四吧。", "listen"),
    ("等一下，不是周四吗？", "listen"),
    ("今天有点累。", "listen"),
])
def test_t066_leading_wait_correction_route_and_negatives(text, expected):
    service.configure()
    try:
        assert service._route(text, []) == expected
    finally:
        service.configure()


def test_t066_bargein_stops_old_turn_and_echoes_only_new_fact(tmp_path):
    for run in range(20):
        events = {
            "provider_started": threading.Event(),
            "tts_started": threading.Event(),
            "release_provider": threading.Event(),
            "release_tts": threading.Event(),
        }
        run_dir = tmp_path / f"run-{run}"
        run_dir.mkdir(parents=True, exist_ok=True)
        with live_server(run_dir, events) as (app, origin, provider):
            client, ws, sid = open_page(app, origin, f"t066-page-{run}")
            try:
                send(ws, sid, "input.text", input_id=f"old-{run}", text=OLD_INPUT)
                old_turn = None
                old_sentence = None
                cancelled_at = None
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    # Event flags can flip while recv() waits for a message;
                    # check them before blocking so we do not sit through the
                    # fixture's 5 s late-audio hold.
                    if (old_turn and old_sentence and events["provider_started"].is_set()
                            and events["tts_started"].is_set()):
                        break
                    message = recv(ws, sid, timeout=0.25)
                    if message is None:
                        continue
                    if (message["type"] == "turn.state" and message["state"] == "preparing"
                            and message.get("input_id") == f"old-{run}"):
                        old_turn = message["turn_id"]
                    if (message["type"] == "reply.text" and message["text"] == OLD_FIRST
                            and old_turn):
                        old_sentence = message["sentence_id"]
                    if (old_turn and old_sentence and events["provider_started"].is_set()
                            and events["tts_started"].is_set()):
                        break
                assert old_turn and old_sentence, f"run {run}: old turn never delivered"
                assert events["tts_started"].is_set(), f"run {run}: old TTS never started"

                send(ws, sid, "input.text", input_id=f"new-{run}", text=NEW_INPUT)
                new_turn = None
                new_texts, old_texts_after_cancel, old_audio, new_ready = [], [], [], False
                new_started = set()
                new_ended = set()
                cancel_seen = False
                deadline = time.monotonic() + 6
                while time.monotonic() < deadline:
                    message = recv(ws, sid, timeout=0.25)
                    if message is None:
                        if new_ready and cancel_seen:
                            break
                        continue
                    kind = message["type"]
                    tid = message.get("turn_id")
                    if kind == "reply.text" and tid == new_turn:
                        new_texts.append(message["text"])
                    if kind == "reply.audio" and tid == new_turn:
                        sentence_id = message["sentence_id"]
                        if sentence_id not in new_started:
                            new_started.add(sentence_id)
                            send(ws, sid, "reply.playback", turn_id=tid,
                                 sentence_id=sentence_id, state="started", t_ms=10)
                        if message.get("is_last") and sentence_id not in new_ended:
                            new_ended.add(sentence_id)
                            # Real voice clients acknowledge playback only after
                            # the final audio frame; an immediate shown receipt
                            # would legitimately stop the turn before TTS runs.
                            send(ws, sid, "reply.playback", turn_id=tid,
                                 sentence_id=sentence_id, state="ended", t_ms=10)
                    if kind == "turn.cancel" and tid == old_turn:
                        cancel_seen = True
                        cancelled_at = time.monotonic()
                    if kind == "turn.state" and message["state"] == "preparing" and message.get("input_id") == f"new-{run}":
                        new_turn = tid
                    if kind == "turn.state" and message["state"] == "ready" and tid == new_turn:
                        new_ready = True
                    if cancel_seen and kind == "reply.text" and tid == old_turn:
                        old_texts_after_cancel.append(message["text"])
                    if cancel_seen and kind == "reply.audio" and tid == old_turn:
                        old_audio.append(message)
                    if new_ready and cancel_seen:
                        break
                assert cancel_seen, f"run {run}: old turn was not cancelled"
                assert new_turn and new_turn != old_turn, f"run {run}: new turn missing"
                assert new_ready, f"run {run}: new turn not ready"
                assert new_texts == [NEW_REPLY], f"run {run}: new reply {new_texts}"
                assert "周五" in new_texts[0] and "周四" not in new_texts[0]

                # Let both the late provider sentence and the held TTS frame try to
                # escape after cancellation.  Neither may produce old events.
                events["release_provider"].set()
                events["release_tts"].set()
                drain_until = time.monotonic() + 0.35
                while time.monotonic() < drain_until:
                    message = recv(ws, sid, timeout=0.08)
                    if message is None:
                        continue
                    if message["type"] in ("reply.text", "reply.audio") and message.get("turn_id") == old_turn:
                        old_audio.append(message)
                assert old_texts_after_cancel == [], f"run {run}: old text leaked after cancel"
                assert old_audio == [], f"run {run}: old audio leaked after cancel"

                tts_deadline = time.monotonic() + 2
                while time.monotonic() < tts_deadline:
                    with provider.lock:
                        if any(c == ("tts", NEW_REPLY) for c in provider.calls):
                            break
                    time.sleep(0.01)
                with provider.lock:
                    calls = list(provider.calls)
                assert calls.count(("stream", NEW_INPUT)) == 0, f"run {run}: correction called model"
                assert calls.count(("stream", OLD_INPUT)) == 1, f"run {run}: old stream duplicated"
                # Current input was formally accepted once, and the old answer's
                # entity did not carry into the new turn's reply.
                assert sum(1 for c in calls if c[0] == "tts" and c[1] == NEW_REPLY) == 1
                assert NEW_REPLY not in OLD_FIRST + OLD_SECOND
            finally:
                events["release_provider"].set()
                events["release_tts"].set()
                if ws.connected:
                    ws.close()
