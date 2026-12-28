"""Deterministic 24 kHz s16le callbacks; no SDK or cloud requests."""
from array import array
import base64
from functools import partial

import pytest

from app import media
from voice import tts


def silence(ms):
    return bytes(ms * 48)


def phrase(values):
    return array('h', values).tobytes()


@pytest.mark.parametrize("chunk", [2, 574, 4096, 8000, 48000])
def test_zero_limit_is_callback_independent_and_preserves_every_nonzero(chunk):
    # Preserve signed extremes, quiet samples, and samples containing a zero
    # byte, including when only one channel byte is nonzero.
    spoken = phrase([1, -1, 4, 256, 32767, -256, -32768])
    original = (silence(112) + spoken + silence(12) + spoken + silence(479)
                + spoken + silence(605))
    pacing = media._CloudPacing(24000, 220)
    result = b"".join(part for i in range(0, len(original), chunk)
                      for part in pacing.feed(original[i:i + chunk]))
    assert result == silence(12) + spoken + silence(12) + spoken + silence(220) + spoken + silence(38)


def test_warm_stream_does_not_hold_a_word_until_the_next_callback():
    pacing = media._CloudPacing(24000, 305)
    first = phrase([1, -1, 320, 1400])
    assert pacing.feed(first + silence(105)) == (first + silence(38),)
    assert pacing.feed(silence(600)) == ()
    assert pacing.feed(first) == (silence(305 - 38) + first,)


def collect(monkeypatch, pcm, *, style="neutral", cue="chat", text="好。", cloud=True):
    def fake(*args, **kwargs):
        for i in range(0, len(pcm), 4096):
            yield pcm[i:i + 4096], 24000
    monkeypatch.setattr(tts, "synthesize", fake)
    events = []
    media.synthesize_reply(
        partial(fake) if cloud else fake, (("s0", text), ("s1", text)),
        style, 1.0, lambda: False, lambda kind, **kw: events.append((kind, kw)),
        trim_silence=False, plan_context={"delivery": cue},
    )
    return events


def unpack(events, sid):
    packets = [kw for kind, kw in events if kind == "reply.audio" and kw["sentence_id"] == sid]
    assert packets and [p["seq"] for p in packets] == list(range(len(packets)))
    assert [p["is_last"] for p in packets] == [False] * (len(packets) - 1) + [True]
    return b"".join(base64.b64decode(p["data"]) for p in packets)


def test_cloud_only_cuts_excess_zero_tail_and_does_not_stack_pauses(monkeypatch):
    spoken = phrase([1, 2, 600, -1000, -1] * 1000)
    original = silence(50) + spoken + silence(610)
    events = collect(monkeypatch, original, cue="explain", text="现在我们一起看下一张图。")
    assert unpack(events, "s0") == silence(12) + spoken + silence(38)
    assert unpack(events, "s1") == silence(25 + 12) + spoken + silence(38)


@pytest.mark.parametrize("options", [{"style":"check_in"}, {"cue":None}, {"cloud":False},
                                     {"text":"我在想……"}, {"text":"I mean..."}])
def test_no_trim_for_safety_pause_unknown_or_injected_provider(monkeypatch, options):
    original = silence(60) + phrase([15, -1, 20]) + silence(606)
    assert unpack(collect(monkeypatch, original, **options), "s0") == original


def test_cloud_empty_speech_does_not_queue_a_later_sentence(monkeypatch):
    events = collect(monkeypatch, silence(1000))
    assert [e["sentence_id"] for kind, e in events if kind == "session.error"] == ["s0", "s1"]
    assert not any(kind == "reply.audio" for kind, _ in events)


def test_short_acknowledgement_keeps_tone_and_slow_preference():
    cue = tts.spoken_delivery("好，你说。", "gentle", "soothe", 0, 2)
    assert "连读" in cue.extra and cue.extra in tts._instruction("gentle", cue.extra)
    assert cue.pause_ms == 0
    assert tts.cloud_pause_limit("soothe", .85) > tts.cloud_pause_limit("soothe", 1.0)
    assert tts.cloud_pause_limit("chat", 1.0) < tts.cloud_pause_limit("soothe", 1.0)
    assert tts.cloud_pause_limit("unknown", 1.0) == 0
