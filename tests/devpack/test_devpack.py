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
