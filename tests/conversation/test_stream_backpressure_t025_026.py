"""B005 T025/T026: partial rejection, bounded FIFO and cancellation wake-up.

These are deterministic flow tests for the real ``service.respond`` streaming
path (reader thread + serial review consumer).  Only the model/reviewer calls
are local fixtures; queue limits, hooks and summary accounting are production
code.
"""
import threading
import time

import pytest

from conversation import deadline, service
from conversation.memory import MemoryStore


@pytest.fixture(autouse=True)
def reset_service():
    yield
    service.configure()


def _ctx(hooks, cancel_token=None):
    return {"user_id": "demo", "session_id": "s1", "turn_id": "R1", "input_id": "I1",
            "background": {}, "history": [],
            "provider_deadline": deadline.monotonic() + 30.0,
            "_stream_hooks": hooks}


def _hooks():
    deltas, sentences, summaries = [], [], []
    return {
        "delta": deltas.append,
        "sentence": lambda text, style: sentences.append(text),
        "summary": lambda value: summaries.append(dict(value)),
        "model_delta": lambda fragment: None,
    }, deltas, sentences, summaries


def _reader_threads(turn_id="R1"):
    return [thread for thread in threading.enumerate()
            if thread.name == f"stream-reader-{turn_id}"]


@pytest.mark.parametrize("run", range(10))
def test_t025_second_rejected_third_queued_clears_unreviewed(run, caplog):
    """T025 (10 runs): sentence 1 accepted, sentence 2 rejected while sentence 3
    is already queued.  Only the approved first sentence is delivered once; the
    unreviewed queue is cleared and the terminal reason is review_reject."""
    import logging
    caplog.set_level(logging.INFO, logger="conversation")
    turn_id = f"R1-t025-{run}"
    sentences = ["第一句已经通过审核。", "第二句会被拒绝。", "第三句已经排在队列里。"]
    third_queued = threading.Event()
    release_reader = threading.Event()
    reviews = []

    def stream(_ctx):
        for text in sentences:
            yield text
        # The reader reaches this line only after it has processed and queued
        # the third sentence (next() is called after buffer.feed/put).
        third_queued.set()
        release_reader.wait(5)

    def reviewer(_ctx, candidate):
        prefix = list(candidate["sentences"])
        reviews.append(prefix)
        if len(prefix) == 2:
            assert third_queued.wait(2), "third sentence was not queued before second review"
            release_reader.set()
            return False
        return True

    hooks, deltas, sent, summaries = _hooks()
    store = MemoryStore(":memory:")
    service.configure(store=store, generator=lambda _c: None, reviewer=reviewer,
                      stream_generator=stream, on_decision=lambda reason: None)
    ctx = _ctx(hooks)
    ctx["turn_id"] = turn_id
    try:
        result = service.respond(ctx, "今天有点累。", lambda: False)
    finally:
        store.close()
    label = f"run={run}"
    assert reviews == [sentences[:1], sentences[:2]], label
    assert deltas == [sentences[0]], label
    assert sent == [sentences[0]], label
    assert result["sentences"] == [sentences[0]], label
    summary = summaries[-1]
    assert summary["reason"] == "review_reject", label
    assert summary["complete"] is False, label
    assert (summary["read"], summary["approved"], summary["sent"]) == (3, 1, 1), label
    assert summary["cleared"] == 1, label
    # Reader runs ahead of review: at its peak sentence 1 was taken and
    # sentences 2 and 3 were queued, so the high-water mark is 2 or 3.
    assert 2 <= summary["peak_items"] <= 3, label
    # Negative control: no continuation, no fallback sentence, no unreviewed leak.
    joined_logs = caplog.text
    for channel in (deltas, sent, result["sentences"], [joined_logs]):
        joined = "".join(channel) if isinstance(channel, list) else channel
        assert sentences[1] not in joined, label
        assert sentences[2] not in joined, label
    assert result["sentences"] != ["我在听。"], label
    assert _reader_threads(turn_id) == [], label


