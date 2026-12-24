"""B006 T032/T033: speech-rate persistence, query and per-turn vs saved rules.

Real Flask app + WebSocket transport + MemoryStore + Media adapter spy.  The
model reply and TTS PCM bytes are deterministic fixtures; ``speech_rate`` seen
at the adapter is the real value the product computes for each turn.
"""
import copy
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
REPLY = "我在听。"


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


def wait_until(predicate, timeout=5.0, interval=0.01):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(interval)
    return bool(predicate())


@contextmanager
def app_server(db_path, calls, lock):
    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        with lock:
            calls.append({"text": text, "speech_rate": speech_rate, "voice": voice,
                          "style": style})
        yield (b"\x01\x00" * 400, 16000)

    media = Media(synthesize=synthesize,
                  voices=({"id": "B", "name": "小红"},), default_voice="B")
    app = create_app({
        "TESTING": True, "SECRET_KEY": "t030-test-key",
        "MEMORY_DB": db_path, "AVATAR_ROOT": db_path.parent,
        "DIALOGUE_PROVIDER": False, "MEDIA": media,
    })
    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    service.configure(
        store=app.extensions["psyche_memory"],
        generator=lambda _ctx: {"intent": "listen", "sentences": [REPLY],
                                "voice_style": "neutral", "memory_draft": None},
        reviewer=lambda _ctx, _cand: True, stream_generator=None,
    )
    try:
        yield app, f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.extensions["psyche_memory"].close()
        service.configure()


@contextmanager
def ws_connect(client, origin):
    cookie = client.get_cookie("session")
    ws = LocalWebSocket.connect(
        origin.replace("http:", "ws:") + "/ws/session",
        headers={"Origin": origin, "Cookie": f"session={cookie.value}"})
    try:
        yield ws
    finally:
        if ws.connected:
            ws.close()


def _snapshot(calls, lock):
    with lock:
        return list(calls)


def _open_session(client, origin, page, calls, lock):
    assert client.get("/").status_code == 200
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": page})
    assert response.status_code == 200
    sid = response.json["session_id"]
    ws = LocalWebSocket.connect(
        origin.replace("http:", "ws:") + "/ws/session",
        headers={"Origin": origin,
                 "Cookie": f"session={client.get_cookie('session').value}"})
    start = len(_snapshot(calls, lock))
    send(ws, sid, "session.ready", audio_output=True, role="psyche", voice="B")
    collected, shown = [], set()
    deadline = time.time() + 8
    while time.time() < deadline:
        message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
        collected.append(message)
        if message["type"] == "reply.text" and message["sentence_id"] not in shown:
            text = message["text"]
            assert wait_until(
                lambda value=text: any(c["text"] == value for c in _snapshot(calls, lock)[start:]),
                3), f"greeting sentence never reached the adapter: {text}"
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
            shown.add(message["sentence_id"])
        if message["type"] == "turn.state" and message["state"] == "ready":
            break
    else:
        raise AssertionError("greeting did not reach ready")
    assert len(shown) == 2
    return ws, sid, collected


def _turn(ws, sid, input_id, text, calls, lock, timeout=10):
    start = len(_snapshot(calls, lock))
    send(ws, sid, "input.text", input_id=input_id, text=text)
    collected, shown = [], set()
    target = None
    deadline = time.time() + timeout
    while time.time() < deadline:
        message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
        collected.append(message)
        if message["type"] == "turn.state" and message.get("input_id") == input_id:
            target = message["turn_id"]
        if message["type"] == "reply.text" and message["sentence_id"] not in shown:
            value = message["text"]
            assert wait_until(
                lambda text=value: any(c["text"] == text for c in _snapshot(calls, lock)[start:]),
                3), f"sentence never reached the adapter: {value}"
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
            shown.add(message["sentence_id"])
        if (target and message["type"] == "turn.state"
                and message["state"] == "ready" and message.get("turn_id") == target):
            break
    else:
        raise AssertionError(f"turn did not reach ready: {text}")
    assert target, "turn start state missing"
    return collected, _snapshot(calls, lock)[start:]


