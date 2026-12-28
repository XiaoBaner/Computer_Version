"""B011 V022: two live sessions, one never opens the camera.

Real Flask app + WebSocket transport + conversation service + MemoryStore +
Media TTS adapter spy.  Session A sends a valid visual sequence (affect_state
plus a good mouth_motion) over the real event catalog; session B never sends a
vision event and sends the same text.  B must always equal the no-camera
baseline (rate 1.0, no attentive expression, no visual pacing evidence, no
visual observations).  A is affected while its camera is open (rate 0.85,
attentive expression, fresh_visual_pacing) and returns to the same baseline
after the camera-close revocation frame.  Session state, TTS rates and SQLite
storage deltas are recorded for both sessions.
"""
from __future__ import annotations

import json
import sqlite3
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
# A question requires a substantive reply. Rotating fallback greetings would
# change the audio fingerprint independently of camera state.
REPLY = "今天能和你聊天，我很开心。"
TEXT = "今天怎么样？"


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


def motion_event(*, seq, t_ms, confidence=0.8):
    return {"seq": seq, "t_ms": t_ms, "event": "mouth_motion",
            "quality": "good", "confidence": confidence}


def unavailable_event(*, seq, t_ms):
    return {"seq": seq, "t_ms": t_ms, "event": "unavailable",
            "quality": "unavailable", "confidence": 0}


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


def connect_ws(client, origin):
    return LocalWebSocket.connect(
        origin.replace("http:", "ws:") + "/ws/session",
        headers={"Origin": origin,
                 "Cookie": "session=" + client.get_cookie("session").value})


def await_greeting(ws, sid, calls, lock):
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


def await_reconnect(ws, sid, timeout=5):
    deadline = time.time() + timeout
    while time.time() < deadline:
        message = recv(ws, sid, timeout=max(0.05, deadline - time.time()))
        if message["type"] == "turn.state" and message["state"] == "ready":
            assert message.get("reason") == "reconnected", (
                f"reconnect ready carried unexpected reason: {message}")
            return
    raise AssertionError("reconnected session did not reach ready")


def open_session(client, origin, page, calls, lock):
    assert client.get("/").status_code == 200
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": page})
    assert response.status_code == 200
    sid = response.json["session_id"]
    ws = connect_ws(client, origin)
    await_greeting(ws, sid, calls, lock)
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


def back_ctx(captured, sid, before):
    matches = [ctx for ctx in captured[before:] if ctx["session_id"] == sid]
    assert matches, f"no captured service context for session {sid}"
    return matches[-1]


def attentive(messages):
    return [m for m in messages if m["type"] == "turn.state" and m.get("expression") == "attentive"]


def evidence_refs(ctx):
    trace = ctx["decision_trace_sink"][-1]
    return [
        (ref.get("type"), ref.get("id"))
        for sentence in trace["sentences"]
        for ref in sentence.get("available_evidence", [])
        if ref.get("type") != "user_turn"
    ]


def functional_fingerprint(messages, turn_calls, ctx):
    """Observable reply behaviour for one turn (no per-turn ids or lifetimes)."""
    trace = ctx["decision_trace_sink"][-1]
    return {
        "rates": turn_rates(turn_calls),
        "calls": [(call["text"], call["style"], call["speech_rate"]) for call in turn_calls],
        "rule": trace["rule"],
        "outcome": trace["outcome"],
        "strategy": trace["strategy"],
        "evidence": evidence_refs(ctx),
        "pacing": ctx.get("_visual_pacing"),
        "affect_state": ctx["affect_state"],
        "attentive": bool(attentive(messages)),
        "states": [m["state"] for m in messages if m["type"] == "turn.state"],
    }


