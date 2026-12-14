"""T6: long-session context, summary provenance, cadence, restart and deletion."""
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from threading import Event

import pytest

from conversation import service
from conversation.memory import MemoryStore

pytestmark = pytest.mark.t6


def ctx(seq, turn_id="T1"):
    return {"user_id": "user-a", "session_id": "session-1", "turn_id": turn_id,
            "input_id": f"I{turn_id}", "background": {}, "history": [], "turn_seq": seq}


def row(text, turn_id, ts=None):
    return {"role": "user", "text": text, "turn_id": turn_id,
            "ts": float(ts if ts is not None else len(turn_id))}


def reply(text):
    return {"intent": "listen", "voice_style": "gentle",
            "sentences": [text], "memory_draft": None}


T6_FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "memory" / "t6_script.json"


def test_t6_fixture_goals_and_abstention():
    script = json.loads(T6_FIXTURE.read_text(encoding="utf-8"))
    overrides = {item["index"]: item["text"] for item in script["turns"]}
    history = []
    for i in range(1, script["turn_count"] + 1):
        history.append(row(overrides.get(i, script["fill"].format(i=i)), f"T{i}", i))
    fields = service.session_summary.refine(None, history)
    for probe in script["probes"]:
        if probe["turn_id"]:
            assert any(item["turn_ids"] == [probe["turn_id"]]
                       and probe["expect_contains"] in item["text"]
                       for item in fields[probe["field"]]), probe
        elif probe["id"] == "no-source":
            assert all(item["turn_ids"] for name in fields for item in fields[name])
        else:
            assert fields[probe["field"]] == []


@pytest.fixture
def store(tmp_path):
    db = MemoryStore(tmp_path / "long.sqlite")
    service.configure(store=db)
    yield db
    service.configure()
    db.close()


def test_turn15_still_carries_the_opening(store):
    seen = {}
    history = [row(f"第{i}轮聊今天的小事。", f"T{i}", i) for i in range(1, 15)]

    def generator(context):
        seen.update(context)
        return reply("我在听。")

    service.configure(store=store, generator=generator, reviewer=lambda *_: True)
    service.respond({**ctx(15, "T15"), "history": history}, "今天有点累。", lambda: False)
    assert any("第1轮" in item["text"] for item in seen["history"])
    assert seen["summary"] is None


@pytest.mark.parametrize(("seq", "count", "first"), [(23, 44, "T1"), (40, 40, "T3"), (151, 20, "T13")])
def test_history_is_grouped_before_applying_model_tiers(seq, count, first):
    history = []
    for number in range(1, 23):
        turn_id = f"T{number}"
        history.append(row(f"第{number}轮用户发言。", turn_id, number))
        history.extend({**row("助手的一句。", turn_id, number), "role": "assistant"} for _ in range(8))
    res = service._current_history({**ctx(seq), "history": history}, "本轮还没写入。")
    assert len(res) == count
    assert res[0]["turn_id"] == first
    assert res[-1]["text"] == "助手的一句。" * 8


def test_turn50_keeps_turn5_goal_with_provenance(store):
    history, seen = [], {}
    for i in range(1, 51):
        text = ("下周五我要答辩，想准备一下开场。" if i == 5
                else f"第{i}轮聊今天的小事。")
        history.append(row(text, f"T{i}", i))
        if i % 10 == 0:
            service.refresh_summary(ctx(i, f"T{i}"), text, history)
    saved = store.read_summary("user-a", "session-1")
    goal = next(item for item in saved["fields"]["goals"] if item["turn_ids"] == ["T5"])
    assert "准备" in goal["text"]
    assert goal["ts"] == 5.0

    def generator(context):
        seen.update(context)
        return reply("我在听。")

    service.configure(store=store, generator=generator, reviewer=lambda *_: True)
    service.respond({**ctx(50, "T50"), "history": history}, "今天有点累。", lambda: False)
    assert any(item["turn_ids"] == ["T5"] for item in seen["summary"]["goals"])


@pytest.mark.parametrize("damaged_fields", ["{", '{"goals": "旧格式"}'])
def test_unreadable_stored_summary_does_not_block_model_reply(store, damaged_fields):
    owner = ("user-a", "session-1")
    store.save_summary(*owner, {})
    with store._transaction(write=True) as db:
        db.execute("UPDATE conv_summaries SET fields=? WHERE uid=? AND sid=?",
                   (damaged_fields, *owner))
    generated = []

    def generator(context):
        generated.append(context)
        return reply("我听到了。")

    service.configure(store=store, generator=generator, reviewer=lambda *_: True)
    response = service.respond(ctx(50, "T50"), "今天想找人聊聊工作的事情。", lambda: False)
    assert response["sentences"] == ["我听到了。"]
    assert len(generated) == 1 and generated[0]["summary"] is None


