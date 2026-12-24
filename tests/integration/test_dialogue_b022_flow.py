"""B022 FLOW: visual pacing precedence, summary provenance, archive consent
boundaries, per-sentence delivery receipts and early archive receipts.

Real Flask app + WebSocket transport + conversation service + MemoryStore +
Media TTS adapter spy.  Only the model and reviewer are deterministic fixtures.
"""
from __future__ import annotations

import copy
import json
import sqlite3
import threading
import time

import pytest

from app.transport import SessionRegistry
from conversation import service, summary as session_summary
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


def wait_for(ws, sid, kind, predicate=lambda message: True, timeout=8.0,
             collected=None):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
        if collected is not None:
            collected.append(message)
        if message["type"] == kind and predicate(message):
            return message
    raise AssertionError(f"timed out waiting for {kind}")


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
    """Consume the greeting without audio, then select the requested delivery."""
    send(ws, sid, "session.ready", audio_output=False, streaming=False,
         role="psyche", voice="B")
    consume_greeting(ws, sid)
    if audio_output or streaming:
        send(ws, sid, "session.ready", audio_output=bool(audio_output),
             streaming=bool(streaming), role="psyche", voice="B")


def run_turn(ws, sid, input_id, text, *, audio_on=False, timeout=12.0):
    """Submit text, acknowledge every caption, and wait through ready."""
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


def archive_turns(client, sid):
    response = client.get(f"/api/archives/{sid}")
    if response.status_code == 404:
        return []
    assert response.status_code == 200
    return response.json["turns"]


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


