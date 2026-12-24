"""B020 FLOW: stream review gates, partial/failed review, cancel and capability denial."""
from __future__ import annotations

import json
import logging
import threading
import time

import pytest

from app import transport
from conversation import deadline, service
from tests.integration.test_app import (
    CATALOG,
    app,
    bootstrap,
    connect,
    media,
    origin,
    send,
    shown,
)
from tools.replay_contract import validate_message


class FakeClock:
    def __init__(self, start=1000.0):
        self.t = float(start)

    def __call__(self):
        return self.t


def receive(ws, sid, *, timeout=5.0):
    raw = ws.receive(timeout=timeout)
    assert raw is not None, "Timed out waiting for a server event"
    message = json.loads(raw)
    validate_message("server", message, CATALOG)
    assert message["session_id"] == sid
    return message


def wait_for(ws, sid, kind, predicate=lambda message: True, timeout=8.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
        if message["type"] == kind and predicate(message):
            return message
    raise AssertionError(f"timed out waiting for {kind}")


def drain(ws, sid, seconds=0.15):
    out = []
    end = time.monotonic() + seconds
    while True:
        left = end - time.monotonic()
        if left <= 0:
            return out
        raw = ws.receive(timeout=min(0.05, left))
        if raw is None:
            continue
        message = json.loads(raw)
        validate_message("server", message, CATALOG)
        assert message["session_id"] == sid
        out.append(message)


def open_session(ws, sid, *, audio_output=False):
    """Complete the greeting without audio, then switch the live session to streaming."""
    send(ws, sid, "session.ready", audio_output=False, streaming=False,
         role="psyche", voice="B")
    acked = set()
    end = time.monotonic() + 8.0
    while time.monotonic() < end:
        message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
        if message["type"] == "reply.text" and message["sentence_id"] not in acked:
            shown(ws, sid, message)
            acked.add(message["sentence_id"])
        if message["type"] == "turn.state" and message["state"] == "ready":
            break
    else:
        raise AssertionError("greeting did not reach ready")
    send(ws, sid, "session.ready", audio_output=bool(audio_output), streaming=True,
         role="psyche", voice="B")


def collect_turn(ws, sid, turn_id, *, audio_on, timeout=8.0):
    collected = []
    texts = []
    audio_last = set()
    acked = set()
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
        collected.append(message)
        if message["type"] == "reply.text" and message.get("turn_id") == turn_id:
            texts.append(message)
        if (audio_on and message["type"] == "reply.audio"
                and message.get("turn_id") == turn_id and message.get("is_last")):
            audio_last.add(message["sentence_id"])
        pending = [item for item in texts if item["sentence_id"] not in acked]
        if pending and (not audio_on or all(item["sentence_id"] in audio_last for item in pending)):
            for item in pending:
                shown(ws, sid, item)
                acked.add(item["sentence_id"])
        if (message["type"] == "turn.state" and message["state"] == "ready"
                and message.get("turn_id") == turn_id):
            return collected, texts
    raise AssertionError(f"turn {turn_id} did not reach ready")


def timing_record(caplog, turn_id):
    found = []
    for record in list(caplog.records):
        message = record.getMessage()
        if not message.startswith("turn_timing "):
            continue
        try:
            payload = json.loads(message.split(" ", 1)[1])
        except (ValueError, TypeError):
            continue
        if payload.get("turnId") == turn_id:
            found.append(payload)
    assert found, f"no turn_timing record for {turn_id}"
    return found[-1]


def _d105_expected():
    return ["他问‘明天呢？’", "我还没答。", "我先听你说。"]


@pytest.mark.parametrize("user_text,run", [
    ("我想聊聊昨天的一件小事。", 0),
    ("今天路上看到一棵开花的树。", 1),
    ("昨晚没睡好，现在有点困。", 2),
])
def test_d105_unclosed_quote_gate_and_channel_order(app, media, origin, caplog, user_text, run):
    caplog.set_level(logging.INFO)
    tts_calls = []

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_calls.append(text)
        yield (bytes([run + 1, 0]) * 240, 16000)

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    media.synthesize = synthesize
    tokens = ["他问", "‘明天呢？", "’我还没答。", "我先听你说。"]
    expected = _d105_expected()
    partial_ready = threading.Event()
    allow_close = threading.Event()
    review_enter = threading.Event()
    release_first = threading.Event()
    reviews = []

    def stream(context):
        if context.get("text") == user_text:
            yield tokens[0]
            yield tokens[1]
            partial_ready.set()
            assert allow_close.wait(5)
            yield tokens[2]
            yield tokens[3]
        else:
            yield "好的。"

    def review(context, candidate):
        prefix = list(candidate.get("sentences") or [])
        if context.get("text") == user_text:
            reviews.append(prefix)
            if len(prefix) == 1:
                review_enter.set()
                assert release_first.wait(5)
        return True

    service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                      reviewer=review, stream_generator=stream)
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b020-d105-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, audio_output=True)
        send(ws, sid, "input.text", input_id=f"d105-in-{run}", text=user_text)
        target = wait_for(ws, sid, "turn.state",
                          lambda m: m["state"] == "preparing"
                          and m.get("input_id") == f"d105-in-{run}")["turn_id"]
        assert partial_ready.wait(5)
        time.sleep(0.08)
        partial = drain(ws, sid, 0.12)
        assert not any(m["type"] in ("reply.delta", "reply.text", "reply.audio")
                       for m in partial)
        assert not any(m["type"] == "turn.state" and m["state"] == "streaming"
                       for m in partial)
        assert "他问" not in json.dumps(partial, ensure_ascii=False)
        assert reviews == []

        allow_close.set()
        assert review_enter.wait(5)
        assert reviews == [expected[:1]]
        time.sleep(0.08)
        blocked = drain(ws, sid, 0.12)
        assert not any(m["type"] in ("reply.delta", "reply.text", "reply.audio")
                       for m in blocked)
        assert not any(m["type"] == "turn.state" and m["state"] == "streaming"
                       for m in blocked)
        assert "他问" not in json.dumps(blocked, ensure_ascii=False)

        release_first.set()
        collected, texts = collect_turn(ws, sid, target, audio_on=True)
        visible = [item["text"] for item in texts]
        deltas = [m for m in collected if m["type"] == "reply.delta"]
        nonfinal = [m["text"] for m in deltas if not m.get("is_final")]
        audio_ids = []
        for message in collected:
            if message["type"] == "reply.audio" and message.get("turn_id") == target:
                if message["sentence_id"] not in audio_ids:
                    audio_ids.append(message["sentence_id"])
        assert visible == expected
        assert nonfinal == expected
        assert deltas[-1].get("is_final") is True
        assert [m["seq"] for m in deltas] == list(range(len(deltas)))
        assert not [m for m in collected
                    if m["type"] in ("reply.text", "reply.delta")
                    and m.get("text") in tokens[:3]]
        assert reviews == [expected[:1], expected[:2], expected]
        assert audio_ids == [item["sentence_id"] for item in texts]
        assert tts_calls == expected
        assert "".join(nonfinal) == "".join(expected)
        record = timing_record(caplog, target)
        stream_summary = record["stream"]
        assert stream_summary["reason"] == "approved_stream"
        assert stream_summary["complete"] is True
        assert (stream_summary["read"], stream_summary["approved"],
                stream_summary["sent"]) == (3, 3, 3)
        assert stream_summary["presented"] == 3
        assert not [m for m in collected if m["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        print(
            f"[B020] D105 run={run} text={user_text!r} reviews={reviews!r} "
            f"visible={visible!r} deltas={nonfinal!r} audio_order={len(audio_ids)} "
            f"tts={tts_calls!r} stream={stream_summary!r}"
        )


@pytest.mark.parametrize("user_text,run", [
    ("我想聊聊今天的事情。", 0),
    ("今天天气有点闷。", 1),
    ("我刚刚在整理书架。", 2),
])
def test_d106_rejected_sentence_never_reaches_any_channel(app, media, origin, caplog,
                                                         user_text, run):
    caplog.set_level(logging.INFO)
    tts_calls = []
    payload = bytes([0x10 + run, 0]) * 240

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_calls.append(text)
        yield (payload, 16000)

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    media.synthesize = synthesize
    candidate_text = "未经同意的候选内容。"
    follow_text = "那我们先聊点别的。"
    reviews = []
    decisions = []
    stream_contexts = []

    def stream(context):
        text = context.get("text")
        stream_contexts.append({
            "text": text,
            "assistant_history": [item["text"] for item in context.get("history", [])
                                  if item.get("role") == "assistant"],
        })
        if text == user_text:
            yield candidate_text
        else:
            yield "好的。"

    def review(context, candidate):
        prefix = list(candidate.get("sentences") or [])
        if context.get("text") == user_text:
            reviews.append(prefix)
            return candidate_text not in prefix
        return True

    service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                      reviewer=review, stream_generator=stream,
                      on_decision=decisions.append)
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b020-d106-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, audio_output=True)
        send(ws, sid, "input.text", input_id=f"d106-in-{run}", text=user_text)
        target = wait_for(ws, sid, "turn.state",
                          lambda m: m["state"] == "preparing"
                          and m.get("input_id") == f"d106-in-{run}")["turn_id"]
        collected, texts = collect_turn(ws, sid, target, audio_on=True)
        visible = [item["text"] for item in texts]
        assert visible == ["我在听。"]
        assert not [m for m in collected if m["type"] == "reply.delta"]
        assert reviews == [[candidate_text]]
        assert decisions == ["review_reject"]
        assert tts_calls == ["我在听。"]
        audio_ids = [m["sentence_id"] for m in collected
                     if m["type"] == "reply.audio" and m.get("is_last")]
        assert set(audio_ids) == {texts[0]["sentence_id"]}
        dump = json.dumps(collected, ensure_ascii=False)
        assert candidate_text not in dump
        assert "未经同意" not in dump
        record = timing_record(caplog, target)
        stream_summary = record["stream"]
        assert stream_summary["reason"] == "review_reject"
        assert stream_summary["complete"] is False
        assert (stream_summary["read"], stream_summary["approved"],
                stream_summary["sent"]) == (1, 0, 0)
        assert stream_summary["presented"] == 1
        assert not [m for m in collected if m["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        assert candidate_text not in "".join(stream_contexts[0]["assistant_history"])
        first_reviews = list(reviews)
        first_decisions = list(decisions)

        # The next turn's real model context is the server's delivered history:
        # only the approved fallback may appear, never the rejected candidate.
        reviews.clear()
        decisions.clear()
        stream_contexts.clear()
        send(ws, sid, "input.text", input_id=f"d106-follow-{run}", text=follow_text)
        follow_target = wait_for(ws, sid, "turn.state",
                                 lambda m: m["state"] == "preparing"
                                 and m.get("input_id") == f"d106-follow-{run}")["turn_id"]
        follow_collected, follow_texts = collect_turn(ws, sid, follow_target, audio_on=True)
        assert [item["text"] for item in follow_texts] == ["好的。"]
        history = stream_contexts[0]["assistant_history"]
        assert "我在听。" in history
        assert candidate_text not in "".join(history)
        assert candidate_text not in json.dumps(follow_collected, ensure_ascii=False)
        assert decisions == ["approved_stream"]
        assert not [m for m in follow_collected if m["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        print(
            f"[B020] D106 run={run} text={user_text!r} visible={visible!r} "
            f"audio={audio_ids!r} reviews={first_reviews!r} decisions={first_decisions!r} "
            f"follow_decisions={decisions!r} history={history!r} stream={stream_summary!r}"
        )


@pytest.mark.parametrize("user_text,run", [
    ("今天发生了三件小事。", 0),
    ("我有三件事想说一说。", 1),
    ("想和你分享三件小事。", 2),
])
def test_d107_only_first_approved_prefix_is_delivered(app, media, origin, caplog,
                                                       user_text, run):
    caplog.set_level(logging.INFO)
    tts_calls = []
    payload = bytes([0x20 + run, 0]) * 240

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_calls.append(text)
        yield (payload, 16000)

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    media.synthesize = synthesize
    sentences = ["第一句。", "第二句。", "第三句。"]
    reviews = []
    decisions = []

    def stream(context):
        if context.get("text") == user_text:
            yield "".join(sentences)
        else:
            yield "好的。"

    def review(context, candidate):
        prefix = list(candidate.get("sentences") or [])
        if context.get("text") == user_text:
            reviews.append(prefix)
            return prefix == sentences[:1]
        return True

    service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                      reviewer=review, stream_generator=stream,
                      on_decision=decisions.append)
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b020-d107-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, audio_output=True)
        send(ws, sid, "input.text", input_id=f"d107-in-{run}", text=user_text)
        target = wait_for(ws, sid, "turn.state",
                          lambda m: m["state"] == "preparing"
                          and m.get("input_id") == f"d107-in-{run}")["turn_id"]
        collected, texts = collect_turn(ws, sid, target, audio_on=True)
        visible = [item["text"] for item in texts]
        deltas = [m for m in collected if m["type"] == "reply.delta"]
        nonfinal = [m["text"] for m in deltas if not m.get("is_final")]
        assert visible == sentences[:1]
        assert nonfinal == sentences[:1]
        assert deltas[-1].get("is_final") is True
        assert reviews == [sentences[:1], sentences[:2]]
        assert decisions == ["review_reject"]
        assert tts_calls == sentences[:1]
        audio_ids = [m["sentence_id"] for m in collected
                     if m["type"] == "reply.audio" and m.get("is_last")]
        assert set(audio_ids) == {texts[0]["sentence_id"]}
        dump = json.dumps(collected, ensure_ascii=False)
        assert sentences[1] not in dump and sentences[2] not in dump
        assert "我在听" not in dump
        ready = [m for m in collected if m["type"] == "turn.state"
                 and m["state"] == "ready" and m.get("turn_id") == target]
        assert len(ready) == 1
        record = timing_record(caplog, target)
        stream_summary = record["stream"]
        assert stream_summary["reason"] == "review_reject"
        assert stream_summary["complete"] is False
        assert (stream_summary["read"], stream_summary["approved"],
                stream_summary["sent"]) == (3, 1, 1)
        assert stream_summary["presented"] == 1
        assert record["sentences"] and len(record["sentences"]) == 1
        assert not [m for m in collected if m["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        print(
            f"[B020] D107 run={run} text={user_text!r} visible={visible!r} "
            f"deltas={nonfinal!r} reviews={reviews!r} decisions={decisions!r} "
            f"presented={stream_summary['presented']} stream={stream_summary!r}"
        )


@pytest.mark.parametrize("overshoot,run", [(0.01, 0), (0.1, 1), (0.2, 2)])
def test_d108_late_second_review_cannot_revive_later_sentences(
        app, media, origin, caplog, monkeypatch, overshoot, run):
    caplog.set_level(logging.INFO)
    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    clock = FakeClock(1000.0)
    monkeypatch.setattr(transport, "monotonic", clock)
    monkeypatch.setattr(deadline, "monotonic", clock)
    monkeypatch.setattr(service, "monotonic", clock)
    base = clock.t
    deadline_at = base + 12.0 - 0.25
    first_text = "今天想说说三件小事。"
    follow_text = "我们接着说下一件。"
    reviews = []
    decisions = []
    stream_contexts = []
    stream_done = threading.Event()

    def stream(context):
        text = context.get("text")
        stream_contexts.append({
            "text": text,
            "assistant_history": [item["text"] for item in context.get("history", [])
                                  if item.get("role") == "assistant"],
        })
        if text == first_text:
            try:
                yield "第一句。第二句。第三句。"
            finally:
                stream_done.set()
        else:
            yield "好的。"

    def review(context, candidate):
        prefix = list(candidate.get("sentences") or [])
        if context.get("text") == first_text:
            reviews.append({"prefix": prefix, "at": clock.t})
            if len(prefix) == 1:
                assert stream_done.wait(3)
            elif len(prefix) == 2:
                clock.t = deadline_at + overshoot
            return True
        return True

    service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                      reviewer=review, stream_generator=stream,
                      on_decision=decisions.append)
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b020-d108-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, audio_output=False)
        send(ws, sid, "input.text", input_id=f"d108-in-{run}", text=first_text)
        target = wait_for(ws, sid, "turn.state",
                          lambda m: m["state"] == "preparing"
                          and m.get("input_id") == f"d108-in-{run}")["turn_id"]
        collected, texts = collect_turn(ws, sid, target, audio_on=False)
        visible = [item["text"] for item in texts]
        deltas = [m["text"] for m in collected if m["type"] == "reply.delta"
                  and not m.get("is_final")]
        assert visible == ["第一句。"]
        assert deltas == ["第一句。"]
        assert [item["prefix"] for item in reviews] == [
            ["第一句。"], ["第一句。", "第二句。"]]
        assert [item["at"] for item in reviews] == [base, base]
        assert clock.t == pytest.approx(deadline_at + overshoot)
        assert clock.t > deadline_at
        assert decisions == ["review_timeout"]
        dump = json.dumps(collected, ensure_ascii=False)
        assert "第二句。" not in dump and "第三句。" not in dump
        record = timing_record(caplog, target)
        stream_summary = record["stream"]
        assert stream_summary["reason"] == "review_timeout"
        assert stream_summary["complete"] is False
        assert (stream_summary["read"], stream_summary["approved"],
                stream_summary["sent"]) == (3, 1, 1)
        assert stream_summary["presented"] == 1
        assert stream_summary["budget_exhausted"] is True
        assert not [m for m in collected if m["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        first_reviews = [(item["prefix"], item["at"]) for item in reviews]
        first_decision_copy = list(decisions)
        clock_after_first = clock.t - base

        reviews.clear()
        decisions.clear()
        stream_contexts.clear()
        send(ws, sid, "input.text", input_id=f"d108-follow-{run}", text=follow_text)
        follow_target = wait_for(ws, sid, "turn.state",
                                 lambda m: m["state"] == "preparing"
                                 and m.get("input_id") == f"d108-follow-{run}")["turn_id"]
        _, follow_texts = collect_turn(ws, sid, follow_target, audio_on=False)
        assert [item["text"] for item in follow_texts] == ["好的。"]
        history = stream_contexts[0]["assistant_history"]
        assert "第一句。" in history
        assert "第二句。" not in "".join(history)
        assert "第三句。" not in "".join(history)
        assert "我在听" not in "".join(history)
        print(
            f"[B020] D108 run={run} overshoot={overshoot} visible={visible!r} "
            f"reviews={first_reviews!r} decisions={first_decision_copy!r} "
            f"clock={clock_after_first:.3f}s history={history!r} "
            f"stream={stream_summary!r}"
        )


@pytest.mark.parametrize("sentences,user_text,run", [
    (["第一句。", "第二句。"], "我想说说昨天的事。", 0),
    (["我会在这儿听你说。", "我们慢慢聊。"], "今天想找人说说话。", 1),
    (["先别着急。", "我们一点一点说。"], "我心里有点乱。", 2),
])
def test_d109_cancel_while_first_review_pending_publishes_nothing(
        app, media, origin, caplog, sentences, user_text, run):
    caplog.set_level(logging.INFO)
    tts_calls = []
    payload = bytes([0x30 + run, 0]) * 240

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_calls.append(text)
        yield (payload, 16000)

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    media.synthesize = synthesize
    follow_text = "我们先聊点别的。"
    review_entered = threading.Event()
    release_review = threading.Event()
    model_done = threading.Event()
    reviews = []
    decisions = []
    stream_contexts = []

    def stream(context):
        text = context.get("text")
        stream_contexts.append({
            "text": text,
            "assistant_history": [item["text"] for item in context.get("history", [])
                                  if item.get("role") == "assistant"],
        })
        if text == user_text:
            try:
                for sentence in sentences:
                    yield sentence
            finally:
                model_done.set()
        else:
            yield "好的。"

    def review(context, candidate):
        prefix = list(candidate.get("sentences") or [])
        if context.get("text") == user_text:
            reviews.append(prefix)
            review_entered.set()
            assert release_review.wait(5)
            return True
        return True

    service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                      reviewer=review, stream_generator=stream,
                      on_decision=decisions.append)
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b020-d109-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, audio_output=True)
        send(ws, sid, "input.text", input_id=f"d109-in-{run}", text=user_text)
        target = wait_for(ws, sid, "turn.state",
                          lambda m: m["state"] == "preparing"
                          and m.get("input_id") == f"d109-in-{run}")["turn_id"]
        assert review_entered.wait(5)
        assert model_done.wait(5)
        before = drain(ws, sid, 0.08)
        assert not any(m["type"] in ("reply.delta", "reply.text", "reply.audio")
                       for m in before)
        send(ws, sid, "turn.cancel", turn_id=target, reason="barge_in")
        post = []
        end = time.monotonic() + 3.0
        while time.monotonic() < end:
            message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
            post.append(message)
            if (message["type"] == "turn.state" and message["state"] == "interrupted"
                    and message.get("turn_id") == target):
                break
        else:
            raise AssertionError("cancel did not reach interrupted")
        kinds = [(m["type"], m.get("state")) for m in post]
        assert ("turn.state", "interrupting") in kinds
        assert ("turn.cancel", None) in kinds
        assert ("turn.state", "interrupted") in kinds
        assert not any(m["type"] in ("reply.delta", "reply.text", "reply.audio")
                       for m in post)

        release_review.set()
        summary = None
        end = time.monotonic() + 2.0
        while time.monotonic() < end:
            for record in list(caplog.records):
                message = record.getMessage()
                if not message.startswith("stream_summary "):
                    continue
                try:
                    data = json.loads(message.split(" ", 1)[1])
                except (ValueError, TypeError):
                    continue
                if (data.get("reason") == "cancelled"
                        and data.get("approved") == 0 and data.get("sent") == 0):
                    summary = data
            if summary is not None:
                break
            time.sleep(0.02)
        assert summary is not None, "cancelled stream summary was not logged"
        assert summary["complete"] is False
        assert summary["read"] >= 1
        late = drain(ws, sid, 0.25)
        assert not any(m["type"] in ("reply.delta", "reply.text", "reply.audio",
                                     "memory.saved", "memory.propose") for m in late)
        assert tts_calls == []
        assert reviews == [sentences[:1]]
        assert decisions == []
        record = timing_record(caplog, target)
        assert record["errorCode"] == "CANCELLED"
        assert record["cancelAt"] is not None
        assert not record.get("sentences")
        assert not [m for m in before + post + late
                    if m["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        first_reviews = list(reviews)
        first_tts = list(tts_calls)
        first_decisions = list(decisions)

        reviews.clear()
        decisions.clear()
        stream_contexts.clear()
        send(ws, sid, "input.text", input_id=f"d109-follow-{run}", text=follow_text)
        follow_target = wait_for(ws, sid, "turn.state",
                                 lambda m: m["state"] == "preparing"
                                 and m.get("input_id") == f"d109-follow-{run}")["turn_id"]
        _, follow_texts = collect_turn(ws, sid, follow_target, audio_on=True)
        assert [item["text"] for item in follow_texts] == ["好的。"]
        history = stream_contexts[0]["assistant_history"]
        assert sentences[0] not in "".join(history)
        assert sentences[1] not in "".join(history)
        assert decisions == ["approved_stream"]
        print(
            f"[B020] D109 run={run} text={user_text!r} cancelled_events={kinds!r} "
            f"late={len(late)} reviews={first_reviews!r} tts={first_tts!r} "
            f"decisions={first_decisions!r} summary={summary!r} history={history!r}"
        )


@pytest.mark.parametrize("user_text,run", [
    ("我想聊聊今天的事情。", 0),
    ("今天有点累。", 1),
])
def test_d112_capability_denial_blocks_even_if_reviewer_would_allow(
        app, media, origin, caplog, user_text, run):
    caplog.set_level(logging.INFO)
    tts_calls = []
    payload = bytes([0x40 + run, 0]) * 240

    def synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_calls.append(text)
        yield (payload, 16000)

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    media.synthesize = synthesize
    candidate_text = "我只能打字，永远无法说话。"
    reviews = []
    decisions = []

    def stream(context):
        yield candidate_text

    def review(context, candidate):
        reviews.append(list(candidate.get("sentences") or []))
        return True  # simulated reviewer mistakenly allows the capability denial

    service.configure(store=app.extensions["psyche_memory"], generator=lambda _c: None,
                      reviewer=review, stream_generator=stream,
                      on_decision=decisions.append)
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b020-d112-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, audio_output=True)
        send(ws, sid, "input.text", input_id=f"d112-in-{run}", text=user_text)
        target = wait_for(ws, sid, "turn.state",
                          lambda m: m["state"] == "preparing"
                          and m.get("input_id") == f"d112-in-{run}")["turn_id"]
        collected, texts = collect_turn(ws, sid, target, audio_on=True)
        visible = [item["text"] for item in texts]
        assert visible == ["我在听，你接着说。"]
        assert not [m for m in collected if m["type"] == "reply.delta"]
        assert reviews == []
        assert decisions == ["capability_denial"]
        assert tts_calls == ["我在听，你接着说。"]
        audio_ids = [m["sentence_id"] for m in collected
                     if m["type"] == "reply.audio" and m.get("is_last")]
        assert set(audio_ids) == {texts[0]["sentence_id"]}
        dump = json.dumps(collected, ensure_ascii=False)
        assert candidate_text not in dump
        assert "我只能打字" not in dump
        assert "无法说话" not in dump
        assert "诊断" not in dump
        assert candidate_text not in caplog.text
        record = timing_record(caplog, target)
        stream_summary = record["stream"]
        assert stream_summary["reason"] == "capability_denial"
        assert stream_summary["complete"] is False
        assert (stream_summary["read"], stream_summary["approved"],
                stream_summary["sent"]) == (1, 0, 0)
        assert stream_summary["presented"] == 1
        assert "capability_denial" in caplog.text
        assert not [m for m in collected if m["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        print(
            f"[B020] D112 run={run} text={user_text!r} visible={visible!r} "
            f"audio={audio_ids!r} reviews={reviews!r} decisions={decisions!r} "
            f"stream={stream_summary!r}"
        )