def test_t026_fifo_exact_caps_tail_and_wakeup():
    """T026 unit boundaries: 16 queued / 8192 bytes accepted; 17th queued and
    8193rd byte abort with buffer_limit after clearing; take() wakes on cancel
    and close, and put() refuses after close."""
    # 16 items / 8192 bytes boundary.
    fifo = service._CandidateFIFO()
    item = "a" * 509 + "中"
    assert len(item.encode("utf-8")) == 512
    for _index in range(16):
        assert fifo.put(item) is True
    assert fifo.state() == {"done": False, "error": None, "pending": 16, "bytes": 8192}
    assert fifo.put("b") is False
    assert fifo.error() == "buffer_limit"
    assert fifo.state()["pending"] == 0 and fifo.state()["bytes"] == 0
    assert fifo.cleared == 16 and fifo.peak_items == 16 and fifo.peak_bytes == 8192

    # 8192 accepted; a single extra byte (including unbounded token tail) fails.
    fifo = service._CandidateFIFO()
    assert fifo.put("a" * 8192, 0) is True
    assert fifo.check_tail(1) is False
    assert fifo.error() == "buffer_limit"
    assert fifo.state()["pending"] == 0 and fifo.cleared == 1
    assert fifo.peak_bytes == 8193

    fifo = service._CandidateFIFO()
    assert fifo.check_tail(8192) is True
    assert fifo.check_tail(8193) is False
    assert fifo.error() == "buffer_limit" and fifo.peak_bytes == 8193

    # Empty-queue waiter wakes on cancellation without waiting for a reader.
    fifo = service._CandidateFIFO()
    cancelled = threading.Event()
    box = {}

    def waiter():
        box["value"] = fifo.take(cancelled.is_set)

    thread = threading.Thread(target=waiter)
    thread.start()
    time.sleep(0.05)
    cancelled.set()
    thread.join(0.5)
    assert not thread.is_alive()
    assert box["value"] is None
    assert fifo.error() == "cancelled"
    assert fifo.put("late") is False

    # Closing wakes a blocked empty-queue waiter.
    fifo = service._CandidateFIFO()
    box = {}
    thread = threading.Thread(target=lambda: box.setdefault("value", fifo.take(lambda: False)))
    thread.start()
    time.sleep(0.05)
    fifo.close()
    thread.join(0.5)
    assert not thread.is_alive()
    assert box["value"] is None


def _blocked_stream_run(monkeypatch, *, stream_sentences, overflow_event_name):
    release = threading.Event()
    review_started = threading.Event()
    overflow = threading.Event()
    hooks, deltas, sent, summaries = _hooks()
    if overflow_event_name == "put":
        original = service._CandidateFIFO.put

        def spy(self, *args, **kwargs):
            ok = original(self, *args, **kwargs)
            if not ok and self.error() == "buffer_limit":
                overflow.set()
            return ok
        monkeypatch.setattr(service._CandidateFIFO, "put", spy)
    else:
        original = service._CandidateFIFO.check_tail

        def spy(self, *args, **kwargs):
            ok = original(self, *args, **kwargs)
            if not ok and self.error() == "buffer_limit":
                overflow.set()
            return ok
        monkeypatch.setattr(service._CandidateFIFO, "check_tail", spy)

    def stream(_ctx):
        for index, text in enumerate(stream_sentences):
            if index == 1:
                # Hold the rest of the stream until sentence 1 has been taken
                # and is blocked inside review, so the pending queue count is
                # deterministic.
                assert review_started.wait(2), "reviewer did not start on sentence 1"
            yield text

    def reviewer(_ctx, candidate):
        review_started.set()
        release.wait(5)
        return True

    hooks["model_delta"] = lambda fragment: None
    store = MemoryStore(":memory:")
    service.configure(store=store, generator=lambda _c: None, reviewer=reviewer,
                      stream_generator=stream, on_decision=lambda reason: None)
    box = {}
    ctx = _ctx(hooks)

    def worker():
        try:
            box["result"] = service.respond(ctx, "今天有点累。", lambda: False)
        except BaseException as exc:  # pragma: no cover - asserted below
            box["error"] = exc

    thread = threading.Thread(target=worker)
    thread.start()
    try:
        assert overflow.wait(2), "reader did not reach buffer_limit"
        release.set()
        thread.join(3)
    finally:
        release.set()
        if thread.is_alive():
            thread.join(1)
        store.close()
    assert not thread.is_alive()
    assert "error" not in box
    return box["result"], deltas, sent, summaries, _reader_threads()


