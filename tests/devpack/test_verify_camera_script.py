"""Camera verification script fails closed before launching a browser."""
import json
import sys

import pytest

from tools import verify_camera_chrome as verify


def run_main(monkeypatch, tmp_path, ready):
    monkeypatch.setattr(verify, "fetch_server_ready", lambda url: ready)
    output = tmp_path / "camera.json"
    monkeypatch.setattr(sys, "argv", [
        "verify_camera_chrome.py", "--url", "http://127.0.0.1:8422/web/avatar-preview/v4/index.html",
        "--cycles", "1", "--denied-runs", "1", "--real-cycles", "1", "--output", str(output),
    ])
    rc = verify.main()
    return rc, json.loads(output.read_text(encoding="utf-8"))


def test_missing_vision_readiness_fails_and_writes_output(monkeypatch, tmp_path):
    rc, data = run_main(monkeypatch, tmp_path, {
        "build": {"commit": "abc", "frontend_hash": "def"},
        "components": {"vision": {"ready": False, "reason": "missing_local_models"}},
    })
    assert rc == 1
    assert data["passed"] is False
    assert any("vision component is not ready" in item for item in data["failures"])
    assert data["failures"] and data["failures"]


def test_missing_build_identity_fails_and_writes_output(monkeypatch, tmp_path):
    rc, data = run_main(monkeypatch, tmp_path, {
        "build": {}, "components": {"vision": {"ready": True}},
    })
    assert rc == 1
    assert data["passed"] is False
    assert any("build.commit" in item for item in data["failures"])


def test_bad_url_and_empty_selection_are_rejected(monkeypatch, tmp_path):
    monkeypatch.setattr(sys, "argv", [
        "verify_camera_chrome.py", "--url", "http://192.168.1.9:8422/x", "--output", str(tmp_path / "x.json"),
    ])
    with pytest.raises(SystemExit):
        verify.main()
    monkeypatch.setattr(sys, "argv", [
        "verify_camera_chrome.py", "--url", "http://127.0.0.1:8422/x",
        "--skip-fake", "--skip-real", "--output", str(tmp_path / "x.json"),
    ])
    with pytest.raises(SystemExit):
        verify.main()
