"""T022-T024: one reader + one serial review consumer under a fake clock.

The provider transport is replaced by an in-memory SSE/JSON double (no network).
Every timestamp comes from ``deadline.monotonic`` patched to a fake clock, so the
turn budget / per-request timeout / review deadline behaviour is deterministic.
"""
import io
import json
from unittest.mock import patch

import pytest

from conversation import deadline, service
from conversation.memory import MemoryStore
from conversation.provider import ChatProvider

SENTENCES = ["今天确实很辛苦。", "总算能休息一会儿了。", "你想先从哪儿说起？"]
BUDGET = deadline.TURN_SECONDS - deadline.DELIVERY_MARGIN_SECONDS  # 11.75s


def _ctx(hooks):
    return {"user_id": "demo", "session_id": "s1", "turn_id": "R1", "input_id": "I1",
            "background": {}, "history": [], "provider_deadline": BUDGET,
            "_stream_hooks": hooks}


def _sse_transport(clock, *, first_ms, review_ms, review_timeout=None, on_review=None):
    """Build a transport double sharing ``clock['now_ms']``.

    ``on_review(prefix, timeout)`` may override the review outcome:
    return False -> allow=false; raise -> transport exception; 'deadline' ->
    advance the clock to the turn deadline and allow.
    """
    def transport(request, timeout):
        body = json.loads(request.data)
        if body["stream"]:
            clock.setdefault("gen_timeouts", []).append(timeout)
            clock["now_ms"] += first_ms
            lines = [
                "data: " + json.dumps({"choices": [{"delta": {"content": text}}]})
                for text in SENTENCES
            ]
            return io.BytesIO(("\n\n".join(lines) + "\n\ndata: [DONE]\n\n").encode())
        prefix = json.loads(body["messages"][1]["content"])["candidate"]["sentences"]
        assert prefix == SENTENCES[:len(prefix)]
        clock.setdefault("reviews", []).append({"prefix": list(prefix), "timeout": timeout,
                                                "start_ms": clock["now_ms"]})
        outcome = on_review(prefix, timeout) if on_review else True
        if outcome == "deadline":
            clock["now_ms"] = int(BUDGET * 1000)
            allow = True
        elif isinstance(outcome, Exception):
            raise outcome
        else:
            allow = bool(outcome)
        clock["now_ms"] += review_ms
        if review_timeout is not None:
            clock["review_timeouts"] = review_timeout
        result = {"choices": [{"message": {"content": json.dumps({"allow": allow})}}]}
        return io.BytesIO(json.dumps(result).encode())
    return transport


def _configure_provider(clock, transport, *, timeout=5.0):
    provider = ChatProvider("http://localhost/fake", "demo", reviewer_model="reviewer",
                            transport=transport, timeout=timeout)
    store = MemoryStore(":memory:")
    decisions, deltas, sentences, summaries = [], [], [], []

    def sentence(text, style):
        sentences.append((text, style))

    def summary(value):
        summaries.append(dict(value))

    service.configure(store=store, generator=provider.generate, reviewer=provider.review,
                      on_decision=decisions.append)
    hooks = {"delta": deltas.append, "sentence": sentence, "summary": summary,
             "model_delta": lambda fragment: None}
    return provider, store, decisions, deltas, sentences, summaries, hooks


@pytest.fixture(autouse=True)
def reset_service():
    yield
    service.configure()