def storage_snapshot(db_path):
    connection = sqlite3.connect(str(db_path))
    try:
        tables = [row[0] for row in connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")]
        return {table: connection.execute(f'SELECT COUNT(*) FROM "{table}"').fetchone()[0]
                for table in tables}
    finally:
        connection.close()


def assert_baseline(messages, turn_calls, ctx, label):
    assert turn_rates(turn_calls) == [1.0], (
        f"{label}: no-camera baseline rate changed: {turn_rates(turn_calls)} calls={turn_calls}")
    assert ctx["affect_state"] is None, f"{label}: affect_state leaked: {ctx['affect_state']}"
    assert ctx["affect_history"] == [], f"{label}: affect_history leaked: {ctx['affect_history']}"
    assert ctx["affect_summary"] is None, f"{label}: affect_summary leaked: {ctx['affect_summary']}"
    assert ctx["observations"] == [], f"{label}: observations leaked: {ctx['observations']}"
    assert ctx.get("_visual_pacing") is None, f"{label}: visual pacing leaked"
    trace = ctx["decision_trace_sink"][-1]
    assert trace["strategy"]["speech_rate"] == "normal", f"{label}: strategy={trace['strategy']}"
    assert trace["strategy"].get("delivery_hint") is None, f"{label}: delivery_hint leaked"
    assert all(ref[0] != "delivery_rule" for ref in evidence_refs(ctx)), (
        f"{label}: visual delivery evidence leaked: {evidence_refs(ctx)}")
    assert not attentive(messages), f"{label}: attentive expression leaked to no-camera session"


def assert_visual_turn(messages, turn_calls, ctx, captured_ms, label):
    assert turn_rates(turn_calls) == [0.85], (
        f"{label}: visual turn rate={turn_rates(turn_calls)} calls={turn_calls}")
    state = ctx["affect_state"]
    assert state is not None and state["quality"] == "good", f"{label}: no fresh good state: {state}"
    assert state["captured_ms"] == captured_ms, f"{label}: captured_ms={state['captured_ms']}"
    assert ctx.get("_visual_pacing") == "unhurried", f"{label}: pacing not recorded"
    trace = ctx["decision_trace_sink"][-1]
    assert trace["strategy"]["speech_rate"] == "slow", f"{label}: strategy={trace['strategy']}"
    assert trace["strategy"].get("delivery_hint") == "unhurried", f"{label}: hint={trace['strategy']}"
    assert any(ref[0] == "delivery_rule" and ref[1] == "fresh_visual_pacing"
               for ref in evidence_refs(ctx)), f"{label}: missing fresh_visual_pacing"
    assert attentive(messages), f"{label}: camera session missing attentive expression"
    assert any(o.get("quality") == "good" and o.get("captured_ms") == captured_ms
               for o in ctx["observations"]), (
        f"{label}: good observation missing: {ctx['observations']}")


def assert_closed_baseline(messages, turn_calls, ctx, baseline, label):
    """After the close revocation frame A behaves exactly like the no-camera baseline."""
    fingerprint = functional_fingerprint(messages, turn_calls, ctx)
    assert fingerprint == baseline, (
        f"{label}: closed session differs from no-camera baseline:\n"
        f"closed={fingerprint}\nbaseline={baseline}")
    assert turn_rates(turn_calls) == [1.0], f"{label}: closed rate {turn_rates(turn_calls)}"
    assert ctx["affect_state"] is None, f"{label}: affect_state survived close: {ctx['affect_state']}"
    assert ctx.get("_visual_pacing") is None, f"{label}: visual pacing survived close"
    assert not attentive(messages), f"{label}: attentive expression survived close"
    assert [(o.get("event"), o.get("quality")) for o in ctx["observations"]] == [
        ("unavailable", "unavailable")], (
        f"{label}: good/recent observations survived close: {ctx['observations']}")


@pytest.mark.parametrize("run", range(10))
def test_v022_two_sessions_never_share_expression_rate_or_storage(run, tmp_path, monkeypatch):
    variant = ("same_user_interleaved", "separate_users_interleaved", "reopen_close_cycle")[run % 3]
    db_path = tmp_path / f"v022-{run}.sqlite"
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(db_path, calls, lock) as (app, origin):
        store = app.extensions["psyche_memory"]
        captured = capture_service_contexts(monkeypatch)
        client_a = app.test_client()
        client_b = app.test_client() if variant == "separate_users_interleaved" else client_a
        ws_a, sid_a = open_session(client_a, origin, f"v022-{run}-A", calls, lock)
        ws_b, sid_b = open_session(client_b, origin, f"v022-{run}-B", calls, lock)
        assert sid_a != sid_b, f"run {run}: two pages collapsed into one session {sid_a}"
        initial_snapshot = storage_snapshot(db_path)
        # The two sessions start from clean, empty memory namespaces for their texts.
        assert client_a.get("/api/memories").json == {"items": []}
        assert client_b.get("/api/memories").json == {"items": []}
        try:
            # 1) B never opens the camera: capture B's own no-camera baseline.
            mark = len(captured)
            b0_messages, b0_calls = run_turn(ws_b, sid_b, f"v022-{run}-b0", TEXT, calls, lock)
            ctx_b0 = back_ctx(captured, sid_b, mark)
            assert_baseline(b0_messages, b0_calls, ctx_b0, f"run {run} B baseline")
            baseline = functional_fingerprint(b0_messages, b0_calls, ctx_b0)
            assert baseline["rates"] == [1.0] and baseline["attentive"] is False
            user_b = ctx_b0["user_id"]
            storage_after_b0 = storage_snapshot(db_path)

            # 2) A opens the camera and streams a valid visual sequence: affect
            # suggestion + good mouth motion (drives attentive expression).
            send_vision(ws_a, sid_a, affect_frame(FIXTURE_FRAME, sid_a, seq=0, t_ms=2300))
            send_vision(ws_a, sid_a, motion_event(seq=1, t_ms=2300))
            # Vision events alone must not write anything to storage.
            assert storage_snapshot(db_path) == initial_snapshot, (
                f"run {run}: vision frames wrote storage: {storage_snapshot(db_path)} vs {initial_snapshot}")

            mark = len(captured)
            a_messages, a_calls = run_turn(ws_a, sid_a, f"v022-{run}-a1", TEXT, calls, lock)
            ctx_a1 = back_ctx(captured, sid_a, mark)
            assert_visual_turn(a_messages, a_calls, ctx_a1, 2300, f"run {run} A vision")
            user_a = ctx_a1["user_id"]
            if variant == "separate_users_interleaved":
                assert user_a != user_b, f"run {run}: separate clients share one user"
            else:
                assert user_a == user_b, f"run {run}: same client expected one user"
            # A's visual observations never bleed into B's context or storage.
            mark = len(captured)
            b1_messages, b1_calls = run_turn(ws_b, sid_b, f"v022-{run}-b1", TEXT, calls, lock)
            ctx_b1 = back_ctx(captured, sid_b, mark)
            assert_baseline(b1_messages, b1_calls, ctx_b1, f"run {run} B during A vision")
            assert functional_fingerprint(b1_messages, b1_calls, ctx_b1) == baseline, (
                f"run {run}: B during A vision differs from its own baseline")

            if variant == "reopen_close_cycle":
                # A closes the camera; the real close path sends an unavailable
                # revocation frame and A returns to baseline.
                send_vision(ws_a, sid_a, unavailable_event(seq=2, t_ms=3000))
                mark = len(captured)
                a_closed_messages, a_closed_calls = run_turn(
                    ws_a, sid_a, f"v022-{run}-a-closed", TEXT, calls, lock)
                ctx_a_closed = back_ctx(captured, sid_a, mark)
                assert_closed_baseline(a_closed_messages, a_closed_calls, ctx_a_closed,
                                       baseline, f"run {run} A after close")
                # B still equals baseline after A's camera was closed.
                mark = len(captured)
                b2_messages, b2_calls = run_turn(ws_b, sid_b, f"v022-{run}-b2", TEXT, calls, lock)
                ctx_b2 = back_ctx(captured, sid_b, mark)
                assert_baseline(b2_messages, b2_calls, ctx_b2, f"run {run} B after A close")
                assert functional_fingerprint(b2_messages, b2_calls, ctx_b2) == baseline
                # A reopens the camera (later t_ms/seq): vision works again, only for A.
                send_vision(ws_a, sid_a, affect_frame(FIXTURE_FRAME, sid_a, seq=3, t_ms=4000))
                send_vision(ws_a, sid_a, motion_event(seq=4, t_ms=4000))
                mark = len(captured)
                a_reopen_messages, a_reopen_calls = run_turn(
                    ws_a, sid_a, f"v022-{run}-a-reopen", TEXT, calls, lock)
                ctx_a_reopen = back_ctx(captured, sid_a, mark)
                assert_visual_turn(a_reopen_messages, a_reopen_calls, ctx_a_reopen, 4000,
                                   f"run {run} A reopened vision")
                mark = len(captured)
                b3_messages, b3_calls = run_turn(ws_b, sid_b, f"v022-{run}-b3", TEXT, calls, lock)
                ctx_b3 = back_ctx(captured, sid_b, mark)
                assert_baseline(b3_messages, b3_calls, ctx_b3, f"run {run} B during reopened A vision")
                assert functional_fingerprint(b3_messages, b3_calls, ctx_b3) == baseline
                # Second close returns A to the same baseline again.
                send_vision(ws_a, sid_a, unavailable_event(seq=5, t_ms=4600))
                mark = len(captured)
                a_closed2_messages, a_closed2_calls = run_turn(
                    ws_a, sid_a, f"v022-{run}-a-closed2", TEXT, calls, lock)
                ctx_a_closed2 = back_ctx(captured, sid_a, mark)
                assert_closed_baseline(a_closed2_messages, a_closed2_calls, ctx_a_closed2,
                                       baseline, f"run {run} A after second close")
            else:
                # A closes the camera (unavailable revocation at a later t_ms).
                send_vision(ws_a, sid_a, unavailable_event(seq=2, t_ms=3000))
                mark = len(captured)
                a_closed_messages, a_closed_calls = run_turn(
                    ws_a, sid_a, f"v022-{run}-a-closed", TEXT, calls, lock)
                ctx_a_closed = back_ctx(captured, sid_a, mark)
                assert_closed_baseline(a_closed_messages, a_closed_calls, ctx_a_closed,
                                       baseline, f"run {run} A after close")
                # B remains equal to the no-camera baseline after A closes.
                mark = len(captured)
                b2_messages, b2_calls = run_turn(ws_b, sid_b, f"v022-{run}-b2", TEXT, calls, lock)
                ctx_b2 = back_ctx(captured, sid_b, mark)
                assert_baseline(b2_messages, b2_calls, ctx_b2, f"run {run} B after A close")
                assert functional_fingerprint(b2_messages, b2_calls, ctx_b2) == baseline, (
                    f"run {run}: B after A close differs from baseline")

            # 3) Storage delta: ordinary/visual turns wrote no memories and no
            # per-session summaries; every table count equals the initial snapshot
            # and A/B contributed the same (zero) delta.
            final_snapshot = storage_snapshot(db_path)
            assert final_snapshot == initial_snapshot, (
                f"run {run}: storage changed: {final_snapshot} vs {initial_snapshot}")
            assert storage_after_b0 == initial_snapshot, (
                f"run {run}: B baseline turn wrote storage: {storage_after_b0}")
            assert store.list_memories(user_a) == [], f"run {run}: A vision wrote a memory"
            assert store.list_memories(user_b) == [], f"run {run}: B wrote a memory"
            assert store.read_summary(user_a, sid_a) is None
            assert store.read_summary(user_b, sid_b) is None
            assert client_a.get("/api/memories").json == {"items": []}
            assert client_b.get("/api/memories").json == {"items": []}
            # Session A/B contexts recorded by the service are distinct sessions.
            assert {ctx["session_id"] for ctx in captured} == {sid_a, sid_b}
        finally:
            ws_a.close()
            ws_b.close()


def test_v022_baseline_reference_without_any_camera(tmp_path, monkeypatch):
    """Reference: a never-camera session repeats the same text identically."""
    db_path = tmp_path / "v022-reference.sqlite"
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(db_path, calls, lock) as (app, origin):
        store = app.extensions["psyche_memory"]
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, "v022-reference", calls, lock)
        initial = storage_snapshot(db_path)
        try:
            fingerprints = []
            for index in range(3):
                mark = len(captured)
                messages, turn_calls = run_turn(
                    ws, sid, f"v022-ref-{index}", TEXT, calls, lock)
                ctx = back_ctx(captured, sid, mark)
                assert_baseline(messages, turn_calls, ctx, f"reference turn {index}")
                fingerprints.append(functional_fingerprint(messages, turn_calls, ctx))
            assert fingerprints[0] == fingerprints[1] == fingerprints[2], (
                f"no-camera baseline is unstable across turns: {fingerprints}")
            assert turn_rates(turn_calls) == [1.0]
            assert storage_snapshot(db_path) == initial
            assert store.read_summary(ctx["user_id"], sid) is None
            assert client.get("/api/memories").json == {"items": []}
        finally:
            ws.close()


