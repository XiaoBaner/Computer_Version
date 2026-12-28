"""Separate cloud-speech accounts and sanitize provider errors without a network."""
import json
import logging
import sys
from types import SimpleNamespace

import pytest

from app import create_app, media
from conversation import service
from devpack import check_env
from voice import tts


@pytest.fixture
def cloud(monkeypatch, tmp_path):
    csv = tmp_path / "speech.csv"
    csv.write_text("apiKey,speech-only\napiHost,speech.invalid\n", encoding="utf-8")
    monkeypatch.setenv("PSYCHE_TTS_CREDS", str(csv))
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "cloud")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "general")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "chat.invalid")
    monkeypatch.setenv("CONVERSATION_MODEL", "chat")
    monkeypatch.setenv("CONVERSATION_ENDPOINT", "https://chat.invalid")
    monkeypatch.delenv("VOICE_ASR_BACKEND", raising=False)
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    monkeypatch.setattr(check_env, "_module_available", lambda name: True)
    monkeypatch.setattr(tts, "voices", lambda: [{"id": "B", "name": "小红", "voice": "test"}])
    sdk = SimpleNamespace(api_key="original", seen=[], failure=None)

    class Synth:
        def __init__(self, *, callback, url, **kwargs):
            sdk.seen.append((sdk.api_key, url))
            self.cb = callback

        def streaming_call(self, text):
            if isinstance(sdk.failure, Exception):
                raise sdk.failure
            if sdk.failure is not None:
                self.cb.on_error(sdk.failure)
            else:
                self.cb.on_data(b"\x01\x02")

        def streaming_complete(self, timeout):
            self.cb.on_complete()

        def close(self):
            pass

    monkeypatch.setitem(sys.modules, "dashscope", sdk)
    monkeypatch.setitem(sys.modules, "dashscope.audio.tts_v2", SimpleNamespace(
        SpeechSynthesizer=Synth, AudioFormat=SimpleNamespace(PCM_24000HZ_MONO_16BIT=1)))
    return csv, sdk


def test_dedicated_account_reaches_probe_output_and_prewarm(cloud, monkeypatch):
    csv, sdk = cloud
    built = media.Media.from_environment(logging.getLogger(__name__))
    assert check_env._cloud_tts_problem({"dashscope_configured": False}) is None
    assert built.refresh_tts_readiness()["ready"]
    assert list(built.synthesize("你好。", voice="test")) == [(b"\x01\x02", 24000)]
    assert sdk.seen == [("speech-only", "wss://speech.invalid/api-ws/v1/inference")] * 2
    assert sdk.api_key == "original"
    seen = []
    monkeypatch.setattr(tts, "_cloud_builder", lambda key, host, *a: (seen.append((key, host)), False))
    built.prewarm_voice("test")
    assert seen == [("speech-only", "speech.invalid")]
    assert built.tts_config["cloud_creds"] == str(csv)
    monkeypatch.delenv("PSYCHE_TTS_CREDS")
    assert tts.load_creds() == ("general", "chat.invalid")


@pytest.mark.parametrize("mode", ["missing", "broken", "blank"])
def test_explicit_invalid_account_never_uses_general(cloud, monkeypatch, mode):
    csv, sdk = cloud
    if mode == "broken":
        csv.write_text("apiKey,incomplete\n", encoding="utf-8")
    else:
        monkeypatch.setenv("PSYCHE_TTS_CREDS", "   " if mode == "blank" else str(csv) + ".missing")
    assert check_env._cloud_tts_problem({"dashscope_configured": True})
    built = media.Media.from_environment(logging.getLogger(__name__))
    assert not built.refresh_tts_readiness()["configured"]
    with pytest.raises(ValueError, match="PSYCHE_TTS_CREDS"):
        tts.load_creds()
    tts.prepare_connection("test")
    assert sdk.seen == []


