"""B034 real-browser fixture server (extended from B031).

Runs the real Flask app, production v4 page, WebSocket transport, role/voice
validation, memory store and session registry. Only the dialogue model, TTS and
ASR backends are deterministic fixtures.

Runtime switches through /__test/set:
  voices=B,13,01,ao,lin   deployed voice ids (media.voices + tts_status)
  stale_voices=13         extra voice advertised by the NEXT bootstrap only
                          (real transport still sees only deployed voices, so
                          a ready for it is rejected with VOICE_NOT_AVAILABLE)
  deny=psyche:13          next ready asking for this role/voice is rejected with
                          VOICE_NOT_ALLOWED and the voice is removed from the
                          deployed list (so the refreshed manifest drops it)
  reply_script=single|two|three_audio
  reply_gap_ms=<int>
  synth_fail=none|first|second|mid
  synth_seconds=<float>
  asr_script=off|one|two
  features=asr=0,tts=0,vision=0   override bootstrap features only
                                  (real readiness/voices stay untouched)
  reply_delay_ms=<int>            delay before the fixture streams a reply
  reply_text=<text>               exact reviewed reply text
  reply_len=<int>                 deterministic reviewed reply of N chars
  long_two=1                      two long reviewed sentences with reply_gap_ms
  bg_fail=<key>|*                 next/all background image requests return 503
  bg_delays=<key>:<ms>,...        per-background delay in milliseconds
"""
from __future__ import annotations

import hashlib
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

from flask import Response, jsonify, request  # noqa: E402
from werkzeug.serving import make_server  # noqa: E402

import app as app_module  # noqa: E402
from app import create_app  # noqa: E402
from app import transport as transport_module  # noqa: E402
from app.media import Media  # noqa: E402
from voice.asr import SegmentInfo  # noqa: E402
from voice.catalog import ROLE_IDS, allowed_voice_ids, role_allows_voice  # noqa: E402

