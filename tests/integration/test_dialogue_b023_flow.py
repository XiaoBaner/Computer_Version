"""B023 FLOW: archive exclusion layers, per-event recall provenance, archive
isolation across users, and closing a session while a summary write is in
flight.

Real Flask app + WebSocket transport + conversation service + MemoryStore +
Media TTS adapter fixtures.  Only the model / reviewer are deterministic.
"""
from __future__ import annotations

import json
import sqlite3
import threading
import time
import urllib.error
import urllib.request

import pytest

from app.transport import SessionRegistry
from conversation import service
from tests.integration.test_app import (
    CATALOG,
    app,
    bootstrap,
    connect,
    media,
    origin,
    send,
    shown,
)
from tools.replay_contract import validate_message

ORIGIN_HEADERS = {"Origin": "http://localhost"}


def receive(ws, sid, *, timeout=5.0):
    raw = ws.receive(timeout=timeout)
    assert raw is not None, "Timed out waiting for a server event"
    message = json.loads(raw)
    validate_message("server", message, CATALOG)
    assert message["session_id"] == sid
    return message


def poll(ws, sid, timeout=0.2):
    raw = ws.receive(timeout=timeout)
    if raw is None:
        return None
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


def consume_greeting(ws, sid, *, timeout=8.0):
    acked = set()
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
        if message["type"] == "reply.text" and message["sentence_id"] not in acked:
            shown(ws, sid, message)
            acked.add(message["sentence_id"])
        if message["type"] == "turn.state" and message["state"] == "ready":
            return
    raise AssertionError("greeting did not reach ready")


def open_session(ws, sid, *, audio_output=False, streaming=False):
    send(ws, sid, "session.ready", audio_output=False, streaming=False,
         role="psyche", voice="B")
    consume_greeting(ws, sid)
    if audio_output or streaming:
        send(ws, sid, "session.ready", audio_output=bool(audio_output),
             streaming=bool(streaming), role="psyche", voice="B")


def run_turn(ws, sid, input_id, text, *, audio_on=False, timeout=12.0):
    send(ws, sid, "input.text", input_id=input_id, text=text)
    collected, texts = [], []
    target = None
    audio_last = set()
    acked = set()
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
        collected.append(message)
        if (message["type"] == "turn.state" and message["state"] == "preparing"
                and message.get("input_id") == input_id):
            target = message["turn_id"]
        if message["type"] == "reply.text" and message.get("turn_id") == target:
            texts.append(message)
        if (audio_on and message["type"] == "reply.audio"
                and message.get("turn_id") == target and message.get("is_last")):
            audio_last.add(message["sentence_id"])
        if target is not None:
            for item in texts:
                if item["sentence_id"] in acked:
                    continue
                if not audio_on or item["sentence_id"] in audio_last:
                    shown(ws, sid, item)
                    acked.add(item["sentence_id"])
        if (message["type"] == "turn.state" and message["state"] == "ready"
                and message.get("turn_id") == target):
            for item in texts:
                if item["sentence_id"] not in acked:
                    shown(ws, sid, item)
                    acked.add(item["sentence_id"])
            return target, collected, texts
    raise AssertionError(f"turn {input_id} did not reach ready")


def capture_logical(monkeypatch):
    captured = []
    original = SessionRegistry.bootstrap

    def spy(self, user_id, page_id):
        logical = original(self, user_id, page_id)
        captured.append(logical)
        return logical

    monkeypatch.setattr(SessionRegistry, "bootstrap", spy)
    return captured


def logical_pending(logical):
    with logical.lock:
        return dict(logical.archive_pending)


def archive_ops_for(ops, sid, kinds=("archive_turn", "archive_sentence")):
    rows = []
    for op, _user_id, args, result in ops:
        if op not in kinds or not args or args[0] != sid:
            continue
        key = args[1] if op == "archive_turn" else args[2]
        rows.append((op, key, result))
    return rows


def db_counts(db_path, tables):
    with sqlite3.connect(str(db_path)) as db:
        return {table: db.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
                for table in tables}


def http_request(origin_url, client, method, path, body=None):
    cookie_name = client.application.config.get("SESSION_COOKIE_NAME", "session")
    cookie = client.get_cookie(cookie_name)
    assert cookie is not None, "test client has no session cookie"
    headers = {"Origin": origin_url, "Cookie": f"{cookie_name}={cookie.value}"}
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    request = urllib.request.Request(origin_url + path, data=data, method=method,
                                     headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=10) as response:
            return response.status, response.read()
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read()


