"""media 层接入实验室后端：选路、22050 Hz 放行、音色透传。"""

import logging

import pytest

pytest.importorskip("flask")

from app import media  # noqa: E402
from wanghao.voice import lab  # noqa: E402


def test_media_selects_lab_backend_when_requested(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "lab")
    monkeypatch.delenv("VOICE_ASR_BACKEND", raising=False)
    m = media.Media.from_environment(logging.getLogger("test"))
    assert m.synthesize is not None
    assert m.synthesize.func is lab.synthesize
    assert {v["id"] for v in m.voices} == {"B", "01", "13"}
    assert m.cloud_voice("01") == "01"


def test_stream_sentence_accepts_22050_pcm():
    events = []

    def provider(text, style, cancelled, *, speech_rate=1.0, voice=None):
        yield b"\x01\x02" * 100, 22050

    media.stream_sentence(provider, "s1", "你好。", "gentle", 1.0,
                          lambda: False, lambda kind, **kw: events.append((kind, kw)))
    audio = [kw for kind, kw in events if kind == "reply.audio"]
    assert audio
    assert audio[-1]["is_last"] is True
    assert audio[-1]["sample_rate"] == 22050
    assert all(kw["sample_rate"] == 22050 for kw in audio)