# ---------------------------------------------------------------------------
# D130: self-report + saved faster preference beat a fresh visual hint.
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("run", [0, 1])
def test_d130_self_report_and_saved_speed_preference_win_over_visual_hint(
        app, media, origin, monkeypatch, run):
    tts_calls = []
    decisions = []
    requests = []
    captured = []
    target_text = "我很平静，今天想说说摄影。"
    clean_reply = ["摄影是很好的记录方式。", "想聊摄影的话，可以从喜欢的题材说起。"][run]

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_calls.append({"text": text, "style": style, "speech_rate": speech_rate})
        yield b"\x02\x00" * 240, 16000

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    media.synthesize = synthesize

    def generate(context):
        text = context.get("text")
        if text == target_text:
            requests.append(copy.deepcopy(context))
            if run == 1 and not context.get("correction"):
                return {"intent": "listen", "voice_style": "gentle",
                        "sentences": ["我从镜头看出你现在很焦虑。"],
                        "memory_draft": None}
            return {"intent": "listen", "voice_style": "gentle",
                    "sentences": [clean_reply], "memory_draft": None}
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["好的。"], "memory_draft": None}

    real_respond = service.respond

    def respond_spy(ctx, text, cancelled):
        captured.append((ctx, text))
        return real_respond(ctx, text, cancelled)

    monkeypatch.setattr(service, "respond", respond_spy)
    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True, on_decision=decisions.append)
    client = app.test_client()
    assert client.get("/").status_code == 200
    with client.session_transaction() as cookie:
        uid = cookie["user_id"]
    store = app.extensions["psyche_memory"]
    if run == 1:
        store.record_source(uid, "b022-d130-seed", "b022-d130-turn", "b022-d130-input",
                            "记住，快一点。", save_authorized=True, authorized_text="快一点")
        seeded = service.apply_memory(uid, {
            "op": "save", "kind": "preference", "value": "快一点",
            "session_id": "b022-d130-seed", "source_turn_id": "b022-d130-turn",
            "request_id": "b022-d130-seed",
        })
        assert seeded["kind"] == "preference"
    sid = bootstrap(client, page=f"b022-d130-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, audio_output=True, streaming=False)
        if run == 0:
            _setup_tid, setup_events, setup_texts = run_turn(
                ws, sid, f"d130-setup-{run}", "记住，快一点。", audio_on=True)
            assert [item["text"] for item in setup_texts]
            assert any(item["type"] == "memory.saved" for item in setup_events)
        memories_before = client.get("/api/memories").json["items"]
        assert len(memories_before) == 1
        assert memories_before[0]["kind"] == "preference"
        assert "快一点" in memories_before[0]["text"]

        # A fresh, good, high-arousal visual state arrives over the real event.
        send(ws, sid, "vision.event", seq=0, t_ms=1000, event="affect_state",
             quality="good", confidence=0.91,
             affect={"valence": -0.2, "arousal": 0.82, "confidence": 0.6,
                     "source": "blendshape-au-v2"})
        target, events, texts = run_turn(
            ws, sid, f"d130-in-{run}", target_text, audio_on=True)

    visible = [item["text"] for item in texts]
    assert visible == [clean_reply]
    joined = "".join(visible)
    for forbidden in ("镜头", "摄像头", "画面", "表情", "焦虑", "检测", "置信度",
                      "arousal", "valence"):
        assert forbidden not in joined, f"visual wording leaked: {joined!r}"
    target_ctxs = [ctx for ctx, text in captured if text == target_text]
    assert len(target_ctxs) == 1
    ctx = target_ctxs[0]
    assert ctx["session_id"] == sid and ctx["turn_id"] == target
    assert ctx["affect_state"]["quality"] == "good"
    assert ctx["affect_state"]["affect"]["arousal"] == 0.82
    assert ctx["affect_state"]["affect"]["source"] == "blendshape-au-v2"
    assert "_visual_pacing" not in ctx
    trace = ctx["decision_trace_sink"][-1]
    assert trace["rule"] == "listen"
    assert trace["strategy"]["speech_rate"] == "fast"
    assert trace["strategy"]["delivery_hint"] is None
    evidence = [ref for sentence in trace["sentences"]
                for ref in sentence.get("available_evidence", [])
                if ref.get("type") == "delivery_rule"]
    assert evidence == []
    assert service.speech_rate_factor(ctx, target_text) == 1.15
    assert len(requests) == (1 if run == 0 else 2)
    assert requests[-1]["strategy"]["speech_rate"] == "fast"
    assert requests[-1]["strategy"]["delivery_hint"] is None
    if run == 1:
        assert requests[0].get("correction") in (None, "")
        assert requests[1].get("correction")
        assert "镜头" in requests[1]["correction"] or "输出边界" in requests[1]["correction"]
        assert trace["outcome"] == "approved"
    assert decisions[-1] == "approved"

    target_tts = [call for call in tts_calls if call["text"] == clean_reply]
    assert len(target_tts) == 1
    assert target_tts[0]["speech_rate"] == 1.15
    assert not any(call["text"].startswith("我从镜头") for call in tts_calls)
    assert not any(item["type"].startswith("memory.") for item in events)
    assert client.get("/api/memories").json["items"] == memories_before
    counts = db_counts(app.config["MEMORY_DB"], ("conv_memories", "conv_drafts"))
    assert counts == {"conv_memories": 1, "conv_drafts": 0}
    print(f"[B022] D130 run={run} visible={visible!r} tts_rate={target_tts[0]['speech_rate']} "
          f"decisions={decisions!r} memories={memories_before!r} "
          f"affect_arousal={ctx['affect_state']['affect']['arousal']}")


# ---------------------------------------------------------------------------
# D131: temporary summary provenance stays separate from archives and memory.
# ---------------------------------------------------------------------------

D131_INPUTS = [
    [
        "今天和朋友吃饭，聊了工作的事。",
        "下周五我要答辩，想准备一下开场。",
        "我打算每天练十分钟开场。",
        "明天我会把稿子写完。",
        "别记失眠这件事。",
        "最近睡得还可以。",
        "昨天和同事开了个会。",
        "我希望这周把流程理顺。",
        "我会记得提前到场的。",
        "今天感觉好多了。",
    ],
    [
        "昨天去图书馆借了两本书。",
        "周末想和同学去看展览。",
        "我计划下个月开始跑步。",
        "今晚我会把计划写下来。",
        "不想聊考试的事。",
        "这两天心情平稳。",
        "上周和朋友去看电影了。",
        "我决定每天记几行日记。",
        "下次会提前十分钟出门。",
        "今天感觉轻松了一些。",
    ],
]
D131_ELEVENTH = ["今天想早点休息。", "今天想把桌面收拾一下。"]


@pytest.mark.parametrize("run", [0, 1])
def test_d131_ten_sourced_inputs_summary_stays_temporary_and_unarchived(
        app, media, origin, run):
    inputs = D131_INPUTS[run]
    eleventh = D131_ELEVENTH[run]
    replies = {text: f"我听到第{index}件事了。" for index, text in enumerate(inputs, 1)}
    replies[eleventh] = "我听到新的一件事了。"
    streaming = bool(run)

    def generate(context):
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [replies.get(context.get("text"), "我在听。")],
                "memory_draft": None}

    def stream(context):
        yield replies.get(context.get("text"), "我在听。")

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True,
                      stream_generator=stream if streaming else None)
    client = app.test_client()
    assert client.get("/").status_code == 200
    with client.session_transaction() as cookie:
        uid = cookie["user_id"]
    store = app.extensions["psyche_memory"]
    assert client.get("/api/archives/consent").json == {"enabled": False}
    sid = bootstrap(client, page=f"b022-d131-{run}")
    turn_ids = []
    with connect(client, origin) as ws:
        open_session(ws, sid, streaming=streaming)
        for index, text in enumerate(inputs):
            tid, events, texts = run_turn(
                ws, sid, f"d131-in-{run}-{index}", text)
            turn_ids.append(tid)
            assert [item["text"] for item in texts] == [replies[text]]
            if index == 0:
                assert any(item["type"] == "reply.delta" for item in events) is streaming
        assert wait_until(lambda: store.read_summary(uid, sid) is not None, 5), (
            "rolling summary was not refreshed after the tenth sourced input")
        summary10 = store.read_summary(uid, sid)
        tid11, _events11, texts11 = run_turn(
            ws, sid, f"d131-in-{run}-10", eleventh)
        assert [item["text"] for item in texts11] == [replies[eleventh]]
        # The eleventh turn itself does not schedule another refresh; the
        # disconnect checkpoint only runs when this WebSocket closes below.
        summary11 = store.read_summary(uid, sid)
        assert summary11 == summary10, "the eleventh turn unexpectedly changed the summary"
        with sqlite3.connect(str(app.config["MEMORY_DB"])) as db:
            stored = db.execute("SELECT sid, window_end_turn, source_count FROM conv_summaries").fetchall()

    assert summary10["session_id"] == sid
    assert summary10["window_end_turn"] == turn_ids[-1]
    assert summary10["source_count"] == 10
    fields = summary10["fields"]
    assert set(fields) == set(session_summary.FIELDS)
    input_by_turn = dict(zip(turn_ids, inputs))
    entries_seen = 0
    for name in session_summary.FIELDS:
        entries = fields[name]
        assert isinstance(entries, list)
        assert len(entries) <= (1 if name == "last_stop" else session_summary.MAX_ENTRIES)
        for entry in entries:
            entries_seen += 1
            assert set(entry) <= session_summary.ENTRY_KEYS
            assert {"text", "turn_ids", "ts"} <= set(entry)
            assert isinstance(entry["text"], str)
            assert 0 < len(entry["text"]) <= session_summary.MAX_TEXT
            ids = entry["turn_ids"]
            assert 1 <= len(ids) <= session_summary.MAX_TURN_IDS
            for tid in ids:
                assert tid in input_by_turn, f"unknown provenance turn {tid!r}"
                if name == "affect_trend":
                    assert entry["text"] in session_summary.AFFECT_VALUES
                else:
                    assert entry["text"] in input_by_turn[tid], (
                        f"{name} entry {entry['text']!r} not sourced from {tid!r}")
            assert type(entry["ts"]) in (int, float)
    assert entries_seen >= 5, f"summary unexpectedly sparse: {fields!r}"
    encoded = json.dumps(fields, ensure_ascii=False).encode("utf-8")
    assert len(encoded) <= session_summary.MAX_JSON_BYTES
    all_source_ids = {tid for name in fields for entry in fields[name]
                      for tid in entry["turn_ids"]}
    assert tid11 not in all_source_ids
    assert all_source_ids <= set(turn_ids)

    assert client.get("/api/archives/consent").json == {"enabled": False}
    assert client.get("/api/archives").json == {"items": []}
    assert client.get(f"/api/archives/{sid}").status_code == 404
    assert service.archive_operation("archive_context", uid, sid) == {
        "summary": [], "history": []}
    assert client.get("/api/memories").json == {"items": []}
    assert service.list_memories(uid) == []
    counts = db_counts(app.config["MEMORY_DB"], (
        "conv_summaries", "conv_memories", "conv_drafts",
        "conv_archive_sessions", "conv_archive_turns", "conv_archive_summaries"))
    assert counts == {"conv_summaries": 1, "conv_memories": 0, "conv_drafts": 0,
                      "conv_archive_sessions": 0, "conv_archive_turns": 0,
                      "conv_archive_summaries": 0}
    assert stored == [(sid, turn_ids[-1], 10)]

    other_sid = bootstrap(client, page=f"b022-d131-other-{run}")
    assert other_sid != sid
    assert store.read_summary(uid, other_sid) is None
    assert service.archive_operation("archive_context", uid, other_sid) == {
        "summary": [], "history": []}
    print(f"[B022] D131 run={run} streaming={streaming} sources={len(turn_ids)} "
          f"entries={entries_seen} summary_keys={sorted(fields)} "
          f"archives={client.get('/api/archives').json!r} memories=[] "
          f"window_end_turn={summary10['window_end_turn']}")