def test_v022_negative_control_vision_effective_and_close_revokes(tmp_path, monkeypatch):
    """Control: the same text IS sensitive to vision and the close frame revokes it.

    Without this control, B's equality with baseline could be vacuous.  Also
    separates the two channels: affect_state alone changes only the rate (0.85)
    without the attentive expression, and the good mouth_motion alone drives
    attentive without changing the rate.
    """
    db_path = tmp_path / "v022-control.sqlite"
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(db_path, calls, lock) as (app, origin):
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws, sid = open_session(client, origin, "v022-control", calls, lock)
        try:
            # Baseline without any camera.
            mark = len(captured)
            messages, turn_calls = run_turn(ws, sid, "v022-control-0", TEXT, calls, lock)
            ctx = back_ctx(captured, sid, mark)
            assert_baseline(messages, turn_calls, ctx, "control baseline")
            baseline = functional_fingerprint(messages, turn_calls, ctx)

            # Good mouth motion only: attentive expression, rate stays 1.0.
            send_vision(ws, sid, motion_event(seq=0, t_ms=2300))
            mark = len(captured)
            messages, turn_calls = run_turn(ws, sid, "v022-control-1", TEXT, calls, lock)
            ctx = back_ctx(captured, sid, mark)
            assert turn_rates(turn_calls) == [1.0]
            assert ctx.get("_visual_pacing") is None
            assert ctx["affect_state"] is None
            assert attentive(messages), "good motion must drive attentive expression"

            # Close camera: revocation clears the motion channel back to baseline.
            send_vision(ws, sid, unavailable_event(seq=1, t_ms=2400))
            mark = len(captured)
            messages, turn_calls = run_turn(ws, sid, "v022-control-2", TEXT, calls, lock)
            ctx = back_ctx(captured, sid, mark)
            assert_closed_baseline(messages, turn_calls, ctx, baseline, "control closed after motion")

            # Affect state only: rate 0.85, no attentive expression.
            send_vision(ws, sid, affect_frame(FIXTURE_FRAME, sid, seq=2, t_ms=3000))
            mark = len(captured)
            messages, turn_calls = run_turn(ws, sid, "v022-control-3", TEXT, calls, lock)
            ctx = back_ctx(captured, sid, mark)
            assert turn_rates(turn_calls) == [0.85]
            assert ctx.get("_visual_pacing") == "unhurried"
            assert ctx["affect_state"]["captured_ms"] == 3000
            assert not attentive(messages), "affect alone must not set attentive expression"
            assert any(ref[0] == "delivery_rule" and ref[1] == "fresh_visual_pacing"
                       for ref in evidence_refs(ctx))

            # Close camera again: revocation clears the affect channel back to baseline.
            send_vision(ws, sid, unavailable_event(seq=3, t_ms=3400))
            mark = len(captured)
            messages, turn_calls = run_turn(ws, sid, "v022-control-4", TEXT, calls, lock)
            ctx = back_ctx(captured, sid, mark)
            assert_closed_baseline(messages, turn_calls, ctx, baseline, "control closed after affect")
            assert client.get("/api/memories").json == {"items": []}
        finally:
            ws.close()

