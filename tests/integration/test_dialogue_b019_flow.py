"""B019 FLOW: short answers, echo/backchannel, barge-in correction and stale ASR epochs."""
from __future__ import annotations

import copy
import json
import queue
import threading
import time
from base64 import b64encode
from collections import deque
from contextlib import contextmanager

import pytest

from app import transport
from conversation import service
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
from voice.asr import SegmentInfo

SILENCE = b64encode(bytes(640)).decode("ascii")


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


def open_ready(ws, sid, *, streaming=False):
    send(ws, sid, "session.ready", audio_output=False, streaming=bool(streaming),
         role="psyche", voice="B")
    log = []
    shown_ids = set()
    deadline = time.monotonic() + 8
    while time.monotonic() < deadline:
        message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
        log.append(message)
        if message["type"] == "reply.text" and message["sentence_id"] not in shown_ids:
            shown(ws, sid, message)
            shown_ids.add(message["sentence_id"])
        if message["type"] == "turn.state" and message["state"] == "ready":
            break
    else:
        raise AssertionError("greeting did not reach ready")
    return log


class QueueAsr:
    """One queued scripted utterance per audio chunk through the real callbacks."""

    def __init__(self, items, on_transcript, *, on_speech, on_segment, on_error=None):
        self.items = items if isinstance(items, deque) else deque(items)
        self.on_transcript = on_transcript
        self.on_speech = on_speech
        self.on_segment = on_segment
        self.on_error = on_error
        self.fed = []
        self.closed = False

    def feed(self, pcm, seq, t_ms):
        item = self.items.popleft()
        self.fed.append(item)
        key = item["id"]
        text = item["text"]
        trailing_ms = int(item.get("trailing_ms", 0))
        base = t_ms - 850 - trailing_ms
        self.on_speech(True, base, 0.5)
        if item.get("preview", False):
            self.on_transcript(key, text, False)
        self.on_transcript(key, text, True)
        self.on_segment(SegmentInfo(key, text, 800, base, base + 800, base + 850))
        self.on_speech(False, base + 850, 0.0)

    def close(self):
        self.closed = True


@contextmanager
def reply_runtime(app, events, decisions, replies, *, blocking_text=None,
                  started=None, release=None):
    def generate(request):
        text = request.get("text")
        events["generate"].append({"text": text, "route": request.get("route")})
        if blocking_text is not None and text == blocking_text:
            if started is not None:
                started.set()
            if release is not None:
                release.wait(5)
        return {
            "intent": "listen", "voice_style": "gentle",
            "sentences": [replies.get(text, "普通回复。")], "memory_draft": None,
        }

    def review(request, candidate):
        events["review"].append({"text": request.get("text"),
                                 "sentences": list(candidate.get("sentences") or [])})
        return True

    service.configure(
        store=app.extensions["psyche_memory"],
        generator=generate,
        reviewer=review,
        stream_generator=None,
        on_decision=decisions.append,
    )
    try:
        yield
    finally:
        if release is not None:
            release.set()
        service.configure()


def audio_frame(ws, sid, seq, t_ms, *, epoch=None):
    fields = dict(seq=seq, t_ms=t_ms, sample_rate=16000, codec="pcm_s16le", data=SILENCE)
    if epoch is not None:
        fields["epoch"] = epoch
    send(ws, sid, "input.audio", **fields)


