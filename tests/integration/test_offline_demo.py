import json
import os
from pathlib import Path
import sys
from unittest.mock import Mock

import pytest

import app
from tools import run_local_demo as demo


def test_offline_bypasses_credentials_and_media(monkeypatch, tmp_path):
    monkeypatch.delenv("VOICE_ASR_BACKEND", raising=False)
    discover = Mock(side_effect=AssertionError("must not inspect credentials"))
    create = Mock()
    monkeypatch.setattr(demo, "discover_creds", discover)
    monkeypatch.setattr(demo, "choose_port", lambda *args: 8475)
    monkeypatch.setattr(app, "create_app", create)
    monkeypatch.setattr(sys, "argv", ["start-psyche.py", "--offline", "--no-open",
                                      "--preflight", str(tmp_path / "preflight.json")])
    demo.main()
    discover.assert_not_called()
    assert "VOICE_ASR_BACKEND" not in os.environ
    config, = create.call_args.args
    assert config["DIALOGUE_PROVIDER"] is config["VISION_ENABLED"] is False
    assert config["MEDIA"].open_asr is config["MEDIA"].synthesize is None
    create.return_value.run.assert_called_once_with(
        host="127.0.0.1", port=8475, debug=False, use_reloader=False
    )
    preflight = json.loads((tmp_path / "preflight.json").read_text(encoding="utf-8"))
    assert preflight["offline"] is True
    assert preflight["port"] == 8475 and preflight["url"].startswith("http://127.0.0.1:8475")
    assert preflight["workdir"] and preflight["head"] and isinstance(preflight["dirty"], bool)
    assert "required" in preflight and "components" in preflight


def test_offline_rejects_explicit_credentials(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["start-psyche.py", "--offline", "--creds", "example.csv"])
    with pytest.raises(SystemExit) as error:
        demo.main()
    assert error.value.code == 2


def test_configure_does_not_override_explicit_environment(tmp_path, monkeypatch):
    csv = tmp_path / "creds.csv"
    csv.write_text("apiKey,key-from-csv\napiHost,host-from-csv.example\n", encoding="utf-8")
    monkeypatch.setenv("CONVERSATION_MODEL", "explicit-model")
    monkeypatch.setenv("CONVERSATION_REVIEW_MODEL", "explicit-review")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "explicit-key")
    monkeypatch.delenv("CONVERSATION_ENDPOINT", raising=False)
    assert demo.configure(csv) is True
    assert os.environ["CONVERSATION_MODEL"] == "explicit-model"
    assert os.environ["CONVERSATION_REVIEW_MODEL"] == "explicit-review"
    assert os.environ["DASHSCOPE_API_KEY"] == "explicit-key"
    assert os.environ["CONVERSATION_ENDPOINT"].startswith("https://host-from-csv.example/")


def test_choose_port_refuses_occupied_port_instead_of_switching(monkeypatch):
    monkeypatch.setattr(demo, "_port_in_use", lambda host, port: True)
    with pytest.raises(SystemExit) as error:
        demo.choose_port("127.0.0.1", None)
    assert "已被占用" in str(error.value)


def test_non_loopback_plain_http_is_rejected(monkeypatch):
    monkeypatch.setattr(sys, "argv", ["start-psyche.py", "--host", "0.0.0.0", "--no-open"])
    with pytest.raises(SystemExit) as error:
        demo.main()
    assert error.value.code == 2


def test_explicit_creds_overrides_stale_environment_atomically(tmp_path, monkeypatch):
    csv = tmp_path / "explicit.csv"
    csv.write_text("apiKey,explicit-key\napiHost,explicit-host.example\n", encoding="utf-8")
    for key, value in {
        "CONVERSATION_ENDPOINT": "https://stale.example/v1/chat/completions",
        "CONVERSATION_MODEL": "stale-model",
        "CONVERSATION_REVIEW_MODEL": "stale-review",
        "CONVERSATION_TOKEN": "stale-token",
        "DASHSCOPE_API_KEY": "stale-key",
        "DASHSCOPE_API_HOST": "stale-host.example",
        "LLM_BASE_URL": "https://stale-llm.example/v1",
        "LLM_MODEL": "stale-llm",
        "LLM_API_KEY": "stale-llm-key",
    }.items():
        monkeypatch.setenv(key, value)
    assert demo.configure(csv, explicit=True) is True
    assert os.environ["CONVERSATION_ENDPOINT"] == "https://explicit-host.example/compatible-mode/v1/chat/completions"
    assert os.environ["CONVERSATION_MODEL"] == "qwen-plus"
    assert os.environ["CONVERSATION_REVIEW_MODEL"] == "qwen-flash"
    assert os.environ["CONVERSATION_TOKEN"] == "explicit-key"
    assert os.environ["DASHSCOPE_API_KEY"] == "explicit-key"
    assert os.environ["DASHSCOPE_API_HOST"] == "explicit-host.example"
    for name in ("LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY"):
        assert name not in os.environ
    from conversation.provider import ChatProvider
    provider = ChatProvider.from_environment()
    assert provider.endpoint == os.environ["CONVERSATION_ENDPOINT"]
    assert provider.model == "qwen-plus" and provider.token == "explicit-key"


