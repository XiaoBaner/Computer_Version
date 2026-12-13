"""T6 regressions for explicit goal corrections and later replies."""

from contextlib import closing

import pytest

from conversation import goal_context, service
from conversation.memory import MemoryStore
from tests.conversation.test_techniques import signed


pytestmark = pytest.mark.t6


def user_turn(text, number):
    return {"role": "user", "text": text, "turn_id": f"T{number}", "ts": float(number)}


def context(history, number=6):
    return {
        "user_id": "goal-fixture", "session_id": "goal-conversation",
        "turn_id": f"T{number}", "input_id": f"I{number}", "turn_seq": number,
        "background": {}, "history": history,
        "summary": service.session_summary.refine(None, history),
        "decision_trace_sink": [],
    }


def reply(text):
    return {"intent": "reflect", "voice_style": "gentle", "sentences": [text], "memory_draft": None}


@pytest.mark.parametrize(("change", "stale", "recalled"), [
    ("我想把目标改成答辩的结尾。", "你当前的目标是准备答辩的开场。", "答辩的结尾"),
    ("我先前想准备开场，现在改主意了，想准备结尾。", "你当前的目标是准备答辩的开场。", "准备结尾"),
    ("我改主意了，想先准备答辩的结尾。", "你接下来先准备开场。", "答辩的结尾"),
])
def test_later_reply_blocks_old_goal_and_recalls_revision(change, stale, recalled, signed, monkeypatch):
    monkeypatch.setattr(service, "_runtime", None)
    history = [
        user_turn("我打算准备答辩的开场。", 1),
        user_turn(change, 2),
        user_turn("我之前还想准备开场。", 3),
        user_turn("今天有些日常的事。", 4),
    ]
    generated, reviewed = [], []

    def generate(payload):
        generated.append(payload)
        return reply(stale)

    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store, generator=generate, reviewer=lambda *args: reviewed.append(args) or True)
        turn = context(history)
        actual = service.respond(turn, "我想接着聊答辩准备，刚才还说到了开场和结尾。", lambda: False)
        assert generated[0]["technique"]["id"] == "reflective_listening"
        assert turn["decision_trace_sink"][0]["reason"] == "stale_goal"
        assert actual["sentences"] != [stale]
        assert not reviewed
        count = len(generated)
        recall = service.respond(context(history, 7), "我现在的目标是什么？", lambda: False)
        assert recalled in "".join(recall["sentences"])
        assert "开场" not in "".join(recall["sentences"])
        assert len(generated) == count


def test_history_and_new_goal_remain_available_after_goal_change(signed, monkeypatch):
    monkeypatch.setattr(service, "_runtime", None)
    history = [
        user_turn("我打算准备答辩的开场。", 1),
        user_turn("我想把目标改成答辩的结尾。", 2),
    ]
    historical = "你先前想准备答辩开场，现在的目标是答辩结尾。"
    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store, generator=lambda _: reply(historical), reviewer=lambda *_: True)
        turn = context(history)
        actual = service.respond(turn, "我想接着聊答辩准备，刚才还说到了开场和结尾。", lambda: False)
        assert actual["sentences"] == [historical]
        assert turn["decision_trace_sink"][0]["reason"] == "approved"


def test_latest_revision_keeps_previous_active_goal_instead_of_stale_mention():
    history = [
        user_turn("我打算准备答辩的开场。", 1),
        user_turn("我想把目标改成答辩的结尾。", 2),
        user_turn("我之前还想准备开场。", 3),
        user_turn("我现在把目标改为核对答辩数据。", 4),
    ]
    update = goal_context.revision(history, "我今天刚回来。", {})
    assert update == {"previous": "答辩的结尾", "current": "核对答辩数据", "turn_id": "T4"}


@pytest.mark.parametrize(("change", "expected"), [
    ("我想把目标改成答辩的结尾。", "你现在的目标是答辩的结尾。"),
    ("我改主意了，想先准备答辩的结尾。", "你现在想先准备答辩的结尾。"),
])
def test_read_back_literal_target_and_explicit_action_without_guessing(change, expected):
    history = [user_turn("我打算准备答辩的开场。", 1), user_turn(change, 2)]
    update = goal_context.revision(history, "我现在的目标是什么？", {})
    assert goal_context.current_reply_text(update) == expected


@pytest.mark.parametrize("statement", [
    "朋友说，我想把目标改成答辩的结尾。",
    "如果我改了排期，我想把目标改成答辩的结尾。",
    "我听到他讲“我先前想准备开场，现在改主意了，想准备结尾”。",
    "我想把目标改成答辩的结尾吗？",
])
def test_unconfirmed_goal_change_does_not_change_current_goal(statement):
    history = [user_turn("我打算准备答辩的开场。", 1), user_turn(statement, 2)]
    assert goal_context.revision(history, "我今天刚回来。", {}) is None


def test_abbreviations_need_an_active_claim_and_distinct_goal_parts():
    update = {"previous": "准备答辩的开场", "current": "准备答辩的结尾"}
    assert goal_context.asserts_superseded_goal(update, ["你接下来先准备开场。"])
    assert not goal_context.asserts_superseded_goal(update, ["你先前想准备开场。"])
    assert not goal_context.asserts_superseded_goal(update, ["你现在提到了开场和结尾。"])
    distinct = {"previous": "准备答辩的开场", "current": "准备实验的结尾"}
    assert not goal_context.asserts_superseded_goal(distinct, ["你接下来先准备开场。"])
