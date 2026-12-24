"""B013 D007/D008/D010/D011/D012/D013: memory grant, multi-item, replay, failure and drafts.

Real Flask app + WebSocket transport + conversation service + MemoryStore.
Generator/stream/review and Media TTS are deterministic spies; all protocol
messages are validated against contracts/events.v1.json.
"""
from __future__ import annotations

import copy
import json
import sqlite3
import threading
import time
from contextlib import contextmanager

import pytest
from simple_websocket import Client
from werkzeug.serving import make_server

from app import create_app
from app.media import Media
from conversation import service
from conversation.memory import DomainError
from tools.replay_contract import CONTRACTS, validate_message

CATALOG = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))
MULTI_PROMPT = "这句话里有几项不同的设置，请一项一项确认后再保存。"
SAVE_FAILED = "这次没保存成功，可以稍后重试。"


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
def app_server(db_path, *, reply="我在听。", chunks=None, draft=None):
    tts_calls, lock = [], threading.Lock()
    events = {"generate": [], "stream": [], "review": []}

    def snapshot_calls():
        with lock:
            return list(tts_calls)

    def synthesize(text, style, cancelled, speech_rate=1.0, voice=None, extra=""):
        with lock:
            tts_calls.append({"text": text, "style": style,
                              "speech_rate": speech_rate, "voice": voice})
        if cancelled():
            return
        yield (b"\x01\x00" * 80, 16000)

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

    def record(bucket, context):
        with lock:
            events[bucket].append({
                "text": context.get("text"),
                "route": context.get("route"),
                "memories": copy.deepcopy(context.get("memories")),
            })

    def generate(context):
        record("generate", context)
        return {"intent": "listen", "sentences": [reply],
                "voice_style": "gentle", "memory_draft": copy.deepcopy(draft)}

    def stream(context):
        record("stream", context)
        for chunk in chunks or [reply]:
            yield chunk

    def review(context, candidate):
        with lock:
            events["review"].append({
                "text": context.get("text"),
                "route": context.get("route"),
                "sentences": list(candidate.get("sentences") or []),
                "draft": copy.deepcopy(candidate.get("memory_draft")),
            })
        return True

    service.configure(
        store=app.extensions["psyche_memory"], generator=generate,
        reviewer=review, stream_generator=stream if chunks else None,
    )
    try:
        yield app, f"http://127.0.0.1:{server.server_port}", events, snapshot_calls
    finally:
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


def open_session(client, origin, page, snapshot, *, streaming=False):
    assert client.get("/").status_code == 200
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": page})
    assert response.status_code == 200
    sid = response.json["session_id"]
    ws = connect_ws(client, origin)
    send(ws, sid, "session.ready", audio_output=True, role="psyche", voice="B",
         streaming=bool(streaming))
    shown = set()
    deadline = time.time() + 8
    while time.time() < deadline:
        message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
        if message["type"] == "reply.text" and message["sentence_id"] not in shown:
            value = message["text"]
            assert wait_until(
                lambda v=value: any(c["text"] == v for c in snapshot()), 3), (
                f"greeting sentence never reached the adapter: {value}")
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
            shown.add(message["sentence_id"])
        if message["type"] == "turn.state" and message["state"] == "ready":
            break
    else:
        raise AssertionError("greeting did not reach ready")
    assert len(shown) == 2
    return ws, sid


def run_turn(ws, sid, input_id, text, snapshot, timeout=12):
    start = len(snapshot())
    send(ws, sid, "input.text", input_id=input_id, text=text)
    collected, shown, target = [], set(), None
    deadline = time.time() + timeout
    while time.time() < deadline:
        message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
        collected.append(message)
        if message["type"] == "turn.state" and message.get("input_id") == input_id:
            target = message["turn_id"]
        if message["type"] == "reply.text" and message["sentence_id"] not in shown:
            value = message["text"]
            assert wait_until(
                lambda v=value: any(c["text"] == v for c in snapshot()[start:]), 4), (
                f"sentence never reached the adapter: {value}")
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
            shown.add(message["sentence_id"])
        if (target and message["type"] == "turn.state"
                and message["state"] == "ready"
                and message.get("turn_id") == target):
            break
    else:
        raise AssertionError(f"turn did not reach ready: {text}")
    assert target, "turn start state missing"
    return collected


def drain(ws, sid, timeout=0.5):
    out = []
    deadline = time.time() + timeout
    while time.time() < deadline:
        raw = ws.receive(timeout=max(0.02, deadline - time.time()))
        if raw is None:
            break
        message = json.loads(raw)
        validate_message("server", message, CATALOG)
        assert message["session_id"] == sid
        out.append(message)
    return out


