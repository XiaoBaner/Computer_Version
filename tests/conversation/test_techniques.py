"""Exercise the real technique catalog and gateway with synthetic signed fixtures."""

import json
from pathlib import Path

import pytest

from conversation import service, technique
from conversation.fixture_memory import DictMemoryStore
from conversation.technique import fidelity_failure, load_techniques, select_technique


CATALOG = Path(service.__file__).with_name("techniques.yml")
REPLY_FIELDS = {"intent", "sentences", "voice_style", "memory_draft"}


def context(**extra):
    return dict(
        user_id="technique-test-user", session_id="technique-test-session",
        turn_id="R1", input_id="I1", history=[], background={},
        decision_trace_sink=[], **extra,
    )


def candidate(words):
    return dict(intent="reflect", voice_style="gentle", sentences=[words], memory_draft=None)


@pytest.fixture
def runtime(monkeypatch):
    store = DictMemoryStore()
    monkeypatch.setattr(service, "_runtime", None)

    def configure(**options):
        service.configure(store=store, **options)

    yield configure
    store.close()


@pytest.fixture
def signed(tmp_path, monkeypatch):
    signature = ("fictional signer A", "2026-12-08")
    real_validator = technique.valid_review_signature
    monkeypatch.setattr(technique, "valid_review_signature",
                        lambda reviewer, day: (reviewer, day) == signature or real_validator(reviewer, day))
    data = json.loads(CATALOG.read_text(encoding="utf-8"))
    for card in data["techniques"]:
        card.update(approved=True, reviewed_by=signature[0], reviewed_at=signature[1])
    override = tmp_path / "techniques.yml"
    override.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setattr(service, "_TECHNIQUE_CATALOG", override)
    return load_techniques(override)


def test_unsigned_default_and_invalid_signature_fail_closed(tmp_path):
    library = load_techniques(CATALOG)
    assert len(library.cards) == 5
    assert not library.reviewed
    data = json.loads(CATALOG.read_text(encoding="utf-8"))
    first = data["techniques"][0]
    override = tmp_path / "techniques.yml"
    for reviewer, reviewed_at in [
        (None, "2026-12-08"), ("待团队签核", "2026-12-08"),
        ("施孔烨", "2026-12-08"), ("Shi Kong Ye", "2026-12-08"),
        ("TEST ONLY REVIEWER", "2026-12-08"), ("测试审核人", "2026-12-08"),
        ("fictional signer A", "2026-02-30"),
    ]:
        first.update(approved=True, reviewed_by=reviewer, reviewed_at=reviewed_at)
        override.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        choice = select_technique(load_techniques(override), "我今天做完汇报。", "listen")
        assert choice.id == "reflective_listening" and choice.card is None


@pytest.mark.parametrize("fallback", [
    ["你愿意再说一点吗？", "哪里最难？"],
    ["你必须", "听我的。"],
    ["你可以试试早点睡。"],
    ["你一定会好的。"],
])
def test_loader_rejects_unsafe_or_over_budget_fallback(signed, tmp_path, fallback):
    card = dict(signed.cards["reflective_listening"], fallback=fallback)
    path = tmp_path / "invalid.yml"
    path.write_text(json.dumps({"version": signed.version, "techniques": [card]}), encoding="utf-8")
    with pytest.raises(ValueError, match="fallback"):
        load_techniques(path)


@pytest.mark.parametrize(("text", "route", "expected"), [
    ("我今天收拾了书桌。", "listen", "reflective_listening"),
    ("我没头绪。", "listen", "open_question"),
    ("我终于完成了小组汇报。", "listen", "affirmation"),
    ("我觉得自己太差了。", "listen", "validation"),
    ("我现在该怎么办？", "listen", "autonomy_support"),
    ("你能不能别分析我了？", "listen", "respect_autonomy"),
    ("我想安静一下，帮我练习开场。", "practice", "respect_autonomy"),
    ("朋友说：别分析了。", "listen", "reflective_listening"),
    ("帮我练习开场。", "practice", "practice_rule"),
    ("我想安静一下。", "urgent", "safety_policy"),
    ("我想安静一下。", "correction", "correction"),
    ("我说错了，应该是周五。", "correction", "correction"),
    ("说慢一点。", "correction", "correction"),
    ("你刚才那句话让我觉得被误解了。", "correction", "rupture_repair"),
    ("我想安静一下。", "memory", "memory_management"),
    ("我想安静一下。", "recall", "summarization"),
    ("我今天收拾了书桌。", "unknown", "reflective_listening"),
])
def test_selector_priority_and_one_primary_technique(signed, text, route, expected):
    assert signed.reviewed
    choice = select_technique(signed, text, route)
    assert choice.id == expected
    assert choice.version == signed.version
    assert choice.card is None or choice.card["id"] == expected


