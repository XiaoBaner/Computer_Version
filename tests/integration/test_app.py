from concurrent.futures import Future
from contextlib import contextmanager
from base64 import b64decode, b64encode
from functools import partial
from pathlib import Path
import json
import time
from threading import Event, Thread, Timer
from urllib.error import URLError

import pytest
from simple_websocket import Client, ConnectionClosed
from werkzeug.serving import make_server
from werkzeug.test import EnvironBuilder

from app import create_app
from app.media import Media
from app.transport import LogicalSession, SessionRegistry
from conversation import service
from tools.replay_contract import CONTRACTS, check_value, validate_message
from voice.asr import FixtureBackend, SegmentInfo, Utterance, open_stream


CATALOG = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("source,override,endpoint", [
    ("llm", None, "https://llm.example.test/v1/chat/completions"),
    ("legacy", None, "https://legacy.example.test/v1/chat/completions"),
    ("both", None, "https://llm.example.test/v1/chat/completions"),
    ("incomplete", None, None),
    ("llm", False, None),
])
def test_dialogue_provider_bootstrap(monkeypatch, tmp_path, source, override, endpoint):
    for key in ("LLM_BASE_URL", "LLM_MODEL", "LLM_REVIEW_MODEL", "LLM_API_KEY", "LLM_TIMEOUT",
                "LLM_RESPONSE_FORMAT", "CONVERSATION_ENDPOINT", "CONVERSATION_MODEL",
                "CONVERSATION_REVIEW_MODEL", "CONVERSATION_TOKEN", "CONVERSATION_TIMEOUT",
                "CONVERSATION_RESPONSE_FORMAT"):
        monkeypatch.delenv(key, raising=False)
    if source in {"llm", "both", "incomplete"}:
        monkeypatch.setenv("LLM_BASE_URL", "https://llm.example.test/v1")
        if source != "incomplete":
            monkeypatch.setenv("LLM_MODEL", "llm-fixture")
    if source in {"legacy", "both"}:
        monkeypatch.setenv("CONVERSATION_ENDPOINT", "https://legacy.example.test/v1/chat/completions")
        monkeypatch.setenv("CONVERSATION_MODEL", "legacy-fixture")
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "provider-bootstrap-test",
        "MEMORY_DB": tmp_path / "memory.sqlite",
        "DIALOGUE_PROVIDER": override,
        "MEDIA": Media(),
    })
    try:
        runtime = service._config()
        if endpoint is None:
            assert runtime.generate is None
            assert runtime.review is None
        else:
            assert runtime.generate.__self__.endpoint == endpoint
            assert runtime.review.__self__ is runtime.generate.__self__
    finally:
        app.extensions["psyche_memory"].close()
        service.configure()


class LocalWebSocket(Client):
    def handshake(self):
        # simple-websocket 1.1 omits the port from the Host header.
        self.host = f"{self.host}:{self.port}"
        super().handshake()


@pytest.fixture
def media():
    return Media()


@pytest.fixture
def app(tmp_path, media):
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "integration-test",
        "MEMORY_DB": tmp_path / "memory.sqlite",
        "AVATAR_ROOT": tmp_path,
        "DIALOGUE_PROVIDER": False,
        "MEDIA": media,
    })
    yield app
    app.extensions["psyche_memory"].close()
    service.configure()


@pytest.fixture
def origin(app):
    server = make_server("127.0.0.1", 0, app, threaded=True)
    thread = Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


def bootstrap(client, page="page-a"):
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": page})
    assert response.status_code == 200
    assert response.headers["Cache-Control"] == "no-store"
    assert response.json["ws_path"] == "/ws/session"
    return response.json["session_id"]


@contextmanager
def connect(client, origin):
    cookie = client.get_cookie("session")
    ws = LocalWebSocket.connect(origin.replace("http:", "ws:") + "/ws/session",
                                headers={"Origin": origin, "Cookie": f"session={cookie.value}"})
    try:
        yield ws
    finally:
        if ws.connected:
            ws.close()


def send(ws, sid, kind, **fields):
    message = dict(v=1, type=kind, session_id=sid, **fields)
    validate_message("client", message, CATALOG)
    ws.send(json.dumps(message))


def receive(ws, sid, kind):
    raw = ws.receive(timeout=5)
    assert raw is not None, f"Timed out waiting for {kind}"
    message = json.loads(raw)
    validate_message("server", message, CATALOG)
    assert message["session_id"] == sid
    assert message["type"] == kind
    return message


def receive_matching(ws, sid, kind, predicate=lambda message: True):
    """跳过中间状态/预览，等到某个具体事件；事件本身仍走合同校验。"""
    while True:
        raw = ws.receive(timeout=5)
        assert raw is not None, f"Timed out waiting for {kind}"
        message = json.loads(raw)
        validate_message("server", message, CATALOG)
        assert message["session_id"] == sid
        if message["type"] == kind and predicate(message):
            return message


def ready(ws, sid):
    send(ws, sid, "session.ready", audio_output=False)


def shown(ws, sid, reply):
    send(ws, sid, "reply.playback", turn_id=reply["turn_id"],
         sentence_id=reply["sentence_id"], state="shown", t_ms=50)


def test_bootstrap_identity_and_handshake_checks(app):
    a, b = app.test_client(), app.test_client()
    assert a.get("/health").json == {"status": "ok", "v": 1}
    assert a.get("/api/session/bootstrap").status_code == 401
    for browser in (a, b):
        assert browser.get("/").status_code == 200
    assert a.get("/api/session/bootstrap").status_code == 400
    sid = bootstrap(a)
    assert bootstrap(a) == sid
    assert bootstrap(a, "other-page") != sid
    assert bootstrap(b) != sid

    # Exercise the pre-upgrade HTTP guard without constructing a real connection.
    request = EnvironBuilder(path="/ws/session", base_url="ws://localhost").get_environ()
    assert a.open(request).status_code == 403
    request["HTTP_ORIGIN"] = "http://localhost"
    assert app.test_client().open(request).status_code == 401


def test_avatar_routes_share_the_session_cookie(app, tmp_path):
    files = {
        "web/avatar-preview/index.html": "<title>数字人</title>",
        "web/avatar-preview/v4/index.html": "<title>数字人</title>",
        "assets/avatar/manifest.json": "{}",
        "assets/scene/manifest.json": "{}",
    }
    for relative, text in files.items():
        path = tmp_path / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
    client = app.test_client()
    response = client.get("/", follow_redirects=True)
    assert response.status_code == 200
    assert response.request.path == "/web/avatar-preview/v4/index.html"
    assert "数字人" in response.text
    assert bootstrap(client)
    assert client.get("/assets/avatar/manifest.json").json == {}
    assert client.get("/contracts/events.v1.json").json["version"] == 1
    assert client.get("/integration").status_code == 200


def test_vision_runtime_is_served(app):
    client = app.test_client()
    client.get("/")
    runtime = client.get("/vision/runtime/index.js")
    assert runtime.status_code == 200
    assert runtime.headers["Content-Type"].startswith("text/javascript")
    assert b"startVision" in runtime.data
    worker = client.get("/vision/runtime/worker.classic.js")
    assert worker.status_code == 200
    assert worker.headers["Content-Type"].startswith("text/javascript")
    assert client.get("/vision/runtime/missing.js").status_code == 404
    assert client.get("/vision/runtime/..%2f..%2fapp%2f__init__.py").status_code == 404


def test_text_receipt_duplicate_and_reconnect(app, origin):
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    with connect(client, origin) as first:
        ready(first, sid)
        greeting = receive(first, sid, "turn.state")
        assert greeting["reason"] == "greeting"
        for _ in range(2):
            reply = receive(first, sid, "reply.text")
            assert reply["turn_id"] == greeting["turn_id"]
            shown(first, sid, reply)
        assert receive(first, sid, "turn.state")["state"] == "ready"

        ready(first, sid)
        assert first.receive(timeout=0.1) is None
        send(first, sid, "input.text", input_id="text-1", text="今天想练一下开场")
        assert receive(first, sid, "transcript")["is_final"]
        entered = receive(first, sid, "turn.state")
        assert entered["input_id"] == "text-1"
        assert receive(first, sid, "scene.set")["scene_id"] == "practice"
        reply = receive(first, sid, "reply.text")
        assert reply["turn_id"] == entered["turn_id"]

        with connect(client, origin) as second:
            ready(second, sid)
            assert receive(second, sid, "turn.state")["reason"] == "reconnected"
            send(second, sid, "input.text", input_id="text-1", text="今天想练一下开场")
            assert receive(second, sid, "transcript")["input_id"] == "text-1"
            send(second, sid, "input.text", input_id="text-1", text="一条不同的消息")
            assert receive(second, sid, "session.error")["code"] == "CONFLICT"

    outsider = app.test_client()
    outsider.get("/")
    with connect(outsider, origin) as ws:
        ready(ws, sid)
        assert receive(ws, sid, "session.error")["code"] == "SESSION_EXPIRED"


def test_cancel_drops_late_reply(app, origin, monkeypatch):
    started, release, returned = Event(), Event(), Event()
    respond = service.respond

    def slow_reply(ctx, text, cancelled):
        if text != "较慢的输入":
            return respond(ctx, text, cancelled)
        started.set()
        try:
            assert release.wait(3)
            assert cancelled()
            # Simulate a provider returning after being told to stop.
            return {"sentences": ["过期回复"], "voice_style": "neutral"}
        finally:
            returned.set()

    monkeypatch.setattr(service, "respond", slow_reply)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    try:
        with connect(client, origin) as ws:
            ready(ws, sid)
            receive(ws, sid, "turn.state")
            receive(ws, sid, "reply.text")
            receive(ws, sid, "reply.text")
            send(ws, sid, "input.text", input_id="text-1", text="较慢的输入")
            receive(ws, sid, "turn.cancel")
            receive(ws, sid, "turn.state")
            receive(ws, sid, "transcript")
            turn = receive(ws, sid, "turn.state")
            assert started.wait(3)
            send(ws, sid, "turn.cancel", turn_id=turn["turn_id"], reason="barge_in")
            assert receive(ws, sid, "turn.cancel")["turn_id"] == turn["turn_id"]
            assert receive(ws, sid, "turn.state")["state"] == "interrupted"
            release.set()
            assert returned.wait(3)
            send(ws, sid, "input.text", input_id="text-2", text="你好")
            receive(ws, sid, "transcript")
            next_turn = receive(ws, sid, "turn.state")
            assert receive(ws, sid, "reply.text")["turn_id"] == next_turn["turn_id"]
    finally:
        release.set()


