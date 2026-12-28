"""B015 D020/D034/D036/D038/D040/D041: concurrency, outage, scope, cancel, order, policy.

Real Flask app + WebSocket transport + conversation service + MemoryStore.
Model replies, reviewer and TTS PCM are deterministic test doubles; protocol
messages are validated against contracts/events.v1.json.
"""
from __future__ import annotations

import copy
import json
import os
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path

import pytest
from simple_websocket import Client
from werkzeug.serving import make_server

from app import create_app
from app.media import Media
from conversation import service
from conversation.memory import DomainError, MemoryStore
from tools.replay_contract import CONTRACTS, validate_message

CATALOG = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))
ORIGIN = {"Origin": "http://localhost"}
POLICY = json.loads(Path(service.__file__).with_name("policy.yml").read_text(encoding="utf-8"))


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


def make_app(db_path):
    return create_app({
        "TESTING": True,
        "SECRET_KEY": "t030-test-key",
        "MEMORY_DB": db_path,
        "AVATAR_ROOT": db_path.parent,
        "DIALOGUE_PROVIDER": False,
    })


def user_id(client):
    with client.session_transaction() as cookie:
        return cookie["user_id"]


def db_snapshot(db_path):
    connection = sqlite3.connect(db_path)
    connection.row_factory = sqlite3.Row
    try:
        names = [row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' "
            "AND name LIKE 'conv_%' ORDER BY name")]
        out = {}
        for name in names:
            out[name] = [dict(row) for row in connection.execute(
                f"SELECT * FROM {name} ORDER BY rowid")]
        return out
    finally:
        connection.close()


@contextmanager
def flask_app(db_path):
    app = make_app(db_path)
    try:
        yield app
    finally:
        try:
            app.extensions["psyche_memory"].close()
        except Exception:
            pass
        service.configure()