# ---------------------------------------------------------------------------
# D132: enabling archive consent never imports the old session; only a new
# session builds an archive.
# ---------------------------------------------------------------------------

D132_CASES = [
    {
        "old_before": ["今天在整理画册。", "昨天把书架擦了一遍。"],
        "old_after": "今天想泡杯茶。",
        "new_text": "我们聊聊周末吧。",
    },
    {
        "old_before": ["前两天去了趟文具店。"],
        "old_after": "今天把窗台的花浇了。",
        "new_text": "新的一页想从散步开始。",
    },
]


@pytest.mark.parametrize("run", [0, 1])
def test_d132_enabling_consent_does_not_backfill_old_session(app, media, origin, run):
    case = D132_CASES[run]
    answers = {}
    for index, text in enumerate(case["old_before"] + [case["old_after"], case["new_text"]]):
        answers[text] = f"我听到第{index + 1}段了。"
    streaming_new = bool(run)

    def generate(context):
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [answers.get(context.get("text"), "我在听。")],
                "memory_draft": None}

    def stream(context):
        yield answers.get(context.get("text"), "我在听。")

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True,
                      stream_generator=stream if streaming_new else None)
    client = app.test_client()
    assert client.get("/").status_code == 200
    assert client.get("/api/archives/consent").json == {"enabled": False}
    sid_old = bootstrap(client, page=f"b022-d132-old-{run}")
    with connect(client, origin) as ws_old:
        open_session(ws_old, sid_old, streaming=False)
        for index, text in enumerate(case["old_before"]):
            _tid, _events, texts = run_turn(
                ws_old, sid_old, f"d132-old-pre-{run}-{index}", text)
            assert [item["text"] for item in texts] == [answers[text]]
        assert client.get("/api/archives").json == {"items": []}
        assert client.get(f"/api/archives/{sid_old}").status_code == 404

        enabled = client.patch("/api/archives/consent", headers=ORIGIN_HEADERS,
                               json={"enabled": True})
        assert enabled.status_code == 200 and enabled.json == {"enabled": True}
        assert client.get("/api/archives/consent").json == {"enabled": True}
        # The already-open session stays unarchived even after its next turn.
        _tid, _events, post_texts = run_turn(
            ws_old, sid_old, f"d132-old-post-{run}", case["old_after"])
        assert [item["text"] for item in post_texts] == [answers[case["old_after"]]]
        assert client.get("/api/archives").json == {"items": []}
        assert client.get(f"/api/archives/{sid_old}").status_code == 404
        response = client.delete(f"/api/session/{sid_old}", headers=ORIGIN_HEADERS)
        assert response.status_code == 204

    sid_new = bootstrap(client, page=f"b022-d132-new-{run}")
    assert sid_new != sid_old
    with connect(client, origin) as ws_new:
        open_session(ws_new, sid_new, streaming=streaming_new)
        tid_new, events_new, texts_new = run_turn(
            ws_new, sid_new, f"d132-new-{run}", case["new_text"])
        assert [item["text"] for item in texts_new] == [answers[case["new_text"]]]
        assert any(item["type"] == "reply.delta" for item in events_new) is streaming_new

    items = client.get("/api/memories").json["items"]
    assert items == []
    archives = client.get("/api/archives").json["items"]
    assert [entry["session_id"] for entry in archives] == [sid_new]
    assert client.get(f"/api/archives/{sid_old}").status_code == 404
    export = client.get(f"/api/archives/{sid_new}")
    assert export.status_code == 200
    turns = export.json["turns"]
    assert [turn["turn_id"] for turn in turns] == [tid_new]
    assert turns[0]["text"] == case["new_text"]
    assert turns[0]["sentences"] == [
        {"sentence_id": texts_new[0]["sentence_id"], "text": answers[case["new_text"]]}]
    exported = json.dumps(export.json, ensure_ascii=False)
    for old_text in case["old_before"] + [case["old_after"]]:
        assert old_text not in exported
    with sqlite3.connect(str(app.config["MEMORY_DB"])) as db:
        session_rows = db.execute("SELECT sid FROM conv_archive_sessions").fetchall()
        turn_rows = db.execute("SELECT sid, turn_id, text FROM conv_archive_turns").fetchall()
    assert [row[0] for row in session_rows] == [sid_new]
    assert turn_rows == [(sid_new, tid_new, case["new_text"])]
    counts = db_counts(app.config["MEMORY_DB"], ("conv_memories", "conv_drafts"))
    assert counts == {"conv_memories": 0, "conv_drafts": 0}
    print(f"[B022] D132 run={run} old={sid_old} new={sid_new} "
          f"old_export={client.get(f'/api/archives/{sid_old}').status_code} "
          f"new_turns={[t['text'] for t in turns]!r} memories={items!r}")