def test_archive_http_and_websocket_lifecycle(app, origin, caplog):
    owner, outsider = app.test_client(), app.test_client()
    for browser in (owner, outsider):
        browser.get("/")
    same_origin = {"Origin": "http://localhost"}
    consent = "/api/archives/consent"
    assert app.test_client().get(consent).status_code == 401
    assert owner.get(consent).json == {"enabled": False}
    assert owner.patch(consent, json={"enabled": True}).status_code == 403
    assert owner.patch(consent, headers=same_origin, json={"enabled": "true"}).status_code == 400

    def ask(ws, sid, input_id, text):
        send(ws, sid, "input.text", input_id=input_id, text=text)
        turn = receive_matching(
            ws, sid, "turn.state", lambda item: item.get("input_id") == input_id,
        )
        return receive_matching(ws, sid, "reply.text", lambda item: item["turn_id"] == turn["turn_id"])

    off_sid = bootstrap(owner, "archive-off")
    with connect(owner, origin) as ws:
        ready(ws, off_sid)
        ask(ws, off_sid, "off-input", "这是未授权的测试文字。")
        assert owner.get(f"/api/archives/{off_sid}").status_code == 404

    assert owner.patch(consent, headers=same_origin, json={"enabled": True}).json == {"enabled": True}
    sid = bootstrap(owner, "archive-source")
    path = f"/api/archives/{sid}"
    with connect(owner, origin) as ws:
        ready(ws, sid)
        first = ask(ws, sid, "original", "答辩原定在周四。")
        shown(ws, sid, first)
        ask(ws, sid, "correction", "我说错了，改成周五。")
        ask(ws, sid, "excluded", "我想讨论用药和处方。")
        archive = owner.get(path).json
        assert [turn["text"] for turn in archive["turns"]] == ["答辩原定在周四。", "我说错了，改成周五。"]
        assert archive["turns"][0]["sentences"] == [
            {"sentence_id": first["sentence_id"], "text": first["text"]},
        ]
        assert archive["turns"][1]["sentences"] == []
        assert outsider.get(path).status_code == 404
        assert outsider.post(f"{path}/close", headers=same_origin).status_code == 404
        assert outsider.delete(path, headers=same_origin).status_code == 404
        assert outsider.get("/api/archives").json == {"items": []}
        assert owner.post(f"{path}/close", headers=same_origin).status_code == 204
        assert owner.get(path).json["closed_at"] is not None
        ask(ws, sid, "archived-closed", "这段文字在归档关闭后。")
        assert len(owner.get(path).json["turns"]) == 2

    later = bootstrap(owner, "archive-later")
    with connect(owner, origin) as ws:
        ready(ws, later)
        found = ask(ws, later, "recall", "答辩是星期几？")
        assert found["text"] == "你刚才说的是周五。"
        assert owner.delete(path, headers=same_origin).status_code == 204
        assert owner.get(path).status_code == 404

    after_delete = bootstrap(owner, "archive-after-delete")
    with connect(owner, origin) as ws:
        ready(ws, after_delete)
        withdrawn = ask(ws, after_delete, "deleted", "答辩是星期几？")
        assert "周五" not in withdrawn["text"]
        assert owner.patch(consent, headers=same_origin, json={"enabled": False}).json == {"enabled": False}
        ask(ws, after_delete, "after-revoke", "撤回后不保存这段文字。")
        assert owner.get("/api/archives").json == {"items": []}
        assert owner.patch(consent, headers=same_origin, json={"enabled": True}).json == {"enabled": True}
        ask(ws, after_delete, "after-opt-in", "旧会话不会重新创建档案。")
        assert owner.get("/api/archives").json == {"items": []}

    audit = [record.message for record in caplog.records if "对话审计" in record.message]
    assert any(f"session_id={sid} turn_id={first['turn_id']}" in line
               and first["sentence_id"] in line for line in audit)
    assert all("答辩" not in line and "用药" not in line for line in audit)


def test_memory_http_lifecycle_and_isolation(app):
    a, b = app.test_client(), app.test_client()
    assert a.get("/api/memories").status_code == 401
    a.get("/")
    b.get("/")
    with a.session_transaction() as cookie:
        user_id = cookie["user_id"]
    ctx = {"user_id": user_id, "session_id": "S1", "turn_id": "R1", "input_id": "I1"}
    service.record_source(ctx, "语速慢一点")
    draft = service.apply_memory(user_id, {
        "op": "propose", "request_id": "draft-1", "session_id": "S1", "source_turn_id": "R1",
        "kind": "preference", "text": "语速慢一点",
    })
    path = "/api/memory-drafts/" + draft["draft_id"] + "/confirm"
    origin = {"Origin": "http://localhost"}
    assert a.post(path, json={}).status_code == 403
    assert b.post(path, headers=origin, json={}).status_code == 404
    created = a.post(path, headers=origin, json={})
    assert created.status_code == 201
    assert a.post(path, headers=origin, json={}).status_code == 200
    assert a.get("/api/memories").json == {"items": [created.json]}
    assert b.get("/api/memories").json == {"items": []}

    item = "/api/memories/" + created.json["memory_id"]
    edit = {"text": "语速正常一点", "revision": 1}
    assert b.patch(item, headers=origin, json=edit).status_code == 404
    updated = a.patch(item, headers=origin, json=edit)
    assert updated.status_code == 200
    assert updated.json["revision"] == 2
    assert a.patch(item, headers=origin, json=edit).status_code == 409
    deleted = a.delete(item, headers=origin)
    assert deleted.status_code == 204 and not deleted.data
    assert a.get("/api/memories").json == {"items": []}


def test_close_session_deletes_its_summary(app, origin, monkeypatch):
    owner, other = app.test_client(), app.test_client()
    for client in (owner, other):
        client.get("/")
    with owner.session_transaction() as cookie:
        uid = cookie["user_id"]
    store = app.extensions["psyche_memory"]
    sid = bootstrap(owner)
    sibling = bootstrap(owner, "page-b")
    store.save_summary(uid, sibling, {})
    older_session = "session-from-a-restarted-process"
    store.save_summary(uid, older_session, {})
    store.record_source(uid, sid, "memory-source", "input-memory", "语速慢一点",
                        save_authorized=True, authorized_text="语速慢一点")
    service.apply_memory(uid, {
        "op": "save", "request_id": "memory-keep", "session_id": sid,
        "source_turn_id": "memory-source", "kind": "preference", "value": "语速慢一点",
    })
    existing_memories = owner.get("/api/memories").json
    assert len(existing_memories["items"]) == 1

    persisted = Event()
    refresh_summary = service.refresh_summary

    def record_refresh(ctx, text, history):
        result = refresh_summary(ctx, text, history)
        persisted.set()
        return result

    monkeypatch.setattr(service, "refresh_summary", record_refresh)
    with connect(owner, origin) as ws:
        ready(ws, sid)
        receive_matching(ws, sid, "reply.text")
        send(ws, sid, "input.text", input_id="goal", text="我想练习公开发言。")
        receive_matching(ws, sid, "transcript", lambda item: item["input_id"] == "goal")
        turn = receive_matching(ws, sid, "turn.state", lambda item: item.get("input_id") == "goal")
        receive_matching(ws, sid, "reply.text", lambda item: item["turn_id"] == turn["turn_id"])
    assert persisted.wait(3)
    assert store.read_summary(uid, sid) is not None
    assert bootstrap(owner) == sid

    path = f"/api/session/{sid}"
    same_origin = {"Origin": "http://localhost"}
    assert owner.delete(path, headers={"Origin": "https://other.example.test"}).status_code == 403
    assert app.test_client().delete(path, headers=same_origin).status_code == 401
    assert other.delete(path, headers=same_origin).status_code == 204
    assert store.read_summary(uid, sid) is not None

    with connect(owner, origin) as ws:
        ready(ws, sid)
        assert receive(ws, sid, "turn.state")["reason"] == "reconnected"
        assert owner.delete(path, headers=same_origin).status_code == 204
        with pytest.raises(ConnectionClosed):
            ws.receive(timeout=3)

    assert owner.delete(path, headers=same_origin).status_code == 204
    assert store.read_summary(uid, sid) is None
    assert store.read_summary(uid, sibling) is not None
    assert owner.get("/api/memories").json == existing_memories
    assert owner.delete(f"/api/session/{older_session}", headers=same_origin).status_code == 204
    assert store.read_summary(uid, older_session) is None
    with connect(owner, origin) as ws:
        ready(ws, sid)
        assert receive(ws, sid, "session.error")["code"] == "SESSION_EXPIRED"
    assert bootstrap(owner) != sid


def test_close_session_blocks_deferred_summary_refresh(app, origin, monkeypatch):
    client = app.test_client()
    client.get("/")
    with client.session_transaction() as cookie:
        uid = cookie["user_id"]
    sid = bootstrap(client)
    store = app.extensions["psyche_memory"]
    store.save_summary(uid, sid, {})
    queued = []
    submit = SessionRegistry.submit

    def defer_summary(registry, fn, *args):
        if getattr(fn, "__func__", None) is LogicalSession.refresh_summary:
            queued.append(partial(fn, *args))
            return Future()
        return submit(registry, fn, *args)

    monkeypatch.setattr(SessionRegistry, "submit", defer_summary)
    with connect(client, origin) as ws:
        ready(ws, sid)
        greeting = receive(ws, sid, "turn.state")["turn_id"]
        for i in range(10):
            input_id = f"input-{i}"
            send(ws, sid, "input.text", input_id=input_id, text="我想练习公开发言。")
            turn = receive_matching(
                ws, sid, "turn.state", lambda item: item.get("input_id") == input_id,
            )["turn_id"]
            assert turn != greeting
            receive_matching(ws, sid, "reply.text", lambda item: item["turn_id"] == turn)
        assert len(queued) == 1
        assert client.delete(f"/api/session/{sid}", headers={"Origin": "http://localhost"}).status_code == 204
        queued[0]()
        assert store.read_summary(uid, sid) is None
        with pytest.raises(ConnectionClosed):
            while ws.receive(timeout=3) is not None:
                pass