@pytest.mark.parametrize("answer,run", [("好。", 0), ("好的。", 1), ("是的。", 2), ("对。", 3)])
def test_d098_four_short_answers_after_delivered_question_start_one_turn(
        app, media, origin, monkeypatch, answer, run):
    clock = FakeClock()
    monkeypatch.setattr(transport, "monotonic", clock)
    monkeypatch.setattr("conversation.deadline.monotonic", clock)
    events = {"generate": [], "review": []}
    decisions = []
    pending = deque()
    media.open_asr = lambda sid, on_transcript, *, on_speech, on_segment, on_error=None: (
        QueueAsr(pending, on_transcript, on_speech=on_speech,
                 on_segment=on_segment, on_error=on_error)
    )
    replies = {
        "我们聊聊周末的摄影吧。": "还要继续聊摄影吗？",
        answer: "那我们继续聊摄影，周末可以拍些喜欢的。",
    }
    with reply_runtime(app, events, decisions, replies):
        client = app.test_client()
        assert client.get("/").status_code == 200
        sid = bootstrap(client, page=f"b019-d098-{run}")
        with connect(client, origin) as ws:
            log = open_ready(ws, sid)
            # Prior question: fully delivered and playback finished before any short answer.
            send(ws, sid, "input.text", input_id=f"d098-prior-{run}",
                 text="我们聊聊周末的摄影吧。")
            prior_turn = None
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if (message["type"] == "turn.state" and message["state"] == "preparing"
                        and message.get("input_id") == f"d098-prior-{run}"):
                    prior_turn = message["turn_id"]
                if message["type"] == "reply.text" and message["turn_id"] == prior_turn:
                    assert message["text"] == "还要继续聊摄影吗？"
                    send(ws, sid, "reply.playback", turn_id=prior_turn,
                         sentence_id=message["sentence_id"], state="started", t_ms=10)
                    send(ws, sid, "reply.playback", turn_id=prior_turn,
                         sentence_id=message["sentence_id"], state="shown", t_ms=20)
                    break
            else:
                raise AssertionError("prior question was not delivered")
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if (message["type"] == "turn.state" and message["state"] == "ready"
                        and message.get("turn_id") == prior_turn):
                    break
            else:
                raise AssertionError("prior question did not finish playback")

            events["generate"].clear()
            events["review"].clear()
            decisions.clear()
            start_index = len(log)
            pending.append({"id": f"d098-answer-{run}", "text": answer, "trailing_ms": 0})
            before = clock.t
            audio_frame(ws, sid, 0, 4000)
            # The recognized segment first shows as a non-final preview and waits in the
            # virtual clock until the 900 ms hold expires; no formal input yet.
            deadline = time.monotonic() + 3
            preview = None
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if (message["type"] == "transcript" and message.get("is_final") is False
                        and message["text"] == answer):
                    preview = message
                    break
            assert preview is not None, "ASR preview was not emitted"
            waiting = [m for m in log[start_index:]
                       if m["type"] == "turn.state" and m["state"] in ("listening", "waiting")]
            assert waiting, "voice input did not enter listening/waiting"

            clock.t += 1.0
            target = None
            prep_at = None
            final_count = 0
            prep_count = 0
            new_replies = []
            shown_ids = set()
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if (message["type"] == "transcript" and message.get("is_final") is True
                        and message["text"] == answer):
                    final_count += 1
                if (message["type"] == "turn.state" and message["state"] == "preparing"
                        and message.get("reason") == "voice_input"):
                    target = message["turn_id"]
                    prep_count += 1
                    prep_at = clock.t
                if (message["type"] == "reply.text" and target
                        and message["turn_id"] == target
                        and message["sentence_id"] not in shown_ids):
                    shown_ids.add(message["sentence_id"])
                    new_replies.append(message["text"])
                    shown(ws, sid, message)
                if (message["type"] == "turn.state" and message["state"] == "ready"
                        and target and message.get("turn_id") == target):
                    break
            else:
                raise AssertionError(f"short answer {answer} did not complete")

            assert waiting[0]["turn_id"] == target
            assert final_count == 1 and prep_count == 1
            assert prep_at is not None and prep_at - before <= 5.0
            assert new_replies == ["那我们继续聊摄影，周末可以拍些喜欢的。"]
            assert len(events["generate"]) == 1
            assert events["generate"][0]["text"] == answer
            assert len(events["review"]) == 1
            assert decisions == ["approved"]
            assert not [m for m in log if m["type"].startswith("memory.")]
            assert client.get("/api/memories").json == {"items": []}
            prep_index = next(i for i, m in enumerate(log)
                              if m["type"] == "turn.state"
                              and m.get("state") == "preparing"
                              and m.get("turn_id") == target)
            assert not [m for m in log[prep_index + 1:]
                        if m["type"] == "turn.state"
                        and m.get("state") == "waiting"
                        and m.get("turn_id") == target]
            print(
                f"[B019] D098 run={run} answer={answer!r} final_transcripts={final_count} "
                f"preparing={prep_count} simulated_elapsed={prep_at - before:.3f}s "
                f"reply={new_replies!r} generate={events['generate']!r} "
                f"decisions={decisions!r}"
            )


