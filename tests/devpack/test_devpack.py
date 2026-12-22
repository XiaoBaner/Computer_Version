import os
import re
import subprocess
import sys
from pathlib import Path

from devpack.envfile import load_env_file

ROOT = Path(__file__).resolve().parents[2]


def test_env_file_loads_only_local_tts_keys_and_keeps_existing(tmp_path):
    env_file = tmp_path / "lab-tts.env"
    env_file.write_text(
        "\n".join([
            "# comment",
            "PSYCHE_TTS_BACKEND=lab",
            "export PSYCHE_TTS_URL='http://10.0.0.2:5041'",
            'PSYCHE_TTS_TOKEN="real-token-value"',
            "PSYCHE_TTS_TRIM_SILENCE=replace-with-token",
            "DASHSCOPE_API_KEY=must-not-load",
            "PSYCHE_TTS_BACKEND=cloud",
            "PSYCHE_TTS_TOKEN=replace-with-token-from-owner",
            "PSYCHE_TTS_URL=<placeholder>",
            "INVALID-KEY=1",
        ]),
        encoding="utf-8",
    )
    environ = {"PSYCHE_TTS_BACKEND": "cloud"}
    loaded = load_env_file(env_file, environ)
    assert loaded == ["PSYCHE_TTS_URL", "PSYCHE_TTS_TOKEN"]
    assert environ == {
        "PSYCHE_TTS_BACKEND": "cloud",
        "PSYCHE_TTS_URL": "http://10.0.0.2:5041",
        "PSYCHE_TTS_TOKEN": "real-token-value",
    }
    assert "DASHSCOPE_API_KEY" not in environ


def test_env_file_missing_is_noop(tmp_path):
    environ = {}
    assert load_env_file(tmp_path / "missing.env", environ) == []
    assert environ == {}


def test_check_env_runs_without_secrets(tmp_path):
    env = dict(os.environ)
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"
    for key in ("PSYCHE_TTS_BACKEND", "PSYCHE_TTS_URL", "PSYCHE_TTS_TOKEN"):
        env.pop(key, None)
    result = subprocess.run(
        [sys.executable, "-B", "devpack/check_env.py",
         "--env-file", str(tmp_path / "missing.env")],
        cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace",
        env=env, timeout=30,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert "检查通过" in result.stdout
    assert "PSYCHE_TTS_TOKEN" not in result.stdout


def test_devpack_and_guide_match_voice_source():
    guide = (ROOT / "docs" / "lab-tts-final-guide.md").read_text(encoding="utf-8")
    example = (ROOT / "devpack" / "lab-tts.env.example").read_text(encoding="utf-8")
    lab_py = (ROOT / "voice" / "lab.py").read_text(encoding="utf-8")

    for needle in (
        "Windows", "macOS", "devpack/setup.ps1", "devpack/setup.sh",
        "PSYCHE_TTS_BACKEND", "PSYCHE_TTS_URL", "PSYCHE_TTS_TOKEN",
        "10.156.0.14:5041", "127.0.0.1:18440",
        "B_cat4.wav", "01_cat2.wav", "13_cat2.wav", "happy_s11.wav",
        "VOICE_DURATION_SCALE", "22050", "num_beams=2", "num_beams=3",
    ):
        assert needle in guide, f"guide missing {needle!r}"
    assert "replace-with-token" in example
    assert not re.search(r"sk-[A-Za-z0-9]{8,}", guide + example)
    assert 'VOICES = {"B": "小红", "01": "小卡", "13": "小优", "ao": "小奥", "lin": "小林"}' in lab_py
    assert 'LAUGH_EMO_AUDIO = "happy_s11.wav"' in lab_py
    assert 'VOICE_DURATION_SCALE = {"01": 1.1375}' in lab_py
    assert (ROOT / "devpack" / "setup.ps1").is_file()
    assert (ROOT / "devpack" / "setup.sh").is_file()
    assert (ROOT / "devpack" / "check_env.py").is_file()


def test_env_example_token_config_passes_lab_security_gate(monkeypatch):
    from voice import lab
    example = (ROOT / "devpack" / "lab-tts.env.example").read_text(encoding="utf-8")
    url = next(line.split("=", 1)[1].strip() for line in example.splitlines()
               if line.startswith("PSYCHE_TTS_URL="))
    monkeypatch.setenv("PSYCHE_TTS_URL", url)
    monkeypatch.setenv("PSYCHE_TTS_TOKEN", "test-token")
    assert lab.url() == url.rstrip("/")


def test_check_env_profiles_fail_closed_for_full_and_pass_local_ui(tmp_path):
    base = dict(os.environ)
    base["PYTHONUTF8"] = "1"
    base["PYTHONIOENCODING"] = "utf-8"
    for key in ("PSYCHE_TTS_BACKEND", "PSYCHE_TTS_URL", "PSYCHE_TTS_TOKEN",
                "VOICE_ASR_BACKEND", "LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY",
                "CONVERSATION_ENDPOINT", "CONVERSATION_MODEL", "CONVERSATION_TOKEN",
                "PSYCHE_CREDS"):
        base.pop(key, None)
    common = [sys.executable, "-B", "devpack/check_env.py", "--env-file", str(tmp_path / "missing.env")]
    local = subprocess.run(common + ["--profile", "local-ui"], cwd=ROOT, capture_output=True,
                           text=True, encoding="utf-8", errors="replace", env=base, timeout=30)
    assert local.returncode == 0, local.stdout + local.stderr
    assert "local-ui" in local.stdout
    full = subprocess.run(common + ["--profile", "full"], cwd=ROOT, capture_output=True,
                          text=True, encoding="utf-8", errors="replace", env=base, timeout=30)
    assert full.returncode == 1
    assert "检查未通过" in full.stdout


def test_check_env_full_rejects_plain_http_non_loopback_with_token(tmp_path):
    env = dict(os.environ)
    env.update({
        "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8",
        "PSYCHE_TTS_BACKEND": "lab",
        "PSYCHE_TTS_URL": "http://10.156.0.14:5041",
        "PSYCHE_TTS_TOKEN": "token",
        "VOICE_ASR_BACKEND": "fixture",
    })
    for key in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "CONVERSATION_ENDPOINT",
                "CONVERSATION_MODEL", "CONVERSATION_TOKEN", "PSYCHE_CREDS"):
        env.pop(key, None)
    result = subprocess.run(
        [sys.executable, "-B", "devpack/check_env.py", "--profile", "full",
         "--env-file", str(tmp_path / "missing.env")],
        cwd=ROOT, capture_output=True, text=True, encoding="utf-8", errors="replace",
        env=env, timeout=30,
    )
    assert result.returncode == 1
    assert "HTTPS" in result.stdout and "test-only" in result.stdout


