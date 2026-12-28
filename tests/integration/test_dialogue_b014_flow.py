"""B014 D014/D015/D016/D018/D019: draft discard, isolation, versions, delete and expiry.

Real Flask app + MemoryStore + conversation service.  Every request goes
through the production HTTP routes or service entry; no network is involved.
"""
from __future__ import annotations

import copy
import sqlite3
import time
from contextlib import contextmanager

import pytest

from app import create_app
from conversation import service
from conversation.memory import DomainError, MemoryStore

ORIGIN = {"Origin": "http://localhost"}


def make_app(db_path):
    return create_app({
        "TESTING": True,
        "SECRET_KEY": "t030-test-key",
        "MEMORY_DB": db_path,
        "AVATAR_ROOT": db_path.parent,
        "DIALOGUE_PROVIDER": False,
    })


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


def user_id(client):
    with client.session_transaction() as cookie:
        return cookie["user_id"]


def db_snapshot(db_path):
    out = {}
    connection = sqlite3.connect(db_path)
    connection.row_factory = sqlite3.Row
    try:
        names = {row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")}
        for name in ("conv_sources", "conv_memories", "conv_drafts",
                     "conv_archive_consent", "conv_archive_sessions", "conv_archive_turns"):
            if name in names:
                out[name] = [dict(row) for row in connection.execute(
                    f"SELECT * FROM {name} ORDER BY rowid")]
            else:
                out[name] = []
    finally:
        connection.close()
    return out


def seed_saved(app, uid, *, text="记住叫我小舟。", authorized="叫我小舟。",
               value="叫我小舟。", sid="B014-seed", turn="B014-turn",
               input_id="B014-input", request_id="B014-save", expires_at=None):
    store = app.extensions["psyche_memory"]
    store.record_source(uid, sid, turn, input_id, text,
                        save_authorized=True, authorized_text=authorized)
    command = {
        "op": "save", "request_id": request_id, "session_id": sid,
        "source_turn_id": turn, "kind": "preference", "value": value,
    }
    if expires_at is not None:
        command["expires_at"] = expires_at
    return store.apply_memory(uid, command)


def seed_draft(app, uid, *, source_text="把‘叫我小舟’整理成待确认的记忆。",
               draft_text="叫我小舟。", kind="preference", sid="B014-draft",
               turn="B014-draft-turn", input_id="B014-draft-input",
               request_id="B014-propose", expires_at=None):
    ctx = {"user_id": uid, "session_id": sid, "turn_id": turn, "input_id": input_id}
    service.record_source(ctx, source_text)
    command = {
        "op": "propose", "request_id": request_id, "session_id": sid,
        "source_turn_id": turn, "kind": kind, "text": draft_text,
    }
    if expires_at is not None:
        command["expires_at"] = expires_at
    return service.apply_memory(uid, command)["draft_id"]


@pytest.mark.parametrize("run", [0, 1])
def test_d014_discarded_draft_rejects_late_confirm_and_source_reuse(tmp_path, run):
    db_path = tmp_path / f"b014-d014-{run}.sqlite"
    with flask_app(db_path) as app:
        client = app.test_client()
        assert client.get("/").status_code in (200, 302)
        uid = user_id(client)
        draft_text = "叫我小舟。" if run == 0 else "下次聊摄影。"
        kind = "preference" if run == 0 else "follow_up"
        source_text = ("把‘叫我小舟’整理成待确认的记忆。" if run == 0
                       else "把‘下次聊摄影’整理成待确认的记忆。")
        sid, turn = f"D014-s-{run}", f"D014-t-{run}"
        draft_id = seed_draft(
            app, uid, source_text=source_text, draft_text=draft_text, kind=kind,
            sid=sid, turn=turn, input_id=f"D014-i-{run}", request_id=f"D014-p-{run}")
        before = db_snapshot(db_path)
        assert before["conv_memories"] == []
        assert [row["status"] for row in before["conv_drafts"]] == ["pending"]

        discarded = client.delete(f"/api/memory-drafts/{draft_id}", headers=ORIGIN)
        assert discarded.status_code == 204
        assert discarded.data == b""
        after_discard = db_snapshot(db_path)
        assert after_discard["conv_drafts"][0]["status"] == "discarded"
        assert after_discard["conv_drafts"][0]["text"] == ""
        assert after_discard["conv_memories"] == []

        late = client.post(f"/api/memory-drafts/{draft_id}/confirm",
                           json={"text": draft_text}, headers=ORIGIN)
        assert late.status_code == 409
        assert late.json["error"]["code"] == "CONFLICT"
        late_again = client.post(f"/api/memory-drafts/{draft_id}/confirm",
                                 json={"text": draft_text}, headers=ORIGIN)
        assert late_again.status_code == 409

        with pytest.raises(DomainError) as caught:
            app.extensions["psyche_memory"].apply_memory(uid, {
                "op": "save", "request_id": f"D014-late-save-{run}",
                "session_id": sid, "source_turn_id": turn,
                "kind": kind, "value": draft_text,
            })
        assert (caught.value.status, caught.value.code, caught.value.retryable) == (
            403, "SAVE_NOT_AUTHORIZED", False)

        items = client.get("/api/memories").json["items"]
        assert items == []
        final = db_snapshot(db_path)
        assert final["conv_memories"] == []
        assert [row["status"] for row in final["conv_drafts"]] == ["discarded"]
        assert final["conv_sources"][0]["authorized_text"] is None
        assert [204, 409, 409, 403] == [discarded.status_code, late.status_code,
                                       late_again.status_code, caught.value.status]


@pytest.mark.parametrize("run", [0, 1])
def test_d015_other_account_gets_404_and_original_records_stay_unchanged(tmp_path, run):
    db_path = tmp_path / f"b014-d015-{run}.sqlite"
    with flask_app(db_path) as app:
        owner = app.test_client()
        assert owner.get("/").status_code in (200, 302)
        uid = user_id(owner)
        store = app.extensions["psyche_memory"]
        draft_id = seed_draft(
            app, uid, draft_text="叫我小舟。", sid="D015-draft", turn="D015-dt",
            input_id="D015-di", request_id="D015-p")
        saved = seed_saved(
            app, uid, text="记住叫我小舟。", authorized="叫我小舟。", value="叫我小舟。",
            sid="D015-save", turn="D015-st", input_id="D015-si", request_id="D015-r")
        memory_id = saved["memory_id"]
        assert store.set_archive_consent(uid, True) is True
        assert store.start_archive_session(uid, "D015-arch") is True
        assert store.archive_turn(uid, "D015-arch", "D015-a1", "这是归档的合成内容。") is True
        before = db_snapshot(db_path)

        other = app.test_client()
        assert other.get("/").status_code in (200, 302)
        other_uid = user_id(other)
        assert other_uid != uid
        assert other.get("/api/memories").json["items"] == []
        assert other.get("/api/archives").json["items"] == []

        edited = "改过的草稿。" if run == 0 else "叫我小舟。"
        attempts = {}
        confirm = other.post(f"/api/memory-drafts/{draft_id}/confirm",
                             json={"text": edited}, headers=ORIGIN)
        if run == 0:
            archive = other.get("/api/archives/D015-arch")
            delete = other.delete(f"/api/memories/{memory_id}", headers=ORIGIN)
            order = ["confirm", "archive", "delete"]
        else:
            delete = other.delete(f"/api/memories/{memory_id}", headers=ORIGIN)
            archive = other.get("/api/archives/D015-arch")
            confirm = other.post(f"/api/memory-drafts/{draft_id}/confirm",
                                 json={"text": edited}, headers=ORIGIN)
            order = ["delete", "archive", "confirm"]
        attempts.update({"confirm": confirm.status_code,
                         "archive": archive.status_code,
                         "delete": delete.status_code})
        assert attempts == {"confirm": 404, "archive": 404, "delete": 404}
        for response in (confirm, archive, delete):
            assert response.json["error"]["code"] == "NOT_FOUND"

        # The owner's records and version are untouched, and the other account
        # still owns nothing.
        assert db_snapshot(db_path) == before
        assert owner.get("/api/memories").json["items"] == [
            {"memory_id": memory_id, "kind": "preference",
             "text": "叫我小舟。", "revision": 1}]
        exported = owner.get("/api/archives/D015-arch")
        assert exported.status_code == 200
        assert exported.json["turns"][0]["text"] == "这是归档的合成内容。"
        assert other.get("/api/memories").json["items"] == []
        assert other.get("/api/archives").json["items"] == []
        assert order in (["confirm", "archive", "delete"], ["delete", "archive", "confirm"])


@pytest.mark.parametrize("run", [0, 1])
def test_d016_patch_version_conflict_and_cross_category_rejected(tmp_path, run):
    db_path = tmp_path / f"b014-d016-{run}.sqlite"
    with flask_app(db_path) as app:
        client = app.test_client()
        assert client.get("/").status_code in (200, 302)
        uid = user_id(client)
        saved = seed_saved(
            app, uid, text="记住叫我小舟。", authorized="叫我小舟。", value="叫我小舟。",
            sid=f"D016-s-{run}", turn=f"D016-t-{run}", input_id=f"D016-i-{run}",
            request_id=f"D016-r-{run}")
        memory_id = saved["memory_id"]
        assert saved["revision"] == 1

        updated = client.patch(f"/api/memories/{memory_id}",
                               json={"text": "叫我小南。", "revision": 1}, headers=ORIGIN)
        assert updated.status_code == 200
        body = updated.json
        assert body == {"memory_id": memory_id, "kind": "preference",
                        "text": "叫我小南。", "revision": 2}

        stale = client.patch(f"/api/memories/{memory_id}",
                             json={"text": "叫我小北。", "revision": 1}, headers=ORIGIN)
        assert stale.status_code == 409
        assert stale.json["error"]["code"] == "REVISION_CONFLICT"

        cross = client.patch(f"/api/memories/{memory_id}",
                             json={"text": "语速慢一点。", "revision": 2}, headers=ORIGIN)
        assert cross.status_code == 400
        assert cross.json["error"]["code"] == "INVALID_ARGUMENT"

        items = client.get("/api/memories").json["items"]
        assert items == [{"memory_id": memory_id, "kind": "preference",
                          "text": "叫我小南。", "revision": 2}]
        snapshot = db_snapshot(db_path)
        assert len(snapshot["conv_memories"]) == 1
        row = snapshot["conv_memories"][0]
        assert (row["text"], row["revision"], row["status"], row["slot"]) == (
            "叫我小南。", 2, "active", "address_name")
        assert snapshot["conv_drafts"] == []


@pytest.mark.parametrize("run", [0, 1, 2])
def test_d018_delete_then_restart_blocks_old_source_replay_and_stale_draft(tmp_path, run):
    db_path = tmp_path / f"b014-d018-{run}.sqlite"
    sid, turn, input_id = f"D018-s-{run}", f"D018-t-{run}", f"D018-i-{run}"
    request_id = f"D018-save-{run}"
    app1 = make_app(db_path)
    draft_id = None
    try:
        client = app1.test_client()
        assert client.get("/").status_code in (200, 302)
        uid = user_id(client)
        store = app1.extensions["psyche_memory"]
        # Register the source first, then save through the same transaction path.
        store.record_source(uid, sid, turn, input_id, "记住叫我小舟。",
                            save_authorized=True, authorized_text="叫我小舟。")
        saved = store.apply_memory(uid, {
            "op": "save", "request_id": request_id, "session_id": sid,
            "source_turn_id": turn, "kind": "preference", "value": "叫我小舟。",
        })
        memory_id = saved["memory_id"]
        if run == 2:
            draft_id = seed_draft(
                app1, uid, source_text="把‘叫我阿林’整理成待确认的记忆。",
                draft_text="叫我阿林。", sid=f"D018-d-{run}", turn=f"D018-dt-{run}",
                input_id=f"D018-di-{run}", request_id=f"D018-p-{run}")
            assert db_snapshot(db_path)["conv_drafts"][0]["base_id"] == memory_id

        deleted = client.delete(f"/api/memories/{memory_id}", headers=ORIGIN)
        assert deleted.status_code == 204
        assert client.get("/api/memories").json["items"] == []
        assert db_snapshot(db_path)["conv_memories"][0]["status"] == "deleted"
        app1.extensions["psyche_memory"].close()
    finally:
        try:
            app1.extensions["psyche_memory"].close()
        except Exception:
            pass

    app2 = make_app(db_path)
    try:
        client2 = app2.test_client()
        with client2.session_transaction() as cookie:
            cookie["user_id"] = uid
        store2 = app2.extensions["psyche_memory"]
        before_replay = db_snapshot(db_path)
        assert before_replay["conv_memories"][0]["status"] == "deleted"
        assert before_replay["conv_memories"][0]["text"] == ""
        if run == 2:
            assert before_replay["conv_drafts"][0]["status"] == "discarded"

        replay_request = request_id if run in (0, 2) else f"D018-replay-new-{run}"
        with pytest.raises(DomainError) as caught:
            store2.apply_memory(uid, {
                "op": "save", "request_id": replay_request, "session_id": sid,
                "source_turn_id": turn, "kind": "preference", "value": "叫我小舟。",
            })
        assert (caught.value.status, caught.value.code) == (404, "NOT_FOUND")

        if run == 2:
            late_draft = client2.post(f"/api/memory-drafts/{draft_id}/confirm",
                                      json={"text": "叫我阿林。"}, headers=ORIGIN)
            assert late_draft.status_code == 409
            assert late_draft.json["error"]["code"] == "CONFLICT"
            with pytest.raises(DomainError) as late_source:
                store2.apply_memory(uid, {
                    "op": "save", "request_id": f"D018-late-draft-save-{run}",
                    "session_id": f"D018-d-{run}", "source_turn_id": f"D018-dt-{run}",
                    "kind": "preference", "value": "叫我阿林。",
                })
            assert (late_source.value.status, late_source.value.code) == (
                403, "SAVE_NOT_AUTHORIZED")

        assert client2.get("/api/memories").json["items"] == []
        after_replay = db_snapshot(db_path)
        assert after_replay["conv_memories"][0]["status"] == "deleted"
        assert after_replay["conv_memories"][0]["text"] == ""
        assert len(after_replay["conv_memories"]) == 1
        if run == 2:
            assert after_replay["conv_drafts"][0]["status"] == "discarded"
            assert after_replay["conv_drafts"][0]["text"] == ""
    finally:
        try:
            app2.extensions["psyche_memory"].close()
        except Exception:
            pass
        service.configure()


@pytest.mark.parametrize("run", [0, 1])
def test_d019_expiring_preference_readable_at_9s_gone_at_10s(tmp_path, run):
    db_path = tmp_path / f"b014-d019-{run}.sqlite"
    now = {"t": 1000.0}
    app = make_app(db_path)
    app.extensions["psyche_memory"].close()
    store = MemoryStore(db_path, clock=lambda: now["t"])
    app.extensions["psyche_memory"] = store
    calls = []

    def generator(context):
        calls.append({"text": context.get("text"),
                      "route": context.get("route"),
                      "memories": copy.deepcopy(context.get("memories"))})
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["我还不知道你那边的天气。"], "memory_draft": None}

    def reviewer(context, candidate):
        return True

    service.configure(store=store, generator=generator, reviewer=reviewer)
    try:
        client = app.test_client()
        assert client.get("/").status_code in (200, 302)
        uid = user_id(client)
        expires = 1010.0
        draft = None
        if run == 0:
            store.record_source(uid, "D019-s", "D019-t", "D019-i",
                                "记住叫我小舟。", save_authorized=True,
                                authorized_text="叫我小舟。")
            created = store.apply_memory(uid, {
                "op": "save", "request_id": "D019-save", "session_id": "D019-s",
                "source_turn_id": "D019-t", "kind": "preference",
                "value": "叫我小舟。", "expires_at": expires,
            })
            assert created["revision"] == 1
        else:
            store.record_source(uid, "D019-d", "D019-dt", "D019-di",
                                "把‘叫我小舟’整理成待确认的记忆。")
            draft = store.apply_memory(uid, {
                "op": "propose", "request_id": "D019-propose", "session_id": "D019-d",
                "source_turn_id": "D019-dt", "kind": "preference",
                "text": "叫我小舟。", "expires_at": expires,
            })
            now["t"] = 1000.1
            created = store.apply_memory(uid, {
                "op": "confirm", "request_id": "D019-confirm",
                "draft_id": draft["draft_id"],
            })
            assert created["revision"] == 1

        now["t"] = 1009.0
        items9 = client.get("/api/memories").json["items"]
        assert [item["text"] for item in items9] == ["叫我小舟。"]
        ctx9 = {"user_id": uid, "session_id": "D019-new-9", "turn_id": "D019-turn-9",
                "input_id": "D019-input-9", "background": {}, "history": []}
        service.respond(ctx9, "小舟，今天天气怎么样？", lambda: False)
        assert len(calls) == 1
        assert calls[-1]["route"] == "listen"
        assert [m["text"] for m in calls[-1]["memories"]] == ["叫我小舟。"]

        now["t"] = 1010.0
        items10 = client.get("/api/memories").json["items"]
        assert items10 == []
        ctx10 = {"user_id": uid, "session_id": "D019-new-10", "turn_id": "D019-turn-10",
                 "input_id": "D019-input-10", "background": {}, "history": []}
        service.respond(ctx10, "小舟，今天天气怎么样？", lambda: False)
        assert len(calls) == 2
        assert calls[-1]["route"] == "listen"
        assert calls[-1]["memories"] == []
        assert ctx10["_final_route"] == "listen"
        with pytest.raises(DomainError) as caught:
            if run == 0:
                store.apply_memory(uid, {
                    "op": "save", "request_id": "D019-save", "session_id": "D019-s",
                    "source_turn_id": "D019-t", "kind": "preference",
                    "value": "叫我小舟。", "expires_at": expires,
                })
            else:
                store.apply_memory(uid, {
                    "op": "confirm", "request_id": "D019-confirm-retry",
                    "draft_id": draft["draft_id"],
                })
        assert caught.value.status == 404
        assert client.get("/api/memories").json["items"] == []
    finally:
        try:
            store.close()
        except Exception:
            pass
        try:
            app.extensions["psyche_memory"].close()
        except Exception:
            pass
        service.configure()