# ---------------------------------------------------------------------------
# D133: only shown / audio-ended sentences enter history and archive.
# ---------------------------------------------------------------------------

D133_CASES = [
    {
        "user_text": "今天整理了一下书桌。",
        "sentences": ["第一句是桌面收拾好了。", "第二句是抽屉也理顺了。", "第三句是想再买个小灯。"],
        "streaming": False,
    },
    {
        "user_text": "周末想把阳台收拾一下。",
        "sentences": ["第一句是先把花盆搬出来。", "第二句是地面擦干净。", "第三句是再摆一张小椅子。"],
        "streaming": True,
    },
    {
        "user_text": "晚上想做一顿简单的饭。",
        "sentences": ["第一句是先把米洗好。", "第二句是切点青菜。", "第三句是再煮个汤。"],
        "streaming": False,
    },
]


@pytest.mark.parametrize("run", [0, 1, 2])
def test_d133_shown_and_audio_ended_enter_history_archive_but_started_does_not(
        app, media, origin, monkeypatch, run):
    case = D133_CASES[run]
    user_text = case["user_text"]
    script = case["sentences"]
    streaming = case["streaming"]
    tts_calls = []

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_calls.append(text)
        yield b"\x03\x00" * 240, 16000

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    media.synthesize = synthesize

    def generate(_context):
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": list(script), "memory_draft": None}

    def stream(context):
        if context.get("text") == user_text:
            for sentence in script:
                yield sentence
        else:
            yield "好的。"

    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True,
                      stream_generator=stream if streaming else None)
    captured = capture_logical(monkeypatch)
    client = app.test_client()
    assert client.get("/").status_code == 200
    assert client.patch("/api/archives/consent", headers=ORIGIN_HEADERS,
                        json={"enabled": True}).json == {"enabled": True}
    sid = bootstrap(client, page=f"b022-d133-{run}")

    with connect(client, origin) as ws:
        open_session(ws, sid, audio_output=True, streaming=streaming)
        input_id = f"d133-in-{run}"
        send(ws, sid, "input.text", input_id=input_id, text=user_text)
        collected = []
        texts = []
        target = None
        audio_last = set()
        end = time.monotonic() + 12.0
        while time.monotonic() < end:
            message = poll(ws, sid, timeout=0.5)
            if message is None:
                continue
            collected.append(message)
            if (message["type"] == "turn.state" and message["state"] == "preparing"
                    and message.get("input_id") == input_id):
                target = message["turn_id"]
            if message["type"] == "reply.text" and message.get("turn_id") == target:
                texts.append(message)
            if (message["type"] == "reply.audio" and message.get("turn_id") == target
                    and message.get("is_last")):
                audio_last.add(message["sentence_id"])
            if len(texts) >= 3 and texts[1]["sentence_id"] in audio_last:
                break
        assert [item["text"] for item in texts] == script
        assert texts[1]["sentence_id"] in audio_last
        s1, s2, s3 = texts
        send(ws, sid, "reply.playback", turn_id=target, sentence_id=s1["sentence_id"],
             state="shown", t_ms=10)
        send(ws, sid, "reply.playback", turn_id=target, sentence_id=s2["sentence_id"],
             state="ended", t_ms=20)
        send(ws, sid, "reply.playback", turn_id=target, sentence_id=s3["sentence_id"],
             state="started", t_ms=30)
        send(ws, sid, "turn.cancel", turn_id=target, reason="user")
        canceled = interrupted = None
        end = time.monotonic() + 8.0
        while time.monotonic() < end:
            message = poll(ws, sid, timeout=0.5)
            if message is None:
                continue
            collected.append(message)
            if message["type"] == "turn.cancel" and message.get("turn_id") == target:
                canceled = message
            if (message["type"] == "turn.state" and message.get("turn_id") == target
                    and message["state"] == "interrupted"):
                interrupted = message
                break
        assert canceled is not None and interrupted is not None
        assert any(message["type"] == "reply.delta" for message in collected) is streaming
        assert not any(message["type"] == "turn.state"
                       and message.get("turn_id") == target and message["state"] == "ready"
                       for message in collected)

    logical = next(item for item in captured if item.id == sid)
    with logical.lock:
        assistant = [row for row in logical.history
                     if row["role"] == "assistant" and row.get("turn_id") == target]
        users = [row for row in logical.history
                 if row["role"] == "user" and row.get("turn_id") == target]
        active = logical.active
    assert active is None
    assert [row["text"] for row in assistant] == script[:2]
    assert len(assistant) == 2
    assert len(users) == 1 and users[0]["text"] == user_text
    assert script[2] not in [row["text"] for row in logical.history]

    export = client.get(f"/api/archives/{sid}")
    assert export.status_code == 200
    turns = export.json["turns"]
    assert [turn["turn_id"] for turn in turns] == [target]
    assert turns[0]["text"] == user_text
    assert turns[0]["sentences"] == [
        {"sentence_id": s1["sentence_id"], "text": script[0]},
        {"sentence_id": s2["sentence_id"], "text": script[1]},
    ]
    assert script[2] not in json.dumps(export.json, ensure_ascii=False)
    assert tts_calls.count(script[0]) == 1 and tts_calls.count(script[1]) == 1
    assert tts_calls.count(script[2]) <= 1
    print(f"[B022] D133 run={run} streaming={streaming} "
          f"history_assistant={[row['text'] for row in assistant]!r} "
          f"archive_sentences={[s['text'] for s in turns[0]['sentences']]!r} "
          f"receipts=shown+ended+started->cancel")


