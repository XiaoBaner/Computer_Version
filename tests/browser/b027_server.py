"""B027 real-browser fixture server.

Runs the real Flask app, production v4 page, WebSocket transport, memory store
and session registry. Only the dialogue model, TTS and ASR backends are
deterministic fixtures. Modes:
  normal      healthy backend
  close_slow  DELETE /api/session/<id> waits close_delay_ms before answering
  close_fail  DELETE /api/session/<id> returns HTTP 500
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
    def __init__(self, stats, lock):
        self.stats = stats
        self.lock = lock

    def verify(self):
        return {
            "configured": True, "verified": True, "ready": True,
            "mode": "provider", "probed_at": round(time.time(), 3), "error": None,
        }

    def _record(self, context):
        with self.lock:
            self.stats["provider"].append({
                "text": context.get("text"), "at": time.time(),
            })

    def generate(self, context):
        self._record(context)
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": ["我能听见你，慢慢说。"], "memory_draft": None}

    def generate_stream(self, context):
        self._record(context)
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


class FixtureAsrStream:
    def __init__(self, stats, lock):
        self.stats = stats
        self.lock = lock

    def feed(self, data, seq, t_ms):
        with self.lock:
            self.stats["asr_frames"] += 1
            if len(self.stats["asr_seqs"]) < 200:
                self.stats["asr_seqs"].append(seq)

    def close(self):
        with self.lock:
            self.stats["asr_closes"] += 1


def main() -> None:
    raw_mode = sys.argv[1] if len(sys.argv) > 1 else "normal"
    allowed = {"normal", "close_slow", "close_fail"}
    requested = set(part for part in raw_mode.split("+") if part)
    if not requested or not requested <= allowed:
        raise SystemExit("unknown mode: " + raw_mode)
    tmp_root = Path(os.environ.get("PSYCHE_B027_TMP") or tempfile.gettempdir())
    tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="b-", dir=str(tmp_root)))
    state = {"modes": set(requested), "close_delay_ms": 1200}
    stats = {
        "mode": raw_mode, "provider": [], "synth": [], "requests": [],
        "bootstrap_requests": 0, "bootstrap_sessions": [], "bootstrap_pages": [], "close_requests": [],
        "asr_frames": 0, "asr_seqs": [], "asr_closes": 0,
        "started_at": time.time(),
    }
    lock = Lock()
    asr_status = {
        "backend": "fixture", "status": "ready", "configured": True,
        "verified": True, "ready": True, "reason": None, "test_only": True,
        "probed_at": time.time(),
    }
    media = Media(
        open_asr=lambda *args, **kwargs: FixtureAsrStream(stats, lock),
        synthesize=make_synth(stats, lock),
        voices=({"id": "B", "name": "小红"},), default_voice="B",
        tts_status={"backend": "fixture", "status": "test_only", "test_only": True,
                    "configured": True, "verified": False, "ready": True,
                    "reason": "test_only_backend", "available_voices": ["B"],
                    "probed_at": time.time()},
        asr_status=asr_status,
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
    def before():
        path = request.path
        with lock:
            stats["requests"].append({
                "method": request.method, "path": path, "at": time.time(),
            })
            if path == "/api/session/bootstrap":
                stats["bootstrap_requests"] += 1
                stats["bootstrap_pages"].append(request.headers.get("X-Page-ID", ""))
        if request.method == "DELETE" and path.startswith("/api/session/"):
            sid = path.rsplit("/", 1)[-1]
            with lock:
                stats["close_requests"].append({"session_id": sid, "at": time.time()})
                modes = set(state["modes"])
                delay = float(state["close_delay_ms"]) / 1000.0
            if "close_fail" in modes:
                return jsonify({"error": "fixture close failure"}), 500
            if "close_slow" in modes:
                time.sleep(delay)
        return None

    @app.after_request
    def after(response):
        if request.path == "/api/session/bootstrap" and response.status_code == 200:
            payload = response.get_json(silent=True)
            if isinstance(payload, dict) and isinstance(payload.get("session_id"), str):
                with lock:
                    stats["bootstrap_sessions"].append(payload["session_id"])
        return response

    @app.get("/__test/stats")
    def test_stats():
        with lock:
            snapshot = json.loads(json.dumps(stats, ensure_ascii=False))
        return jsonify(snapshot)

    @app.get("/__test/set")
    def test_set():
        if "mode" in request.args:
            new_mode = request.args.get("mode") or "normal"
            new_set = set(part for part in new_mode.split("+") if part)
            if new_set <= allowed:
                state["modes"] = new_set
                with lock:
                    stats["mode"] = new_mode
        if "close_delay_ms" in request.args:
            try:
                state["close_delay_ms"] = max(0, min(4500, int(request.args["close_delay_ms"])))
            except ValueError:
                pass
        return jsonify({"mode": stats["mode"], "close_delay_ms": state["close_delay_ms"]})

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
        server.shutdown()
        server.server_close()
        app.extensions["psyche_memory"].close()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
