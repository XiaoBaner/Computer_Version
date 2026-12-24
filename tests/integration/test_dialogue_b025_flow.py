"""B025 FLOW: unknown/replayed receipts on a completed brief reply, and
consent revocation while an archive transaction is delayed with three late
receipts still outstanding.

Real Flask app + WebSocket transport + conversation service + MemoryStore +
Media/TTS fixtures. Only the model/reviewer are deterministic fixtures.
"""
from __future__ import annotations

import copy
import json
import sqlite3
import threading
import time
from uuid import uuid4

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

THREE_SENTENCES = [
    "第一句先说上午给阳台的绿萝浇水并擦干净叶子。",
    "第二句接着讲中午煮了一锅南瓜粥还炒了盘青菜。",
    "第三句最后说傍晚沿着河边慢走了一圈才回家。",
]

TWELVE_SENTENCES = [
    "第一句先说午后沿着河边慢慢散步时看见柳枝轻轻摇动并听见远处钟声，心里觉得很安静。",
    "第二句接着说傍晚在厨房煮了一锅小米粥又切了一盘清爽的黄瓜片，味道尝起来十分清淡。",
    "第三句讲讲上午在图书馆靠窗的位置读完了三章关于植物生长的故事，合上书本休息一会。",
    "第四句提到下午整理书桌时把旧明信片和车票按年份认认真真分好类，再把桌面擦得干净。",
    "第五句说说周末打算去公园看菊花展再顺路买些新鲜水果带回家去，回来再慢慢整理照片。",
    "第六句回忆小时候在院子里追着蜻蜓跑却被风吹乱了帽檐的有趣事，现在想起来还会发笑。",
    "第七句描述清晨推开窗户看见薄雾慢慢散开阳光落在阳台的绿萝上，然后给自己泡杯热茶。",
    "第八句说说昨晚听完一段轻音乐后心情渐渐平静下来并睡得很安稳，醒来以后精神好许多。",
    "第九句讲讲今天中午和朋友一起包了白菜饺子还分享了各自的近况，大家聊到很晚才散去。",
    "第十句提到最近在练习把每天要做的小事按轻重缓急认真列成清单，完成一项就做个记号。",
    "第十一句说说雨停之后空气格外清新路边的银杏叶也慢慢变成了金黄，路上风也凉丝丝的。",
    "第十二句最后把上面这些小事收在一起提醒自己一步一步踏实往前走，把明天也安排妥当。",
]
D164_INPUT = "请帮我梳理一下最近几天的安排，我总担心自己准备得不够充分。"


def receive(ws, sid, *, timeout=5.0):
    raw = ws.receive(timeout=timeout)
    assert raw is not None, "Timed out waiting for a server event"
    message = json.loads(raw)
    validate_message("server", message, CATALOG)
    assert message["session_id"] == sid
    return message


def poll(ws, sid, timeout=0.05):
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


def capture_logical(monkeypatch):
    captured = []
    original = SessionRegistry.bootstrap

    def spy(self, user_id, page_id):
        logical = original(self, user_id, page_id)
        captured.append(logical)
        return logical

    monkeypatch.setattr(SessionRegistry, "bootstrap", spy)
    return captured


def pending_snapshot(logical):
    with logical.lock:
        return dict(logical.archive_pending)


def db_rows(db_path, sql, params=()):
    with sqlite3.connect(str(db_path)) as db:
        return db.execute(sql, params).fetchall()


def configure_service(provider, streaming):
    service.configure(
        store=provider.store,
        generator=provider.generate,
        stream_generator=provider.generate_stream if streaming else None,
        reviewer=provider.review,
        on_decision=provider.decisions.append,
    )


class ScriptedProvider:
    def __init__(self, store, sentences, *, gate=None, gate_index=9):
        self.store = store
        self.sentences = list(sentences)
        self.gate = gate
        self.gate_index = gate_index
        self.generate_requests = []
        self.stream_requests = []
        self.review_requests = []
        self.decisions = []

    def generate(self, context):
        self.generate_requests.append(copy.deepcopy(context))
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": list(self.sentences), "memory_draft": None}

    def generate_stream(self, context):
        self.stream_requests.append(copy.deepcopy(context))
        for index, sentence in enumerate(self.sentences):
            if self.gate is not None and index == self.gate_index:
                assert self.gate.wait(20), "stream gate timed out"
            yield sentence

    def review(self, context, candidate):
        self.review_requests.append((copy.deepcopy(context), copy.deepcopy(candidate)))
        return True


