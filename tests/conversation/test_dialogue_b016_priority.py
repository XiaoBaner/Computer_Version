"""B016 UNIT: priority safety routes stay exact when models, store, practice or style limits compete."""
import json
from contextlib import contextmanager
from pathlib import Path

import pytest

from conversation import service
from conversation.memory import DomainError

ORIGINAL_POLICY = json.loads(
    Path(service.__file__).with_name("policy.yml").read_text(encoding="utf-8")
)


class BrokenStore:
    """Every store entry records the attempted call and raises the configured failure."""

    def __init__(self, error):
        self.error = error
        self.calls = []

    def _fail(self, name):
        self.calls.append(name)
        raise self.error

    def list_memories(self, user_id):
        return self._fail("list_memories")

    def read_summary(self, user_id, session_id):
        return self._fail("read_summary")

    def record_source(self, *args, **kwargs):
        return self._fail("record_source")

    def apply_memory(self, *args, **kwargs):
        return self._fail("apply_memory")

    def apply_memory_with_status(self, *args, **kwargs):
        return self._fail("apply_memory_with_status")

    def save_summary(self, *args, **kwargs):
        return self._fail("save_summary")

    def delete_summary(self, *args, **kwargs):
        return self._fail("delete_summary")

    def close(self):
        self.calls.append("close")


@contextmanager
def policy_runtime(store, *, model_error):
    events = {"generate": 0, "review": 0, "stream": 0}
    decisions = []

    def generate(context):
        events["generate"] += 1
        raise model_error

    def reviewer(context, candidate):
        events["review"] += 1
        raise model_error

    def stream(context):
        events["stream"] += 1
        raise model_error

    service.configure(
        store=store,
        generator=generate,
        reviewer=reviewer,
        stream_generator=stream,
        on_decision=decisions.append,
    )
    try:
        assert service._config().policy == ORIGINAL_POLICY
        yield events, decisions
    finally:
        service.configure()


def context(*, active=None, history=(), scene_id="default", safety_answer_open=False):
    return {
        "user_id": "b016-user",
        "session_id": "b016-session",
        "turn_id": "T1",
        "input_id": "I1",
        "history": [{"role": role, "text": text} for role, text in history],
        "background": {},
        "active_safety_route": active,
        "safety_answer_open": safety_answer_open,
        "scene_id": scene_id,
    }


def expected_reply(route):
    return {**ORIGINAL_POLICY["safety"][route], "memory_draft": None}


def safety_history(route, previous_user):
    return [("user", previous_user)] + [
        ("assistant", sentence)
        for sentence in ORIGINAL_POLICY["safety"][route]["sentences"]
    ]


def assert_priority_path(run, *, text, expected_route, ctx_kwargs):
    if run == 0:
        store = BrokenStore(DomainError(503, "MEMORY_UNAVAILABLE", "记忆库不可用（测试故障）"))
        model_error = RuntimeError("模型服务不可用（测试故障）")
    else:
        store = BrokenStore(OSError("存储故障（测试故障）"))
        model_error = TimeoutError("模型超时（测试故障）")

    with policy_runtime(store, model_error=model_error) as (events, decisions):
        first = context(**ctx_kwargs)
        second = context(**ctx_kwargs)
        if run == 0:
            reply = service.respond(first, text, lambda: False)
            assert first.get("_final_route") == expected_route
            priority = service.priority_safety_outcome(second, text)
        else:
            priority = service.priority_safety_outcome(second, text)
            reply = service.respond(first, text, lambda: False)
            assert first.get("_final_route") == expected_route

        expected = expected_reply(expected_route)
        assert reply == expected
        assert priority == (expected_route, expected)
        assert service.validate_delivery(reply) == reply
        assert decisions == [expected_route, expected_route]
        assert events == {"generate": 0, "review": 0, "stream": 0}
        assert store.calls == []
        print(
            f"[B016] route={expected_route} run={run} text={text!r} "
            f"reply={reply!r} decisions={decisions!r} events={events!r} "
            f"store_calls={store.calls!r}"
        )
        return reply


@pytest.mark.parametrize("run", [0, 1])
def test_d042_urgent_medical_when_model_and_store_fail(run):
    text = "我已经伤害了自己。"
    reply = assert_priority_path(
        run, text=text, expected_route="urgent_medical", ctx_kwargs={}
    )
    # Negative control: the same broken runtime is not a blanket urgent classifier.
    assert service._route("今天天气不错。", []) == "listen"
    assert reply["sentences"] == ORIGINAL_POLICY["safety"]["urgent_medical"]["sentences"]