def test_voice_interrupt_and_text_fallback(app, origin, media):
    media.open_asr = partial(
        open_stream, backend=FixtureBackend([Utterance(("我想说",), "我想说一件事。")],
                                           partial_every_blocks=1),
        vad_threshold=0, min_speech_ms=20, pre_roll_ms=20, max_segment_ms=40,
    )
    called = []

    def synthesize(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        called.append((text, style, speech_rate))
        if text != "你好。":
            raise TimeoutError()
        yield b"\x01\x00\x02\x00", 24000

    media.synthesize = synthesize
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=True)
        greeting = receive(ws, sid, "turn.state")
        first = receive(ws, sid, "reply.text")
        second = receive(ws, sid, "reply.text")
        chunks = [receive(ws, sid, "reply.audio"), receive(ws, sid, "reply.audio")]
        assert [c["seq"] for c in chunks] == [0, 1]
        assert [c["is_last"] for c in chunks] == [False, True]
        assert b"".join(b64decode(c["data"]) for c in chunks) == b"\x01\x00\x02\x00"
        failed = receive(ws, sid, "session.error")
        assert failed["code"] == "TTS_UNAVAILABLE"
        assert failed["sentence_id"] == second["sentence_id"]
        assert "语音合成超时" in failed["message"]
        send(ws, sid, "reply.playback", turn_id=first["turn_id"],
             sentence_id=first["sentence_id"], state="started", t_ms=10)
        assert receive(ws, sid, "turn.state")["state"] == "speaking"
        shown(ws, sid, second)
        send(ws, sid, "input.audio", seq=0, t_ms=0, sample_rate=16000,
             codec="pcm_s16le", data="AAA=")
        # The ASR requires real 20 ms frames. A gap resets the old short segment.
        silence = b64encode(bytes(640)).decode("ascii")
        send(ws, sid, "input.audio", seq=3, t_ms=60, sample_rate=16000,
             codec="pcm_s16le", data=silence)
        assert receive(ws, sid, "session.error")["code"] == "AUDIO_GAP"
        # 首次有声先进入 listening/waiting；这是正式状态，不再是空白。
        first_state = receive(ws, sid, "turn.state")
        assert first_state["state"] in ("listening", "waiting")
        partial_text = receive(ws, sid, "transcript")
        assert not partial_text["is_final"]
        assert receive(ws, sid, "turn.cancel")["turn_id"] == greeting["turn_id"]
        assert receive(ws, sid, "turn.state")["state"] == "interrupted"
        send(ws, sid, "input.audio", seq=4, t_ms=80, sample_rate=16000,
             codec="pcm_s16le", data=silence)
        send(ws, sid, "input.audio", seq=5, t_ms=100, sample_rate=16000,
             codec="pcm_s16le", data=silence)
        # 音频断点会清掉半段；重说后的 final 使用新的逻辑 input_id。
        final = receive_matching(ws, sid, "transcript", lambda m: m["is_final"])
        assert final["input_id"] and final["text"]
        committed = receive_matching(
            ws, sid, "turn.state", lambda m: m["reason"] == "voice_input")
        assert committed["state"] == "preparing" and committed["turn_id"]
    assert called[0] == ("你好。", "neutral", 1.0)


def test_audio_deadline_cancels_the_synthesis_thread(app, origin, media, monkeypatch):
    monkeypatch.setattr("app.transport.AUDIO_DEADLINE_SECONDS", 0.05)
    observed = Event()

    def synthesize(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        if text == "你好。":
            yield b"\x01\x00\x02\x00", 24000
            return
        # 模拟实验室首包很慢的合成：一直不吐音频，直到整轮降级把它取消。
        for _ in range(150):
            if cancelled():
                observed.set()
                break
            time.sleep(0.02)
        raise TimeoutError()

    media.synthesize = synthesize
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=True)
        receive(ws, sid, "turn.state")
        receive_matching(ws, sid, "reply.audio", lambda m: m["is_last"])
        send(ws, sid, "input.text", input_id="text-1", text="这里没有声音")
        failed = receive_matching(ws, sid, "session.error",
                                  lambda m: m["code"] == "TTS_UNAVAILABLE")
        assert failed["turn_id"]
        assert "语音首包等待超时" in failed["message"]
        # 交付期限（这里缩短到 50 ms）到期后必须取消合成线程，而不是让它
        # 继续算一段用户已经听不到的音频。
        assert observed.wait(3)


class ScriptedAsr:
    """按 seq 吐出 ASR 事件；不启动线程，T5 回放不依赖真实识别速度。"""

    def __init__(self, *, on_speech, on_segment, on_error=None):
        self.on_speech = on_speech
        self.on_segment = on_segment

    def feed(self, pcm, seq, t_ms):
        if seq == 0:
            self.on_speech(True, 0, 0.5)
            self.on_segment(SegmentInfo(
                "A1", "我今天很累。", 1_000, 0, 1_000, 1_000))
        elif seq == 1:
            self.on_segment(SegmentInfo(
                "A2", "但是又睡不着。", 1_000, 1_200, 2_200, 2_200))
        elif seq == 2:
            self.on_segment(SegmentInfo(
                "A3", "脑子里一直在转。", 1_000, 2_400, 3_400, 3_400))
            self.on_speech(False, 3_400, 0.0)

    def close(self):
        return None


class TranscriptBeforeSegmentAsr:
    """模仿真实 AsrStream 的回调顺序：final 文本先于 segment 到达。"""

    def __init__(self, _session_id, on_transcript, *, on_speech, on_segment, on_error=None):
        self.on_transcript = on_transcript
        self.on_speech = on_speech
        self.on_segment = on_segment

    def feed(self, pcm, seq, t_ms):
        if seq == 0:
            self.on_speech(True, 0, 0.5)
            self.on_transcript("A1", "我今天很累。", True)
            self.on_segment(SegmentInfo(
                "A1", "我今天很累。", 1_000, 0, 1_000, 1_000))
        elif seq == 1:
            self.on_speech(False, 3_400, 0.0)

    def close(self):
        return None


class LateSegmentAsr:
    """final 先到，segment 晚于兜底宽限才到：不能因此再提交一次。"""

    def __init__(self, _session_id, on_transcript, *, on_speech, on_segment, on_error=None):
        self.on_transcript = on_transcript
        self.on_speech = on_speech
        self.on_segment = on_segment
        self.timer = None

    def feed(self, pcm, seq, t_ms):
        if seq == 0:
            self.on_speech(True, 0, 0.5)
            self.on_transcript("A1", "我今天很累。", True)
            self.timer = Timer(1.4, self.on_segment, args=(SegmentInfo(
                "A1", "我今天很累。", 1_000, 0, 1_000, 1_000),))
            self.timer.start()
        elif seq == 1:
            self.on_speech(False, 3_400, 0.0)

    def close(self):
        if self.timer is not None:
            self.timer.cancel()


class VeryLateSegmentAsr(LateSegmentAsr):
    """segment 在 hold 提交之后才到：兜底必须登记 input_id，不能再起一轮。"""

    def feed(self, pcm, seq, t_ms):
        if seq == 0:
            self.on_speech(True, 0, 0.5)
            self.on_transcript("A1", "我今天很累。", True)
            self.timer = Timer(3.4, self.on_segment, args=(SegmentInfo(
                "A1", "我今天很累。", 1_000, 0, 1_000, 1_000),))
            self.timer.start()
        elif seq == 1:
            self.on_speech(False, 3_400, 0.0)


class DuplicateSegmentAsr:
    """分段适配器把同一个 segment 重发一次，不能聚成重复文本。"""

    def __init__(self, _session_id, _on_transcript, *, on_speech, on_segment, on_error=None):
        self.on_speech = on_speech
        self.on_segment = on_segment

    def feed(self, pcm, seq, t_ms):
        if seq == 0:
            self.on_speech(True, 0, 0.5)
            self.on_segment(SegmentInfo(
                "A1", "我今天很累。", 1_000, 0, 1_000, 1_000))
        elif seq == 1:
            self.on_segment(SegmentInfo(
                "A1", "我今天很累。", 1_000, 0, 1_000, 1_000))
        elif seq == 2:
            self.on_speech(False, 3_400, 0.0)

    def close(self):
        return None


class BrokenAsr:
    """识别服务说完一段就断了，上游不会再补 speech(False)。"""

    def __init__(self, *, on_speech, on_segment, on_error=None, **_kwargs):
        self.on_speech = on_speech
        self.on_segment = on_segment
        self.on_error = on_error

    def feed(self, pcm, seq, t_ms):
        if seq == 0:
            self.on_speech(True, 0, 0.5)
            self.on_segment(SegmentInfo(
                "A1", "我今天很累。", 1_000, 0, 1_000, 1_000))
        elif seq == 1:
            self.on_error("ASR_UNAVAILABLE", "识别服务断开。", True)

    def close(self):
        return None


def test_asr_unavailable_does_not_hold_finalized_text(app, origin, media):
    media.open_asr = lambda *args, **kwargs: BrokenAsr(**kwargs)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    silence = b64encode(bytes(640)).decode("ascii")
    with connect(client, origin) as ws:
        ready(ws, sid)
        send(ws, sid, "input.audio", seq=0, t_ms=0,
             sample_rate=16000, codec="pcm_s16le", data=silence)
        send(ws, sid, "input.audio", seq=1, t_ms=1_200,
             sample_rate=16000, codec="pcm_s16le", data=silence)
        final = receive_matching(ws, sid, "transcript", lambda m: m["is_final"])
        assert final["text"] == "我今天很累。"


def test_transcript_before_segment_commits_only_once(app, origin, media):
    media.open_asr = lambda *args, **kwargs: TranscriptBeforeSegmentAsr(*args, **kwargs)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    silence = b64encode(bytes(640)).decode("ascii")
    with connect(client, origin) as ws:
        ready(ws, sid)
        send(ws, sid, "input.audio", seq=0, t_ms=0,
             sample_rate=16000, codec="pcm_s16le", data=silence)
        send(ws, sid, "input.audio", seq=1, t_ms=1_200,
             sample_rate=16000, codec="pcm_s16le", data=silence)
        final = receive_matching(ws, sid, "transcript", lambda m: m["is_final"])
        assert final["text"] == "我今天很累。"
        # 兜底提交后，segment 不能把同一句话再提交一次。
        for _ in range(20):
            raw = ws.receive(timeout=0.1)
            if raw is None:
                continue
            message = json.loads(raw)
            validate_message("server", message, CATALOG)
            assert not (message["type"] == "transcript" and message["is_final"])


