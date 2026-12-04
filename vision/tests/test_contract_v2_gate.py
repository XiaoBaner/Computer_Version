"""跨语言验证：新版服务端接受视觉扩展，同时保留旧帧校验。"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.transport import parse_frame  # noqa: E402
from tools.replay_contract import validate_message  # noqa: E402

CATALOG = json.loads((ROOT / "contracts" / "events.v1.json").read_text(encoding="utf-8"))
FRAMES = [
    json.loads(line)
    for line in (Path(__file__).resolve().parent / "fixtures" / "v2-frames.jsonl")
    .read_text(encoding="utf-8")
    .splitlines()
    if line.strip()
]


def test_fixture_has_both_v2_cases() -> None:
    events = [frame["event"] for frame in FRAMES]
    assert "affect_state" in events, "缺少 affect_state 样例"
    assert "model_result" in events, "缺少空 labels 的 model_result 样例"


def test_transport_accepts_browser_extension_frames():
    for frame in FRAMES:
        validate_message("client", frame, CATALOG)
        assert parse_frame(json.dumps(frame), CATALOG) == (frame, None)


def test_required_affect_and_ranges():
    frame = next(item for item in FRAMES if item["event"] == "affect_state")
    with pytest.raises(ValueError, match="requires affect"):
        validate_message("client", {key: value for key, value in frame.items() if key != "affect"}, CATALOG)
    with pytest.raises(ValueError, match="out of range"):
        validate_message("client", dict(frame, affect=dict(frame["affect"], valence=1.1)), CATALOG)


def test_empty_labels_require_explicit_unknown():
    frame = next(item for item in FRAMES if item["event"] == "model_result")
    with pytest.raises(ValueError, match="requires model_version and labels"):
        validate_message("client", dict(frame, emission_status="ok"), CATALOG)
