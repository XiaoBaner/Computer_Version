"""TTS streaming identity: display text stays intact, spoken text and IDs are explicit."""
from hashlib import sha256

from app.media import stream_sentence


def test_stream_sentence_passes_spoken_text_and_shared_request_id():
    seen = {}

    def provider(text, style, cancelled, *, speech_rate, voice=None, request_id=None):
        seen.update(text=text, style=style, rate=speech_rate,
                    voice=voice, request_id=request_id)
        yield b"\x01\x00", 24000

    events = []

    def emit(kind, **fields):
        events.append((kind, fields))

    stream_sentence(provider, "sentence-1", "我想想——可能不是这样。",
                    "gentle", 0.95, lambda: False, emit,
                    voice="cloud-B", turn_id="turn-1")

    # 屏幕保留原句；只有送去合成的文本被规范化。
    assert seen["text"] == "我想想，可能不是这样。"
    assert seen["request_id"] == "turn-1:sentence-1"
    assert seen["style"] == "gentle" and seen["rate"] == 0.95
    assert seen["voice"] == "cloud-B"

    kind, fields = events[-1]
    assert kind == "reply.audio" and fields["is_last"] is True
    assert fields["request_id"] == "turn-1:sentence-1"
    assert fields["text_sha256"] == sha256("我想想，可能不是这样。".encode()).hexdigest()[:16]