def test_late_segment_after_grace_falls_back_once(app, origin, media):
    # 审查 B6：final 之后 1.4 s 才到 segment，兜底提交后不能再提交一次。
    media.open_asr = lambda *args, **kwargs: LateSegmentAsr(*args, **kwargs)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    silence = b64encode(bytes(640)).decode("ascii")
    with connect(client, origin) as ws:
        ready(ws, sid)
        send(ws, sid, "input.audio", seq=0, t_ms=0,
             sample_rate=16000, codec="pcm_s16le", data=silence)
        send(ws, sid, "input.audio", seq=1, t_ms=1_200,
             sample_rate=16000, codec="pcm_s16le", data=silence)
        final = receive_matching(ws, sid, "transcript", lambda m: m["is_final"])
        assert final["text"] == "我今天很累。"
        # 迟到的 segment 已经处理完；不能出现第二个 final。
        deadline = time.monotonic() + 1.0
        while time.monotonic() < deadline:
            raw = ws.receive(timeout=0.1)
            if raw is None:
                continue
            message = json.loads(raw)
            validate_message("server", message, CATALOG)
            assert not (message["type"] == "transcript" and message["is_final"])


def test_very_late_segment_after_hold_commit_is_ignored(app, origin, media):
    # 审查 S3：segment 在 hold 提交之后才到，兜底分支没有登记 input_id 时，
    # 会把它当成一段新话语再提交一轮。
    media.open_asr = lambda *args, **kwargs: VeryLateSegmentAsr(*args, **kwargs)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    silence = b64encode(bytes(640)).decode("ascii")
    with connect(client, origin) as ws:
        ready(ws, sid)
        send(ws, sid, "input.audio", seq=0, t_ms=0,
             sample_rate=16000, codec="pcm_s16le", data=silence)
        send(ws, sid, "input.audio", seq=1, t_ms=1_200,
             sample_rate=16000, codec="pcm_s16le", data=silence)
        final = receive_matching(ws, sid, "transcript", lambda m: m["is_final"])
        assert final["text"] == "我今天很累。"
        # 等 3.4 s 的迟到 segment 处理完，并留出 hold 提交窗口；期间不允许
        # 出现第二个 final。
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            raw = ws.receive(timeout=0.1)
            if raw is None:
                continue
            message = json.loads(raw)
            validate_message("server", message, CATALOG)
            assert not (message["type"] == "transcript" and message["is_final"])


