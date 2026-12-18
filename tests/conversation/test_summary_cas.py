from contextlib import closing
import json
import sqlite3

import pytest

from conversation.fixture_memory import DictMemoryStore
from conversation.memory import MemoryStore


def _goals(text, turn_id):
    return {"goals": [{"text": text, "turn_ids": [turn_id], "ts": 1.0}]}


@pytest.mark.parametrize("storage", [MemoryStore, DictMemoryStore])
def test_matching_summary_snapshot_accepts_the_model_replacement(tmp_path, storage):
    store = storage(tmp_path / "memory.sqlite") if storage is MemoryStore else storage()
    with closing(store):
        draft = store.save_summary("user", "session", _goals("准备报告", "T10"),
                                   window_end_turn="T10", source_count=10)
        model_result = store.save_summary(
            "user", "session", _goals("完成报告初稿", "T10"),
            window_end_turn="T10", source_count=10, expected_snapshot=draft,
        )
        assert model_result["revision"] == 2
        assert store.read_summary("user", "session") == model_result


def test_matching_revision_alone_does_not_authorize_an_old_model_result(tmp_path):
    path = tmp_path / "memory.sqlite"
    with closing(MemoryStore(path)) as background, closing(MemoryStore(path)) as foreground:
        fields = _goals("准备报告", "T10")
        before = background.save_summary("user", "session", fields, window_end_turn="T10",
                                         source_count=10, updated_at=1.0)
        newer = foreground.save_summary("user", "session", fields, window_end_turn="T20",
                                        source_count=20, updated_at=1.0)
        assert newer["revision"] == before["revision"]
        assert background.save_summary(
            "user", "session", _goals("完成报告初稿", "T10"),
            window_end_turn="T10", source_count=10, expected_snapshot=before,
        ) is None
        assert foreground.read_summary("user", "session") == newer


def test_guarded_save_after_delete_does_not_create_a_summary(tmp_path):
    path = tmp_path / "memory.sqlite"
    with closing(MemoryStore(path)) as background, closing(MemoryStore(path)) as foreground:
        fields = _goals("准备报告", "T10")
        before = background.save_summary("user", "session", fields, window_end_turn="T10",
                                         source_count=10)
        other = foreground.save_summary("other", "session", fields, window_end_turn="T10",
                                        source_count=10)
        foreground.delete_summary("user", "session")
        assert background.save_summary(
            "user", "session", _goals("完成报告初稿", "T10"),
            window_end_turn="T10", source_count=10, expected_snapshot=before,
        ) is None
        assert foreground.read_summary("other", "session") == other
    with closing(MemoryStore(path)) as reopened:
        assert reopened.read_summary("user", "session") is None


@pytest.mark.parametrize("storage", [MemoryStore, DictMemoryStore])
def test_first_refresh_compares_snapshot_absence_and_scope(tmp_path, storage):
    store = storage(tmp_path / "memory.sqlite") if storage is MemoryStore else storage()
    with closing(store):
        previous, fence = store.begin_summary_refresh("user", "session")
        assert previous is None
        assert store.save_summary(
            "other", "session", _goals("准备报告", "T10"),
            expected_snapshot=previous, refresh_fence=fence, turn_seq=10,
        ) is None
        assert store.save_summary(
            "user", "session", _goals("准备新的报告", "T20"),
            expected_snapshot=previous, refresh_fence=fence, turn_seq=20,
        )
        assert store.save_summary(
            "user", "session", _goals("准备旧的报告", "T10"),
            expected_snapshot=previous, refresh_fence=fence, turn_seq=10,
        ) is None


