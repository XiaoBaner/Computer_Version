"""B028 real-browser fixture server.

Runs the real Flask app, production v4 page, WebSocket transport, memory store
and session registry. Only the dialogue model, TTS and ASR backends are
deterministic fixtures. Modes:
  normal      healthy backend advertising the three interaction modes
  old_modes   legacy dialogue backend: verify() omits interaction_modes
  close_hang  DELETE /api/session/<id> waits until /__test/release_close
  close_fail  DELETE /api/session/<id> returns HTTP 500
Runtime switches through /__test/set:
  reply_script=single|two|three|three_audio|mode_confirm
  reply_gap_ms=<int>
  synth_fail=none|first|second|mid
  synth_seconds=<float>
  asr_script=off|one|two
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
from voice.asr import SegmentInfo  # noqa: E402

MODE_REPLIES = {
    "这次聊天，先听我说，别主动提问或给建议。": "好，我先听你说。",
    "这次聊天，帮我梳理思路。": "好，我帮你理一理。",
    "这次聊天，陪我练习表达。": "好，我们一起练。",
}


def tone(duration_s: float, frequency: float = 220.0) -> bytes:
    count = int(16000 * duration_s)
    samples = array("h", (int(8000 * math.sin(2 * math.pi * frequency * i / 16000))
                          for i in range(count)))
    return samples.tobytes()


class FixtureProvider:
    def __init__(self, stats, lock, state):
        self.stats = stats
        self.lock = lock
        self.state = state

    def verify(self):
        with self.lock:
            modes = set(self.state["modes"])
        result = {
            "configured": True, "verified": True, "ready": True,
            "mode": "provider", "probed_at": round(time.time(), 3), "error": None,
        }
        if "old_modes" not in modes:
            result["interaction_modes"] = ["listen", "organize", "rehearse"]
        return result

    def _record(self, context):
        with self.lock:
            self.stats["provider"].append({
                "text": context.get("text"), "at": time.time(),
                "keys": sorted(context.keys()),
            })

    def _sentences(self, context):
        with self.lock:
            script = self.state["reply_script"]
            gap = max(0.0, float(self.state["reply_gap_ms"]) / 1000.0)
        text = context.get("text") or ""
        if script == "mode_confirm":
            return [MODE_REPLIES.get(text, "我在听。")], 0.0
        if script == "two":
            return ["第一句已经审核。", "第二句也是审核过的。"], gap
        if script == "three":
            return ["第一句已经审核。", "第二句也已经审核。", "第三句同样审核完成。"], min(gap, 0.25)
        if script == "three_audio":
            return ["第一句语音会转成文字。", "第二句语音也会保留文字。", "第三句同样完整可读。"], 0.12
        return ["我能听见你，慢慢说。"], 0.0

    def generate(self, context):
        self._record(context)
        sentences, _gap = self._sentences(context)
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": sentences, "memory_draft": None}

    def generate_stream(self, context):
        self._record(context)
        sentences, gap = self._sentences(context)
        for index, sentence in enumerate(sentences):
            if index and gap > 0:
                time.sleep(gap)
            yield sentence

    def review(self, context, candidate):
        return True


def make_synth(stats, lock, state):
    def synth(text, style, cancelled, speech_rate=1.0, voice=None, extra=""):
        if cancelled():
            return
        with lock:
            stats["synth"].append({"text": text, "style": style, "at": time.time()})
            stats["synth_calls"] += 1
            call = stats["synth_calls"]
            fail = state["synth_fail"]
            seconds = float(state["synth_seconds"])
        is_preview = "今天想聊点什么" in text
        if not is_preview and ((fail == "first" and call == 1) or (fail == "second" and call == 2)):
            raise RuntimeError("fixture tts failure")
        pcm = tone(2.4 if is_preview else seconds, 330.0 if is_preview else 220.0)
        chunks = [pcm[offset:offset + 4096] for offset in range(0, len(pcm), 4096)]
        if not is_preview and fail == "mid" and call == 1:
            for chunk in chunks[:1]:
                if cancelled():
                    return
                yield chunk, 16000
            raise RuntimeError("fixture tts mid failure")
        for chunk in chunks:
            if cancelled():
                return
            yield chunk, 16000
    return synth


class FixtureAsrStream:
    def __init__(self, stats, lock, state, on_transcript, on_speech, on_segment, on_error):
        self.stats = stats
        self.lock = lock
        self.state = state
        self.on_transcript = on_transcript
        self.on_speech = on_speech
        self.on_segment = on_segment
        self.on_error = on_error
        self.frames = 0
        self.done = False

    def feed(self, data, seq, t_ms):
        with self.lock:
            self.stats["asr_frames"] += 1
            if len(self.stats["asr_seqs"]) < 200:
                self.stats["asr_seqs"].append(seq)
            self.frames += 1
            frame = self.frames
            script = self.state["asr_script"]
        if script == "off" or self.done:
            return
        if frame == 1:
            if self.on_speech:
                self.on_speech(True, t_ms, 0.6)
            self.on_transcript("asr-seg-1", "今天" if script == "two" else "今天的风", False)
        if script == "two" and frame == 8:
            self.on_transcript("asr-seg-1", "今天的风", False)
        final_frame = 25
        if frame >= final_frame:
            self.done = True
            final = "今天的风很大"
            self.on_transcript("asr-seg-1", final, True)
            if self.on_segment:
                self.on_segment(SegmentInfo(
                    input_id="asr-seg-1", text=final, voiced_ms=800,
                    onset_t_ms=0, last_voice_t_ms=t_ms, end_t_ms=t_ms,
                ))
            if self.on_speech:
                self.on_speech(False, t_ms, 0.0)

    def close(self):
        with self.lock:
            self.stats["asr_closes"] += 1


def main() -> None:
    raw_mode = sys.argv[1] if len(sys.argv) > 1 else "normal"
    allowed = {"normal", "old_modes", "close_hang", "close_fail"}
    requested = set(part for part in raw_mode.split("+") if part)
    if not requested or not requested <= allowed:
        raise SystemExit("unknown mode: " + raw_mode)
    tmp_root = Path(os.environ.get("PSYCHE_B028_TMP") or tempfile.gettempdir())
    tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="b-", dir=str(tmp_root)))
    state = {
        "modes": set(requested), "close_delay_ms": 1200,
        "reply_script": "single", "reply_gap_ms": 450,
        "synth_fail": "none", "synth_seconds": 0.12,
        "asr_script": "off", "close_gate": Event(),
    }
    stats = {
        "mode": raw_mode, "provider": [], "synth": [], "requests": [],
        "bootstrap_requests": 0, "bootstrap_sessions": [], "bootstrap_pages": [],
        "close_requests": [], "close_released_at": None,
        "synth_calls": 0, "asr_frames": 0, "asr_seqs": [], "asr_closes": 0,
        "started_at": time.time(),
    }
    lock = Lock()
    asr_status = {
        "backend": "fixture", "status": "ready", "configured": True,
        "verified": True, "ready": True, "reason": None, "test_only": True,
        "probed_at": time.time(),
    }
    media = Media(
        open_asr=lambda session_id, on_transcript, on_speech=None, on_segment=None, on_error=None: FixtureAsrStream(
            stats, lock, state, on_transcript, on_speech, on_segment, on_error),
        synthesize=make_synth(stats, lock, state),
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
        "DIALOGUE_PROVIDER": FixtureProvider(stats, lock, state),
        "MEDIA": media,
        "VISION_ENABLED": False,
    })

    @app.before_request
    def before():
        path = request.path
        close_record = None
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
                modes = set(state["modes"])
                close_record = {"session_id": sid, "at": time.time(),
                                "finished_at": None, "released": None}
                stats["close_requests"].append(close_record)
                gate = state["close_gate"]
                delay = float(state["close_delay_ms"]) / 1000.0
            if "close_fail" in modes:
                with lock:
                    close_record["finished_at"] = time.time()
                return jsonify({"error": "fixture close failure"}), 500
            if "close_hang" in modes:
                released = gate.wait(25)
                with lock:
                    close_record["released"] = bool(released)
                    close_record["finished_at"] = time.time()
            elif "close_slow" in modes:
                time.sleep(delay)
                with lock:
                    close_record["finished_at"] = time.time()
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
        with lock:
            if "mode" in request.args:
                new_mode = request.args.get("mode") or "normal"
                new_set = set(part for part in new_mode.split("+") if part)
                if new_set <= allowed:
                    state["modes"] = new_set
                    stats["mode"] = new_mode
            if "close_delay_ms" in request.args:
                try:
                    state["close_delay_ms"] = max(0, min(4500, int(request.args["close_delay_ms"])))
                except ValueError:
                    pass
            if request.args.get("reply_script") in {"single", "two", "three", "three_audio", "mode_confirm"}:
                state["reply_script"] = request.args["reply_script"]
            if "reply_gap_ms" in request.args:
                try:
                    state["reply_gap_ms"] = max(0, min(5000, int(request.args["reply_gap_ms"])))
                except ValueError:
                    pass
            if request.args.get("synth_fail") in {"none", "first", "second", "mid"}:
                state["synth_fail"] = request.args["synth_fail"]
            if "synth_seconds" in request.args:
                try:
                    state["synth_seconds"] = max(0.05, min(5.0, float(request.args["synth_seconds"])))
                except ValueError:
                    pass
            if request.args.get("asr_script") in {"off", "one", "two"}:
                state["asr_script"] = request.args["asr_script"]
            result = {
                "mode": stats["mode"], "close_delay_ms": state["close_delay_ms"],
                "reply_script": state["reply_script"], "reply_gap_ms": state["reply_gap_ms"],
                "synth_fail": state["synth_fail"], "synth_seconds": state["synth_seconds"],
                "asr_script": state["asr_script"],
            }
        return jsonify(result)

    @app.post("/__test/release_close")
    def test_release_close():
        with lock:
            stats["close_released_at"] = time.time()
            state["close_gate"].set()
            snapshot = json.loads(json.dumps(stats["close_requests"], ensure_ascii=False))
        return jsonify({"released": True, "close_requests": snapshot})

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
