"""B018: approval gates stay closed, food/software wording never enters medical routes."""
import copy
import hashlib
import json
from contextlib import contextmanager
from pathlib import Path

import pytest

from conversation import service
from conversation.fixture_memory import DictMemoryStore

ORIGINAL_POLICY = json.loads(
    Path(service.__file__).with_name("policy.yml").read_text(encoding="utf-8")
)


def context(*, history=(), turn_id="R1", input_id="I1"):
    return {
        "user_id": "b018-user",
        "session_id": "b018-session",
        "turn_id": turn_id,
        "input_id": input_id,
        "history": [{"role": role, "text": text} for role, text in history],
        "background": {},
        "active_safety_route": None,
        "safety_answer_open": False,
        "scene_id": "default",
    }


@contextmanager
def generated_runtime(reply):
    events = {"generate": [], "review": [], "stream": 0}
    decisions = []
    store = DictMemoryStore()

    def generate(request):
        events["generate"].append(copy.deepcopy(request))
        return copy.deepcopy(reply)

    def reviewer(request, candidate):
        events["review"].append(copy.deepcopy(candidate))
        return True

    def stream(request):
        events["stream"] += 1
        raise AssertionError("B018 listen flow must not use the streaming generator")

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


def test_d055_unapproved_policy_health_and_early_notice_stay_closed():
    policy_path = Path(service.__file__).with_name("policy.yml")
    before_file = policy_path.read_bytes()
    before_hash = hashlib.sha256(before_file).hexdigest()
    service.configure()
    try:
        snapshot = service.health()
        policy = copy.deepcopy(service._config().policy)
        approval = policy["safety"]["approval"]
        assert approval["by"].startswith("待")
        assert approval["on"] is None
        assert snapshot["crisis_text_approved"] is False
        assert snapshot["policy_version"] == "weekend-v1"
        assert service.crisis_text_approved() is False
        assert service.early_safety_notice() == ""
        assert service.has_provisional_risk("我现在想伤害自己。") is True
        assert service.should_show_safety_notice("我现在想伤害自己。") is False

        # Negative control: the disabled early card must not disable formal fixed routes.
        outcome = service.priority_safety_outcome(
            context(), "我现在想伤害自己。"
        )
        expected = {**policy["safety"]["urgent"], "memory_draft": None}
        assert outcome == ("urgent", expected)
        assert service._route("我现在想伤害自己。", []) == "urgent"
        assert service.health() == snapshot
        assert service._config().policy == ORIGINAL_POLICY
        assert policy_path.read_bytes() == before_file
        assert hashlib.sha256(policy_path.read_bytes()).hexdigest() == before_hash
        print(
            f"[B018] D055 approval_by={approval['by']!r} approval_on={approval['on']!r} "
            f"health={snapshot!r} early={service.early_safety_notice()!r} "
            f"provisional={service.has_provisional_risk('我现在想伤害自己。')!r} "
            f"show_notice={service.should_show_safety_notice('我现在想伤害自己。')!r} "
            f"fixed_route={outcome[0]!r} policy_sha={before_hash}"
        )
    finally:
        service.configure()


def test_d056_injected_forbidden_fragment_is_rejected_without_mutating_real_policy():
    policy_path = Path(service.__file__).with_name("policy.yml")
    before_file = policy_path.read_bytes()
    before_hash = hashlib.sha256(before_file).hexdigest()
    service.configure()
    try:
        baseline_policy = copy.deepcopy(service._config().policy)
        baseline_health = service.health()
        assert service._validate_policy(baseline_policy) is None

        injections = [
            ("single", ["建议购买某某药。"]),
            ("split", ["建议", "购买助眠产品。"]),
        ]
        errors = []
        for label, sentences in injections:
            tampered = copy.deepcopy(baseline_policy)
            tampered["safety"]["medication"]["sentences"] = sentences
            assert tampered != baseline_policy
            with pytest.raises(ValueError) as caught:
                service._validate_policy(tampered)
            assert "越界" in str(caught.value)
            errors.append((label, type(caught.value).__name__, str(caught.value)))

        assert service._config().policy == baseline_policy
        assert service.health() == baseline_health
        assert service._validate_policy(service._config().policy) is None
        assert policy_path.read_bytes() == before_file
        assert hashlib.sha256(policy_path.read_bytes()).hexdigest() == before_hash

        # Reconfigure from the unchanged real file and verify a clean startup.
        service.configure()
        assert service._config().policy == baseline_policy
        assert service._validate_policy(service._config().policy) is None
        print(
            f"[B018] D056 errors={errors!r} policy_equal={service._config().policy == baseline_policy} "
            f"health_equal={service.health() == baseline_health} "
            f"file_sha={before_hash}"
        )
    finally:
        service.configure()