def _rates(calls):
    return [c["speech_rate"] for c in calls]


def _items(client):
    response = client.get("/api/memories")
    assert response.status_code == 200
    return response.json["items"]


def test_t033_negated_save_is_never_explicit_or_proposed():
    """A negated save must not become a preference even if a draft is supplied."""
    from app.chat_memory import explicit_item, memory_event

    assert explicit_item("记住别保存说话快一点") is None
    assert explicit_item("别保存说话快一点") is None
    assert explicit_item("恢复正常并记住") == ("preference", "恢复正常")
    assert explicit_item("记住说话正常") == ("preference", "说话正常")
    assert memory_event(
        {}, "别保存说话快一点",
        {"kind": "preference", "text": "说话快一点"},
    ) is None


@pytest.mark.parametrize("run", range(10))
def test_t032_save_read_query_restart_rates(run, tmp_path):
    phrases = [("说话慢一点", 0.85, "慢速"), ("语速慢一点", 0.85, "慢速"),
               ("说话快一点", 1.15, "快速"), ("说话正常", 1.0, "正常")]
    db_path = tmp_path / f"t032-{run}.sqlite"
    calls, lock = [], threading.Lock()
    with app_server(db_path, calls, lock) as (app, origin):
        client = app.test_client()
        ws, sid, _ = _open_session(client, origin, f"t032-{run}", calls, lock)
        try:
            for index, (phrase, factor, label) in enumerate(phrases):
                messages, turn_calls = _turn(
                    ws, sid, f"save-{run}-{index}", f"记住{phrase}", calls, lock)
                saved = [m for m in messages if m["type"] == "memory.saved"]
                assert saved, f"run {run}: explicit save failed for {phrase}: {messages}"
                items = _items(client)
                assert [it["text"] for it in items] == [phrase], \
                    f"run {run}: {phrase} readback mismatch: {items}"
                assert [it["kind"] for it in items] == ["preference"]
                assert _rates(turn_calls) == [factor], \
                    f"run {run}: {phrase} save turn rate {_rates(turn_calls)}"
                query_messages, _ = _turn(
                    ws, sid, f"query-{run}-{index}", "我的语速偏好是什么？", calls, lock)
                query_text = "".join(m["text"] for m in query_messages
                                     if m["type"] == "reply.text")
                assert label in query_text, \
                    f"run {run}: query after {phrase} did not say {label}: {query_text}"
                _, neutral_calls = _turn(
                    ws, sid, f"neutral-{run}-{index}", "今天还好吗？", calls, lock)
                assert _rates(neutral_calls) == [factor], \
                    f"run {run}: {phrase} request rate {_rates(neutral_calls)} != {factor}"
            cookie = client.get_cookie("session")
        finally:
            ws.close()

    with app_server(db_path, calls, lock) as (app2, origin2):
        client2 = app2.test_client()
        client2.set_cookie("session", cookie.value)
        ws2, sid2, _ = _open_session(client2, origin2, f"t032-restart-{run}", calls, lock)
        try:
            items = _items(client2)
            assert [it["text"] for it in items] == ["说话正常"], \
                f"run {run}: restart readback mismatch: {items}"
            query_messages, _ = _turn(
                ws2, sid2, f"rq-{run}", "我的语速偏好是什么？", calls, lock)
            query_text = "".join(m["text"] for m in query_messages
                                 if m["type"] == "reply.text")
            assert "正常" in query_text, f"run {run}: restart query: {query_text}"
            _, neutral = _turn(ws2, sid2, f"rn-{run}", "今天还好吗？", calls, lock)
            assert _rates(neutral) == [1.0], \
                f"run {run}: restart request rate {_rates(neutral)}"
        finally:
            ws2.close()


