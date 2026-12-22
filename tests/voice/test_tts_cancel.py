"""P1-03: cloud TTS must cancel remote work on timeout/error/cancel exits."""
import sys
import types
import pytest
from voice import tts


class FakeSynth:
    instances = []
    mode = "ok"

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.calls = 0
        self.closed = 0
        self.cancelled = 0
        FakeSynth.instances.append(self)
        cb = kwargs["callback"]

    def streaming_call(self, text):
        cb = self.kwargs["callback"]
        if FakeSynth.mode == "ok":
            cb.on_data(b"\x01\x00")
            cb.on_complete()
        elif FakeSynth.mode == "error":
            cb.on_error("boom")
        elif FakeSynth.mode == "hang":
            pass

    def streaming_complete(self, ms):
        pass

    def streaming_cancel(self, ms):
        self.cancelled += 1
        self.cancel_ms = ms

    def close(self):
        self.closed += 1


@pytest.fixture
def fake_dashscope(monkeypatch):
    FakeSynth.instances = []
    module = types.ModuleType("dashscope")
    module.api_key = ""
    audio = types.ModuleType("dashscope.audio")
    tts_v2 = types.ModuleType("dashscope.audio.tts_v2")
    tts_v2.AudioFormat = types.SimpleNamespace(PCM_24000HZ_MONO_16BIT="pcm")
    tts_v2.SpeechSynthesizer = FakeSynth
    module.audio = audio
    audio.tts_v2 = tts_v2
    monkeypatch.setitem(sys.modules, "dashscope", module)
    monkeypatch.setitem(sys.modules, "dashscope.audio", audio)
    monkeypatch.setitem(sys.modules, "dashscope.audio.tts_v2", tts_v2)
    monkeypatch.setattr(tts, "load_creds", lambda creds=None: ("key", "host"))
    monkeypatch.setattr(tts, "voice_id", lambda key="B": "cloud-B")
    return FakeSynth


def test_first_packet_timeout_cancels_remote_once(fake_dashscope):
    fake_dashscope.mode = "hang"
    with pytest.raises(TimeoutError):
        list(tts.synthesize("你好。", first_packet_timeout_s=0.03, timeout_s=0.03))
    synth = fake_dashscope.instances[0]
    assert synth.cancelled == 1
    assert synth.closed == 1


def test_user_cancel_mid_stream_cancels_remote_once(fake_dashscope):
    fake_dashscope.mode = "hang"
    flag = {"cancelled": False}

    def gen():
        it = tts.synthesize("你好。", cancelled=lambda: flag["cancelled"],
                            first_packet_timeout_s=1.0, timeout_s=1.0)
        flag["cancelled"] = True
        try:
            next(it)
        except StopIteration:
            pass
        finally:
            it.close()
    gen()
    synth = fake_dashscope.instances[0]
    assert synth.cancelled == 1
    assert synth.closed == 1


def test_error_exit_cancels_remote_once(fake_dashscope):
    fake_dashscope.mode = "error"
    with pytest.raises(RuntimeError):
        list(tts.synthesize("你好。", first_packet_timeout_s=1.0, timeout_s=1.0))
    synth = fake_dashscope.instances[0]
    assert synth.cancelled == 1
    assert synth.closed == 1


def test_normal_completion_does_not_cancel(fake_dashscope):
    fake_dashscope.mode = "ok"
    assert list(tts.synthesize("你好。", first_packet_timeout_s=1.0, timeout_s=1.0))
    synth = fake_dashscope.instances[0]
    assert synth.cancelled == 0
    assert synth.closed == 1


def test_cosyvoice_v2_omits_instruction_field(fake_dashscope):
    fake_dashscope.mode = "ok"
    assert list(tts.synthesize("你好。", "gentle", voice="longxiaochun_v2",
                               model="cosyvoice-v2", first_packet_timeout_s=1.0, timeout_s=1.0))
    synth = fake_dashscope.instances[0]
    assert "instruction" not in synth.kwargs
