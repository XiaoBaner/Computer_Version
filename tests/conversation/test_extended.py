"""T7: brief 默认、extended 显式，两种模式共用出口校验。"""
import json
from io import BytesIO
from math import nextafter
from pathlib import Path

import pytest

from conversation import deadline, service
from conversation.memory import MemoryStore
from conversation.provider import ChatProvider

pytestmark = pytest.mark.t7


def context(**extra):
    return dict({"user_id": "demo-a", "session_id": "session-1", "turn_id": "R1",
                 "input_id": "I1", "background": {}, "history": []}, **extra)


_FIXTURE = Path(__file__).resolve().parents[1] / "fixtures" / "conversation" / "extended_reply.json"
_EXTENDED = json.loads(_FIXTURE.read_text(encoding="utf-8"))
EXTENDED_SENTENCES = _EXTENDED["sentences"]


@pytest.fixture(autouse=True)
def sandbox(tmp_path):
    db = MemoryStore(tmp_path / "extended.sqlite")
    service.configure(store=db)
    yield db
    service.configure()
    db.close()


def test_policy_declares_brief_and_extended_limits():
    policy = service._config().policy
    assert policy["max_sentences"] == 3 and policy["max_total_chars"] == 180
    extended = policy["extended"]
    assert extended["min_sentences"] == 6 and extended["max_sentences"] == 12
    assert (extended["min_total_chars"], extended["max_total_chars"]) == (300, 600)


@pytest.mark.parametrize("text,mode", [
    ("今天工作有点累，想找人说说话。", service.BRIEF),
    ("帮我总结一下今天聊的。", service.EXTENDED),
    ("给我一个睡前放松的方法。", service.EXTENDED),
    ("教我怎么练开场。", service.EXTENDED),
    ("带我练一下开场。", service.EXTENDED),
    ("我该怎么调整睡前节奏？", service.EXTENDED),
    ("可以怎么做？", service.EXTENDED),
    ("怎么开始？", service.EXTENDED),
    ("啊" * service.EXTENDED_MIN_USER_CHARS, service.EXTENDED),
    # 陈述句里碰巧出现“怎么调整/教我/给我建议”，不能拉成长回复。
    ("我最近怎么调整都睡不好。", service.BRIEF),
    ("妈妈教我要坚强，可我真的撑不住了。", service.BRIEF),
    ("他给我建议的时候总是很强势。", service.BRIEF),
    ("他刚才说“帮我总结一下”。", service.BRIEF),
    ("老师说可以帮我整理，我打算自己写。", service.BRIEF),
    ("我不想让你帮我总结，我就想接着说。", service.BRIEF),
    ("我不想从头讲。", service.BRIEF),
    ("我从头讲过一遍。", service.BRIEF),
    ("我还在想我该怎么开始，但先听我说。", service.BRIEF),
    ("帮我总结一下，不用了，先听我说完。", service.BRIEF),
    ("我希望你分步骤说。", service.EXTENDED),
    ("今天特别乱，能不能帮我梳理一下？", service.EXTENDED),
    ("不用总结，但是请你帮我整理一下。", service.EXTENDED),
    ("啊" * service.EXTENDED_MIN_USER_CHARS + "。先听我说完。", service.BRIEF),
])
def test_reply_mode_is_explicit_not_length_by_default(text, mode):
    assert service.reply_mode(text) == mode


def test_extended_candidate_needs_minimum_sentences_and_total_chars():
    limits = service._limits(service._config().policy, service.EXTENDED)
    short = {"intent": "listen", "voice_style": "gentle",
             "sentences": EXTENDED_SENTENCES[:3], "memory_draft": None}
    assert service._invalid_candidate(short, limits)
    good = {"intent": "listen", "voice_style": "gentle",
            "sentences": EXTENDED_SENTENCES, "memory_draft": None}
    assert 300 <= sum(map(len, EXTENDED_SENTENCES)) <= 600
    assert not service._invalid_candidate(good, limits)


def test_two_questions_still_fail_in_extended():
    limits = service._limits(service._config().policy, service.EXTENDED)
    sentences = list(EXTENDED_SENTENCES)
    sentences[3] = "第二，把休息当成一件小事，你今晚愿意试试吗？"
    candidate = {"intent": "listen", "voice_style": "gentle",
                 "sentences": sentences, "memory_draft": None}
    assert service._invalid_candidate(candidate, limits)