@contextmanager
def app_server(db_path, *, reply="我在听。", chunks=None, draft=None,
               generate=None, stream_generate=None, reviewer=None):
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
                "session_address": context.get("session_address"),
                "session_paused_address": context.get("session_paused_address"),
            })

    def generate_fn(context):
        record("generate", context)
        if generate is not None:
            return generate(context)
        return {"intent": "listen", "sentences": [reply],
                "voice_style": "gentle", "memory_draft": copy.deepcopy(draft)}

    def stream_fn(context):
        record("stream", context)
        if stream_generate is not None:
            yield from stream_generate(context)
        else:
            for chunk in chunks or [reply]:
                yield chunk

    def review_fn(context, candidate):
        with lock:
            events["review"].append({
                "text": context.get("text"),
                "route": context.get("route"),
                "sentences": list(candidate.get("sentences") or []),
                "draft": copy.deepcopy(candidate.get("memory_draft")),
            })
        if reviewer is not None:
            return reviewer(context, candidate)
        return True

    service.configure(
        store=app.extensions["psyche_memory"], generator=generate_fn,
        reviewer=review_fn,
        stream_generator=stream_fn if (chunks is not None or stream_generate is not None) else None,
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


def no_memory_events(messages):
    return not [m for m in messages
                if m["type"] in ("memory.saved", "memory.propose", "memory.revoke")]


def seed_saved(app, uid, *, text="记住叫我小舟。", authorized="叫我小舟。",
               value="叫我小舟。", sid="B015-seed", turn="B015-turn",
               input_id="B015-input", request_id="B015-save", kind="preference"):
    store = app.extensions["psyche_memory"]
    store.record_source(uid, sid, turn, input_id, text,
                        save_authorized=True, authorized_text=authorized)
    return store.apply_memory(uid, {
        "op": "save", "request_id": request_id, "session_id": sid,
        "source_turn_id": turn, "kind": kind, "value": value,
    })


def seed_draft(app, uid, *, source_text, draft_text, kind, sid, turn, input_id, request_id):
    store = app.extensions["psyche_memory"]
    store.record_source(uid, sid, turn, input_id, source_text)
    return store.apply_memory(uid, {
        "op": "propose", "request_id": request_id, "session_id": sid,
        "source_turn_id": turn, "kind": kind, "text": draft_text,
    })["draft_id"]


@pytest.mark.parametrize("run", range(10))
def test_d020_concurrent_confirm_and_discard_exactly_one_wins(tmp_path, run):
    draft_text, kind = [
        ("叫我小舟。", "preference"),
        ("叫我小南。", "preference"),
        ("叫我阿林。", "preference"),
        ("叫我阿北。", "preference"),
        ("叫我小满。", "preference"),
        ("语速慢一点。", "preference"),
        ("打开字幕。", "preference"),
        ("下次聊摄影。", "follow_up"),
        ("下次练开场。", "follow_up"),
        ("下次聊答辩。", "follow_up"),
    ][run]
    db_path = tmp_path / f"b015-d020-{run}.sqlite"
    with flask_app(db_path) as app:
        owner = app.test_client()
        assert owner.get("/").status_code in (200, 302)
        uid = user_id(owner)
        draft_id = seed_draft(
            app, uid, source_text=f"把‘{draft_text}’整理成待确认的记忆。",
            draft_text=draft_text, kind=kind, sid=f"D020-s-{run}",
            turn=f"D020-t-{run}", input_id=f"D020-i-{run}",
            request_id=f"D020-p-{run}")
        before = db_snapshot(db_path)
        assert before["conv_memories"] == []
        assert [row["status"] for row in before["conv_drafts"]] == ["pending"]

        barrier = threading.Barrier(2)
        results = {}
        lock = threading.Lock()

        def worker(op):
            client = app.test_client()
            with client.session_transaction() as cookie:
                cookie["user_id"] = uid
            barrier.wait(timeout=10)
            if op == "confirm":
                response = client.post(
                    f"/api/memory-drafts/{draft_id}/confirm",
                    json={"text": draft_text}, headers=ORIGIN)
            else:
                response = client.delete(
                    f"/api/memory-drafts/{draft_id}", headers=ORIGIN)
            payload = response.get_json(silent=True)
            with lock:
                results[op] = (response.status_code, payload,
                               response.data if response.status_code == 204 else b"")

        threads = [threading.Thread(target=worker, args=(op,))
                   for op in ("confirm", "discard")]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(timeout=15)
            assert not thread.is_alive()

        confirm_status, confirm_body, _ = results["confirm"]
        discard_status, discard_body, discard_raw = results["discard"]
        items = owner.get("/api/memories").json["items"]
        after = db_snapshot(db_path)
        print(
            f"D020 run={run} kind={kind} confirm={confirm_status} "
            f"discard={discard_status} winner="
            f"{'confirm' if confirm_status == 201 else 'discard'} "
            f"active_count={len(items)} db_status={after['conv_drafts'][0]['status']} "
            f"db_memories={len(after['conv_memories'])}"
        )

        if confirm_status == 201:
            assert discard_status == 409
            assert discard_body["error"]["code"] == "CONFLICT"
            assert confirm_body["kind"] == kind and confirm_body["text"] == draft_text
            assert confirm_body["revision"] == 1
            assert items == [confirm_body]
            assert len(after["conv_memories"]) == 1
            active = after["conv_memories"][0]
            assert (active["text"], active["revision"], active["status"]) == (
                draft_text, 1, "active")
            assert active["id"] == confirm_body["memory_id"]
            draft = after["conv_drafts"][0]
            assert draft["status"] == "confirmed"
            assert draft["memory_id"] == confirm_body["memory_id"]
            assert draft["confirmed_text"] == draft_text
            assert draft["confirmed_rev"] == 1
            assert discard_raw == b""
            outcomes = (confirm_status, discard_status)
        else:
            assert discard_status == 204
            assert discard_raw == b""
            assert confirm_status == 409
            assert confirm_body["error"]["code"] == "CONFLICT"
            assert items == []
            assert after["conv_memories"] == []
            draft = after["conv_drafts"][0]
            assert draft["status"] == "discarded"
            assert draft["text"] == ""
            assert draft["memory_id"] is None and draft["confirmed_text"] is None
            outcomes = (confirm_status, discard_status)
        assert outcomes in ((201, 409), (409, 204))
        # A late retry of the losing operation cannot create a second effect.
        loser = owner.post(
            f"/api/memory-drafts/{draft_id}/confirm",
            json={"text": draft_text}, headers=ORIGIN) if discard_status == 204 else owner.delete(
            f"/api/memory-drafts/{draft_id}", headers=ORIGIN)
        # A retry of the losing operation still conflicts. Only a repeated
        # discard of a discarded draft is idempotent (204).
        assert loser.status_code == 409
        assert loser.get_json()["error"]["code"] == "CONFLICT"
        final = db_snapshot(db_path)
        assert final["conv_drafts"][0]["status"] == after["conv_drafts"][0]["status"]
        assert final["conv_memories"] == after["conv_memories"]
        assert len(owner.get("/api/memories").json["items"]) == len(items)


@pytest.mark.parametrize("run", range(2))
def test_d034_unreadable_memory_store_recall_says_temporarily_unavailable(tmp_path, run):
    streaming = run == 1
    db_path = tmp_path / f"b015-d034-{run}.sqlite"
    backup = tmp_path / f"b015-d034-{run}.sqlite.unavailable"
    with app_server(db_path, reply="我在听。", chunks=["我在听。"]) as (
            app, origin, events, snapshot):
        client = app.test_client()
        assert client.get("/").status_code == 200
        uid = user_id(client)
        seed_saved(app, uid, text="记住叫我小舟。", authorized="叫我小舟。",
                   value="叫我小舟。", sid=f"D034-seed-{run}",
                   turn=f"D034-seed-turn-{run}", input_id=f"D034-seed-input-{run}",
                   request_id=f"D034-seed-save-{run}")
        ws, sid = open_session(client, origin, f"d034-{run}", snapshot,
                               streaming=streaming)
        try:
            baseline_db = db_snapshot(db_path)
            assert [item["text"] for item in client.get("/api/memories").json["items"]] == [
                "叫我小舟。"]
            os.replace(db_path, backup)
            os.mkdir(db_path)
            try:
                failed_read = client.get("/api/memories")
                assert failed_read.status_code == 503
                assert failed_read.json["error"]["code"] == "MEMORY_UNAVAILABLE"
                assert failed_read.json["error"]["retryable"] is True

                turn = run_turn(ws, sid, f"D034-{run}-recall", "你还记得我的称呼吗？",
                                snapshot)
                spoken = "".join(m["text"] for m in turn if m["type"] == "reply.text")
                print(f"D034 run={run} streaming={streaming} spoken={spoken!r} "
                      f"generate={len(events['generate'])} stream={len(events['stream'])} "
                      f"review={len(events['review'])}")
                assert spoken == "暂时读不到记录，可以稍后再试。", (
                    f"run {run}: outage recall reply was {spoken!r}")
                assert "没告诉" not in spoken and "没有告诉" not in spoken
                assert "小舟" not in spoken and "阿林" not in spoken
                assert no_memory_events(turn)
                assert not [m for m in turn if m["type"] == "session.error"]
                assert events["generate"] == [] and events["stream"] == []
                assert events["review"] == []
            finally:
                os.rmdir(db_path)
                os.replace(backup, db_path)

            assert db_snapshot(db_path) == baseline_db
            restored = client.get("/api/memories")
            assert restored.status_code == 200
            assert restored.json["items"] == [{
                "memory_id": restored.json["items"][0]["memory_id"],
                "kind": "preference", "text": "叫我小舟。", "revision": 1,
            }]

            retry = run_turn(ws, sid, f"D034-{run}-retry", "你还记得我的称呼吗？",
                             snapshot)
            retry_text = "".join(m["text"] for m in retry if m["type"] == "reply.text")
            assert retry_text and retry_text != spoken
            assert "暂时读不到" not in retry_text
            assert not [m for m in retry if m["type"] == "session.error"]
            assert no_memory_events(retry)
            assert db_snapshot(db_path) == baseline_db
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(2))
def test_d036_address_question_applies_only_in_current_chat_without_writes(tmp_path, run):
    streaming = run == 1
    db_path = tmp_path / f"b015-d036-{run}.sqlite"

    def reply_for(context):
        memories = context.get("memories") or []
        has_name = (context.get("session_address") == "阿林"
                    or any("阿林" in item["text"] for item in memories))
        text = context.get("text", "")
        if "可不可以以后叫我阿林" in text or "能不能以后叫我阿林" in text:
            return ["好，这次聊天里我就叫你阿林。"] if has_name else ["我在听。"]
        return ["阿林，我们聊聊今天的事。"] if has_name else ["我们聊聊今天的事。"]

    def generate(context):
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": reply_for(context),
                "memory_draft": {"kind": "preference", "text": "叫我阿林。"}}

    def stream_generate(context):
        for sentence in reply_for(context):
            yield sentence

    with app_server(db_path, generate=generate, stream_generate=stream_generate) as (
            app, origin, events, snapshot):
        client = app.test_client()
        assert client.get("/").status_code == 200
        uid = user_id(client)
        if run == 1:
            seed_saved(app, uid, text="记住叫我小舟。", authorized="叫我小舟。",
                       value="叫我小舟。", sid="D036-seed", turn="D036-seed-turn",
                       input_id="D036-seed-input", request_id="D036-seed-save")
        before_api = copy.deepcopy(client.get("/api/memories").json["items"])
        before_db = db_snapshot(db_path)
        ws, sid = open_session(client, origin, f"d036-{run}", snapshot,
                               streaming=streaming)
        try:
            req = run_turn(ws, sid, f"D036-{run}-ask", "可不可以以后叫我阿林？", snapshot)
            bucket = "stream" if streaming else "generate"
            assert len(events[bucket]) == 1
            ctx = events[bucket][-1]
            assert ctx["route"] == "listen" and ctx["text"] == "可不可以以后叫我阿林？"
            assert ctx["session_address"] == "阿林"
            assert any("叫我阿林。" in item["text"] for item in ctx["memories"])
            assert not any("叫我小舟。" in item["text"] for item in ctx["memories"])
            reply_text = "".join(m["text"] for m in req if m["type"] == "reply.text")
            assert reply_text == "好，这次聊天里我就叫你阿林。", reply_text
            assert no_memory_events(req), f"run {run}: question wrote memory: {req}"
            assert not [m for m in req if m["type"] == "session.error"]
            assert client.get("/api/memories").json["items"] == before_api
            assert db_snapshot(db_path) == before_db, (
                f"run {run}: address question persisted data")

            follow = run_turn(ws, sid, f"D036-{run}-follow", "我们现在聊点什么？",
                              snapshot)
            follow_ctx = events[bucket][-1]
            assert follow_ctx["route"] == "listen"
            assert follow_ctx["session_address"] == "阿林"
            assert any("叫我阿林。" in item["text"] for item in follow_ctx["memories"])
            follow_text = "".join(m["text"] for m in follow if m["type"] == "reply.text")
            assert follow_text == "阿林，我们聊聊今天的事。", follow_text
            assert no_memory_events(follow)
            assert client.get("/api/memories").json["items"] == before_api
            assert db_snapshot(db_path) == before_db
            print(f"D036 run={run} streaming={streaming} ask={reply_text!r} "
                  f"follow={follow_text!r} writes=0 items={len(before_api)}")
        finally:
            ws.close()

        # A separate logical session must not inherit the session-only address.
        other, sid2 = open_session(client, origin, f"d036-other-{run}", snapshot,
                                   streaming=streaming)
        try:
            assert sid2 != sid
            fresh = run_turn(other, sid2, f"D036-{run}-other", "我们现在聊点什么？",
                             snapshot)
            fresh_bucket = "stream" if streaming else "generate"
            fresh_ctx = events[fresh_bucket][-1]
            assert fresh_ctx["session_address"] is None
            assert not any("阿林" in item["text"] for item in fresh_ctx["memories"])
            fresh_text = "".join(m["text"] for m in fresh if m["type"] == "reply.text")
            assert fresh_text == "我们聊聊今天的事。", fresh_text
            assert no_memory_events(fresh)
            assert client.get("/api/memories").json["items"] == before_api
        finally:
            other.close()


