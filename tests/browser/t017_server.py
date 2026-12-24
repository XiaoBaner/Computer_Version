"""T017 real-browser fixture server.

Runs the real Flask app (production page + WebSocket transport + real
``voice.asr.stream`` segmentation) with a deterministic fixture ASR backend.
Only the ASR model is a test double; no production service is contacted.
"""
from __future__ import annotations

import json
import sys
import tempfile
import time
from pathlib import Path
from threading import Thread

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from werkzeug.serving import make_server  # noqa: E402

from app import create_app  # noqa: E402
from app.media import Media  # noqa: E402
from voice.asr import FixtureBackend, Utterance, open_stream  # noqa: E402


def main() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="psyche-t017-"))
    def open_fixture(*args, **kwargs):
        # 每个会话/每次打开 ASR 都用独立的脚本游标，页面刷新后从第一段开始。
        backend = FixtureBackend(
            [Utterance(("今天的风",), "今天的风很大"), Utterance(("另一路",), "另一路完整")],
            partial_every_blocks=1,
        )
        return open_stream(
            *args, backend=backend, **kwargs,
            vad_threshold=0.001, min_speech_ms=20, pre_roll_ms=20, max_segment_ms=40,
        )

    media = Media(
        open_asr=open_fixture,
        asr_status={"backend": "fixture", "status": "ready", "configured": True,
                    "verified": True, "ready": True, "reason": None},
    )
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "t017-browser-fixture-secret",
        "MEMORY_DB": tmp / "memory.sqlite",
        "AVATAR_ROOT": ROOT,
        "DIALOGUE_PROVIDER": False,
        "MEDIA": media,
        "VISION_ENABLED": False,
    })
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