@pytest.mark.parametrize("timeout", [5.0, 25.0])
def test_t022_reader_and_reviewer_deliver_three_at_5650ms(timeout):
    """T022 (10 runs/config): 3 sentences arrive together at 4000ms; each review
    takes 550ms fake time.  Brief turn budget is 11.75s, independent of the
    5s/25s single-request setting.  All 3 cumulative prefixes are reviewed and
    delivered, complete at 5650ms."""
    for run in range(10):
        clock = {"now_ms": 0}
        transport = _sse_transport(clock, first_ms=4000, review_ms=550)
        provider, store, decisions, deltas, sentences, summaries, hooks = \
            _configure_provider(clock, transport, timeout=timeout)
        try:
            with patch.object(deadline, "monotonic", lambda: clock["now_ms"] / 1000):
                result = service.respond(_ctx(hooks), "今天忙了一整天。", lambda: False)
        finally:
            store.close()
        label = f"run={run} timeout={timeout}"
        assert provider.timeout == timeout, label
        # generation request timeout = min(config, remaining budget=11.75)
        assert clock["gen_timeouts"] == [pytest.approx(min(timeout, BUDGET))], label
        # all three cumulative prefixes reviewed in order, each 550ms
        assert [r["prefix"] for r in clock["reviews"]] == [
            [SENTENCES[0]], SENTENCES[:2], SENTENCES[:3]], label
        assert [r["start_ms"] for r in clock["reviews"]] == [4000, 4550, 5100], label
        for index, review in enumerate(clock["reviews"]):
            expected = min(timeout, BUDGET - review["start_ms"] / 1000)
            assert review["timeout"] == pytest.approx(expected), (label, index)
        # Negative control: synchronous review would stop at 2/3 (5s timeout
        # expires while review blocks the reader) or 1/3.
        assert deltas == SENTENCES, label
        assert [text for text, _ in sentences] == SENTENCES, label
        assert result["sentences"] == SENTENCES, label
        assert decisions == ["approved_stream"], label
        assert clock["now_ms"] == 5650, label
        assert summaries[-1]["reason"] == "approved_stream", label
        assert summaries[-1]["complete"] is True, label
        assert (summaries[-1]["read"], summaries[-1]["approved"],
                summaries[-1]["sent"]) == (3, 3, 3), label
        assert summaries[-1]["budget_exhausted"] is False, label


def test_t023_review_deadline_stops_after_first_sentence(caplog):
    """T023 (10 runs): 3 sentences ready at 10750ms, 25s request config, 550ms
    per review, 11.75s turn budget.  Only sentence 1 is approved (11300ms);
    sentence 2's review crosses the deadline -> decision review_timeout,
    complete False, and no unreviewed text leaks anywhere."""
    import logging
    caplog.set_level(logging.INFO, logger="conversation")
    for run in range(10):
        caplog.clear()
        clock = {"now_ms": 0}
        transport = _sse_transport(clock, first_ms=10750, review_ms=550)
        provider, store, decisions, deltas, sentences, summaries, hooks = \
            _configure_provider(clock, transport, timeout=25.0)
        try:
            with patch.object(deadline, "monotonic", lambda: clock["now_ms"] / 1000):
                result = service.respond(_ctx(hooks), "今天忙了一整天。", lambda: False)
        finally:
            store.close()
        label = f"run={run}"
        assert clock["gen_timeouts"] == [pytest.approx(BUDGET)], label
        assert [r["prefix"] for r in clock["reviews"]] == [[SENTENCES[0]], SENTENCES[:2]], label
        assert clock["reviews"][0]["timeout"] == pytest.approx(1.0), label
        assert clock["reviews"][1]["timeout"] == pytest.approx(0.45), label
        assert deltas == [SENTENCES[0]], label
        assert [text for text, _ in sentences] == [SENTENCES[0]], label
        assert result["sentences"] == [SENTENCES[0]], label
        assert decisions == ["review_timeout"], label
        summary = summaries[-1]
        assert summary["reason"] == "review_timeout", label
        assert summary["complete"] is False, label
        assert (summary["read"], summary["approved"], summary["sent"]) == (3, 1, 1), label
        assert summary["budget_exhausted"] is True, label
        # Unreviewed sentences 2/3 never reach any channel or the logs.
        logged = caplog.text
        for channel in (deltas, [t for t, _ in sentences], result["sentences"], [logged]):
            joined = "".join(channel) if isinstance(channel, list) else channel
            assert SENTENCES[1] not in joined, label
            assert SENTENCES[2] not in joined, label
        assert 'stream_summary' in logged, label