@pytest.mark.parametrize("failure", [
    json.dumps({"header": {"error_code": "Arrearage", "error_message": "private text"}}),
    {"code": "Arrearage"}, "Arrearage", {"error_code": "Arrearage"},
])
def test_billing_failure_and_recovery(cloud, tmp_path, failure):
    _, sdk = cloud
    sdk.failure = failure
    built = media.Media.from_environment(logging.getLogger(__name__))
    app = create_app({"TESTING": True, "SECRET_KEY": "test", "MEMORY_DB": tmp_path / "test.sqlite",
                      "AVATAR_ROOT": tmp_path, "DIALOGUE_PROVIDER": False, "MEDIA": built})
    try:
        client = app.test_client()
        response = client.get("/ready")
        assert response.status_code == 503
        assert response.json["components"]["tts"]["reason"] == "cloud_billing_restricted"
        assert response.json["voices"] == []
        assert "private text" not in response.get_data(as_text=True)
        assert "speech-only" not in response.get_data(as_text=True)
        sdk.failure = None
        assert not built.refresh_tts_readiness()["ready"] and len(sdk.seen) == 1
        built.invalidate_tts_probes()
        item = client.get("/ready").json["components"]["tts"]
        assert item["ready"] and item["reason"] is None
    finally:
        app.extensions["psyche_memory"].close()
        service.configure()


def test_dispatch_failure_race_and_other_errors_are_sanitized(cloud):
    _, sdk = cloud
    sdk.failure = RuntimeError("private text")
    sdk.failure.name = "Arrearage"
    built = media.Media.from_environment(logging.getLogger(__name__))
    assert built.refresh_tts_readiness()["reason"] == "cloud_billing_restricted"
    for sdk.failure in ({"code": "Other", "message": "Arrearage private text"},
                        "invalid JSON private text", RuntimeError("private text")):
        assert built.refresh_tts_readiness(force=True)["reason"] == "cloud_probe_failed"
        with pytest.raises(RuntimeError) as err:
            list(built.synthesize("你好。", voice="test"))
        assert "private text" not in str(err.value)


@pytest.mark.parametrize(("code", "detail", "expected"), [
    ("Arrearage", "private text", "cloud_billing_restricted"),
    ("InvalidParameter", "Invalid voice: private text", "cloud_voice_unavailable"),
    ("InvalidParameter", "Engine error SetVoice failed private text", "cloud_voice_unavailable"),
    ("InvalidParameter", "sample rate private text", "cloud_probe_failed"),
    ("Other", "Invalid voice private text", "cloud_probe_failed"),
])
def test_voice_error_scope_and_recovery_after_live_failure(cloud, monkeypatch, code, detail, expected):
    _, sdk = cloud
    built = media.Media.from_environment(logging.getLogger(__name__))
    now = 100.
    monkeypatch.setattr(media, "time", lambda: now)
    assert built.refresh_tts_readiness()["ready"]
    sdk.failure = json.dumps({"header": {"error_code": code, "error_message": detail}})
    with pytest.raises(RuntimeError) as err:
        list(built.synthesize("你好。", voice="test"))
    assert "private text" not in str(err.value)
    if expected != "cloud_probe_failed":
        result = built.refresh_tts_readiness()
        assert result["reason"] == expected and not result["ready"]
        assert len(sdk.seen) == 2
    sdk.failure = RuntimeError("private text")
    sdk.failure.name, sdk.failure.message = code, detail
    assert built.refresh_tts_readiness(force=True)["reason"] == expected
    sdk.failure = None
    now += 5.01
    assert built.refresh_tts_readiness()["ready"]


def test_sdk_payload_log_is_filtered(cloud, caplog):
    list(tts.synthesize("你好。", voice="test"))
    logger = logging.getLogger("dashscope")
    logger.handle(logging.LogRecord("dashscope", logging.ERROR, "speech_synthesizer.py",
                                    1, "TaskFailed: %s", ("private text",), None))
    assert "private text" not in caplog.text
