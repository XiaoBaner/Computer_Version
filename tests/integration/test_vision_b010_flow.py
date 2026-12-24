"""B010 V014: saved fast speech preference vs explicit slow with valid vision.

Real Flask app + WebSocket transport + MemoryStore + Media adapter spy.  The
vision frames are validated against the real event catalog, delivered over the
real transport into the real conversation service, and the speech_rate seen at
the TTS adapter is the product's actual value for each turn.  Memory readback is
the real /api/memories endpoint.
"""
from __future__ import annotations

import json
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
SAVE_TEXT = "记住说话快一点"
SAVE_PHRASE = "说话快一点"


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


def memory_items(client):
    response = client.get("/api/memories")
    assert response.status_code == 200
    return response.json["items"]


@pytest.mark.parametrize("run", range(10))
def test_v014_saved_fast_and_explicit_slow_override_visual_without_visual_memory(run, tmp_path, monkeypatch):
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / f"v014-{run}.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, f"v014-{run}", calls, lock)
        try:
            # 1) Save an explicit fast speech preference; read it back from the real API.
            saved_messages, _ = run_turn(ws, sid, f"v014-{run}-save", SAVE_TEXT, calls, lock)
            assert any(m["type"] == "memory.saved" for m in saved_messages), (
                f"run {run}: saved preference missing: {saved_messages}"
            )
            saved_items = memory_items(client)
            assert [(item["kind"], item["text"]) for item in saved_items] == [
                ("preference", SAVE_PHRASE)
            ], f"run {run}: saved preference readback {saved_items}"
            memories_after_save = json.loads(json.dumps(saved_items))

            # 2) Valid good high-arousal visual suggestion + ordinary greeting.
            # Saved fast must win (1.15) even though vision suggests unhurried.
            send_vision(ws, sid, affect_frame(FIXTURE_FRAME, sid, seq=1, t_ms=2300))
            greeting_messages, greeting_calls = run_turn(
                ws, sid, f"v014-{run}-pref", "今天怎么样？", calls, lock)
            assert turn_rates(greeting_calls) == [1.15], (
                f"run {run}: saved fast must win over visual: rates={turn_rates(greeting_calls)} "
                f"calls={greeting_calls}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"] is not None, f"run {run}: valid visual suggestion not delivered"
            assert ctx["affect_state"]["quality"] == "good"
            assert ctx["affect_state"]["captured_ms"] == 2300
            assert ctx.get("_visual_pacing") is None, f"run {run}: visual overrode saved preference"
            assert ctx["decision_trace_sink"][-1]["strategy"]["speech_rate"] == "fast"
            assert ctx["decision_trace_sink"][-1]["strategy"]["delivery_hint"] is None
            refs = [
                ref for sentence in ctx["decision_trace_sink"][-1]["sentences"]
                for ref in sentence.get("available_evidence", [])
            ]
            assert not any(ref.get("id") == "fresh_visual_pacing" for ref in refs), (
                f"run {run}: fresh visual pacing evidence leaked into preference turn: {refs}"
            )
            assert not any(m["type"] == "memory.saved" for m in greeting_messages), (
                f"run {run}: vision turn wrote memory"
            )
            assert memory_items(client) == memories_after_save, (
                f"run {run}: vision turn changed memories: {memory_items(client)}"
            )

            # 3) Current-turn explicit slow + valid vision suggestion: explicit slow
            # wins for this turn only (0.85), saved memory is untouched.
            send_vision(ws, sid, affect_frame(FIXTURE_FRAME, sid, seq=2, t_ms=2600))
            slow_messages, slow_calls = run_turn(
                ws, sid, f"v014-{run}-slow", "这轮慢一点", calls, lock)
            slow_rates = [call["speech_rate"] for call in slow_calls]
            assert slow_rates == [0.85], (
                f"run {run}: explicit slow must win current turn: rates={slow_rates} "
                f"calls={slow_calls}"
            )
            assert any(call["speech_rate"] == 0.85 for call in slow_calls)
            ctx = captured[-1]
            assert ctx.get("_visual_pacing") is None
            trace = ctx["decision_trace_sink"][-1]
            # The explicit speed command is handled by the deterministic server
            # correction rule; the adapter above already shows its 0.85 rate.
            assert trace["rule"] == "correction"
            assert trace["strategy"]["scene"] == "correction"
            assert trace.get("strategy", {}).get("delivery_hint") is None
            refs = [
                ref for sentence in trace["sentences"]
                for ref in sentence.get("available_evidence", [])
            ]
            assert not any(ref.get("id") == "fresh_visual_pacing" for ref in refs)
            assert not any(m["type"] == "memory.saved" for m in slow_messages), (
                f"run {run}: explicit slow turn wrote memory"
            )
            assert memory_items(client) == memories_after_save, (
                f"run {run}: explicit slow turn changed memories: {memory_items(client)}"
            )
        finally:
            ws.close()


def test_v014_negative_control_visual_suggestion_alone_is_slow_and_writes_no_memory(tmp_path, monkeypatch):
    """Without any saved preference, the same visual suggestion yields 0.85 and no memory."""
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(tmp_path / "v014-control.sqlite", calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, "v014-control", calls, lock)
        try:
            assert memory_items(client) == []
            send_vision(ws, sid, affect_frame(FIXTURE_FRAME, sid, seq=1, t_ms=2300))
            messages, turn_calls = run_turn(
                ws, sid, "v014-control-turn", "今天怎么样？", calls, lock)
            assert turn_rates(turn_calls) == [0.85], (
                f"control rates={turn_rates(turn_calls)} calls={turn_calls}"
            )
            ctx = captured[-1]
            assert ctx["affect_state"]["captured_ms"] == 2300
            assert ctx.get("_visual_pacing") == "unhurried"
            trace = ctx["decision_trace_sink"][-1]
            assert trace["strategy"]["speech_rate"] == "slow"
            assert trace["strategy"]["delivery_hint"] == "unhurried"
            assert not any(m["type"] == "memory.saved" for m in messages)
            assert memory_items(client) == [], "visual suggestion must not create a long-term memory"
        finally:
            ws.close()