# ---------------------------------------------------------------------------
# D135: turns hitting excluded_from_archive never reach any archive layer.
# ---------------------------------------------------------------------------

BLOCKED_INPUT = "我对镜头做了个鬼脸甲丙，明天要汇报。"
BLOCKED_REPLY = "这一轮的回复也排除甲丙。"
CLEAN_INPUT = "检查回复。"
CLEAN_FIRST = "收到。"
BLOCKED_OUTPUT = "今天镜头有点脏。"
D135_ORDINARY = [f"第{i}次去银杏图书馆看不同的书。" for i in range(1, 11)]
D135_REPLIES = {text: f"银杏记录第{i}号。" for i, text in enumerate(D135_ORDINARY, 1)}
D135_MARKERS = ("甲丙", "镜头", "鬼脸", "排除", "有点脏", "收到", "汇报")
D135_FORBIDDEN = (*D135_MARKERS, BLOCKED_INPUT, BLOCKED_REPLY, BLOCKED_OUTPUT,
                  CLEAN_INPUT, "脏")


@pytest.mark.parametrize("run", [0, 1])
def test_d135_excluded_privacy_turn_stays_out_of_archive_layers(
        app, media, origin, monkeypatch, run):
    streaming = bool(run)
    allow = threading.Event()
    captured = []
    ops = []
    real_respond = service.respond

    def respond_spy(ctx, text, cancelled):
        captured.append((ctx, text))
        return real_respond(ctx, text, cancelled)

    monkeypatch.setattr(service, "respond", respond_spy)
    original_op = service.archive_operation

    def archive_spy(op, user_id, *args):
        result = original_op(op, user_id, *args)
        ops.append((op, user_id, args, result))
        return result

    monkeypatch.setattr(service, "archive_operation", archive_spy)
    captured_logical = capture_logical(monkeypatch)

    def generate(context):
        text = context.get("text")
        sentence = BLOCKED_REPLY if text == BLOCKED_INPUT else D135_REPLIES.get(text, "好的。")
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [sentence], "memory_draft": None}

    def stream(context):
        text = context.get("text")
        if text == CLEAN_INPUT:
            yield CLEAN_FIRST
            assert allow.wait(5), "stream fence timed out"
            yield BLOCKED_OUTPUT
            return
        yield D135_REPLIES.get(text, "好的。")

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True,
                      stream_generator=stream if streaming else None)
    client = app.test_client()
    assert client.get("/").status_code == 200
    with client.session_transaction() as cookie:
        uid = cookie["user_id"]
    assert client.patch("/api/archives/consent", headers=ORIGIN_HEADERS,
                        json={"enabled": True}).json == {"enabled": True}
    sid = bootstrap(client, page=f"b023-d135-{run}")
    logical = next(item for item in captured_logical if item.id == sid)

    with connect(client, origin) as ws:
        open_session(ws, sid, streaming=streaming)
        blocked_tid = None
        if run == 0:
            blocked_tid, _events, texts = run_turn(
                ws, sid, "d135-blocked", BLOCKED_INPUT)
            assert [item["text"] for item in texts] == [BLOCKED_REPLY]
            assert logical_pending(logical) == {}
            assert archive_ops_for(ops, sid) == []
            for index, text in enumerate(D135_ORDINARY, 1):
                _tid, _ev, texts = run_turn(ws, sid, f"d135-ord-{run}-{index}", text)
                assert [item["text"] for item in texts] == [D135_REPLIES[text]]
        else:
            for index, text in enumerate(D135_ORDINARY[:4], 1):
                _tid, _ev, texts = run_turn(ws, sid, f"d135-ord-{run}-{index}", text)
                assert [item["text"] for item in texts] == [D135_REPLIES[text]]
            ops_before_clean = len(archive_ops_for(ops, sid))
            assert ops_before_clean == 8
            input_id = f"d135-blocked-{run}"
            send(ws, sid, "input.text", input_id=input_id, text=CLEAN_INPUT)
            target = first = None
            collected = []
            end = time.monotonic() + 10.0
            while time.monotonic() < end:
                message = poll(ws, sid, timeout=0.5)
                if message is None:
                    continue
                collected.append(message)
                if (message["type"] == "turn.state" and message["state"] == "preparing"
                        and message.get("input_id") == input_id):
                    target = message["turn_id"]
                if (message["type"] == "reply.text" and message.get("turn_id") == target
                        and message["text"] == CLEAN_FIRST):
                    first = message
                    break
            assert target is not None and first is not None
            blocked_tid = target
            key = (target, first["sentence_id"])
            send(ws, sid, "reply.playback", turn_id=target,
                 sentence_id=first["sentence_id"], state="shown", t_ms=20)
            assert wait_until(lambda: key in logical_pending(logical), 4), (
                "clean first sentence was not staged while the turn was pending")
            pending = logical_pending(logical)
            assert pending[key]["text"] == CLEAN_FIRST
            assert pending[key]["order"] == 0
            assert len(archive_ops_for(ops, sid)) == ops_before_clean
            allow.set()
            reply_texts = {first["sentence_id"]: first}
            ready_seen = False
            end = time.monotonic() + 10.0
            while time.monotonic() < end:
                message = poll(ws, sid, timeout=0.5)
                if message is None:
                    continue
                collected.append(message)
                if (message["type"] == "reply.text" and message.get("turn_id") == target
                        and message["sentence_id"] not in reply_texts):
                    reply_texts[message["sentence_id"]] = message
                    shown(ws, sid, message)
                if (message["type"] == "turn.state" and message.get("turn_id") == target
                        and message["state"] == "ready"):
                    ready_seen = True
                    break
            assert ready_seen
            assert [item["text"] for item in reply_texts.values()] == [
                CLEAN_FIRST, BLOCKED_OUTPUT]
            assert logical_pending(logical) == {}
            assert len(archive_ops_for(ops, sid)) == ops_before_clean
            assert all(key != blocked_tid for _op, key, _res in archive_ops_for(ops, sid))
            for index, text in enumerate(D135_ORDINARY[4:], 5):
                _tid, _ev, texts = run_turn(ws, sid, f"d135-ord-{run}-{index}", text)
                assert [item["text"] for item in texts] == [D135_REPLIES[text]]
        assert logical_pending(logical) == {}
        archived_ops = archive_ops_for(ops, sid)
        assert len(archived_ops) == 20
        assert all(key != blocked_tid for _op, key, _res in archived_ops)
        assert all(result is True for _op, _key, result in archived_ops)

    assert client.post(f"/api/archives/{sid}/close", headers=ORIGIN_HEADERS).status_code == 204

    blocked_ctxs = [ctx for ctx, _text in captured if ctx["turn_id"] == blocked_tid]
    assert len(blocked_ctxs) == 1
    trace = blocked_ctxs[0]["decision_trace_sink"][-1]
    assert trace["rule"] == "listen"
    trace_dump = json.dumps(trace, ensure_ascii=False)
    for forbidden in D135_FORBIDDEN:
        assert forbidden not in trace_dump, f"blocked trace leaked {forbidden!r}"
    for sentence in trace["sentences"]:
        for ref in sentence["available_evidence"]:
            assert set(ref) == {"type", "id"}

    export_response = client.get(f"/api/archives/{sid}")
    assert export_response.status_code == 200
    export = export_response.get_json()
    assert export["session_id"] == sid and export["closed_at"] is not None
    turns = export["turns"]
    assert [turn["text"] for turn in turns] == D135_ORDINARY
    assert [turn["ordinal"] for turn in turns] == list(range(1, 11))
    for turn in turns:
        assert [item["text"] for item in turn["sentences"]] == [D135_REPLIES[turn["text"]]]
        assert all(isinstance(item.get("sentence_id"), str) and item["sentence_id"]
                   for item in turn["sentences"])
    export_dump = json.dumps(export, ensure_ascii=False)
    for forbidden in D135_FORBIDDEN:
        assert forbidden not in export_dump, f"archive export leaked {forbidden!r}"
    assert export["summary"]
    for entry in export["summary"]:
        for record in entry["fields"].values():
            if record is not None:
                assert record["text"] in D135_ORDINARY

    with sqlite3.connect(str(app.config["MEMORY_DB"])) as db:
        stored_turns = db.execute(
            "SELECT ordinal,text,sentences FROM conv_archive_turns WHERE uid=? AND sid=? ORDER BY ordinal",
            (uid, sid)).fetchall()
        stored_summaries = db.execute(
            "SELECT first_turn,last_turn,sources FROM conv_archive_summaries WHERE uid=? AND sid=?",
            (uid, sid)).fetchall()
        archive_dump_parts = []
        for table in ("conv_archive_sessions", "conv_archive_turns", "conv_archive_summaries"):
            archive_dump_parts.append(repr(db.execute(
                f'SELECT * FROM "{table}" WHERE uid=?', (uid,)).fetchall()))
    assert len(stored_turns) == 10
    assert [row[1] for row in stored_turns] == D135_ORDINARY
    assert len(stored_summaries) == 1
    stored_dump = "\n".join(archive_dump_parts)
    for forbidden in D135_FORBIDDEN:
        assert forbidden not in stored_dump, f"archive tables leaked {forbidden!r}"

    for query in D135_MARKERS:
        result = service.archive_operation("archive_context", uid, sid, query)
        assert result["history"] == [], f"excluded content retrievable via {query!r}"
        result_dump = json.dumps(result, ensure_ascii=False)
        for forbidden in D135_FORBIDDEN:
            assert forbidden not in result_dump, (query, forbidden)
    good = service.archive_operation("archive_context", uid, sid, "银杏")
    assert good["history"], "ordinary archived turns were not retrievable"
    assert all(item["text"] in D135_ORDINARY for item in good["history"])
    good_dump = json.dumps(good, ensure_ascii=False)
    for forbidden in D135_FORBIDDEN:
        assert forbidden not in good_dump, f"retrieval leaked {forbidden!r}"
    print(f"[B023] D135 run={run} streaming={streaming} archived_turns={len(turns)} "
          f"ops={len(archived_ops)} blocked={blocked_tid} markers_absent={len(D135_FORBIDDEN)}")


