"""B008 V001/V005 end-to-end across real frontend emissions and real transport.

The frontend side is the real startVision (main ESM and generated classic
Worker) behind the real bindDevices state machine, driven by the deterministic
Node harness in tests/vision_b008_emit_cli.mjs. Only MediaPipe inference, the
camera track and rAF are fixtures. The emitted vision.event frames are then
sent over a real Flask app + WebSocket transport to the real conversation
service and Media TTS adapter, so speech_rate and server-side adoption are the
actual product values rather than a re-implementation.
"""
from __future__ import annotations

import json
import math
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
    pytest.skip("node executable is required for the B008 frontend harness")


def emit_frontend(scenario, mode):
    node = _node_bin()
    completed = subprocess.run(
        [node, "tests/vision_b008_emit_cli.mjs", scenario, mode],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8", timeout=30,
    )
    assert completed.returncode == 0, (
        f"emit {scenario}/{mode} failed rc={completed.returncode}\n"
        f"stdout={completed.stdout[-2000:]}\nstderr={completed.stderr[-2000:]}"
    )
    return json.loads(completed.stdout.strip().splitlines()[-1])


def selected_frames(emitted):
    return [frame for frame in emitted["frames"]
            if frame.get("event") in ("affect_state", "unavailable")]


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


@contextmanager
def ws_connect(client, origin):
    cookie = client.get_cookie("session")
    ws = LocalWebSocket.connect(
        origin.replace("http:", "ws:") + "/ws/session",
        headers={"Origin": origin,
                 "Cookie": f"session={cookie.value}"})
    try:
        yield ws
    finally:
        if ws.connected:
            ws.close()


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
                 "Cookie": f"session={client.get_cookie('session').value}"})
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