@pytest.mark.parametrize("run", range(5))
def test_t026_pending_17_sentences_aborts_buffer_limit(run, monkeypatch):
    """T026 (5 runs): reviewer blocks on sentence 1 while the reader queues
    sentences 2..17 (16 pending, the cap) and then tries the 17th pending
    sentence (18th read).  Production stops at buffer_limit; queue high-water
    never exceeds 16, unreviewed entries are cleared, reader exits."""
    sentences = [f"第{i}句测试内容。" for i in range(1, 19)]
    result, deltas, sent, summaries, readers = _blocked_stream_run(
        monkeypatch, stream_sentences=sentences, overflow_event_name="put")
    label = f"run={run}"
    summary = summaries[-1]
    assert summary["reason"] == "buffer_limit", label
    assert summary["complete"] is False, label
    assert summary["peak_items"] == 16, label
    assert summary["cleared"] == 16, label
    assert summary["read"] == 18, label
    assert summary["approved"] == 1 and summary["sent"] == 1, label
    assert deltas == [sentences[0]] and sent == [sentences[0]], label
    assert result["sentences"] == [sentences[0]], label
    assert readers == [], label
    for text in sentences[1:]:
        assert text not in "".join(deltas), label


@pytest.mark.parametrize("run", range(5))
def test_t026_unbounded_token_8193_bytes_aborts_buffer_limit(run, monkeypatch):
    """T026 (5 runs): an 8193-byte unterminated token tail exceeds the 8192
    byte ceiling while the reviewer is blocked; buffer_limit is recorded,
    high-water bytes reflect the offending attempt, and the reader finishes."""
    first = "第一句已经通过审核。"
    huge_token = "a" * 8193
    result, deltas, sent, summaries, readers = _blocked_stream_run(
        monkeypatch, stream_sentences=[first, huge_token], overflow_event_name="check_tail")
    label = f"run={run}"
    summary = summaries[-1]
    assert summary["reason"] == "buffer_limit", label
    assert summary["complete"] is False, label
    assert summary["peak_bytes"] == 8193, label
    assert summary["read"] == 1, label
    assert summary["cleared"] == 0, label
    assert deltas == [first] and sent == [first], label
    assert result["sentences"] == [first], label
    assert readers == [], label


@pytest.mark.parametrize("run", range(5))
def test_t026_cancel_wakes_consumer_and_finishes_reader(run, monkeypatch):
    """T026 (5 runs): consumer waits in take() while the reader is blocked in a
    provider that does not return on its own.  Cancel must wake the consumer
    without waiting for the reader; the worker exits as cancelled and the
    reader is reaped once its provider returns."""
    monkeypatch.setattr(service, "_STREAM_READER_JOIN_SECONDS", 0.03)
    turn_id = f"R1-cancel-{run}"
    entered = threading.Event()
    release_reader = threading.Event()
    cancelled = threading.Event()
    hooks, deltas, sent, summaries = _hooks()

    def stream(_ctx):
        entered.set()
        release_reader.wait(5)
        if False:  # pragma: no cover - generator that never yields
            yield ""

    service.configure(store=MemoryStore(":memory:"), generator=lambda _c: None,
                      reviewer=lambda _ctx, _cand: True, stream_generator=stream,
                      on_decision=lambda reason: None)
    box = {}
    ctx = _ctx(hooks)
    ctx["turn_id"] = turn_id

    def worker():
        try:
            box["result"] = service.respond(ctx, "今天有点累。", cancelled.is_set)
        except BaseException as exc:
            box["error"] = exc

    thread = threading.Thread(target=worker)
    thread.start()
    woke = False
    try:
        assert entered.wait(2)
        time.sleep(0.05)  # consumer is waiting on the empty FIFO
        cancelled.set()
        thread.join(0.5)
        woke = not thread.is_alive()
    finally:
        release_reader.set()
        thread.join(2)
    assert woke, "cancel did not wake the consumer blocked in take()"
    assert isinstance(box.get("error"), service.TurnCancelled)
    assert "result" not in box
    summary = summaries[-1]
    assert summary["reason"] == "cancelled"
    assert summary["complete"] is False
    assert (summary["read"], summary["approved"], summary["sent"]) == (0, 0, 0)
    deadline_wait = time.time() + 0.5
    while _reader_threads(turn_id) and time.time() < deadline_wait:
        time.sleep(0.01)
    assert _reader_threads(turn_id) == []
    # Keep local fixture state references used by the assertions explicit.
    assert deltas == [] and sent == []