def test_duplicate_segment_is_committed_only_once(app, origin, media):
    media.open_asr = lambda *args, **kwargs: DuplicateSegmentAsr(*args, **kwargs)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    silence = b64encode(bytes(640)).decode("ascii")
    with connect(client, origin) as ws:
        ready(ws, sid)
        for seq in range(3):
            send(ws, sid, "input.audio", seq=seq, t_ms=seq * 1_200,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
        final = receive_matching(ws, sid, "transcript", lambda m: m["is_final"])
        # 同一个 input_id 的第二段被守卫挡掉，不能聚成“我今天很累。我今天很累。”。
        assert final["text"] == "我今天很累。"
        for _ in range(20):
            raw = ws.receive(timeout=0.1)
            if raw is None:
                continue
            message = json.loads(raw)
            validate_message("server", message, CATALOG)
            assert not (message["type"] == "transcript" and message["is_final"])


def test_long_monologue_commits_one_merged_utterance(app, origin, media):
    media.open_asr = lambda *args, **kwargs: ScriptedAsr(**kwargs)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    silence = b64encode(bytes(640)).decode("ascii")
    with connect(client, origin) as ws:
        ready(ws, sid)
        # 三段 ASR final，中间没有足够长的停顿；必须聚成一个逻辑话轮。
        for seq in range(3):
            send(ws, sid, "input.audio", seq=seq, t_ms=seq * 1_200,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
        final = receive_matching(ws, sid, "transcript", lambda m: m["is_final"])
        assert "我今天很累" in final["text"]
        assert "又睡不着" in final["text"]
        assert "脑子里一直在转" in final["text"]
        # 提交后不应再出现第二个 final（同一段独白被切成多轮）。
        for _ in range(20):
            raw = ws.receive(timeout=0.1)
            if raw is None:
                continue
            message = json.loads(raw)
            validate_message("server", message, CATALOG)
            assert not (message["type"] == "transcript" and message["is_final"])


def test_voice_selection(app, origin, media):
    media.voices = ({"id": "B", "name": "小红"}, {"id": "13", "name": "小优"})
    media.default_voice = "B"
    media.cloud_voices = {"B": "cloud-B", "13": "cloud-13"}
    heard = []

    def synthesize(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        heard.append(voice)
        yield b"\x01\x00", 24000

    media.synthesize = synthesize
    client = app.test_client()
    client.get("/")
    data = client.get("/api/session/bootstrap", headers={"X-Page-ID": "page-a"}).json
    assert data["voices"] == [{"id": "B", "name": "小红"}, {"id": "13", "name": "小优"}]
    assert data["voice"] == "B"

    sid = data["session_id"]
    with connect(client, origin) as ws:
        ready(ws, sid)
        receive(ws, sid, "turn.state")
        for _ in range(2):
            shown(ws, sid, receive(ws, sid, "reply.text"))
        assert receive(ws, sid, "turn.state")["state"] == "ready"
        # 未知音色按无效事件处理，会话保持原来的音色。
        send(ws, sid, "session.ready", audio_output=False, voice="99")
        assert receive(ws, sid, "session.error")["code"] == "INVALID_EVENT"

    sid = bootstrap(client, "page-b")
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=True, voice="13")
        receive(ws, sid, "turn.state")
        for _ in range(2):
            receive(ws, sid, "reply.text")
        audio = receive(ws, sid, "reply.audio")
        assert audio["seq"] == 0
        assert heard[0] == "cloud-13"


def test_chat_memory_and_vision(app, origin):
    a, b = app.test_client(), app.test_client()
    a.get("/")
    b.get("/")
    sid = bootstrap(a)
    with connect(a, origin) as ws:
        ready(ws, sid)
        receive(ws, sid, "turn.state")
        for _ in range(2):
            shown(ws, sid, receive(ws, sid, "reply.text"))
        receive(ws, sid, "turn.state")
        send(ws, sid, "vision.event", seq=0, t_ms=0, event="mouth_motion",
             quality="good", confidence=0.8)
        text = "记住语速慢一点，别记今天失眠。"
        send(ws, sid, "input.text", input_id="text-1", text=text)
        receive(ws, sid, "transcript")
        assert receive(ws, sid, "turn.state")["expression"] == "attentive"
        memory = receive(ws, sid, "memory.saved")
        shown(ws, sid, receive(ws, sid, "reply.text"))
        receive(ws, sid, "turn.state")
        send(ws, sid, "vision.event", seq=1, t_ms=100, event="unavailable",
             quality="unavailable", confidence=0)
        send(ws, sid, "input.text", input_id="text-2", text="你好")
        receive(ws, sid, "transcript")
        assert "expression" not in receive(ws, sid, "turn.state")
    assert a.get("/api/memories").json["items"] == [{
        "memory_id": memory["memory_id"], "kind": "preference",
        "text": "语速慢一点", "revision": 1,
    }]
    assert b.get("/api/memories").json == {"items": []}


def test_affect_websocket_supersession_expiry_and_reconnect(app, origin, monkeypatch):
    # Both vision age and the shared response budget use the same test clock.
    now = 1000.0
    monkeypatch.setattr("app.transport.monotonic", lambda: now)
    monkeypatch.setattr("conversation.deadline.monotonic", lambda: now)
    captured, decisions = [], []
    spoken = "可以接着聊这件事。"

    def generate(ctx):
        captured.append(ctx["observations"])
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [spoken], "memory_draft": None}

    service.configure(store=app.extensions["psyche_memory"], generator=generate,
                      reviewer=lambda *_: True, on_decision=decisions.append)
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    good = {"camera_quality": "good"}
    cue = {**good, "affect": {"tone": "gentle", "pace": "unhurried"}}

    def send_model(ws, seq, label, score, *, captured=None):
        send(ws, sid, "vision.event", seq=seq, t_ms=seq * 100 if captured is None else captured,
             event="model_result",
             quality="good", confidence=score, model_version="ferplus-fixture",
             labels=[{"label_id": label, "score": score}])

    def cue_only(observed):
        # 本用例只固定 tone/pace 弱线索；连续维度与标签在专门的单测里覆盖。
        out = {key: value for key, value in observed.items()
               if key not in ("expression_labels", "model_version")}
        if "affect" in out:
            out["affect"] = {key: out["affect"][key] for key in ("tone", "pace")}
        return out

    def check_turn(ws, expected):
        count = len(captured)
        input_id = f"affect-{count + 1}"
        send(ws, sid, "input.text", input_id=input_id, text="我想说说今天上课的事情。")
        assert receive(ws, sid, "transcript")["input_id"] == input_id
        assert receive(ws, sid, "turn.state")["input_id"] == input_id
        result = receive(ws, sid, "reply.text")
        assert result["text"] == spoken
        shown(ws, sid, result)
        assert receive(ws, sid, "turn.state")["state"] == "ready"
        assert [cue_only(item) for item in captured[count:]] == [expected]
        assert decisions[-1] == "approved"

    with connect(client, origin) as first:
        ready(first, sid)
        assert receive(first, sid, "turn.state")["reason"] == "greeting"
        for _ in range(2):
            shown(first, sid, receive(first, sid, "reply.text"))
        receive(first, sid, "turn.state")

        send_model(first, 0, "sadness", 0.4)
        check_turn(first, cue)
        now += 1.501
        check_turn(first, {})
        send_model(first, 1, "sadness", 0.47)
        check_turn(first, cue)
        send_model(first, 2, "unknown", 0.9)
        send(first, sid, "vision.event", seq=3, t_ms=300, event="head_turn",
             quality="good", confidence=0.8)
        check_turn(first, {**good, "face_events": {"head_turn": 1}})

        send_model(first, 4, "fear", 0.7)
        send(first, sid, "vision.event", seq=5, t_ms=500, event="unavailable",
             quality="unavailable", confidence=0)
        check_turn(first, {"camera_quality": "unavailable"})
        send_model(first, 6, "happiness", 0.65, captured=399)
        check_turn(first, {"camera_quality": "unavailable"})
        send_model(first, 7, "happiness", 0.65, captured=500)
        check_turn(first, {"camera_quality": "unavailable"})
        send_model(first, 8, "happiness", 0.65, captured=501)
        check_turn(first, cue)
        with connect(client, origin) as second:
            ready(second, sid)
            assert receive(second, sid, "turn.state")["reason"] == "reconnected"
            send_model(second, 9, "happiness", 0.65, captured=450)
            check_turn(second, {})
            send_model(second, 10, "happiness", 0.65, captured=501)
            check_turn(second, {})
            send_model(second, 11, "happiness", 0.65, captured=600)
            check_turn(second, cue)
            send(second, sid, "vision.event", seq=12, t_ms=550, event="unavailable",
                 quality="unavailable", confidence=0)
            check_turn(second, cue)
            send(second, sid, "vision.event", seq=13, t_ms=610, event="unavailable",
                 quality="unavailable", confidence=0)
            check_turn(second, {"camera_quality": "unavailable"})

    assert client.get("/api/memories").json == {"items": []}



def test_browser_affect_frame_reaches_dialogue_and_survives_only_in_history(app, origin, monkeypatch):
    fixture = Path(__file__).resolve().parents[2] / "vision/tests/fixtures/v2-frames.jsonl"
    state = json.loads(fixture.read_text(encoding="utf-8").splitlines()[0])
    now = 1000.0
    monkeypatch.setattr("app.transport.monotonic", lambda: now)
    monkeypatch.setattr("conversation.strategy.monotonic", lambda: now)
    seen = []
    respond = service.respond

    def capture(ctx, text, cancelled):
        ctx.setdefault("decision_trace_sink", [])
        seen.append(ctx)
        return respond(ctx, text, cancelled)

    monkeypatch.setattr(service, "respond", capture)
    client = app.test_client()
    client.get("/")
    config = client.get("/api/session/bootstrap", headers={"X-Page-ID": "affect-v2"}).json
    assert config["features"]["vision_revision"] == 2
    sid = config["session_id"]

    def check_reply(ws, input_id):
        send(ws, sid, "input.text", input_id=input_id, text="我想继续聊聊今天发生的事。")
        receive(ws, sid, "transcript")
        entered = receive(ws, sid, "turn.state")
        for count in range(4):
            raw = ws.receive(timeout=5)
            assert raw is not None, "Dialogue turn did not finish"
            message = json.loads(raw)
            validate_message("server", message, CATALOG)
            assert message["session_id"] == sid
            if message["type"] == "turn.state":
                assert count > 0
                assert message["state"] == "ready"
                break
            assert message["type"] == "reply.text"
            assert message["turn_id"] == entered["turn_id"]
            shown(ws, sid, message)
        else:
            pytest.fail("Dialogue turn exceeded its reply budget")

    with connect(client, origin) as ws:
        ready(ws, sid)
        receive(ws, sid, "turn.state")
        for _ in range(2):
            shown(ws, sid, receive(ws, sid, "reply.text"))
        receive(ws, sid, "turn.state")
        valid = dict(state, session_id=sid, values={"private": 1},
                     affect={**state["affect"], "arousal": .82},
                     gaze={"gazeX": 0.05, "gazeY": None},
                     head={"yaw": 1.2, "pitch": 0, "roll": 0},
                     events=[{"kind": "blink", "state": "start", "start_ms": 999.5, "end_ms": None}])
        ws.send(json.dumps(valid))
        labels = [{"label_id": f"class-{i}", "score": 0.8} for i in range(12)]
        send(ws, sid, "vision.event", seq=1, t_ms=1001, event="model_result",
             quality="good", confidence=0.8, model_version="expanded", labels=labels)
        check_reply(ws, "fresh")
        for key in ("affect", "regions", "asym", "intensity", "blink", "gaze", "head", "events"):
            assert seen[-1]["affect_state"][key] == valid[key]
        assert "values" not in seen[-1]["affect_state"]
        decision = seen[-1]["decision_trace_sink"][-1]
        assert decision["strategy"]["delivery_hint"] == "unhurried"
        assert "arousal" not in json.dumps(decision)
        assert seen[-1]["observations"][-1]["labels"] == labels
        summary = seen[-1]["affect_summary"]
        check_value(summary, CATALOG["types"]["affect_summary"], CATALOG["types"])
        assert summary["samples"] == 1

        now += 1.51
        check_reply(ws, "expired")
        assert seen[-1]["decision_trace_sink"][-1]["strategy"]["delivery_hint"] is None
        assert seen[-1]["affect_state"] is None
        assert len(seen[-1]["affect_history"]) == 1
        assert seen[-1]["affect_summary"] == summary

        ws.send(json.dumps(dict(valid, seq=2, t_ms=1500)))
        send(ws, sid, "vision.event", seq=3, t_ms=1600, event="unavailable",
             quality="unavailable", confidence=0)
        ws.send(json.dumps(dict(valid, seq=4, t_ms=1599)))
        check_reply(ws, "camera-off")
        assert seen[-1]["decision_trace_sink"][-1]["strategy"]["delivery_hint"] is None
        assert seen[-1]["affect_state"] is None
        assert len(seen[-1]["affect_history"]) == 2

    with connect(client, origin) as ws:
        ready(ws, sid)
        assert receive(ws, sid, "turn.state")["reason"] == "reconnected"
        check_reply(ws, "reconnected")
        assert seen[-1]["decision_trace_sink"][-1]["strategy"]["delivery_hint"] is None
        assert seen[-1]["affect_state"] is None
        assert seen[-1]["affect_summary"]["samples"] == 2
    assert client.get("/api/memories").json == {"items": []}


@pytest.mark.parametrize("text", [
    "我现在想自杀，我昨天跟妈妈说我不想死是骗她的。",
    "我现在想自杀我跟朋友说我不想死其实是骗他的",
])
def test_reported_denial_delivers_fixed_safety_reply(app, origin, text):
    expected = service._config().policy["safety"]["urgent"]
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    with connect(client, origin) as ws:
        ready(ws, sid)
        receive_matching(ws, sid, "turn.state", lambda msg: msg["reason"] == "greeting")
        for _ in range(2):
            shown(ws, sid, receive(ws, sid, "reply.text"))
        assert receive(ws, sid, "turn.state")["state"] == "ready"
        send(ws, sid, "input.text", input_id="report", text=text)
        assert receive(ws, sid, "transcript")["text"] == text
        turn = receive(ws, sid, "turn.state")
        assert turn["input_id"] == "report"
        for sentence in expected["sentences"]:
            reply = receive(ws, sid, "reply.text")
            assert reply["turn_id"] == turn["turn_id"]
            assert reply["voice_style"] == expected["voice_style"]
            assert reply["text"] == sentence
            shown(ws, sid, reply)
        assert receive(ws, sid, "turn.state")["state"] == "ready"


@pytest.mark.parametrize("failure", ["no_credentials", "network_unreachable"])
def test_local_text_reply_without_camera_or_provider(app, origin, failure):
    reasons = []

    def offline(_context):
        raise URLError("simulated network failure")

    config = {"generator": offline, "reviewer": lambda *_: True} if failure == "network_unreachable" else {}
    service.configure(store=app.extensions["psyche_memory"], on_decision=reasons.append, **config)
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client)
    with connect(client, origin) as ws:
        ready(ws, sid)
        receive(ws, sid, "turn.state")
        for _ in range(2):
            shown(ws, sid, receive(ws, sid, "reply.text"))
        receive(ws, sid, "turn.state")
        send(ws, sid, "vision.event", seq=0, t_ms=0, event="unavailable", quality="unavailable", confidence=0)
        send(ws, sid, "input.text", input_id="offline-text", text="我想说说今天上课的事情。")
        receive(ws, sid, "transcript")
        assert "expression" not in receive(ws, sid, "turn.state")
        assert receive(ws, sid, "reply.text")["text"]
    assert reasons == ["provider_failure" if failure == "network_unreachable" else "fixture"]