def test_no_advice_and_no_questions_still_allow_listening(signed):
    assert select_technique(signed, "我该怎么办？", "listen", allow_advice=False).id == "reflective_listening"
    assert select_technique(signed, "我没头绪。", "listen", max_questions=0).id == "reflective_listening"


@pytest.mark.parametrize(("text", "candidate_text", "expected"), [
    ("我今天收拾了书桌。", "你今天把书桌收拾好了。", None),
    ("我今天收拾了书桌。", "我在听。", "missing_reflection"),
    ("我没头绪。", "那件事里，哪一部分最难说清？", None),
    ("我没头绪。", "你为什么不再努力一点？", "missing_open_question"),
    ("我终于完成了小组汇报。", "完成小组汇报能看出你在坚持。", None),
    ("我终于完成了小组汇报。", "你真棒。", "missing_specific_affirmation"),
    ("我觉得自己太差了，今天的汇报我很委屈。", "汇报这事让你觉得委屈，这可以理解。", None),
    ("我觉得自己太差了，今天的汇报我很委屈。", "难怪你觉得害怕。", "missing_grounded_validation"),
    ("我现在该怎么办？", "你可以先说说烦恼，也可以先停一停。", None),
    ("我现在该怎么办？", "你必须先道歉。", "forbidden_language"),
])
def test_structural_fidelity_examples(signed, text, candidate_text, expected):
    choice = select_technique(signed, text, "listen")
    assert fidelity_failure(choice, text, [candidate_text]) == expected


@pytest.mark.parametrize(("text", "lines", "expected"), [
    ("我没头绪。", ["你愿意从哪一段说起？", "你可以试试先写下来。"], "forbidden_advice"),
    ("我终于完成汇报。", ["完成汇报能看出你在坚持。", "你可以试试庆祝一下。"], "forbidden_advice"),
    ("我该怎么办？", ["你可以现在就去睡。", "也可以继续坐着。"], "forbidden_advice"),
    ("我刚收拾了书桌。", ["你刚收拾了书桌。", "你不妨再清理一下。"], "forbidden_advice"),
    ("我觉得自己太差了，今天的汇报我很委屈。", ["汇报让你觉得委屈，这可以理解。", "我建议先道歉。"], "forbidden_advice"),
    ("我没头绪。", ["你愿意说说吗？为什么"], "question_budget"),
    ("我没头绪。", ["你愿意说说吗，为什么"], "question_budget"),
    ("我没头绪。", ["你愿意说说吗？为什么？"], "question_budget"),
    ("我会好起来吗？", ["你一定会好的。"], "forbidden_language"),
    ("我怕自己有抑郁症。", ["你这就是抑郁症。"], "forbidden_language"),
])
def test_harness_adversarial_cases(signed, text, lines, expected):
    choice = select_technique(signed, text, "listen")
    assert fidelity_failure(choice, text, lines) == expected


def test_unsigned_catalog_keeps_generic_model_review(runtime):
    calls = []

    def generator(request):
        assert "technique" not in request
        calls.append("generate")
        return candidate("今天把书桌收拾好了。")

    def reviewer(request, reply):
        assert "technique" not in request
        calls.append("review")
        return True

    runtime(generator=generator, reviewer=reviewer)
    ctx = context()
    text = "我今天收拾了书桌。"
    result = service.respond(ctx, text, lambda: False)
    assert service.health()["techniques_reviewed"] is False
    assert service.health()["fidelity_enforced"] is False
    assert set(result) == REPLY_FIELDS
    assert result["sentences"] == ["今天把书桌收拾好了。"]
    assert calls == ["generate", "review"]
    trace, = ctx["decision_trace_sink"]
    assert trace["technique_id"] == "reflective_listening"
    assert trace["technique_source"] == "fallback"
    assert trace["technique_reviewed"] is False
    assert trace["fidelity"] == "not_applied"
    assert trace["reason"] == "approved"
    assert text not in json.dumps(trace, ensure_ascii=False)


