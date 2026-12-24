"""D017 real-browser fixture server.

Runs the real Flask app, production v4 page, WebSocket transport and memory
store.  Only the dialogue model and TTS are deterministic fixtures.  A
same-origin control endpoint exposes adapter counters and HTTP request logs.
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
from threading import Lock, Thread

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
    def __init__(self, stats, lock):
        self.stats = stats
        self.lock = lock

    def record(self, context):
        with self.lock:
            self.stats["provider"].append({
                "text": context.get("text"),
                "route": context.get("route"),
                "memories": context.get("memories"),
                "at": time.time(),
            })

    def generate(self, context):
        self.record(context)
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["我在。"], "memory_draft": None}

    def generate_stream(self, context):
        self.record(context)
        yield "我在。"

    def review(self, context, candidate):
        return True


def make_synth(stats, lock):
    def synth(text, style, cancelled, speech_rate=1.0, voice=None, extra=""):
        if cancelled():
            return
        with lock:
            stats["synth"].append({"text": text, "style": style})
        pcm = tone(0.16)
        for offset in range(0, len(pcm), 4096):
            if cancelled():
                return
            yield pcm[offset:offset + 4096], 16000
    return synth


def main() -> None:
    tmp_root = Path(os.environ.get("PSYCHE_B014_TMP") or tempfile.gettempdir())
    tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="psyche-d017-", dir=str(tmp_root)))
    stats = {
        "provider": [], "synth": [], "requests": [], "deletes": 0,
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

    @app.before_request
    def record_request():
        with lock:
            stats["requests"].append({"method": request.method, "path": request.path, "at": time.time()})
            if request.method == "DELETE" and request.path.startswith("/api/memories/"):
                stats["deletes"] += 1

    @app.get("/__test/stats")
    def test_stats():
        with lock:
            snapshot = json.loads(json.dumps(stats, ensure_ascii=False))
        return jsonify(snapshot)

    server = make_server("127.0.0.1", 0, app, threaded=True)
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


if __name__ == "__main__":
    main()