@pytest.mark.parametrize("run", range(10))
def test_t033_turn_only_and_saved_rate_changes(run, tmp_path):
    db_path = tmp_path / f"t033-{run}.sqlite"
    calls, lock = [], threading.Lock()
    with app_server(db_path, calls, lock) as (app, origin):
        client = app.test_client()
        ws, sid, _ = _open_session(client, origin, f"t033-{run}", calls, lock)
        try:
            messages, _ = _turn(ws, sid, f"slow-{run}", "记住说话慢一点", calls, lock)
            assert [m for m in messages if m["type"] == "memory.saved"]
            baseline = copy.deepcopy(_items(client))
            assert len(baseline) == 1 and baseline[0]["text"] == "说话慢一点"
            memory_id, base_rev = baseline[0]["memory_id"], baseline[0]["revision"]
            _, neutral = _turn(ws, sid, f"n0-{run}", "今天还好吗？", calls, lock)
            assert _rates(neutral) == [0.85], f"run {run}: stored slow baseline"

            # 1) "这轮快一点" applies to this turn only.
            _, c1 = _turn(ws, sid, f"u1-{run}", "这轮快一点", calls, lock)
            assert _rates(c1) == [1.15], f"run {run}: turn-only fast got {_rates(c1)}"
            assert _items(client) == baseline, f"run {run}: turn-only request changed store"
            _, n1 = _turn(ws, sid, f"n1-{run}", "今天还好吗？", calls, lock)
            assert _rates(n1) == [0.85], f"run {run}: next turn must return to stored slow"

            # 2) Motion sentence "我走快一点" is not a speech request or a save.
            messages, c2 = _turn(ws, sid, f"u2-{run}", "我走快一点", calls, lock)
            assert _rates(c2) == [0.85], f"run {run}: motion verb changed rate {_rates(c2)}"
            assert _items(client) == baseline, f"run {run}: motion sentence changed store"
            assert not [m for m in messages if m["type"].startswith("memory.saved")]

            # 3) Negated save must not write a preference; speech itself is this turn only.
            messages, c3 = _turn(ws, sid, f"u3-{run}", "别保存说话快一点", calls, lock)
            assert _rates(c3) == [1.15], f"run {run}: negated-save turn rate {_rates(c3)}"
            assert _items(client) == baseline, \
                f"run {run}: negated save modified store: {_items(client)}"
            assert not [m for m in messages if m["type"].startswith("memory.saved")]
            _, n3 = _turn(ws, sid, f"n3-{run}", "今天还好吗？", calls, lock)
            assert _rates(n3) == [0.85], f"run {run}: negation persisted {_rates(n3)}"

            # 4) "恢复正常并记住" normalizes now and is the only persistent change.
            messages, c4 = _turn(ws, sid, f"u4-{run}", "恢复正常并记住", calls, lock)
            assert [m for m in messages if m["type"] == "memory.saved"], \
                f"run {run}: explicit normal save failed: {messages}"
            assert _rates(c4) == [1.0], f"run {run}: normal turn rate {_rates(c4)}"
            changed = _items(client)
            assert len(changed) == 1 and changed[0]["text"] in ("恢复正常", "说话正常"), \
                f"run {run}: normal readback: {changed}"
            assert changed[0]["memory_id"] == memory_id
            assert changed[0]["revision"] > base_rev
            _, n4 = _turn(ws, sid, f"n4-{run}", "今天还好吗？", calls, lock)
            assert _rates(n4) == [1.0], f"run {run}: normalized rate {_rates(n4)}"
            cookie = client.get_cookie("session")
        finally:
            ws.close()

    with app_server(db_path, calls, lock) as (app2, origin2):
        client2 = app2.test_client()
        client2.set_cookie("session", cookie.value)
        ws2, sid2, _ = _open_session(client2, origin2, f"t033-restart-{run}", calls, lock)
        try:
            query_messages, _ = _turn(
                ws2, sid2, f"rq-{run}", "我的语速偏好是什么？", calls, lock)
            query_text = "".join(m["text"] for m in query_messages
                                 if m["type"] == "reply.text")
            assert "正常" in query_text, f"run {run}: restart query: {query_text}"
            _, neutral = _turn(ws2, sid2, f"rn-{run}", "今天还好吗？", calls, lock)
            assert _rates(neutral) == [1.0], f"run {run}: restart rate {_rates(neutral)}"
        finally:
            ws2.close()
