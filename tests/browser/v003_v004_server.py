"""V003/V004 real-browser fixture server.

Production Flask app + production v4 page + real WebSocket transport. Only the
dialogue model/TTS are deterministic fixtures. The local vision package is
simulated: HEAD succeeds for every manifest file while GET fails (V004), or the
classic Worker script itself GET-fails after Worker creation (V003 native error).
All vision resources are same-origin; any external attempt is visible to CDP.
"""
from __future__ import annotations

import json
import math
import os
import shutil
import sys
import tempfile
import time
from array import array
from pathlib import Path
from threading import Lock

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from flask import Response, jsonify, request  # noqa: E402
from werkzeug.serving import make_server  # noqa: E402

import app as app_module  # noqa: E402
from app import create_app  # noqa: E402
from app.media import Media  # noqa: E402
from tools.model_hashes import VISION_MODEL_HASHES  # noqa: E402

REQUIRED_VISION_FILES = sorted(VISION_MODEL_HASHES)
RATE = 16000
REPLY = "我在听。"
PCM = array("h", (int(8000 * math.sin(2 * math.pi * 220 * i / RATE)) for i in range(int(RATE * 0.2)))).tobytes()


def make_synth(stats, lock):
    def synth(text, style, cancelled, speech_rate=1.0, voice=None, extra=""):
        if cancelled():
            return
        with lock:
            stats["synth"].append({"text": text, "style": style, "speech_rate": speech_rate})
        for offset in range(0, len(PCM), 4096):
            if cancelled():
                return
            yield PCM[offset:offset + 4096], RATE
    return synth


class FixtureProvider:
    def __init__(self, stats, lock):
        self.stats = stats
        self.lock = lock

    def generate(self, context):
        with self.lock:
            self.stats["provider"].append({"text": context.get("text")})
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [REPLY], "memory_draft": None}

    def generate_stream(self, context):
        with self.lock:
            self.stats["provider"].append({"text": context.get("text")})
        yield REPLY

    def review(self, context, candidate):
        return True


def main() -> None:
    mode = sys.argv[1] if len(sys.argv) > 1 else "v004"
    if mode not in ("v003", "v004"):
        raise SystemExit("unknown mode")
    tmp_root = Path(os.environ.get("PSYCHE_B008_TMP") or tempfile.gettempdir())
    tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=f"psyche-{mode}-", dir=str(tmp_root)))
    fake_models = tmp / "models"
    for name in REQUIRED_VISION_FILES:
        target = fake_models / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"x")
    stats = {"mode": mode, "provider": [], "synth": [], "vision_requests": []}
    lock = Lock()
    media = Media(
        synthesize=make_synth(stats, lock),
        voices=({"id": "B", "name": "小红"},),
        default_voice="B",
        tts_status={"backend": "fixture", "status": "test_only", "test_only": True,
                    "configured": True, "verified": False, "ready": True,
                    "reason": "test_only_backend", "available_voices": ["B"],
                    "probed_at": time.time()},
        asr_status={"backend": None, "status": "unavailable", "configured": False,
                    "verified": False, "ready": False, "reason": "not_configured"},
    )
    # Test fixture only: readiness needs real files; expected=None bypasses hash
    # comparison for temporary dummy files. Product hash manifest is untouched.
    original_hashes = dict(app_module.VISION_MODEL_HASHES)
    app_module.VISION_MODEL_HASHES = {name: None for name in REQUIRED_VISION_FILES}
    try:
        app = create_app({
            "TESTING": True,
            "SECRET_KEY": "t017-browser-fixture-secret",
            "MEMORY_DB": tmp / "memory.sqlite",
            "AVATAR_ROOT": ROOT,
            "DIALOGUE_PROVIDER": FixtureProvider(stats, lock),
            "MEDIA": media,
            "VISION_ENABLED": True,
            "VISION_MODEL_ROOT": str(fake_models),
        })

        @app.before_request
        def record_vision_request():
            path = request.path
            if path.startswith("/vision/"):
                with lock:
                    stats["vision_requests"].append({"method": request.method, "path": path})
            if path.startswith("/vision/runtime/models/"):
                if request.method == "HEAD":
                    return Response(status=200, headers={"Content-Length": "1",
                                                         "Content-Type": "application/octet-stream"})
                return Response("local vision asset GET failed (fixture)\n",
                                status=404, mimetype="text/plain")
            if mode == "v003" and path == "/vision/runtime/worker.classic.js" and request.method == "GET":
                return Response("worker script GET failed (fixture)\n",
                                status=404, mimetype="text/plain")
            return None

        @app.get("/__test/stats")
        def test_stats():
            with lock:
                return jsonify(json.loads(json.dumps(stats, ensure_ascii=False)))

        server = make_server("127.0.0.1", 0, app, threaded=True)
        from threading import Thread
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        print("PORT " + str(server.server_port), flush=True)
        try:
            while True:
                time.sleep(0.5)
        except KeyboardInterrupt:
            pass
        finally:
            server.shutdown()
            server.server_close()
            app.extensions["psyche_memory"].close()
            shutil.rmtree(tmp, ignore_errors=True)
    finally:
        app_module.VISION_MODEL_HASHES = original_hashes


if __name__ == "__main__":
    main()