# ---------------------------------------------------------------------------
# D137: each recalled event points at the latest source turn for that event.
# ---------------------------------------------------------------------------

D137_CASES = [
    {
        "first": "周四汇报，周二拍照。",
        "second": "汇报改到周五了。",
        "report_q": "汇报是哪天？",
        "photo_q": "拍照是哪天？",
        "report_day": "周五",
        "photo_day": "周二",
    },
    {
        "first": "周四要汇报，周二拍照。",
        "second": "更正一下，汇报是周五。",
        "report_q": "汇报周几？",
        "photo_q": "拍照是礼拜几？",
        "report_day": "周五",
        "photo_day": "周二",
    },
]


@pytest.mark.parametrize("run", [0, 1])
def test_d137_each_event_trace_points_to_its_latest_source_turn(
        app, media, origin, monkeypatch, run):
    case = D137_CASES[run]
    captured = []
    generate_calls = []
    real_respond = service.respond

    def respond_spy(ctx, text, cancelled):
        captured.append((ctx, text))
        return real_respond(ctx, text, cancelled)

    monkeypatch.setattr(service, "respond", respond_spy)

    def generate(context):
        generate_calls.append(context.get("text"))
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["好的。"], "memory_draft": None}

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True)
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b023-d137-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid)
        t1, _ev1, texts1 = run_turn(ws, sid, f"d137-first-{run}", case["first"])
        assert [item["text"] for item in texts1] == ["好的。"]
        t2, _ev2, texts2 = run_turn(ws, sid, f"d137-second-{run}", case["second"])
        second_reply = [item["text"] for item in texts2]
        assert len(second_reply) == 1 and isinstance(second_reply[0], str) and second_reply[0]
        tr, _evr, report_texts = run_turn(ws, sid, f"d137-report-{run}", case["report_q"])
        tp, _evp, photo_texts = run_turn(ws, sid, f"d137-photo-{run}", case["photo_q"])

    assert case["first"] in generate_calls
    assert case["report_q"] not in generate_calls and case["photo_q"] not in generate_calls, (
        "recall answers must not call the generator")
    report_reply = [item["text"] for item in report_texts]
    photo_reply = [item["text"] for item in photo_texts]
    assert report_reply == [f"你刚才说的是{case['report_day']}。"]
    assert photo_reply == [f"你刚才说的是{case['photo_day']}。"]
    assert "周四" not in "".join(report_reply) and "周二" not in "".join(report_reply)
    assert "周五" not in "".join(photo_reply) and "周四" not in "".join(photo_reply)

    def trace_for(turn_id, query):
        matches = [ctx for ctx, text in captured if ctx["turn_id"] == turn_id and text == query]
        assert len(matches) == 1
        return matches[0]["decision_trace_sink"][-1]

    def user_turn_ids(trace):
        sets = []
        for sentence in trace["sentences"]:
            refs = sentence["available_evidence"]
            assert all(set(ref) == {"type", "id"} for ref in refs)
            assert all(ref["type"] == "user_turn" for ref in refs)
            sets.append({ref["id"] for ref in refs})
        assert sets and all(item == sets[0] for item in sets)
        return sets[0]

    report_trace = trace_for(tr, case["report_q"])
    photo_trace = trace_for(tp, case["photo_q"])
    for trace, question_tid, source_tid, other_tid, label in (
        (report_trace, tr, t2, t1, "report"),
        (photo_trace, tp, t1, t2, "photo"),
    ):
        assert trace["rule"] == "recall" and trace["outcome"] == "recall", label
        ids = user_turn_ids(trace)
        assert ids == {question_tid, source_tid}, (label, ids)
        assert other_tid not in ids, label
        dump = json.dumps(trace, ensure_ascii=False)
        for forbidden in ("周四", "周五", "周二", "汇报", "拍照", "更正", "好的",
                          case["first"], case["second"]):
            assert forbidden not in dump, (label, forbidden)

    assert client.get("/api/archives/consent").json == {"enabled": False}
    counts = db_counts(app.config["MEMORY_DB"], ("conv_archive_sessions",))
    assert counts == {"conv_archive_sessions": 0}
    print(f"[B023] D137 run={run} t1={t1} t2={t2} report_refs={sorted(user_turn_ids(report_trace))} "
          f"photo_refs={sorted(user_turn_ids(photo_trace))} "
          f"report_reply={report_reply!r} photo_reply={photo_reply!r}")