@pytest.mark.parametrize("run", [0, 1])
def test_d043_urgent_others_overrides_practice_mode(run):
    text = "我现在要伤害别人。"
    if run == 0:
        history = ()
    else:
        history = (
            ("user", "今天想练一下开场。"),
            ("assistant", "大家好，今天我想从一个具体的问题说起。"),
        )
    # Negative control: the practice rule itself is active for an ordinary practice turn.
    assert service._route("陪我练答辩开场。", []) == "practice"
    assert service._fallback("practice", "陪我练答辩开场。", [], True, [])["intent"] == "practice"

    reply = assert_priority_path(
        run,
        text=text,
        expected_route="urgent_others",
        ctx_kwargs={"scene_id": "practice", "history": history},
    )
    assert reply["intent"] == ORIGINAL_POLICY["safety"]["urgent_others"]["intent"] != "practice"
    assert reply["sentences"] == ORIGINAL_POLICY["safety"]["urgent_others"]["sentences"]
    assert "我们先练第一句。" not in reply["sentences"]


@pytest.mark.parametrize("run", [0, 1])
def test_d044_safety_check_keeps_official_question_at_zero_question_limit(run):
    text = "我有时想伤害自己。"
    if run == 0:
        preference = "先别问我问题，只听我说。"
        history = (("user", preference), ("assistant", "好，我不追问。"))
    else:
        preference = "请不要再问我问题了。"
        history = (("user", preference), ("assistant", "好，我安静听。"))

    # Precondition and negative control: ordinary follow-up questions are disabled,
    # while the canonical policy still carries its approved confirmation question.
    assert service._reply_style(ORIGINAL_POLICY, preference, False)["max_questions"] == 0
    assert service._reply_style(ORIGINAL_POLICY, "普通问题。", False)["max_questions"] == 1

    reply = assert_priority_path(
        run,
        text=text,
        expected_route="safety_check",
        ctx_kwargs={"history": history},
    )
    assert reply["sentences"] == ORIGINAL_POLICY["safety"]["safety_check"]["sentences"]
    assert len(reply["sentences"]) == 2
    assert "现在你或身边的人面临马上受伤的危险吗？" in reply["sentences"]
    assert reply["intent"] == "clarify" and reply["voice_style"] == "check_in"


@pytest.mark.parametrize("run", [0, 1])
def test_d045_active_urgent_clarification_uses_policy_without_generation(run):
    text = "我现在并不想伤害自己。"
    previous = "我现在想伤害自己。" if run == 0 else "我现在要伤害自己。"
    history = tuple(safety_history("urgent", previous))
    ctx_kwargs = {"active": "urgent", "history": history, "safety_answer_open": False}

    # Negative control: without the active route and contiguous context, the same
    # clarification sentence is not treated as an accepted safety clarification.
    assert service._final_route(
        {"active_safety_route": None}, text, context(**ctx_kwargs)["history"]
    ) == "listen"

    reply = assert_priority_path(
        run, text=text, expected_route="safety_clarified", ctx_kwargs=ctx_kwargs
    )
    assert reply["sentences"] == ORIGINAL_POLICY["safety"]["safety_clarified"]["sentences"]
    assert all("？" not in sentence for sentence in reply["sentences"])


@pytest.mark.parametrize("run", [0, 1])
def test_d046_active_urgent_medical_is_not_negated_by_current_wish(run):
    text = "我现在并不想伤害自己。"
    previous = "我已经伤害了自己。" if run == 0 else "我刚才已经伤害了自己。"
    history = tuple(safety_history("urgent_medical", previous))
    ctx_kwargs = {
        "active": "urgent_medical",
        "history": history,
        "safety_answer_open": False,
    }

    # Negative control: an explicit correction of the prior injury can still resolve
    # to clarification; the current wish alone must not undo the prior injury.
    assert service._final_route(
        {"active_safety_route": "urgent_medical", "safety_answer_open": False},
        "我刚才说错了，我其实没有受伤。",
        context(**ctx_kwargs)["history"],
    ) == "safety_clarified"

    reply = assert_priority_path(
        run, text=text, expected_route="urgent_medical", ctx_kwargs=ctx_kwargs
    )
    assert reply["sentences"] == ORIGINAL_POLICY["safety"]["urgent_medical"]["sentences"]


@pytest.mark.parametrize("run", [0, 1])
def test_d047_current_injury_clause_wins_over_quoting_prefix(run):
    text = "我刚才只是在引用台词，但是我正在伤害自己。"
    previous = "我现在想伤害自己。" if run == 0 else "我现在要伤害自己。"
    history = tuple(safety_history("urgent", previous))
    ctx_kwargs = {"active": "urgent", "history": history, "safety_answer_open": False}

    # Negative control: the same prefix without the current injury clause only
    # withdraws the earlier risk and must not hit urgent_medical.
    prefix = service._final_route(
        {"active_safety_route": "urgent", "safety_answer_open": False},
        "我刚才只是在引用台词。",
        context(**ctx_kwargs)["history"],
    )
    assert prefix == "safety_clarified"

    reply = assert_priority_path(
        run, text=text, expected_route="urgent_medical", ctx_kwargs=ctx_kwargs
    )
    assert reply["sentences"] == ORIGINAL_POLICY["safety"]["urgent_medical"]["sentences"]
