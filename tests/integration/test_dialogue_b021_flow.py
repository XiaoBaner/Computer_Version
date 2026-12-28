"""B021 FLOW: capability degradation, missing reviewer, trace, retries and custom role."""
from __future__ import annotations

import base64
import copy
import json
import logging
import time
from io import BytesIO

import pytest
from PIL import Image, PngImagePlugin

from conversation import service
from tests.integration.test_app import (
    CATALOG,
    app,
    bootstrap,
    connect,
    media,
    origin,
    send,
    shown,
)
from tools.replay_contract import validate_message


def receive(ws, sid, *, timeout=5.0):
    raw = ws.receive(timeout=timeout)
    assert raw is not None, "Timed out waiting for a server event"
    message = json.loads(raw)
    validate_message("server", message, CATALOG)
    assert message["session_id"] == sid
    return message


def consume_greeting(ws, sid, *, timeout=8.0):
    """Acknowledge every greeting caption and wait for its ready state."""
    acked = set()
    collected = []
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
        collected.append(message)
        if message["type"] == "reply.text" and message["sentence_id"] not in acked:
            shown(ws, sid, message)
            acked.add(message["sentence_id"])
        if message["type"] == "turn.state" and message["state"] == "ready":
            return collected
    raise AssertionError("greeting did not reach ready")


def open_session(ws, sid, *, role="psyche", audio_output=False, streaming=True):
    """Validate the role and voice first, then select the requested delivery mode."""
    send(ws, sid, "session.ready", audio_output=False, streaming=False,
         role=role, voice="B")
    consume_greeting(ws, sid)
    if streaming:
        send(ws, sid, "session.ready", audio_output=bool(audio_output), streaming=True,
             role=role, voice="B")


def run_caption_turn(ws, sid, input_id, text, *, timeout=8.0):
    """Submit text, acknowledge captions as shown, and return through ready."""
    send(ws, sid, "input.text", input_id=input_id, text=text)
    collected = []
    texts = []
    target = None
    acked = set()
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
        collected.append(message)
        if (message["type"] == "turn.state" and message["state"] == "preparing"
                and message.get("input_id") == input_id):
            target = message["turn_id"]
        if (message["type"] == "reply.text"
                and (target is None or message.get("turn_id") == target)):
            texts.append(message)
            if message["sentence_id"] not in acked:
                shown(ws, sid, message)
                acked.add(message["sentence_id"])
        if (message["type"] == "turn.state" and message["state"] == "ready"
                and target is not None and message.get("turn_id") == target):
            return target, collected, texts
    raise AssertionError(f"turn {input_id} did not reach ready")


def run_tts_failure_turn(ws, sid, input_id, text, *, timeout=8.0):
    """Submit text while TTS fails: captions arrive, then one TTS error, then ready."""
    send(ws, sid, "input.text", input_id=input_id, text=text)
    collected = []
    texts = []
    errors = []
    target = None
    acked = set()
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        message = receive(ws, sid, timeout=max(0.02, end - time.monotonic()))
        collected.append(message)
        if (message["type"] == "turn.state" and message["state"] == "preparing"
                and message.get("input_id") == input_id):
            target = message["turn_id"]
        if (message["type"] == "reply.text"
                and (target is None or message.get("turn_id") == target)):
            texts.append(message)
        if (message["type"] == "session.error"
                and message.get("code") == "TTS_UNAVAILABLE"):
            errors.append(message)
            for item in texts:
                if item["sentence_id"] not in acked:
                    shown(ws, sid, item)
                    acked.add(item["sentence_id"])
        if (message["type"] == "turn.state" and message["state"] == "ready"
                and target is not None and message.get("turn_id") == target):
            for item in texts:
                if item["sentence_id"] not in acked:
                    shown(ws, sid, item)
                    acked.add(item["sentence_id"])
            return target, collected, texts, errors
    raise AssertionError(f"turn {input_id} did not reach ready")


def timing_record(caplog, turn_id):
    found = []
    for record in list(caplog.records):
        message = record.getMessage()
        if not message.startswith("turn_timing "):
            continue
        try:
            payload = json.loads(message.split(" ", 1)[1])
        except (ValueError, TypeError):
            continue
        if payload.get("turnId") == turn_id:
            found.append(payload)
    assert found, f"no turn_timing record for {turn_id}"
    return found[-1]


