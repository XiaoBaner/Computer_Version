"""B005 T030 (wire side): the single legal session.ready emitted by the
role-switch flow is accepted by the real server, clears the old voice, turns
speech off and never produces reply.audio or VOICE_NOT_ALLOWED."""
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
REPLY = "我在听，你可以从今天的事情说起。"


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


def wait_until(predicate, timeout=2.0, interval=0.01):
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
def server_env(tmp_path, monkeypatch):
    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        yield (b"\x01\x00" * 240, 16000)

    media = Media(synthesize=synthesize,
                  voices=({"id": "B", "name": "小红"},), default_voice="B")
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
    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    service.configure(store=app.extensions["psyche_memory"],
                      generator=lambda _ctx: {
                          "intent": "listen", "sentences": [REPLY],
                          "voice_style": "gentle", "memory_draft": None,
                      },
                      reviewer=lambda _ctx, _cand: True,
                      stream_generator=None)
    try:
        yield app, f"http://127.0.0.1:{server.server_port}", captured
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.extensions["psyche_memory"].close()
        service.configure()


@pytest.mark.parametrize("speech_on", [True, False])
@pytest.mark.parametrize("run", range(3))
def test_t030_role_switch_single_ready_clears_voice_and_audio(run, speech_on, server_env):
    app, origin, captured = server_env
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = client.get("/api/session/bootstrap",
                     headers={"X-Page-ID": f"role-switch-{speech_on}-{run}"}).json["session_id"]
    logical = captured[-1]
    with connect(client, origin) as ws:
        # Initial role: psyche with only B deployed, speech on/off as tested.
        send(ws, sid, "session.ready", audio_output=speech_on, role="psyche", voice="B")
        greeting = []
        while sum(1 for m in greeting if m["type"] == "reply.text") < 2:
            greeting.append(recv(ws, sid))
        assert not [m for m in greeting if m["type"] == "session.error"]
        for message in [m for m in greeting if m["type"] == "reply.text"]:
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
        wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")

        # The single frame produced by the client's role-switch flow.
        send(ws, sid, "session.ready", audio_output=False, role="lin")
        assert wait_until(lambda: logical.role == "lin" and logical.voice is None)
        debug = {}
        with logical.lock:
            debug["role"] = logical.role
            debug["voice"] = logical.voice
        assert debug == {"role": "lin", "voice": None}

        collected = []
        send(ws, sid, "input.text", input_id=f"switch-{run}-{speech_on}",
             text="今天有点累。")
        state = wait_for(ws, sid, "turn.state",
                         lambda m: m.get("input_id") == f"switch-{run}-{speech_on}",
                         collected=collected)
        turn_id = state["turn_id"]
        reply = wait_for(ws, sid, "reply.text",
                         lambda m: m["turn_id"] == turn_id, collected=collected)
        assert reply["text"] == REPLY
        send(ws, sid, "reply.playback", turn_id=turn_id,
             sentence_id=reply["sentence_id"], state="shown", t_ms=10)
        ready = wait_for(ws, sid, "turn.state",
                         lambda m: m.get("turn_id") == turn_id and m["state"] == "ready",
                         collected=collected)
        assert ready["state"] == "ready"
        errors = [m for m in collected if m["type"] == "session.error"]
        assert errors == [], f"unexpected session.error frames: {errors}"
        audio = [m for m in collected if m["type"] == "reply.audio"
                 and m.get("turn_id") == turn_id]
        assert audio == [], "speech must stay off after switching to a voice-less role"
        assert logical.role == "lin" and logical.voice is None