@pytest.mark.parametrize("run", [0, 1, 2])
def test_d101_echo_and_backchannel_while_playing_submit_nothing(app, media, origin, run):
    variants = [
        ("你愿意说说周末的摄影吗？", "你愿意说说周末的摄影吗？"),
        ("我在听，你可以继续讲讲周末的摄影。", "你可以继续讲讲周末的摄影"),
        ("那我们接着聊聊摄影吧。", "那我们接着聊聊摄影吧。"),
    ]
    reply_text, echo_text = variants[run]
    events = {"generate": [], "review": []}
    decisions = []
    pending = deque()
    adapters = []

    def open_asr(sid, on_transcript, *, on_speech, on_segment, on_error=None):
        adapter = QueueAsr(pending, on_transcript, on_speech=on_speech,
                           on_segment=on_segment, on_error=on_error)
        adapters.append(adapter)
        return adapter

    media.open_asr = open_asr
    replies = {"我们聊聊摄影吧。": reply_text}
    with reply_runtime(app, events, decisions, replies):
        client = app.test_client()
        assert client.get("/").status_code == 200
        sid = bootstrap(client, page=f"b019-d101-{run}")
        with connect(client, origin) as ws:
            open_ready(ws, sid)
            send(ws, sid, "input.text", input_id=f"d101-prior-{run}",
                 text="我们聊聊摄影吧。")
            log = []
            turn_id = None
            sentence_id = None
            shown_ids = set()
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if (message["type"] == "turn.state" and message["state"] == "preparing"):
                    turn_id = message["turn_id"]
                if message["type"] == "reply.text" and message["turn_id"] == turn_id:
                    sentence_id = message["sentence_id"]
                    assert message["text"] == reply_text
                    send(ws, sid, "reply.playback", turn_id=turn_id,
                         sentence_id=sentence_id, state="started", t_ms=10)
                    break
            else:
                raise AssertionError("playing reply was not emitted")
            # Wait until the transport has marked the sentence as playing.
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if message["type"] == "turn.state" and message["state"] == "speaking":
                    break

            start_index = len(log)
            pending.append({"id": f"d101-echo-{run}", "text": echo_text,
                            "trailing_ms": 0})
            audio_frame(ws, sid, 0, 4000)
            deadline = time.monotonic() + 3
            while (not adapters or len(adapters[0].fed) < 1) and time.monotonic() < deadline:
                time.sleep(0.01)
            assert len(adapters) == 1 and len(adapters[0].fed) == 1
            asr0 = adapters[0]
            pending.append({"id": f"d101-backchannel-{run}", "text": "嗯",
                            "trailing_ms": 0})
            audio_frame(ws, sid, 1, 8000)
            deadline = time.monotonic() + 3
            while len(asr0.fed) < 2 and time.monotonic() < deadline:
                time.sleep(0.01)
            assert len(asr0.fed) == 2
            time.sleep(0.25)

            # Drain anything the server emitted while ignoring echo/backchannel.
            while True:
                try:
                    message = json.loads(ws.receive(timeout=0.05))
                except Exception:
                    break
                validate_message("server", message, CATALOG)
                log.append(message)
            leaked = [m for m in log[start_index:]
                      if m["type"] in ("transcript", "reply.text", "reply.audio")
                      or (m["type"] == "turn.state" and m["state"] == "preparing")]
            assert leaked == [], f"echo/backchannel created a formal input: {leaked!r}"
            assert not [m for m in log[start_index:] if m["type"] == "transcript"]
            assert len([m for m in log if m["type"] == "transcript"
                        and m.get("is_final") is True]) == 1
            assert len(events["generate"]) == 1 and len(events["review"]) == 1

            # The original question/playback can still complete normally.
            send(ws, sid, "reply.playback", turn_id=turn_id,
                 sentence_id=sentence_id, state="shown", t_ms=100)
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if (message["type"] == "turn.state" and message["state"] == "ready"
                        and message.get("turn_id") == turn_id):
                    break
            else:
                raise AssertionError("original playback did not finish")
            assert decisions == ["approved"]
            assert client.get("/api/memories").json == {"items": []}
            assert echo_text not in json.dumps([m for m in log if m["type"] == "transcript"],
                                               ensure_ascii=False)
            print(
                f"[B019] D101 run={run} echo={echo_text!r} backchannel='嗯' "
                f"formal_final_inputs=1 leaked={len(leaked)} "
                f"original_ready=True generate={events['generate']!r} decisions={decisions!r}"
            )


