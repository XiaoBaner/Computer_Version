"""Voice preview endpoint must call real TTS and report failures honestly."""
import struct

import pytest

from app import create_app
from app.media import Media


def create(tmp_path, media):
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "voice-preview-test",
        "MEMORY_DB": tmp_path / "voice.sqlite",
        "AVATAR_ROOT": tmp_path,
        "DIALOGUE_PROVIDER": False,
        "MEDIA": media,
    })
    return app


@pytest.fixture
def client(tmp_path):
    app = create(tmp_path, Media(synthesize=None,
                                 voices=({"id": "B", "name": "小红"},),
                                 default_voice="B"))
    with app.test_client() as client:
        client.get("/")
        yield client
    app.extensions["psyche_memory"].close()


def post(client, voice_id):
    return client.post(f"/api/voices/{voice_id}/preview", headers={"Origin": "http://localhost"})


def test_preview_without_tts_returns_unavailable(client):
    response = post(client, "B")
    assert response.status_code == 503
    assert response.json["error"]["code"] == "TTS_UNAVAILABLE"
    assert "当前语音服务暂不可用" in response.json["error"]["message"]


def test_preview_unknown_voice_is_not_tried(tmp_path):
    called = []

    def synth(*args, **kwargs):
        called.append(args)
        yield (b"\x01\x00" * 10, 16000)

    app = create(tmp_path, Media(synthesize=synth,
                                 voices=({"id": "B", "name": "小红"},),
                                 default_voice="B"))
    try:
        with app.test_client() as client:
            client.get("/")
            response = post(client, "ao")
            assert response.status_code == 404
            assert response.json["error"]["code"] == "VOICE_NOT_FOUND"
            assert called == []
    finally:
        app.extensions["psyche_memory"].close()


def test_preview_returns_real_tts_wav_and_maps_cloud_voice(tmp_path):
    calls = []

    def synth(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        calls.append({"text": text, "style": style, "voice": voice, "rate": speech_rate})
        yield (b"\x01\x00" * 128, 24000)
        yield (b"\xff\x7f" * 64, 24000)

    app = create(tmp_path, Media(
        synthesize=synth, voices=({"id": "B", "name": "小红"},), default_voice="B",
        cloud_voices={"B": "cosy-replica-B"},
    ))
    try:
        with app.test_client() as client:
            client.get("/")
            response = post(client, "B")
            assert response.status_code == 200
            assert response.mimetype == "audio/wav"
            assert response.headers["X-Voice-ID"] == "B"
            assert response.data[:4] == b"RIFF"
            assert response.data[8:12] == b"WAVE"
            pcm = b"\x01\x00" * 128 + b"\xff\x7f" * 64
            # fmt chunk + data chunk header
            riff_size, = struct.unpack("<I", response.data[4:8])
            audio_format, channels = struct.unpack("<HH", response.data[20:24])
            rate, = struct.unpack("<I", response.data[24:28])
            assert audio_format == 1 and channels == 1
            assert riff_size == 36 + len(pcm)
            assert rate == 24000
            assert response.data[-len(pcm):] == pcm
            assert calls and calls[0]["voice"] == "cosy-replica-B"
            assert calls[0]["style"] == "neutral"
            assert calls[0]["text"].strip()
    finally:
        app.extensions["psyche_memory"].close()


def test_preview_tts_failure_returns_503_not_fake_success(tmp_path):
    def synth(*args, **kwargs):
        raise RuntimeError("tts down")
        yield  # pragma: no cover

    app = create(tmp_path, Media(synthesize=synth,
                                 voices=({"id": "B", "name": "小红"},),
                                 default_voice="B"))
    try:
        with app.test_client() as client:
            client.get("/")
            response = post(client, "B")
            assert response.status_code == 503
            assert response.json["error"]["code"] == "TTS_UNAVAILABLE"
            assert "当前语音服务暂不可用" in response.json["error"]["message"]
    finally:
        app.extensions["psyche_memory"].close()