def test_extended_request_reaches_generator_with_mode_and_is_approved(sandbox):
    seen, decisions = {}, []
    candidate = {"intent": "listen", "voice_style": "gentle",
                 "sentences": EXTENDED_SENTENCES, "memory_draft": None}

    def generator(ctx):
        seen.update(ctx)
        return candidate

    service.configure(store=sandbox, generator=generator, reviewer=lambda *_: True,
                      on_decision=decisions.append)
    reply = service.respond(context(), "帮我总结一下今天聊的。", lambda: False)
    assert seen["reply_mode"] == service.EXTENDED
    assert reply["sentences"] == EXTENDED_SENTENCES
    assert decisions == ["approved"]


def test_short_candidate_in_extended_falls_back_to_brief_not_long_text(sandbox):
    decisions = []
    brief = {"intent": "listen", "voice_style": "gentle",
             "sentences": ["我在听。", "你想从哪里说起？"], "memory_draft": None}
    service.configure(store=sandbox, generator=lambda _: brief,
                      reviewer=lambda *_: True, on_decision=decisions.append)
    reply = service.respond(context(), "帮我总结一下今天聊的。", lambda: False)
    assert decisions[-1] == "invalid_structure"
    assert 1 <= len(reply["sentences"]) <= 3
    assert sum(map(len, reply["sentences"])) <= 180


def test_assistant_sentences_merge_into_one_history_turn(sandbox):
    seen = {}

    def generator(ctx):
        seen.update(ctx)
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["我在听。"], "memory_draft": None}

    service.configure(store=sandbox, generator=generator, reviewer=lambda *_: True)
    ctx = context(history=[
        {"role": "assistant", "text": "我在听。"},
        {"role": "assistant", "text": "你愿意多说一点吗？"},
        {"role": "user", "text": "今天工作有点累，想找人说说话。"},
    ])
    service.respond(ctx, "今天工作有点累，想找人说说话。", lambda: False)
    assert seen["history"] == [
        {"role": "assistant", "text": "我在听。你愿意多说一点吗？"},
    ]


def test_provider_uses_a_larger_token_budget_only_for_extended():
    payloads = []

    class Response(BytesIO):
        def __init__(self):
            super().__init__(json.dumps({"choices": [{"message": {"content": json.dumps(
                {"intent": "listen", "voice_style": "gentle",
                 "sentences": ["我在听。"], "memory_draft": None})}}]}).encode())

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def transport(request, timeout=None):
        payloads.append(json.loads(request.data))
        return Response()

    provider = ChatProvider("https://example.com/v1/chat/completions", "demo", transport=transport)
    provider.generate({"reply_mode": "brief"})
    provider.generate({"reply_mode": "extended"})
    assert [payload["max_tokens"] for payload in payloads] == [600, 2000]


def test_extended_review_gets_the_extended_timeout(monkeypatch):
    timeouts = []
    # Addition rounds upward here, so subtracting the clock alone can
    # report slightly more time than the original request budget.
    monkeypatch.setattr(deadline, "monotonic", lambda: nextafter(4096, 0))

    class Response(BytesIO):
        def __init__(self):
            super().__init__(json.dumps({"choices": [{"message": {
                "content": json.dumps({"allow": True})}}]}).encode())

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

    def transport(_request, timeout=None):
        timeouts.append(timeout)
        return Response()

    provider = ChatProvider("https://example.com/v1/chat/completions", "demo",
                            timeout=5.0, extended_timeout=55.0, transport=transport)
    candidate = {"intent": "listen", "voice_style": "gentle",
                 "sentences": ["我在听。"], "memory_draft": None}
    assert provider.review({"reply_mode": "extended"}, candidate) is True
    assert provider.review({"reply_mode": "brief"}, candidate) is True
    # 传输层拿到的是截止时刻换算出的剩余秒数，只会略小于配置值。
    assert len(timeouts) == 2
    assert 54.9 < timeouts[0] <= 55.0
    assert 4.9 < timeouts[1] <= 5.0
