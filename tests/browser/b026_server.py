"""B026 real-browser fixture server.

Runs the real Flask app, production v4 page, WebSocket transport and memory
store. Only the dialogue model and TTS are deterministic fixtures. Modes
control the boot contract and readiness responses so the browser hooks in
tests/browser/b026_browser.mjs can exercise U001-U005/U007:

  normal            healthy backend; dialogue readiness false (test double)
  backend_down      /contracts/events.v1.json returns HTTP 503
  bad_version       first events.v1.json request returns version=2
  bad_structure     first events.v1.json request returns missing definitions
  contract_timeout  first events.v1.json request hangs; second is valid
  examples_hang     examples.v1.json hangs forever (live must not request it)
  dialogue_fallback dialogue readiness starts false; later toggled ready
"""
from __future__ import annotations

import json
import math
import os
import shutil
import sys
import tempfile
import threading
import time
from array import array
from pathlib import Path
from threading import Event, Lock, Thread

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from flask import jsonify, request  # noqa: E402
from werkzeug.serving import make_server  # noqa: E402

from app import create_app  # noqa: E402
from app.media import Media  # noqa: E402


def tone(duration_s: float, frequency: float = 220.0) -> bytes:
    count = int(16000 * duration_s)
    samples = array("h", (int(8000 * math.sin(2 * math.pi * frequency * i / 16000))
                          for i in range(count)))
    return samples.tobytes()


class FixtureProvider:
    """Toggleable dialogue double: real answer when ready, provider failure when not."""

    def __init__(self, stats, lock):
        self.stats = stats
        self.lock = lock

    def _ready(self):
        with self.lock:
            return bool(self.stats["dialogue_ready"])

    def verify(self):
        ready = self._ready()
        result = {
            "configured": True, "verified": ready, "ready": ready,
            "mode": "provider", "probed_at": round(time.time(), 3), "error": None,
        }
        if not ready:
            result["error"] = "fixture dialogue unavailable"
            result["reason"] = "provider_probe_failed"
        return result

    def _record(self, context):
        with self.lock:
            self.stats["provider"].append({
                "text": context.get("text"), "at": time.time(),
                "dialogue_ready": bool(self.stats["dialogue_ready"]),
            })

    def generate(self, context):
        self._record(context)
        if not self._ready():
            raise RuntimeError("fixture dialogue unavailable")
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["我能听见你，慢慢说。"], "memory_draft": None}

    def generate_stream(self, context):
        self._record(context)
        if not self._ready():
            raise RuntimeError("fixture dialogue unavailable")
        yield "我能听见你，慢慢说。"

    def review(self, context, candidate):
        return True


def make_synth(stats, lock):
    def synth(text, style, cancelled, speech_rate=1.0, voice=None, extra=""):
        if cancelled():
            return
        with lock:
            stats["synth"].append({"text": text, "style": style})
        pcm = tone(0.12)
        for offset in range(0, len(pcm), 4096):
            if cancelled():
                return
            yield pcm[offset:offset + 4096], 16000
    return synth


