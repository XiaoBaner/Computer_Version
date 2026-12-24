"""B005 T028/T029: pending archive receipts and their clearance.

Real Flask app + WebSocket transport + MemoryStore.  Only the model stream and
reviewer are deterministic fixtures.  Receipts are the real ``reply.playback``
frames and archives are read through the real HTTP API.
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
ORIGIN_HEADERS = {"Origin": "http://localhost"}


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


def wait_until(predicate, timeout=2.0, interval=0.01):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(interval)
    return bool(predicate())


def _ws_connect(client, origin):
    cookie = client.get_cookie("session")
    return LocalWebSocket.connect(
        origin.replace("http:", "ws:") + "/ws/session",
        headers={"Origin": origin, "Cookie": f"session={cookie.value}"})


def _pending_snapshot(logical):
    with logical.lock:
        return dict(logical.archive_pending)


def _turn_pending(logical, turn_id):
    with logical.lock:
        turn = logical.active
        if turn is None or turn.id != turn_id:
            return None
        return dict(turn.pending)


@pytest.fixture
def server_env(tmp_path, monkeypatch):
    media = Media(synthesize=None,
                  voices=({"id": "B", "name": "小红"},), default_voice="B")
    app = create_app({
        "TESTING": True, "SECRET_KEY": "archive-pending-test",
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
    ops = []
    original_op = service.archive_operation

    def archive_spy(op, user_id, *args):
        result = original_op(op, user_id, *args)
        ops.append((op, user_id, args, result))
        return result

    monkeypatch.setattr(service, "archive_operation", archive_spy)
    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield app, f"http://127.0.0.1:{server.server_port}", captured, ops
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.extensions["psyche_memory"].close()
        service.configure()


def _configure_service(app, streams, fallback_sentence="另一位的记录。"):
    def stream(ctx):
        cfg = streams[ctx["text"]]
        yield cfg["s1"]
        assert cfg["allow"].wait(5), "stream gate timed out"
        yield cfg["s2"]

    def generate(_ctx):
        return {"intent": "listen", "sentences": [fallback_sentence],
                "voice_style": "neutral", "memory_draft": None}

    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True, stream_generator=stream,
                      on_decision=lambda reason: None)


def _set_consent(client, enabled):
    if client.get_cookie("session") is None:
        assert client.get("/").status_code == 200
    response = client.patch("/api/archives/consent", headers=ORIGIN_HEADERS,
                            json={"enabled": enabled})
    assert response.status_code == 200
    assert response.json == {"enabled": enabled}


def _bootstrap(client, page):
    assert client.get("/").status_code == 200
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": page})
    assert response.status_code == 200
    return response.json["session_id"]


def _start_session(client, origin, page, *, streaming=True):
    sid = _bootstrap(client, page)
    ws = _ws_connect(client, origin)
    send(ws, sid, "session.ready", audio_output=False, streaming=streaming)
    replies = []
    while len(replies) < 2:
        message = recv(ws, sid)
        if message["type"] == "reply.text":
            replies.append(message)
    for reply in replies:
        send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
             sentence_id=reply["sentence_id"], state="shown", t_ms=10)
    wait_for(ws, sid, "turn.state", lambda m: m["state"] == "ready")
    return ws, sid


def _begin_turn(ws, sid, input_id, text):
    send(ws, sid, "input.text", input_id=input_id, text=text)
    message = wait_for(ws, sid, "turn.state", lambda m: m.get("input_id") == input_id)
    return message["turn_id"]


def _reply(ws, sid, turn_id, text):
    return wait_for(ws, sid, "reply.text",
                    lambda m: m["turn_id"] == turn_id and m["text"] == text)


def _shown(ws, sid, turn_id, sentence_id):
    send(ws, sid, "reply.playback", turn_id=turn_id,
         sentence_id=sentence_id, state="shown", t_ms=20)


def _archive_turns(client, sid):
    response = client.get(f"/api/archives/{sid}")
    if response.status_code == 404:
        return []
    assert response.status_code == 200
    return response.json["turns"]


def _archive_ops(ops, sid, kinds=("archive_turn", "archive_sentence")):
    # transport calls archive_operation(op, user_id, session_id, *args):
    # archive_turn(..., turn_id, text) / archive_sentence(..., turn_id, sentence_id, text)
    rows = []
    for op, _user_id, args, result in ops:
        if op not in kinds or not args or args[0] != sid:
            continue
        key = args[1] if op == "archive_turn" else args[2]
        rows.append((op, key, result))
    return rows


@pytest.mark.parametrize("run", range(20))
def test_t028_early_receipt_before_final_turn_flushes_in_sentence_order(run, server_env):
    app, origin, captured, ops = server_env
    text = "今天想记两句话。"
    s1, s2 = "第一句先记下来。", "第二句也记下来。"
    allow = threading.Event()
    _configure_service(app, {text: {"s1": s1, "s2": s2, "allow": allow}})
    owner = app.test_client()
    _set_consent(owner, True)
    ws, sid = _start_session(owner, origin, f"t028-{run}")
    logical = next(item for item in captured if item.id == sid)
    try:
        ops.clear()
        turn_id = _begin_turn(ws, sid, f"t028-in-{run}", text)
        first = _reply(ws, sid, turn_id, s1)
        _shown(ws, sid, turn_id, first["sentence_id"])
        assert wait_until(lambda: _turn_pending(logical, turn_id) is not None
                          and first["sentence_id"] not in _turn_pending(logical, turn_id))
        pending = _pending_snapshot(logical)
        assert pending is not None, "logical session has no archive_pending state"
        key = (turn_id, first["sentence_id"])
        assert key in pending
        assert pending[key]["text"] == s1 and pending[key]["order"] == 0
        # No archive row may exist while final eligibility is still unknown.
        assert _archive_ops(ops, sid) == []

        allow.set()
        second = _reply(ws, sid, turn_id, s2)
        _shown(ws, sid, turn_id, second["sentence_id"])
        wait_for(ws, sid, "turn.state",
                 lambda m: m.get("turn_id") == turn_id and m["state"] == "ready")
        # Late replay of s1 must be ignored (turn+sentence idempotent).
        _shown(ws, sid, turn_id, first["sentence_id"])
        time.sleep(0.15)
        assert _pending_snapshot(logical) == {}
        turns = _archive_turns(owner, sid)
        assert len(turns) == 1
        assert turns[0]["turn_id"] == turn_id
        assert turns[0]["sentences"] == [
            {"sentence_id": first["sentence_id"], "text": s1},
            {"sentence_id": second["sentence_id"], "text": s2},
        ]
        archived_ops = _archive_ops(ops, sid)
        assert archived_ops == [
            ("archive_turn", turn_id, True),
            ("archive_sentence", first["sentence_id"], True),
            ("archive_sentence", second["sentence_id"], True),
        ]
    finally:
        allow.set()
        if ws.connected:
            ws.close()


@pytest.mark.parametrize("run", range(5))
def test_t029_revoke_clears_pending_disables_and_keeps_other_user(run, server_env, monkeypatch):
    app, origin, captured, ops = server_env
    text = "今天想记两句话。"
    s1, s2 = "第一句先记下来。", "第二句也记下来。"
    allow = threading.Event()
    _configure_service(app, {text: {"s1": s1, "s2": s2, "allow": allow}})
    monkeypatch.setattr(service, "_STREAM_READER_JOIN_SECONDS", 0.05)
    # Another user's archive must survive this user's revoke.
    outsider = app.test_client()
    _set_consent(outsider, True)
    out_sid = _bootstrap(outsider, f"outsider-{run}")
    out_ws = _ws_connect(outsider, origin)
    try:
        send(out_ws, out_sid, "session.ready", audio_output=False)
        replies = []
        while len(replies) < 2:
            message = recv(out_ws, out_sid)
            if message["type"] == "reply.text":
                replies.append(message)
        for reply in replies:
            _shown(out_ws, out_sid, reply["turn_id"], reply["sentence_id"])
        wait_for(out_ws, out_sid, "turn.state", lambda m: m["state"] == "ready")
        send(out_ws, out_sid, "input.text", input_id=f"out-in-{run}",
             text="今天记一件小事。")
        out_state = wait_for(out_ws, out_sid, "turn.state",
                             lambda m: m.get("input_id") == f"out-in-{run}")
        out_reply = wait_for(out_ws, out_sid, "reply.text",
                             lambda m: m["turn_id"] == out_state["turn_id"])
        _shown(out_ws, out_sid, out_state["turn_id"], out_reply["sentence_id"])
        wait_for(out_ws, out_sid, "turn.state",
                 lambda m: m.get("turn_id") == out_state["turn_id"] and m["state"] == "ready")
        out_before = _archive_turns(outsider, out_sid)
        assert [row["text"] for row in out_before] == ["今天记一件小事。"]
        assert out_before[0]["sentences"] == [{"sentence_id": out_reply["sentence_id"],
                                               "text": out_reply["text"]}]
    finally:
        if out_ws.connected:
            out_ws.close()

    owner = app.test_client()
    _set_consent(owner, True)
    ws, sid = _start_session(owner, origin, f"revoke-{run}")
    logical = next(item for item in captured if item.id == sid)
    try:
        ops.clear()
        turn_id = _begin_turn(ws, sid, f"revoke-in-{run}", text)
        first = _reply(ws, sid, turn_id, s1)
        _shown(ws, sid, turn_id, first["sentence_id"])
        assert wait_until(lambda: first["sentence_id"] not in (_turn_pending(logical, turn_id) or {}))
        pending = _pending_snapshot(logical)
        assert pending is not None and (turn_id, first["sentence_id"]) in pending
        # Revoke while s2 has not finished: pending must be cleared and the
        # live session disabled at once.
        _set_consent(owner, False)
        assert wait_until(lambda: logical.archive_enabled is False
                          and _pending_snapshot(logical) == {})
        allow.set()
        second = _reply(ws, sid, turn_id, s2)
        _shown(ws, sid, turn_id, second["sentence_id"])
        wait_for(ws, sid, "turn.state",
                 lambda m: m.get("turn_id") == turn_id and m["state"] == "ready")
        _shown(ws, sid, turn_id, first["sentence_id"])
        time.sleep(0.15)
        assert _pending_snapshot(logical) == {}
        assert _archive_turns(owner, sid) == []
        assert _archive_ops(ops, sid) == []
        after = _archive_turns(outsider, out_sid)
        assert after == out_before
    finally:
        allow.set()
        if ws.connected:
            ws.close()


@pytest.mark.parametrize("run", range(5))
def test_t029_final_eligibility_rejection_clears_pending_without_rebuild(run, server_env):
    app, origin, captured, ops = server_env
    text = "今天有点累。"
    s1, s2 = "今天确实很辛苦。", "表情的事先放一放。"
    allow = threading.Event()
    _configure_service(app, {text: {"s1": s1, "s2": s2, "allow": allow}})
    owner = app.test_client()
    _set_consent(owner, True)
    ws, sid = _start_session(owner, origin, f"reject-{run}")
    logical = next(item for item in captured if item.id == sid)
    try:
        ops.clear()
        turn_id = _begin_turn(ws, sid, f"reject-in-{run}", text)
        first = _reply(ws, sid, turn_id, s1)
        _shown(ws, sid, turn_id, first["sentence_id"])
        assert wait_until(lambda: first["sentence_id"] not in (_turn_pending(logical, turn_id) or {}))
        pending = _pending_snapshot(logical)
        assert pending is not None and (turn_id, first["sentence_id"]) in pending
        allow.set()
        second = _reply(ws, sid, turn_id, s2)
        # publish_streaming() learned the final reply contains an excluded
        # sentence and cleared the pending entry before/text as s2 was sent.
        assert wait_until(lambda: _pending_snapshot(logical) == {})
        _shown(ws, sid, turn_id, second["sentence_id"])
        wait_for(ws, sid, "turn.state",
                 lambda m: m.get("turn_id") == turn_id and m["state"] == "ready")
        _shown(ws, sid, turn_id, first["sentence_id"])
        time.sleep(0.15)
        assert _pending_snapshot(logical) == {}
        assert _archive_turns(owner, sid) == []
        assert _archive_ops(ops, sid) == []
    finally:
        allow.set()
        if ws.connected:
            ws.close()


@pytest.mark.parametrize("run", range(5))
def test_t029_unauthorized_never_buffers_body_or_archives(run, server_env):
    app, origin, captured, ops = server_env
    text = "今天想记两句话。"
    s1, s2 = "第一句先记下来。", "第二句也记下来。"
    allow = threading.Event()
    _configure_service(app, {text: {"s1": s1, "s2": s2, "allow": allow}})
    owner = app.test_client()
    assert owner.get("/").status_code == 200
    assert owner.get("/api/archives/consent").json == {"enabled": False}
    ws, sid = _start_session(owner, origin, f"unauth-{run}")
    logical = next(item for item in captured if item.id == sid)
    try:
        ops.clear()
        turn_id = _begin_turn(ws, sid, f"unauth-in-{run}", text)
        first = _reply(ws, sid, turn_id, s1)
        _shown(ws, sid, turn_id, first["sentence_id"])
        assert wait_until(lambda: first["sentence_id"] not in (_turn_pending(logical, turn_id) or {}))
        pending = _pending_snapshot(logical)
        assert pending == {}, "unauthorized session buffered archive body"
        allow.set()
        second = _reply(ws, sid, turn_id, s2)
        _shown(ws, sid, turn_id, second["sentence_id"])
        wait_for(ws, sid, "turn.state",
                 lambda m: m.get("turn_id") == turn_id and m["state"] == "ready")
        _shown(ws, sid, turn_id, first["sentence_id"])
        time.sleep(0.15)
        assert _pending_snapshot(logical) == {}
        assert _archive_turns(owner, sid) == []
        assert _archive_ops(ops, sid) == []
    finally:
        allow.set()
        if ws.connected:
            ws.close()


@pytest.mark.parametrize("run", range(5))
def test_t029_archive_exit_clears_only_its_session_pending(run, server_env):
    app, origin, captured, ops = server_env
    text_a, text_b = "今天想记第一边。", "今天想记第二边。"
    s1a, s2a = "第一边的第一句。", "第一边的第二句。"
    s1b, s2b = "第二边的第一句。", "第二边的第二句。"
    allow_a, allow_b = threading.Event(), threading.Event()
    _configure_service(app, {
        text_a: {"s1": s1a, "s2": s2a, "allow": allow_a},
        text_b: {"s1": s1b, "s2": s2b, "allow": allow_b},
    })
    owner = app.test_client()
    _set_consent(owner, True)
    ws_a, sid_a = _start_session(owner, origin, f"exit-{run}-a")
    logical_a = next(item for item in captured if item.id == sid_a)
    ws_b, sid_b = _start_session(owner, origin, f"exit-{run}-b")
    logical_b = next(item for item in captured if item.id == sid_b)
    try:
        ops.clear()
        turn_a = _begin_turn(ws_a, sid_a, f"exit-in-{run}-a", text_a)
        first_a = _reply(ws_a, sid_a, turn_a, s1a)
        _shown(ws_a, sid_a, turn_a, first_a["sentence_id"])
        assert wait_until(lambda: first_a["sentence_id"] not in (_turn_pending(logical_a, turn_a) or {}))
        assert (turn_a, first_a["sentence_id"]) in _pending_snapshot(logical_a)
        turn_b = _begin_turn(ws_b, sid_b, f"exit-in-{run}-b", text_b)
        first_b = _reply(ws_b, sid_b, turn_b, s1b)
        _shown(ws_b, sid_b, turn_b, first_b["sentence_id"])
        assert wait_until(lambda: first_b["sentence_id"] not in (_turn_pending(logical_b, turn_b) or {}))
        assert (turn_b, first_b["sentence_id"]) in _pending_snapshot(logical_b)

        response = owner.post(f"/api/archives/{sid_a}/close", headers=ORIGIN_HEADERS)
        assert response.status_code == 204
        assert wait_until(lambda: logical_a.archive_enabled is False
                          and _pending_snapshot(logical_a) == {})
        # Closing session A must not drop session B's pending receipt.
        assert (turn_b, first_b["sentence_id"]) in _pending_snapshot(logical_b)
        assert logical_b.archive_enabled is True

        allow_a.set()
        second_a = _reply(ws_a, sid_a, turn_a, s2a)
        _shown(ws_a, sid_a, turn_a, second_a["sentence_id"])
        wait_for(ws_a, sid_a, "turn.state",
                 lambda m: m.get("turn_id") == turn_a and m["state"] == "ready")
        _shown(ws_a, sid_a, turn_a, first_a["sentence_id"])
        time.sleep(0.1)
        closed = owner.get(f"/api/archives/{sid_a}")
        assert closed.status_code == 200
        assert closed.json["closed_at"] is not None
        assert closed.json["turns"] == []
        assert _archive_ops(ops, sid_a) == []

        allow_b.set()
        second_b = _reply(ws_b, sid_b, turn_b, s2b)
        _shown(ws_b, sid_b, turn_b, second_b["sentence_id"])
        wait_for(ws_b, sid_b, "turn.state",
                 lambda m: m.get("turn_id") == turn_b and m["state"] == "ready")
        _shown(ws_b, sid_b, turn_b, first_b["sentence_id"])
        time.sleep(0.15)
        assert _pending_snapshot(logical_b) == {}
        turns_b = _archive_turns(owner, sid_b)
        assert len(turns_b) == 1
        assert turns_b[0]["sentences"] == [
            {"sentence_id": first_b["sentence_id"], "text": s1b},
            {"sentence_id": second_b["sentence_id"], "text": s2b},
        ]
        archived_b = _archive_ops(ops, sid_b)
        assert archived_b == [
            ("archive_turn", turn_b, True),
            ("archive_sentence", first_b["sentence_id"], True),
            ("archive_sentence", second_b["sentence_id"], True),
        ]
    finally:
        allow_a.set()
        allow_b.set()
        for ws in (ws_a, ws_b):
            if ws.connected:
                ws.close()