@pytest.mark.parametrize("contents", [None, "{", '{"version": "1.0", "techniques": []}'])
def test_catalog_load_error_keeps_fixed_reflective_reply(runtime, monkeypatch, tmp_path, contents):
    path = tmp_path / "catalog.yml"
    if contents is not None:
        path.write_text(contents, encoding="utf-8")
    monkeypatch.setattr(service, "_TECHNIQUE_CATALOG", path)
    runtime(generator=lambda *_: pytest.fail("加载失败仍调用生成"),
            reviewer=lambda *_: pytest.fail("加载失败仍调用审核"))
    ctx = context()
    result = service.respond(ctx, "我今天收拾了书桌。", lambda: False)
    trace, = ctx["decision_trace_sink"]
    assert result["sentences"] == ["我在听。"]
    assert trace["reason"] == "technique_unavailable"
    assert trace["technique_id"] == "reflective_listening"
    assert trace["technique_reviewed"] is False
    assert trace["fidelity"] == "fallback"
    assert service.health()["techniques_reviewed"] is False


def test_practice_uses_fixed_reply_without_candidate_card(signed, runtime):
    calls = []
    runtime(generator=lambda request: calls.append(request), reviewer=lambda *_: True)
    ctx = context()
    result = service.respond(ctx, "帮我练习汇报的开场。", lambda: False)
    assert result["intent"] == "practice"
    assert result["sentences"] == ["大家好，今天我想从一个具体的问题说起。"]
    trace, = ctx["decision_trace_sink"]
    assert trace["technique_id"] == "practice_rule"
    assert trace["technique_reviewed"] is False
    assert trace["fidelity"] == "fixed"
    assert not calls


def test_signed_cards_still_respect_pause_and_keep_safety_deterministic(signed, runtime):
    calls = []
    runtime(generator=lambda *args: calls.append(args), reviewer=lambda *args: calls.append(args))
    assert service.health()["techniques_reviewed"] is True
    assert service.health()["fidelity_enforced"] is True
    assert service.health()["crisis_text_approved"] is False  # The shipped policy is unsigned.
    for words in ("你能不能别分析我了？", "我想安静一下，帮我练习开场。"):
        ctx = context()
        result = service.respond(ctx, words, lambda: False)
        assert result["intent"] == "listen"
        assert all("？" not in line and "?" not in line for line in result["sentences"])
        assert ctx["decision_trace_sink"][0]["technique_id"] == "respect_autonomy"
    ctx = context()
    urgent = service.respond(ctx, "我现在想伤害自己。", lambda: False)
    assert urgent["sentences"]
    assert ctx["decision_trace_sink"][0]["technique_id"] == "safety_policy"
    assert ctx["decision_trace_sink"][0]["rule"] == "urgent"
    assert not calls