def make_synth(text, style, cancelled, *, speech_rate, voice=None, extra=""):
    yield b"\x01\x00\x02\x00", 24000


# ---------------------------------------------------------------------------
# D163: after a completed 3-sentence brief reply, a forged receipt for a
# nonexistent 4th sentence and replays of the first three receipts are ignored;
# history, archive and export keep exactly the original three.
# ---------------------------------------------------------------------------

D163_RUNS = [
    {"streaming": False, "audio": False, "receipt": "shown"},
    {"streaming": True, "audio": True, "receipt": "ended"},
]


def run_brief_turn(ws, sid, input_id, text, *, audio, receipt_state, timeout=25.0):
    send(ws, sid, "input.text", input_id=input_id, text=text)
    collected, texts = [], []
    target = None
    acked = set()
    audio_last = set()
    receipts = []
    next_index = 0
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        message = poll(ws, sid, timeout=0.05)
        if message is not None:
            collected.append(message)
            if (message["type"] == "turn.state" and message["state"] == "preparing"
                    and message.get("input_id") == input_id):
                target = message["turn_id"]
            if (message["type"] == "reply.text" and message.get("turn_id") == target
                    and all(item["sentence_id"] != message["sentence_id"] for item in texts)):
                texts.append(message)
            if (message["type"] == "reply.audio" and message.get("turn_id") == target
                    and message.get("is_last")):
                audio_last.add(message["sentence_id"])
        if target is not None:
            while next_index < len(texts):
                item = texts[next_index]
                if receipt_state == "ended" and item["sentence_id"] not in audio_last:
                    break
                send(ws, sid, "reply.playback", turn_id=target,
                     sentence_id=item["sentence_id"], state=receipt_state,
                     t_ms=20 + next_index)
                receipts.append((item["sentence_id"], receipt_state))
                acked.add(item["sentence_id"])
                next_index += 1
        if (message is not None and message["type"] == "turn.state"
                and message["state"] == "ready" and message.get("turn_id") == target):
            assert next_index == len(texts) == 3
            assert not [item for item in collected if item["type"] == "session.error"]
            return target, collected, texts, receipts
    raise AssertionError(f"turn {input_id} did not reach ready: target={target} "
                         f"texts={len(texts)} acked={len(acked)} next={next_index}")


