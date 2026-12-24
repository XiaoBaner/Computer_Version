"""T051/T052 real-browser fixture server.

Runs the real Flask app, production v4 page, WebSocket transport and audio
player.  Only the dialogue model and TTS model are deterministic fixtures.
Test-only control endpoints (same origin) expose adapter counters and can
inject a late server frame or drop the active WebSocket.

Modes:
  t051  default browser autoplay refusal, then one trusted gesture recovers.
  t052  mute / quiet / end late-PCM, duplicate-receipt and reconnect scenarios.
"""
from __future__ import annotations

import base64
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

from flask import Response, jsonify, request  # noqa: E402
from simple_websocket import ConnectionClosed, Server  # noqa: E402
from werkzeug.serving import make_server  # noqa: E402

from app import create_app  # noqa: E402
from app.media import Media  # noqa: E402

RATE = 16000
FIRST_T051_INPUT = "你好"
SECOND_T051_INPUT = "今天有点累，想找人说说话。"
FIRST_T051_REPLY = "我在这儿，你可以慢慢说。"
SECOND_T051_REPLY = "今天确实累了，先歇一会儿。"
FIRST_T052_INPUT = "今天事情有点多，先听我说，别问问题。"
FIRST_T052_REPLY = "我听你说，你慢慢讲。"
MUTED_T052_INPUT = "今天有点累。"
MUTED_T052_REPLY = "今天确实累了。"
WEEKEND_INPUT = "好，现在想聊聊周末。"
WEEKEND_REPLY = "周末听起来有很多想聊的。"
QUIET_INPUT = "我想自己静静。"
QUIET_REPLY = ["好，我在这儿。", "你想说的时候再叫我。"]

REPLY_BY_INPUT = {
    FIRST_T051_INPUT: FIRST_T051_REPLY,
    SECOND_T051_INPUT: SECOND_T051_REPLY,
    FIRST_T052_INPUT: FIRST_T052_REPLY,
    MUTED_T052_INPUT: MUTED_T052_REPLY,
    WEEKEND_INPUT: WEEKEND_REPLY,
}
DURATIONS = {
    FIRST_T051_REPLY: 0.45,
    SECOND_T051_REPLY: 0.35,
    FIRST_T052_REPLY: 2.4,
    MUTED_T052_REPLY: 0.35,
    WEEKEND_REPLY: 0.35,
}


def tone(duration_s: float, frequency: float = 220.0) -> bytes:
    count = int(RATE * duration_s)
    samples = array("h", (int(11000 * math.sin(2 * math.pi * frequency * i / RATE))
                          for i in range(count)))
    return samples.tobytes()


class FixtureProvider:
    def __init__(self, stats, lock):
        self.stats = stats
        self.lock = lock

    def _reply(self, context):
        text = context.get("text")
        with self.lock:
            self.stats["provider"].append({"text": text, "at": time.time()})
        return REPLY_BY_INPUT.get(text, "我在听。")

    def generate(self, context):
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [self._reply(context)], "memory_draft": None}

    def generate_stream(self, context):
        yield self._reply(context)

    def review(self, context, candidate):
        return True


def make_synth(stats, lock):
    def synth(text, style, cancelled, speech_rate=1.0, voice=None, extra=""):
        if cancelled():
            return
        with lock:
            stats["synth"].append({"text": text, "style": style, "voice": voice,
                                   "speech_rate": speech_rate, "at": time.time()})
        pcm = tone(DURATIONS.get(text, 0.3), 280.0 if text == FIRST_T052_REPLY else 220.0)
        # Chunked output so the browser receives a multi-frame sentence and can
        # be stopped/cancelled between chunks.
        for offset in range(0, len(pcm), 4096):
            if cancelled():
                return
            yield pcm[offset:offset + 4096], RATE
            if text == FIRST_T052_REPLY:
                time.sleep(0.004)
    return synth


def summarize(frame):
    keep = ("v", "type", "session_id", "turn_id", "sentence_id", "state", "reason",
            "audio_output", "streaming", "voice", "role", "input_id", "text",
            "voice_style", "code", "message", "seq", "is_last", "sample_rate",
            "voice_silent", "t_ms")
    out = {key: frame.get(key) for key in keep if key in frame}
    if "data" in frame:
        out["bytes"] = len(frame.get("data") or "")
    return out