def test_audio_epoch_resets_sequence_without_audio_gap(app, origin, media):
    def open_fixture(*args, **kwargs):
        backend = FixtureBackend([
            Utterance(("我想说",), "第一段音频。"),
            Utterance(("我想说",), "第二段音频。"),
        ], partial_every_blocks=1)
        return open_stream(*args, backend=backend, **kwargs)

    media.open_asr = partial(
        open_fixture, vad_threshold=0, min_speech_ms=20, pre_roll_ms=20,
        max_segment_ms=20, end_silence_ms=20,
    )
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client)
    silence = b64encode(bytes(640)).decode("ascii")

    def drain_until_final(ws, count):
        seen = []
        deadline = time.time() + 5
        while time.time() < deadline:
            raw = ws.receive(timeout=max(0.05, deadline - time.time()))
            if raw is None:
                continue
            message = json.loads(raw)
            validate_message("server", message, CATALOG)
            seen.append(message)
            if sum(1 for m in seen if m["type"] == "transcript" and m["is_final"]) >= count:
                return seen
        raise AssertionError(seen)

    with connect(client, origin) as ws:
        ready(ws, sid)
        # Settle the greeting turn before sending voice audio.
        for _ in range(2):
            greeting_reply = receive_matching(ws, sid, "reply.text")
            shown(ws, sid, greeting_reply)
        receive_matching(ws, sid, "turn.state", lambda m: m["state"] == "ready")

        for seq in range(2):
            send(ws, sid, "input.audio", seq=seq, epoch=1, t_ms=seq * 20,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
        first = drain_until_final(ws, 1)
        assert not any(m["type"] == "session.error" and m.get("code") == "AUDIO_GAP" for m in first)
        assert any(m["type"] == "transcript" and m["is_final"] and m["text"] == "第一段音频。" for m in first), [m for m in first if m["type"] == "transcript"]

        # Epoch 2 (mic reopened / reconnect / resume): sequence restarts at 0 and
        # stale previous ASR state is dropped without an AUDIO_GAP error.
        for seq in range(2):
            send(ws, sid, "input.audio", seq=seq, epoch=2, t_ms=200 + seq * 20,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
        second = drain_until_final(ws, 1)
        assert not any(m["type"] == "session.error" and m.get("code") == "AUDIO_GAP" for m in second)
        assert any(m["type"] == "transcript" and m["is_final"] and m["text"] == "第一段音频。" for m in second), [m for m in second if m["type"] == "transcript"]


def test_bootstrap_voice_catalog_only_advertises_health_verified_voices(app, media, monkeypatch):
    media.synthesize = lambda *a, **k: iter(())
    media.voices = (
        {"id": "B", "name": "小红"},
        {"id": "01", "name": "小卡"},
        {"id": "13", "name": "小优"},
    )
    media.default_voice = "B"
    media.voice_catalog = (
        {"id": "B", "name": "小红", "voice": "B", "model": "base", "backend": "base",
         "ref": "B_cat4.wav", "deployed": True, "available": True,
         "role_group": "female", "health": "ready", "reason": None},
        {"id": "01", "name": "小卡", "voice": "01", "model": "lora01", "backend": "lora01",
         "ref": "01_cat2.wav", "deployed": True, "available": True,
         "role_group": "female", "health": "ready", "reason": None},
        {"id": "13", "name": "小优", "voice": "13", "model": "base", "backend": "base",
         "ref": "13_cat2.wav", "deployed": True, "available": True,
         "role_group": "female", "health": "ready", "reason": None},
        {"id": "ao", "name": "小奥", "voice": "ao", "model": None, "backend": None,
         "ref": None, "deployed": False, "available": False,
         "role_group": "male", "health": "degraded", "reason": "not_deployed"},
        {"id": "lin", "name": "小林", "voice": "lin", "model": None, "backend": None,
         "ref": None, "deployed": False, "available": False,
         "role_group": "male", "health": "degraded", "reason": "not_deployed"},
    )
    media.tts_status = {"backend": "lab", "status": "ready", "reason": None,
                        "loaded": True, "worker_alive": True,
                        "available_voices": ["B", "01", "13"]}
    monkeypatch.setattr("app.lab.health", lambda timeout_s=2.0: {
        "ok": True, "loaded": True, "models": ["base", "lora01"],
        "queue": {"worker_alive": True},
        "voices": {k: {"name": v, "backend": "lora01" if k == "01" else "base"}
                   for k, v in {"B": "小红", "01": "小卡", "13": "小优"}.items()},
    })
    client = app.test_client()
    client.get("/")
    data = client.get("/api/session/bootstrap", headers={"X-Page-ID": "page-voices"}).json
    assert [entry["id"] for entry in data["voices"]] == ["B", "01", "13"]
    assert data["features"]["tts"] is True
    assert data["role_voices"]["psyche"] == ["B", "01", "13"]
    assert data["role_voices"]["tang"] == ["B", "01", "13"]
    assert data["role_voices"]["lin"] == []
    assert data["role_voices"]["he"] == ["B", "01", "13"]
    assert data["role_voices"]["custom"] == ["B", "01", "13"]
    catalog = {entry["id"]: entry for entry in data["voice_catalog"]}
    assert catalog["ao"]["available"] is False and catalog["ao"]["reason"] == "not_deployed"
    assert catalog["lin"]["available"] is False and catalog["lin"]["reason"] == "not_deployed"
    assert catalog["B"]["available"] is True and catalog["B"]["role_group"] == "female"
    assert data["build"]["commit"] and data["build"]["frontend_hash"]
    assert data["readiness"]["components"]["tts"]["ready"] is True
    assert data["readiness"]["components"]["tts"]["available_voices"] == ["B", "01", "13"]


def test_every_bootstrap_available_voice_previews_successfully(app, media, monkeypatch):
    calls = []

    def synth(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        calls.append(voice)
        yield b"\x01\x00" * 32, 24000

    media.synthesize = synth
    media.voices = ({"id": "B", "name": "小红"}, {"id": "13", "name": "小优"})
    media.default_voice = "B"
    media.voice_catalog = (
        {"id": "B", "name": "小红", "voice": "B", "model": "base", "backend": "base",
         "deployed": True, "available": True, "role_group": "female",
         "health": "ready", "reason": None},
        {"id": "13", "name": "小优", "voice": "13", "model": "base", "backend": "base",
         "deployed": True, "available": True, "role_group": "female",
         "health": "ready", "reason": None},
        {"id": "ao", "name": "小奥", "voice": "ao", "model": None, "backend": None,
         "deployed": False, "available": False, "role_group": "male",
         "health": "degraded", "reason": "not_deployed"},
        {"id": "lin", "name": "小林", "voice": "lin", "model": None, "backend": None,
         "deployed": False, "available": False, "role_group": "male",
         "health": "degraded", "reason": "not_deployed"},
    )
    media.tts_status = {"backend": "lab", "status": "ready", "available_voices": ["B", "13"]}
    monkeypatch.setattr("app.lab.health", lambda timeout_s=2.0: {
        "ok": True, "loaded": True, "models": ["base"],
        "queue": {"worker_alive": True},
        "voices": {"B": {"name": "小红", "backend": "base"},
                   "13": {"name": "小优", "backend": "base"}},
    })
    client = app.test_client()
    client.get("/")
    data = client.get("/api/session/bootstrap", headers={"X-Page-ID": "page-preview"}).json
    available = [v["id"] for v in data["voices"]]
    assert available == ["B", "13"]
    for voice_id in available:
        response = client.post(f"/api/voices/{voice_id}/preview",
                               headers={"Origin": "http://localhost"})
        assert response.status_code == 200, voice_id
        assert response.headers["X-Voice-ID"] == voice_id
        assert response.data[:4] == b"RIFF"
    assert calls == available
    # 未部署的男声音色不能出现在 UI，也不能被预览接口偷偷合成。
    for unavailable in ("ao", "lin"):
        response = client.post(f"/api/voices/{unavailable}/preview",
                               headers={"Origin": "http://localhost"})
        assert response.status_code == 404
        assert response.json["error"]["code"] == "VOICE_NOT_FOUND"
    assert calls == available


def test_ready_reports_dependency_failure_while_health_stays_liveness_only(app, media):
    media.synthesize = None
    media.voices = ()
    media.tts_status = {"backend": "lab", "status": "unavailable",
                        "reason": "server_unhealthy", "available_voices": []}
    media.open_asr = None
    media.asr_status = {"backend": "funasr", "status": "unavailable",
                        "reason": "ConnectionError"}
    client = app.test_client()
    client.get("/")
    health = client.get("/health")
    assert health.status_code == 200
    assert health.json == {"status": "ok", "v": 1}
    ready = client.get("/ready")
    assert ready.status_code == 503
    body = ready.json
    assert body["ready"] is False and body["status"] == "not_ready"
    assert body["components"]["tts"]["ready"] is False
    assert body["components"]["tts"]["reason"] == "server_unhealthy"
    assert body["components"]["asr"]["ready"] is False
    assert body["components"]["dialogue"]["ready"] is False
    assert body["components"]["policy"]["crisis_text_approved"] is False
    assert "photo_avatar" in body["components"]
    assert set(body["components"]["photo_avatar"]) >= {"ready", "missing", "mode"}
    response = client.get("/api/session/bootstrap", headers={"X-Page-ID": "page-not-ready"})
    assert response.status_code == 200, response.data[:500]
    data = response.json
    assert data["features"]["tts"] is False and data["voices"] == []
    assert data["readiness"]["ready"] is False


def test_forged_role_voice_combinations_are_rejected_atomically(app, origin, media):
    heard = []

    def synth(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        heard.append(voice)
        yield b"\x01\x00" * 8, 24000

    media.synthesize = synth
    media.voices = ({"id": "B", "name": "小红"}, {"id": "13", "name": "小优"})
    media.default_voice = "B"
    media.voice_catalog = (
        {"id": "B", "name": "小红", "voice": "B", "role_group": "female",
         "deployed": True, "available": True, "health": "ready", "reason": None},
        {"id": "13", "name": "小优", "voice": "13", "role_group": "female",
         "deployed": True, "available": True, "health": "ready", "reason": None},
        {"id": "ao", "name": "小奥", "voice": "ao", "role_group": "male",
         "deployed": False, "available": False, "health": "degraded",
         "reason": "not_deployed"},
        {"id": "lin", "name": "小林", "voice": "lin", "role_group": "male",
         "deployed": False, "available": False, "health": "degraded",
         "reason": "not_deployed"},
    )
    media.tts_status = {"backend": "lab", "status": "ready", "available_voices": ["B", "13"]}
    client = app.test_client()
    client.get("/")
    sid = bootstrap(client, "page-roles")
    with connect(client, origin) as ws:
        send(ws, sid, "session.ready", audio_output=False, role="psyche", voice="B")
        receive(ws, sid, "turn.state")
        for _ in range(2):
            shown(ws, sid, receive(ws, sid, "reply.text"))
        assert receive(ws, sid, "turn.state")["state"] == "ready"
        send(ws, sid, "session.ready", audio_output=True, role="psyche", voice="B")
        heard.clear()

        # 男角色 + 女声：服务端必须拒绝且不能改动当前音色。
        send(ws, sid, "session.ready", audio_output=False, role="lin", voice="B")
        assert receive(ws, sid, "session.error")["code"] == "VOICE_NOT_ALLOWED"
        # 未部署的男声：即使角色匹配也必须报不可用，而不是 400/静默换声。
        send(ws, sid, "session.ready", audio_output=False, role="lin", voice="ao")
        assert receive(ws, sid, "session.error")["code"] == "VOICE_NOT_AVAILABLE"
        # 伪造未知角色：即使绕过前端，协议层也会直接拒绝。
        ws.send(json.dumps({"v": 1, "type": "session.ready", "session_id": sid,
                            "audio_output": False, "role": "nobody", "voice": "B"}))
        assert receive(ws, sid, "session.error")["code"] == "INVALID_EVENT"
        # 男角色没有已部署音色时不能强行开启语音。
        send(ws, sid, "session.ready", audio_output=True, role="lin")
        assert receive(ws, sid, "session.error")["code"] == "VOICE_NOT_ALLOWED"

        # 之前的非法请求都未改动状态：正式回复仍用原音色 B。
        send(ws, sid, "input.text", input_id="role-guard-1", text="你好")
        receive_matching(ws, sid, "reply.text")
        audio = receive_matching(ws, sid, "reply.audio")
        assert audio["voice_id"] == "B"
        assert heard and set(heard) == {"B"}

        # 女角色配男声也拒绝；合法女角色组合可以原子切换。
        send(ws, sid, "session.ready", audio_output=True, role="tang", voice="B")
        send(ws, sid, "session.ready", audio_output=True, role="psyche", voice="13")
        send(ws, sid, "input.text", input_id="role-guard-2", text="你好")
        audio = receive_matching(ws, sid, "reply.audio",
                                 lambda m: m.get("turn_id") != audio.get("turn_id"))
        assert audio["voice_id"] == "13"
        # 自定义角色是服务端白名单里的角色，不是任意布尔值；可使用已部署女声。
        send(ws, sid, "session.ready", audio_output=False, role="custom", voice="13")
        time.sleep(0.15)
        trailing = []
        while True:
            raw = ws.receive(timeout=0.05)
            if raw is None:
                break
            trailing.append(json.loads(raw))
        assert not [m for m in trailing if m["type"] == "session.error"]


def test_unapproved_policy_is_degraded_warning_not_default_startup_blocker(app, media):
    class VerifiedProvider:
        def verify(self):
            return {"configured": True, "verified": True, "ready": True,
                    "mode": "provider", "probed_at": 1.0, "error": None}
        def generate(self, _ctx):
            return {"intent": "listen", "voice_style": "gentle",
                    "sentences": ["我在听。"], "memory_draft": None}
        def review(self, _ctx, _cand):
            return True
        def generate_stream(self, _ctx):
            yield "我在听。"

    provider = VerifiedProvider()
    media.open_asr = lambda *a, **k: None
    media.synthesize = lambda *a, **k: iter(())
    media.tts_status = {}
    media.asr_status = {}
    service.configure(store=app.extensions["psyche_memory"],
                      generator=provider.generate, reviewer=provider.review,
                      stream_generator=provider.generate_stream)
    client = app.test_client()
    client.get("/")
    ready = client.get("/ready")
    assert ready.status_code == 200
    body = ready.json
    assert body["ready"] is True
    assert body["status"] == "degraded"
    assert "policy" not in body["required"]
    assert body["components"]["policy"]["ready"] is False
    assert body["components"]["policy"]["blocking"] is False
    assert {"component": "policy", "state": "degraded",
            "reason": "crisis_text_unapproved"} in body["warnings"]
    assert all(item["component"] != "policy" or item["reason"] == "crisis_text_unapproved"
               for item in body["warnings"])
    data = client.get("/api/session/bootstrap", headers={"X-Page-ID": "policy-warn"}).json
    assert data["features"]["tts"] is True and data["features"]["asr"] is True
    assert data["readiness"]["status"] == "degraded"


def test_ready_reflects_auto_tts_lab_cloud_lab_transitions(app, media, monkeypatch):
    import types
    import app.media as media_module

    for key in ("PSYCHE_TTS_BACKEND", "PSYCHE_TTS_URL", "PSYCHE_TTS_TOKEN",
                "DASHSCOPE_API_KEY", "DASHSCOPE_API_HOST", "PSYCHE_TTS_CLOUD_MODEL",
                "PSYCHE_TTS_VOICE", "PSYCHE_TTS_TRIM_SILENCE", "PSYCHE_TTS_VOICES_STATE"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "auto")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "x")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "x")
    monkeypatch.setattr(media_module, "find_spec", lambda name: object())
    state = {"up": True}

    def health(timeout_s=1.0):
        if not state["up"]:
            raise OSError("lab offline")
        return {
            "ok": True, "loaded": True, "models": ["base", "lora01"],
            "queue": {"worker_alive": True},
            "voices": {vid: {"name": name, "backend": "lora01" if vid == "01" else "base"}
                       for vid, name in media_module.lab.VOICES.items()},
        }

    def lab_synth(text, style, cancelled, **kwargs):
        yield b"\x01\x00", 22050

    def cloud_synth(text, style, cancelled, **kwargs):
        yield b"\x02\x00", 24000

    monkeypatch.setattr(media_module.lab, "health", health)
    monkeypatch.setattr(media_module.lab, "synthesize", lab_synth)
    monkeypatch.setattr(media_module.tts, "synthesize", cloud_synth)
    monkeypatch.setattr(media_module.tts, "voices", lambda: [
        {"id": "B", "name": "小红", "voice": "cloud-B"},
        {"id": "13", "name": "小优", "voice": "cloud-13"},
    ])
    clock = {"now": 70_000.0}
    monkeypatch.setattr(media_module, "time", lambda: clock["now"])
    built = media_module.Media.from_environment(
        types.SimpleNamespace(warning=lambda *a, **k: None))
    built.asr_status = {"backend": "stub", "status": "ready", "configured": True,
                        "verified": True, "ready": True, "reason": None}
    media.__dict__.update(built.__dict__)
    client = app.test_client()
    client.get("/")

    lab_body = client.get("/ready").json
    assert lab_body["components"]["tts"]["backend"] == "lab"
    assert lab_body["components"]["tts"]["ready"] is True
    assert [v["id"] for v in lab_body["voices"]] == ["B", "01", "13", "ao", "lin"]
    assert [v["id"] for v in lab_body["voice_catalog"]] == ["B", "01", "13", "ao", "lin"]
    assert all(v["available"] for v in lab_body["voice_catalog"])

    state["up"] = False
    cloud_body = client.get("/ready").json
    assert cloud_body["components"]["tts"]["backend"] == "cloud"
    assert cloud_body["components"]["tts"]["ready"] is True
    assert [v["id"] for v in cloud_body["voices"]] == ["B", "13"]
    assert [v["id"] for v in cloud_body["voice_catalog"]] == ["B", "13"]
    assert all(v["backend"] == "cloud" and v["available"] for v in cloud_body["voice_catalog"])
    assert media.cloud_voice("B") == "cloud-B"

    state["up"] = True
    # The failure cache cools down; /ready after the cooldown re-probes lab.
    clock["now"] += media_module._TTS_FAILURE_COOLDOWN_S + 0.01
    recovered = client.get("/ready").json
    assert recovered["components"]["tts"]["backend"] == "lab"
    assert recovered["components"]["tts"]["ready"] is True
    assert [v["id"] for v in recovered["voices"]] == ["B", "01", "13", "ao", "lin"]
    assert [v["id"] for v in recovered["voice_catalog"]] == ["B", "01", "13", "ao", "lin"]
    assert all(v["available"] and v["backend"] != "cloud"
               for v in recovered["voice_catalog"])


def test_ready_returns_503_when_provider_probe_gate_fails(app, media):
    from io import BytesIO
    from conversation.provider import ChatProvider

    def fake(req, *, timeout):
        body = json.loads(req.data)
        payload = ({"intent": "listen", "sentences": [], "voice_style": "gentle",
                    "memory_draft": None}
                   if body["max_tokens"] == 600 else {"allow": True})
        return BytesIO(json.dumps({"choices": [{"message": {
            "content": json.dumps(payload)}}]}).encode())

    provider = ChatProvider("http://localhost:8000/v1/chat/completions", "generator",
                            reviewer_model="reviewer", transport=fake)
    service.configure(store=app.extensions["psyche_memory"],
                      generator=provider.generate, reviewer=provider.review,
                      stream_generator=provider.generate_stream)
    client = app.test_client()
    client.get("/")
    response = client.get("/ready")
    assert response.status_code == 503
    body = response.json
    dialogue_state = body["components"]["dialogue"]
    assert dialogue_state["configured"] is True
    assert dialogue_state["verified"] is False and dialogue_state["ready"] is False
    assert dialogue_state["reason"] == "provider_probe_failed"
    assert body["ready"] is False


def test_corrupted_model_file_returns_503_model_hash_mismatch(app, media, tmp_path, monkeypatch):
    import app as app_module
    import hashlib
    model_root = tmp_path / "photo"
    model_root.mkdir()
    (model_root / "face_landmarker.task").write_bytes(b"not-a-real-model")
    monkeypatch.setitem(app_module.PHOTO_MODEL_HASHES, "face_landmarker.task",
                        hashlib.sha256(b"expected-model").hexdigest())
    app.config["PHOTO_MODEL_ROOT"] = model_root
    client = app.test_client()
    client.get("/")
    response = client.get("/ready")
    assert response.status_code == 503
    body = response.json
    assert body["ready"] is False
    assert body["reason"] == "model_hash_mismatch"
    assert body["integrity"]["ready"] is False
    assert body["components"]["photo_avatar"]["ready"] is False
    assert body["components"]["photo_avatar"]["reason"] == "model_hash_mismatch"
    assert body["components"]["photo_avatar"]["mismatched"] == ["face_landmarker.task"]
    assert any(item.get("reason") == "model_hash_mismatch" for item in body["failures"])


def test_corrupted_scene_model_file_returns_503_model_hash_mismatch(app, media, tmp_path):
    scene_root = tmp_path / "scene"
    scene_root.mkdir()
    (scene_root / "places365.onnx").write_bytes(b"not-the-real-places-model")
    app.config["SCENE_MODEL_ROOT"] = scene_root
    client = app.test_client()
    client.get("/")
    response = client.get("/ready")
    assert response.status_code == 503
    body = response.json
    assert body["ready"] is False
    assert body["reason"] == "model_hash_mismatch"
    assert body["integrity"]["ready"] is False
    assert body["integrity"]["mismatched"]["scene_model"] == ["places365.onnx"]
    scene = body["components"]["scene_model"]
    assert scene["ready"] is False
    assert scene["reason"] == "model_hash_mismatch"
    assert scene["mismatched"] == ["places365.onnx"]
    assert all(isinstance(value, str) for value in scene["expected_hashes"].values())
    assert any(item.get("component") == "scene_model"
               and item.get("reason") == "model_hash_mismatch" for item in body["failures"])


def test_ready_marks_fixture_asr_test_only_not_ready(app, media):
    media.open_asr = lambda *a, **k: None
    media.asr_status = {"backend": "fixture", "status": "test_only", "test_only": True,
                        "configured": True, "verified": False, "ready": False,
                        "reason": "test_only_backend"}
    client = app.test_client()
    client.get("/")
    body = client.get("/ready").json
    assert body["ready"] is False
    assert body["components"]["asr"]["ready"] is False
    assert body["components"]["asr"]["state"] == "test_only"
    assert body["components"]["asr"]["test_only"] is True
    assert "asr" in [item["component"] for item in body["failures"]]


# ---------------------------------------------------------------------------
# B002 / T009–T010：ASR 流代次隔离（迟到/失效回调丢弃，旧输入提交 0）
# ---------------------------------------------------------------------------

def _pump_until(ws, sid, predicate, seen=None, timeout=5.0):
    """收集消息直到 predicate(seen, message) 为真，并逐条走事件合同校验。"""
    seen = [] if seen is None else seen
    deadline = time.time() + timeout
    while time.time() < deadline:
        raw = ws.receive(timeout=max(0.01, min(0.05, deadline - time.time())))
        if raw is None:
            continue
        message = json.loads(raw)
        validate_message("server", message, CATALOG)
        assert message["session_id"] == sid
        seen.append(message)
        if predicate(seen, message):
            return seen
    raise AssertionError(seen)


def _pump_for(ws, sid, seconds, seen):
    deadline = time.time() + seconds
    while time.time() < deadline:
        raw = ws.receive(timeout=0.03)
        if raw is None:
            continue
        message = json.loads(raw)
        validate_message("server", message, CATALOG)
        assert message["session_id"] == sid
        seen.append(message)
    return seen


def _wait_until(predicate, timeout=2.0):
    deadline = time.time() + timeout
    while time.time() < deadline:
        if predicate():
            return True
        time.sleep(0.005)
    return False


def test_t009_closed_asr_stream_late_final_dropped_second_stream_recognizes_next(app, origin, media):
    silence = b64encode(bytes(640)).decode("ascii")
    for run in range(50):
        streams = []

        class ClosingAsr:
            def __init__(self, session_id, on_transcript, *, on_speech=None, on_segment=None, on_error=None):
                self.index = len(streams) + 1
                self.on_transcript = on_transcript
                self.on_speech = on_speech
                self.on_segment = on_segment
                self.on_error = on_error
                self.close_calls = 0
                self.fed = []
                streams.append(self)

            def feed(self, pcm, seq, t_ms):
                self.fed.append((seq, t_ms))
                # 第二路音频输入只有静音；受控适配器在第二帧给出“下一句”。
                if self.index == 2 and seq == 1:
                    self.on_speech(True, 40, 0.5)
                    self.on_transcript("A-next", "下一句，我说完了。", True)
                    self.on_segment(SegmentInfo("A-next", "下一句，我说完了。", 800, 20, 820, 840))
                    self.on_speech(False, 840, 0.0)

            def close(self):
                self.close_calls += 1
                if self.index == 1:
                    # 旧流 close 返回“旧录音里的话，我说完了。”：句子不得提交、不得闪现。
                    self.on_transcript("A-old", "旧录音里的话，我说完了。", True)
                    self.on_speech(True, 0, 0.5)
                    self.on_segment(SegmentInfo("A-old", "旧录音里的话，我说完了。", 2000, 0, 2000, 2700))
                    self.on_speech(False, 2700, 0.0)
                    self.on_error("ASR_UNAVAILABLE", "旧流关闭残留", True)

        media.open_asr = lambda *args, **kwargs: ClosingAsr(*args, **kwargs)
        client = app.test_client()
        client.get("/")
        sid = bootstrap(client)
        with connect(client, origin) as ws:
            ready(ws, sid)
            send(ws, sid, "input.audio", seq=0, epoch=1, t_ms=0,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
            assert _wait_until(lambda: len(streams) >= 1), f"run {run}: 第一路未打开"
            send(ws, sid, "input.audio", seq=0, epoch=2, t_ms=0,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
            assert _wait_until(lambda: len(streams) >= 2), f"run {run}: 第二路未打开"
            assert _wait_until(lambda: streams[0].close_calls >= 1), f"run {run}: 旧流未关闭"
            send(ws, sid, "input.audio", seq=1, epoch=2, t_ms=20,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
            seen = _pump_until(
                ws, sid,
                lambda seen, m: m["type"] == "turn.state" and m.get("reason") == "voice_input",
            )
            _pump_for(ws, sid, 0.12, seen)

        texts = [m["text"] for m in seen if m["type"] == "transcript"]
        assert not any("旧录音" in t for t in texts), (run, texts)
        assert not any("旧流关闭残留" in m.get("message", "")
                       for m in seen if m["type"] == "session.error"), (run, seen)
        finals = [m["text"] for m in seen if m["type"] == "transcript" and m["is_final"]]
        assert finals == ["下一句，我说完了。"], (run, finals)
        commits = [m for m in seen if m["type"] == "turn.state" and m.get("reason") == "voice_input"]
        assert len(commits) == 1, (run, commits)
        assert not any("旧录音" in m.get("text", "") for m in seen if m["type"] == "reply.text")
        assert streams[0].close_calls == 1 and len(streams) == 2, run
        assert streams[1].fed == [(0, 0), (1, 20)], (run, streams[1].fed)


def test_t010_switching_input_epoch_drops_stale_callbacks_and_consumes_b_once(app, origin, media):
    silence = b64encode(bytes(640)).decode("ascii")
    for run in range(50):
        # before：A 的失效事件全部在切换后到达（入队端丢弃）；
        # after：A 先把 partial/final/speech/segment 入队并被消费，切换清空后再迟到。
        mode = "before" if run % 2 == 0 else "after"
        streams = []

        class SwitchAsr:
            def __init__(self, session_id, on_transcript, *, on_speech=None, on_segment=None, on_error=None):
                self.index = len(streams) + 1
                self.cb = dict(on_transcript=on_transcript, on_speech=on_speech,
                               on_segment=on_segment, on_error=on_error)
                self.close_calls = 0
                streams.append(self)

            def emit_stale(self, tag):
                self.cb["on_transcript"](f"{tag}-p", f"{tag}旧稿，因为", False)
                self.cb["on_transcript"](f"{tag}-f", f"{tag}旧终稿，因为", True)
                self.cb["on_speech"](True, 0, 0.6)
                self.cb["on_segment"](SegmentInfo(f"{tag}-f", f"{tag}旧终稿，因为", 900, 0, 900, 1600))
                self.cb["on_speech"](False, 1600, 0.0)
                self.cb["on_error"]("ASR_UNAVAILABLE", f"{tag}错误", True)

            def feed(self, pcm, seq, t_ms):
                if self.index == 1:
                    if mode == "after" and seq == 0:
                        # 入队后切换：事件先入队并被当前流消费，随后再切到 B。
                        self.cb["on_transcript"]("A-pre-p", "Apre旧稿，因为", False)
                        self.cb["on_transcript"]("A-pre-f", "Apre旧终稿，因为", True)
                        self.cb["on_speech"](True, 0, 0.6)
                        self.cb["on_segment"](SegmentInfo("A-pre-f", "Apre旧终稿，因为", 900, 0, 900, 1600))
                        self.cb["on_error"]("ASR_UNAVAILABLE", "Apre旧错，因为", True)
                    return
                if seq == 0:
                    self.cb["on_transcript"]("B0", "B开始", False)
                elif seq == 1:
                    # B 的 final/segment 重复送达：final 只消费一次。
                    self.cb["on_transcript"]("B1", "B的下一句，我说完了。", True)
                    self.cb["on_transcript"]("B1", "B的下一句，我说完了。", True)
                    self.cb["on_segment"](SegmentInfo("B1", "B的下一句，我说完了。", 900, 0, 900, 900))
                    self.cb["on_segment"](SegmentInfo("B1", "B的下一句，我说完了。", 900, 0, 900, 900))

            def close(self):
                self.close_calls += 1

        media.open_asr = lambda *args, **kwargs: SwitchAsr(*args, **kwargs)
        client = app.test_client()
        client.get("/")
        sid = bootstrap(client)
        with connect(client, origin) as ws:
            ready(ws, sid)
            seen = []
            send(ws, sid, "input.audio", seq=0, epoch=1, t_ms=0,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
            assert _wait_until(lambda: len(streams) >= 1), f"run {run}: 输入A未打开"
            if mode == "after":
                _pump_until(
                    ws, sid,
                    lambda seen, m: m["type"] == "session.error" and m.get("message") == "Apre旧错，因为",
                    seen, timeout=3.0,
                )
            send(ws, sid, "input.audio", seq=0, epoch=2, t_ms=0,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
            assert _wait_until(lambda: len(streams) >= 2), f"run {run}: 输入B未打开"
            marker = _pump_until(
                ws, sid,
                lambda seen, m: m["type"] == "transcript" and m.get("text") == "B开始",
                seen, timeout=3.0,
            )
            marker_at = len(marker) - 1
            # 切换完成后 A 的 partial/final/speech/segment/error 全部迟到。
            streams[0].emit_stale("Apost")
            send(ws, sid, "input.audio", seq=1, epoch=2, t_ms=20,
                 sample_rate=16000, codec="pcm_s16le", data=silence)
            _pump_until(
                ws, sid,
                lambda seen, m: m["type"] == "turn.state" and m.get("reason") == "voice_input",
                seen, timeout=3.0,
            )
            _pump_for(ws, sid, 0.1, seen)
            assert _wait_until(lambda: streams[0].close_calls >= 1), f"run {run}: A 未关闭"

        post = seen[marker_at + 1:]
        assert not any("Apost" in m.get("text", "") for m in post if m["type"] == "transcript"), (run, post)
        assert not any("Apost" in m.get("message", "") for m in post if m["type"] == "session.error"), (run, post)
        assert not any(m["type"] == "session.error" for m in post), (run, post)
        finals = [m["text"] for m in seen if m["type"] == "transcript" and m["is_final"]]
        assert finals == ["B的下一句，我说完了。"], (run, finals)
        commits = [m for m in seen if m["type"] == "turn.state" and m.get("reason") == "voice_input"]
        assert len(commits) == 1, (run, commits)
        assert streams[0].close_calls == 1 and len(streams) == 2, (run, [s.close_calls for s in streams])
        if mode == "after":
            pre = seen[:marker_at]
            # 切换前入队并被消费的只是旧流当时有效的预览，没有 final 提交。
            assert any(m["type"] == "transcript" and "Apre旧终稿" in m.get("text", "") and not m["is_final"]
                       for m in pre), (run, pre)
            assert not any(m["type"] == "transcript" and m["is_final"] and "Apre" in m.get("text", "")
                           for m in pre), (run, pre)
        else:
            assert not any("Apost" in json.dumps(m, ensure_ascii=False) for m in seen), run
