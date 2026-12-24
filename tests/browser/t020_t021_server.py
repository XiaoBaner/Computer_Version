"""T020/T021 real-browser fixture server.

Runs the real Flask app, production v4 page, WebSocket transport (``app.transport``),
live-session client and real audio player.  Only the dialogue model and TTS
model are deterministic fixtures; no production service or audio is used.

Modes:
  t020  first sentence TTS raises immediately -> whole turn degrades to captions;
        later sentences must still arrive as text.
  t021  sentence 1 synthesizes normally, sentence 2 yields partial PCM and then
        raises mid-stream; a late PCM frame for sentence 3 is injected over the
        real WebSocket after the error to prove the client never resumes old
        playback or mouth movement.
"""
from __future__ import annotations

import base64
import json
import math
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

from flask import Response, request  # noqa: E402
from simple_websocket import ConnectionClosed, Server  # noqa: E402
from werkzeug.serving import make_server  # noqa: E402

from app import create_app  # noqa: E402
from app.media import Media  # noqa: E402

SENTENCES = ["今天确实很辛苦。", "总算能休息一会儿了。", "你想先从哪儿说起？"]
SECOND_SENTENCE = "嗯，我在这儿。"
RATE = 16000


def tone(duration_s: float, frequency: float = 220.0) -> bytes:
    count = int(RATE * duration_s)
    samples = array("h", (int(11000 * math.sin(2 * math.pi * frequency * i / RATE))
                          for i in range(count)))
    return samples.tobytes()


class FixtureProvider:
    """Deterministic dialogue double: turn 1 streams three sentences."""

    def __init__(self):
        self.calls = 0
        self.lock = Lock()

    def generate(self, context):
        return {"intent": "listen", "sentences": [SECOND_SENTENCE],
                "voice_style": "neutral", "memory_draft": None}

    def generate_stream(self, context):
        with self.lock:
            self.calls += 1
            first = self.calls == 1
        for sentence in (SENTENCES if first else [SECOND_SENTENCE]):
            yield sentence

    def review(self, context, candidate):
        return True


def make_synth(mode: str):
    first_turn = set(SENTENCES)

    def synth(text, style, cancelled, speech_rate=1.0, voice=None, extra=""):
        if cancelled():
            return
        if text in first_turn:
            if mode == "t020":
                raise RuntimeError("fixture TTS failure on first sentence")
            if text == SENTENCES[0]:
                pcm = tone(0.34)
                for offset in range(0, len(pcm), 4096):
                    if cancelled():
                        return
                    yield pcm[offset:offset + 4096], RATE
                    time.sleep(0.012)
                return
            if text == SENTENCES[1]:
                pcm = tone(0.06)
                if not cancelled():
                    yield pcm, RATE
                time.sleep(0.02)
                raise RuntimeError("fixture TTS failure mid sentence 2")
            # Sentence 3 should never be synthesized after the turn degraded.
            pcm = tone(0.2)
            if not cancelled():
                yield pcm, RATE
            return
        pcm = tone(0.22, 330.0)
        if not cancelled():
            yield pcm, RATE
    return synth


def late_audio_hook(mode: str):
    """Return a hook(proxy, frame) that injects sentence-3 PCM late in t021."""
    if mode != "t021":
        return lambda proxy, frame: None
    state = {"session_id": None, "turn_id": None, "error": False, "third": None,
             "injected": False, "lock": Lock()}

    def hook(proxy, frame):
        kind = frame.get("type")
        sid = frame.get("session_id")
        with state["lock"]:
            if state["session_id"] is None or state["session_id"] != sid:
                state["session_id"] = sid
                state["turn_id"] = None
                state["error"] = False
                state["third"] = None
                state["injected"] = False
            if kind == "reply.text":
                turn = frame.get("turn_id")
                text = frame.get("text")
                if text == SENTENCES[0]:
                    state["turn_id"] = turn
                    state["error"] = False
                    state["third"] = None
                    state["injected"] = False
                if turn == state["turn_id"] and text == SENTENCES[2]:
                    state["third"] = frame.get("sentence_id")
            elif kind == "session.error" and frame.get("code") == "TTS_UNAVAILABLE":
                if frame.get("turn_id") == state["turn_id"]:
                    state["error"] = True
            ready = bool(state["error"] and state["third"] and not state["injected"])
            if ready:
                state["injected"] = True
                payload = {
                    "v": 1, "type": "reply.audio", "session_id": sid,
                    "turn_id": state["turn_id"], "sentence_id": state["third"],
                    "seq": 0, "sample_rate": RATE, "codec": "pcm_s16le",
                    "data": base64.b64encode(tone(0.2, 440.0)).decode("ascii"),
                    "is_last": True,
                }
        if ready:
            # A late audio frame for the already-failed sentence 3.
            proxy.raw_send(json.dumps(payload, ensure_ascii=False))
    return hook


class WsProxy:
    def __init__(self, ws, hook):
        self._ws = ws
        self._hook = hook

    def raw_send(self, data):
        self._ws.send(data)

    def send(self, data):
        self._ws.send(data)
        try:
            self._hook(self, json.loads(data))
        except Exception:
            pass

    def receive(self, *args, **kwargs):
        return self._ws.receive(*args, **kwargs)

    def close(self, *args, **kwargs):
        return self._ws.close(*args, **kwargs)

    def __getattr__(self, name):
        return getattr(self._ws, name)


def main() -> None:
    mode = sys.argv[1] if len(sys.argv) > 1 else "t020"
    if mode not in ("t020", "t021"):
        raise SystemExit("unknown mode")
    tmp = Path(tempfile.mkdtemp(prefix=f"psyche-{mode}-", dir=tempfile.gettempdir()))
    media = Media(
        synthesize=make_synth(mode),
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
        "DIALOGUE_PROVIDER": FixtureProvider(),
        "MEDIA": media,
        "VISION_ENABLED": False,
    })
    hook = late_audio_hook(mode)
    original = None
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
            try:
                inner(WsProxy(ws, hook), *args, **kwargs)
            except ConnectionClosed:
                pass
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


if __name__ == "__main__":
    main()