def _clean_check_env(monkeypatch, tmp_path):
    from devpack import check_env
    for key in ("PSYCHE_TTS_BACKEND", "PSYCHE_TTS_URL", "PSYCHE_TTS_TOKEN",
                "DASHSCOPE_API_KEY", "DASHSCOPE_API_HOST", "PSYCHE_TTS_VOICES_STATE",
                "VOICE_ASR_BACKEND", "LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY",
                "CONVERSATION_ENDPOINT", "CONVERSATION_MODEL", "CONVERSATION_TOKEN",
                "PSYCHE_CREDS"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setattr(check_env, "_module_available", lambda name: True)
    state = tmp_path / "voices.json"
    state.write_text('{"p35B": {"voice": "longxiaochun_v2"}}', encoding="utf-8")
    return check_env, state


def test_check_env_full_auto_accepts_cloud_fallback_when_lab_is_offline(
        monkeypatch, tmp_path, capsys):
    check_env, state = _clean_check_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "auto")
    monkeypatch.setenv("PSYCHE_TTS_URL", "http://127.0.0.1:18440")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "fixture-key")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "fixture-host")
    monkeypatch.setenv("PSYCHE_TTS_VOICES_STATE", str(state))
    monkeypatch.setenv("VOICE_ASR_BACKEND", "stub")
    monkeypatch.setenv("LLM_BASE_URL", "https://llm.example.test/v1")
    monkeypatch.setenv("LLM_MODEL", "fixture-model")
    monkeypatch.setattr(check_env, "probe_tts", lambda *a, **k: (_ for _ in ()).throw(
        OSError("lab offline")))

    rc = check_env.main(["--profile", "full", "--env-file", str(tmp_path / "missing.env")])
    out = capsys.readouterr()
    assert rc == 0, out.out + out.err
    assert "回退" in out.out and "cloud" in out.out.lower()
    assert "TTS /health: 连接失败" in out.err


def test_check_env_full_auto_fails_when_lab_offline_and_cloud_unusable(
        monkeypatch, tmp_path, capsys):
    check_env, _state = _clean_check_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "auto")
    monkeypatch.setenv("PSYCHE_TTS_URL", "http://127.0.0.1:18440")
    monkeypatch.setenv("VOICE_ASR_BACKEND", "stub")
    monkeypatch.setenv("LLM_BASE_URL", "https://llm.example.test/v1")
    monkeypatch.setenv("LLM_MODEL", "fixture-model")
    monkeypatch.setattr(check_env, "probe_tts", lambda *a, **k: {
        "ok": False, "loaded": False, "queue": {"worker_alive": False}, "voices": {}})
    rc = check_env.main(["--profile", "full", "--env-file", str(tmp_path / "missing.env")])
    out = capsys.readouterr()
    assert rc == 1
    assert "auto TTS 无可用后端" in out.out


def test_check_env_local_ui_probe_tts_rejects_empty_voices(monkeypatch, tmp_path, capsys):
    check_env, _state = _clean_check_env(monkeypatch, tmp_path)
    monkeypatch.setenv("PSYCHE_TTS_URL", "http://127.0.0.1:18440")
    payload = {"ok": True, "loaded": True, "sample_rate": 22050,
               "queue": {"worker_alive": True, "depth": 0}, "voices": {}}
    monkeypatch.setattr(check_env, "probe_tts", lambda *a, **k: payload)
    rc = check_env.main(["--profile", "local-ui", "--probe-tts",
                         "--env-file", str(tmp_path / "missing.env")])
    out = capsys.readouterr()
    assert rc == 1
    assert "音色清单" in out.err and "检查未通过" in out.out

    payload["voices"] = {"B": {"name": "小红"}}
    rc = check_env.main(["--profile", "local-ui", "--probe-tts",
                         "--env-file", str(tmp_path / "missing.env")])
    out = capsys.readouterr()
    assert rc == 0, out.out + out.err
    assert "检查通过" in out.out