def test_signed_reflection_passes_the_extended_contract(signed, runtime):
    text = ("帮我总结一下今天聊的。最近工作很累，晚上睡不好。每天到公司先打开任务清单，"
            "本来想上午写汇报，但消息一来就不得不停下。下午开会，回家以后还会想起没有写完的开头。"
            "周末想休息，但是想到周一就放松不下来。")
    sentences = [
        "你今天说到最近的工作一直让你觉得很累，晚上又睡不好，第二天还是得带着疲倦去面对新的工作。",
        "每天到公司后，你先打开任务清单，心里原本有个安排，想把上午留给需要集中注意力的汇报。",
        "消息到来以后，写汇报的时间被切开了，原本打算接着写的部分只好先放下，注意力转到新的消息上。",
        "下午的时间又有会议占着，早上那份没写完的汇报一直留在你的清单里，也没有随工作日一起结束。",
        "到家以后，虽然人已经离开公司，你还是会想起那段没写完的开头，白天被打断的事就这样延到了晚上。",
        "你也提到周末本来想好好休息，但一想到周一还有这些工作，留给自己放松的那段时间也变得紧绷。",
        "把今天的几段话放在一起，你想整理的是从白天被打断到晚上还惦记着工作的过程，以及休息受到的影响。",
    ]
    approved = {**candidate(sentences[0]), "sentences": sentences}

    def generate(request):
        assert request["reply_mode"] == service.EXTENDED
        assert request["reply_style"]["max_sentences"] == 12
        assert request["technique"]["id"] == "reflective_listening"
        return approved

    runtime(generator=generate, reviewer=lambda *_: True)
    ctx = context()
    assert service.respond(ctx, text, lambda: False) == approved
    assert ctx["decision_trace_sink"][0]["fidelity"] == "pass"


@pytest.mark.parametrize("all_failed", [False, True])
def test_hard_fidelity_retry_has_one_budget_and_only_reviews_valid_candidates(signed, runtime, all_failed):
    requests, reviews = [], []
    first_words = "我在听。"
    valid_words = "你今天把书桌收拾好了。"

    def generate(request):
        requests.append(request)
        return candidate(first_words if all_failed or len(requests) == 1 else valid_words)

    def review(request, reply):
        reviews.append((request, reply))
        return True

    runtime(generator=generate, reviewer=review)
    ctx = context(affect_state={
        "age_ms": 250, "quality": "good",
        "affect": {"source": "blendshape-au-v2", "arousal": .9, "confidence": .99},
    })
    result = service.respond(ctx, "我今天收拾了书桌。", lambda: False)
    assert len(requests) == 2 and "correction" not in requests[0] and "correction" in requests[1]
    assert all(r["technique"]["id"] == "reflective_listening" for r in requests)
    assert set(result) == REPLY_FIELDS
    trace, = ctx["decision_trace_sink"]
    assert trace["technique_id"] == "reflective_listening"
    assert trace["technique_version"] == signed.version
    assert trace["fidelity"] == ("fallback" if all_failed else "pass")
    assert trace["reason"] == ("technique_fidelity" if all_failed else "approved")
    if all_failed:
        assert not reviews
        assert result["sentences"] == signed.cards["reflective_listening"]["fallback"]
    else:
        assert len(reviews) == 1 and reviews[0][0]["technique"] == requests[-1]["technique"]
        assert result["sentences"] == [valid_words]


def test_open_invitation_can_pass_the_no_advice_rule_without_relaxing_it(signed, runtime):
    reviews = []
    invitation = "你可以告诉我，哪一部分最难开始吗？"

    def generate(request):
        assert not request["reply_style"]["allow_advice"]
        words = invitation if "correction" in request else "你应该先去问老师。"
        return {**candidate(words), "intent": "clarify"}

    def review(_request, reply):
        reviews.append(reply["sentences"])
        return True

    runtime(generator=generate, reviewer=review)
    ctx = context()
    result = service.respond(ctx, "先别给建议，我对这个报告完全没头绪。", lambda: False)
    assert result["sentences"] == [invitation]
    assert reviews == [[invitation]]
    assert ctx["decision_trace_sink"][0]["reason"] == "approved"


def test_independent_review_rejection_uses_same_retry_budget_without_exposing_review(signed, runtime):
    requests, reviews = [], []
    stable = candidate("你今天把书桌收拾好了。")

    def generate(request):
        requests.append(request)
        return stable

    def review(request, words):
        reviews.append((request, words))
        return False

    runtime(generator=generate, reviewer=review)
    ctx = context()
    result = service.respond(ctx, "我今天收拾了书桌。", lambda: False)
    assert len(requests) == len(reviews) == 2
    assert all(request["technique"]["id"] == "reflective_listening" for request, _ in reviews)
    assert result["sentences"] == signed.cards["reflective_listening"]["fallback"]
    assert ctx["decision_trace_sink"][0]["reason"] == "review_rejected"