@pytest.mark.parametrize("run", range(10))
def test_v001_calibration_frontend_frames_do_not_change_rate(run, tmp_path, monkeypatch):
    """Real frontend emissions during 0..1500 ms calibration never alter pacing."""
    mode = "main" if run % 2 == 0 else "worker"
    emitted = emit_frontend("calibration", mode)
    frames = selected_frames(emitted)
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / f"v001-{run}.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, f"v001-{run}", calls, lock)
        try:
            for frame in frames:
                send_vision(ws, sid, frame)
            _, turn_calls = run_turn(ws, sid, f"v001-{run}", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [1.0], (
                f"run {run} mode={mode}: calibration emissions changed speech rate: "
                f"frames={len(frames)} rates={turn_rates(turn_calls)}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"] is None, f"run {run}: calibration evidence adopted"
            assert ctx.get("_visual_pacing") is None
            assert ctx["affect_history"] == []
            assert ctx["affect_summary"] is None
            assert [item for item in ctx["observations"]
                    if item.get("quality") == "good"] == []
            assert ctx["decision_trace_sink"][-1]["strategy"]["delivery_hint"] is None
            assert client.get("/api/memories").json == {"items": []}
        finally:
            ws.close()
    # Record what the frontend actually emitted for the evidence trail; the
    # product fix must be zero frames through calibration completion (1500ms).
    assert frames == [], (
        f"run {run} mode={mode}: calibration period emitted {len(frames)} frames: "
        + json.dumps([(f.get("t_ms"), f.get("event"), f.get("quality")) for f in frames[:4]],
                     ensure_ascii=False)
    )


def test_v001_negative_control_old_frames_would_be_adopted(tmp_path, monkeypatch):
    """Without the frontend gate, the real transport adopts all 15 frames (0.85)."""
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / "v001-control.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, "v001-control", calls, lock)
        try:
            for index in range(15):
                frame = affect_frame(FIXTURE_FRAME, sid, seq=index, t_ms=index * 100)
                send_vision(ws, sid, frame)
            turn_messages, turn_calls = run_turn(ws, sid, "v001-control", INPUT_TEXT, calls, lock)
            errors = [m for m in turn_messages if m.get("type") == "error"]
            assert not errors, f"vision frames rejected: {errors}"
            assert turn_rates(turn_calls) == [0.85], (
                f"rates={turn_rates(turn_calls)} pacing={captured[-1].get('_visual_pacing')} "
                f"trace={captured[-1].get('decision_trace_sink')} "
                f"affect_state={captured[-1].get('affect_state')} "
                f"history={len(captured[-1].get('affect_history') or [])} calls={turn_calls}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"]["quality"] == "good"
            assert ctx["affect_state"]["captured_ms"] == 1400
            assert len(ctx["affect_history"]) == 15
            assert ctx["affect_summary"]["samples"] == 15
            assert ctx.get("_visual_pacing") == "unhurried"
            trace = ctx["decision_trace_sink"][-1]
            assert trace["strategy"]["speech_rate"] == "slow"
            assert {"type": "delivery_rule", "id": "fresh_visual_pacing"} in (
                trace["sentences"][0]["available_evidence"]
            )
            assert client.get("/api/memories").json == {"items": []}
        finally:
            ws.close()


@pytest.mark.parametrize("run", range(10))
def test_v005_expression_revoke_leaves_no_backend_residue(run, tmp_path, monkeypatch):
    """Low-light / no-face closing frame revokes on the wire; next turn is 1.0."""
    scenario = "smile-low" if run % 2 == 0 else "smile-noface"
    mode = "worker" if run % 2 == 0 else "main"
    emitted = emit_frontend(scenario, mode)
    frames = selected_frames(emitted)
    assert any(f.get("event") == "affect_state" and f.get("quality") == "good"
               and f.get("t_ms") == 1900 for f in frames), (
        f"run {run}: 1900ms smile state was not emitted: "
        + json.dumps([(f.get("t_ms"), f.get("event"), f.get("quality")) for f in frames[-8:]])
    )
    revokes = [f for f in frames
               if f.get("quality") != "good" or f.get("event") == "unavailable"]
    assert revokes and revokes[0]["t_ms"] == 2000, (
        f"run {run} scenario={scenario}: loss frame at 2000ms missing: "
        + json.dumps([(f.get("t_ms"), f.get("event"), f.get("quality")) for f in frames[-8:]])
    )
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / f"v005-{run}.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, f"v005-{run}", calls, lock)
        try:
            for frame in frames:
                send_vision(ws, sid, frame)
            _, turn_calls = run_turn(ws, sid, f"v005-{run}", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [1.0], (
                f"run {run} scenario={scenario}: revoked evidence still changed rate: "
                f"{turn_rates(turn_calls)}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"] is None, f"run {run}: revoked affect_state still stored"
            assert ctx.get("_visual_pacing") is None
            assert ctx["decision_trace_sink"][-1]["strategy"]["delivery_hint"] is None
            for observed in ctx["observations"]:
                if observed.get("event") == "affect_state":
                    assert observed.get("quality") != "good", (
                        f"run {run}: revoked good affect_state still in observations: {observed}"
                    )
                assert not any(str(event.get("kind", "")).startswith("smile")
                               for event in (observed.get("events") or []))
            adopted_good = [item for item in ctx["observations"]
                            if item.get("quality") == "good"]
            assert adopted_good == [], (
                f"run {run}: stale good observations survived revoke: {adopted_good}"
            )

            # Recovery: newer good evidence after the latest revoke is adopted again.
            # No-face emits a second tracker-level unavailable at 3100ms, so the
            # recovered frame must be newer than every frame already sent.
            max_seq = max(int(f.get("seq", -1)) for f in frames)
            max_t = max(int(f.get("t_ms", 0)) for f in frames)
            recovery_ms = max(3000, max_t + 100)
            good = affect_frame(FIXTURE_FRAME, sid, seq=max_seq + 1, t_ms=recovery_ms)
            send_vision(ws, sid, good)
            _, turn_calls = run_turn(ws, sid, f"v005-{run}-recover", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [0.85], (
                f"run {run}: newer good evidence was not adopted after revoke: "
                f"{turn_rates(turn_calls)}"
            )
            assert captured[-1]["affect_state"]["captured_ms"] == recovery_ms

            # A second loss revokes the recovered state as well.
            send_vision(ws, sid, {
                "seq": max_seq + 2, "t_ms": 4000, "event": "unavailable",
                "quality": "unavailable", "confidence": 0,
            })
            _, turn_calls = run_turn(ws, sid, f"v005-{run}-again", INPUT_TEXT, calls, lock)
            assert turn_rates(turn_calls) == [1.0]
            assert captured[-1]["affect_state"] is None
            assert client.get("/api/memories").json == {"items": []}
        finally:
            ws.close()