def test_auto_discovered_creds_never_mix_with_complete_env_provider(tmp_path, monkeypatch):
    csv = tmp_path / "auto.csv"
    csv.write_text("apiKey,csv-key\napiHost,csv-host.example\n", encoding="utf-8")
    monkeypatch.setenv("LLM_BASE_URL", "https://env.example/v1")
    monkeypatch.setenv("LLM_MODEL", "env-model")
    monkeypatch.setenv("LLM_API_KEY", "env-key")
    for name in ("CONVERSATION_ENDPOINT", "CONVERSATION_MODEL", "CONVERSATION_TOKEN",
                 "DASHSCOPE_API_KEY", "DASHSCOPE_API_HOST"):
        monkeypatch.delenv(name, raising=False)
    assert demo.configure(csv, explicit=False) is False
    assert os.environ["LLM_BASE_URL"] == "https://env.example/v1"
    assert os.environ["LLM_MODEL"] == "env-model"
    assert os.environ["LLM_API_KEY"] == "env-key"
    assert "DASHSCOPE_API_KEY" not in os.environ
    assert "CONVERSATION_ENDPOINT" not in os.environ


def test_explicit_missing_creds_fails_instead_of_falling_back(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "argv", ["start-psyche.py", "--creds", str(tmp_path / "missing.csv"),
                                      "--no-open", "--preflight", str(tmp_path / "preflight.json")])
    with pytest.raises(SystemExit) as error:
        demo.main()
    assert error.value.code not in (0, None)


def test_ipv6_host_url_and_port_check_are_safe():
    assert demo._site_url("::1", 8421) == "http://[::1]:8421/user"
    assert demo._site_url("127.0.0.1", 8421) == "http://127.0.0.1:8421/user"
    assert isinstance(demo._port_in_use("::1", 9), bool)


def test_default_preflight_path_is_outside_repository(monkeypatch, tmp_path):
    root = Path(demo.ROOT).resolve()
    default = demo.default_preflight_path().resolve()
    assert root not in default.parents and default.parent != root
    assert default.name == "preflight.json"
    assert "preflight.json" in Path(demo.__file__).read_text(encoding="utf-8")


def test_full_profile_refuses_not_ready_application(monkeypatch, tmp_path, capsys):
    class FakeApp:
        extensions = {"psyche_readiness": lambda: {
            "ready": False, "status": "not_ready", "required": ["dialogue", "tts", "asr", "memory"],
            "failures": [{"component": "tts", "reason": "server_unhealthy"}],
            "warnings": [], "components": {}, "build": {"commit": "x", "frontend_hash": "y"},
        }}
        def run(self, **kwargs):
            raise AssertionError("must not run when full profile is not ready")

    monkeypatch.setattr(demo, "discover_creds", lambda *a: None)
    monkeypatch.setattr(demo, "choose_port", lambda *a: 8476)
    monkeypatch.setattr(app, "create_app", lambda *a: FakeApp())
    monkeypatch.setattr(sys, "argv", ["start-psyche.py", "--no-creds", "--no-open",
                                      "--profile", "full", "--preflight", str(tmp_path / "preflight.json")])
    with pytest.raises(SystemExit) as error:
        demo.main()
    assert error.value.code == 1
    out = capsys.readouterr()
    assert "profile=full" in out.out
    assert "tts" in out.err


def test_preflight_preserves_raw_porcelain_status_and_rename_paths(monkeypatch, tmp_path):
    from types import SimpleNamespace
    from tools import run_local_demo as demo

    raw = ' M src/lead.py\nR  old name.txt -> "new name.txt"\n?? temp dir/\n'
    original_git = demo._git
    monkeypatch.setattr(demo, "_git", lambda args, *, strip=True: (
        ("abc123" if strip else "abc123\n") if args[:2] == ["rev-parse", "HEAD"] else raw))
    payload = demo.write_preflight(
        tmp_path / "preflight.json", {"ready": True, "build": {}},
        host="127.0.0.1", port=8421, url="http://127.0.0.1:8421/user",
        offline=False, profile="full",
    )
    assert payload["dirty"] is True
    assert payload["dirty_files"] == [
        ' M src/lead.py', 'R  old name.txt -> "new name.txt"', '?? temp dir/']
    assert payload["head"] == "abc123"
    monkeypatch.setattr(demo, "_git", original_git)

    seen = []
    def fake_run(cmd, **kwargs):
        seen.append(cmd)
        return SimpleNamespace(returncode=0, stdout=" M file.py\n")
    monkeypatch.setattr(demo.subprocess, "run", fake_run)
    assert demo._git(["status", "--porcelain"], strip=False) == " M file.py\n"
    assert demo._git(["rev-parse", "HEAD"]) == "M file.py"
    assert seen[0][:3] == ["git", "status", "--porcelain"]


def test_configure_rejects_invalid_csv_instead_of_env_fallback(tmp_path, monkeypatch):
    csv = tmp_path / "invalid.csv"
    csv.write_text("foo,bar\n", encoding="utf-8")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "env-key")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "env-host.example")
    with pytest.raises(SystemExit):
        demo.configure(csv)
    assert "DASHSCOPE_API_KEY" in os.environ