@pytest.mark.parametrize("run", [0, 1, 2])
def test_d102_real_correction_bargein_cancels_old_and_submits_once(app, media, origin, run):
    old_replies = [
        "我们之前说的是周五去拍照，对吗？",
        "周五下午出发去拍照，对吗？",
        "你刚才提到周五拍照，是吗？",
    ]
    old_reply = old_replies[run]
    correction = "不是的，先停下，我说的是周五。"
    trigger = "我们聊聊下周五的摄影活动吧。"
    assert service._route(correction, []) == "correction"
    assert service._route("不是的，先停下休息吧。", []) == "listen"
    assert service._route("不是的，先停下，我们明天再聊。", []) == "listen"
    assert service._route("不是的，我今天不想出门。", []) == "listen"
    events = {"generate": [], "review": []}
    decisions = []
    pending = deque()
    media.open_asr = lambda sid, on_transcript, *, on_speech, on_segment, on_error=None: (
        QueueAsr(pending, on_transcript, on_speech=on_speech,
                 on_segment=on_segment, on_error=on_error)
    )
    replies = {trigger: old_reply}
    with reply_runtime(app, events, decisions, replies):
        client = app.test_client()
        assert client.get("/").status_code == 200
        sid = bootstrap(client, page=f"b019-d102-{run}")
        with connect(client, origin) as ws:
            log = open_ready(ws, sid)
            events["generate"].clear()
            events["review"].clear()
            decisions.clear()
            send(ws, sid, "input.text", input_id=f"d102-prior-{run}", text=trigger)
            old_turn = None
            old_sentence = None
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if message["type"] == "turn.state" and message["state"] == "preparing":
                    old_turn = message["turn_id"]
                if message["type"] == "reply.text" and message["turn_id"] == old_turn:
                    old_sentence = message["sentence_id"]
                    assert message["text"] == old_reply
                    send(ws, sid, "reply.playback", turn_id=old_turn,
                         sentence_id=old_sentence, state="started", t_ms=10)
                    break
            else:
                raise AssertionError("old reply was not emitted")
            deadline = time.monotonic() + 3
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if message["type"] == "turn.state" and message["state"] == "speaking":
                    break
            start_index = len(log)

            pending.append({"id": f"d102-correction-{run}", "text": correction,
                            "trailing_ms": 950})
            audio_frame(ws, sid, 0, 4000)
            new_turn = None
            new_replies = []
            final_transcripts = []
            prep_count = 0
            shown_ids = set()
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if message["type"] == "transcript" and message.get("is_final") is True:
                    final_transcripts.append(message)
                if (message["type"] == "turn.state" and message["state"] == "preparing"
                        and message.get("reason") == "voice_input"):
                    new_turn = message["turn_id"]
                    prep_count += 1
                if (message["type"] == "reply.text" and new_turn
                        and message["turn_id"] == new_turn
                        and message["sentence_id"] not in shown_ids):
                    shown_ids.add(message["sentence_id"])
                    new_replies.append(message["text"])
                    shown(ws, sid, message)
                if (message["type"] == "turn.state" and message["state"] == "ready"
                        and new_turn and message.get("turn_id") == new_turn):
                    break
            else:
                raise AssertionError("correction turn did not complete")

            after = log[start_index:]
            cancel_events = [m for m in after if m["type"] == "turn.cancel"]
            assert len(cancel_events) == 1
            assert cancel_events[0]["turn_id"] == old_turn
            assert cancel_events[0]["reason"] == "barge_in"
            assert new_turn and new_turn != old_turn and prep_count == 1
            assert len(final_transcripts) == 1 and final_transcripts[0]["text"] == correction
            assert new_replies == ["好，按你刚说的来。"]
            idx_cancel = next(i for i, m in enumerate(after) if m["type"] == "turn.cancel")
            idx_new_prep = next(i for i, m in enumerate(after)
                                if m["type"] == "turn.state"
                                and m.get("state") == "preparing"
                                and m.get("turn_id") == new_turn)
            idx_new_reply = next(i for i, m in enumerate(after)
                                 if m["type"] == "reply.text"
                                 and m.get("turn_id") == new_turn)
            assert idx_cancel < idx_new_prep < idx_new_reply
            assert not [m for m in after[idx_cancel + 1:]
                        if m["type"] == "reply.text" and m.get("turn_id") == old_turn]
            assert len(events["generate"]) == 1
            assert events["generate"][0]["text"] == trigger
            assert decisions == ["approved", "correction"]
            assert client.get("/api/memories").json == {"items": []}
            assert not [m for m in log if m["type"].startswith("memory.")]
            print(
                f"[B019] D102 run={run} old={old_reply!r} correction={correction!r} "
                f"cancel={cancel_events[0]['turn_id']} new_turn={new_turn} "
                f"final_transcripts={[m['text'] for m in final_transcripts]!r} "
                f"reply={new_replies!r} generate={events['generate']!r} decisions={decisions!r}"
            )


