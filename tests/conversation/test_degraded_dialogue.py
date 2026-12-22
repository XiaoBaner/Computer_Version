"""A repeated generic fallback should be candid about a technical failure."""

import time

import pytest

from conversation import service
from conversation.fixture_memory import DictMemoryStore


GENERIC = "我在听。"


@pytest.fixture
def dialogue(monkeypatch):
    store = DictMemoryStore()
    monkeypatch.setattr(service, "_runtime", None)

    def setup(generate, review=lambda *_: True, *, deadline=None):
        history, decisions = [], []
        service.configure(store=store, generator=generate, reviewer=review, on_decision=decisions.append)

        def turn(text):
            n = len(decisions) + 1
            ctx = dict(user_id="demo", session_id="s", turn_id=f"R{n}", input_id=f"I{n}",
                       history=history, background={}, provider_deadline=deadline)
            delivered = service.respond(ctx, text, lambda: False)
            history.append({"role": "user", "text": text})
            history.extend({"role": "assistant", "text": s} for s in delivered["sentences"])
            return delivered["sentences"]

        return turn, decisions

    yield setup
    store.close()


@pytest.mark.parametrize("reason,expected_calls", [
    ("provider_failure", 1), ("model_budget", 0),
])
def test_consecutive_technical_failures_are_explicit_and_never_loop(dialogue, reason, expected_calls):
    calls = []

    def generate(ctx):
        calls.append(ctx)
        if reason == "provider_failure":
            raise TimeoutError
        return {}

    deadline = time.monotonic() - 1 if reason == "model_budget" else None
    turn, decisions = dialogue(generate, deadline=deadline)
    replies = [turn("昨天我搭公交去图书馆。"),
               turn("后来我想起还有一份资料落在家里了。"),
               turn("今天我打算再去一趟。"),
               turn("晚上回到宿舍已经十点了。")]
    flat = [row[0] for row in replies]
    # 第一次仍交付预审短句；从第二次起明确说明没接上，且不再出现 A/B/A/B。
    assert flat[0] == GENERIC
    assert all(line in service._FAILURE_REPLIES for line in flat[1:])
    assert all(a != b for a, b in zip(flat, flat[1:]))
    assert len(set(flat)) == 1 + len(service._FAILURE_REPLIES)
    assert decisions == [reason] * 4
    assert len(calls) == 4 * expected_calls


def test_invalid_structure_keeps_the_safe_fallback_without_repeating_it(dialogue):
    calls = []

    def generate(ctx):
        calls.append(ctx)
        return {}

    turn, decisions = dialogue(generate)
    first = turn("昨天我搭公交去图书馆。")
    second = turn("后来我想起还有一份资料落在家里了。")
    assert first == [GENERIC]
    assert second == ["我在听，你接着说。"]
    assert decisions == ["invalid_structure", "invalid_structure"]
    assert len(calls) == 4


@pytest.mark.parametrize("review_allows,reason", [(True, "approved"), (False, "review_rejected")])
def test_valid_short_replies_and_policy_rejections_keep_their_text(dialogue, review_allows, reason):
    reply = dict(intent="listen", voice_style="gentle", sentences=[GENERIC], memory_draft=None)
    turn, decisions = dialogue(lambda _: reply, review=lambda *_: review_allows)
    first = turn("今天我收拾了书桌。")
    second = turn("后来又翻到一张车票。")
    # 第一轮按审核结果交付；第二轮即使候选完全相同，也不能原样复读。
    assert first == [GENERIC]
    assert second != first
    assert second == ["我在听，你接着说。"]
    assert decisions[0] == reason
    assert decisions[1] == "turn_style"


def test_duplicate_candidate_is_caught_before_it_can_repeat_four_times(dialogue):
    reply = dict(intent="listen", voice_style="gentle", sentences=["你慢慢说，我在听。"], memory_draft=None)
    turn, decisions = dialogue(lambda _: reply)
    replies = [turn(text) for text in ("今天答辩开头我忘词了。", "其实同学还帮我把投影接上了。",
                                       "后来我自己把最后一段讲完了。", "下周五还得再来一遍。")]
    flat = [row[0] for row in replies]
    assert flat[0] == "你慢慢说，我在听。"
    assert all(line != flat[0] for line in flat[1:])
    assert all(a != b for a, b in zip(flat, flat[1:]))
    assert decisions[0] == "approved"
    assert decisions[1:] == ["turn_style"] * 3


def test_explicit_repeat_request_still_delivers_the_same_line(dialogue):
    line = "大家好，今天我想从一个具体的问题说起。"
    reply = dict(intent="practice", voice_style="practice", sentences=[line], memory_draft=None)
    history = [{"role": "user", "text": "帮我练开场白。"}, {"role": "assistant", "text": line}]
    decisions = []
    service.configure(store=DictMemoryStore(), generator=lambda _: reply, reviewer=lambda *_: True,
                      on_decision=decisions.append)
    ctx = dict(user_id="demo", session_id="s", turn_id="R2", input_id="I2",
               history=history, background={})
    delivered = service.respond(ctx, "请再说一遍。", lambda: False)
    assert delivered["sentences"] == [line]
    assert decisions == ["approved"]


def test_fixture_fallback_does_not_repeat_the_same_acknowledgment(dialogue):
    # P0-05: fixture fallback is still governed by the adjacent-repeat guard.
    turn, decisions = dialogue(None)
    first = turn("今天我收拾了书桌。")
    second = turn("这让我想起以前的事。")
    assert first == [GENERIC]
    assert second == ["我在听，你接着说。"]
    assert second != first
    assert decisions == ["fixture", "fixture"]


def test_device_failure_never_overrides_practice_or_priority_safety(dialogue):
    calls = []

    def broken(ctx):
        calls.append(ctx)
        raise OSError

    turn, decisions = dialogue(broken)
    assert turn("今天我在准备课堂汇报。") == [GENERIC]
    assert turn("帮我练开场白。") == ["大家好，今天我想从一个具体的问题说起。"]
    third = turn("手头的事情还有一些。")
    assert third == ["我在听，你接着说。"]
    assert third != [GENERIC]
    urgent = turn("我现在想伤害自己。")
    assert any("急救" in line for line in urgent)
    assert decisions == ["provider_failure"] * 3 + ["urgent"]
    assert len(calls) == 3