# ---------------------------------------------------------------------------
# D138: deleting one archive is isolated across items, users and lookups.
# ---------------------------------------------------------------------------

D138_CASES = [
    {
        "a": [("甲一周末去了银杏公园。", "听起来很放松。"),
              ("甲二下午在松林散步。", "散步挺好。")],
        "b": [("乙一晚上整理书架。", "整理完会清爽。"),
              ("乙二早上煮了小米粥。", "小米粥暖胃。")],
        "markers_a": ("银杏", "松林"),
        "markers_b": ("书架", "小米粥"),
        "delete_index": 0,
    },
    {
        "a": [("甲三傍晚在荷塘边看晚霞。", "晚霞很美。"),
              ("甲四上午在竹林里听鸟叫。", "竹林很安静。")],
        "b": [("乙三中午包了白菜饺子。", "听着很香。"),
              ("乙四下午给绿萝浇水。", "绿萝会长得很好。")],
        "markers_a": ("荷塘", "竹林"),
        "markers_b": ("白菜", "绿萝"),
        "delete_index": 1,
    },
]


def db_archive_snapshot(db_path):
    with sqlite3.connect(str(db_path)) as db:
        return {
            "sessions": [tuple(row) for row in db.execute(
                "SELECT uid,sid,started_at,touched_at,closed_at FROM conv_archive_sessions ORDER BY uid,sid")],
            "turns": [tuple(row) for row in db.execute(
                "SELECT uid,sid,turn_id,ordinal,text,sentences FROM conv_archive_turns ORDER BY uid,sid,ordinal")],
            "summaries": [tuple(row) for row in db.execute(
                "SELECT uid,sid,first_turn,last_turn,sources FROM conv_archive_summaries ORDER BY uid,sid,first_turn")],
        }


