"""D139 real-browser fixture server.

Runs the real Flask app, production v4 page, WebSocket transport and memory
store.  Only the dialogue model and TTS are deterministic fixtures.  The
same-origin /__test control endpoints seed real archive/preference rows for
the browser's own session cookie, snapshot per-user state from SQLite, and
inject explicit archive API faults.
"""
from __future__ import annotations

import json
import math
import os
import shutil
import sqlite3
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

from flask import jsonify, request, session  # noqa: E402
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
    tmp = Path(tempfile.mkdtemp(prefix="psyche-d139-", dir=str(tmp_root)))
    stats = {
        "provider": [], "synth": [], "requests": [],
        "faults": {"archives": False, "patch_consent_once": False, "triggered": 0},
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
    db_path = tmp / "memory.sqlite"
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "t017-browser-fixture-secret",
        "MEMORY_DB": db_path,
        "AVATAR_ROOT": ROOT,
        "DIALOGUE_PROVIDER": FixtureProvider(stats, lock),
        "MEDIA": media,
        "VISION_ENABLED": False,
    })
    store = app.extensions["psyche_memory"]

    @app.before_request
    def record_and_fault():
        if request.path.startswith("/__test/"):
            return None
        with lock:
            stats["requests"].append({"method": request.method, "path": request.path, "at": time.time()})
            faults = dict(stats["faults"])
        if request.path.startswith("/api/archives"):
            fault = bool(faults["archives"])
            if (faults["patch_consent_once"] and request.method == "PATCH"
                    and request.path == "/api/archives/consent"):
                fault = True
                with lock:
                    stats["faults"]["patch_consent_once"] = False
            if fault:
                with lock:
                    stats["faults"]["triggered"] += 1
                return jsonify({"error": {"code": "TEST_FAULT", "message": "测试故障注入",
                                          "retryable": True}}), 503
        return None

    def state_for(uid):
        with sqlite3.connect(str(db_path)) as db:
            db.row_factory = sqlite3.Row
            counts = {
                "sessions": db.execute("SELECT COUNT(*) FROM conv_archive_sessions WHERE uid=?", (uid,)).fetchone()[0],
                "turns": db.execute("SELECT COUNT(*) FROM conv_archive_turns WHERE uid=?", (uid,)).fetchone()[0],
                "summaries": db.execute("SELECT COUNT(*) FROM conv_archive_summaries WHERE uid=?", (uid,)).fetchone()[0],
                "consent_enabled": db.execute(
                    "SELECT COUNT(*) FROM conv_archive_consent WHERE uid=? AND enabled=1", (uid,)).fetchone()[0],
                "memories": db.execute(
                    "SELECT COUNT(*) FROM conv_memories WHERE uid=? AND status='active'", (uid,)).fetchone()[0],
                "sources": db.execute("SELECT COUNT(*) FROM conv_sources WHERE uid=?", (uid,)).fetchone()[0],
                "drafts": db.execute("SELECT COUNT(*) FROM conv_drafts WHERE uid=?", (uid,)).fetchone()[0],
            }
        return {
            "consent": store.archive_consent(uid),
            "archives": store.list_archives(uid),
            "memories": store.list_memories(uid),
            "counts": counts,
        }

    @app.get("/__test/stats")
    def test_stats():
        with lock:
            snapshot = json.loads(json.dumps(stats, ensure_ascii=False))
        return jsonify(snapshot)

    @app.get("/__test/fault")
    def test_fault():
        with lock:
            for name in ("archives", "patch_consent_once"):
                if name in request.args:
                    stats["faults"][name] = request.args.get(name) in ("1", "true", "yes")
            snapshot = dict(stats["faults"])
        return jsonify(snapshot)

    @app.get("/__test/prune_live")
    def test_prune_live():
        uid = session.get("user_id")
        if not uid:
            return jsonify({"error": "no session user"}), 400
        with sqlite3.connect(str(db_path)) as db:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("DELETE FROM conv_archive_turns WHERE uid=? AND sid NOT LIKE 'seed-archive-%'", (uid,))
            db.execute("DELETE FROM conv_archive_summaries WHERE uid=? AND sid NOT LIKE 'seed-archive-%'", (uid,))
            db.execute("DELETE FROM conv_archive_sessions WHERE uid=? AND sid NOT LIKE 'seed-archive-%'", (uid,))
        return jsonify(state_for(uid))

    @app.get("/__test/seed")
    def test_seed():
        uid = session.get("user_id")
        if not uid:
            return jsonify({"error": "no session user"}), 400
        open_second = request.args.get("open_second") in ("1", "true", "yes")
        store.set_archive_consent(uid, True)
        store.start_archive_session(uid, "seed-archive-1")
        store.archive_turn(uid, "seed-archive-1", "T1", "周末去湖边散步。")
        store.archive_sentence(uid, "seed-archive-1", "T1", "S1", "听起来很惬意。")
        store.archive_turn(uid, "seed-archive-1", "T2", "晚上整理了书架。")
        store.archive_sentence(uid, "seed-archive-1", "T2", "S2", "书架整理得真整齐。")
        store.close_archive_session(uid, "seed-archive-1")
        store.start_archive_session(uid, "seed-archive-2")
        store.archive_turn(uid, "seed-archive-2", "T1", "想在阳台种薄荷。")
        store.archive_sentence(uid, "seed-archive-2", "T1", "S1", "薄荷很好养。")
        if not open_second:
            store.close_archive_session(uid, "seed-archive-2")
        store.record_source(uid, "seed-mem-sess", "T1", "seed-mem-in", "喜欢安静。",
                            save_authorized=True, authorized_text="喜欢安静。")
        store.apply_memory(uid, {"op": "save", "request_id": "seed-mem-req",
                                 "session_id": "seed-mem-sess", "source_turn_id": "T1",
                                 "kind": "preference", "value": "喜欢安静。"})
        return jsonify(state_for(uid))

    @app.get("/__test/state")
    def test_state():
        uid = session.get("user_id")
        if not uid:
            return jsonify({"error": "no session user"}), 400
        return jsonify(state_for(uid))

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
        store.close()
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    main()
