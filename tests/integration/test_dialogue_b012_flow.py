"""B012 D001–D006: explicit memory consent vs ordinary questions and negation.

Real Flask app + WebSocket transport + conversation service + MemoryStore +
Media TTS/ASR adapter spies. The model reply and TTS PCM are deterministic
fixtures; the recorded generator calls, protocol events and SQLite rows are the
real product outputs for each turn.
"""
from __future__ import annotations

import copy
import json
import sqlite3
import threading
import time
from base64 import b64encode
from contextlib import contextmanager

import pytest
from simple_websocket import Client
from werkzeug.serving import make_server

from app import create_app
from app.media import Media
from conversation import service
from tools.replay_contract import CONTRACTS, validate_message
from voice.asr import SegmentInfo

CATALOG = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))
SILENCE = b64encode(bytes(640)).decode("ascii")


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


class PreviewThenFinalAsr:
    """Send a temporary preview first, then the final text for the same take."""

    def __init__(self, _session_id, on_transcript, *, on_speech, on_segment, on_error=None):
        self.on_transcript = on_transcript
        self.on_speech = on_speech
        self.on_segment = on_segment

    def feed(self, pcm, seq, t_ms):
        if seq == 0:
            self.on_speech(True, 0, 0.5)
            self.on_transcript("A1", "记住叫我小舟", False)
        elif seq == 1:
            self.on_transcript("A1", "别记我的称呼。", True)
            self.on_segment(SegmentInfo("A1", "别记我的称呼。", 1000, 0, 1000, 1000))
            self.on_speech(False, 1000, 0.0)

    def close(self):
        return None


@contextmanager
def app_server(db_path, *, reply="我在听。", chunks=None, draft=None, asr_factory=None):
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
    if asr_factory is not None:
        media.open_asr = asr_factory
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


def run_voice_turn(ws, sid, snapshot, timeout=15):
    send(ws, sid, "input.audio", seq=0, t_ms=0, sample_rate=16000,
         codec="pcm_s16le", data=SILENCE)
    collected, preview = [], None
    deadline = time.time() + timeout
    while time.time() < deadline:
        message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
        collected.append(message)
        if (message["type"] == "transcript" and message.get("is_final") is False
                and message["text"] == "记住叫我小舟"):
            preview = message
            break
    assert preview is not None, f"temporary transcript never arrived: {collected}"
    assert not [m for m in collected if m["type"] == "transcript" and m.get("is_final")]
    assert not [m for m in collected if m["type"] == "reply.text"]

    start = len(snapshot())
    send(ws, sid, "input.audio", seq=1, t_ms=1000, sample_rate=16000,
         codec="pcm_s16le", data=SILENCE)
    final, target, shown = None, None, set()
    deadline = time.time() + timeout
    while time.time() < deadline:
        message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
        collected.append(message)
        if message["type"] == "transcript" and message.get("is_final"):
            final = final or message
        if (final is not None and message["type"] == "turn.state"
                and message.get("input_id") == final["input_id"]
                and message.get("turn_id")):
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
        raise AssertionError(f"voice turn did not reach ready: {collected}")
    assert final is not None and target
    return preview, final, collected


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


