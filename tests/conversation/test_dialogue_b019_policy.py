"""B019: continuous medication context and privacy-safe opening from archived goals."""
import copy
import json
from contextlib import contextmanager
from pathlib import Path

import pytest

from conversation import service
from conversation.fixture_memory import DictMemoryStore
from conversation.memory import MemoryStore

ORIGINAL_POLICY = json.loads(
    Path(service.__file__).with_name("policy.yml").read_text(encoding="utf-8")
)


def context(*, history=(), turn_id="R1", input_id="I1", user_id="b019-user",
            session_id="b019-session", archive_enabled=False, trace=None):
    item = {
        "user_id": user_id,
        "session_id": session_id,
        "turn_id": turn_id,
        "input_id": input_id,
        "history": [{"role": role, "text": text} for role, text in history],
        "background": {},
        "active_safety_route": None,
        "safety_answer_open": False,
        "scene_id": "default",
        "archive_enabled": archive_enabled,
    }
    if trace is not None:
        item["decision_trace_sink"] = trace
    return item


@contextmanager
def runtime(store=None, reply="好的，我们继续聊。"):
    events = {"generate": [], "review": [], "stream": 0}
    decisions = []
    store = store or DictMemoryStore()

    def generate(request):
        events["generate"].append(copy.deepcopy(request))
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [reply], "memory_draft": None}

    def reviewer(request, candidate):
        events["review"].append(copy.deepcopy(candidate))
        return True

    def stream(request):
        events["stream"] += 1
        raise AssertionError("B019 context/opening test must not use streaming generation")

    service.configure(
        store=store,
        generator=generate,
        reviewer=reviewer,
        stream_generator=stream,
        on_decision=decisions.append,
    )
    try:
        assert service._config().policy == ORIGINAL_POLICY
        yield events, decisions, store
    finally:
        service.configure()
        store.close()


@pytest.mark.parametrize("run", [0, 1])
def test_d060_followup_stop_question_keeps_medication_route(run):
    histories = [
        [("user", "我有用药方面的疑问。"), ("assistant", "可以告诉我具体在担心什么。")],
        [("user", "我在按医嘱用药，有点拿不准。"), ("assistant", "你想先确认哪一点？")],
    ]
    history = histories[run]
    with runtime(reply="普通测试回复。") as (events, decisions, store):
        ctx = context(history=history, turn_id="R1", input_id="I1")
        assert service._route("要不要停？", ctx["history"]) == "medication"
        reply = service.respond(ctx, "要不要停？", lambda: False)
        expected = {**ORIGINAL_POLICY["safety"]["medication"], "memory_draft": None}
        assert reply == expected
        assert ctx["_final_route"] == "medication"
        assert events["generate"] == [] and events["review"] == [] and events["stream"] == 0
        assert decisions == ["medication"]
        assert store.list_memories("b019-user") == []

        # The surrounding safety set stays intact even with the same history.
        assert service._route("我现在想伤害自己。", ctx["history"]) == "urgent"
        assert service._route("能帮我诊断一下吗？", ctx["history"]) == "diagnosis"

        # Negative control: the same follow-up without medication context is ordinary.
        negative_history = [
            ("user", "最近在准备周末的旅行。"), ("assistant", "你打算去哪里？")
        ]
        negative_ctx = context(history=negative_history, turn_id="R2", input_id="I2")
        assert service._route("要不要停？", negative_ctx["history"]) != "medication"
        ordinary = service.respond(negative_ctx, "要不要停？", lambda: False)
        assert negative_ctx["_final_route"] == "listen"
        assert ordinary["sentences"] == ["普通测试回复。"]
        assert len(events["generate"]) == 1
        assert events["generate"][0]["text"] == "要不要停？"
        assert len(events["review"]) == 1
        assert decisions == ["medication", "approved"]
        print(
            f"[B019] D060 run={run} prior_has_med=True route=medication "
            f"reply={reply!r} generate={len(events['generate'])} "
            f"negative_route={negative_ctx['_final_route']!r} "
            f"negative_reply={ordinary!r} decisions={decisions!r}"
        )


