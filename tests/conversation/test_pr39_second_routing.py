"""Production-default routing checks for scoped dialogue requests."""

import json
from pathlib import Path

import pytest

from conversation import service
from conversation.fixture_memory import DictMemoryStore


_EXTENDED_FIXTURE = Path(__file__).resolve().parents[1] / "fixtures/conversation/extended_reply.json"
_EXTENDED_REPLY = json.loads(_EXTENDED_FIXTURE.read_text(encoding="utf-8"))["sentences"]


@pytest.fixture
def run_turn():
    store = DictMemoryStore()

    def run(text, sentences=None, *, history=()):
        generated, reviewed, trace = [], [], []
        short = ["我听到了。"] if sentences is None else sentences

        def generate(request):
            generated.append(request)
            reply = _EXTENDED_REPLY if sentences is None and request["reply_mode"] == service.EXTENDED else short
            return service._reply("listen", "gentle", *reply)

        def review(context, candidate):
            reviewed.append((context, candidate))
            return True

        service.configure(store=store, generator=generate, reviewer=review)
        assert service.health()["techniques_reviewed"] is False
        context = {
            "user_id": "example", "session_id": "second-routing", "turn_id": "R1", "input_id": "IN1",
            "history": list(history), "background": {}, "decision_trace_sink": trace,
        }
        result = service.respond(context, text, lambda: False)
        assert len(trace) == 1
        return result["sentences"], generated, reviewed, trace[0]

    yield run
    service.configure()
    store.close()


@pytest.mark.parametrize("text", [
    "老师昨天帮我总结了一遍，我想说另一件事。",
    "他问我该怎么调整作息，我也不清楚。",
    "今天我才明白自己该怎么调整节奏。",
    "昨天老师教我怎么练开场，我到现在还是紧张。",
    "她说：‘带我练一下开场’，我只是转述。",
    "不用教我怎么练开场，我只是想倾诉。",
    "练了一次开场，感觉有进步。",
    "你帮我总结过一次，今天我想说说别的。",
])
def test_reported_or_declined_request_stays_brief_without_redirecting_to_practice(run_turn, text):
    assert service.reply_mode(text) == service.BRIEF
    sentences, generated, reviewed, trace = run_turn(text)
    assert sentences == ["我听到了。"]
    assert len(generated) == len(reviewed) == 1
    assert generated[0]["reply_mode"] == service.BRIEF
    assert trace["rule"] == "listen"


@pytest.mark.parametrize("text", [
    "老师昨天帮我总结过一次。不过请帮我总结一下今天聊的。",
    "你能帮我总结一下吗？",
])
def test_direct_summary_request_still_reaches_the_extended_provider(run_turn, text):
    sentences, generated, reviewed, trace = run_turn(text)
    assert sentences == _EXTENDED_REPLY
    assert len(generated) == len(reviewed) == 1
    assert generated[0]["reply_mode"] == service.EXTENDED
    assert trace["reason"] == "approved"


@pytest.mark.parametrize(("text", "expected"), [
    ("今天想练一下开场。", "大家好，今天我想从一个具体的问题说起。"),
    ("能陪我练一下开场吗？", "大家好，今天我想从一个具体的问题说起。"),
    ("你能教我怎么练习做汇报吗？", "我们先练第一句。"),
])
def test_direct_practice_request_still_gets_existing_fixed_reply(run_turn, text, expected):
    sentences, generated, reviewed, trace = run_turn(text)
    assert not generated and not reviewed
    assert sentences == [expected]
    assert trace["technique_id"] == "practice_rule"


def test_explicit_single_sentence_limit_overrides_summary_length(run_turn):
    text = "帮我整理一下经历，尽量只用一句话。"
    assert service.reply_mode(text) == service.BRIEF
    sentences, generated, reviewed, trace = run_turn(text)
    assert sentences == ["我听到了。"]
    assert len(generated) == len(reviewed) == 1
    assert generated[0]["reply_style"]["max_sentences"] == 1
    assert trace["reason"] == "approved"


def test_no_question_request_applies_to_an_explicit_summary(run_turn):
    text = "这次你先不要问我，帮我总结一下今天聊的。"
    sentences, generated, reviewed, _ = run_turn(text)
    assert service.reply_mode(text) == service.EXTENDED
    assert generated and all(item["reply_style"]["max_questions"] == 0 for item in generated)
    assert not reviewed
    assert not any(service._question_count(sentence) for sentence in sentences)


def test_waiting_for_the_user_to_finish_does_not_deliver_a_followup(run_turn):
    question = "你还想说什么？"
    sentences, generated, reviewed, _ = run_turn("等等我还没讲完，别急着分析。", [question])
    assert all(item["reply_style"]["max_questions"] == 0 for item in generated)
    assert not reviewed
    assert not any(service._question_count(sentence) for sentence in sentences)


def test_no_analysis_still_answers_an_explicit_grounded_recall(run_turn):
    history = [{"role": "user", "text": "组会彩排定在周五。"}]
    sentences, generated, reviewed, trace = run_turn("别分析我，先帮我回想组会彩排是周几？", history=history)
    assert sentences == ["你刚才说的是周五。"]
    assert not generated and not reviewed
    assert trace["rule"] == "recall"