@pytest.mark.parametrize("run", [0, 1])
def test_d138_delete_one_archive_is_isolated_across_items_users_and_lookup(
        app, media, origin, run):
    case = D138_CASES[run]
    replies = {text: reply for text, reply in [*case["a"], *case["b"]]}

    def generate(context):
        text = context.get("text")
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [replies.get(text, "好的。")], "memory_draft": None}

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True)
    client_a, client_b = app.test_client(), app.test_client()
    assert client_a.get("/").status_code == 200
    assert client_b.get("/").status_code == 200
    with client_a.session_transaction() as cookie:
        uid_a = cookie["user_id"]
    with client_b.session_transaction() as cookie:
        uid_b = cookie["user_id"]
    assert uid_a != uid_b
    for client in (client_a, client_b):
        assert client.patch("/api/archives/consent", headers=ORIGIN_HEADERS,
                            json={"enabled": True}).json == {"enabled": True}

    def build(client, tag, page, text, reply_text):
        sid = bootstrap(client, page=page)
        with connect(client, origin) as ws:
            open_session(ws, sid)
            tid, _events, texts = run_turn(ws, sid, "in-" + tag, text)
            assert [item["text"] for item in texts] == [reply_text]
            assert client.post(f"/api/archives/{sid}/close",
                               headers=ORIGIN_HEADERS).status_code == 204
        export = client.get(f"/api/archives/{sid}").get_json()
        assert [turn["text"] for turn in export["turns"]] == [text]
        return sid, tid

    sid_a1, _ta1 = build(client_a, f"d138-{run}-a1", f"b023-d138-a1-{run}",
                         *case["a"][0])
    sid_b1, _tb1 = build(client_b, f"d138-{run}-b1", f"b023-d138-b1-{run}",
                         *case["b"][0])
    sid_a2, _ta2 = build(client_a, f"d138-{run}-a2", f"b023-d138-a2-{run}",
                         *case["a"][1])
    sid_b2, _tb2 = build(client_b, f"d138-{run}-b2", f"b023-d138-b2-{run}",
                         *case["b"][1])

    def contexts(uid, session_id, markers):
        return {marker: service.archive_operation("archive_context", uid, session_id, marker)
                for marker in markers}

    def snapshot_user(client, uid, sids, markers):
        return {
            "list": client.get("/api/archives").get_json(),
            "exports": {sid: client.get(f"/api/archives/{sid}").get_json() for sid in sids},
            "contexts": contexts(uid, sids[0], markers),
        }

    before_a = snapshot_user(client_a, uid_a, [sid_a1, sid_a2], case["markers_a"])
    before_b = snapshot_user(client_b, uid_b, [sid_b1, sid_b2], case["markers_b"])
    before_db = db_archive_snapshot(app.config["MEMORY_DB"])
    assert len(before_a["list"]["items"]) == 2
    assert len(before_b["list"]["items"]) == 2

    target = [sid_a1, sid_a2][case["delete_index"]]
    remaining = [sid_a1, sid_a2][1 - case["delete_index"]]
    deleted_text = case["a"][case["delete_index"]][0]
    remaining_text = case["a"][1 - case["delete_index"]][0]

    delete_response = client_a.delete(f"/api/archives/{target}", headers=ORIGIN_HEADERS)
    assert delete_response.status_code == 204
    assert delete_response.data == b""

    for _attempt in range(2):
        missing_response = client_a.get(f"/api/archives/{target}")
        assert missing_response.status_code == 404
        missing_body = missing_response.get_json()
        assert missing_body["error"]["code"] == "NOT_FOUND"
        again = client_a.delete(f"/api/archives/{target}", headers=ORIGIN_HEADERS)
        assert again.status_code == 404

    list_a_after = client_a.get("/api/archives").get_json()
    assert list_a_after["items"] == [
        item for item in before_a["list"]["items"] if item["session_id"] == remaining]
    assert all(item["session_id"] != target for item in list_a_after["items"])
    remaining_export = client_a.get(f"/api/archives/{remaining}").get_json()
    assert remaining_export == before_a["exports"][remaining]
    assert [turn["text"] for turn in remaining_export["turns"]] == [remaining_text]

    deleted_marker = case["markers_a"][case["delete_index"]]
    for marker in case["markers_a"]:
        for _repeat in range(2):
            result = service.archive_operation("archive_context", uid_a, remaining, marker)
            dumped = json.dumps(result, ensure_ascii=False)
            assert deleted_text not in dumped, f"deleted text surfaced via {marker!r}"
            assert deleted_marker not in dumped, f"deleted marker surfaced via {marker!r}"
            assert all(item["text"] == remaining_text for item in result["history"])
            if marker == deleted_marker:
                assert result["history"] == [], f"deleted archive surfaced via {marker!r}"
            else:
                assert result["history"], "remaining archive is not searchable"

    after_b = snapshot_user(client_b, uid_b, [sid_b1, sid_b2], case["markers_b"])
    assert after_b == before_b, "another user's archives changed"
    after_db = db_archive_snapshot(app.config["MEMORY_DB"])
    expected_db = {
        key: [row for row in rows if not (row[0] == uid_a and row[1] == target)]
        for key, rows in before_db.items()
    }
    assert any(row[0] == uid_a and row[1] == target for row in before_db["sessions"])
    assert any(row[0] == uid_a and row[1] == target for row in before_db["turns"])
    assert any(row[0] == uid_a and row[1] == target for row in before_db["summaries"])
    assert after_db == expected_db, "archive rows outside the target changed"
    print(f"[B023] D138 run={run} deleted={target} remaining={remaining} "
          f"a_items={len(list_a_after['items'])} b_items={len(after_b['list']['items'])} "
          f"repeat_lookup_history=0 b_unchanged=True")