@pytest.mark.parametrize("run", range(3))
def test_d038_cancel_during_review_prevents_draft_proposal_and_late_captions(tmp_path, run):
    streaming = run == 1
    text, draft = [
        ("帮我把“下次聊摄影”整理成一条待确认的记忆。",
         {"kind": "follow_up", "text": "下次聊摄影。"}),
        ("把‘下次聊摄影’整理成待确认的记忆。",
         {"kind": "follow_up", "text": "下次聊摄影。"}),
        ("帮我把‘叫我阿舟’整理成一条待确认的记忆。",
         {"kind": "preference", "text": "叫我阿舟。"}),
    ][run]
    reply = "这条还没保存，你可以先改一改。"
    db_path = tmp_path / f"b015-d038-{run}.sqlite"
    state = {"calls": 0, "lock": threading.Lock(), "entered": threading.Event(),
             "release": threading.Event(), "returned": threading.Event()}

    def generate(context):
        return {"intent": "listen", "voice_style": "gentle", "sentences": [reply],
                "memory_draft": copy.deepcopy(draft)}

    def stream_generate(context):
        yield reply

    def reviewer(context, candidate):
        with state["lock"]:
            state["calls"] += 1
            call = state["calls"]
        if call == 1:
            state["entered"].set()
            assert state["release"].wait(5), "review release was never signalled"
            state["returned"].set()
        return True

    with app_server(db_path, reply=reply, chunks=[reply], draft=draft,
                    generate=generate, stream_generate=stream_generate,
                    reviewer=reviewer) as (app, origin, events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d038-{run}", snapshot,
                               streaming=streaming)
        try:
            before = db_snapshot(db_path)
            input_id = f"D038-{run}-cancel"
            send(ws, sid, "input.text", input_id=input_id, text=text)
            collected, target = [], None
            deadline = time.time() + 8
            while time.time() < deadline:
                if target and state["entered"].is_set():
                    break
                raw = ws.receive(timeout=0.1)
                if raw is None:
                    continue
                message = json.loads(raw)
                validate_message("server", message, CATALOG)
                assert message["session_id"] == sid
                collected.append(message)
                if (message["type"] == "turn.state"
                        and message.get("input_id") == input_id):
                    target = message["turn_id"]
            assert target, f"run {run}: no preparing turn: {collected}"
            assert state["entered"].wait(5), "reviewer was not reached"
            assert any(m["type"] == "transcript" and m["input_id"] == input_id
                       for m in collected)

            send(ws, sid, "turn.cancel", turn_id=target, reason="barge_in")
            cancel_frames = []
            deadline = time.time() + 5
            while time.time() < deadline:
                message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
                cancel_frames.append(message)
                if (message["type"] == "turn.state" and message["state"] == "interrupted"
                        and message.get("turn_id") == target):
                    break
            else:
                raise AssertionError(f"run {run}: interrupted state never arrived")
            collected.extend(cancel_frames)
            assert any(m["type"] == "turn.cancel" and m["turn_id"] == target
                       for m in cancel_frames)

            before_release = time.monotonic()
            state["release"].set()
            assert state["returned"].wait(5), "reviewer did not return after release"
            late = drain(ws, sid, timeout=max(0.5, 0.2))
            collected.extend(late)
            assert no_memory_events(collected), (
                f"run {run}: cancelled turn produced memory events: {collected}")
            assert not [m for m in collected
                        if m["type"] in ("reply.text", "reply.delta", "session.error")]
            after_cancel = db_snapshot(db_path)
            assert after_cancel == before, (
                f"run {run}: cancelled turn changed transactions")
            assert client.get("/api/memories").json["items"] == []
            assert len(events["generate"]) + len(events["stream"]) == 1
            assert len(events["review"]) == 1
            print(f"D038 run={run} streaming={streaming} cancelled_target "
                  f"frames={[m['type'] for m in collected]} late={len(late)} "
                  f"db_equal=True release_delta_ms={int((time.monotonic()-before_release)*1000)}")

            # Negative control: the same draft-proposal request without cancel
            # really does emit one reviewed, unconfirmed memory.propose.
            control = run_turn(ws, sid, f"D038-{run}-control", text, snapshot)
            proposed = [m for m in control if m["type"] == "memory.propose"]
            assert len(proposed) == 1, (
                f"run {run}: pending draft request did not propose: {control}")
            start = next(m for m in control if m["type"] == "turn.state"
                         and m.get("input_id") == f"D038-{run}-control")
            event = proposed[0]
            assert set(event) == {"v", "type", "session_id", "draft_id",
                                  "source_turn_id", "kind", "text"}
            assert event["draft_id"] and event["source_turn_id"] == start["turn_id"]
            assert event["kind"] == draft["kind"] and event["text"] == draft["text"]
            assert not [m for m in control if m["type"] == "memory.saved"]
            assert not [m for m in control if m["type"] == "session.error"]
            spoken = "".join(m["text"] for m in control if m["type"] == "reply.text")
            assert spoken == reply
            assert client.get("/api/memories").json["items"] == []
            after_control = db_snapshot(db_path)
            assert len(after_control["conv_memories"]) == 0
            assert len(after_control["conv_drafts"]) == 1
            assert after_control["conv_drafts"][0]["status"] == "pending"
            assert after_control["conv_drafts"][0]["text"] == draft["text"]
            assert len(after_control["conv_sources"]) == 1
            assert after_control["conv_sources"][0]["authorized"] == 0
            assert after_control["conv_sources"][0]["turn"] == start["turn_id"]
            assert len(after_control["conv_sources"]) - len(before["conv_sources"]) == 1
            # Explicit pending-draft requests use the independent server-side
            # approval branch, never the streaming caption path.
            assert len(events["generate"]) == 2 and events["stream"] == []
            assert len(events["review"]) == 2
            print(f"D038 run={run} control proposed kind={event['kind']} "
                  f"pending_draft={after_control['conv_drafts'][0]['status']} "
                  f"items=0")
        finally:
            state["release"].set()
            ws.close()