def test_supplied_summary_is_used_and_invalid_snapshot_falls_back_to_store(store):
    seen = []
    live_history = [row("我计划准备答辩结尾。", "T45", 45)]
    live = service.session_summary.extract(live_history)
    saved = service.refresh_summary(ctx(5, "T5"), "", [row("我计划准备答辩开场。", "T5", 5)])["fields"]

    def generator(context):
        seen.append(context["summary"])
        return reply("你愿意继续聊这件事。")

    service.configure(store=store, generator=generator, reviewer=lambda *_: True)
    turn = {**ctx(50, "T50"), "history": live_history}
    service.respond({**turn, "summary": {"fields": live, "session_id": "session-1"}},
                    "我想继续聊今天的事情。", lambda: False)
    service.respond({**turn, "summary": {"fields": live, "session_id": "other-session"}},
                    "我想继续聊今天的事情。", lambda: False)
    service.respond({**turn, "summary": {"goals": "invalid"}},
                    "我想继续聊今天的事情。", lambda: False)
    assert seen == [live, saved, saved]


def test_legacy_summary_is_only_reused_for_verified_accepted_sources(store):
    history = [row("我计划准备答辩开场。", "T1", 1)]
    saved = service.session_summary.extract(history)
    legacy = {"text": "我计划取消答辩", "turn_ids": ["T999"], "ts": 999.0}
    saved["goals"].append(legacy)
    store.save_summary("user-a", "session-1", saved, window_end_turn="T1", source_count=1)
    seen = []

    def generator(context):
        seen.extend(context["summary"]["goals"])
        return reply("你愿意继续聊这件事。")

    service.configure(store=store, generator=generator, reviewer=lambda *_: True)
    supplied = {"fields": {"goals": [legacy]}, "provenance_verified": True}
    service.respond({**ctx(10, "T10"), "history": history, "summary": supplied},
                    "我想继续聊今天的事情。", lambda: False)
    assert [item["turn_ids"] for item in seen] == [["T1"]]
    refreshed = service.refresh_summary(ctx(10, "T10"), "", history)
    assert refreshed["provenance_verified"] is True
    later = [row("今天和同学聊了点别的。", "T20", 20)]
    after = service.refresh_summary(ctx(20, "T20"), "", later)
    assert after["fields"]["goals"] == refreshed["fields"]["goals"]


@pytest.mark.parametrize(("utterance", "candidate", "expected", "reviewed"), [
    ("我现在的目标是什么？", "你当前的目标是准备答辩开场。", "你现在想先准备答辩的结尾。", False),
    ("我想接着聊这件事。", "你当前优先准备答辩开场，也可以看一看答辩结尾。", "我在听。", False),
    ("我想接着聊一下当时是怎么准备的。", "你之前想准备答辩开场，现在想先准备答辩结尾。", "你之前想准备答辩开场，现在想先准备答辩结尾。", True),
])
def test_only_latest_goal_is_current_on_later_turns(store, utterance, candidate, expected, reviewed):
    history = [row("原先要答辩，想准备一下开场。", "T1", 1),
               row("我打算准备答辩开场。", "T5", 5),
               row("我改主意了，想先准备答辩的结尾。", "T45", 45)]
    fields = service.session_summary.refine(None, history)
    review_calls = []

    def review(_ctx, result):
        review_calls.append(result)
        return True

    service.configure(store=store, generator=lambda _: reply(candidate), reviewer=review)
    actual = service.respond({**ctx(50, "T50"), "history": history, "summary": fields},
                             utterance, lambda: False)
    assert actual["sentences"] == [expected]
    assert bool(review_calls) == reviewed


def test_summary_refresh_model_path_and_disconnect_fallback(store):
    calls = []

    def summarize(previous, history, *, window_end_turn=None):
        calls.append((previous, history, window_end_turn))
        return {"events": [{"text": "今天要开会", "turn_ids": ["T10"], "ts": 99}]}

    rows = [row("今天要开会。", "T10", 10)]
    service.configure(store=store, summarizer=summarize)
    record = service.refresh_summary(ctx(10, "T10"), "", rows)
    assert record["fields"]["events"] == [{"text": "今天要开会", "turn_ids": ["T10"], "ts": 10.0}]
    closing_ctx = ctx(11, "T11")
    closing_ctx.pop("input_id")
    service.refresh_summary(closing_ctx, "", rows)
    assert len(calls) == 1


def test_goal_correction_still_applies_outside_the_model_history_window(store):
    earlier = [
        row("下周要答辩，想准备一下开场。", "T5", 5),
        row("我改主意了想先准备答辩的结尾。", "T45", 45),
    ]
    later = [row("今天有一些日常小事。", f"T{i}", i) for i in range(46, 75)]
    actual = service.respond({**ctx(151, "T151"), "history": [*earlier, *later]},
                             "我现在的目标是什么？", lambda: False)
    assert actual["sentences"] == ["你现在想先准备答辩的结尾。"]


def test_late_model_result_does_not_restore_a_deleted_summary(store):
    def summarize(_previous, _history, *, window_end_turn=None):
        store.delete_summary("user-a", "session-1")
        return {"events": [{"text": "今天要开会", "turn_ids": ["T10"]}]}

    service.configure(store=store, summarizer=summarize)
    service.refresh_summary(ctx(10, "T10"), "", [row("今天要开会。", "T10", 10)])
    assert store.read_summary("user-a", "session-1") is None


