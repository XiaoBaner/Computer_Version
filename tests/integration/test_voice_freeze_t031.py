"""B006 T031: mid-turn role/voice selection freezes the current turn.

Real Flask app + WebSocket transport + Media adapter spy.  Only the model
stream (deterministic fixture sentences) and the TTS audio bytes are doubles;
the adapter call parameters and every outgoing ``reply.audio`` frame are real.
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
from app.transport import SessionRegistry
from conversation import service
from tools.replay_contract import CONTRACTS, validate_message

CATALOG = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))
S1 = "这是第一句。"
S2 = "这是第二句。"
S3 = "新的一轮。"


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


def wait_for(ws, sid, kind, predicate=lambda message: True, timeout=6, collected=None):
    end = time.time() + timeout
    while time.time() < end:
        message = recv(ws, sid, timeout=max(0.05, end - time.time()))
        if collected is not None:
            collected.append(message)
        if message["type"] == kind and predicate(message):
            return message
    raise AssertionError(f"timed out waiting for {kind}")


def wait_until(predicate, timeout=5.0, interval=0.01):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(interval)
    return bool(predicate())


@contextmanager
def connect(client, origin):
    cookie = client.get_cookie("session")
    ws = LocalWebSocket.connect(
        origin.replace("http:", "ws:") + "/ws/session",
        headers={"Origin": origin, "Cookie": f"session={cookie.value}"})
    try:
        yield ws
    finally:
        if ws.connected:
            ws.close()


@pytest.fixture
def t031_env(tmp_path, monkeypatch):
    calls = []
    lock = threading.Lock()
    first_entered = threading.Event()
    release_first = threading.Event()
    gate = threading.Event()

    def snapshot():
        with lock:
            return list(calls)

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        with lock:
            calls.append({"text": text, "voice": voice, "rate": speech_rate, "style": style})
        if text == S1:
            first_entered.set()
            assert release_first.wait(8), "first sentence synth gate timed out"
        if cancelled():
            return
        yield (b"\x01\x00" * 400, 16000)

    media = Media(synthesize=synthesize,
                  voices=({"id": "B", "name": "小红"}, {"id": "13", "name": "小优"}),
                  default_voice="B")
    app = create_app({
        "TESTING": True, "SECRET_KEY": "t030-test-key",
        "MEMORY_DB": tmp_path / "memory.sqlite",
        "AVATAR_ROOT": tmp_path, "DIALOGUE_PROVIDER": False, "MEDIA": media,
    })
    captured = []
    original = SessionRegistry.bootstrap

    def spy(self, user_id, page_id):
        logical = original(self, user_id, page_id)
        captured.append(logical)
        return logical

    monkeypatch.setattr(SessionRegistry, "bootstrap", spy)

    def stream(ctx):
        if ctx["text"] == "第一轮":
            yield S1
            assert gate.wait(8), "second sentence gate timed out"
            yield S2
        else:
            yield S3

    def generate(_ctx):
        return {"intent": "listen", "sentences": ["备用回复。"],
                "voice_style": "neutral", "memory_draft": None}

    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True, stream_generator=stream,
                      on_decision=lambda reason: None)
    try:
        yield app, f"http://127.0.0.1:{server.server_port}", snapshot, first_entered, \
            release_first, gate, captured
    finally:
        release_first.set()
        gate.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.extensions["psyche_memory"].close()
        service.configure()


@pytest.mark.parametrize("run", range(20))
def test_t031_voice_change_applies_next_turn_only(run, t031_env):
    app, origin, snapshot, first_entered, release_first, gate, captured = t031_env
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = client.get("/api/session/bootstrap",
                     headers={"X-Page-ID": f"t031-{run}"}).json["session_id"]
    logical = captured[-1]
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=True, role="psyche", voice="B",
             streaming=True)
        greeting = []
        while sum(1 for m in greeting if m["type"] == "reply.text") < 2:
            greeting.append(recv(ws, sid))
        for message in [m for m in greeting if m["type"] == "reply.text"]:
            assert wait_until(
                lambda text=message["text"]: any(c["text"] == text for c in snapshot()), 5)
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")

        assert logical.voice == "B"
        collected = []
        send(ws, sid, "input.text", input_id=f"u1-{run}", text="第一轮")
        state = wait_for(ws, sid, "turn.state",
                         lambda m: m.get("input_id") == f"u1-{run}", collected=collected)
        turn_id = state["turn_id"]
        first = wait_for(ws, sid, "reply.text",
                         lambda m: m["turn_id"] == turn_id and m["text"] == S1,
                         collected=collected)
        assert first_entered.wait(5), "first sentence never reached the TTS adapter"

        # User selects voice 13 while the first sentence is still synthesizing.
        send(ws, sid, "session.ready", audio_output=True, role="psyche", voice="13",
             streaming=True)
        assert wait_until(lambda: logical.voice == "13", 5)
        gate.set()
        second = wait_for(ws, sid, "reply.text",
                          lambda m: m["turn_id"] == turn_id and m["text"] == S2,
                          collected=collected)
        assert not any(c["text"] == S2 for c in snapshot()), \
            "sentence 2 must not synthesize before sentence 1 finishes"
        release_first.set()
        assert wait_until(lambda: any(c["text"] == S2 for c in snapshot()), 6), \
            "sentence 2 never reached the TTS adapter"
        last_second = wait_for(
            ws, sid, "reply.audio",
            lambda m: (m["turn_id"] == turn_id and m["sentence_id"] == second["sentence_id"]
                       and m.get("is_last")),
            collected=collected)
        assert last_second
        for message in (first, second):
            send(ws, sid, "reply.playback", turn_id=turn_id,
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
        wait_for(ws, sid, "turn.state",
                 lambda m: m.get("turn_id") == turn_id and m["state"] == "ready",
                 collected=collected)

        old_calls = [c for c in snapshot() if c["text"] in (S1, S2)]
        assert [c["voice"] for c in old_calls] == ["B", "B"], \
            f"old turn adapter request voices changed mid-turn: {old_calls}"
        old_audio = [m for m in collected
                     if m["type"] == "reply.audio" and m["turn_id"] == turn_id]
        assert old_audio, "old turn produced no audio frames"
        assert all(m.get("voice_id") == "B" for m in old_audio), \
            f"old turn frame labels: {[(m['sentence_id'], m.get('voice_id')) for m in old_audio]}"

        # The next turn uses the newly selected voice everywhere.
        collected2 = []
        send(ws, sid, "input.text", input_id=f"u2-{run}", text="第二轮")
        state2 = wait_for(ws, sid, "turn.state",
                          lambda m: m.get("input_id") == f"u2-{run}", collected=collected2)
        turn2 = state2["turn_id"]
        third = wait_for(ws, sid, "reply.text",
                         lambda m: m["turn_id"] == turn2 and m["text"] == S3,
                         collected=collected2)
        wait_for(ws, sid, "reply.audio",
                 lambda m: (m["turn_id"] == turn2 and m["sentence_id"] == third["sentence_id"]
                            and m.get("is_last")),
                 collected=collected2)
        send(ws, sid, "reply.playback", turn_id=turn2,
             sentence_id=third["sentence_id"], state="shown", t_ms=10)
        wait_for(ws, sid, "turn.state",
                 lambda m: m.get("turn_id") == turn2 and m["state"] == "ready",
                 collected=collected2)
        new_calls = [c for c in snapshot() if c["text"] == S3]
        assert [c["voice"] for c in new_calls] == ["13"], \
            f"new turn adapter request voice: {new_calls}"
        new_audio = [m for m in collected2
                     if m["type"] == "reply.audio" and m["turn_id"] == turn2]
        assert new_audio and all(m.get("voice_id") == "13" for m in new_audio), \
            f"new turn frame labels: {new_audio}"