class WsProxy:
    def __init__(self, ws, stats, lock):
        self._ws = ws
        self._stats = stats
        self._lock = lock

    def raw_send(self, data):
        self._ws.send(data)
        try:
            frame = json.loads(data)
            with self._lock:
                record = summarize(frame)
                record["injected"] = True
                record["at"] = time.time()
                self._stats["server_frames"].append(record)
        except Exception:
            pass

    def send(self, data):
        self._ws.send(data)
        try:
            frame = json.loads(data)
            with self._lock:
                record = summarize(frame)
                record["injected"] = False
                record["at"] = time.time()
                self._stats["server_frames"].append(record)
        except Exception:
            pass

    def receive(self, *args, **kwargs):
        data = self._ws.receive(*args, **kwargs)
        if isinstance(data, str):
            try:
                frame = json.loads(data)
                with self._lock:
                    record = summarize(frame)
                    record["at"] = time.time()
                    self._stats["client_frames"].append(record)
            except Exception:
                pass
        return data

    def close(self, *args, **kwargs):
        return self._ws.close(*args, **kwargs)

    def __getattr__(self, name):
        return getattr(self._ws, name)


def main() -> None:
    mode = sys.argv[1] if len(sys.argv) > 1 else "t051"
    if mode not in ("t051", "t052"):
        raise SystemExit("unknown mode")
    tmp_root = Path(os.environ.get("PSYCHE_B007_TMP") or tempfile.gettempdir())
    tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=f"psyche-{mode}-", dir=str(tmp_root)))
    stats = {
        "mode": mode,
        "synth": [],
        "provider": [],
        "server_frames": [],
        "client_frames": [],
        "connections": 0,
        "closed": 0,
        "active_proxy": False,
    }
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
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "t017-browser-fixture-secret",
        "MEMORY_DB": tmp / "memory.sqlite",
        "AVATAR_ROOT": ROOT,
        "DIALOGUE_PROVIDER": FixtureProvider(stats, lock),
        "MEDIA": media,
        "VISION_ENABLED": False,
    })

    @app.get("/__test/stats")
    def test_stats():
        with lock:
            snapshot = {key: value for key, value in stats.items()
                        if not key.startswith("_")}
            return jsonify(json.loads(json.dumps(snapshot, ensure_ascii=False)))

    @app.post("/__test/inject")
    def test_inject():
        payload = request.get_json(silent=True) or {}
        frame = payload.get("frame")
        if not isinstance(frame, dict):
            return jsonify({"ok": False, "reason": "missing_frame"}), 400
        with lock:
            proxy = stats.get("_proxy")
        if proxy is None:
            return jsonify({"ok": False, "reason": "no_active_proxy"}), 409
        try:
            proxy.raw_send(json.dumps(frame, ensure_ascii=False))
        except Exception as exc:
            return jsonify({"ok": False, "reason": str(exc)}), 409
        return jsonify({"ok": True})

    @app.post("/__test/drop")
    def test_drop():
        with lock:
            proxy = stats.get("_proxy")
        if proxy is None:
            return jsonify({"ok": False, "reason": "no_active_proxy"}), 409
        try:
            proxy.close(1000, "test drop")
            return jsonify({"ok": True})
        except Exception as exc:
            return jsonify({"ok": False, "reason": str(exc)}), 409

    endpoint = None
    for rule in app.url_map.iter_rules():
        if rule.rule == "/ws/session":
            endpoint = rule.endpoint
            break
    if endpoint is not None:
        original = app.view_functions[endpoint]
        inner = getattr(original, "__wrapped__", original)
        options = dict(app.config.get("SOCK_SERVER_OPTIONS", {}))

        def wrapped(*args, **kwargs):
            ws = Server(request.environ, **options)
            proxy = WsProxy(ws, stats, lock)
            with lock:
                stats["connections"] += 1
                stats["_proxy"] = proxy
                stats["active_proxy"] = True
            try:
                inner(proxy, *args, **kwargs)
            except ConnectionClosed:
                pass
            finally:
                with lock:
                    if stats.get("_proxy") is proxy:
                        stats["_proxy"] = None
                        stats["active_proxy"] = False
                        stats["closed"] += 1
                try:
                    ws.close()
                except Exception:
                    pass

            class WebSocketResponse(Response):
                def __call__(self, *a, **k):
                    return super().__call__(*a, **k)

            return WebSocketResponse()

        app.view_functions[endpoint] = wrapped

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