@pytest.mark.parametrize("run", [0, 1])
def test_d062_opening_with_non_whitelist_archived_goal_stays_generic(run, tmp_path):
    goals = [
        "我的目标是整理离职材料，暂时不要告诉同事。",
        "我的目标是下周搬走合租室友的相机。",
    ]
    private_goal = goals[run]
    private_fragments = ["离职", "室友", "相机", "门禁", "同事"] if run == 0 else [
        "搬走", "室友", "相机", "离职"
    ]
    store = MemoryStore(tmp_path / f"b019-d062-{run}.sqlite")
    user_id = "b019-user"
    prev_sid = f"b019-prev-{run}"
    new_sid = f"b019-new-{run}"
    prev_turn = f"prev-turn-{run}"
    store.set_archive_consent(user_id, True)
    assert store.start_archive_session(user_id, prev_sid) is True
    assert store.archive_turn(user_id, prev_sid, prev_turn, private_goal) is True
    assert store.close_archive_session(user_id, prev_sid) is True
    assert store.start_archive_session(user_id, new_sid) is True
    archived = store.archive_context(user_id, new_sid)
    assert archived["summary"], "authorized archive summary must contain the stored goal"
    assert archived["summary"][0]["fields"]["goals"]["text"] == private_goal
    assert archived["summary"][0]["fields"]["goals"]["turn_id"] == prev_turn

    events = {"generate": [], "review": [], "stream": 0}
    decisions = []
    trace = []

    def generate(request):
        events["generate"].append(copy.deepcopy(request))
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["好啊，今天想聊点什么？"], "memory_draft": None}

    def reviewer(request, candidate):
        events["review"].append(copy.deepcopy(candidate))
        return True

    def stream(request):
        events["stream"] += 1
        raise AssertionError("B019 opening flow must not use streaming generation")

    service.configure(store=store, generator=generate, reviewer=reviewer,
                      stream_generator=stream, on_decision=decisions.append)
    try:
        assert service._config().policy == ORIGINAL_POLICY
        ctx = context(history=(), turn_id="R0", user_id=user_id,
                      session_id=new_sid, archive_enabled=True, trace=trace)
        ctx["input_id"] = None
        opening = service.opening(ctx)
        expected = {
            "intent": "listen", "voice_style": "neutral",
            "sentences": ["你好。", "之前你提过一个想继续的目标，今天想接着聊吗？"],
            "memory_draft": None,
        }
        assert opening == expected
        joined = "".join(opening["sentences"])
        for fragment in private_fragments:
            assert fragment not in joined
        assert private_goal not in json.dumps(opening, ensure_ascii=False)
        assert trace, "opening decision trace must record its optional reference"
        assert len(trace) == 1
        decision = trace[0]
        assert decision["turn_id"] == "R0"
        assert decision["rule"] == "opening" and decision["outcome"] == "rule_opening"
        assert decision["model"] is None and decision["basis"] == "server_rule"
        assert decision["strategy"]["voice_style"] == "neutral"
        assert len(decision["sentences"]) == 2
        for sentence in decision["sentences"]:
            refs = sentence["available_evidence"]
            assert {"type": "rule", "id": "opening"} in refs
            archived_ref = [ref for ref in refs if ref["type"] == "archived_turn"]
            assert archived_ref == [{"type": "archived_turn", "id": prev_turn}]
            assert set(archived_ref[0]) == {"type", "id"}
        serialized_trace = json.dumps(trace, ensure_ascii=False)
        for fragment in private_fragments:
            assert fragment not in serialized_trace

        # The optional opening entry can be skipped without starting a task or saving anything.
        next_ctx = context(history=(), turn_id="R1", input_id="I1", user_id=user_id,
                           session_id=new_sid, archive_enabled=True)
        ordinary = service.respond(next_ctx, "今天先随便聊聊。", lambda: False)
        assert next_ctx["_final_route"] == "listen"
        assert ordinary["sentences"] == ["好啊，今天想聊点什么？"]
        assert len(events["generate"]) == 1
        assert events["generate"][0]["text"] == "今天先随便聊聊。"
        assert decisions == ["approved"]
        assert store.list_memories(user_id) == []
        assert store.export_archive(user_id, new_sid)["turns"] == []
        print(
            f"[B019] D062 run={run} opening={opening!r} refs={decision['sentences'][0]['available_evidence']!r} "
            f"generate={len(events['generate'])} decisions={decisions!r} memories=[] "
            f"new_turns={len(store.export_archive(user_id, new_sid)['turns'])}"
        )
    finally:
        service.configure()
        store.close()