@pytest.mark.parametrize("run", [0, 1, 2])
def test_d103_late_old_asr_final_after_cancel_is_ignored_twice(app, media, origin, run):
    variants = [
        ("我想说说昨天的事。", "我想继续聊聊摄影。", "好啊，我们继续聊摄影。"),
        ("今天路上有点堵。", "周末想去拍照。", "周末拍照听起来很放松。"),
        ("先随便说一句。", "我们接着聊摄影吧。", "我们接着聊，刚才说到摄影。"),
    ]
    old_text, new_text, new_reply = variants[run]
    old_id = f"d103-old-{run}"
    new_id = f"d103-new-{run}"
    events = {"generate": [], "review": []}
    decisions = []
    started = threading.Event()
    release = threading.Event()
    adapters = []
    old_items = deque([{"id": old_id, "text": old_text, "trailing_ms": 0,
                        "preview": True}])
    new_items = deque([{"id": new_id, "text": new_text, "trailing_ms": 950,
                        "preview": False}])

    def open_asr(sid, on_transcript, *, on_speech, on_segment, on_error=None):
        items = old_items if not adapters else new_items
        adapter = QueueAsr(items, on_transcript, on_speech=on_speech,
                           on_segment=on_segment, on_error=on_error)
        adapters.append(adapter)
        return adapter

    media.open_asr = open_asr
    replies = {new_text: new_reply}
    with reply_runtime(app, events, decisions, replies, blocking_text=new_text,
                       started=started, release=release):
        client = app.test_client()
        assert client.get("/").status_code == 200
        sid = bootstrap(client, page=f"b019-d103-{run}")
        with connect(client, origin) as ws:
            log = open_ready(ws, sid)
            events["generate"].clear()
            events["review"].clear()
            decisions.clear()

            # Old recognition begins in epoch 0 and reaches a non-final segment.
            audio_frame(ws, sid, 0, 4000)
            deadline = time.monotonic() + 3
            old_preview = None
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if (message["type"] == "transcript" and message.get("is_final") is False
                        and message["text"] == old_text):
                    old_preview = message
                    break
            assert old_preview is not None, "old segment preview was not emitted"
            assert len(adapters) == 1
            old_adapter = adapters[0]

            # New audio epoch cancels the old utterance and opens a fresh adapter/turn.
            audio_frame(ws, sid, 1, 8000, epoch=1)
            assert started.wait(3), "new turn did not reach generator"
            deadline = time.monotonic() + 3
            new_turn = None
            new_input_id = None
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if (message["type"] == "turn.state" and message["state"] == "preparing"
                        and message.get("reason") == "voice_input"):
                    new_turn = message["turn_id"]
                    new_input_id = message.get("input_id")
                    break
            assert new_turn is not None and len(adapters) == 2
            new_adapter = adapters[1]
            assert new_adapter is not old_adapter
            before_inject = len(log)

            # Both late deliveries of the old final use the same identifier and must vanish.
            old_adapter.on_transcript(old_id, old_text, True)
            old_adapter.on_transcript(old_id, old_text, True)
            time.sleep(0.25)
            while True:
                try:
                    raw = ws.receive(timeout=0.05)
                except Exception:
                    break
                if raw is None:
                    break
                message = json.loads(raw)
                validate_message("server", message, CATALOG)
                log.append(message)
            assert len(log) == before_inject, (
                f"late old finals changed dialogue state: {log[before_inject:]!r}")
            assert not [m for m in log if m["type"] == "reply.audio"]

            release.set()
            new_replies = []
            shown_ids = set()
            deadline = time.monotonic() + 8
            while time.monotonic() < deadline:
                message = receive(ws, sid, timeout=max(0.02, deadline - time.monotonic()))
                log.append(message)
                if (message["type"] == "reply.text" and new_turn
                        and message["turn_id"] == new_turn
                        and message["sentence_id"] not in shown_ids):
                    shown_ids.add(message["sentence_id"])
                    new_replies.append(message["text"])
                    shown(ws, sid, message)
                if (message["type"] == "turn.state" and message["state"] == "ready"
                        and new_turn and message.get("turn_id") == new_turn):
                    break
            else:
                raise AssertionError("new turn did not finish after late old finals")

            finals = [m for m in log if m["type"] == "transcript"
                      and m.get("is_final") is True]
            assert [m["text"] for m in finals] == [new_text]
            assert finals[0]["input_id"] == new_input_id
            assert old_text not in json.dumps(
                [m for m in log if m["type"] == "transcript" and m.get("is_final") is True],
                ensure_ascii=False)
            assert new_replies == [new_reply]
            assert len(events["generate"]) == 1
            assert events["generate"][0]["text"] == new_text
            assert decisions == ["approved"]
            assert client.get("/api/memories").json == {"items": []}
            assert not [m for m in log if m["type"].startswith("memory.")]
            deadline = time.monotonic() + 2
            while not old_adapter.closed and time.monotonic() < deadline:
                time.sleep(0.01)
            assert old_adapter.closed
            print(
                f"[B019] D103 run={run} old={old_text!r} new={new_text!r} "
                f"late_final_injected=2 new_turn={new_turn} "
                f"final_transcripts={[m['text'] for m in finals]!r} "
                f"reply={new_replies!r} generate={events['generate']!r} decisions={decisions!r}"
            )
