"""Scheduling and credential isolation checks. No network, cloud account or speech task."""

from concurrent.futures import Future
from threading import Event
from types import ModuleType, SimpleNamespace
import sys

import pytest

from app.transport import Turn, _delivery_wait
from voice import tts


def test_only_active_or_drainable_queues_receive_faster_service():
    turn = Turn(streaming=True)
    idle = _delivery_wait(None)
    assert idle == _delivery_wait(turn) == .05
    turn.future = Future()
    assert 0 < _delivery_wait(turn) <= .010
    turn.stream_events.put(("model_token",))
    assert _delivery_wait(turn) == 0
    turn.stream_events.get_nowait()
    turn.future = None
    turn.generation_done = True
    turn.audio_wait.append("s1")
    assert 0 < _delivery_wait(turn) <= .010
    turn.audio.put(("reply.audio", {"sentence_id": "s1"}))
    assert _delivery_wait(turn) == 0
    turn.audio_wait.clear()
    # Once downgraded, undeliverable remnants must not spin the socket loop.
    assert _delivery_wait(turn) == idle
    turn.stream_events.put(("model_token",))
    turn.cancelled.set()
    assert _delivery_wait(turn) == idle


@pytest.fixture
def warm(monkeypatch):
    monkeypatch.setattr(tts, "_WARM_POOL", {})
    monkeypatch.setattr(tts, "_WARM_PENDING", set())
    return ("synthetic", "voice", "local")


def _take(key, **options):
    return tts._take_warm(key, model="synthetic", voice="voice",
                          instruction="轻声", rate=1.05, callback=object(), **options)


def test_matching_handshake_completes_during_grace_and_can_be_claimed_only_once(warm, monkeypatch):
    entered, release, done = Event(), Event(), Event()

    class Socket:
        def __init__(self):
            self.request = SimpleNamespace(gen_uid=lambda: "new-task")

        def _SpeechSynthesizer__connect(self):
            entered.set()
            assert release.wait(2)

        def _SpeechSynthesizer__is_connected(self):
            return True

    socket = Socket()
    original = tts._WARM_CHANGED.wait
    def wait(timeout):
        release.set()  # Worker will obtain the lock only when condition.wait releases it.
        return original(timeout)
    monkeypatch.setattr(tts._WARM_CHANGED, "wait", wait)
    def build(cb, instruction, rate):
        assert instruction is None and rate == 1.0
        assert isinstance(cb, tts._WarmCallback)
        return socket

    import threading
    def preflight():
        try:
            tts._prewarm_synth(warm, build)
        finally:
            done.set()

    tts._WARM_PENDING.add(warm)
    worker = threading.Thread(target=preflight, daemon=True)
    worker.start()
    try:
        assert entered.wait(1)
        assert _take(warm, grace_s=1) is socket
        assert socket.request.task_id == "new-task"
        assert socket.request.instruction == "轻声"
        assert socket.request.speech_rate == 1.05
        assert _take(warm) is None
    finally:
        release.set()
        assert done.wait(1)


def test_pending_timeout_cancel_and_unrelated_key_do_not_wait_or_claim(warm, monkeypatch):
    tts._WARM_PENDING.add(warm)
    waits = []
    elapsed = [0.]
    monkeypatch.setattr(tts, "monotonic", lambda: elapsed[0])
    def wait(timeout):
        waits.append(timeout)
        elapsed[0] += timeout
    monkeypatch.setattr(tts._WARM_CHANGED, "wait", wait)
    assert _take((*warm, "other"), grace_s=.05) is None
    assert _take(warm, grace_s=.05, cancelled=lambda: True) is None
    assert not waits
    assert _take(warm, grace_s=.06, cancelled=lambda: bool(waits)) is None
    assert len(waits) == 1 and elapsed[0] <= .01
    assert _take(warm, grace_s=.06) is None
    assert elapsed[0] == pytest.approx(.07)
    assert not tts._WARM_POOL


def test_credential_change_never_borrows_another_identity(warm, monkeypatch):
    dashscope = ModuleType("dashscope")
    audio = ModuleType("dashscope.audio")
    sdk = ModuleType("dashscope.audio.tts_v2")
    sdk.AudioFormat = SimpleNamespace(PCM_24000HZ_MONO_16BIT="pcm")
    sdk.SpeechSynthesizer = type("SpeechSynthesizer", (), {})
    monkeypatch.setitem(sys.modules, "dashscope", dashscope)
    monkeypatch.setitem(sys.modules, "dashscope.audio", audio)
    monkeypatch.setitem(sys.modules, "dashscope.audio.tts_v2", sdk)

    def key(auth):
        builder, _ = tts._cloud_builder(auth, "local", "synthetic", "voice")
        return tts._pool_key(*warm, builder)

    identity = key("fixture-A")
    assert identity == key("fixture-A")
    assert "fixture-A" not in repr(identity)
    tts._WARM_POOL[identity] = (tts.monotonic(), object())
    assert _take(key("fixture-B")) is None
    assert identity in tts._WARM_POOL
