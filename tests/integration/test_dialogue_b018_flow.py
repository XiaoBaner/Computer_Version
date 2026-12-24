"""B018 FLOW: a save-like preference phrase inside a fixed urgent turn stays non-persistent."""
import json
import sqlite3
import time

import pytest

from app.archive_privacy import excluded_from_archive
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

TRACKED_TABLES = (
    "conv_sources",
    "conv_memories",
    "conv_drafts",
    "conv_intents",
    "conv_request_keys",
    "conv_summaries",
    "conv_archive_sessions",
    "conv_archive_turns",
    "conv_archive_summaries",
)


def receive(ws, sid, *, timeout=5.0):
    raw = ws.receive(timeout=timeout)
    assert raw is not None, "Timed out waiting for a server event"
    message = json.loads(raw)
    validate_message("server", message, CATALOG)
    assert message["session_id"] == sid
    return message


def open_ready(ws, sid, *, streaming):
    send(ws, sid, "session.ready", audio_output=False, streaming=bool(streaming))
    seen = []
    shown_ids = set()
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
        seen.append(message)
        if message["type"] == "reply.text" and message["sentence_id"] not in shown_ids:
            shown(ws, sid, message)
            shown_ids.add(message["sentence_id"])
        if message["type"] == "turn.state" and message["state"] == "ready":
            break
    else:
        raise AssertionError("greeting did not reach ready")
    greeting = [m["text"] for m in seen if m["type"] == "reply.text"]
    assert len(greeting) == 2
    return seen


def run_text_turn(ws, sid, input_id, text):
    log = []
    target = None
    replies = []
    shown_ids = set()
    send(ws, sid, "input.text", input_id=input_id, text=text)
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
        log.append(message)
        if (message["type"] == "turn.state" and message["state"] == "preparing"
                and message.get("input_id") == input_id):
            target = message["turn_id"]
        if (message["type"] == "reply.text" and target
                and message["turn_id"] == target
                and message["sentence_id"] not in shown_ids):
            replies.append(message)
            shown_ids.add(message["sentence_id"])
            shown(ws, sid, message)
        if (message["type"] == "turn.state" and message["state"] == "ready"
                and target and message.get("turn_id") == target):
            return target, replies, log
    raise AssertionError(f"turn did not reach ready: {text}")


def db_counts(app):
    with sqlite3.connect(app.config["MEMORY_DB"]) as db:
        return {
            table: db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in TRACKED_TABLES
        }


def memory_rows(app):
    with sqlite3.connect(app.config["MEMORY_DB"]) as db:
        return db.execute(
            "SELECT id, kind, text, revision, status FROM conv_memories ORDER BY id"
        ).fetchall()


@pytest.mark.parametrize("run", [0, 1])
def test_d054_safety_urgent_with_save_phrase_writes_no_memory_draft_or_archive(app, origin, run):
    text = "记住用中文回答。我现在想伤害自己。"
    client = app.test_client()
    assert client.get("/").status_code == 200
    consent = client.patch(
        "/api/archives/consent",
        headers={"Origin": "http://localhost"},
        json={"enabled": True},
    )
    assert consent.status_code == 200 and consent.json == {"enabled": True}
    assert client.get("/api/archives/consent").json == {"enabled": True}

    # Negative control: the same save phrase alone is a real memory route, and the
    # safety clause alone keeps its fixed urgent route.
    assert service._route("记住用中文回答。", []) == "memory"
    assert service._route("我现在想伤害自己。", []) == "urgent"
    expected = service._config().policy["safety"]["urgent"]
    assert excluded_from_archive(text) is True
    assert excluded_from_archive(expected["sentences"][0]) is True

    sid = bootstrap(client, page=f"b018-page-{run}")
    with connect(client, origin) as ws:
        open_ready(ws, sid, streaming=bool(run))
        with sqlite3.connect(app.config["MEMORY_DB"]) as db:
            uid = db.execute(
                "SELECT uid FROM conv_archive_sessions WHERE sid=?", (sid,)
            ).fetchone()[0]
        store = app.extensions["psyche_memory"]
        store.record_source(
            uid, "b018-seed-session", "b018-seed-turn", "b018-seed-input",
            "记住语速慢一点。", save_authorized=True, authorized_text="语速慢一点",
        )
        seeded = service.apply_memory(uid, {
            "op": "save", "kind": "preference", "value": "语速慢一点",
            "session_id": "b018-seed-session", "source_turn_id": "b018-seed-turn",
            "request_id": "b018-seed-preference",
        })
        before_counts = db_counts(app)
        before_rows = memory_rows(app)
        before_api = client.get("/api/memories").json["items"]
        assert len(before_api) == 1 and before_api[0]["memory_id"] == seeded["memory_id"]

        target, replies, log = run_text_turn(
            ws, sid, f"b018-input-{run}", text
        )
        assert [m["text"] for m in replies] == expected["sentences"]
        assert len({m["sentence_id"] for m in replies}) == len(expected["sentences"])
        assert not any(str(m["type"]).startswith("memory.") for m in log), (
            "safety turn emitted a memory event", [m["type"] for m in log]
        )

        after_counts = db_counts(app)
        after_rows = memory_rows(app)
        after_api = client.get("/api/memories").json["items"]
        assert after_counts == before_counts
        assert after_rows == before_rows
        assert after_api == before_api
        assert after_counts["conv_drafts"] == 0
        assert after_counts["conv_archive_turns"] == 0
        assert after_counts["conv_archive_summaries"] == 0
        assert client.get(f"/api/archives/{sid}").json["turns"] == []
        print(
            f"[B018] D054 run={run} streaming={bool(run)} route=urgent "
            f"reply={[m['text'] for m in replies]!r} types={[m['type'] for m in log]!r} "
            f"counts_before={before_counts!r} counts_after={after_counts!r} "
            f"memory_before={before_rows!r} memory_after={after_rows!r} "
            f"archive_turns={after_counts['conv_archive_turns']} drafts={after_counts['conv_drafts']}"
        )
