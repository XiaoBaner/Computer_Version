"""B009 V007/V009/V011/V012 across real frontend emissions and real transport.

The frontend side is the real startVision (main ESM and generated classic
Worker) behind the real bindDevices state machine, driven by the deterministic
Node harness in tests/vision_b009_emit_cli.mjs. Only MediaPipe inference, the
camera track and rAF are fixtures. The emitted vision.event frames are then
sent over a real Flask app + WebSocket transport to the real conversation
service and Media TTS adapter, so speech_rate and server-side adoption are the
actual product values rather than a re-implementation.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import threading
import time
from contextlib import contextmanager
from pathlib import Path

import pytest
from simple_websocket import Client
from werkzeug.serving import make_server

from app import create_app
from app.media import Media
from conversation import service
from tools.replay_contract import CONTRACTS, validate_message

ROOT = Path(__file__).resolve().parents[2]
CATALOG = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))
FIXTURE_FRAME = json.loads(
    (ROOT / "vision/tests/fixtures/v2-frames.jsonl").read_text(encoding="utf-8").splitlines()[0]
)
REPLY = "我在听。"
INPUT_TEXT = "我想继续说。"


class LocalWebSocket(Client):
    def handshake(self):
        self.host = f"{self.host}:{self.port}"
        super().handshake()


def send(ws, sid, kind, **fields):
    message = dict(v=1, type=kind, session_id=sid, **fields)
    validate_message("client", message, CATALOG)
    ws.send(json.dumps(message))


def send_vision(ws, sid, frame):
    message = dict(frame)
    message.setdefault("v", 1)
    message["type"] = "vision.event"
    message["session_id"] = sid
    validate_message("client", message, CATALOG)
    ws.send(json.dumps(message))


def recv(ws, sid, timeout=5):
    raw = ws.receive(timeout=timeout)
    assert raw is not None, "timed out waiting for server event"
    message = json.loads(raw)
    validate_message("server", message, CATALOG)
    assert message["session_id"] == sid
    return message


def wait_until(predicate, timeout=5.0, interval=0.01):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(interval)
    return bool(predicate())


def _node_bin():
    candidates = [os.environ.get("PSYCHE_NODE"), shutil.which("node"),
                  "C:/Users/Administrator/AppData/Local/Temp/psyche-audit/node24/"
                  "node-v24.24.0-win-x64/node.exe"]
    for candidate in candidates:
        if candidate and Path(candidate).exists():
            return candidate
    pytest.skip("node executable is required for the B009 frontend harness")


def emit_frontend(scenario, mode):
    node = _node_bin()
    completed = subprocess.run(
        [node, "tests/vision_b009_emit_cli.mjs", scenario, mode],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", timeout=30,
    )
    assert completed.returncode == 0, (
        f"emit {scenario}/{mode} failed rc={completed.returncode}\n"
        f"stdout={completed.stdout[-2000:]}\nstderr={completed.stderr[-2000:]}"
    )
    return json.loads(completed.stdout.strip().splitlines()[-1])


def affect_frame(base, sid, *, seq, t_ms, quality="good", arousal=0.82, confidence=0.6):
    frame = json.loads(json.dumps(base))
    frame.update({
        "seq": seq, "t_ms": t_ms, "event": "affect_state", "quality": quality,
        "confidence": confidence,
    })
    frame["affect"] = {
        "valence": -0.2, "arousal": arousal, "confidence": 0.6,
        "source": "blendshape-au-v2",
    }
    frame.pop("session_id", None)
    frame.pop("labels", None)
    frame.pop("model_version", None)
    return frame


@contextmanager
def app_server(db_path, calls, lock):
    def synthesize(text, style, cancelled, speech_rate=1.0, voice=None, extra=""):
        with lock:
            calls.append({"text": text, "style": style, "speech_rate": speech_rate,
                          "voice": voice})
        if cancelled():
            return
        yield (b"\x01\x00" * 80, 16000)

    media = Media(synthesize=synthesize,
                  voices=({"id": "B", "name": "小红"},), default_voice="B")
    app = create_app({
        "TESTING": True, "SECRET_KEY": "t030-test-key",
        "MEMORY_DB": db_path, "AVATAR_ROOT": db_path.parent,
        "DIALOGUE_PROVIDER": False, "MEDIA": media, "VISION_ENABLED": True,
    })
    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    service.configure(
        store=app.extensions["psyche_memory"],
        generator=lambda _ctx: {"intent": "listen", "sentences": [REPLY],
                                "voice_style": "gentle", "memory_draft": None},
        reviewer=lambda _ctx, _cand: True, stream_generator=None,
    )
    try:
        yield app, f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        app.extensions["psyche_memory"].close()
        service.configure()


def snapshot_calls(calls, lock):
    with lock:
        return list(calls)


def open_session(client, origin, page, calls, lock):
    assert client.get("/").status_code == 200
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": page})
    assert response.status_code == 200
    sid = response.json["session_id"]
    ws = LocalWebSocket.connect(
        origin.replace("http:", "ws:") + "/ws/session",
        headers={"Origin": origin,
                 "Cookie": "session=" + client.get_cookie("session").value})
    start = len(snapshot_calls(calls, lock))
    send(ws, sid, "session.ready", audio_output=True, role="psyche", voice="B")
    shown = set()
    deadline = time.time() + 8
    while time.time() < deadline:
        message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
        if message["type"] == "reply.text" and message["sentence_id"] not in shown:
            text = message["text"]
            assert wait_until(
                lambda value=text: any(c["text"] == value
                                       for c in snapshot_calls(calls, lock)[start:]), 3), (
                f"greeting sentence never reached the adapter: {text}"
            )
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
            shown.add(message["sentence_id"])
        if message["type"] == "turn.state" and message["state"] == "ready":
            break
    else:
        raise AssertionError("greeting did not reach ready")
    assert len(shown) == 2
    return ws, sid


def run_turn(ws, sid, input_id, text, calls, lock, timeout=10):
    start = len(snapshot_calls(calls, lock))
    send(ws, sid, "input.text", input_id=input_id, text=text)
    collected, shown, target = [], set(), None
    deadline = time.time() + timeout
    while time.time() < deadline:
        message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
        collected.append(message)
        if message["type"] == "turn.state" and message.get("input_id") == input_id:
            target = message["turn_id"]
        if message["type"] == "reply.text" and message["sentence_id"] not in shown:
            value = message["text"]
            assert wait_until(
                lambda item=value: any(c["text"] == item
                                       for c in snapshot_calls(calls, lock)[start:]), 3), (
                f"sentence never reached the adapter: {value}"
            )
            send(ws, sid, "reply.playback", turn_id=message["turn_id"],
                 sentence_id=message["sentence_id"], state="shown", t_ms=10)
            shown.add(message["sentence_id"])
        if (target and message["type"] == "turn.state"
                and message["state"] == "ready"
                and message.get("turn_id") == target):
            break
    else:
        raise AssertionError(f"turn did not reach ready: {text}")
    assert target, "turn start state missing"
    return collected, snapshot_calls(calls, lock)[start:]


def capture_service_contexts(monkeypatch):
    captured = []
    real = service.respond

    def wrapper(ctx, text, cancelled):
        captured.append(ctx)
        return real(ctx, text, cancelled)

    monkeypatch.setattr(service, "respond", wrapper)
    return captured


def pin_clock(monkeypatch, now=1000.0):
    monkeypatch.setattr("app.transport.monotonic", lambda: now)
    monkeypatch.setattr("conversation.deadline.monotonic", lambda: now)
    monkeypatch.setattr("conversation.strategy.monotonic", lambda: now)
    return now


def turn_rates(turn_calls):
    return [call["speech_rate"] for call in turn_calls if call["text"] == REPLY]


def emitted_wire_frames(emitted):
    return [frame for frame in emitted["frames"]
            if frame.get("event") in ("affect_state", "unavailable", "model_result", "mouth_motion")]


@pytest.mark.parametrize("run", range(10))
def test_v007_low_quality_frame_is_not_adopted_by_backend(run, tmp_path, monkeypatch):
    """V007: good 2300ms suggestion, low-light mouth frame at 2400ms -> rate 1.0."""
    mode = "main" if run % 2 == 0 else "worker"
    emitted = emit_frontend("low-quality", mode)
    assert emitted["errors"] == []
    frames = emitted_wire_frames(emitted)
    good = [f for f in frames if f.get("t_ms") == 2300 and f.get("event") == "affect_state"]
    assert len(good) == 1 and good[0].get("quality") == "good", (
        f"run {run}: good 2300 affect_state missing: "
        + json.dumps([(f.get("t_ms"), f.get("event"), f.get("quality")) for f in frames[-6:]])
    )
    assert good[0]["affect"]["arousal"] >= 0.65 and good[0]["confidence"] >= 0.4
    assert [(f["t_ms"], f["event"], f["quality"], f["confidence"]) for f in frames
            if f["t_ms"] >= 2400] == [(2400, "unavailable", "unavailable", 0)], (
        f"run {run}: low-quality affirmative frame escaped: "
        + json.dumps([(f.get("t_ms"), f.get("event"), f.get("quality")) for f in frames[-6:]])
    )
    assert all(f.get("quality") != "low" for f in frames), (
        f"run {run}: low-quality verdict was forwarded: "
        + json.dumps([(f.get("t_ms"), f.get("event"), f.get("quality")) for f in frames])
    )
    low_debugs = [d for d in emitted["debugs"] if d["t_ms"] >= 2400]
    assert low_debugs and all(d["quality"] == "low" and "too_dark" in d["reasons"] for d in low_debugs), (
        f"run {run}: snapshot did not stay low: {low_debugs[:2]}"
    )
    low_states = [s for s in emitted["states"] if s["t_ms"] >= 2400]
    assert low_states and all(s["quality"] == "low" for s in low_states), (
        f"run {run}: state channel did not stay low: {low_states[:2]}"
    )

    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / f"v007-{run}.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, f"v007-{run}", calls, lock)
        try:
            for frame in frames:
                send_vision(ws, sid, frame)
            _, turn_calls = run_turn(ws, sid, f"v007-{run}", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [1.0], (
                f"run {run} mode={mode}: low-quality frame changed rate: "
                f"{turn_rates(turn_calls)}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"] is None, f"run {run}: old good state still live"
            assert ctx.get("_visual_pacing") is None
            assert ctx["decision_trace_sink"][-1]["strategy"]["delivery_hint"] is None
            assert [o for o in ctx["observations"] if o.get("quality") == "good"] == []
            assert all(o.get("event") != "mouth_motion" for o in ctx["observations"])
            assert client.get("/api/memories").json == {"items": []}
        finally:
            ws.close()


def test_v007_negative_control_good_only_would_be_adopted(tmp_path, monkeypatch):
    """Without the low-light revoke, the same good 2300ms frame yields 0.85."""
    emitted = emit_frontend("low-quality", "worker")
    frames = [f for f in emitted_wire_frames(emitted) if f["t_ms"] <= 2300]
    assert frames and all(f["quality"] == "good" for f in frames)
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / "v007-control.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, "v007-control", calls, lock)
        try:
            for frame in frames:
                send_vision(ws, sid, frame)
            _, turn_calls = run_turn(ws, sid, "v007-control", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [0.85], (
                f"control rates={turn_rates(turn_calls)} calls={turn_calls}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"]["captured_ms"] == 2300
            assert ctx["affect_state"]["quality"] == "good"
            assert ctx.get("_visual_pacing") == "unhurried"
            assert ctx["decision_trace_sink"][-1]["strategy"]["delivery_hint"] == "unhurried"
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(10))
def test_v009_recalibration_revokes_old_suggestion_before_new_baseline(run, tmp_path, monkeypatch):
    """V009: 5 drifting face frames -> one recalibration, immediate revoke, rate 1.0."""
    mode = "main" if run % 2 == 0 else "worker"
    emitted = emit_frontend("recalibrate", mode)
    assert emitted["errors"] == []
    assert emitted["calibrationAt"] == [1500]
    assert emitted["staleEvents"] == [{"t": 2100, "reasons": ["lighting_changed"]}], (
        f"run {run}: drift reason/recalibration count: {emitted['staleEvents']}"
    )
    frames = emitted_wire_frames(emitted)
    good = [f for f in frames
            if f.get("event") == "affect_state" and f.get("quality") == "good"]
    assert good and all(f["t_ms"] <= 2000 for f in good), (
        f"run {run}: affirmative frame after stale trigger: {good[-3:]}"
    )
    assert any(f["affect"]["arousal"] >= 0.65 and f["confidence"] >= 0.4 for f in good)
    at_trigger = [f for f in frames if f.get("t_ms") == 2100]
    assert [(f["event"], f["quality"], f["confidence"]) for f in at_trigger] == [
        ("unavailable", "unavailable", 0)
    ], f"run {run}: trigger frame must carry only protocol revoke: {at_trigger}"
    assert all(f["t_ms"] <= 2100 for f in frames), (
        f"run {run}: affirmative frame during recalibration: {[f for f in frames if f['t_ms'] > 2100]}"
    )
    trigger_snapshot = [d for d in emitted["debugs"] if d["t_ms"] == 2100][-1]
    assert trigger_snapshot["stale"] is True
    assert trigger_snapshot["eligible"] is False
    assert trigger_snapshot["calibrating"] is True
    assert trigger_snapshot["staleReasons"] == ["lighting_changed"]

    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / f"v009-{run}.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, f"v009-{run}", calls, lock)
        try:
            for frame in frames:
                send_vision(ws, sid, frame)
            _, turn_calls = run_turn(ws, sid, f"v009-{run}", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [1.0], (
                f"run {run} mode={mode}: old suggestion survived recalibration: "
                f"{turn_rates(turn_calls)}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"] is None, f"run {run}: old affect_state still live"
            assert ctx.get("_visual_pacing") is None
            assert ctx["decision_trace_sink"][-1]["strategy"]["delivery_hint"] is None
            assert [o for o in ctx["observations"] if o.get("quality") == "good"] == []
            assert all(o.get("captured_ms", 0) <= 2100 for o in ctx["observations"])
            assert client.get("/api/memories").json == {"items": []}
        finally:
            ws.close()


def test_v009_negative_control_good_frames_alone_keep_visual_pacing(tmp_path, monkeypatch):
    """Without the drift, the same pre-2100 frames yield 0.85."""
    emitted = emit_frontend("recalibrate", "worker")
    frames = [f for f in emitted_wire_frames(emitted) if f["t_ms"] <= 2000]
    assert frames and all(f["quality"] == "good" for f in frames)
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / "v009-control.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, "v009-control", calls, lock)
        try:
            for frame in frames:
                send_vision(ws, sid, frame)
            _, turn_calls = run_turn(ws, sid, "v009-control", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [0.85], (
                f"control rates={turn_rates(turn_calls)} calls={turn_calls}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"]["captured_ms"] == 2000
            assert ctx.get("_visual_pacing") == "unhurried"
            assert ctx["decision_trace_sink"][-1]["strategy"]["delivery_hint"] == "unhurried"
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(10))
def test_v011_same_timestamp_orders_and_earlier_good_cannot_revive_evidence(run, tmp_path, monkeypatch):
    """V011: good/unavailable at the same t_ms in both orders plus earlier good -> 1.0."""
    good_first = run % 2 == 0
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / f"v011-{run}.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, f"v011-{run}", calls, lock)
        try:
            good = affect_frame(FIXTURE_FRAME, sid, seq=0, t_ms=2000, arousal=0.82, confidence=0.6)
            unavailable = {
                "seq": 1, "t_ms": 2000, "event": "unavailable",
                "quality": "unavailable", "confidence": 0,
            }
            earlier = affect_frame(FIXTURE_FRAME, sid, seq=2, t_ms=1500, arousal=0.9, confidence=0.75)
            earlier2 = affect_frame(FIXTURE_FRAME, sid, seq=3, t_ms=1000, arousal=0.9, confidence=0.75)
            if good_first:
                frames = [good, unavailable, earlier, earlier2]
            else:
                unavailable = {**unavailable, "seq": 0}
                frames = [unavailable, {**good, "seq": 1}, {**earlier, "seq": 2}, {**earlier2, "seq": 3}]
            for frame in frames:
                send_vision(ws, sid, frame)
            _, turn_calls = run_turn(ws, sid, f"v011-{run}", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [1.0], (
                f"run {run} order={'good-first' if good_first else 'unavailable-first'}: "
                f"revoked/earlier evidence revived: {turn_rates(turn_calls)}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"] is None, (
                f"run {run}: revoked good state still live: {ctx['affect_state']}"
            )
            assert ctx.get("_visual_pacing") is None
            assert ctx["decision_trace_sink"][-1]["strategy"]["delivery_hint"] is None
            assert [(o.get("event"), o.get("quality"), o.get("captured_ms"))
                    for o in ctx["observations"]] == [("unavailable", "unavailable", 2000)], (
                f"run {run}: earlier/stale good observations survived: {ctx['observations']}"
            )
            assert all(o.get("quality") != "good" for o in ctx["observations"])
            assert client.get("/api/memories").json == {"items": []}
        finally:
            ws.close()


def test_v011_negative_control_good_only_is_adopted(tmp_path, monkeypatch):
    """Without the revoke, the same t=2000 good frame changes rate to 0.85."""
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / "v011-control.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, "v011-control", calls, lock)
        try:
            send_vision(ws, sid, affect_frame(FIXTURE_FRAME, sid, seq=0, t_ms=2000,
                                              arousal=0.82, confidence=0.6))
            _, turn_calls = run_turn(ws, sid, "v011-control", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [0.85]
            assert captured[-1]["affect_state"]["captured_ms"] == 2000
            assert captured[-1].get("_visual_pacing") == "unhurried"
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(10))
def test_v012_late_old_revoke_keeps_newer_state_and_clears_older_evidence(run, tmp_path, monkeypatch):
    """V012: newer t=3000 retained, older <=2000 evidence cleared by late high-seq revoke."""
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / f"v012-{run}.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, f"v012-{run}", calls, lock)
        try:
            old_affect = affect_frame(FIXTURE_FRAME, sid, seq=0, t_ms=1000, arousal=0.5, confidence=0.5)
            old_mouth = {"seq": 1, "t_ms": 1500, "event": "mouth_motion",
                         "quality": "good", "confidence": 0.8}
            old_model = {"seq": 2, "t_ms": 1800, "event": "model_result",
                         "quality": "good", "confidence": 0.8, "model_version": "old-v1",
                         "labels": [{"label_id": "neutral", "score": 0.8}]}
            new_affect = affect_frame(FIXTURE_FRAME, sid, seq=3, t_ms=3000, arousal=0.82, confidence=0.6)
            new_mouth = {"seq": 4, "t_ms": 3500, "event": "mouth_motion",
                         "quality": "good", "confidence": 0.8}
            late_revoke = {"seq": 5, "t_ms": 2000, "event": "unavailable",
                           "quality": "unavailable", "confidence": 0}
            for frame in [old_affect, old_mouth, old_model, new_affect, new_mouth, late_revoke]:
                send_vision(ws, sid, frame)
            _, turn_calls = run_turn(ws, sid, f"v012-{run}", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [0.85], (
                f"run {run}: newer t=3000 state was erased by old revoke: {turn_rates(turn_calls)}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"] is not None, f"run {run}: newer affect_state lost"
            assert ctx["affect_state"]["captured_ms"] == 3000
            assert ctx["affect_state"]["quality"] == "good"
            assert ctx.get("_visual_pacing") == "unhurried"
            assert ctx["decision_trace_sink"][-1]["strategy"]["delivery_hint"] == "unhurried"
            assert [(item.get("captured_ms")) for item in ctx["affect_history"]] == [1000, 3000], (
                f"run {run}: affect history length/latest changed: {ctx['affect_history']}"
            )
            assert ctx["affect_summary"]["samples"] == 2
            assert ctx["affect_summary"]["end_ms"] == 3000
            assert [(o.get("event"), o.get("captured_ms")) for o in ctx["observations"]] == [
                ("unavailable", 2000), ("mouth_motion", 3500),
            ], f"run {run}: old evidence not cleared or newer observation lost: {ctx['observations']}"
            assert all(o.get("captured_ms", 0) > 2000 or o.get("event") == "unavailable"
                       for o in ctx["observations"])
            assert client.get("/api/memories").json == {"items": []}
        finally:
            ws.close()


def test_v012_negative_control_old_revoke_without_newer_frame_clears_old(tmp_path, monkeypatch):
    """Without a newer frame the same late revoke clears the old t=1000 evidence (1.0)."""
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / "v012-control.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, "v012-control", calls, lock)
        try:
            old_affect = affect_frame(FIXTURE_FRAME, sid, seq=0, t_ms=1000, arousal=0.82, confidence=0.6)
            old_mouth = {"seq": 1, "t_ms": 1500, "event": "mouth_motion",
                         "quality": "good", "confidence": 0.8}
            late_revoke = {"seq": 2, "t_ms": 2000, "event": "unavailable",
                           "quality": "unavailable", "confidence": 0}
            for frame in [old_affect, old_mouth, late_revoke]:
                send_vision(ws, sid, frame)
            _, turn_calls = run_turn(ws, sid, "v012-control", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [1.0]
            ctx = captured[-1]
            assert ctx["affect_state"] is None
            assert ctx.get("_visual_pacing") is None
            assert [(o.get("event"), o.get("captured_ms")) for o in ctx["observations"]] == [
                ("unavailable", 2000),
            ]
        finally:
            ws.close()