def test_v022_reconnect_clears_own_live_vision_only(tmp_path, monkeypatch):
    """Spec 05.1.5 reconnect: dropping A's socket clears A's live vision only.

    A's vision is effective before the drop; after reconnecting the same
    session (no new visual frames) A behaves exactly like the no-camera
    baseline, B never changes, and the only storage write is A's own session
    summary derived from the user text (never visual data or B's session).
    """
    db_path = tmp_path / "v022-reconnect.sqlite"
    calls, lock = [], threading.Lock()
    pin_clock(monkeypatch)
    with app_server(db_path, calls, lock) as (app, origin):
        store = app.extensions["psyche_memory"]
        captured = capture_service_contexts(monkeypatch)
        client = app.test_client()
        ws_a, sid_a = open_session(client, origin, "v022-reconnect-A", calls, lock)
        ws_b, sid_b = open_session(client, origin, "v022-reconnect-B", calls, lock)
        ws_a2 = None
        initial = storage_snapshot(db_path)
        try:
            mark = len(captured)
            b0_messages, b0_calls = run_turn(ws_b, sid_b, "v022-reconnect-b0", TEXT, calls, lock)
            ctx_b0 = back_ctx(captured, sid_b, mark)
            assert_baseline(b0_messages, b0_calls, ctx_b0, "reconnect B baseline")
            baseline = functional_fingerprint(b0_messages, b0_calls, ctx_b0)

            send_vision(ws_a, sid_a, affect_frame(FIXTURE_FRAME, sid_a, seq=0, t_ms=2300))
            send_vision(ws_a, sid_a, motion_event(seq=1, t_ms=2300))
            mark = len(captured)
            a_messages, a_calls = run_turn(ws_a, sid_a, "v022-reconnect-a1", TEXT, calls, lock)
            ctx_a1 = back_ctx(captured, sid_a, mark)
            assert_visual_turn(a_messages, a_calls, ctx_a1, 2300, "reconnect A vision")
            user_a = ctx_a1["user_id"]
            user_b = ctx_b0["user_id"]

            # Drop A's socket without a camera-close frame.  B stays live.
            ws_a.close()
            time.sleep(0.25)
            ws_a2 = connect_ws(client, origin)
            send(ws_a2, sid_a, "session.ready", audio_output=True, role="psyche", voice="B")
            await_reconnect(ws_a2, sid_a)
            assert store.list_memories(user_a) == [] and store.list_memories(user_b) == []

            # Same session id, no new visual frames: A is back at baseline.
            mark = len(captured)
            a2_messages, a2_calls = run_turn(ws_a2, sid_a, "v022-reconnect-a2", TEXT, calls, lock)
            ctx_a2 = back_ctx(captured, sid_a, mark)
            assert functional_fingerprint(a2_messages, a2_calls, ctx_a2) == baseline, (
                "reconnected A differs from the no-camera baseline: "
                f"{functional_fingerprint(a2_messages, a2_calls, ctx_a2)} vs {baseline}"
            )
            assert turn_rates(a2_calls) == [1.0]
            assert ctx_a2["affect_state"] is None
            assert ctx_a2["observations"] == []
            assert ctx_a2.get("_visual_pacing") is None
            assert not attentive(a2_messages)

            # B, still on its original connection, is unchanged.
            mark = len(captured)
            b1_messages, b1_calls = run_turn(ws_b, sid_b, "v022-reconnect-b1", TEXT, calls, lock)
            ctx_b1 = back_ctx(captured, sid_b, mark)
            assert_baseline(b1_messages, b1_calls, ctx_b1, "reconnect B after A reconnect")
            assert functional_fingerprint(b1_messages, b1_calls, ctx_b1) == baseline

            # Storage: the reconnect wrote only A's own session summary from the
            # user's text; no memory rows and nothing under B's session.
            assert wait_until(lambda: store.read_summary(user_a, sid_a) is not None, 3)
            final = storage_snapshot(db_path)
            assert final == {**initial, "conv_summaries": initial.get("conv_summaries", 0) + 1}, (
                f"reconnect storage delta unexpected: {final} vs {initial}")
            summary_a = store.read_summary(user_a, sid_a)
            assert summary_a is not None and summary_a["session_id"] == sid_a
            summary_text = json.dumps(summary_a["fields"], ensure_ascii=False)
            assert "今天怎么样" in summary_text
            assert summary_a["fields"]["affect_trend"] == [], (
                f"visual affect entered the session summary: {summary_text}")
            assert not any(word in summary_text for word in (
                "arousal", "valence", "visual", "视觉", "表情", "blendshape")), (
                f"visual data leaked into session summary: {summary_text}")
            assert store.read_summary(user_b, sid_b) is None
            assert store.list_memories(user_a) == []
            assert store.list_memories(user_b) == []
            assert client.get("/api/memories").json == {"items": []}
        finally:
            if ws_a2 is not None:
                ws_a2.close()
            ws_b.close()