@pytest.mark.parametrize(
    ("new_position", "old_position"),
    [
        ({"turn_seq": 20, "turn_ts": 1.0}, {"turn_seq": 10, "turn_ts": 2.0}),
        ({"turn_ts": 2.0}, {"turn_ts": 1.0}),
    ],
)
def test_older_job_waiting_to_start_cannot_replace_the_current_summary(
        tmp_path, new_position, old_position):
    path = tmp_path / "memory.sqlite"
    # The newer turn's ID sorts before the old ID and its source count is lower.
    with closing(MemoryStore(path)) as current_store:
        snapshot, fence = current_store.begin_summary_refresh("user", "session")
        current = current_store.save_summary(
            "user", "session", _goals("准备新的报告", "T1"), window_end_turn="T1", source_count=9,
            expected_snapshot=snapshot, refresh_fence=fence, **new_position,
        )
        assert current is not None
    with closing(MemoryStore(path)) as old_store:
        snapshot, fence = old_store.begin_summary_refresh("user", "session")
        assert snapshot == current
        assert old_store.save_summary(
            "user", "session", _goals("准备旧的报告", "T99"), window_end_turn="T99", source_count=10,
            expected_snapshot=snapshot, refresh_fence=fence, **old_position,
        ) is None
        assert old_store.read_summary("user", "session") == current


def test_empty_summary_retirement_blocks_waiting_and_queued_jobs_after_restart(tmp_path):
    path = tmp_path / "memory.sqlite"
    fields = _goals("准备报告", "T10")
    with closing(MemoryStore(path)) as store:
        waiting, waiting_fence = store.begin_summary_refresh("user", "session")
        assert waiting is None
        store.delete_summary("user", "session")
    with closing(MemoryStore(path)) as reopened:
        queued, queued_fence = reopened.begin_summary_refresh("user", "session")
        assert queued is None
        for snapshot, fence in ((waiting, waiting_fence), (queued, queued_fence)):
            assert reopened.save_summary(
                "user", "session", fields, expected_snapshot=snapshot, refresh_fence=fence, turn_seq=10,
            ) is None
        assert reopened.read_summary("user", "session") is None
        fresh, fresh_fence = reopened.begin_summary_refresh("user", "new-session")
        assert reopened.save_summary(
            "user", "new-session", fields, expected_snapshot=fresh, refresh_fence=fresh_fence, turn_seq=1,
        )
        # Ending the logical session also blocks direct writes to that ID.
        assert reopened.save_summary("user", "session", fields) is None
        snapshot, fence = reopened.begin_summary_refresh("user", "session")
        assert reopened.save_summary(
            "user", "session", fields, expected_snapshot=snapshot, refresh_fence=fence, turn_seq=20,
        ) is None


def test_legacy_summary_provenance_defaults_false_and_only_trusted_writes_enable_it(tmp_path):
    path = tmp_path / "memory.sqlite"
    fields = _goals("准备报告", "T10")
    with closing(sqlite3.connect(path)) as legacy:
        legacy.execute("""CREATE TABLE conv_summaries(
            uid TEXT, sid TEXT, revision INTEGER NOT NULL, fields TEXT NOT NULL,
            window_end_turn TEXT, source_count INTEGER NOT NULL, updated_at REAL NOT NULL,
            PRIMARY KEY(uid,sid))""")
        legacy.execute("INSERT INTO conv_summaries VALUES(?,?,?,?,?,?,?)",
                       ("user", "session", 1, json.dumps(fields), "T10", 10, 1.0))
        legacy.commit()
    with closing(MemoryStore(path)) as store:
        before, fence = store.begin_summary_refresh("user", "session")
        assert before["provenance_verified"] is False
        verified = store.save_summary(
            "user", "session", fields, window_end_turn="T10", source_count=10,
            updated_at=1.0, expected_snapshot=before, refresh_fence=fence,
            provenance_verified=True,
        )
        assert verified["provenance_verified"] is True
        assert store.read_summary("user", "session") == verified


def test_provenance_flag_is_part_of_the_expected_snapshot(tmp_path):
    fields = _goals("准备报告", "T10")
    with closing(MemoryStore(tmp_path / "memory.sqlite")) as store:
        options = {"window_end_turn": "T10", "source_count": 10, "updated_at": 1.0}
        before = store.save_summary("user", "session", fields, **options)
        verified = store.save_summary("user", "session", fields, provenance_verified=True, **options)
        assert verified["revision"] == before["revision"]
        assert store.save_summary(
            "user", "session", _goals("准备新报告", "T10"), expected_snapshot=before, **options,
        ) is None
        assert store.read_summary("user", "session") == verified
