"""B010 V017/V018/V019 real-browser fixture server.

Production Flask app + production v4 page + real WebSocket transport. Only the
dialogue model/TTS and the local vision asset bytes are deterministic fixtures.
All vision resources are served under the same origin. Faults are selected per
run through POST /__test/config so a single server can exercise the matrix;
any external attempt is visible to CDP interception and is never served here.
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

MJS_STUB = (
    "export const FilesetResolver = { forVisionTasks: async function () { return {}; } };\n"
    "export const FaceLandmarker = { createFromOptions: async function () {\n"
    "  return { detectForVideo: function () { return { faceLandmarks: [], faceBlendshapes: [] }; }, close: function () {} };\n"
    "} };\n"
)
UMD_STUB = (
    "self.Vision = { FilesetResolver: { forVisionTasks: function () { return Promise.resolve({}); } },"
    " FaceLandmarker: { createFromOptions: function () { return Promise.resolve({"
    " detectForVideo: function () { return { faceLandmarks: [], faceBlendshapes: [] }; }, close: function () {} }); } } };"
)
WASM_JS_STUB = "self.VisionWasmFixture = true;\n"
ASSET_BYTES = {
    "vendor/vision_bundle.mjs": MJS_STUB.encode("utf-8"),
    "vendor/vision_bundle.js": UMD_STUB.encode("utf-8"),
    "wasm/vision_wasm_internal.js": WASM_JS_STUB.encode("utf-8"),
    "wasm/vision_wasm_internal.wasm": b"\x00asm\x01\x00\x00\x00fixture-wasm-internal",
    "wasm/vision_wasm_nosimd_internal.js": WASM_JS_STUB.encode("utf-8"),
    "wasm/vision_wasm_nosimd_internal.wasm": b"\x00asm\x01\x00\x00\x00fixture-wasm-nosimd",
    "face_landmarker.task": b"fixture-face-landmarker-model-bytes-0123456789",
}
MIME = {
    ".mjs": "text/javascript; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".wasm": "application/wasm",
    ".task": "application/octet-stream",
}

SILENT_WORKER_JS = """
self.onmessage = function (event) {
  var message = event.data;
  if (!message || message.type !== 'init') return;
  setTimeout(function () {
    try { self.postMessage({ type: 'ready', stale: true }); } catch (error) {}
  }, 6000);
};
"""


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
    mode_arg = sys.argv[1] if len(sys.argv) > 1 else "v017"
    if mode_arg not in ("v017", "v018", "v019"):
        raise SystemExit("unknown mode")
    tmp_root = Path(os.environ.get("PSYCHE_B008_TMP") or tempfile.gettempdir())
    tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=f"psyche-{mode_arg}-", dir=str(tmp_root)))
    fake_models = tmp / "models"
    for name in REQUIRED_VISION_FILES:
        target = fake_models / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(b"x")

    initial_fault = "missing_wasm_get" if mode_arg == "v018" else "none"
    state = {
        "mode": mode_arg,
        "fault": initial_fault,
        "delay_first_get": mode_arg == "v018",
        "first_get_delayed": False,
    }
    stats = {"provider": [], "synth": [], "vision_requests": []}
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
    original_hashes = dict(app_module.VISION_MODEL_HASHES)
    app_module.VISION_MODEL_HASHES = {name: None for name in REQUIRED_VISION_FILES}

    def asset_parts(rel):
        data = ASSET_BYTES.get(rel)
        if data is None:
            return None, None
        for suffix, mime in MIME.items():
            if rel.endswith(suffix):
                return data, mime
        return data, "application/octet-stream"

    def valid_asset(rel, method):
        data, mime = asset_parts(rel)
        if data is None:
            return Response("unknown fixture asset\n", status=404, mimetype="text/plain")
        headers = {
            "Content-Type": mime,
            "Content-Length": str(len(data)),
            "Cache-Control": "no-store",
        }
        if method == "HEAD":
            return Response(b"", status=200, headers=headers)
        return Response(data, status=200, headers=headers)

    def model_asset_response():
        rel = request.path[len("/vision/runtime/models/"):]
        method = request.method
        with lock:
            mode = state["mode"]
            fault = state["fault"]
            delay_first = bool(state["delay_first_get"]) and not state["first_get_delayed"]
            if delay_first and method == "GET":
                state["first_get_delayed"] = True
            else:
                delay_first = False
        if delay_first:
            time.sleep(0.6)

        if mode == "v017":
            return valid_asset(rel, method)

        if mode == "v018":
            # HEAD passes; GET is delayed once above and the internal WASM GET
            # fails so the real Worker reports a business-level error message.
            if method == "GET" and rel == "wasm/vision_wasm_internal.wasm":
                return Response("missing fixture wasm\n", status=404, mimetype="text/plain")
            return valid_asset(rel, method)

        # v019 matrix
        if fault == "missing_wasm" and rel == "wasm/vision_wasm_internal.wasm":
            return Response("missing fixture wasm\n", status=404, mimetype="text/plain")
        if fault == "truncated" and rel == "face_landmarker.task":
            # Flask/Werkzeug normalizes a bytes body's Content-Length to its real
            # length; a passthrough generator keeps the declared 4096 bytes on
            # the wire while only 9 bytes are sent, so the client observes a real
            # truncated response (HEAD still advertises 4096 with no body).
            def truncated_body():
                if method != "HEAD":
                    yield b"truncated"

            response = Response(truncated_body(), status=200, headers={
                "Content-Type": "application/octet-stream", "Content-Length": "4096",
            })
            response.direct_passthrough = True
            return response
        if fault == "wrong_mime" and rel == "face_landmarker.task":
            if method == "HEAD":
                return valid_asset(rel, method)
            return Response(b"<html><body>not a model</body></html>", status=200, mimetype="text/html")
        if fault == "redirect_get" and rel == "vendor/vision_bundle.mjs" and method == "GET":
            return Response(b"", status=302, headers={
                "Location": "https://external.invalid/evil/vision_bundle.mjs",
            })
        if fault == "redirect_head" and rel == "vendor/vision_bundle.mjs" and method == "HEAD":
            return Response(b"", status=302, headers={
                "Location": "https://external.invalid/evil/vision_bundle.mjs",
            })
        return valid_asset(rel, method)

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
                    stats["vision_requests"].append({
                        "method": request.method, "path": path, "at": time.time(),
                    })
            if path.startswith("/vision/runtime/models/"):
                return model_asset_response()
            with lock:
                mode = state["mode"]
            if mode == "v017" and path == "/vision/runtime/worker.classic.js" and request.method == "GET":
                return Response(SILENT_WORKER_JS, status=200, mimetype="text/javascript",
                                headers={"Cache-Control": "no-store"})
            return None

        @app.after_request
        def record_status(response):
            if request.path.startswith("/vision/"):
                with lock:
                    for item in reversed(stats["vision_requests"]):
                        if item["path"] == request.path and item["method"] == request.method and "status" not in item:
                            item["status"] = response.status_code
                            break
            return response

        @app.post("/__test/config")
        def test_config():
            body = request.get_json(silent=True) or {}
            with lock:
                if "mode" in body:
                    state["mode"] = str(body["mode"])
                if "fault" in body:
                    state["fault"] = str(body["fault"])
                if "delay_first_get" in body:
                    state["delay_first_get"] = bool(body["delay_first_get"])
                state["first_get_delayed"] = False
                stats["provider"].clear()
                stats["synth"].clear()
                stats["vision_requests"].clear()
                return jsonify({"mode": state["mode"], "fault": state["fault"],
                                "delay_first_get": state["delay_first_get"]})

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
