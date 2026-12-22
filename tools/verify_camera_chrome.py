"""Reproducible Chrome/Chromium CDP check for the v4 camera state machine (P0-1).

Examples:
    python -X utf8 tools/verify_camera_chrome.py --url http://127.0.0.1:8422/web/avatar-preview/v4/index.html?live=1\\&ui=user --cycles 20 --output docs/evidence/camera-p0-1-chrome.json

It records every camera-state transition, video/track readiness, persisted
settings.camera and the vision runtime snapshot. It never prints cookies or tokens.
Requires websocket-client (see requirements-verify.txt). Tracks are captured before
each close and asserted readyState === "ended" afterwards. /ready build metadata is
bound into the evidence. Physical camera success, busy-device, unsupported-device
and same-session reauthorization are recorded honestly as blocked when this
headless environment cannot exercise them.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

import websocket

ROOT = Path(__file__).resolve().parents[1]
ALLOWED_CONSOLE_ERROR_PREFIXES = (
    "INFO: Created TensorFlow Lite XNNPACK delegate",
)


def expected_identity(commit_override=None, hash_override=None):
    head = (commit_override or "").strip()
    if not head:
        try:
            result = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT,
                                    capture_output=True, text=True, timeout=3, check=False)
            head = result.stdout.strip() if result.returncode == 0 else ""
        except Exception:
            head = ""
    frontend_hash = (hash_override or "").strip()
    if not frontend_hash:
        try:
            if str(ROOT) not in sys.path:
                sys.path.insert(0, str(ROOT))
            from app import build_info
            frontend_hash = build_info(head).get("frontend_hash", "")
        except Exception:
            frontend_hash = ""
    return head, frontend_hash

CHROME_CANDIDATES = [
    os.environ.get("PSYCHE_BROWSER", ""),
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
]


def find_browser() -> str:
    for candidate in CHROME_CANDIDATES:
        if candidate and Path(candidate).is_file():
            return candidate
    raise RuntimeError("Chrome/Edge not found; set PSYCHE_BROWSER")


class Browser:
    def __init__(self, *, fake_media: bool = True, width: int = 1600, height: int = 900,
                 disable_gpu: bool = False):
        self.browser = find_browser()
        self.fake_media = fake_media
        # Keep browser profiles outside any checkout: tempfile.gettempdir()
        # can fall back to cwd in restricted environments and dirty the tree.
        temp_root = Path(os.environ.get("PSYCHE_BROWSER_TMP")
                         or (Path.home() / ".psyche" / "browser-profiles"))
        temp_root.mkdir(parents=True, exist_ok=True)
        self.profile = tempfile.mkdtemp(prefix="psyche-camera-", dir=str(temp_root))
        self.console: list[dict] = []
        self.exceptions: list[str] = []
        self.ws = None
        self.child = None
        args = [
            self.browser, "--headless=new", "--no-sandbox",
            "--no-first-run", "--no-default-browser-check", "--disable-extensions",
            "--disable-background-networking", "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding", "--autoplay-policy=no-user-gesture-required",
            "--remote-debugging-port=0", "--remote-allow-origins=*",
            f"--user-data-dir={self.profile}", f"--window-size={width},{height}",
            "about:blank",
        ]
        if disable_gpu:
            args.insert(1, "--disable-gpu")
        if fake_media:
            args.insert(1, "--use-fake-device-for-media-stream")
        # Permissions are granted/denied explicitly over CDP (no fake-ui flag),
        # so denial and same-session re-authorization are real permission changes.
        self.child = subprocess.Popen(args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            port = self._wait_port()
            targets = self._http_json(f"http://127.0.0.1:{port}/json/list")
            page = next(t for t in targets if t.get("type") == "page")
            self.ws = websocket.create_connection(
                page["webSocketDebuggerUrl"], timeout=20, suppress_origin=True,
                http_no_proxy=["127.0.0.1", "localhost"],
            )
            self.next_id = 0
            self.call("Page.enable")
            self.call("Runtime.enable")
            self.call("Page.addScriptToEvaluateOnNewDocument", {"source": """(() => {
                window.__cameraEvents = [];
                const original = EventTarget.prototype.dispatchEvent;
                EventTarget.prototype.dispatchEvent = function (event) {
                    if (event && event.type === "camera-state") {
                        window.__cameraEvents.push({ state: event.detail?.state || "", message: event.detail?.message || "", at: Date.now() });
                    }
                    return original.call(this, event);
                };
            })()"""})
        except Exception:
            self.close()
            raise

    def _wait_port(self) -> str:
        port_file = Path(self.profile) / "DevToolsActivePort"
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            if self.child.poll() is not None:
                raise RuntimeError("browser exited early")
            if port_file.is_file():
                lines = port_file.read_text(encoding="utf-8").strip().splitlines()
                if lines:
                    return lines[0]
            time.sleep(0.05)
        raise RuntimeError("timed out waiting for DevTools port")

    @staticmethod
    def _http_json(url: str):
        with urllib.request.urlopen(url, timeout=5) as response:
            return json.loads(response.read().decode("utf-8"))

    def call(self, method: str, params: dict | None = None, *, timeout: float = 30):
        self.next_id += 1
        request_id = self.next_id
        self.ws.settimeout(timeout)
        self.ws.send(json.dumps({"id": request_id, "method": method, "params": params or {}}))
        while True:
            packet = json.loads(self.ws.recv())
            if packet.get("id") == request_id:
                if "error" in packet:
                    raise RuntimeError(f"{method}: {packet['error']}")
                return packet.get("result", {})
            self._handle_event(packet)

    def _handle_event(self, packet: dict) -> None:
        method = packet.get("method")
        params = packet.get("params", {})
        if method == "Runtime.consoleAPICalled":
            self.console.append({
                "type": params.get("type"),
                "text": " ".join(str(a.get("value", a.get("description", ""))) for a in params.get("args", [])),
            })
        elif method == "Runtime.exceptionThrown":
            details = params.get("exceptionDetails", {})
            self.exceptions.append(details.get("exception", {}).get("description") or details.get("text") or "exception")

    def set_permission(self, origin: str, setting: str) -> None:
        """Set camera permission for the origin in this browser session (no restart)."""
        if setting not in {"granted", "denied", "prompt"}:
            raise ValueError("unsupported permission setting")
        self.call("Browser.setPermission", {
            "permission": {"name": "camera"},
            "setting": setting,
            "origin": origin.rstrip("/"),
        })
        self.pump(0.15)

    def pump(self, seconds: float = 0.1) -> None:
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            self.ws.settimeout(max(0.01, end - time.monotonic()))
            try:
                raw = self.ws.recv()
            except Exception:
                break
            self._handle_event(json.loads(raw))

    def eval(self, expression: str, *, timeout: float = 30):
        result = self.call("Runtime.evaluate", {
            "expression": expression, "returnByValue": True, "awaitPromise": True, "userGesture": True,
        }, timeout=timeout)
        if result.get("exceptionDetails"):
            details = result["exceptionDetails"]
            raise RuntimeError(details.get("exception", {}).get("description") or details.get("text") or "JS error")
        return result.get("result", {}).get("value")

    def wait_for(self, expression: str, *, timeout: float = 20, interval: float = 0.1):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            try:
                value = self.eval(expression)
                if value:
                    return value
            except Exception as error:
                last = error
            self.pump(interval)
        raise RuntimeError(f"wait_for timeout: {expression} ({last})")

    def navigate(self, url: str, wait: float = 2.0) -> None:
        self.call("Page.navigate", {"url": url})
        self.pump(wait)

    def click(self, selector: str) -> None:
        point = self.eval(f"""(() => {{
            const el = document.querySelector({json.dumps(selector)});
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return {{ x: r.left + r.width / 2, y: r.top + r.height / 2 }};
        }})()""")
        if not point:
            raise RuntimeError("missing selector " + selector)
        self.call("Input.dispatchMouseEvent", {"type": "mousePressed", "x": point["x"], "y": point["y"], "button": "left", "clickCount": 1})
        self.call("Input.dispatchMouseEvent", {"type": "mouseReleased", "x": point["x"], "y": point["y"], "button": "left", "clickCount": 1})

    def close(self) -> None:
        try:
            if self.ws:
                self.call("Browser.close", timeout=3)
        except Exception:
            pass
        try:
            if self.ws:
                self.ws.close()
        except Exception:
            pass
        try:
            if self.child:
                self.child.wait(timeout=4)
        except Exception:
            if self.child:
                self.child.kill()
        shutil.rmtree(self.profile, ignore_errors=True)


SNAPSHOT_JS = """(() => {
  const video = document.querySelector('#observation-video');
  const track = video?.srcObject?.getVideoTracks?.()[0] || null;
  const tel = window.__psycheTelemetry?.snapshot?.() || {};
  const vision = tel.vision || {};
  const settings = (() => { try { return JSON.parse(localStorage.getItem('psyche.live.settings.v1') || '{}'); } catch (e) { return {}; } })();
  return {
    at: Date.now(),
    state: vision.cameraState || 'off',
    message: vision.cameraMessage || '',
    label: document.querySelector('#v4-cam-label')?.textContent || '',
    checked: Boolean(document.querySelector('#camera')?.checked),
    trackReadyState: track ? track.readyState : null,
    trackLabel: track ? (track.label || '') : null,
    trackKind: track ? (/fake/i.test(track.label || '') ? 'fake-device' : 'physical-label') : null,
    videoReadyState: video ? video.readyState : null,
    videoWidth: video ? video.videoWidth : 0,
    srcActive: Boolean(video && video.srcObject),
    settingsCamera: settings.camera === true,
    vision: {
      fps: vision.fps ?? null, processed: vision.processed ?? null,
      useWorker: vision.useWorker ?? null, delegate: vision.delegate ?? null,
      errors: vision.errors ?? null, calibrated: vision.calibrated ?? false,
      lastError: vision.lastError || '',
    },
    events: (window.__cameraEvents || []).slice(-8),
    consoleText: document.querySelector('#toast-title')?.textContent ? document.querySelector('#toast-title').textContent + ' / ' + (document.querySelector('#toast-text')?.textContent || '') : '',
  };
})()"""


def snapshot(browser: Browser) -> dict:
    return browser.eval(SNAPSHOT_JS)


def wait_state(browser: Browser, states: set[str], timeout: float = 20) -> dict:
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        last = snapshot(browser)
        if last["state"] in states:
            return last
        browser.pump(0.1)
    raise RuntimeError(f"camera state {last and last['state']} not in {states}: {last}")


def close_scenery(browser: Browser) -> None:
    browser.eval("""(() => {
        const button = [...document.querySelectorAll('#scenery-choice button')]
          .find((item) => item.textContent.includes('使用原来的房间'));
        if (button) button.click();
        return Boolean(button);
    })()""")
    browser.pump(0.2)


def wait_online(browser: Browser, timeout: float = 20) -> None:
    browser.wait_for("document.querySelector('#brand-status')?.textContent.includes('会话已连接')", timeout=timeout)


def prepare_camera_true(browser: Browser, origin: str, target_url: str) -> None:
    browser.navigate(origin.rstrip("/") + "/health", wait=0.5)
    browser.eval("""(() => {
        const current = (() => { try { return JSON.parse(localStorage.getItem('psyche.live.settings.v1') || '{}'); } catch (e) { return {}; } })();
        localStorage.setItem('psyche.live.settings.v1', JSON.stringify({ ...current, camera: true }));
        return true;
    })()""")
    browser.navigate(target_url, wait=3.0)
    close_scenery(browser)
    wait_online(browser)


def capture_track(browser: Browser) -> None:
    browser.eval("""(() => {
        window.__oldTrack = document.querySelector('#observation-video')?.srcObject?.getVideoTracks?.()[0] || null;
        return window.__oldTrack ? window.__oldTrack.readyState : null;
    })()""")


def old_track_ended(browser: Browser):
    return browser.eval("window.__oldTrack ? window.__oldTrack.readyState : null")


def fetch_server_ready(url: str) -> dict:
    parsed = urllib.parse.urlsplit(url)
    origin = f"{parsed.scheme}://{parsed.netloc}"
    try:
        with urllib.request.urlopen(origin + "/ready", timeout=5) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        try:
            return json.loads(error.read().decode("utf-8"))
        except Exception:
            return {"error": f"HTTP {error.code}"}
    except Exception as error:
        return {"error": type(error).__name__}


def success_cycles(base: Browser, cycles: int) -> dict:
    target = base.eval("location.href")
    origin = base.eval("location.origin")
    prepare_camera_true(base, origin, target)
    base.set_permission(origin, "granted")
    # P1-04: persisted camera=true must NOT silently re-open camera on reload.
    first_mount = wait_state(base, {"off", "on", "denied", "no-device", "unsupported",
                                    "insecure-context", "disconnected", "error"}, timeout=25)
    result = {
        "scenario": "P1-04 saved camera=true must not silently restore on fresh load",
        "firstMount": first_mount,
        "firstMountPassed": first_mount["state"] == "off" and not first_mount["checked"]
            and not first_mount["settingsCamera"],
        "cycles": [],
    }
    # Explicit visible click opens the fake device.
    opened_at = time.monotonic()
    base.click("#v4-cam")
    opened = wait_state(base, {"on", "denied", "no-device", "unsupported", "error"}, timeout=25)
    result["explicitOpenMs"] = round((time.monotonic() - opened_at) * 1000)
    result["explicitOpen"] = opened
    result["explicitOpenPassed"] = opened["state"] == "on" and opened["trackReadyState"] == "live" \
        and opened["videoReadyState"] >= 2 and opened["srcActive"] and opened["settingsCamera"] \
        and opened.get("trackKind") == "fake-device"
    if opened["state"] == "on":
        capture_track(base)
        base.click("#v4-cam")
        off = wait_state(base, {"off"}, timeout=12)
        result["explicitClose"] = off
        result["explicitCloseTrackEnded"] = old_track_ended(base)
        result["explicitClosePassed"] = off["state"] == "off" and not off["settingsCamera"] \
            and result["explicitCloseTrackEnded"] == "ended"

    # 20 open/close cycles with the fake video device; each close asserts the
    # exact old track is readyState === "ended".
    for index in range(cycles):
        record = {"cycle": index + 1}
        if snapshot(base)["state"] == "on":
            capture_track(base)
            base.click("#v4-cam")
            off = wait_state(base, {"off"}, timeout=12)
            record["off"] = off
            record["offTrackEnded"] = old_track_ended(base)
            record["offPassed"] = off["state"] == "off" and record["offTrackEnded"] == "ended" \
                and not off["settingsCamera"]
        opened_at = time.monotonic()
        base.click("#v4-cam")
        on = wait_state(base, {"on", "denied", "no-device", "unsupported", "error"}, timeout=25)
        record["on"] = on
        record["openMs"] = round((time.monotonic() - opened_at) * 1000)
        record["passed"] = on["state"] == "on" and on["trackReadyState"] == "live" \
            and on["videoReadyState"] >= 2 and on["srcActive"] and on["settingsCamera"] \
            and on.get("trackKind") == "fake-device" and record.get("offPassed", True)
        result["cycles"].append(record)
        if not record["passed"]:
            break
    # Leave the last cycle closed and assert its track ended too.
    if snapshot(base)["state"] == "on":
        capture_track(base)
        base.click("#v4-cam")
        final_off = wait_state(base, {"off"}, timeout=12)
        result["finalClose"] = final_off
        result["finalCloseTrackEnded"] = old_track_ended(base)
    result["cyclesPassed"] = sum(1 for item in result["cycles"] if item["passed"])
    result["cyclesRequested"] = cycles
    return result


def denial_runs(target_url: str, runs: int) -> list[dict]:
    results = []
    for index in range(runs):
        browser = Browser(fake_media=True)
        try:
            browser.navigate(target_url, wait=3.0)
            close_scenery(browser)
            wait_online(browser)
            origin = browser.eval("location.origin")
            browser.set_permission(origin, "denied")
            browser.click("#v4-cam")
            denied = wait_state(browser, {"denied", "no-device", "unsupported", "error"}, timeout=20)
            results.append({
                "run": index + 1,
                "snapshot": denied,
                "passed": denied["state"] == "denied" and not denied["checked"] and not denied["settingsCamera"],
                "exceptions": list(browser.exceptions)[:5],
                "consoleErrors": [item for item in browser.console if item.get("type") == "error"][:10],
            })
        except Exception as error:
            results.append({"run": index + 1, "passed": False, "error": str(error)})
        finally:
            browser.close()
    return results


def recovery_run(target_url: str) -> dict:
    """Deny then grant camera permission in the SAME browser session and retry."""
    browser = Browser(fake_media=True)
    try:
        browser.navigate(target_url, wait=3.0)
        close_scenery(browser)
        wait_online(browser)
        origin = browser.eval("location.origin")
        browser.set_permission(origin, "denied")
        browser.click("#v4-cam")
        denied = wait_state(browser, {"denied", "no-device", "unsupported", "error"}, timeout=20)
        browser.set_permission(origin, "granted")
        browser.click("#v4-cam")
        on = wait_state(browser, {"on", "denied", "no-device", "unsupported", "insecure-context", "error"}, timeout=25)
        return {
            "sameSession": True,
            "denied": denied,
            "granted": on,
            "snapshot": on,
            "exceptions": list(browser.exceptions)[:10],
            "consoleErrors": [item for item in browser.console if item.get("type") == "error"][:10],
            "passed": denied["state"] == "denied" and not denied["checked"] and not denied["settingsCamera"]
                and on["state"] == "on" and on["trackReadyState"] == "live"
                and on["videoReadyState"] >= 2 and on["srcActive"] and on["settingsCamera"],
        }
    finally:
        browser.close()


def real_device_run(target_url: str, cycles: int) -> dict:
    """Saved camera=true must not auto-open; explicit open + close asserts old track ended."""
    browser = Browser(fake_media=False)
    try:
        version = browser.call("Browser.getVersion")
        browser.navigate(target_url, wait=3.0)
        close_scenery(browser)
        wait_online(browser)
        origin = browser.eval("location.origin")
        browser.set_permission(origin, "granted")
        prepare_camera_true(browser, origin, target_url)
        reset_state = wait_state(browser, {"off", "on", "denied", "no-device", "unsupported",
                                           "insecure-context", "disconnected", "error"}, timeout=25)
        out = {
            "browser": version.get("product"),
            "deviceKind": "physical-or-auto-label",
            "firstMount": reset_state,
            "firstMountPassed": reset_state["state"] == "off" and not reset_state["checked"]
                and not reset_state["settingsCamera"],
            "opened": False,
            "cycles": [],
        }
        browser.click("#v4-cam")
        opened = wait_state(browser, {"on", "denied", "no-device", "unsupported", "error"}, timeout=25)
        out["explicitOpen"] = opened
        out["opened"] = opened["state"] == "on"
        out["deviceKind"] = opened.get("trackKind") or "unknown"
        if out["opened"] and out["deviceKind"] == "fake-device":
            out["opened"] = False
            out["status"] = "unexpected-fake-device-in-physical-run"
            return out
        if not out["opened"]:
            out["status"] = "unavailable-" + opened["state"]
            return out
        capture_track(browser)
        browser.click("#v4-cam")
        closed = wait_state(browser, {"off"}, timeout=12)
        out["explicitClose"] = closed
        out["explicitCloseTrackEnded"] = old_track_ended(browser)
        out["explicitClosePassed"] = closed["state"] == "off" and out["explicitCloseTrackEnded"] == "ended"
        for index in range(cycles):
            record = {"cycle": index + 1}
            if snapshot(browser)["state"] == "on":
                capture_track(browser)
                browser.click("#v4-cam")
                off = wait_state(browser, {"off"}, timeout=12)
                record["off"] = off
                record["offTrackEnded"] = old_track_ended(browser)
                record["offPassed"] = off["state"] == "off" and record["offTrackEnded"] == "ended"
            opened_at = time.monotonic()
            browser.click("#v4-cam")
            on = wait_state(browser, {"on", "denied", "no-device", "unsupported", "error"}, timeout=25)
            record["on"] = on
            record["openMs"] = round((time.monotonic() - opened_at) * 1000)
            record["passed"] = on["state"] == "on" and on["trackReadyState"] == "live" \
                and on["videoReadyState"] >= 2 and on["srcActive"] and on["settingsCamera"] \
                and on.get("trackKind") == "physical-label" and record.get("offPassed", True)
            out["cycles"].append(record)
            if not record["passed"]:
                break
        if snapshot(browser)["state"] == "on":
            capture_track(browser)
            browser.click("#v4-cam")
            final_off = wait_state(browser, {"off"}, timeout=12)
            out["finalClose"] = final_off
            out["finalCloseTrackEnded"] = old_track_ended(browser)
        out["cyclesPassed"] = sum(1 for item in out["cycles"] if item["passed"])
        out["cyclesRequested"] = cycles
        out["exceptions"] = list(browser.exceptions)[:10]
        out["consoleErrors"] = [item for item in browser.console if item.get("type") == "error"][:10]
        return out
    finally:
        browser.close()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--cycles", type=int, default=20)
    parser.add_argument("--denied-runs", type=int, default=5)
    parser.add_argument("--real-cycles", type=int, default=20)
    parser.add_argument("--skip-fake", action="store_true")
    parser.add_argument("--skip-real", action="store_true")
    parser.add_argument("--expect-commit", default=None,
                        help="Expected server commit SHA (default: local git HEAD)")
    parser.add_argument("--expect-frontend-hash", default=None,
                        help="Expected normalized frontend hash (default: app.build_info)")
    parser.add_argument("--allow-dirty", action="store_true",
                        help="Allow evidence from a dirty checkout (not for authoritative evidence)")
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    if args.cycles <= 0 or args.real_cycles <= 0 or args.denied_runs <= 0:
        raise SystemExit("cycle/denied counts must be positive")
    if args.skip_fake and args.skip_real:
        raise SystemExit("at least one of fake/real device scenarios must run")
    parsed = urllib.parse.urlsplit(args.url)
    if parsed.scheme not in {"http", "https"} or parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise SystemExit("Use a loopback URL only (127.0.0.1 / localhost / ::1)")
    if parsed.username or parsed.password:
        raise SystemExit("Do not embed credentials in the URL")
    server_ready = fetch_server_ready(args.url)
    server_build = server_ready.get("build") if isinstance(server_ready, dict) else None
    expected_commit, expected_hash = expected_identity(args.expect_commit, args.expect_frontend_hash)
    build_ok = bool(isinstance(server_build, dict) and server_build.get("commit")
                    and server_build.get("frontend_hash"))
    identity_ok = bool(build_ok and expected_commit and expected_hash
                       and server_build.get("commit") == expected_commit
                       and server_build.get("frontend_hash") == expected_hash)
    components = (server_ready.get("components") if isinstance(server_ready, dict) else {}) or {}
    vision_ready = bool((components.get("vision") or {}).get("ready") is True)
    try:
        dirty_result = subprocess.run(["git", "status", "--porcelain"], cwd=ROOT,
                                      capture_output=True, text=True, timeout=3, check=False)
        dirty_files = [line for line in dirty_result.stdout.splitlines() if line.strip()]
    except Exception:
        dirty_files = ["<git status unavailable>"]
    clean_checkout = not dirty_files
    output = {"date": datetime.now(timezone.utc).isoformat(), "os": platform.platform(),
              "python": sys.version.split()[0], "url": args.url,
              "serverReady": server_ready,
              "serverBuild": server_build,
              "expected_commit": expected_commit,
              "expected_frontend_hash": expected_hash,
              "identityMatched": identity_ok,
              "clean_checkout": clean_checkout,
              "dirty_files": dirty_files,
              "cyclesFakeDevice": args.cycles, "cyclesRealDevice": args.real_cycles,
              "deniedRunsRequested": args.denied_runs,
              "sameSessionReauthorization": {
                  "method": "CDP Browser.setPermission denied -> granted in same browser session",
              },
              "realDevicePermissionMode": "CDP Browser.setPermission (no --use-fake-ui-for-media-stream)",
              "failures": [],
              "errors": []}
    if not build_ok:
        output["failures"].append("server /ready build.commit/frontend_hash missing or invalid")
    if not identity_ok:
        output["failures"].append(
            "server build identity mismatch: expected %s/%s, got %s/%s" % (
                expected_commit or "?", expected_hash or "?",
                (server_build or {}).get("commit"), (server_build or {}).get("frontend_hash")))
    if not vision_ready:
        output["failures"].append("server /ready vision component is not ready (local models missing?)")
    if dirty_files and not args.allow_dirty:
        output["failures"].append("local checkout is dirty; collect authoritative evidence from a clean clone")
    passed_parts: list[bool] = [bool(build_ok and identity_ok
                                     and (clean_checkout or args.allow_dirty))]
    if build_ok and identity_ok and vision_ready:
        if not args.skip_fake:
            try:
                browser = Browser(fake_media=True)
                try:
                    version = browser.call("Browser.getVersion")
                    output["browser"] = version.get("product")
                    output["userAgent"] = version.get("userAgent")
                    browser.navigate(args.url, wait=3.0)
                    close_scenery(browser)
                    wait_online(browser)
                    output["initial"] = snapshot(browser)
                    output["successFakeDevice"] = success_cycles(browser, args.cycles)
                    output["successFakeDevice"]["consoleErrors"] = [
                        item for item in browser.console if item.get("type") == "error"][:20]
                    output["successFakeDevice"]["exceptions"] = list(browser.exceptions)[:20]
                finally:
                    browser.close()
            except Exception as error:
                output["successFakeDevice"] = {"error": f"{type(error).__name__}: {error}"}
                output["errors"].append("successFakeDevice: " + output["successFakeDevice"]["error"])
            fake = output.get("successFakeDevice") or {}
            passed_parts.extend([
                bool(fake.get("firstMountPassed")),
                bool(fake.get("explicitOpenPassed")),
                bool(fake.get("explicitClosePassed")),
                fake.get("cyclesPassed") == args.cycles,
                fake.get("finalCloseTrackEnded") == "ended",
            ])
            if not all(passed_parts[-5:]):
                output["failures"].append("fake-device success scenario failed")
        try:
            output["deniedRuns"] = denial_runs(args.url, args.denied_runs)
        except Exception as error:
            output["deniedRuns"] = [{"passed": False, "error": f"{type(error).__name__}: {error}"}]
            output["errors"].append("deniedRuns: " + output["deniedRuns"][0]["error"])
        output["deniedPassed"] = sum(1 for item in output["deniedRuns"] if item.get("passed"))
        denied_ok = output["deniedPassed"] == args.denied_runs
        passed_parts.append(denied_ok)
        if not denied_ok:
            output["failures"].append("permission-denied scenario failed")
        try:
            output["recovery"] = recovery_run(args.url)
        except Exception as error:
            output["recovery"] = {"passed": False, "error": f"{type(error).__name__}: {error}"}
            output["errors"].append("recovery: " + output["recovery"]["error"])
        passed_parts.append(bool(output["recovery"].get("passed")))
        if not output["recovery"].get("passed"):
            output["failures"].append("same-session re-authorization failed")
        if not args.skip_real:
            try:
                output["successRealDevice"] = real_device_run(args.url, args.real_cycles)
            except Exception as error:
                output["successRealDevice"] = {"opened": False, "error": f"{type(error).__name__}: {error}"}
                output["errors"].append("successRealDevice: " + output["successRealDevice"]["error"])
            real = output["successRealDevice"]
            real_ok = (real.get("opened") is True and real.get("firstMountPassed") is True
                       and real.get("explicitClosePassed") is True
                       and real.get("finalCloseTrackEnded") == "ended"
                       and real.get("cyclesPassed") == args.real_cycles
                       and real.get("deviceKind") != "fake-device")
            passed_parts.append(real_ok)
            if not real_ok:
                output["failures"].append("physical camera scenario failed or unavailable")
            output["noDevice"] = {
                "status": "OBSERVED" if (real.get("explicitOpen") or {}).get("state") == "no-device" else "BLOCKED-ON-THIS-HOST",
                "reason": "No-device path is covered by camera-state.test.mjs when a physical camera is present.",
            }
        else:
            output["successRealDevice"] = {"skipped": True}
            output["failures"].append("physical camera scenario was explicitly skipped")
    # Fail closed on every unexpected browser exception or console error.
    runtime_exceptions = []
    raw_console_errors = []
    if not args.skip_fake:
        fake = output.get("successFakeDevice") or {}
        runtime_exceptions.extend(fake.get("exceptions") or [])
        raw_console_errors.extend(fake.get("consoleErrors") or [])
    for run in output.get("deniedRuns") or []:
        runtime_exceptions.extend(run.get("exceptions") or [])
        raw_console_errors.extend(run.get("consoleErrors") or [])
    runtime_exceptions.extend((output.get("recovery") or {}).get("exceptions") or [])
    raw_console_errors.extend((output.get("recovery") or {}).get("consoleErrors") or [])
    real = output.get("successRealDevice") or {}
    runtime_exceptions.extend(real.get("exceptions") or [])
    raw_console_errors.extend(real.get("consoleErrors") or [])
    allowed_console = [item for item in raw_console_errors
                       if str(item.get("text", "")).startswith(ALLOWED_CONSOLE_ERROR_PREFIXES)]
    unallowed_console = [item for item in raw_console_errors if item not in allowed_console]
    output["runtimeExceptions"] = runtime_exceptions
    output["consoleErrors"] = raw_console_errors
    output["allowedConsoleErrors"] = allowed_console
    output["unallowedConsoleErrors"] = unallowed_console
    if runtime_exceptions:
        output["failures"].append(f"unexpected browser exceptions: {len(runtime_exceptions)}")
    if unallowed_console:
        output["failures"].append(f"unexpected console errors: {len(unallowed_console)}")
    passed_parts.append(not runtime_exceptions and not unallowed_console)
    output["noDevice"] = output.get("noDevice", {
        "status": "BLOCKED-ON-THIS-HOST",
        "reason": "A real host camera is available; NotFoundError path is covered by automated unit tests.",
    })
    output["busyDevice"] = {
        "status": "BLOCKED-NO-SECOND-PROCESS-LOCK",
        "reason": "NotReadableError path is covered by automated unit tests (camera-state.test.mjs).",
    }
    output["unsupportedDevice"] = {
        "status": "BLOCKED-NO-UNSUPPORTED-ENVIRONMENT",
        "reason": "NotSupportedError / missing mediaDevices path is covered by automated unit tests.",
    }
    Path(args.output).parent.mkdir(parents=True, exist_ok=True)
    passed = bool(passed_parts) and all(passed_parts) and not output["failures"]
    output["passed"] = passed
    Path(args.output).write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
    summary = {
        "passed": passed,
        "fakeCycles": (output.get("successFakeDevice") or {}).get("cyclesPassed"),
        "realCycles": (output.get("successRealDevice") or {}).get("cyclesPassed"),
        "denied": f"{output.get('deniedPassed', 0)}/{args.denied_runs}",
        "recovery": (output.get("recovery") or {}).get("passed"),
        "failures": output["failures"],
        "output": args.output,
    }
    print(json.dumps(summary, ensure_ascii=False))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
