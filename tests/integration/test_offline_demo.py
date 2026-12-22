import json
import os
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