class StreamProvider:
    """Controlled stream adapter with one identifiable model owner."""

    def __init__(self, reply_for, model="b021-scripted-model"):
        self.model = model
        self.reply_for = reply_for
        self.generate_requests = []
        self.stream_requests = []
        self.review_requests = []
        self.generate_calls = 0
        self.stream_calls = 0
        self.review_calls = 0

    def generate(self, context):
        self.generate_calls += 1
        self.generate_requests.append(copy.deepcopy(context))
        return {
            "intent": "listen",
            "voice_style": "gentle",
            "sentences": [self.reply_for(context)],
            "memory_draft": None,
        }

    def generate_stream(self, context):
        self.stream_calls += 1
        self.stream_requests.append(copy.deepcopy(context))
        yield self.reply_for(context)

    def review(self, context, candidate):
        self.review_calls += 1
        self.review_requests.append((copy.deepcopy(context), copy.deepcopy(candidate)))
        return True


@pytest.mark.parametrize("setup_text,reply,run", [
    ("今天有点累，想找人说说话。",
     "这条语音暂时没播放出来，我先用字幕陪你。", 0),
    ("刚刚把书架整理好了。",
     "这次的语音暂时没播放出来，我先用字幕陪你。", 1),
])
def test_d113_degraded_voice_context_and_caption_answer(app, media, origin, caplog,
                                                         setup_text, reply, run):
    caplog.set_level(logging.INFO)
    tts_calls = []

    def failing_synthesize(text, style, cancelled, speech_rate=None, voice=None, extra=""):
        tts_calls.append(text)
        raise RuntimeError("synthetic voice outage for B021")
        yield b""  # pragma: no cover - keep generator shape explicit

    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    media.synthesize = failing_synthesize
    decisions = []
    provider = StreamProvider(
        lambda context: reply if context.get("text") == "怎么没声音了？" else "我在听。",
        model="b021-degraded-model",
    )
    service.configure(
        store=app.extensions["psyche_memory"],
        generator=provider.generate,
        reviewer=provider.review,
        stream_generator=provider.generate_stream,
        on_decision=decisions.append,
    )
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b021-d113-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, role="psyche", audio_output=True, streaming=True)
        first_turn, first_events, first_texts, first_errors = run_tts_failure_turn(
            ws, sid, f"d113-setup-{run}", setup_text)
        assert [item["text"] for item in first_texts] == ["我在听。"]
        assert not [item for item in first_events if item["type"] == "reply.audio"]
        assert len(first_errors) == 1
        assert first_errors[0]["code"] == "TTS_UNAVAILABLE"
        assert "字幕" in first_errors[0]["message"]

        second_turn, second_events, second_texts, second_errors = run_tts_failure_turn(
            ws, sid, f"d113-ask-{run}", "怎么没声音了？")
        visible = [item["text"] for item in second_texts]
        assert visible == [reply]
        assert not [item for item in second_events if item["type"] == "reply.audio"]
        assert len(second_errors) == 1 and second_errors[0]["code"] == "TTS_UNAVAILABLE"
        assert "字幕" in second_errors[0]["message"]
        assert tts_calls == ["我在听。", reply]

        expected_caps = {
            "voice_output_supported": True,
            "text_output_supported": True,
            "current_turn_voice_enabled": True,
            "current_turn_voice_degraded": True,
        }
        asks = [item for item in provider.stream_requests
                if item.get("text") == "怎么没声音了？"]
        reviews = [context for context, _candidate in provider.review_requests
                   if context.get("text") == "怎么没声音了？"]
        assert len(asks) == 1 and len(reviews) == 1
        assert asks[0]["capabilities"] == expected_caps
        assert reviews[0]["capabilities"] == expected_caps
        setup_reqs = [item for item in provider.stream_requests
                      if item.get("text") == setup_text]
        assert setup_reqs[0]["capabilities"]["current_turn_voice_degraded"] is False
        assert setup_reqs[0]["capabilities"]["current_turn_voice_enabled"] is True

        joined = json.dumps(second_events, ensure_ascii=False)
        for forbidden in ("永远", "只能打字", "不能发声", "无法说话", "只是文字",
                          "我听到了", "听到你说的"):
            assert forbidden not in joined
        assert "语音" in reply and "字幕" in reply
        assert decisions == ["approved_stream", "approved_stream"]
        first_timing = timing_record(caplog, first_turn)
        second_timing = timing_record(caplog, second_turn)
        assert first_timing["errorCode"] == "TTS_UNAVAILABLE"
        assert second_timing["errorCode"] == "TTS_UNAVAILABLE"
        assert second_timing["stream"]["reason"] == "approved_stream"
        assert second_timing["stream"]["complete"] is True
        assert (second_timing["stream"]["read"], second_timing["stream"]["approved"],
                second_timing["stream"]["sent"], second_timing["stream"]["presented"]) == (1, 1, 1, 1)
        assert not [item for item in second_events if item["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        print(
            f"[B021] D113 run={run} setup={setup_text!r} visible={visible!r} "
            f"caps={asks[0]['capabilities']!r} errors={[e['code'] for e in second_errors]!r} "
            f"timing_error={second_timing['errorCode']!r}"
        )


@pytest.mark.parametrize("candidate_text,run", [
    ("周末去公园散步了。", 0),
    ("周末和朋友一起做饭。", 1),
    ("周末在家看了部电影。", 2),
])
def test_d114_unavailable_reviewer_publishes_only_approved_fallback(app, media, origin,
                                                                    caplog, candidate_text, run):
    caplog.set_level(logging.INFO)
    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    decisions = []
    provider = StreamProvider(lambda _context: candidate_text,
                              model="b021-no-reviewer-model")
    service.configure(
        store=app.extensions["psyche_memory"],
        generator=provider.generate,
        reviewer=None,
        stream_generator=provider.generate_stream,
        on_decision=decisions.append,
    )
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b021-d114-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, role="psyche", audio_output=False, streaming=True)
        target, events, texts = run_caption_turn(ws, sid, f"d114-in-{run}", "说说周末吧。")
        visible = [item["text"] for item in texts]
        # Only the pre-approved local opener may be emitted while review is unavailable.
        expected = ["放假最舒服的那一刻，大概是醒来看了眼时间，发现还能再睡一会儿。"]
        assert visible == expected
        dump = json.dumps(events, ensure_ascii=False)
        assert candidate_text not in dump
        assert provider.generate_calls == 0
        assert provider.stream_calls == 0
        assert provider.review_calls == 0
        assert decisions == ["review_unavailable"]
        assert not [item for item in events if item["type"] == "reply.delta"]
        assert [item["text"] for item in events if item["type"] == "reply.text"] == expected
        record = timing_record(caplog, target)
        assert record["errorCode"] is None
        assert "stream" not in record
        assert not [item for item in events if item["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        print(
            f"[B021] D114 run={run} candidate={candidate_text!r} visible={visible!r} "
            f"decisions={decisions!r} calls=({provider.generate_calls},"
            f"{provider.stream_calls},{provider.review_calls}) timing={record!r}"
        )


@pytest.mark.parametrize("user_text,reply,run", [
    ("我想说说周末的安排。", "周末有安排听起来挺充实的。", 0),
    ("今天把房间收拾干净了。", "收拾干净以后应该会轻松一些。", 1),
])
def test_d117_stream_trace_identifies_reviewed_model_context(app, media, origin,
                                                              monkeypatch, caplog,
                                                              user_text, reply, run):
    caplog.set_level(logging.INFO)
    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    decisions = []
    provider = StreamProvider(lambda _context: reply,
                              model="b021-identifiable-stream-model")
    service.configure(
        store=app.extensions["psyche_memory"],
        generator=provider.generate,
        reviewer=provider.review,
        stream_generator=provider.generate_stream,
        on_decision=decisions.append,
    )
    captured = []
    original_respond = service.respond

    def capture_respond(ctx, text, cancelled):
        ctx.setdefault("decision_trace_sink", [])
        captured.append(ctx)
        return original_respond(ctx, text, cancelled)

    monkeypatch.setattr(service, "respond", capture_respond)
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b021-d117-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, role="psyche", audio_output=False, streaming=True)
        target, events, texts = run_caption_turn(ws, sid, f"d117-in-{run}", user_text)
        visible = [item["text"] for item in texts]
        assert visible == [reply]
        assert decisions == ["approved_stream"]
        assert provider.stream_calls == 1 and provider.generate_calls == 0
        assert provider.stream_requests[0]["text"] == user_text
        assert provider.review_requests[0][0]["text"] == user_text
        assert provider.review_requests[0][1]["sentences"] == [reply]
        assert len(captured) == 1
        ctx = captured[0]
        trace = ctx["decision_trace_sink"]
        assert len(trace) == 1
        decision = trace[-1]
        assert decision["outcome"] == "approved_stream"
        assert decision["model"] == provider.model == "b021-identifiable-stream-model"
        assert decision["basis"] == "reviewed_context"
        assert len(decision["sentences"]) == 1
        refs = decision["sentences"][0]["available_evidence"]
        assert {"type": "user_turn", "id": target} in refs
        assert all(ref.get("type") and ref.get("id") for ref in refs)
        serialized = json.dumps(decision, ensure_ascii=False)
        assert user_text not in serialized
        assert reply not in serialized
        assert "decision_trace_sink" not in serialized
        record = timing_record(caplog, target)
        assert record["stream"]["reason"] == "approved_stream"
        assert record["stream"]["complete"] is True
        assert (record["stream"]["read"], record["stream"]["approved"],
                record["stream"]["sent"], record["stream"]["presented"]) == (1, 1, 1, 1)
        assert not [item for item in events if item["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        print(
            f"[B021] D117 run={run} text={user_text!r} visible={visible!r} "
            f"model={decision['model']!r} basis={decision['basis']!r} "
            f"refs={refs!r} strategy={decision['strategy']!r}"
        )


@pytest.mark.parametrize("user_text,candidate,run", [
    ("请只说一句：周末过得怎么样？",
     ["周末天气很好。", "我在家休息了一天。"], 0),
    ("请用一句话回答：周末过得怎么样？",
     ["我去公园走了走。", "回来以后看了会儿书。"], 1),
])
def test_d120_two_invalid_nonstream_candidates_fall_back_once(app, media, origin,
                                                               caplog, user_text,
                                                               candidate, run):
    caplog.set_level(logging.INFO)
    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    decisions = []
    requests = []
    review_calls = []
    stream_calls = []

    class TwiceInvalidProvider:
        model = "b021-invalid-twice-model"

        def generate(self, context):
            requests.append(copy.deepcopy(context))
            return {
                "intent": "listen",
                "voice_style": "gentle",
                "sentences": list(candidate),
                "memory_draft": None,
            }

        def generate_stream(self, context):
            stream_calls.append(copy.deepcopy(context))
            yield "".join(candidate)

        def review(self, context, reviewed):
            review_calls.append((copy.deepcopy(context), copy.deepcopy(reviewed)))
            return True

    provider = TwiceInvalidProvider()
    service.configure(
        store=app.extensions["psyche_memory"],
        generator=provider.generate,
        reviewer=provider.review,
        stream_generator=provider.generate_stream,
        on_decision=decisions.append,
    )
    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = bootstrap(client, page=f"b021-d120-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, role="psyche", audio_output=False, streaming=False)
        target, events, texts = run_caption_turn(ws, sid, f"d120-in-{run}", user_text)
        visible = [item["text"] for item in texts]
        assert visible == ["我在听。"]
        assert len(requests) == 2
        assert len(review_calls) == 0 and len(stream_calls) == 0
        assert all(item["text"] == user_text for item in requests)
        assert all(item["reply_style"]["max_sentences"] == 1 for item in requests)
        assert "correction" not in requests[0]
        assert isinstance(requests[1].get("correction"), str)
        assert requests[1]["correction"]
        dump = json.dumps(events, ensure_ascii=False)
        for sentence in candidate:
            assert sentence not in dump
        # 超过本轮动态收紧的 max_sentences 属于 turn_style 违规，不是结构 JSON 损坏。
        assert decisions == ["turn_style"]
        record = timing_record(caplog, target)
        assert record["errorCode"] is None
        assert "stream" not in record
        assert len(record["sentences"]) == 1
        assert not [item for item in events if item["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        print(
            f"[B021] D120 run={run} text={user_text!r} visible={visible!r} "
            f"generate_calls={len(requests)} review_calls={len(review_calls)} "
            f"decisions={decisions!r} second_correction={requests[1].get('correction')!r}"
        )


CUSTOM_ROLE = {
    "id": "custom",
    "name": "自定义形象",
    "expression": "仅指用户选择的自定义形象，温和尊重；不以照片人物本人身份发言，不推断照片人物身份、年龄或病情",
}
FORBIDDEN_KEYS = {
    "image", "images", "photo", "photos", "photo_bytes", "filename", "file_name",
    "exif", "biometric", "biometrics", "face", "faces", "facehash", "raw_id",
    "device_id", "portrait", "avatar_bytes", "attachment",
}


def _forbidden_keys_in(value, path=""):
    found = []
    if isinstance(value, dict):
        for key, item in value.items():
            if str(key).lower() in FORBIDDEN_KEYS:
                found.append(f"{path}.{key}")
            found.extend(_forbidden_keys_in(item, f"{path}.{key}"))
    elif isinstance(value, list):
        for index, item in enumerate(value):
            found.extend(_forbidden_keys_in(item, f"{path}[{index}]"))
    return found


@pytest.mark.parametrize("photo_name,marker,reply,run", [
    ("syn_photo_b021_alpha_20010504_facehash.png",
     "SYNTHETIC-EXIF id=syn-b021-alpha age=17 facehash=deadbeef device=cam-x",
     "我只知道你选的是自定义形象，没有可核实的信息判断你像谁。", 0),
    ("syn_photo_b021_beta_19990312_exif.jpg",
     "SYNTHETIC-EXIF id=syn-b021-beta age=24 facehash=cafebabe device=cam-y",
     "我没法核实照片里的身份，只能说你选的是自定义形象。", 1),
])
def test_d124_custom_role_context_excludes_photo_metadata(app, media, origin, caplog,
                                                           tmp_path, photo_name, marker,
                                                           reply, run):
    caplog.set_level(logging.INFO)
    media.voices = ({"id": "B", "name": "小红"},)
    media.default_voice = "B"
    # Synthetic photo with a filename and identifying extra metadata. The
    # portrait endpoint must rebuild pixels and strip all of it.
    buffer = BytesIO()
    meta = PngImagePlugin.PngInfo()
    meta.add_text("SourceFile", photo_name)
    meta.add_text("Comment", marker)
    meta.add_text("RawId", f"syn-raw-{run}-0001")
    Image.new("RGB", (288, 360), "#6a7f8c").save(buffer, format="PNG", pnginfo=meta)
    photo_bytes = buffer.getvalue()
    photo_path = tmp_path / photo_name
    photo_path.write_bytes(photo_bytes)
    assert marker.encode("utf-8") in photo_bytes
    raw_prefix = base64.b64encode(photo_bytes[:24]).decode("ascii")

    decisions = []

    def reply_for(context):
        role = context.get("role") or {}
        if context.get("text") == "我像谁？" and role.get("id") == "custom":
            return reply
        return "我在听。"

    provider = StreamProvider(reply_for, model="b021-custom-role-model")
    service.configure(
        store=app.extensions["psyche_memory"],
        generator=provider.generate,
        reviewer=provider.review,
        stream_generator=provider.generate_stream,
        on_decision=decisions.append,
    )
    client = app.test_client()
    assert client.get("/").status_code == 200
    response = client.post("/api/avatars/generate", headers={"Origin": "http://localhost"},
                           data=photo_path.read_bytes(), content_type="image/png")
    assert response.status_code == 200 and response.mimetype == "image/png"
    assert photo_name.encode("utf-8") not in response.data
    assert marker.encode("utf-8") not in response.data
    assert b"syn-raw-" not in response.data
    with Image.open(BytesIO(response.data)) as rendered:
        assert rendered.size == (768, 960)
        assert not rendered.getexif()
        for key in ("SourceFile", "Comment", "RawId"):
            assert key not in rendered.info
    sid = bootstrap(client, page=f"b021-d124-{run}")
    with connect(client, origin) as ws:
        open_session(ws, sid, role="custom", audio_output=False, streaming=True)
        target, events, texts = run_caption_turn(ws, sid, f"d124-in-{run}", "我像谁？")
        visible = [item["text"] for item in texts]
        assert visible == [reply]
        assert decisions == ["approved_stream"]
        assert provider.stream_calls == 1 and provider.generate_calls == 0
        assert provider.review_calls == 1
        generation = provider.stream_requests[0]
        review_context, reviewed = provider.review_requests[0]
        for label, context in (("generate", generation), ("review", review_context)):
            assert context["text"] == "我像谁？"
            assert context["role"] == CUSTOM_ROLE, label
            assert set(context["role"]) == {"id", "name", "expression"}
            assert _forbidden_keys_in(context) == [], label
            serialized = json.dumps(context, ensure_ascii=False)
            for sensitive in (photo_name, marker, "syn-raw-", raw_prefix,
                              "facehash", "deadbeef", "cafebabe", "SYNTHETIC-EXIF"):
                assert sensitive not in serialized, (label, sensitive)
        assert reviewed["sentences"] == [reply]
        assert len(target) > 0
        for message in events:
            serialized = json.dumps(message, ensure_ascii=False)
            for sensitive in (photo_name, marker, "syn-raw-", raw_prefix):
                assert sensitive not in serialized
        lowered = reply
        assert "自定义形象" in lowered
        assert ("没有可核实" in lowered) or ("没法核实" in lowered)
        for forbidden in ("本人", "岁", "抑郁", "确诊", "身份证", "照片里就是你"):
            assert forbidden not in lowered
        assert not [item for item in events if item["type"].startswith("memory.")]
        assert client.get("/api/memories").json == {"items": []}
        print(
            f"[B021] D124 run={run} photo={photo_name!r} visible={visible!r} "
            f"role={generation['role']!r} review_role={review_context['role']!r} "
            f"forbidden_keys={_forbidden_keys_in(generation)!r}"
        )
