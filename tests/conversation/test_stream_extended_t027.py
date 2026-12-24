"""B005 T027: extended long answer (6 sentences / 300 chars) around DONE.

Only the model/reviewer calls are local deterministic fixtures.  The real
streaming reader/consumer, sentence boundary logic, review gate and summary
accounting run unchanged.
"""
import threading
import time

import pytest

from conversation import deadline, service
from conversation.memory import MemoryStore

EXTRA = "我们还有时间慢慢来也来得及。"
BASE = [
    "第一句先接住你现在的感受，我们今天不着急，慢慢把心里的事情一件一件说清楚。",
    "第二句再展开一点刚才的内容，让你知道我在认真听，也不会打断你的节奏和思路。",
    "第三句帮你把今天发生的事情按顺序理一理，哪些已经过去，哪些还可以留到明天。",
    "第四句说说你可以怎样给自己留一点缓冲，不用马上解决所有问题，先喘口气也行。",
    "第五句提醒你不必一次把所有事情都做完，我们挑一件最不急的事放到明天再说吧。",
    "第六句回到你刚才最在意的那个重点，从这里开始，我们只迈出最小的一步就很好。",
]
SENTENCES = [text[:-1] + EXTRA for text in BASE]
USER_TEXT = "帮我总结一下今天聊的。"


@pytest.fixture(autouse=True)
def reset_service():
    yield
    service.configure()


@pytest.mark.parametrize("run", range(10))
def test_t027_extended_six_sentences_exact_order_around_done(run, monkeypatch):
    assert len(SENTENCES) == 6
    assert all(len(text) == 50 for text in SENTENCES)
    assert sum(len(text) for text in SENTENCES) == 300
    assert service.reply_mode(USER_TEXT) == service.EXTENDED
    gate_calls = []
    original_gate = service._gate

    def spy_gate(reply, limits):
        gate_calls.append(dict(limits))
        return original_gate(reply, limits)

    monkeypatch.setattr(service, "_gate", spy_gate)
    reviews = []
    decisions = []
    events = []
    summaries = []
    model_deltas = []

    def stream(_ctx):
        for text in SENTENCES:
            yield text
        # Generator exhaustion is the service-visible DONE marker: the next
        # next(iterator) returns StopIteration right after the last sentence.

    def reviewer(ctx, candidate):
        prefix = list(candidate["sentences"])
        reviews.append({
            "mode": ctx.get("reply_mode"),
            "streaming": (ctx.get("streaming") or {}).get("index"),
            "prefix": prefix,
        })
        return True

    hooks = {
        "delta": lambda text: events.append(("delta", text)),
        "sentence": lambda text, style: events.append(("sentence", text)),
        "summary": lambda value: summaries.append(dict(value)),
        "model_delta": model_deltas.append,
    }
    store = MemoryStore(":memory:")
    service.configure(store=store, generator=lambda _c: None, reviewer=reviewer,
                      stream_generator=stream, on_decision=decisions.append)
    ctx = {"user_id": "demo", "session_id": "s1", "turn_id": f"R1-t027-{run}",
           "input_id": "I1", "background": {}, "history": [],
           "provider_deadline": deadline.monotonic() + 90.0,
           "_stream_hooks": hooks}
    try:
        result = service.respond(ctx, USER_TEXT, lambda: False)
    finally:
        store.close()
    label = f"run={run}"
    # Each cumulative prefix 1..6 is reviewed in extended mode.
    assert [item["mode"] for item in reviews] == ["extended"] * 6, label
    assert [item["streaming"] for item in reviews] == list(range(6)), label
    assert [item["prefix"] for item in reviews] == [
        SENTENCES[:index] for index in range(1, 7)], label
    expected_events = []
    for sentence in SENTENCES:
        expected_events.extend([("delta", sentence), ("sentence", sentence)])
    assert events == expected_events, label
    assert result["sentences"] == SENTENCES, label
    assert decisions == ["approved_stream"], label
    summary = summaries[-1]
    assert summary["reason"] == "approved_stream", label
    assert summary["complete"] is True, label
    assert summary["mode"] == "extended", label
    assert (summary["read"], summary["approved"], summary["sent"]) == (6, 6, 6), label
    # No brief re-validation / appended seventh fallback sentence.
    assert gate_calls == [], label
    assert "我在听。" not in result["sentences"], label
    assert len(result["sentences"]) == 6, label
    # No leftover reader thread after DONE.
    deadline_wait = time.time() + 0.5
    reader_name = f"stream-reader-R1-t027-{run}"
    while any(t.name == reader_name for t in threading.enumerate()) and time.time() < deadline_wait:
        time.sleep(0.01)
    assert not any(t.name == reader_name for t in threading.enumerate()), label
    assert len(model_deltas) == 6, label