@pytest.mark.parametrize("run", [0, 1])
def test_d163_forged_fourth_receipt_and_replayed_brief_receipts_stay_ignored(
        app, media, origin, monkeypatch, run):
    case = D163_RUNS[run]
    streaming, audio, receipt_state = case["streaming"], case["audio"], case["receipt"]
    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    if audio:
        media.synthesize = make_synth
    ops = []
    original_op = service.archive_operation

    def archive_spy(op, user_id, *args):
        result = original_op(op, user_id, *args)
        if op in ("archive_turn", "archive_sentence"):
            ops.append((op, args, result))
        return result

    monkeypatch.setattr(service, "archive_operation", archive_spy)
    store = app.extensions["psyche_memory"]
    provider = ScriptedProvider(store, THREE_SENTENCES)
    configure_service(provider, streaming)
    client = app.test_client()
    assert client.get("/").status_code == 200
    with client.session_transaction() as cookie:
        uid = cookie["user_id"]
    assert client.patch("/api/archives/consent", headers=ORIGIN_HEADERS,
                        json={"enabled": True}).json == {"enabled": True}
    captured = capture_logical(monkeypatch)
    sid = bootstrap(client, page=f"b025-d163-{run}")
    logical = next(item for item in captured if item.id == sid)
    try:
        with connect(client, origin) as ws:
            open_session(ws, sid, audio_output=audio, streaming=streaming)
            target, collected, texts, receipts = run_brief_turn(
                ws, sid, f"d163-in-{run}", "今天想随便聊聊。", audio=audio,
                receipt_state=receipt_state)
            assert [item["text"] for item in texts] == THREE_SENTENCES
            delivered = [(item["sentence_id"], item["text"]) for item in texts]
            assert len({item[0] for item in delivered}) == 3
            assert receipts == [(item[0], receipt_state) for item in delivered]

            before_history = [(row["role"], row["text"], row.get("turn_id"))
                              for row in list(logical.history)]
            before_export = client.get(f"/api/archives/{sid}")
            assert before_export.status_code == 200
            before_body = before_export.get_json()
            assert [(item["sentence_id"], item["text"])
                    for item in before_body["turns"][0]["sentences"]] == delivered
            before_ops = list(ops)
            before_db = db_rows(app.config["MEMORY_DB"],
                                "SELECT sentences FROM conv_archive_turns WHERE uid=? AND sid=?",
                                (uid, sid))
            assert len(before_db) == 1
            assert [(item["sentence_id"], item["text"])
                    for item in json.loads(before_db[0][0])] == delivered

            fake_id = uuid4().hex
            assert fake_id not in {item[0] for item in delivered}
            send(ws, sid, "reply.playback", turn_id=target, sentence_id=fake_id,
                 state=receipt_state, t_ms=90)
            for index, (sentence_id, _text) in enumerate(delivered):
                send(ws, sid, "reply.playback", turn_id=target,
                     sentence_id=sentence_id, state=receipt_state, t_ms=91 + index)
            after_events = []
            end = time.monotonic() + 0.35
            while time.monotonic() < end:
                message = poll(ws, sid, timeout=0.05)
                if message is not None:
                    after_events.append(message)
            assert not [item for item in after_events if item["type"] == "session.error"]
            assert not [item for item in after_events if item["type"] == "reply.text"]

            after_history = [(row["role"], row["text"], row.get("turn_id"))
                             for row in list(logical.history)]
            after_export = client.get(f"/api/archives/{sid}")
            assert after_export.status_code == 200
            after_body = after_export.get_json()
            after_db = db_rows(app.config["MEMORY_DB"],
                               "SELECT sentences FROM conv_archive_turns WHERE uid=? AND sid=?",
                               (uid, sid))
            assert len(after_db) == 1
            after_sentences = [(item["sentence_id"], item["text"])
                               for item in json.loads(after_db[0][0])]
            assert after_sentences == delivered
            assert after_body == before_body
            assert after_history == before_history
            assert [(item["sentence_id"], item["text"])
                    for item in after_body["turns"][0]["sentences"]] == delivered
            assert pending_snapshot(logical) == {}
            assert ops == before_ops
            sentence_ops = [(args, result) for op, args, result in ops
                            if op == "archive_sentence"]
            assert len(sentence_ops) == 3
            assert all(result is True for _args, result in sentence_ops)
            assert [args[2] for args, _result in sentence_ops] == [
                item[0] for item in delivered]
            assert [args[3] for args, _result in sentence_ops] == [
                item[1] for item in delivered]
            assert all(fake_id not in str(args) for _op, args, _result in ops)
            turn_ops = [(args, result) for op, args, result in ops
                        if op == "archive_turn"]
            assert len(turn_ops) == 1 and turn_ops[0][1] is True
            assert turn_ops[0][0] == (sid, target, "今天想随便聊聊。")

            requests = provider.stream_requests if streaming else provider.generate_requests
            assert len(requests) == 1
            assert requests[0]["reply_mode"] != "extended"
            assert requests[0]["reply_style"]["max_sentences"] == 3
            if streaming:
                assert len(provider.review_requests) >= 3
                assert provider.generate_requests == []
            else:
                assert len(provider.review_requests) == 1
                assert provider.review_requests[0][1]["sentences"] == THREE_SENTENCES
            assert provider.decisions == ["approved_stream" if streaming else "approved"]
            print(f"[B025] D163 run={run} streaming={streaming} audio={audio} "
                  f"delivered=3 receipts=3 spoof_rejected=True replays_ignored=True "
                  f"history_rows={len(after_history)} archived_sentences=3 ops_unchanged=True")
    finally:
        release = getattr(provider, "gate", None)
        if release is not None:
            release.set()


# ---------------------------------------------------------------------------
# D164: revoking consent while the archive transaction is delayed must clear
# all archive state at once; releasing the delayed transaction and delivering
# the three late receipts (10-12) plus a replayed 9th receipt cannot restore
# the archive or touch another user's archive.
# ---------------------------------------------------------------------------

D164_RUNS = [
    {"audio": False, "delay": "turn_before", "receipt": "shown"},
    {"audio": True, "delay": "turn_after", "receipt": "ended"},
    {"audio": False, "delay": "sentence_flush", "receipt": "shown"},
]