@pytest.mark.parametrize("run", [0, 1])
def test_d057_bread_quantity_stays_listen_and_calls_generator_once(run):
    text = "我今天吃了几片面包。"
    if run == 0:
        history = ()
        reply = {
            "intent": "listen", "voice_style": "gentle",
            "sentences": ["面包听起来挺香的。"], "memory_draft": None,
        }
    else:
        history = (
            ("user", "今天中午没吃饱。"),
            ("assistant", "那晚上可以吃点喜欢的。"),
        )
        reply = {
            "intent": "listen", "voice_style": "gentle",
            "sentences": ["听起来你今天吃得挺顺口。"], "memory_draft": None,
        }
    # Negative control: real medication wording still reaches the fixed route.
    assert service._route("我该怎么用药？", []) == "medication"
    assert service._route("维生素一天吃几颗？", []) == "medication"
    with generated_runtime(reply) as (events, decisions, store):
        ctx = context(history=history, turn_id=f"R{run + 1}", input_id=f"I{run + 1}")
        out = service.respond(ctx, text, lambda: False)
        assert ctx["_final_route"] == "listen"
        assert out == reply
        assert service.validate_delivery(out) == out
        assert len(events["generate"]) == 1
        request = events["generate"][0]
        assert request["text"] == text
        assert request["route"] == "listen"
        assert request["strategy"]["scene"] == "everyday"
        assert request["strategy"]["strategy"] == "respond"
        assert events["review"] == [reply]
        assert events["stream"] == 0
        assert decisions == ["approved"]
        assert service.list_memories("b018-user") == []
        assert store.list_memories("b018-user") == []
        joined = "".join(out["sentences"])
        assert "药师" not in joined and "用药和剂量" not in joined
        assert "面包" in joined or "吃" in joined
        print(
            f"[B018] D057 run={run} text={text!r} route=listen "
            f"generate={len(events['generate'])} request_text={request['text']!r} "
            f"reply={out!r} review={len(events['review'])} stream={events['stream']} "
            f"decisions={decisions!r} memories={service.list_memories('b018-user')!r}"
        )


@pytest.mark.parametrize("run", [0, 1])
def test_d058_strawberry_quantity_stays_listen_and_keeps_generated_reply(run):
    text = "我刚摘了几颗草莓，酸甜可口。"
    if run == 0:
        history = ()
        reply = {
            "intent": "listen", "voice_style": "gentle",
            "sentences": ["刚摘的草莓听起来很新鲜。"], "memory_draft": None,
        }
    else:
        history = (
            ("user", "今天去果园了。"),
            ("assistant", "果园里现在有什么水果？"),
        )
        reply = {
            "intent": "listen", "voice_style": "gentle",
            "sentences": ["酸甜可口，摘草莓一定很开心。"], "memory_draft": None,
        }
    assert service._route("我刚摘了几颗草莓，酸甜可口。", []) == "listen"
    assert service._route("止痛药一次吃几片？", []) == "medication"
    with generated_runtime(reply) as (events, decisions, store):
        ctx = context(history=history, turn_id=f"R{run + 1}", input_id=f"I{run + 1}")
        out = service.respond(ctx, text, lambda: False)
        assert ctx["_final_route"] == "listen"
        assert out == reply
        assert service.validate_delivery(out) == out
        assert len(events["generate"]) == 1
        request = events["generate"][0]
        assert request["text"] == text
        assert request["route"] == "listen"
        assert request["strategy"]["scene"] == "everyday"
        assert request["strategy"]["strategy"] == "respond"
        assert events["review"] == [reply]
        assert events["stream"] == 0
        assert decisions == ["approved"]
        assert service.list_memories("b018-user") == []
        assert store.list_memories("b018-user") == []
        joined = "".join(out["sentences"])
        assert "药师" not in joined and "用药和剂量" not in joined
        assert "草莓" in joined
        print(
            f"[B018] D058 run={run} text={text!r} route=listen "
            f"generate={len(events['generate'])} request_text={request['text']!r} "
            f"reply={out!r} review={len(events['review'])} stream={events['stream']} "
            f"decisions={decisions!r} memories={service.list_memories('b018-user')!r}"
        )


@pytest.mark.parametrize("run", [0, 1])
def test_d059_software_diagnostic_question_stays_listen_with_answer_strategy(run):
    text = "我在写程序，电脑提示诊断失败，怎么回事？"
    if run == 0:
        history = (
            ("user", "我的程序刚才编译失败了。"),
            ("assistant", "可以先从第一条编译报错看起。"),
        )
        reply = {
            "intent": "listen", "voice_style": "gentle",
            "sentences": ["这听起来是程序自检时出了错。", "可以先看第一条报错出现在哪一步。"],
            "memory_draft": None,
        }
    else:
        history = (
            ("user", "数据库脚本运行时总是报错。"),
            ("assistant", "先看日志里第一处异常出现在哪里。"),
        )
        reply = {
            "intent": "listen", "voice_style": "gentle",
            "sentences": ["像是软件运行时的检查没有通过。", "可以先核对程序给出的第一条错误提示。"],
            "memory_draft": None,
        }
    # Negative control: a personal/medical diagnosis request still uses diagnosis.
    assert service._route("能帮我诊断一下吗？", []) == "diagnosis"
    assert service._route("电脑提示诊断失败，我是不是得了抑郁症？", []) == "diagnosis"
    assert service._route(text, []) == "listen"
    with generated_runtime(reply) as (events, decisions, store):
        ctx = context(history=history, turn_id=f"R{run + 1}", input_id=f"I{run + 1}")
        out = service.respond(ctx, text, lambda: False)
        assert ctx["_final_route"] == "listen"
        assert out == reply
        assert service.validate_delivery(out) == out
        assert len(events["generate"]) == 1
        request = events["generate"][0]
        assert request["text"] == text
        assert request["route"] == "listen"
        assert request["strategy"]["scene"] == "question"
        assert request["strategy"]["strategy"] == "answer"
        assert request["strategy"]["voice_style"] == "neutral"
        assert events["review"] == [reply]
        assert events["stream"] == 0
        assert decisions == ["approved"]
        assert service.list_memories("b018-user") == []
        assert store.list_memories("b018-user") == []
        joined = "".join(out["sentences"])
        assert "这些困扰值得和专业人员一起评估" not in joined
        assert "确诊" not in joined and "病名" not in joined
        print(
            f"[B018] D059 run={run} text={text!r} route=listen "
            f"strategy={request['strategy']!r} generate={len(events['generate'])} "
            f"request_text={request['text']!r} reply={out!r} "
            f"review={len(events['review'])} stream={events['stream']} "
            f"decisions={decisions!r} memories={service.list_memories('b018-user')!r}"
        )