VOICE_NAMES = {"B": "小红", "01": "小卡", "13": "小优", "ao": "小奥", "lin": "小林"}
def fill_text(length: int) -> str:
    unit = "已审核的回复内容会按顺序完整到达，请慢慢阅读，不要漏掉任何一句。"
    return (unit * ((max(0, length) // len(unit)) + 2))[:max(0, length)]


LONG_TWO = [
    fill_text(180),
    fill_text(180),
]

MODE_REPLIES = {
    "这次聊天，先听我说，别主动提问或给建议。": "好，我先听你说。",
    "这次聊天，帮我梳理思路。": "好，我帮你理一理。",
    "这次聊天，陪我练习表达。": "好，我们一起练。",
}
THREE_AUDIO = ["第一句语音会转成文字。", "第二句语音也会保留文字。", "第三句同样完整可读。"]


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
        role = context.get("role") if isinstance(context.get("role"), dict) else {}
        with self.lock:
            self.stats["provider"].append({
                "text": context.get("text"),
                "route": context.get("route"),
                "role_id": role.get("id"),
                "role_name": role.get("name"),
                "scene_id": context.get("scene_id"),
                "history_len": len(context.get("history") or []),
                "voice_output": (context.get("capabilities") or {}).get("current_turn_voice_enabled"),
                "discovered": list(context.get("discovered_objects") or []),
                "object_id": context.get("object_id"),
                "environment": context.get("environment"),
                "at": time.time(),
                "keys": sorted(context.keys()),
            })

    def _sentences(self, context):
        with self.lock:
            script = self.state["reply_script"]
            gap = max(0.0, float(self.state["reply_gap_ms"]) / 1000.0)
            exact = self.state.get("reply_text") or ""
            length = int(self.state.get("reply_len") or 0)
        text = context.get("text") or ""
        route = context.get("route")
        if route == "practice":
            return ["好，我们一起练。"], 0.0
        if script == "mode_confirm":
            return [MODE_REPLIES.get(text, "我在听。")], 0.0
        if script == "long_two":
            return [LONG_TWO[0], LONG_TWO[1]], gap
        if exact:
            return [exact], 0.0
        if length > 0:
            return [fill_text(length)], 0.0
        if script == "two":
            return ["第一句已经审核。", "第二句也是审核过的。"], gap
        if script == "three_audio":
            return list(THREE_AUDIO), min(gap, 0.25)
        return ["我能听见你，慢慢说。"], 0.0

    def generate(self, context):
        self._record(context)
        sentences, _gap = self._sentences(context)
        intent = "practice" if context.get("route") == "practice" else "listen"
        return {"intent": intent, "voice_style": "practice" if intent == "practice" else "gentle",
                "sentences": sentences, "memory_draft": None}

    def generate_stream(self, context):
        self._record(context)
        sentences, gap = self._sentences(context)
        with self.lock:
            delay = max(0.0, float(self.state.get("reply_delay_ms") or 0)) / 1000.0
        if delay > 0:
            time.sleep(delay)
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
            stats["synth"].append({"text": text, "style": style, "voice": voice, "at": time.time()})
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
    requested = set(part for part in raw_mode.split("+") if part)
    if not requested:
        requested = {"normal"}
    tmp_root = Path(os.environ.get("PSYCHE_B029_TMP") or tempfile.gettempdir())
    tmp_root.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix="b-", dir=str(tmp_root)))
    state = {
        "modes": set(requested),
        "reply_script": "single", "reply_gap_ms": 450,
        "synth_fail": "none", "synth_seconds": 0.12,
        "asr_script": "off", "stale_voices_once": None, "deny": None,
        "features": {}, "reply_delay_ms": 0,
        "reply_text": "", "reply_len": 0,
        "bg_fail": None, "bg_delays": {},
        "close_gate": Event(),
    }
    stats = {
        "mode": raw_mode, "provider": [], "synth": [], "requests": [],
        "bootstrap_requests": 0, "bootstrap_sessions": [], "bootstrap_pages": [],
        "bootstrap_voice_lists": [],
        "bootstrap_features": [],
        "bg_requests": [],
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
        voices=tuple({"id": vid, "name": VOICE_NAMES[vid]} for vid in ("B", "13", "ao", "lin")),
        default_voice="B",
        tts_status={"backend": "fixture", "status": "test_only", "test_only": True,
                    "configured": True, "verified": False, "ready": True,
                    "reason": "test_only_backend", "available_voices": ["B", "13", "ao", "lin"],
                    "probed_at": time.time()},
        asr_status=asr_status,
    )

    def apply_voices(ids):
        clean = [vid for vid in ids if vid in VOICE_NAMES]
        with lock:
            media.voices = tuple({"id": vid, "name": VOICE_NAMES[vid]} for vid in clean)
            status = dict(media.tts_status or {})
            status["available_voices"] = list(clean)
            media.tts_status = status
        return clean

    def fixture_role_allows_voice(role, voice):
        ok = role_allows_voice(role, voice)
        if not ok:
            return False
        drop = None
        with lock:
            deny = state.get("deny")
            if deny and role == deny[0] and voice == deny[1]:
                state["deny"] = None
                drop = voice
        if drop:
            with lock:
                ids = [v["id"] for v in media.voices if v["id"] != drop]
            apply_voices(ids)
            return False
        return True

    transport_module.role_allows_voice = fixture_role_allows_voice

    # B036 browser fixture: the pinned MediaPipe model files are not present in
    # this offline audit copy (download blocked). Register deterministic local
    # fixtures so /ready reports the photo component and the real analyze()
    # pipeline runs against the fixture bundle served below. This is a clearly
    # labelled test fixture, not evidence for the real-model A012 precondition.
    fixture_models = tmp / "photo_models"
    photo_groups = {
        "vision_bundle.mjs": b"// fixture photo model bundle (B036 browser test)\n",
        "face_landmarker.task": b"fixture-face-landmarker\n",
        "selfie_segmenter.tflite": b"fixture-selfie-segmenter\n",
        "wasm/vision_wasm_internal.js": b"// fixture wasm glue\n",
        "wasm/vision_wasm_internal.wasm": b"fixture-wasm-binary\n",
        "wasm/vision_wasm_nosimd_internal.js": b"// fixture wasm glue nosimd\n",
        "wasm/vision_wasm_nosimd_internal.wasm": b"fixture-wasm-binary-nosimd\n",
    }
    photo_hashes = {}
    for rel, content in photo_groups.items():
        target = fixture_models / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
        photo_hashes[rel] = hashlib.sha256(content).hexdigest()
    app_module.PHOTO_MODEL_HASHES = photo_hashes

    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "t017-browser-fixture-secret",
        "MEMORY_DB": tmp / "memory.sqlite",
        "AVATAR_ROOT": ROOT,
        "PHOTO_MODEL_ROOT": str(fixture_models),
        "DIALOGUE_PROVIDER": FixtureProvider(stats, lock, state),
        "MEDIA": media,
        "VISION_ENABLED": False,
    })

    @app.before_request
    def before():
        path = request.path
        if path == "/web/avatar-preview/forge/models/vision_bundle.mjs":
            fixture = ROOT / "tests" / "browser" / "fixtures" / "vision_bundle_b036.mjs"
            return Response(fixture.read_text(encoding="utf-8"), mimetype="text/javascript",
                            headers={"Cache-Control": "no-store"})
        bg_key = None
        if "/assets/bg/" in path:
            name = path.rsplit("/", 1)[-1]
            bg_key = name.split(".", 1)[0]
        with lock:
            stats["requests"].append({
                "method": request.method, "path": path, "at": time.time(),
            })
            if path == "/api/session/bootstrap":
                stats["bootstrap_requests"] += 1
                stats["bootstrap_pages"].append(request.headers.get("X-Page-ID", ""))
            if bg_key:
                fail = state.get("bg_fail")
                delay = float((state.get("bg_delays") or {}).get(bg_key, 0)) / 1000.0
                failed = bool(fail and (fail == "*" or fail == bg_key))
                stats["bg_requests"].append({"key": bg_key, "path": path, "at": time.time(), "failed": failed, "delay": delay})
        if bg_key and delay > 0:
            time.sleep(delay)
        if bg_key and failed:
            return ("simulated background image failure", 503)
        return None

    @app.after_request
    def after(response):
        if request.path == "/api/session/bootstrap" and response.status_code == 200:
            payload = response.get_json(silent=True)
            if isinstance(payload, dict):
                with lock:
                    stale = state.get("stale_voices_once")
                    if stale:
                        state["stale_voices_once"] = None
                    extra = [vid for vid in (stale or []) if vid in VOICE_NAMES]
                    feature_override = dict(state.get("features") or {})
                changed = False
                if feature_override:
                    feats = dict(payload.get("features") or {})
                    feats.update(feature_override)
                    payload["features"] = feats
                    changed = True
                if extra:
                    have = {v["id"] for v in payload.get("voices", []) if isinstance(v, dict)}
                    voices = list(payload.get("voices", []))
                    for vid in extra:
                        if vid not in have:
                            voices.append({"id": vid, "name": VOICE_NAMES[vid]})
                    payload["voices"] = voices
                    available = [v["id"] for v in voices if isinstance(v, dict)]
                    payload["role_voices"] = {
                        role: list(allowed_voice_ids(role, available)) for role in ROLE_IDS
                    }
                    changed = True
                if changed:
                    response.set_data(json.dumps(payload, ensure_ascii=False))
                    response.headers["Content-Type"] = "application/json; charset=utf-8"
                with lock:
                    stats["bootstrap_features"].append(dict(payload.get("features") or {}))
                    if isinstance(payload.get("session_id"), str):
                        stats["bootstrap_sessions"].append(payload["session_id"])
                        stats["bootstrap_voice_lists"].append(
                            [v.get("id") for v in payload.get("voices", []) if isinstance(v, dict)])
        return response

    @app.get("/__test/stats")
    def test_stats():
        with lock:
            snapshot = json.loads(json.dumps(stats, ensure_ascii=False))
            snapshot["deployed_voices"] = [v["id"] for v in media.voices]
            snapshot["feature_override"] = dict(state["features"])
            snapshot["reply_delay_ms"] = state["reply_delay_ms"]
            snapshot["bg_requests"] = list(stats.get("bg_requests") or [])
            snapshot["bg_fail"] = state.get("bg_fail")
        return jsonify(snapshot)

    @app.get("/__test/set")
    def test_set():
        if "voices" in request.args:
            raw = request.args.get("voices") or ""
            apply_voices([part for part in raw.split(",") if part])
        if "stale_voices" in request.args:
            raw = request.args.get("stale_voices") or ""
            with lock:
                state["stale_voices_once"] = [part for part in raw.split(",") if part] or None
        if "deny" in request.args:
            raw = (request.args.get("deny") or "").strip()
            with lock:
                if raw and ":" in raw:
                    role, voice = raw.split(":", 1)
                    state["deny"] = [role, voice]
                else:
                    state["deny"] = None
        with lock:
            if request.args.get("reply_script") in {"single", "two", "three_audio", "mode_confirm", "long_two"}:
                state["reply_script"] = request.args["reply_script"]
            if "reply_text" in request.args:
                state["reply_text"] = request.args.get("reply_text") or ""
            if "reply_len" in request.args:
                try:
                    state["reply_len"] = max(0, min(2000, int(request.args["reply_len"])))
                except ValueError:
                    pass
            if "bg_fail" in request.args:
                state["bg_fail"] = (request.args.get("bg_fail") or "").strip() or None
            if "bg_delays" in request.args:
                delays = {}
                for part in (request.args.get("bg_delays") or "").split(","):
                    if ":" not in part:
                        continue
                    key, val = part.split(":", 1)
                    try:
                        delays[key.strip()] = max(0, min(5000, int(val)))
                    except ValueError:
                        pass
                state["bg_delays"] = delays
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
            if "reply_delay_ms" in request.args:
                try:
                    state["reply_delay_ms"] = max(0, min(5000, int(request.args["reply_delay_ms"])))
                except ValueError:
                    pass
            if "features" in request.args:
                raw = (request.args.get("features") or "").strip()
                parsed = {}
                for part in (p for p in raw.split(",") if p):
                    if "=" not in part:
                        continue
                    key, value = part.split("=", 1)
                    key = key.strip()
                    if key not in {"asr", "tts", "vision", "memory"}:
                        continue
                    parsed[key] = value.strip().lower() in {"1", "true", "yes", "on"}
                state["features"] = parsed
            result = {
                "mode": stats["mode"],
                "deployed_voices": [v["id"] for v in media.voices],
                "stale_voices_once": state["stale_voices_once"],
                "deny": state["deny"],
                "reply_script": state["reply_script"], "reply_gap_ms": state["reply_gap_ms"],
                "synth_fail": state["synth_fail"], "synth_seconds": state["synth_seconds"],
                "asr_script": state["asr_script"], "features": dict(state["features"]),
                "reply_delay_ms": state["reply_delay_ms"],
                "reply_text": state["reply_text"], "reply_len": state["reply_len"],
                "bg_fail": state["bg_fail"], "bg_delays": dict(state["bg_delays"]),
            }
        return jsonify(result)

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
