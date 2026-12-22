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


def test_identity_mismatch_and_console_errors_are_failure_conditions(monkeypatch, tmp_path):
    # Server build mismatch against expected local identity must fail the run.
    rc, data = run_main(monkeypatch, tmp_path, {
        "build": {"commit": "wrong-commit", "frontend_hash": "wrong-hash"},
        "components": {"vision": {"ready": False}},
    })
    assert rc == 1
    assert data["identityMatched"] is False
    assert any("build identity mismatch" in item for item in data["failures"])
    assert any("vision component is not ready" in item for item in data["failures"])

    # Allowed MediaPipe INFO console line is recorded, unexpected console error still fails.
    import types
    monkeypatch.setattr(verify, "expected_identity", lambda *a, **k: ("good", "hash"))
    monkeypatch.setattr(verify, "fetch_server_ready", lambda url: {
        "build": {"commit": "good", "frontend_hash": "hash"},
        "components": {"vision": {"ready": True}},
    })
    monkeypatch.setattr(verify, "denial_runs", lambda url, runs: [
        {"run": 1, "passed": True, "snapshot": {"state": "denied"}, "exceptions": [],
         "consoleErrors": [{"type": "error", "text": "boom"}]}
    ])
    monkeypatch.setattr(verify, "recovery_run", lambda url: {
        "passed": True, "exceptions": [], "consoleErrors": [
            {"type": "error", "text": "INFO: Created TensorFlow Lite XNNPACK delegate"}]})
    output = tmp_path / "camera-console.json"
    monkeypatch.setattr(sys, "argv", [
        "verify_camera_chrome.py", "--url", "http://127.0.0.1:8422/web/avatar-preview/v4/index.html",
        "--skip-fake", "--skip-real", "--output", str(output),
    ])
    # skip-fake + skip-real is rejected by CLI; use skip-fake only with mocked real run.
    monkeypatch.setattr(verify, "real_device_run", lambda url, cycles: {
        "opened": True, "firstMountPassed": True, "explicitClosePassed": True,
        "finalCloseTrackEnded": "ended", "cyclesPassed": 1, "deviceKind": "physical-label",
        "exceptions": [], "consoleErrors": []})
    monkeypatch.setattr(sys, "argv", [
        "verify_camera_chrome.py", "--url", "http://127.0.0.1:8422/web/avatar-preview/v4/index.html",
        "--skip-fake", "--cycles", "1", "--real-cycles", "1", "--denied-runs", "1",
        "--output", str(output),
    ])
    rc = verify.main()
    data = json.loads(output.read_text(encoding="utf-8"))
    assert rc == 1
    assert data["passed"] is False
    assert any("console errors" in item for item in data["failures"])
    assert data["allowedConsoleErrors"] and data["unallowedConsoleErrors"]