def _run_t024(mode):
    """Three first-candidate review outcomes with receiver/store/log spies."""
    clock = {"now_ms": 0}
    candidate_texts = list(SENTENCES)

    class SpyStore:
        WRITES = {"archive_turn", "archive_sentence", "record_source", "apply_memory",
                  "apply_memory_with_status", "save_summary", "set_archive_consent",
                  "start_archive_session", "close_archive_session", "delete_summary",
                  "delete_archive", "save_draft", "confirm_draft", "reject_draft"}

        def __init__(self, inner):
            self.inner = inner
            self.writes = []

        def __getattr__(self, name):
            attr = getattr(self.inner, name)
            if name in self.WRITES:
                def spy(*args, **kwargs):
                    self.writes.append(name)
                    return attr(*args, **kwargs)
                return spy
            return attr

    seen_at_review = {}

    def stream(_context):
        for text in candidate_texts:
            yield text

    def reviewer(_context, candidate):
        seen_at_review["delta"] = list(deltas)
        seen_at_review["sentences"] = list(sentences)
        seen_at_review["candidate"] = list(candidate["sentences"])
        if mode == "reject":
            return False
        if mode == "exception":
            raise RuntimeError("reviewer exploded: " + candidate_texts[0])
        if mode == "deadline":
            clock["now_ms"] = int(BUDGET * 1000)
            return True
        return True

    store = SpyStore(MemoryStore(":memory:"))
    decisions, deltas, sentences, summaries, model_deltas = [], [], [], [], []
    hooks = {"delta": deltas.append,
             "sentence": lambda text, style: sentences.append(text),
             "model_delta": model_deltas.append,
             "summary": lambda value: summaries.append(dict(value))}
    history = []
    context = _ctx(hooks)
    context["history"] = history
    service.configure(store=store, generator=lambda _c: None, reviewer=reviewer,
                      stream_generator=stream, on_decision=decisions.append)
    try:
        with patch.object(deadline, "monotonic", lambda: clock["now_ms"] / 1000):
            result = service.respond(context, "今天忙了一整天。", lambda: False)
    finally:
        store.inner.close()
    return {"mode": mode, "result": result, "decisions": decisions, "deltas": deltas,
            "sentences": sentences, "summaries": summaries, "hooks": hooks,
            "model_deltas": model_deltas, "writes": store.writes, "history": history,
            "seen_at_review": seen_at_review}


@pytest.mark.parametrize("mode,expected", [
    ("reject", "review_reject"),
    ("exception", "provider_error"),
    ("deadline", "review_timeout"),
])
def test_t024_unapproved_candidate_never_leaves_review(mode, expected, caplog):
    """T024 (10 runs per outcome): first candidate awaits review; reject,
    reviewer exception, or approval that lands exactly on the review deadline.
    Unapproved candidate count is 0 in delta, captions, TTS/hooks, history,
    memory/archive writes and logs; the first termination cause is kept."""
    import logging
    caplog.set_level(logging.INFO, logger="conversation")
    for run in range(10):
        caplog.clear()
        out = _run_t024(mode)
        label = f"{mode} run={run}"
        # Nothing was released before the review returned.
        assert out["seen_at_review"]["delta"] == [], label
        assert out["seen_at_review"]["sentences"] == [], label
        assert out["seen_at_review"]["candidate"] == [SENTENCES[0]], label
        # Zero unapproved content on every receiver channel.
        assert out["deltas"] == [], label
        assert out["sentences"] == [], label
        assert out["writes"] == [], label
        assert out["history"] == [], label
        assert out["decisions"] == [expected], label
        summary = out["summaries"][-1]
        assert summary["reason"] == expected, label
        assert summary["complete"] is False, label
        assert summary["approved"] == 0 and summary["sent"] == 0, label
        assert summary["read"] >= 1, label
        joined_result = "".join(out["result"]["sentences"])
        for text in SENTENCES:
            assert text not in joined_result, label
            assert text not in caplog.text, label
        # The exception object's message (which quotes the candidate) must not
        # be written into the logs either.
        assert "reviewer exploded" not in caplog.text, label
        assert out["result"]["sentences"] != [], label