# ---------------------------------------------------------------------------
# D134: an early streaming receipt survives the archive commit fence exactly
# once and keeps sentence order.
# ---------------------------------------------------------------------------

D134_CASES = [
    {
        "user_text": "今天想记几句话。",
        "sentences": ["第一句先记下来。", "第二句也记下来。"],
    },
    {
        "user_text": "想把画册整理一下。",
        "sentences": ["今天先把画册整理好。", "再把旧照片按年份分好。", "最后留一页写说明。"],
    },
    {
        "user_text": "周末想去公园走走。",
        "sentences": ["周末去公园走一走。", "带上相机拍树叶。", "回家后挑一张最喜欢的。"],
    },
]


@pytest.mark.parametrize("run", [0, 1, 2])
def test_d134_early_shown_receipt_before_turn_commit_flushes_once_in_order(
        app, media, origin, monkeypatch, run):
    case = D134_CASES[run]
    user_text = case["user_text"]
    sentences = case["sentences"]
    allow = threading.Event()
    captured = capture_logical(monkeypatch)
    ops = []
    original_op = service.archive_operation

    def archive_spy(op, user_id, *args):
        result = original_op(op, user_id, *args)
        ops.append((op, user_id, args, result))
        return result

    monkeypatch.setattr(service, "archive_operation", archive_spy)

    def stream(context):
        if context.get("text") == user_text:
            yield sentences[0]
            assert allow.wait(5), "stream gate timed out"
            for sentence in sentences[1:]:
                yield sentence
        else:
            yield "好的。"

    def generate(_context):
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["备用短句。"], "memory_draft": None}

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda _ctx, _cand: True, stream_generator=stream)
    client = app.test_client()
    assert client.get("/").status_code == 200
    assert client.patch("/api/archives/consent", headers=ORIGIN_HEADERS,
                        json={"enabled": True}).json == {"enabled": True}
    sid = bootstrap(client, page=f"b022-d134-{run}")
    logical = next(item for item in captured if item.id == sid)
    with connect(client, origin) as ws:
        open_session(ws, sid, streaming=True)
        # Capture the greeting history so we can prove no cross-turn write later.
        with logical.lock:
            greeting_history = [dict(row) for row in logical.history]
        ops.clear()
        input_id = f"d134-in-{run}"
        send(ws, sid, "input.text", input_id=input_id, text=user_text)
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
                    and message["text"] == sentences[0]):
                first = message
                break
        assert target is not None and first is not None
        assert any(message["type"] == "turn.state" and message.get("state") == "streaming"
                   for message in collected)
        key = (target, first["sentence_id"])
        send(ws, sid, "reply.playback", turn_id=target,
             sentence_id=first["sentence_id"], state="shown", t_ms=20)
        assert wait_until(lambda: key in logical_pending(logical), 4), (
            "early receipt was not staged before the turn commit")
        pending = logical_pending(logical)
        assert pending[key]["text"] == sentences[0]
        assert pending[key]["order"] == 0
        assert archive_ops_for(ops, sid) == []
        with logical.lock:
            early_history = [row for row in logical.history
                             if row["role"] == "assistant" and row.get("turn_id") == target]
        assert [row["text"] for row in early_history] == [sentences[0]]

        allow.set()
        assert wait_until(lambda: key not in logical_pending(logical), 5), (
            "staged receipt was not flushed after the commit")
        ops_at_commit = archive_ops_for(ops, sid)
        assert ("archive_turn", target, True) in ops_at_commit
        assert ops_at_commit[0] == ("archive_turn", target, True)
        assert ("archive_sentence", first["sentence_id"], True) in ops_at_commit

        # Replay the same early receipt after the commit, plus a wrong-turn one.
        send(ws, sid, "reply.playback", turn_id=target,
             sentence_id=first["sentence_id"], state="shown", t_ms=40)
        send(ws, sid, "reply.playback", turn_id="not-the-current-turn",
             sentence_id=first["sentence_id"], state="shown", t_ms=41)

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
        assert [item["text"] for item in reply_texts.values()] == sentences
        with logical.lock:
            history_for_turn = [row for row in logical.history
                                if row["role"] == "assistant" and row.get("turn_id") == target]
            user_rows = [row for row in logical.history
                         if row["role"] == "user" and row.get("turn_id") == target]
            visible_history = [dict(row) for row in logical.history]
            final_pending = dict(logical.archive_pending)
        assert [row["text"] for row in history_for_turn] == sentences
        assert len(user_rows) == 1 and user_rows[0]["text"] == user_text
        assert final_pending == {}
        assert greeting_history == [row for row in visible_history
                                    if row.get("turn_id") != target]
        assert not any(row.get("turn_id") == "not-the-current-turn" for row in visible_history)

        turns = archive_turns(client, sid)
        assert len(turns) == 1
        assert turns[0]["turn_id"] == target
        assert turns[0]["text"] == user_text
        assert turns[0]["sentences"] == [
            {"sentence_id": item["sentence_id"], "text": item["text"]}
            for item in reply_texts.values()
        ]
        archived_ops = archive_ops_for(ops, sid)
        assert archived_ops == [("archive_turn", target, True)] + [
            ("archive_sentence", item["sentence_id"], True)
            for item in reply_texts.values()
        ]
        assert sum(1 for op, key, _ in archived_ops
                   if op == "archive_sentence" and key == first["sentence_id"]) == 1
        assert all(args[1] == target for op, _uid, args, _res in ops
                   if op in ("archive_turn", "archive_sentence") and args[0] == sid)
    print(f"[B022] D134 run={run} sentences={len(sentences)} "
          f"ops={[(op, key) for op, key, _ in archived_ops]!r} "
          f"history={[row['text'] for row in history_for_turn]!r}")