def db_rows(db_path):
    out = {}
    connection = sqlite3.connect(db_path)
    connection.row_factory = sqlite3.Row
    try:
        names = {row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        for name in ("conv_sources", "conv_memories", "conv_drafts", "conv_summaries"):
            if name in names:
                out[name] = [dict(row) for row in connection.execute(
                    f"SELECT * FROM {name} ORDER BY rowid")]
            else:
                out[name] = []
    finally:
        connection.close()
    return out


def memories(client):
    response = client.get("/api/memories")
    assert response.status_code == 200
    return response.json["items"]


def no_memory_events(messages):
    return not [m for m in messages if m["type"] in ("memory.saved", "memory.propose")]


def seed_source_and_draft(app, client, *, source_text, draft_text, request_id):
    with client.session_transaction() as cookie:
        user_id = cookie["user_id"]
    ctx = {"user_id": user_id, "session_id": "B013-seed",
           "turn_id": "B013-turn", "input_id": "B013-input"}
    service.record_source(ctx, source_text)
    draft = service.apply_memory(user_id, {
        "op": "propose", "request_id": request_id, "session_id": ctx["session_id"],
        "source_turn_id": ctx["turn_id"], "kind": "preference", "text": draft_text,
    })
    return draft["draft_id"]


def test_d007_direct_save_rejects_changed_punctuation(tmp_path):
    db_path = tmp_path / "b013-d007.sqlite"
    with app_server(db_path) as (app, _origin, _events, _snapshot):
        store = app.extensions["psyche_memory"]
        owner, control = "a" * 32, "b" * 32
        store.record_source(owner, "S1", "R1", "I1", "记住语速慢一点。",
                            save_authorized=True, authorized_text="语速慢一点")
        with pytest.raises(DomainError) as caught:
            store.apply_memory_with_status(owner, {
                "op": "save", "request_id": "d007-save", "session_id": "S1",
                "source_turn_id": "R1", "kind": "preference", "value": "语速慢一点。",
            })
        error = caught.value
        assert error.status == 403 and error.code == "SAVE_NOT_AUTHORIZED"
        assert error.retryable is False
        assert store.list_memories(owner) == []
        db = db_rows(db_path)
        assert db["conv_memories"] == [] and db["conv_drafts"] == []
        assert len(db["conv_sources"]) == 1 and db["conv_sources"][0]["authorized"] == 1

        # Negative control: the exact stored grant is accepted for another user,
        # proving the rejection above is strictly about the changed punctuation.
        store.record_source(control, "S1", "R1", "I1", "记住语速慢一点。",
                            save_authorized=True, authorized_text="语速慢一点")
        record = store.apply_memory(control, {
            "op": "save", "request_id": "d007-save", "session_id": "S1",
            "source_turn_id": "R1", "kind": "preference", "value": "语速慢一点",
        })
        assert record["kind"] == "preference" and record["text"] == "语速慢一点"
        assert record["revision"] == 1
        assert len(store.list_memories(control)) == 1
        assert store.list_memories(owner) == []


@pytest.mark.parametrize("run", range(2))
def test_d008_multi_item_needs_itemized_confirmation_without_writing(run, tmp_path):
    text = ["记住叫我小南，语速慢一点。", "记住叫我小南，语速快一点。"][run]
    streaming = run == 1
    reply = "我在听。"
    db_path = tmp_path / f"b013-d008-{run}.sqlite"
    with app_server(db_path, reply=reply,
                    chunks=["这句话里有几项不同的设置，请一项一项确认后再保存。"]) as (
            app, origin, events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d008-{run}", snapshot,
                               streaming=streaming)
        try:
            seed = run_turn(ws, sid, f"d008-{run}-seed", "记住叫我小舟。", snapshot)
            saved = [m for m in seed if m["type"] == "memory.saved"]
            assert len(saved) == 1, f"run {run}: seed save missing: {seed}"
            before_api = copy.deepcopy(memories(client))
            assert before_api == [{
                "memory_id": saved[0]["memory_id"], "kind": "preference",
                "text": "叫我小舟。", "revision": 1,
            }]
            before_db = db_rows(db_path)
            assert len(before_db["conv_memories"]) == 1

            turn = run_turn(ws, sid, f"d008-{run}-multi", text, snapshot)
            assert no_memory_events(turn), (
                f"run {run}: multi-item directive wrote/proposed: {turn}")
            assert not [m for m in turn if m["type"] == "session.error"]
            spoken = "".join(m["text"] for m in turn if m["type"] == "reply.text")
            assert spoken == MULTI_PROMPT, f"run {run}: prompt was {spoken!r}"
            assert "确认" in spoken and ("一项一项" in spoken or "逐项" in spoken)
            assert not events["generate"] and not events["stream"], (
                f"run {run}: multi-item memory turn must not call the model")
            assert memories(client) == before_api, (
                f"run {run}: multi-item directive changed records")
            after_db = db_rows(db_path)
            assert after_db["conv_sources"] == before_db["conv_sources"]
            assert after_db["conv_memories"] == before_db["conv_memories"]
            assert after_db["conv_drafts"] == []
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(3))
def test_d010_same_input_id_replay_is_not_replied_or_saved_twice(run, tmp_path):
    text = "记住叫我小舟。"
    db_path = tmp_path / f"b013-d010-{run}.sqlite"
    with app_server(db_path, reply="我在听。",
                    chunks=["好，保存或撤回的结果以记忆列表为准。"]) as (
            app, origin, _events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d010-{run}", snapshot)
        try:
            input_id = f"d010-{run}-same"
            first = run_turn(ws, sid, input_id, text, snapshot)
            saved = [m for m in first if m["type"] == "memory.saved"]
            assert len(saved) == 1, f"run {run}: first save: {first}"
            snapshot_api = copy.deepcopy(memories(client))
            assert snapshot_api == [{
                "memory_id": saved[0]["memory_id"], "kind": "preference",
                "text": "叫我小舟。", "revision": 1,
            }]
            first_replies = [m for m in first if m["type"] == "reply.text"]
            assert len(first_replies) == 1
            before_db = db_rows(db_path)
            assert len(before_db["conv_sources"]) == 1
            assert len(before_db["conv_memories"]) == 1
            assert before_db["conv_memories"][0]["revision"] == 1

            send(ws, sid, "input.text", input_id=input_id, text=text)
            echoed = recv(ws, sid, timeout=3)
            assert echoed["type"] == "transcript" and echoed.get("is_final") is True
            assert echoed["input_id"] == input_id and echoed["text"] == text
            trailing = drain(ws, sid, timeout=0.5)
            assert not [m for m in trailing if m["type"] == "reply.text"], (
                f"run {run}: replay produced another reply: {trailing}")
            assert no_memory_events(trailing), (
                f"run {run}: replay produced another memory event: {trailing}")
            assert not [m for m in trailing if m["type"] == "turn.state"], (
                f"run {run}: replay created another turn: {trailing}")
            assert memories(client) == snapshot_api
            after_db = db_rows(db_path)
            assert after_db["conv_sources"] == before_db["conv_sources"]
            assert after_db["conv_memories"] == before_db["conv_memories"]
            assert len(after_db["conv_memories"]) == 1
            assert after_db["conv_memories"][0]["revision"] == 1
            assert after_db["conv_drafts"] == []
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(2))
def test_d011_save_transaction_503_is_retryable_and_never_claims_success(run, tmp_path):
    text = "记住叫我小舟。"
    streaming = run == 1
    db_path = tmp_path / f"b013-d011-{run}.sqlite"
    with app_server(db_path, reply="我在听。",
                    chunks=["好，保存或撤回的结果以记忆列表为准。"]) as (
            app, origin, _events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d011-{run}", snapshot,
                               streaming=streaming)
        try:
            assert memories(client) == []
            connection = sqlite3.connect(db_path)
            connection.execute(
                "CREATE TRIGGER b013_fail_save BEFORE INSERT ON conv_memories "
                "BEGIN SELECT RAISE(ABORT, 'forced save failure'); END")
            connection.commit()
            connection.close()

            turn = run_turn(ws, sid, f"d011-{run}-save", text, snapshot)
            assert no_memory_events(turn), (
                f"run {run}: failed save still announced success: {turn}")
            errors = [m for m in turn if m["type"] == "session.error"]
            assert len(errors) == 1, f"run {run}: expected one error frame: {turn}"
            assert errors[0]["code"] == "MEMORY_UNAVAILABLE"
            assert errors[0]["retryable"] is True
            assert errors[0]["turn_id"]
            spoken = "".join(m["text"] for m in turn if m["type"] == "reply.text")
            assert spoken == SAVE_FAILED, f"run {run}: failure reply was {spoken!r}"
            assert "已经记住" not in spoken and "好，保存" not in spoken
            assert memories(client) == []
            db = db_rows(db_path)
            assert db["conv_memories"] == [] and db["conv_drafts"] == []
            assert len(db["conv_sources"]) == 1
            assert db["conv_sources"][0]["authorized"] == 1
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(2))
def test_d012_short_answers_never_confirm_or_save_pending_draft(run, tmp_path):
    reply = "我在听。"
    streaming = run == 1
    db_path = tmp_path / f"b013-d012-{run}.sqlite"
    with app_server(db_path, reply=reply, chunks=[reply]) as (
            app, origin, events, snapshot):
        client = app.test_client()
        assert client.get("/").status_code == 200
        draft_id = seed_source_and_draft(
            app, client, source_text="把‘叫我小舟’整理成待确认的记忆。",
            draft_text="叫我小舟。", request_id=f"d012-draft-{run}")
        before_db = db_rows(db_path)
        assert len(before_db["conv_drafts"]) == 1
        assert before_db["conv_drafts"][0]["id"] == draft_id
        assert before_db["conv_drafts"][0]["status"] == "pending"
        assert before_db["conv_drafts"][0]["text"] == "叫我小舟。"
        assert before_db["conv_memories"] == []

        ws, sid = open_session(client, origin, f"d012-{run}", snapshot,
                               streaming=streaming)
        try:
            for index, answer in enumerate(("好。", "是的。")):
                turn = run_turn(ws, sid, f"d012-{run}-{index}", answer, snapshot)
                assert no_memory_events(turn), (
                    f"run {run}: short answer {answer} produced memory event: {turn}")
                assert not [m for m in turn if m["type"] == "session.error"]
                spoken = "".join(m["text"] for m in turn if m["type"] == "reply.text")
                assert spoken and "保存" not in spoken
            bucket = "stream" if streaming else "generate"
            calls = events[bucket]
            assert calls and all(call["route"] == "listen" for call in calls), (
                f"run {run}: short answers were not ordinary listen turns: {calls}")
            assert "好。" in [call["text"] for call in calls]
            assert memories(client) == []
            assert client.get("/api/archives/consent").json == {"enabled": False}
            after_db = db_rows(db_path)
            assert after_db["conv_memories"] == []
            assert len(after_db["conv_drafts"]) == 1
            draft = after_db["conv_drafts"][0]
            assert draft["id"] == draft_id and draft["status"] == "pending"
            assert draft["text"] == "叫我小舟。"
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(2))
def test_d013_confirm_accepts_edit_once_and_rejects_later_conflicts(run, tmp_path):
    source_text, initial = [
        ("把‘叫我小舟’整理成待确认的记忆。", "叫我小舟。"),
        ("把‘叫我阿林’整理成待确认的记忆。", "叫我阿林。"),
    ][run]
    target = "叫我小南。"
    db_path = tmp_path / f"b013-d013-{run}.sqlite"
    with app_server(db_path) as (app, _origin, _events, _snapshot):
        client = app.test_client()
        assert client.get("/").status_code == 200
        draft_id = seed_source_and_draft(
            app, client, source_text=source_text, draft_text=initial,
            request_id=f"d013-draft-{run}")
        path = f"/api/memory-drafts/{draft_id}/confirm"
        headers = {"Origin": "http://localhost"}

        first = client.post(path, headers=headers, json={"text": target})
        assert first.status_code == 201, first.get_data(as_text=True)
        created = first.json
        assert created["kind"] == "preference" and created["text"] == target
        assert created["revision"] == 1 and created["memory_id"]

        repeated = client.post(path, headers=headers, json={"text": target})
        assert repeated.status_code == 200, repeated.get_data(as_text=True)
        assert repeated.json == created

        conflict = client.post(path, headers=headers, json={"text": "小北"})
        assert conflict.status_code == 409, conflict.get_data(as_text=True)
        assert conflict.json["error"]["code"] == "CONFLICT"
        retry = client.post(path, headers=headers, json={"text": "小北"})
        assert retry.status_code == 409, retry.get_data(as_text=True)
        assert retry.json["error"]["code"] == "CONFLICT"

        assert memories(client) == [created], f"run {run}: final list drifted"
        db = db_rows(db_path)
        assert len(db["conv_memories"]) == 1
        assert db["conv_memories"][0]["text"] == target
        assert db["conv_memories"][0]["revision"] == 1
        assert len(db["conv_drafts"]) == 1
        assert db["conv_drafts"][0]["status"] == "confirmed"
        assert db["conv_drafts"][0]["confirmed_text"] == target