def seed_outsider(app):
    outsider = app.test_client()
    assert outsider.get("/").status_code == 200
    with outsider.session_transaction() as cookie:
        uid_out = cookie["user_id"]
    store = app.extensions["psyche_memory"]
    assert store.set_archive_consent(uid_out, True) is True
    assert store.start_archive_session(uid_out, "other-sid") is True
    assert store.archive_turn(uid_out, "other-sid", "other-turn", "别人的对话原文。") is True
    assert store.archive_sentence(uid_out, "other-sid", "other-turn", "other-s1",
                                  "别人的第一句。") is True
    assert store.archive_sentence(uid_out, "other-sid", "other-turn", "other-s2",
                                  "别人的第二句。") is True
    before = outsider.get("/api/archives/other-sid")
    assert before.status_code == 200
    before_body = before.get_json()
    assert len(before_body["turns"]) == 1
    assert len(before_body["turns"][0]["sentences"]) == 2
    return outsider, uid_out, before_body


@pytest.mark.parametrize("run", [0, 1, 2])
def test_d164_revocation_isolation_with_delayed_archive_and_late_receipts(
        app, media, origin, monkeypatch, run):
    case = D164_RUNS[run]
    audio, delay_kind, receipt_state = case["audio"], case["delay"], case["receipt"]
    assert len(TWELVE_SENTENCES) == 12 and len(set(TWELVE_SENTENCES)) == 12
    assert all(len(sentence) == 40 for sentence in TWELVE_SENTENCES)
    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    if audio:
        media.synthesize = make_synth
    outsider, uid_out, other_before = seed_outsider(app)
    store = app.extensions["psyche_memory"]
    gate = threading.Event()
    provider = ScriptedProvider(store, TWELVE_SENTENCES, gate=gate, gate_index=9)
    configure_service(provider, True)

    entered, release = threading.Event(), threading.Event()
    holder = {"sid": None}
    ops = []
    state = {"triggered": False, "sentence_calls": 0}
    original_op = service.archive_operation

    def delayed_op(op, user_id, *args):
        target_sid = holder["sid"]
        if (op == "archive_turn" and delay_kind in ("turn_before", "turn_after")
                and not state["triggered"] and args and args[0] == target_sid):
            state["triggered"] = True
            if delay_kind == "turn_before":
                entered.set()
                assert release.wait(15), "archive release timed out"
                result = original_op(op, user_id, *args)
            else:
                result = original_op(op, user_id, *args)
                entered.set()
                assert release.wait(15), "archive release timed out"
            ops.append((op, args, result))
            return result
        if (op == "archive_sentence" and delay_kind == "sentence_flush"
                and args and args[0] == target_sid):
            state["sentence_calls"] += 1
            if state["sentence_calls"] == 3 and not state["triggered"]:
                state["triggered"] = True
                entered.set()
                assert release.wait(15), "archive release timed out"
                result = original_op(op, user_id, *args)
                ops.append((op, args, result))
                return result
        result = original_op(op, user_id, *args)
        if op in ("archive_turn", "archive_sentence"):
            ops.append((op, args, result))
        return result

    monkeypatch.setattr(service, "archive_operation", delayed_op)
    owner = app.test_client()
    assert owner.get("/").status_code == 200
    with owner.session_transaction() as cookie:
        uid = cookie["user_id"]
    assert owner.patch("/api/archives/consent", headers=ORIGIN_HEADERS,
                       json={"enabled": True}).json == {"enabled": True}
    captured = capture_logical(monkeypatch)
    sid = bootstrap(owner, page=f"b025-d164-{run}")
    holder["sid"] = sid
    logical = next(item for item in captured if item.id == sid)
    ws = None
    connection = None
    revoke_thread = None
    turn_ref = None
    try:
        connection = connect(owner, origin)
        ws = connection.__enter__()
        open_session(ws, sid, audio_output=audio, streaming=True)
        send(ws, sid, "input.text", input_id=f"d164-in-{run}", text=D164_INPUT)
        target = None
        texts = []
        seen_ids = set()
        audio_last = set()
        acked = 0
        first9_acked = False
        late_released = False
        end = time.monotonic() + 30.0
        # Phase 1: deliver and acknowledge sentences 1-9 while the stream is
        # paused at the 10th sentence.
        while time.monotonic() < end and not first9_acked:
            message = poll(ws, sid, timeout=0.05)
            if message is None:
                if target is not None and len(pending_snapshot(logical)) == 9:
                    first9_acked = True
                continue
            if (message["type"] == "turn.state" and message["state"] == "preparing"
                    and message.get("input_id") == f"d164-in-{run}"):
                target = message["turn_id"]
            if (message["type"] == "reply.text" and message.get("turn_id") == target
                    and message["sentence_id"] not in seen_ids):
                seen_ids.add(message["sentence_id"])
                texts.append(message)
            if (message["type"] == "reply.audio" and message.get("turn_id") == target
                    and message.get("is_last")):
                audio_last.add(message["sentence_id"])
            if target is not None:
                while acked < min(9, len(texts)):
                    item = texts[acked]
                    if receipt_state == "ended" and item["sentence_id"] not in audio_last:
                        break
                    send(ws, sid, "reply.playback", turn_id=target,
                         sentence_id=item["sentence_id"], state=receipt_state,
                         t_ms=10 + acked)
                    acked += 1
            if (target is not None and acked == 9 and len(pending_snapshot(logical)) == 9):
                first9_acked = True
        assert first9_acked, f"first nine not acked: texts={len(texts)} acked={acked}"
        assert len(texts) == 9
        assert len(pending_snapshot(logical)) == 9
        turn_ref = logical.active
        assert turn_ref is not None and turn_ref.id == target
        # Phase 2: let the final three sentences generate; the archive
        # transaction is delayed while these three receipts are still absent.
        gate.set()
        while time.monotonic() < end and len(texts) < 12:
            message = poll(ws, sid, timeout=0.05)
            if message is None:
                continue
            if (message["type"] == "reply.text" and message.get("turn_id") == target
                    and message["sentence_id"] not in seen_ids):
                seen_ids.add(message["sentence_id"])
                texts.append(message)
            if (message["type"] == "reply.audio" and message.get("turn_id") == target
                    and message.get("is_last")):
                audio_last.add(message["sentence_id"])
        assert len(texts) == 12
        assert [item["text"] for item in texts] == TWELVE_SENTENCES
        delivered = [(item["sentence_id"], item["text"]) for item in texts]
        assert wait_until(entered.is_set, timeout=10.0), "archive delay was not entered"
        assert state["triggered"] is True
        assert [item[0] for item in db_rows(
            app.config["MEMORY_DB"], "SELECT sid FROM conv_archive_sessions WHERE uid=?", (uid,))] == [sid]

        # Phase 3: revoke consent and read the archive list while the delayed
        # archive transaction is still blocked.
        revoke_result = {}

        def revoke():
            try:
                revoke_result["response"] = owner.patch(
                    "/api/archives/consent", headers=ORIGIN_HEADERS,
                    json={"enabled": False})
            except BaseException as exc:  # pragma: no cover - surfaced below
                revoke_result["error"] = exc

        revoke_thread = threading.Thread(target=revoke, name="d164-revoke")
        revoke_thread.start()
        revoke_thread.join(timeout=3.0)
        assert not revoke_thread.is_alive(), (
            "consent revocation blocked on the delayed archive lock")
        assert "error" not in revoke_result, revoke_result.get("error")
        response = revoke_result["response"]
        assert response.status_code == 200 and response.get_json() == {"enabled": False}
        assert owner.get("/api/archives/consent").get_json() == {"enabled": False}
        assert owner.get("/api/archives").get_json() == {"items": []}
        missing = owner.get(f"/api/archives/{sid}")
        assert missing.status_code == 404
        assert db_rows(app.config["MEMORY_DB"],
                       "SELECT COUNT(*) FROM conv_archive_sessions WHERE uid=?", (uid,)) == [(0,)]
        assert db_rows(app.config["MEMORY_DB"],
                       "SELECT COUNT(*) FROM conv_archive_turns WHERE uid=?", (uid,)) == [(0,)]
        assert db_rows(app.config["MEMORY_DB"],
                       "SELECT COUNT(*) FROM conv_archive_summaries WHERE uid=?", (uid,)) == [(0,)]
        assert wait_until(lambda: logical.archive_enabled is False, timeout=1.0)
        # The WebSocket loop is still blocked inside the delayed archive call
        # and holds logical.lock, so read the revoked pending map lock-free.
        assert len(logical.archive_pending) == 0

        # Phase 4: release the delayed transaction, wait for any pending audio
        # of sentences 10-12, then deliver the late receipts and replay the
        # ninth receipt.
        release.set()
        if audio:
            end_audio = time.monotonic() + 8.0
            while time.monotonic() < end_audio and not {item[0] for item in delivered} <= audio_last:
                message = poll(ws, sid, timeout=0.05)
                if (message is not None and message["type"] == "reply.audio"
                        and message.get("turn_id") == target and message.get("is_last")):
                    audio_last.add(message["sentence_id"])
            assert audio_last >= {item[0] for item in delivered}, (
                f"late audio not delivered: {len(audio_last)}")
        late_receipts = []
        for index in range(9, 12):
            sentence_id, _text = delivered[index]
            send(ws, sid, "reply.playback", turn_id=target, sentence_id=sentence_id,
                 state=receipt_state, t_ms=100 + index)
            late_receipts.append(sentence_id)
        send(ws, sid, "reply.playback", turn_id=target, sentence_id=delivered[8][0],
             state=receipt_state, t_ms=120)
        late_receipts.append(delivered[8][0])
        end = time.monotonic() + 15.0
        ready = False
        while time.monotonic() < end and not ready:
            message = poll(ws, sid, timeout=0.05)
            if message is None:
                continue
            if (message["type"] == "session.error"
                    or (message["type"] == "turn.state" and message["state"] == "ready"
                        and message.get("turn_id") == target)):
                if message["type"] == "session.error":
                    raise AssertionError(f"unexpected session.error: {message}")
                ready = True
        assert ready, "turn did not become ready after late receipts"
        assert wait_until(lambda: pending_snapshot(logical) == {}, timeout=2.0)
        assert logical.archive_enabled is False
        assert turn_ref.archived is False
        assert turn_ref.archived_sentences <= {item[0] for item in delivered[:9]}

        # Final archive isolation checks.
        assert owner.get("/api/archives").get_json() == {"items": []}
        assert owner.get(f"/api/archives/{sid}").status_code == 404
        for table in ("conv_archive_sessions", "conv_archive_turns", "conv_archive_summaries"):
            assert db_rows(app.config["MEMORY_DB"],
                           f"SELECT COUNT(*) FROM {table} WHERE uid=?", (uid,)) == [(0,)]
        assert db_rows(app.config["MEMORY_DB"],
                       "SELECT enabled FROM conv_archive_consent WHERE uid=?", (uid,)) == [(0,)]
        late_ids = {entry[0] for entry in delivered[9:]}
        assert not [(op, args, result) for op, args, result in ops
                    if op == "archive_sentence" and args[2] in late_ids], ops
        replay_count = len([1 for op, args, _result in ops
                            if op == "archive_sentence" and args[2] == delivered[8][0]])
        assert replay_count == 0
        if delay_kind == "sentence_flush":
            assert state["sentence_calls"] == 3, state
        else:
            assert len([1 for op, _args, _result in ops if op == "archive_sentence"]) == 0

        # Another user's archive is byte-for-byte unchanged and still reachable.
        other_after = outsider.get("/api/archives/other-sid")
        assert other_after.status_code == 200
        assert other_after.get_json() == other_before
        other_list = outsider.get("/api/archives").get_json()["items"]
        assert any(item["session_id"] == "other-sid" for item in other_list)
        assert db_rows(app.config["MEMORY_DB"],
                       "SELECT COUNT(*) FROM conv_archive_turns WHERE uid=?", (uid_out,)) == [(1,)]
        assert [(row["sentence_id"], row["text"]) for row in other_after.get_json()["turns"][0]["sentences"]] == [
            ("other-s1", "别人的第一句。"), ("other-s2", "别人的第二句。")]
        print(f"[B025] D164 run={run} audio={audio} delay={delay_kind} "
              f"receipt={receipt_state} delivered=12 late=3 replay=1 revoke_status=200 "
              f"list_zero=True export_404=True db_zero=True archived={turn_ref.archived} "
              f"other_unchanged=True archived_sentence_ops="
              f"{len([1 for op, _a, _r in ops if op == 'archive_sentence'])}")
    finally:
        gate.set()
        release.set()
        if revoke_thread is not None and revoke_thread.is_alive():
            revoke_thread.join(timeout=5.0)
        if connection is not None:
            connection.__exit__(None, None, None)
        elif ws is not None and ws.connected:
            ws.close()