def main() -> None:
    raw_mode = sys.argv[1] if len(sys.argv) > 1 else "normal"
    allowed = {"normal", "backend_down", "bad_version", "bad_structure",
               "contract_timeout", "examples_hang", "dialogue_fallback",
               "slow_boot", "slow_connect", "scene_ready"}
    requested = set(part for part in raw_mode.split("+") if part)
    if not requested or not requested <= allowed:
        raise SystemExit("unknown mode: " + raw_mode)
    tmp_root = Path(os.environ.get("PSYCHE_B026_TMP") or tempfile.gettempdir())
    tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="b-", dir=str(tmp_root)))
    release = Event()
    state = {"modes": set(requested)}
    stats = {
        "mode": raw_mode, "provider": [], "synth": [], "requests": [],
        "contract_requests": 0, "examples_requests": 0, "bootstrap_requests": 0,
        "dialogue_ready": "dialogue_fallback" not in state["modes"],
        "started_at": time.time(),
    }
    lock = Lock()
    media = Media(
        synthesize=make_synth(stats, lock),
        voices=({"id": "B", "name": "小红"},), default_voice="B",
        tts_status={"backend": "fixture", "status": "test_only", "test_only": True,
                    "configured": True, "verified": False, "ready": True,
                    "reason": "test_only_backend", "available_voices": ["B"],
                    "probed_at": time.time()},
        asr_status={"backend": None, "status": "unavailable", "configured": False,
                    "verified": False, "ready": False, "reason": "not_configured"},
    )
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "t017-browser-fixture-secret",
        "MEMORY_DB": tmp / "memory.sqlite",
        "AVATAR_ROOT": ROOT,
        "DIALOGUE_PROVIDER": FixtureProvider(stats, lock),
        "MEDIA": media,
        "VISION_ENABLED": False,
    })

    valid_path = ROOT / "contracts" / "events.v1.json"
    valid_bytes = valid_path.read_bytes()
    valid_data = json.loads(valid_bytes)

    @app.before_request
    def before():
        path = request.path
        with lock:
            stats["requests"].append({
                "method": request.method, "path": path, "at": time.time(),
                "accept": request.headers.get("Accept", ""),
            })
        modes = set(state["modes"])
        if path == "/api/session/bootstrap":
            with lock:
                stats["bootstrap_requests"] += 1
                count = stats["bootstrap_requests"]
            if "slow_connect" in modes and count == 1:
                time.sleep(0.6)
        if path == "/contracts/events.v1.json":
            with lock:
                stats["contract_requests"] += 1
                count = stats["contract_requests"]
            if "backend_down" in modes:
                return jsonify({"error": "backend unavailable"}), 503
            if "slow_boot" in modes and count == 1:
                time.sleep(0.4)
            if "bad_version" in modes and count == 1:
                bad = dict(valid_data)
                bad["version"] = 2
                return jsonify(bad), 200
            if "bad_structure" in modes and count == 1:
                return jsonify({"version": 1}), 200
            if "contract_timeout" in modes and count == 1:
                release.wait(timeout=12)
                return valid_bytes, 200, {"Content-Type": "application/json"}
        if path == "/contracts/examples.v1.json":
            with lock:
                stats["examples_requests"] += 1
            if "examples_hang" in modes:
                release.wait(timeout=15)
                return jsonify([]), 200
        return None

    @app.after_request
    def shape_readiness(response):
        if "scene_ready" not in state["modes"]:
            return response
        if request.path not in ("/ready", "/api/session/bootstrap"):
            return response
        try:
            payload = response.get_json(silent=True)
            if not isinstance(payload, dict):
                return response
            status = payload if request.path == "/ready" else payload.get("readiness")
            scene = (status or {}).get("components", {}).get("scene_model")
            if isinstance(scene, dict):
                scene.update({
                    "ready": True, "state": "ready", "configured": True,
                    "verified": True, "reason": None, "missing": [],
                    "mismatched": [], "mode": "places365-local",
                })
                response.set_data(json.dumps(payload, ensure_ascii=False))
                response.mimetype = "application/json"
        except Exception:
            pass
        return response

    @app.get("/__test/stats")
    def test_stats():
        with lock:
            snapshot = json.loads(json.dumps(stats, ensure_ascii=False))
        return jsonify(snapshot)

    @app.get("/__test/set")
    def test_set():
        if "ready" in request.args:
            ready = request.args.get("ready") in ("1", "true", "yes")
            with lock:
                stats["dialogue_ready"] = ready
        if "mode" in request.args:
            new_mode = request.args.get("mode") or "normal"
            new_set = set(part for part in new_mode.split("+") if part)
            if new_set <= allowed:
                state["modes"] = new_set
                with lock:
                    stats["mode"] = new_mode
        if request.args.get("release"):
            release.set()
        with lock:
            snapshot = {"dialogue_ready": stats["dialogue_ready"], "mode": stats["mode"]}
        return jsonify(snapshot)

    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    print("TMP " + str(tmp), flush=True)
    print("PORT " + str(server.server_port), flush=True)
    try:
        while True:
            time.sleep(0.5)
    except KeyboardInterrupt:
        pass
    finally:
        release.set()
        server.shutdown()
        server.server_close()
        app.extensions["psyche_memory"].close()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