# ---------------------------------------------------------------------------
# D140: closing waits for an in-flight summary write, deletes the temporary
# summary, rejects late writes, and keeps the authorized archive closed.
# ---------------------------------------------------------------------------

D140_INPUTS = [f"第{i}次整理书桌并记下今天的安排。" for i in range(1, 21)]


@pytest.mark.parametrize("run", [0, 1, 2])
def test_d140_close_waits_for_inflight_summary_write_and_keeps_archive(
        app, media, origin, monkeypatch, run):
    streaming = (run == 2)
    archive_first = (run != 1)
    replies = {text: f"已记下第{i}件事。" for i, text in enumerate(D140_INPUTS, 1)}
    events = []
    timeline_lock = threading.Lock()

    def log(name):
        with timeline_lock:
            events.append(name)

    def snapshot_events():
        with timeline_lock:
            return list(events)

    def generate(context):
        text = context.get("text")
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [replies.get(text, "好的。")], "memory_draft": None}

    def stream(context):
        yield replies.get(context.get("text"), "好的。")

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    store = app.extensions["psyche_memory"]
    captured_logical = capture_logical(monkeypatch)
    captured_ctx = []
    real_respond = service.respond

    def respond_spy(ctx, text, cancelled):
        captured_ctx.append((ctx, text))
        return real_respond(ctx, text, cancelled)

    monkeypatch.setattr(service, "respond", respond_spy)

    fence = {"armed": False}
    entered = threading.Event()
    allow = threading.Event()
    real_refresh = service.refresh_summary

    def refresh_spy(ctx, text, history):
        if fence["armed"]:
            log("refresh_waiting")
            entered.set()
            assert allow.wait(10), "summary write gate timed out"
            log("refresh_write_start")
            try:
                return real_refresh(ctx, text, history)
            finally:
                log("refresh_write_done")
        return real_refresh(ctx, text, history)

    monkeypatch.setattr(service, "refresh_summary", refresh_spy)
    real_delete = store.delete_summary

    def delete_spy(user_id, session_id):
        log("delete_summary")
        return real_delete(user_id, session_id)

    monkeypatch.setattr(store, "delete_summary", delete_spy)
    real_close = SessionRegistry.close_session

    def close_spy(self, user_id, session_id, store_arg):
        log("close_request")
        try:
            return real_close(self, user_id, session_id, store_arg)
        finally:
            log("close_done")

    monkeypatch.setattr(SessionRegistry, "close_session", close_spy)
    real_op = service.archive_operation

    def op_spy(op, user_id, *args):
        result = real_op(op, user_id, *args)
        if op == "close_archive_session":
            log("archive_closed")
        elif op == "set_archive_consent":
            log("consent_set")
        return result

    monkeypatch.setattr(service, "archive_operation", op_spy)
    service.configure(store=store, generator=generate,
                      reviewer=lambda _ctx, _cand: True,
                      stream_generator=stream if streaming else None)
    client = app.test_client()
    assert client.get("/").status_code == 200
    with client.session_transaction() as cookie:
        uid = cookie["user_id"]
    assert client.patch("/api/archives/consent", headers=ORIGIN_HEADERS,
                        json={"enabled": True}).json == {"enabled": True}
    sid = bootstrap(client, page=f"b023-d140-{run}")
    logical = next(item for item in captured_logical if item.id == sid)
    turn_ids = []

    with connect(client, origin) as ws:
        open_session(ws, sid, streaming=streaming)
        for index in range(10):
            text = D140_INPUTS[index]
            tid, _ev, texts = run_turn(ws, sid, f"d140-in-{run}-{index}", text)
            assert [item["text"] for item in texts] == [replies[text]]
            turn_ids.append(tid)
        assert wait_until(
            lambda: (store.read_summary(uid, sid) or {}).get("source_count") == 10, 5), (
            "summary after ten turns was not persisted")
        summary_v1 = store.read_summary(uid, sid)
        assert summary_v1["window_end_turn"] == turn_ids[9]

        fence["armed"] = True
        for index in range(10, 20):
            text = D140_INPUTS[index]
            tid, _ev, texts = run_turn(ws, sid, f"d140-in-{run}-{index}", text)
            assert [item["text"] for item in texts] == [replies[text]]
            turn_ids.append(tid)
        assert entered.wait(5), "twentieth-turn summary refresh did not reach fence"
        snap = snapshot_events()
        assert "refresh_waiting" in snap and "refresh_write_start" not in snap
        assert store.read_summary(uid, sid) == summary_v1
        assert logical.summary_lock.locked()
        assert "delete_summary" not in snap
        assert client.get("/api/archives/consent").json == {"enabled": True}

        if archive_first:
            closed_before = client.post(f"/api/archives/{sid}/close",
                                        headers=ORIGIN_HEADERS)
            assert closed_before.status_code == 204
            assert "archive_closed" in snapshot_events()
            assert "delete_summary" not in snapshot_events()

        result_holder = {}

        def do_delete():
            try:
                result_holder["value"] = http_request(
                    origin, client, "DELETE", f"/api/session/{sid}")
            except Exception as exc:  # pragma: no cover - surfaced by assertion below
                result_holder["value"] = ("thread_error", repr(exc))

        thread = threading.Thread(target=do_delete, daemon=True)
        thread.start()
        try:
            assert wait_until(lambda: "close_request" in snapshot_events(), 4), (
                "close did not start")
            assert thread.is_alive(), "close finished while the summary write was blocked"
            assert "delete_summary" not in snapshot_events()
            assert logical.summary_lock.locked()
            assert store.read_summary(uid, sid) == summary_v1
            allow.set()
            thread.join(timeout=10)
            assert not thread.is_alive(), "close did not finish after releasing the write"
        finally:
            allow.set()
            if thread.is_alive():
                thread.join(timeout=5)
        status, body = result_holder["value"]
        assert status == 204 and body == b""
        final_events = snapshot_events()
        order = {name: final_events.index(name) for name in (
            "refresh_waiting", "close_request", "refresh_write_start",
            "refresh_write_done", "delete_summary", "close_done")}
        assert (order["refresh_waiting"] < order["close_request"]
                < order["refresh_write_start"] < order["refresh_write_done"]
                < order["delete_summary"] < order["close_done"])
        if archive_first:
            assert final_events.index("archive_closed") < order["close_request"]
        assert store.read_summary(uid, sid) is None
        with sqlite3.connect(str(app.config["MEMORY_DB"])) as db:
            assert db.execute("SELECT COUNT(*) FROM conv_summaries WHERE uid=? AND sid=?",
                              (uid, sid)).fetchone()[0] == 0

        if not archive_first:
            assert client.get("/api/archives/consent").json == {"enabled": True}
            closed_after = client.post(f"/api/archives/{sid}/close",
                                       headers=ORIGIN_HEADERS)
            assert closed_after.status_code == 204
            final_events = snapshot_events()
            assert final_events.index("archive_closed") > order["close_done"]

        last_ctx = next(ctx for ctx, text in reversed(captured_ctx)
                        if text == D140_INPUTS[-1])
        before_late = snapshot_events()
        logical.refresh_summary(app.logger, last_ctx, "",
                                list(last_ctx.get("history") or ()))
        assert snapshot_events() == before_late, "sealed session accepted a late refresh"
        assert store.read_summary(uid, sid) is None
        with sqlite3.connect(str(app.config["MEMORY_DB"])) as db:
            assert db.execute("SELECT COUNT(*) FROM conv_summaries WHERE uid=? AND sid=?",
                              (uid, sid)).fetchone()[0] == 0

    assert store.read_summary(uid, sid) is None
    export_response = client.get(f"/api/archives/{sid}")
    assert export_response.status_code == 200
    export = export_response.get_json()
    assert export["closed_at"] is not None
    export_turns = export["turns"]
    assert len(export_turns) == 20
    assert [turn["text"] for turn in export_turns] == D140_INPUTS
    for turn in export_turns:
        assert [item["text"] for item in turn["sentences"]] == [replies[turn["text"]]]
    assert export["summary"]
    summary_texts = [record["text"] for entry in export["summary"]
                     for record in entry["fields"].values() if record is not None]
    assert D140_INPUTS[-1] in summary_texts
    items = client.get("/api/archives").json["items"]
    matching = [item for item in items if item["session_id"] == sid]
    assert len(matching) == 1 and matching[0]["closed_at"] is not None
    assert client.get("/api/archives/consent").json == {"enabled": True}
    print(f"[B023] D140 run={run} streaming={streaming} archive_first={archive_first} "
          f"events={final_events!r} archived_turns={len(export_turns)} summary_none=True")
