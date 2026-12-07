"""Append-only, per-turn timing records for acceptance evidence.

Every line is one JSON object. The file is deliberately small and local:
``PSYCHE_TIMING_LOG`` can point elsewhere; the default is ``instance/timing.jsonl``.
No user text, audio or credentials are written—only ids, counts and milliseconds.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from threading import Lock
from time import time

_LOCK = Lock()


def path() -> Path:
    configured = os.environ.get("PSYCHE_TIMING_LOG")
    if configured:
        return Path(configured)
    root = Path(__file__).resolve().parent.parent
    return root / "instance" / "timing.jsonl"


def record(event: str, **fields) -> None:
    """Best-effort: telemetry must never take down a live turn."""
    payload = {"at": round(time(), 3), "event": event, **fields}
    try:
        target = path()
        target.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
        with _LOCK:
            with target.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")
    except Exception:
        return