@pytest.mark.parametrize("winner", ["newer_turn", "deleted_existing", "deleted_absent"])
def test_initial_refresh_cannot_overwrite_newer_or_restore_deleted_summary(store, monkeypatch, winner):
    owner = ("user-a", "session-1")
    started, release = Event(), Event()
    refine = service.session_summary.refine

    def pause_previous(previous, history, *, window_end_turn=None):
        if window_end_turn == "T10":
            started.set()
            assert release.wait(5)
        return refine(previous, history, window_end_turn=window_end_turn)

    monkeypatch.setattr(service.session_summary, "refine", pause_previous)
    if winner == "deleted_existing":
        service.refresh_summary(ctx(5, "T5"), "", [row("今天要开会。", "T5", 5)])
    with ThreadPoolExecutor(max_workers=1) as pool:
        earlier = pool.submit(service.refresh_summary, ctx(10, "T10"), "",
                              [row("今天想准备答辩开场。", "T10", 10)])
        try:
            assert started.wait(5)
            if winner == "newer_turn":
                expected = service.refresh_summary(ctx(20, "T20"), "",
                                                   [row("今天想准备答辩结尾。", "T20", 20)])
            else:
                store.delete_summary(*owner)
                expected = None
        finally:
            release.set()
        assert earlier.result(timeout=5) == expected
    assert store.read_summary(*owner) == expected


def test_initial_refresh_uses_accepted_sequence_even_if_older_worker_starts_last(store):
    latest = service.refresh_summary(ctx(20, "T20"), "", [row("今天想准备答辩结尾。", "T20", 20)])
    old = service.refresh_summary(ctx(10, "T10"), "", [row("今天想准备答辩开场。", "T10", 10)])
    assert old == latest == store.read_summary("user-a", "session-1")


def test_disconnect_flush_at_same_turn_preserves_inflight_model_refinement(store):
    started, release = Event(), Event()
    history = [row("今天要开会。", "T10", 10)]
    closing = {**ctx(10, "T10"), "input_id": None}

    def summarize(_previous, _rows, *, window_end_turn):
        started.set()
        assert release.wait(5)
        return {"last_stop": [{"text": "今天要开会", "turn_ids": [window_end_turn]}]}

    service.configure(store=store, summarizer=summarize)
    with ThreadPoolExecutor(max_workers=1) as pool:
        pending = pool.submit(service.refresh_summary, ctx(10, "T10"), "", history)
        try:
            assert started.wait(5)
            fallback = store.read_summary("user-a", "session-1")
            assert fallback["fields"]["events"]
            assert service.refresh_summary(closing, "", history) == fallback
        finally:
            release.set()
        refined = pending.result(timeout=5)
    assert refined["fields"]["events"] == []
    assert refined["revision"] == fallback["revision"] + 1
    assert service.refresh_summary(closing, "", history) == refined
    assert store.read_summary("user-a", "session-1") == refined


def test_cadence_is_idempotent_when_history_is_unchanged(store):
    history, revisions = [], []
    for i in range(1, 31):
        text = f"第{i}轮聊今天的小事。"
        history.append(row(text, f"T{i}", i))
        if i % 10 == 0:
            revisions.append(service.refresh_summary(ctx(i, f"T{i}"), text, history)["revision"])
    assert revisions == [1, 2, 3]
    again = service.refresh_summary(ctx(30, "T30"), "第30轮聊今天的小事。", history)
    assert again["revision"] == 3


def test_summary_survives_restart_and_is_user_scoped(tmp_path):
    path = tmp_path / "restart.sqlite"
    first = MemoryStore(path)
    fields = service.session_summary.extract([row("下周五我要答辩，想准备一下开场。", "T5", 5)])
    first.save_summary("user-a", "session-1", fields, window_end_turn="T5", source_count=5)
    before = first.read_summary("user-a", "session-1")
    first.close()

    second = MemoryStore(path)
    after = second.read_summary("user-a", "session-1")
    assert after == before
    assert second.read_summary("user-b", "session-1") is None
    second.delete_summary("user-a", "session-1")
    assert second.read_summary("user-a", "session-1") is None
    second.close()


def test_new_goal_supersedes_old_without_hiding_it(store):
    first = service.refresh_summary(ctx(1, "T1"), "我打算准备答辩的开场。", [row("我打算准备答辩的开场。", "T1", 1)])
    assert first["fields"]["goals"][0]["turn_ids"] == ["T1"]
    history = [row("我打算准备答辩的开场。", "T1", 1),
               row("我改主意了，想先准备答辩的结尾。", "T2", 2)]
    second = service.refresh_summary(ctx(2, "T2"), "我改主意了，想先准备答辩的结尾。", history)
    goals = second["fields"]["goals"]
    assert goals[-1]["turn_ids"] == ["T2"]
    assert all(item["turn_ids"] for item in goals)
