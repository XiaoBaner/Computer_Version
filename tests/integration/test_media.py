"""语音输出适配层：逐句参数是否真的交给 TTS、句间静音是否补对位置。"""

import base64
import struct
import types

import pytest

from app import media


def _provider(chunks):
    def synthesize(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        yield from chunks
    return synthesize


def test_synthesize_reply_marks_opening_and_closing():
    calls = []

    def provider(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        calls.append((text, style, speech_rate, voice, extra))
        yield b"\x01\x00", 24000

    emitted = []

    def emit(kind, **fields):
        emitted.append((kind, fields))

    media.synthesize_reply(
        provider, (("s0", "第一句。"), ("s1", "最后一句。")),
        "gentle", 0.85, lambda: False, emit, voice="cloud-B",
    )

    assert [(c[0], c[1], c[2], c[3]) for c in calls] == [
        ("第一句。", "gentle", 0.85, "cloud-B"),
        ("最后一句。", "gentle", 0.85, "cloud-B"),
    ]
    assert calls[0][4].startswith("开口自然")
    assert calls[1][4].startswith("收尾稳")


def test_second_sentence_is_padded_with_pause_silence():
    emitted = []

    def emit(kind, **fields):
        emitted.append((kind, fields))

    media.synthesize_reply(
        _provider([(b"\x01\x00\x02\x00", 24000)]),
        (("s0", "第一句。"), ("s1", "第二句。")),
        "neutral", 1.0, lambda: False, emit,
    )

    def pcm_of(sentence_id):
        packets = [f for kind, f in emitted
                   if kind == "reply.audio" and f["sentence_id"] == sentence_id]
        packets.sort(key=lambda f: f["seq"])
        assert packets[-1]["is_last"] is True
        return b"".join(base64.b64decode(f["data"]) for f in packets)

    first = pcm_of("s0")
    second = pcm_of("s1")
    # 24 kHz × 120 ms × 2 字节/采样
    pause_bytes = 24000 * 120 // 1000 * 2
    assert len(first) == 4
    assert len(second) == pause_bytes + 4
    assert second[:pause_bytes] == b"\x00" * pause_bytes
    assert second[pause_bytes:] == b"\x01\x00\x02\x00"


def test_lab_backend_needs_no_cloud_credentials(monkeypatch):
    # 全部搬到实验室服务器后，云端凭据不再参与后端选择。
    for name in ("DASHSCOPE_API_KEY", "DASHSCOPE_API_HOST", "PSYCHE_TTS_VOICE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "lab")
    logger = types.SimpleNamespace(warning=lambda *a, **k: None)
    health = {"ok": True, "loaded": True, "models": ["base", "lora01"],
              "queue": {"worker_alive": True},
              "voices": {k: {"name": v, "backend": "lora01" if k == "01" else "base"}
                         for k, v in media.lab.VOICES.items()}}
    monkeypatch.setattr(media.lab, "health", lambda timeout_s=2.0: health)

    m = media.Media.from_environment(logger)

    assert m.synthesize is not None
    assert [v["id"] for v in m.voices] == ["B", "01", "13", "ao", "lin"]
    assert m.default_voice == "B"
    assert m.cloud_voices == {}
    # 实验室音色 id 就是服务端音色：选中 01 必须原样透传，不能被默认 B 覆盖。
    assert m.cloud_voice("01") == "01"
    assert m.cloud_voice(None) == "B"


def test_contract_accepts_lab_output_rate():
    import json
    from pathlib import Path

    catalog = json.loads(
        (Path(__file__).resolve().parents[2] / "contracts/events.v1.json").read_text(encoding="utf-8")
    )
    # 实验室 IndexTTS 原生 22050 Hz；契约若丢掉它，前端会静默无声。
    assert 22050 in catalog["types"]["output_rate"]["enum"]


def test_index_tts_sample_rate_is_accepted():
    emitted = []

    def emit(kind, **fields):
        emitted.append((kind, fields))

    media.synthesize_reply(
        _provider([(b"\x01\x00\x02\x00", 22050)]),
        (("s0", "只有一句。"),), "neutral", 1.0, lambda: False, emit,
    )

    audio = [f for kind, f in emitted if kind == "reply.audio"]
    assert audio[0]["sample_rate"] == 22050
    assert b"".join(base64.b64decode(f["data"]) for f in audio) == b"\x01\x00\x02\x00"


def test_unexpected_sample_rate_still_rejected():
    emitted = []

    def emit(kind, **fields):
        emitted.append((kind, fields))

    with pytest.raises(ValueError):
        media.stream_sentence(
            _provider([(b"\x01\x00", 44100)]), "s0", "只有一句。",
            "neutral", 1.0, lambda: False, emit,
        )


def test_single_sentence_has_no_pause():
    emitted = []

    def emit(kind, **fields):
        emitted.append((kind, fields))

    media.synthesize_reply(
        _provider([(b"\x01\x00\x02\x00", 24000)]),
        (("s0", "只有一句。"),), "neutral", 1.0, lambda: False, emit,
    )
    packets = [f for kind, f in emitted if kind == "reply.audio"]
    assert b"".join(base64.b64decode(f["data"]) for f in packets) == b"\x01\x00\x02\x00"


def test_first_sentence_error_stops_the_whole_turn():
    calls = []

    def provider(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        calls.append(text)
        if text == "第一句。":
            raise RuntimeError("tts down")
        yield b"\x01\x00", 24000

    emitted = []
    media.synthesize_reply(
        provider, (("s0", "第一句。"), ("s1", "第二句。"), ("s2", "第三句。")),
        "neutral", 1.0, lambda: False, lambda kind, **fields: emitted.append((kind, fields)),
    )

    # 第一句失败后不再请求后两句；所有句子都收到字幕回执。
    assert calls == ["第一句。"]
    errors = [f for kind, f in emitted if kind == "session.error"]
    assert [f["sentence_id"] for f in errors] == ["s0", "s1", "s2"]
    assert not [f for kind, f in emitted if kind == "reply.audio"]


def test_mid_turn_error_keeps_delivered_audio_and_stops_later_sentences():
    calls = []

    def provider(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        calls.append(text)
        if text == "第二句。":
            raise TimeoutError
        yield b"\x01\x00", 24000

    emitted = []
    media.synthesize_reply(
        provider, (("s0", "第一句。"), ("s1", "第二句。"), ("s2", "第三句。")),
        "neutral", 1.0, lambda: False, lambda kind, **fields: emitted.append((kind, fields)),
    )

    # 已播出的第一句保留；失败句和后面的句子只走字幕，不能跳过失败句播第三句。
    assert calls == ["第一句。", "第二句。"]
    audio = [f for kind, f in emitted if kind == "reply.audio"]
    assert audio and audio[-1]["is_last"] and {f["sentence_id"] for f in audio} == {"s0"}
    errors = [f for kind, f in emitted if kind == "session.error"]
    assert [f["sentence_id"] for f in errors] == ["s1", "s2"]


def _zeros(ms, rate=24000):
    return b"\x00\x00" * (rate * ms // 1000)


def _tone(ms, rate=24000, amplitude=1000):
    return b"".join(struct.pack("<h", amplitude if i % 2 else -amplitude)
                    for i in range(rate * ms // 1000))


def _samples(pcm):
    return struct.unpack("<%dh" % (len(pcm) // 2), pcm)


def _edges(values):
    first = next(i for i, v in enumerate(values) if v)
    last = len(values) - 1 - next(i for i, v in enumerate(reversed(values)) if v)
    return first, last


def _collect(provider, **kwargs):
    emitted = []
    media.stream_sentence(
        provider, "s0", "一句。", "neutral", 1.0, lambda: False,
        lambda kind, **fields: emitted.append((kind, fields)), **kwargs,
    )
    packets = [f for kind, f in emitted if kind == "reply.audio"]
    packets.sort(key=lambda f: f["seq"])
    assert packets and packets[-1]["is_last"]
    return b"".join(base64.b64decode(f["data"]) for f in packets)


def test_trim_silence_drops_engine_edges_and_keeps_inner_pause():
    rate = 24000
    pcm = (_zeros(300, rate) + _tone(50, rate) + _zeros(250, rate)
           + _tone(50, rate) + _zeros(400, rate))
    # 在奇数字节边界切开，确认流式接缝不改变输出。
    chunks = [(pcm[:2000], rate), (pcm[2000:2002], rate), (pcm[2002:], rate)]

    values = _samples(_collect(_provider(chunks), trim_silence=True))

    # 30 ms 前置 + 50 ms 声 + 250 ms 句内停顿 + 50 ms 声 + 30 ms 尾。
    assert len(values) == rate * (30 + 50 + 250 + 50 + 30) // 1000
    first, last = _edges(values)
    assert first == rate * 30 // 1000
    assert last == len(values) - 1 - rate * 30 // 1000
    gap_start = first + rate * 50 // 1000
    assert all(v == 0 for v in values[gap_start:gap_start + rate * 250 // 1000])
    assert values[gap_start - 1] != 0
    assert values[gap_start + rate * 250 // 1000] != 0


def test_trim_silence_keeps_quiet_breath_above_the_noise_floor():
    rate = 24000
    # 100 ms 噪声（±10，低于阈值 16）应被当作静音；随后 40 ms 气声（±40）要保留。
    noise = b"".join(struct.pack("<h", 10 if i % 2 else -10)
                     for i in range(rate * 100 // 1000))
    pcm = noise + _tone(40, rate, amplitude=40) + _zeros(100, rate) + _tone(50, rate)

    values = _samples(_collect(_provider([(pcm, rate)]), trim_silence=True))

    # 留住的 30 ms 边距是原始底噪（±10），不是硬切成零；气声从 30 ms 处开始。
    edge = rate * 30 // 1000
    assert all(abs(v) <= 10 for v in values[:edge])
    assert max(abs(v) for v in values[edge:edge + rate * 40 // 1000]) == 40


def test_trim_silence_inserts_the_pause_after_the_trimmed_lead():
    rate = 24000
    pcm = _zeros(300, rate) + _tone(50, rate) + _zeros(400, rate)

    values = _samples(_collect(_provider([(pcm, rate)]),
                               trim_silence=True, pause_ms=120))

    assert _edges(values)[0] == rate * (120 + 30) // 1000


def test_trim_silence_env_switch_reaches_the_reply_path(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_TRIM_SILENCE", "1")
    rate = 24000
    pcm = _zeros(300, rate) + _tone(50, rate) + _zeros(400, rate)
    emitted = []

    media.synthesize_reply(
        _provider([(pcm, rate)]), (("s0", "只有一句。"),),
        "neutral", 1.0, lambda: False,
        lambda kind, **fields: emitted.append((kind, fields)),
    )

    packets = [f for kind, f in emitted if kind == "reply.audio"]
    packets.sort(key=lambda f: f["seq"])
    values = _samples(b"".join(base64.b64decode(f["data"]) for f in packets))
    first, last = _edges(values)
    assert first == rate * 30 // 1000
    assert last == len(values) - 1 - rate * 30 // 1000


def test_trim_silence_all_silence_is_not_delivered_as_audio():
    # 引擎只返回数字静音时，30 ms 边距不能冒充有效语音；整轮应该转字幕，
    # 不能让下一句在没有首句的情况下单独播出。
    rate = 24000
    emitted = []
    media.synthesize_reply(
        _provider([(_zeros(1000, rate), rate)]), (("s0", "只有静音。"),),
        "neutral", 1.0, lambda: False,
        lambda kind, **fields: emitted.append((kind, fields)),
        trim_silence=True,
    )
    assert not [f for kind, f in emitted if kind == "reply.audio"]
    assert any(kind == "session.error" and f["code"] == "TTS_UNAVAILABLE"
               for kind, f in emitted)


def test_trim_switch_does_not_follow_cloud_fallback(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "cloud")
    monkeypatch.setenv("PSYCHE_TTS_TRIM_SILENCE", "1")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "x")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "x")
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    monkeypatch.setattr(media.tts, "synthesize", lambda *a, **k: iter(()))
    monkeypatch.setattr(media.tts, "voices", lambda: [])
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.trim_silence is False


def test_lab_backend_reports_unavailable_when_health_not_loaded(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "lab")
    for name in ("DASHSCOPE_API_KEY", "DASHSCOPE_API_HOST"):
        monkeypatch.delenv(name, raising=False)
    logger = types.SimpleNamespace(warning=lambda *a, **k: None)
    health = {"ok": True, "loaded": False, "models": [],
              "queue": {"worker_alive": True},
              "voices": {"B": {"name": "小红", "backend": "base"}}}
    monkeypatch.setattr(media.lab, "health", lambda timeout_s=2.0: health)
    m = media.Media.from_environment(logger)
    assert m.synthesize is None
    assert m.voices == ()
    assert m.default_voice is None
    assert m.tts_status["status"] == "unavailable"
    assert m.tts_status["reason"] == "server_unhealthy"
    assert [entry["id"] for entry in m.voice_catalog if entry["available"]] == []


def test_auto_backend_does_not_treat_ok_but_unloaded_as_lab(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "auto")
    for name in ("DASHSCOPE_API_KEY", "DASHSCOPE_API_HOST"):
        monkeypatch.delenv(name, raising=False)
    logger = types.SimpleNamespace(warning=lambda *a, **k: None)
    health = {"ok": True, "loaded": False, "models": ["base"],
              "queue": {"worker_alive": True},
              "voices": {"B": {"name": "小红", "backend": "base"}}}
    monkeypatch.setattr(media.lab, "health", lambda timeout_s=2.0: health)
    m = media.Media.from_environment(logger)
    assert m.synthesize is None
    assert m.tts_status["status"] == "unavailable"


def test_streaming_plan_uses_whole_turn_position_not_single_sentence_total():
    calls = []

    def provider(text, style, cancelled, *, speech_rate, voice=None, extra=""):
        calls.append(extra)
        yield b"\x01\x00", 24000

    emitted = []
    plan = {"role": "psyche", "scene_id": "lake", "intent": "listen",
            "voice_style": "gentle", "speech_rate": 1.0, "streaming": True,
            "voice_id": "B"}
    media.synthesize_reply(
        provider, (("s0", "第一句。"),), "gentle", 1.0, lambda: False,
        lambda kind, **fields: emitted.append((kind, fields)),
        voice_id="B", plan_context=plan, position=0, total_hint=2,
    )
    media.synthesize_reply(
        provider, (("s1", "第二句。"),), "gentle", 1.0, lambda: False,
        lambda kind, **fields: emitted.append((kind, fields)),
        voice_id="B", plan_context=plan, position=1, total_hint=2,
    )
    assert calls[0].startswith("开口自然")
    assert calls[1].startswith("收尾稳")
    # 第二句带整轮 120 ms 换气停顿，且两句序号各自从 0 开始、只在末尾标 last。
    packets = [(f["sentence_id"], f["seq"], f["is_last"], base64.b64decode(f["data"]))
               for kind, f in emitted if kind == "reply.audio"]
    assert [packet[0] for packet in packets] == ["s0", "s1", "s1", "s1"]
    assert packets[0][1:] == (0, True, b"\x01\x00")
    assert [packet[1] for packet in packets[1:]] == [0, 1, 2]
    assert [packet[2] for packet in packets[1:]] == [False, False, True]
    pause = b"\x00" * (24000 * 120 // 1000 * 2)
    assert b"".join(packet[3] for packet in packets[1:]) == pause + b"\x01\x00"


def test_capability_fact_is_injected_into_generation_and_review_prompts():
    from pathlib import Path
    prompts = Path(__file__).resolve().parents[2] / "conversation" / "prompts"
    for name in ("generate.txt", "generate_stream.txt"):
        text = (prompts / name).read_text(encoding="utf-8")
        assert "context.capabilities" in text
        assert "不能发声" in text and "我只是文字 AI" in text
        assert "这条语音暂时没播放出来" in text
    review = (prompts / "review.txt").read_text(encoding="utf-8")
    assert "context.capabilities.voice_output_supported" in review
    assert "能力审核" in review


def test_cloud_voice_none_uses_default_voice_mapping():
    m = media.Media(synthesize=lambda *a, **k: iter(()),
                    voices=({"id": "B", "name": "小红"},), default_voice="B",
                    cloud_voices={"B": "cosy-voice-B"})
    assert m.cloud_voice(None) == "cosy-voice-B"
    assert m.cloud_voice("B") == "cosy-voice-B"


def test_cloud_backend_model_can_be_configured(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "cloud")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "x")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "x")
    monkeypatch.setenv("PSYCHE_TTS_CLOUD_MODEL", "cosyvoice-v2")
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    monkeypatch.setattr(media.tts, "synthesize", lambda *a, **k: iter(()))
    monkeypatch.setattr(media.tts, "voices", lambda: [{"id": "B", "name": "小红", "voice": "longxiaochun_v2"}])
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.synthesize is not None
    assert built.synthesize.keywords["model"] == "cosyvoice-v2"
    assert built.cloud_voice("B") == "longxiaochun_v2"


def test_fixture_asr_is_test_only_and_never_ready(monkeypatch):
    monkeypatch.setenv("VOICE_ASR_BACKEND", "fixture")
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "cloud")
    for name in ("DASHSCOPE_API_KEY", "DASHSCOPE_API_HOST"):
        monkeypatch.delenv(name, raising=False)
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.open_asr is not None
    assert built.asr_status["status"] == "test_only"
    assert built.asr_status["test_only"] is True
    assert built.asr_status["ready"] is False


def test_lab_worker_alive_none_is_unhealthy(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "lab")
    logger = types.SimpleNamespace(warning=lambda *a, **k: None)
    health = {"ok": True, "loaded": True, "models": ["base"],
              "queue": {}, "voices": {"B": {"name": "小红", "backend": "base"}}}
    monkeypatch.setattr(media.lab, "health", lambda timeout_s=2.0: health)
    built = media.Media.from_environment(logger)
    assert built.synthesize is None
    assert built.tts_status["ready"] is False
    assert built.tts_status["reason"] == "worker_not_alive"
    assert [e["id"] for e in built.voice_catalog if e["available"]] == []


def test_relay_recovery_reattaches_synthesize(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "lab")
    logger = types.SimpleNamespace(warning=lambda *a, **k: None)
    healthy = {"ok": True, "loaded": True, "models": ["base"],
               "queue": {"worker_alive": True},
               "voices": {"B": {"name": "小红", "backend": "base"}}}
    state = {"up": False}

    def health(timeout_s=2.0):
        if not state["up"]:
            raise OSError("down")
        return healthy

    def fake_synth(text, style, cancelled, **kwargs):
        yield b"\x01\x00\x02\x00", 22050

    monkeypatch.setattr(media.lab, "health", health)
    monkeypatch.setattr(media.lab, "synthesize", fake_synth)
    built = media.Media.from_environment(logger)
    assert built.synthesize is None
    assert built.refresh_tts_readiness()["ready"] is False
    state["up"] = True
    # Failure cache cools down briefly; explicit force refresh re-probes now.
    refreshed = built.refresh_tts_readiness(force=True)
    assert refreshed["ready"] is True and refreshed["verified"] is True
    assert callable(built.synthesize)
    assert [v["id"] for v in built.voices] == ["B"]
    assert next(iter(built.synthesize("你好。", "neutral", lambda: False)))[0] == b"\x01\x00\x02\x00"


def test_cloud_tts_requires_real_probe_before_ready(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "cloud")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "x")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "x")
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    monkeypatch.setattr(media.tts, "voices", lambda: [{"id": "B", "name": "小红", "voice": "v"}])
    calls = {"n": 0}

    def synth(*args, **kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            raise RuntimeError("auth failed")
        yield b"\x01\x00", 24000

    monkeypatch.setattr(media.tts, "synthesize", synth)
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.tts_status["configured"] is True
    assert built.tts_status["verified"] is False
    assert built.tts_status["ready"] is False
    first = built.refresh_tts_readiness()
    assert first["ready"] is False and first["reason"] == "cloud_probe_failed"
    built._tts_probe = {}  # force a fresh probe after the simulated outage recovers
    second = built.refresh_tts_readiness()
    assert second["ready"] is True and second["verified"] is True


def _clear_tts_env(monkeypatch):
    for key in ("PSYCHE_TTS_BACKEND", "PSYCHE_TTS_URL", "PSYCHE_TTS_TOKEN",
                "DASHSCOPE_API_KEY", "DASHSCOPE_API_HOST", "PSYCHE_TTS_CLOUD_MODEL",
                "PSYCHE_TTS_VOICE", "PSYCHE_TTS_TRIM_SILENCE", "PSYCHE_TTS_VOICES_STATE",
                "PSYCHE_CREDS"):
        monkeypatch.delenv(key, raising=False)


def _healthy_lab():
    return {
        "ok": True, "loaded": True, "models": ["base", "lora01"],
        "queue": {"worker_alive": True},
        "voices": {vid: {"name": name, "backend": "lora01" if vid == "01" else "base"}
                   for vid, name in media.lab.VOICES.items()},
    }


def _install_auto_tts(monkeypatch, state, *, trim=False):
    _clear_tts_env(monkeypatch)
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "auto")
    if trim:
        monkeypatch.setenv("PSYCHE_TTS_TRIM_SILENCE", "1")

    def health(timeout_s=1.0):
        if not state["up"]:
            raise OSError("lab offline")
        return _healthy_lab()

    def lab_synth(text, style, cancelled, **kwargs):
        yield b"\x01\x00", 22050

    def cloud_synth(text, style, cancelled, **kwargs):
        yield b"\x02\x00", 24000

    monkeypatch.setattr(media.lab, "health", health)
    monkeypatch.setattr(media.lab, "synthesize", lab_synth)
    monkeypatch.setattr(media.tts, "synthesize", cloud_synth)
    monkeypatch.setattr(media.tts, "voices", lambda: [
        {"id": "B", "name": "小红", "voice": "cloud-B"},
        {"id": "13", "name": "小优", "voice": "cloud-13"},
    ])


def _pcm_of(synthesize):
    pcm, hz = next(iter(synthesize("你好。", "neutral", lambda: False)))
    return pcm, hz


def test_auto_lab_offline_without_cloud_recovers_on_refresh(monkeypatch):
    state = {"up": False}
    _install_auto_tts(monkeypatch, state)
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.tts_status["backend"] != "cloud"
    assert built.tts_status["ready"] is False
    assert built.tts_status["configured"] is False
    assert built.synthesize is None
    assert built.voices == ()
    assert all(entry["available"] is False for entry in built.voice_catalog)

    state["up"] = True
    refreshed = built.refresh_tts_readiness()
    assert refreshed["backend"] == "lab" and refreshed["ready"] is True
    assert refreshed["verified"] is True and refreshed["configured"] is True
    assert refreshed["probed_at"] > 1_000_000_000
    assert [v["id"] for v in built.voices] == ["B", "01", "13", "ao", "lin"]
    assert [e["id"] for e in built.voice_catalog if e["available"]] == [
        "B", "01", "13", "ao", "lin"]
    assert built.cloud_voice("B") == "B"
    assert _pcm_of(built.synthesize) == (b"\x01\x00", 22050)


def test_auto_lab_online_then_offline_falls_back_to_cloud(monkeypatch):
    state = {"up": True}
    _install_auto_tts(monkeypatch, state, trim=True)
    monkeypatch.setenv("DASHSCOPE_API_KEY", "x")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "x")
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.tts_status["backend"] == "lab" and built.tts_status["ready"] is True
    assert _pcm_of(built.synthesize)[1] == 22050
    assert built.trim_silence is True

    state["up"] = False
    refreshed = built.refresh_tts_readiness()
    assert refreshed["backend"] == "cloud"
    assert refreshed["ready"] is True and refreshed["verified"] is True
    assert refreshed["status"] == "ready"
    assert refreshed["probed_at"] > 1_000_000_000
    assert [v["id"] for v in built.voices] == ["B", "13"]
    assert [e["backend"] for e in built.voice_catalog] == ["cloud", "cloud"]
    assert all(e["available"] is True for e in built.voice_catalog)
    assert built.cloud_voice("B") == "cloud-B"
    assert built.trim_silence is False
    assert _pcm_of(built.synthesize) == (b"\x02\x00", 24000)


def test_auto_cloud_fallback_returns_to_lab_when_lab_recovers(monkeypatch):
    state = {"up": False}
    _install_auto_tts(monkeypatch, state)
    monkeypatch.setenv("DASHSCOPE_API_KEY", "x")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "x")
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    clock = {"now": 50_000.0}
    monkeypatch.setattr(media, "time", lambda: clock["now"])
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.tts_status["backend"] == "cloud"
    assert built.tts_status["verified"] is False
    assert built.tts_status["ready"] is False

    first = built.refresh_tts_readiness()
    assert first["backend"] == "cloud" and first["ready"] is True
    assert [v["id"] for v in built.voices] == ["B", "13"]
    assert _pcm_of(built.synthesize) == (b"\x02\x00", 24000)

    state["up"] = True
    # Within the failure cooldown, unchanged time keeps the cached fallback.
    cached = built.refresh_tts_readiness()
    assert cached["backend"] == "cloud" and cached["probed_at"] == first["probed_at"]
    clock["now"] += media._TTS_FAILURE_COOLDOWN_S + 0.01
    recovered = built.refresh_tts_readiness()
    assert recovered["backend"] == "lab" and recovered["ready"] is True
    assert recovered["configured"] is True and recovered["verified"] is True
    assert [v["id"] for v in built.voices] == ["B", "01", "13", "ao", "lin"]
    assert [e["id"] for e in built.voice_catalog if e["available"]] == [
        "B", "01", "13", "ao", "lin"]
    assert [e["backend"] for e in built.voice_catalog if e["available"]] == [
        "base", "lora01", "base", "base", "base"]
    assert built.cloud_voice("B") == "B"
    assert _pcm_of(built.synthesize) == (b"\x01\x00", 22050)


def test_auto_tts_probe_failures_cached_with_cooldown_and_single_flight(monkeypatch):
    from concurrent.futures import ThreadPoolExecutor
    import threading

    _clear_tts_env(monkeypatch)
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "auto")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "x")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "x")
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    monkeypatch.setattr(media.tts, "voices", lambda: [
        {"id": "B", "name": "小红", "voice": "cloud-B"}])
    clock = {"now": 60_000.0}
    monkeypatch.setattr(media, "time", lambda: clock["now"])
    state = {"lab_up": False, "cloud_up": False, "slow_once": True}
    calls = {"lab": 0, "synth": 0}
    guard = threading.Lock()

    def health(timeout_s=1.0):
        with guard:
            calls["lab"] += 1
        if not state["lab_up"]:
            raise OSError("lab offline")
        return _healthy_lab()

    def lab_synth(text, style, cancelled, **kwargs):
        yield b"\x01\x00", 22050

    def cloud_synth(text, style, cancelled, **kwargs):
        with guard:
            calls["synth"] += 1
        if state["slow_once"]:
            # Simulate a cloud first-packet timeout longer than the cooldown;
            # queued refreshes must still share this probe result.
            state["slow_once"] = False
            clock["now"] += media._TTS_FAILURE_COOLDOWN_S + 1.0
        if not state["cloud_up"]:
            raise RuntimeError("cloud down")
        yield b"\x02\x00", 24000

    monkeypatch.setattr(media.lab, "health", health)
    monkeypatch.setattr(media.lab, "synthesize", lab_synth)
    monkeypatch.setattr(media.tts, "synthesize", cloud_synth)
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    calls["lab"] = calls["synth"] = 0  # ignore the one startup lab health probe

    results = [built.refresh_tts_readiness() for _ in range(5)]
    assert calls == {"lab": 1, "synth": 1}
    assert all(r["backend"] == "cloud" and r["ready"] is False
               and r["reason"] == "cloud_probe_failed" for r in results)
    assert len({r["probed_at"] for r in results}) == 1

    # Concurrent refreshes wait on the same probe instead of each calling APIs.
    built.invalidate_tts_probes()
    calls["lab"] = calls["synth"] = 0
    with ThreadPoolExecutor(max_workers=5) as pool:
        concurrent = list(pool.map(lambda _: built.refresh_tts_readiness(), range(5)))
    assert calls == {"lab": 1, "synth": 1}
    assert all(r["backend"] == "cloud" and r["ready"] is False for r in concurrent)

    # After the cooldown expires both backends are re-probed and recover.
    state["cloud_up"] = True
    clock["now"] += media._TTS_FAILURE_COOLDOWN_S + 0.01
    recovered_cloud = built.refresh_tts_readiness()
    assert calls == {"lab": 2, "synth": 2}
    assert recovered_cloud["backend"] == "cloud" and recovered_cloud["ready"] is True
    state["lab_up"] = True
    clock["now"] += media._TTS_FAILURE_COOLDOWN_S + 0.01
    recovered_lab = built.refresh_tts_readiness()
    assert calls["lab"] == 3
    assert recovered_lab["backend"] == "lab" and recovered_lab["ready"] is True
    assert calls["synth"] == 2


def test_cloud_tts_empty_voice_catalog_recovers_when_voices_appear(monkeypatch):
    _clear_tts_env(monkeypatch)
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "cloud")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "x")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "x")
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    catalog = {"rows": []}
    monkeypatch.setattr(media.tts, "voices", lambda: list(catalog["rows"]))
    monkeypatch.setattr(media.tts, "synthesize",
                        lambda *a, **k: iter([(b"\x02\x00", 24000)]))
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.tts_status["ready"] is False
    assert built.tts_status["reason"] == "no_voices"
    assert built.voices == ()

    catalog["rows"] = [{"id": "B", "name": "小红", "voice": "cloud-B"}]
    refreshed = built.refresh_tts_readiness()
    assert refreshed["ready"] is True and refreshed["verified"] is True
    assert [v["id"] for v in built.voices] == ["B"]
    assert [e["id"] for e in built.voice_catalog] == ["B"]
    assert built.cloud_voice("B") == "cloud-B"
    assert _pcm_of(built.synthesize) == (b"\x02\x00", 24000)


def test_cloud_tts_uses_psyc_creds_csv_without_launcher_env(monkeypatch, tmp_path):
    _clear_tts_env(monkeypatch)
    csv = tmp_path / "creds.csv"
    csv.write_text("apiKey,csv-key\napiHost,csv-host.example\n", encoding="utf-8")
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "cloud")
    monkeypatch.setenv("PSYCHE_CREDS", str(csv))
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    monkeypatch.setattr(media.tts, "voices", lambda: [
        {"id": "B", "name": "小红", "voice": "cloud-B"}])
    seen = {}

    def cloud_synth(text, style, cancelled, **kwargs):
        seen.update(kwargs)
        yield b"\x02\x00", 24000

    monkeypatch.setattr(media.tts, "synthesize", cloud_synth)
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.tts_status["backend"] == "cloud"
    assert built.tts_status["configured"] is True
    refreshed = built.refresh_tts_readiness()
    assert refreshed["ready"] is True
    assert seen.get("creds") == str(csv)


def test_cloud_tts_whitespace_credentials_are_not_configured(monkeypatch):
    _clear_tts_env(monkeypatch)
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "cloud")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "   ")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "  ")
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    assert built.tts_status["ready"] is False
    assert built.tts_status["backend"] == "cloud"
    assert built.tts_status["configured"] is False
    assert built.tts_status["reason"] == "credentials_or_sdk_missing"
    refreshed = built.refresh_tts_readiness(force=True)
    assert refreshed["ready"] is False and refreshed["configured"] is False


def test_cloud_probe_catches_systemexit_and_caches_failure(monkeypatch):
    _clear_tts_env(monkeypatch)
    monkeypatch.setenv("PSYCHE_TTS_BACKEND", "cloud")
    monkeypatch.setenv("DASHSCOPE_API_KEY", "x")
    monkeypatch.setenv("DASHSCOPE_API_HOST", "x")
    monkeypatch.setattr(media, "find_spec", lambda name: object())
    monkeypatch.setattr(media.tts, "voices", lambda: [
        {"id": "B", "name": "小红", "voice": "cloud-B"}])
    calls = {"n": 0}

    def broken(*args, **kwargs):
        calls["n"] += 1
        raise SystemExit("没有凭据")

    monkeypatch.setattr(media.tts, "synthesize", broken)
    built = media.Media.from_environment(types.SimpleNamespace(warning=lambda *a, **k: None))
    first = built.refresh_tts_readiness()
    assert first["ready"] is False and first["reason"] == "cloud_probe_failed"
    assert first["error"] == "SystemExit"
    second = built.refresh_tts_readiness()
    assert second["ready"] is False and calls["n"] == 1