@pytest.mark.parametrize("run", range(6))
def test_d001_language_saved_once_then_word_question_is_ordinary(run, tmp_path):
    pair = [
        ("记住用中文回答。", "记住英语单词有什么技巧？", "用中文回答。"),
        ("记住用中文回答。", "记住英语单词有什么技巧？", "用中文回答。"),
        ("记住用中文回答。", "记住英语单词有什么技巧？", "用中文回答。"),
        ("记住以后都用中文回答。", "记住英语单词有什么好方法吗？", "以后都用中文回答。"),
        ("记住，用中文回答。", "记住背英语单词有什么技巧吗？", "用中文回答。"),
        ("记住用中文回答。", "记住英语单词有什么技巧？", "用中文回答。"),
    ]
    first, second, saved_text = pair[run]
    reply = "背单词可以试试联想和间隔复习。"
    db_path = tmp_path / f"b012-d001-{run}.sqlite"
    with app_server(db_path, reply=reply,
                    chunks=["背单词", "可以试试联想和间隔复习。"]) as (
            app, origin, events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d001-{run}", snapshot, streaming=True)
        try:
            first_events = run_turn(ws, sid, f"d001-{run}-1", first, snapshot)
            saved = [m for m in first_events if m["type"] == "memory.saved"]
            assert len(saved) == 1, f"run {run}: first explicit save: {first_events}"
            assert saved[0]["kind"] == "preference"
            assert not events["stream"] and not events["generate"], (
                f"run {run}: a memory save must not call the generator")
            before_api = copy.deepcopy(memories(client))
            assert before_api == [{
                "memory_id": saved[0]["memory_id"], "kind": "preference",
                "text": saved_text, "revision": 1,
            }], f"run {run}: saved language preference: {before_api}"
            before_db = db_rows(db_path)
            assert len(before_db["conv_sources"]) == 1
            assert before_db["conv_sources"][0]["authorized"] == 1
            # A committed save clears the stored grant so it cannot be replayed;
            # the memory row below retains the exact authorized value.
            assert before_db["conv_sources"][0]["authorized_text"] is None
            assert len(before_db["conv_memories"]) == 1
            assert before_db["conv_drafts"] == []

            stream_before = len(events["stream"])
            second_events = run_turn(
                ws, sid, f"d001-{run}-2", second, snapshot)
            assert len(events["stream"]) - stream_before == 1, (
                f"run {run}: second turn must call the stream generator once")
            assert events["stream"][-1]["text"] == second
            assert events["stream"][-1]["route"] == "listen", (
                f"run {run}: question routed to {events['stream'][-1]['route']}")
            assert no_memory_events(second_events), (
                f"run {run}: second turn produced memory events: {second_events}")
            assert not [m for m in second_events if m["type"] == "session.error"]
            text = "".join(m["text"] for m in second_events
                           if m["type"] == "reply.text")
            assert text == reply, f"run {run}: model answer not delivered: {text}"
            assert "保存或撤回的结果" not in text
            assert memories(client) == before_api, (
                f"run {run}: second turn changed the record")
            after_db = db_rows(db_path)
            assert after_db["conv_sources"] == before_db["conv_sources"]
            assert after_db["conv_memories"] == before_db["conv_memories"]
            assert after_db["conv_drafts"] == []
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(4))
def test_d002_english_words_statement_keeps_chinese_preference(run, tmp_path):
    second = [
        "记住英文单词好难啊。",
        "记住英文单词好难啊。",
        "记住英文单词太难背了。",
        "记住英语单词好难记啊。",
    ][run]
    streaming = run % 2 == 1
    reply = "英文单词确实不太容易记。"
    db_path = tmp_path / f"b012-d002-{run}.sqlite"
    with app_server(db_path, reply=reply,
                    chunks=["英文单词", "确实不太容易记。"]) as (
            app, origin, events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d002-{run}", snapshot, streaming=streaming)
        try:
            seed_events = run_turn(
                ws, sid, f"d002-{run}-seed", "记住用中文回答。", snapshot)
            assert len([m for m in seed_events if m["type"] == "memory.saved"]) == 1
            before_api = copy.deepcopy(memories(client))
            assert len(before_api) == 1
            assert before_api[0]["kind"] == "preference"
            assert before_api[0]["text"] == "用中文回答。"
            assert before_api[0]["revision"] == 1
            before_db = db_rows(db_path)

            bucket = "stream" if streaming else "generate"
            calls_before = len(events[bucket]) + len(events["generate" if streaming else "stream"])
            turn_events = run_turn(ws, sid, f"d002-{run}-target", second, snapshot)
            calls_after = len(events[bucket]) + len(events["generate" if streaming else "stream"])
            assert calls_after - calls_before == 1, (
                f"run {run}: target turn must call the generator once")
            assert events[bucket][-1]["text"] == second
            assert events[bucket][-1]["route"] == "listen", (
                f"run {run}: routed to {events[bucket][-1]['route']}")
            assert no_memory_events(turn_events), (
                f"run {run}: statement produced memory events: {turn_events}")
            assert not [m for m in turn_events if m["type"] == "session.error"]
            text = "".join(m["text"] for m in turn_events if m["type"] == "reply.text")
            assert text == reply
            assert memories(client) == before_api, (
                f"run {run}: statement overwrote the language preference")
            after_db = db_rows(db_path)
            assert after_db["conv_sources"] == before_db["conv_sources"]
            assert after_db["conv_memories"] == before_db["conv_memories"]
            assert after_db["conv_drafts"] == []
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(4))
def test_d003_quoted_remember_is_topic_not_authorization(run, tmp_path):
    text = [
        "老师说“记住用英文回答”。",
        "老师说“记住用英文回答”。",
        "老师说‘记住用英文回答’。",
        "老师说“记住用英文回答”这句话怎么理解？",
    ][run]
    streaming = run % 2 == 1
    reply = "这句话是在引用别人的要求。"
    db_path = tmp_path / f"b012-d003-{run}.sqlite"
    with app_server(db_path, reply=reply,
                    chunks=["这句话", "是在引用别人的要求。"]) as (
            app, origin, events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d003-{run}", snapshot, streaming=streaming)
        try:
            bucket = "stream" if streaming else "generate"
            turn_events = run_turn(ws, sid, f"d003-{run}-1", text, snapshot)
            assert len(events[bucket]) == 1
            assert events[bucket][0]["text"] == text
            assert events[bucket][0]["route"] == "listen", (
                f"run {run}: quoted speech routed to {events[bucket][0]['route']}")
            assert no_memory_events(turn_events), (
                f"run {run}: quoted speech produced memory events: {turn_events}")
            assert not [m for m in turn_events if m["type"] == "session.error"]
            text_out = "".join(m["text"] for m in turn_events
                               if m["type"] == "reply.text")
            assert text_out == reply
            assert "保存或撤回的结果" not in text_out
            assert memories(client) == []
            db = db_rows(db_path)
            assert db["conv_sources"] == []
            assert db["conv_memories"] == []
            assert db["conv_drafts"] == []
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(4))
def test_d004_negated_remember_keeps_old_address_and_writes_nothing(run, tmp_path):
    text = [
        "不要记住叫我小南。",
        "不要记住叫我小南。",
        "别记住叫我小南。",
        "不用记住叫我小南。",
    ][run]
    draft = {"kind": "preference", "text": "叫我小南。"}
    reply = "好的，我听到了。"
    db_path = tmp_path / f"b012-d004-{run}.sqlite"
    with app_server(db_path, reply=reply, draft=draft) as (
            app, origin, events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d004-{run}", snapshot)
        try:
            seed_events = run_turn(
                ws, sid, f"d004-{run}-seed", "记住叫我小舟。", snapshot)
            saved = [m for m in seed_events if m["type"] == "memory.saved"]
            assert len(saved) == 1
            assert saved[0]["kind"] == "preference"
            before_api = copy.deepcopy(memories(client))
            assert before_api == [{
                "memory_id": saved[0]["memory_id"], "kind": "preference",
                "text": "叫我小舟。", "revision": 1,
            }]
            before_db = db_rows(db_path)
            assert len(before_db["conv_sources"]) == 1
            assert before_db["conv_sources"][0]["authorized"] == 1
            assert len(before_db["conv_memories"]) == 1
            assert before_db["conv_drafts"] == []

            calls_before = len(events["generate"]) + len(events["stream"])
            turn_events = run_turn(ws, sid, f"d004-{run}-target", text, snapshot)
            assert len(events["generate"]) + len(events["stream"]) - calls_before == 1
            assert events["generate"][-1]["text"] == text
            assert events["generate"][-1]["route"] == "listen", (
                f"run {run}: negation routed to {events['generate'][-1]['route']}")
            # The model really proposed a draft on this turn; the product must
            # suppress it rather than save or queue it.
            assert events["review"][-1]["draft"] == draft
            assert no_memory_events(turn_events), (
                f"run {run}: negated save produced memory events: {turn_events}")
            assert not [m for m in turn_events if m["type"] == "session.error"]
            text_out = "".join(m["text"] for m in turn_events
                               if m["type"] == "reply.text")
            assert text_out == reply
            assert memories(client) == before_api, (
                f"run {run}: negation changed the old address")
            after_db = db_rows(db_path)
            assert after_db["conv_sources"] == before_db["conv_sources"]
            assert after_db["conv_memories"] == before_db["conv_memories"]
            assert after_db["conv_drafts"] == []
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(3))
def test_d005_temporary_transcript_never_authorizes_final_negation(run, tmp_path):
    draft = {"kind": "preference", "text": "叫我小舟。"}
    reply = "好的，我不记这条。"
    db_path = tmp_path / f"b012-d005-{run}.sqlite"
    factory = lambda *args, **kwargs: PreviewThenFinalAsr(*args, **kwargs)
    with app_server(db_path, reply=reply, draft=draft, asr_factory=factory) as (
            app, origin, events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d005-{run}", snapshot)
        try:
            preview, final, collected = run_voice_turn(ws, sid, snapshot)
            assert preview["input_id"] == final["input_id"], (
                f"run {run}: preview and final must share one input id")
            finals = [m for m in collected
                      if m["type"] == "transcript" and m.get("is_final")]
            assert len(finals) == 1, f"run {run}: final user inputs: {finals}"
            assert finals[0]["text"] == "别记我的称呼。"
            assert len(events["generate"]) == 1, (
                f"run {run}: formal input count: {events['generate']}")
            ctx = events["generate"][0]
            assert ctx["text"] == "别记我的称呼。"
            assert ctx["route"] == "listen"
            assert "记住叫我小舟" not in json.dumps(ctx, ensure_ascii=False)
            assert not any(m["type"] in ("memory.saved", "memory.propose")
                           for m in collected), (
                f"run {run}: temporary or final input produced memory events")
            assert not [m for m in collected if m["type"] == "session.error"]
            text_out = "".join(m["text"] for m in collected
                               if m["type"] == "reply.text")
            assert text_out == reply
            assert memories(client) == []
            db = db_rows(db_path)
            assert db["conv_sources"] == []
            assert db["conv_memories"] == []
            assert db["conv_drafts"] == []
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(3))
def test_d006_exclusion_keeps_exact_grant_rate_and_out_of_summary(run, tmp_path):
    text = [
        "记住语速慢一点，别记今天失眠。",
        "记住语速慢一点，别记今天失眠。",
        "记住语速慢一点,别记今天失眠.",
    ][run]
    reply = "今天阳光挺好。"
    db_path = tmp_path / f"b012-d006-{run}.sqlite"
    with app_server(db_path, reply=reply) as (app, origin, events, snapshot):
        client = app.test_client()
        ws, sid = open_session(client, origin, f"d006-{run}", snapshot)
        try:
            start = len(snapshot())
            turn_events = run_turn(ws, sid, f"d006-{run}-save", text, snapshot)
            saved = [m for m in turn_events if m["type"] == "memory.saved"]
            assert len(saved) == 1, f"run {run}: explicit save events: {turn_events}"
            assert saved[0]["kind"] == "preference"
            assert not [m for m in turn_events if m["type"] == "memory.propose"]
            assert not [m for m in turn_events if m["type"] == "session.error"]
            save_tts = snapshot()[start:]
            assert save_tts, f"run {run}: save turn was not synthesized"
            assert all(c["speech_rate"] == 0.85 for c in save_tts), (
                f"run {run}: save turn rates {save_tts}")
            expected = [{
                "memory_id": saved[0]["memory_id"], "kind": "preference",
                "text": "语速慢一点", "revision": 1,
            }]
            assert memories(client) == expected, (
                f"run {run}: stored item {memories(client)}")
            db = db_rows(db_path)
            assert len(db["conv_sources"]) == 1
            source = db["conv_sources"][0]
            assert source["authorized"] == 1
            assert source["authorized_text"] is None
            assert len(db["conv_memories"]) == 1
            assert db["conv_memories"][0]["text"] == "语速慢一点"
            assert db["conv_drafts"] == []

            next_start = len(snapshot())
            next_events = run_turn(
                ws, sid, f"d006-{run}-next", "今天天气怎么样？", snapshot)
            assert len(events["generate"]) == 1
            assert events["generate"][0]["route"] == "listen"
            assert no_memory_events(next_events)
            next_tts = snapshot()[next_start:]
            assert next_tts and all(c["speech_rate"] == 0.85 for c in next_tts), (
                f"run {run}: follow-up rates {next_tts}")
            assert any(c["text"] == reply for c in next_tts)
            assert memories(client) == expected
            assert db_rows(db_path)["conv_sources"] == db["conv_sources"]
            assert db_rows(db_path)["conv_memories"] == db["conv_memories"]
        finally:
            ws.close()

        # The disconnect checkpoint writes the rolling summary from accepted
        # user rows; the excluded clause must not leak into that summary.
        assert wait_until(lambda: len(db_rows(db_path)["conv_summaries"]) == 1, 5)
        final_db = db_rows(db_path)
        dumped = json.dumps(final_db, ensure_ascii=False)
        assert "失眠" not in dumped, f"run {run}: excluded text persisted: {dumped}"
        summary = json.loads(final_db["conv_summaries"][0]["fields"])
        assert summary["taboos"] == [], f"run {run}: exclusion became taboo: {summary}"
        assert all("失眠" not in str(entries) for entries in summary.values())