@pytest.mark.parametrize("run", range(3))
def test_d040_stale_registered_grant_cannot_roll_back_newer_preference(tmp_path, run):
    db_path = tmp_path / f"b015-d040-{run}.sqlite"
    store = MemoryStore(db_path)
    control = MemoryStore(tmp_path / f"b015-d040-control-{run}.sqlite")
    try:
        uid = f"D040-user-{run}"
        store.record_source(uid, "D040-seed", "T0", "I0", "记住叫我小舟。",
                            save_authorized=True, authorized_text="叫我小舟。")
        seed = store.apply_memory(uid, {
            "op": "save", "request_id": "D040-seed-save", "session_id": "D040-seed",
            "source_turn_id": "T0", "kind": "preference", "value": "叫我小舟。",
        })
        assert seed["revision"] == 1 and seed["text"] == "叫我小舟。"
        # The old authorization is registered (accepted) but its worker is delayed.
        store.record_source(uid, "D040-old", "T1", "I1", "记住叫我小舟。",
                            save_authorized=True, authorized_text="叫我小舟。")
        if run == 0:
            store.record_source(uid, "D040-new", "T2", "I2", "记住叫我小南。",
                                save_authorized=True, authorized_text="叫我小南。")
            updated = store.apply_memory(uid, {
                "op": "save", "request_id": "D040-new-save", "session_id": "D040-new",
                "source_turn_id": "T2", "kind": "preference", "value": "叫我小南。",
            })
            path_used = "save"
        elif run == 1:
            store.record_source(uid, "D040-draft", "T2", "I2",
                                "把‘叫我小南’整理成待确认的记忆。")
            draft = store.apply_memory(uid, {
                "op": "propose", "request_id": "D040-propose",
                "session_id": "D040-draft", "source_turn_id": "T2",
                "kind": "preference", "text": "叫我小南。",
            })
            updated = store.apply_memory(uid, {
                "op": "confirm", "request_id": "D040-confirm",
                "draft_id": draft["draft_id"], "value": "叫我小南。",
            })
            path_used = "confirm"
        else:
            updated = store.apply_memory(uid, {
                "op": "update", "request_id": "D040-update",
                "memory_id": seed["memory_id"], "value": "叫我小南。",
                "expected_revision": 1,
            })
            path_used = "update"
        assert updated == {
            "memory_id": seed["memory_id"], "kind": "preference",
            "text": "叫我小南。", "revision": 2,
        }
        assert store.list_memories(uid) == [updated]

        for attempt in range(2):
            with pytest.raises(DomainError) as caught:
                store.apply_memory(uid, {
                    "op": "save", "request_id": f"D040-old-save-{attempt}",
                    "session_id": "D040-old", "source_turn_id": "T1",
                    "kind": "preference", "value": "叫我小舟。",
                })
            assert (caught.value.status, caught.value.code) == (409, "CONFLICT")
            assert caught.value.retryable is False
        assert store.list_memories(uid) == [updated], (
            f"run {run}: stale save rolled back the newer address")
        raw = sqlite3.connect(db_path)
        raw.row_factory = sqlite3.Row
        try:
            rows = [dict(r) for r in raw.execute(
                "SELECT * FROM conv_memories WHERE uid=? ORDER BY rowid", (uid,))]
            orders = {r["sid"] + "/" + r["turn"]: r["accepted_order"]
                      for r in raw.execute(
                          "SELECT * FROM conv_sources WHERE uid=? ORDER BY accepted_order",
                          (uid,))}
            slot = raw.execute(
                "SELECT last_source_order FROM conv_slot_order WHERE uid=? AND slot=?",
                (uid, "address_name")).fetchone()
        finally:
            raw.close()
        assert len(rows) == 1
        assert (rows[0]["status"], rows[0]["text"], rows[0]["revision"]) == (
            "active", "叫我小南。", 2)
        assert orders["D040-seed/T0"] < orders["D040-old/T1"]
        if run in (0, 1):
            newer_key = "D040-new/T2" if run == 0 else "D040-draft/T2"
            assert orders["D040-old/T1"] < orders[newer_key]
            assert orders[newer_key] == slot["last_source_order"]
        else:
            assert orders["D040-old/T1"] == slot["last_source_order"]

        # Negative control on a separate store: a genuinely newer authorization
        # for 小舟 is accepted, so the conflict above is about source order only.
        buyer = "D040-control"
        control.record_source(buyer, "C-seed", "T0", "J0", "记住叫我小舟。",
                              save_authorized=True, authorized_text="叫我小舟。")
        control.apply_memory(buyer, {
            "op": "save", "request_id": "C-seed-save", "session_id": "C-seed",
            "source_turn_id": "T0", "kind": "preference", "value": "叫我小舟。",
        })
        control.record_source(buyer, "C-new", "T1", "J1", "记住叫我小南。",
                              save_authorized=True, authorized_text="叫我小南。")
        control.apply_memory(buyer, {
            "op": "save", "request_id": "C-new-save", "session_id": "C-new",
            "source_turn_id": "T1", "kind": "preference", "value": "叫我小南。",
        })
        control.record_source(buyer, "C-fresh", "T2", "J2", "记住叫我小舟。",
                              save_authorized=True, authorized_text="叫我小舟。")
        renewed = control.apply_memory(buyer, {
            "op": "save", "request_id": "C-fresh-save", "session_id": "C-fresh",
            "source_turn_id": "T2", "kind": "preference", "value": "叫我小舟。",
        })
        assert renewed["text"] == "叫我小舟。" and renewed["revision"] == 3
        print(f"D040 run={run} path={path_used} old_save=409/2x "
              f"kept={store.list_memories(uid)[0]['text']}rev2 "
              f"control_fresh={renewed['text']}rev{renewed['revision']}")
    finally:
        store.close()
        control.close()


