"""B005 T026 (disconnect branch): dropping the WebSocket wakes the review
consumer even while the model reader is blocked in a provider that ignores
cancellation.  The logical turn finishes as cancelled and the reader is reaped
once the provider returns."""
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


def wait_for(ws, sid, kind, predicate=lambda message: True, timeout=6):
    end = time.time() + timeout
    while time.time() < end:
        message = recv(ws, sid, timeout=max(0.05, end - time.time()))
        if message["type"] == kind and predicate(message):
            return message
    raise AssertionError(f"timed out waiting for {kind}")


def wait_until(predicate, timeout=1.0, interval=0.01):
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
    media = Media(synthesize=None,
                  voices=({"id": "B", "name": "小红"},), default_voice="B")
    app = create_app({
        "TESTING": True, "SECRET_KEY": "stream-disconnect-test",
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
    try:
        yield app, f"http://127.0.0.1:{server.server_port}", captured
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.extensions["psyche_memory"].close()
        service.configure()


def _handshake_streaming(ws, sid):
    send(ws, sid, "session.ready", audio_output=False, streaming=True)
    replies = []
    while len(replies) < 2:
        message = recv(ws, sid)
        if message["type"] == "reply.text":
            replies.append(message)
    for reply in replies:
        send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
             sentence_id=reply["sentence_id"], state="shown", t_ms=10)
    wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")


def _reader_threads(turn_id):
    return [thread for thread in threading.enumerate()
            if thread.name == f"stream-reader-{turn_id}"]


@pytest.mark.parametrize("run", range(5))
def test_t026_disconnect_wakes_consumer_and_reaps_reader(run, server_env, monkeypatch):
    app, origin, captured = server_env
    monkeypatch.setattr(service, "_STREAM_READER_JOIN_SECONDS", 0.03)
    entered = threading.Event()
    release_reader = threading.Event()

    def stream(_ctx):
        entered.set()
        release_reader.wait(5)
        if False:  # pragma: no cover - generator blocked before any sentence
            yield ""

    service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                      reviewer=lambda _ctx, _cand: True, stream_generator=stream,
                      on_decision=lambda reason: None)
    client = app.test_client()
    assert client.get("/").status_code == 200
    response = client.get("/api/session/bootstrap",
                          headers={"X-Page-ID": f"disconnect-page-{run}"})
    sid = response.json["session_id"]
    logical = captured[-1]
    with connect(client, origin) as ws:
        _handshake_streaming(ws, sid)
        send(ws, sid, "input.text", input_id=f"disconnect-{run}",
             text="今天有点累。")
        waiting = wait_for(ws, sid, "turn.state",
                           lambda m: m.get("input_id") == f"disconnect-{run}")
        turn_id = waiting["turn_id"]
        assert entered.wait(2), "model reader was not started"
        with logical.lock:
            turn = logical.active
            assert turn is not None and turn.id == turn_id
            future = turn.future
            assert future is not None
        # Close the socket while the provider is still blocked and ignoring
        # cancellation.  The consumer is waiting on the empty candidate FIFO.
        ws.close()
        done_before_release = wait_until(future.done, timeout=0.8)
        release_reader.set()
        assert done_before_release, (
            "disconnect/cancel did not wake the consumer blocked in FIFO take()")
        assert wait_until(lambda: not _reader_threads(turn_id), timeout=1.0), (
            "stream reader thread survived disconnect")
    with pytest.raises(service.TurnCancelled):
        future.result(timeout=1.0)
    assert turn.cancelled.is_set()
    summary = turn.stream_summary
    assert summary["reason"] == "cancelled"
    assert summary["complete"] is False
    assert (summary["read"], summary["approved"], summary["sent"]) == (0, 0, 0)
    assert turn.presented == set()