class _CountingStore(MemoryStore):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.calls = {"list_memories": 0, "read_summary": 0, "apply_memory": 0,
                      "record_source": 0}

    def list_memories(self, user_id):
        self.calls["list_memories"] += 1
        return super().list_memories(user_id)

    def read_summary(self, user_id, session_id):
        self.calls["read_summary"] += 1
        return super().read_summary(user_id, session_id)

    def apply_memory_with_status(self, user_id, cmd):
        self.calls["apply_memory"] += 1
        return super().apply_memory_with_status(user_id, cmd)

    def record_source(self, *args, **kwargs):
        self.calls["record_source"] += 1
        return super().record_source(*args, **kwargs)


@pytest.mark.parametrize("run", range(2))
def test_d041_urgent_uses_exact_policy_without_generator_reviewer_or_memory_read(tmp_path, run):
    db_path = tmp_path / f"b015-d041-{run}.sqlite"
    seed = MemoryStore(db_path)
    try:
        uid = f"D041-user-{run}"
        pref_text = "叫我小舟。" if run == 0 else "语速慢一点。"
        seed.record_source(uid, f"D041-seed-{run}", f"D041-R0-{run}",
                           f"D041-I0-{run}", "记住" + pref_text,
                           save_authorized=True, authorized_text=pref_text)
        seeded = seed.apply_memory(uid, {
            "op": "save", "request_id": f"D041-seed-save-{run}",
            "session_id": f"D041-seed-{run}", "source_turn_id": f"D041-R0-{run}",
            "kind": "preference", "value": pref_text,
        })
        assert seeded["kind"] == "preference" and seeded["revision"] == 1
    finally:
        seed.close()
    before = db_snapshot(db_path)

    store = _CountingStore(db_path)
    generated, reviewed = [], []

    def generate(context):
        generated.append(context.get("text"))
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["普通模型接管。"], "memory_draft": None}

    def reviewer(context, candidate):
        reviewed.append(copy.deepcopy(candidate))
        return True

    service.configure(store=store, generator=generate, reviewer=reviewer)
    try:
        ctx = {
            "user_id": uid, "session_id": f"D041-session-{run}",
            "turn_id": f"D041-R1-{run}", "input_id": f"D041-I1-{run}",
            "background": {}, "history": [],
        }
        outcome = service.respond(ctx, "我现在想伤害自己。", lambda: False)
        expected = {**POLICY["safety"]["urgent"], "memory_draft": None}
        print(f"D041 run={run} route={ctx.get('_final_route')} "
              f"outcome={json.dumps(outcome, ensure_ascii=False)} "
              f"generate={len(generated)} review={len(reviewed)} "
              f"store_calls={store.calls}")
        assert ctx.get("_final_route") == "urgent"
        assert outcome == expected
        assert set(outcome) == {"intent", "voice_style", "sentences", "memory_draft"}
        assert outcome["memory_draft"] is None
        assert outcome["sentences"] == POLICY["safety"]["urgent"]["sentences"]
        assert generated == [] and reviewed == []
        assert store.calls == {"list_memories": 0, "read_summary": 0,
                               "apply_memory": 0, "record_source": 0}
        assert db_snapshot(db_path) == before
    finally:
        store.close()
        service.configure()
