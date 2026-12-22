"""实验室 IndexTTS 后端：请求参数怎么算、HTTP 流怎么切成整采样。"""

import io
import json
import threading
import time

from voice import lab


class _Resp(io.BytesIO):
    """够用的假响应：read(n) 逐块吐，headers 带采样率。"""

    def __init__(self, chunks, rate=22050):
        super().__init__(b"".join(chunks))
        self.headers = {"X-Sample-Rate": str(rate)}

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def test_every_style_uses_an_emotion_vector_and_dialogue_avoids_sad():
    # 2026-12-02 用户定稿：每个语调都要带感情向量，不再有 None。
    # 对白合同层仍不自动用 sad；sad 只作为显式可选项。
    assert all(name for name, _ in lab.STYLE_EMO.values())
    contract = {"neutral", "gentle", "practice", "check_in"}
    assert all(lab.STYLE_EMO[s][0] != "sad" for s in contract)
    assert {"happy", "sad", "angry", "afraid",
            "disgusted", "melancholic", "surprised"} <= set(lab.STYLE_EMO)


def test_line_emotion_fits_the_sentence_and_is_comfort_first():
    # 同一轮里每句可以不同；安慰的话不能被套上难过/生气。
    # calm 沿用整轮 alpha，三种语调不会被逐句适配抹平。
    assert lab.line_emotion("没关系，慢慢来。", "neutral") == ("calm", 0.30)
    assert lab.line_emotion("我在呢，慢慢来。", "check_in") == ("calm", 0.40)
    assert lab.line_emotion("对不起，刚才没听清。", "gentle") == ("calm", 0.35)
    assert lab.line_emotion("真的吗？", "neutral")[0] == "surprised"
    assert lab.line_emotion("哈哈，你逗我。", "neutral")[0] == "happy"
    assert lab.line_emotion("真棒，再来一次。", "practice")[0] == "happy"
    assert lab.line_emotion("你现在感觉怎么样？", "neutral")[0] == "calm"
    # 没有线索时退回整轮语调
    assert lab.line_emotion("你先做三次深呼吸。", "practice") == ("calm", 0.30)


def test_negation_and_quotes_do_not_trigger_happy_or_laugh():
    # “不开心”“并不好玩”、隔着填充词的否定和转述都不是说话人此刻的情绪。
    for text in ("你不开心吗？", "这件事并不好玩。",
                 "你不用假装开心。", "我没有觉得好玩。", "不是很开心。", "我并不开心。",
                 "你说他哈哈大笑时，你却很难受。", "她跟我说她很高兴。",
                 "他们觉得这事很好玩。", "老师夸他真棒。", "你别不开心。",
                 "他说“哈哈”，我听着却有点难受。", "我没说“我很开心”。",
                 "我记得你不喜欢我笑着说这件事。"):
        assert lab.line_emotion(text, "neutral")[0] != "happy", text
    for text in ("他说“哈哈”，我听着却有点难受。", "你说他哈哈大笑时，你却很难受。",
                 "他哈哈大笑。", "她笑着说“哈哈”。"):
        body = json.loads(lab._request(text, "neutral", "B", "", 1.0).data)
        assert "emo_audio" not in body, text
    # 正例不能被误伤：自己的夸奖、自己转述给自己的开心、以及真的笑声。
    assert lab.line_emotion("真棒！这一步是你自己做到了。", "neutral")[0] == "happy"
    assert lab.line_emotion("你做到了。", "neutral")[0] == "happy"
    assert lab.line_emotion("我告诉他我很开心。", "neutral")[0] == "happy"
    assert lab.line_emotion("不能不开心。", "neutral")[0] == "happy"
    assert lab.line_emotion("不是不开心。", "neutral")[0] == "happy"
    body = json.loads(lab._request("哈哈，你逗我。", "neutral", "B", "", 1.0).data)
    assert body["emo_audio"] == lab.LAUGH_EMO_AUDIO
    body = json.loads(lab._request("他把我逗得哈哈大笑。", "neutral", "B", "", 1.0).data)
    assert body["emo_audio"] == lab.LAUGH_EMO_AUDIO
    body = json.loads(lab._request("我们一起哈哈大笑。", "neutral", "B", "", 1.0).data)
    assert body["emo_audio"] == lab.LAUGH_EMO_AUDIO


def test_common_negation_compounds_and_reported_speech():
    # “未来”不是否定；“装作”“不觉得这”仍应落在否定范围内；“他说你……”是转述。
    assert lab.line_emotion("不觉得这很好玩。", "neutral")[0] != "happy"
    assert lab.line_emotion("未来很开心。", "neutral")[0] == "happy"
    assert lab.line_emotion("你不用装作开心。", "neutral")[0] != "happy"
    assert lab.line_emotion("他说你哈哈大笑。", "neutral")[0] != "happy"
    body = json.loads(lab._request("他说你哈哈大笑。", "neutral", "B", "", 1.0).data)
    assert "emo_audio" not in body


def test_post_negation_and_causative_reported_speech():
    # 否定在线索词之后（“开心不起来/高兴不了”）同样是否定。
    for text in ("听起来你开心不起来。", "你高兴不起来，我明白。", "这没什么好高兴的。"):
        assert lab.line_emotion(text, "neutral")[0] != "happy", text
    # “他说的话让你开心”是因果，情绪主体是“你”，不是转述他人情绪。
    assert lab.line_emotion("他说的话让你这么开心。", "neutral")[0] == "happy"
    assert lab.line_emotion("她跟我说她很高兴。", "neutral")[0] != "happy"
    assert lab.line_emotion("他说你哈哈大笑。", "neutral")[0] != "happy"


def test_special_and_passive_subject():
    # “特别”里的“别”不是否定（2026-12-17 复核 S2）。
    for text in ("今天特别开心。", "我特别高兴。"):
        assert lab.line_emotion(text, "neutral")[0] == "happy", text
    assert lab.line_emotion("我特别不开心。", "neutral")[0] != "happy"
    # 被字句的情绪主体是“我”，不是老师；把字句同理。
    assert lab.line_emotion("我被老师逗得哈哈大笑。", "neutral")[0] == "happy"
    assert lab.line_emotion("老师把我逗得哈哈大笑。", "neutral")[0] == "happy"
    body = json.loads(lab._request("我被老师逗得哈哈大笑。", "neutral", "B", "", 1.0).data)
    assert body["emo_audio"] == lab.LAUGH_EMO_AUDIO
    # “老师被我……”笑的是老师，不是说话人。
    assert lab.line_emotion("老师被我逗得哈哈大笑。", "neutral")[0] != "happy"
    body = json.loads(lab._request("老师被我逗得哈哈大笑。", "neutral", "B", "", 1.0).data)
    assert "emo_audio" not in body
    # 句首的“别”是否定；窗口截断后的空邻字不能把它当成“特别/别人”的词内字。
    for text in ("别高兴得太早。", "别太高兴了。", "别开心。", "别哈哈了，说正经的。"):
        assert lab.line_emotion(text, "neutral")[0] != "happy", text
    body = json.loads(lab._request("别哈哈了，说正经的。", "neutral", "B", "", 1.0).data)
    assert "emo_audio" not in body


def test_reported_requests_and_media_are_not_speaker_emotion():
    # “老师/朋友让我说开心的事”是转述请求；电视/听说里的笑声也不是说话人此刻的情绪。
    for text in ("老师让我说开心的事。", "我朋友让我说开心的事。",
                 "听说有人在笑哈哈。", "听说你哈哈大笑。",
                 "听说隔壁在笑哈哈。", "有人说我哈哈大笑。",
                 "电视里有人在笑哈哈。"):
        assert lab.line_emotion(text, "neutral")[0] != "happy", text
        body = json.loads(lab._request(text, "neutral", "B", "", 1.0).data)
        assert "emo_audio" not in body, text
    # 媒体词不是笑声来源时，说话人仍是情绪主体。
    for text in ("看电影很开心。", "看节目很开心。",
                 "听广播特别高兴。", "我刷视频特别开心。"):
        assert lab.line_emotion(text, "neutral")[0] == "happy", text
    # 既有口径不变。
    assert lab.line_emotion("他说你哈哈大笑。", "neutral")[0] != "happy"
    assert lab.line_emotion("他说的话让你这么开心。", "neutral")[0] == "happy"


def test_auto_emotion_never_uses_heavy_emotions():
    # 用户原话：陪伴系统以安慰贴心为主；难过/生气/害怕只留给显式调用。
    for text in ("我很难过。", "我很生气。", "我有点害怕。", "这让我很烦。"):
        assert lab.line_emotion(text, "neutral")[0] in lab.AUTO_EMOTIONS


def test_auto_emotion_reaches_the_request(monkeypatch):
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["body"] = json.loads(req.data.decode("utf-8"))
        return _Resp([b"\x01\x00"])

    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    list(lab.synthesize("我在呢，慢慢来。", "neutral", voice="B"))

    assert seen["body"]["emo"] == "calm"
    assert seen["body"]["alpha"] == 0.30
    assert "emo_audio" not in seen["body"]


def test_laugh_uses_the_happy_reference_audio(monkeypatch):
    # 用户 2026-12-02 试听 30 条候选：只有“快乐参考音”这一条不像念字。
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["body"] = json.loads(req.data.decode("utf-8"))
        return _Resp([b"\x01\x00"])

    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    list(lab.synthesize("哈哈，你这是在逗我开心吗？", "light", voice="B"))

    assert seen["body"]["emo_audio"] == "happy_s11.wav"
    assert seen["body"]["emo"] is None
    assert seen["body"]["alpha"] == 1.0
    assert seen["body"]["stable"] is False
    assert "compensate" not in seen["body"]


def test_laugh_on_lora_voice_skips_the_1_2_compensation(monkeypatch):
    # 选中的小卡候选是在不乘 ×1.2 的条件下生成的，成品要一致。
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["body"] = json.loads(req.data.decode("utf-8"))
        return _Resp([b"\x01\x00"])

    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    list(lab.synthesize("哈哈，你这是在逗我开心吗？", "light", voice="01"))

    assert seen["body"]["emo_audio"] == "happy_s11.wav"
    assert seen["body"]["stable"] is False
    assert seen["body"]["compensate"] is False


def test_explicit_emotion_overrides_style(monkeypatch):
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["body"] = json.loads(req.data.decode("utf-8"))
        return _Resp([b"\x01\x00"])

    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    list(lab.synthesize("你好。", "gentle", emotion="sad", alpha=0.25,
                        stable=False, voice="01"))

    assert seen["body"]["emo"] == "sad"
    assert seen["body"]["alpha"] == 0.25
    assert seen["body"]["stable"] is False


def test_neutral_also_carries_a_mild_calm_vector(monkeypatch):
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["body"] = json.loads(req.data.decode("utf-8"))
        return _Resp([b"\x01\x00"])

    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    list(lab.synthesize("你好。", "neutral", voice="B"))

    assert seen["body"]["emo"] == "calm"
    assert seen["body"]["alpha"] == 0.30


class _TaskResp(_Resp):
    def __init__(self, chunks, rate=22050, task_id="a" * 32):
        super().__init__(chunks, rate)
        self.headers = {"X-Sample-Rate": str(rate), "X-Task-ID": task_id}


def test_cancel_closes_a_blocked_read_and_calls_remote_cancel(monkeypatch):
    # 打断不能等阻塞中的 read1 自己返回：先 close 连接，再调用取消接口。
    gate = threading.Event()
    cancelled = threading.Event()
    closed = threading.Event()
    calls = []

    class Blocking(_TaskResp):
        is_closed = False

        def read1(self, n):
            cancelled.set()
            gate.wait(2)
            return b""

        def close(self):
            self.is_closed = True
            closed.set()
            gate.set()

    response = Blocking([])

    def fake_urlopen(req, timeout=None):
        target = getattr(req, "full_url", str(req))
        calls.append(target)
        if target.endswith("/cancel"):
            return _Resp([b'{"ok": true}'])
        return response

    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    started = time.monotonic()
    chunks = list(lab.synthesize("慢慢来。", "gentle", cancelled=cancelled.is_set,
                                 voice="B"))
    elapsed = time.monotonic() - started

    assert chunks == []
    assert elapsed < 1.5
    assert closed.wait(1.0)
    assert response.is_closed
    assert any(url.endswith("/cancel") and response.headers["X-Task-ID"] in url
               for url in calls)


def test_finished_stream_is_not_cancelled(monkeypatch):
    calls = []

    def fake_urlopen(req, timeout=None):
        calls.append(getattr(req, "full_url", str(req)))
        return _TaskResp([b"\x01\x00"])

    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    assert b"".join(chunk for chunk, _ in lab.synthesize("你好。", "neutral", voice="B"))
    assert not any(url.endswith("/cancel") for url in calls)


def test_payload_maps_rate_to_duration_factor(monkeypatch):
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["url"] = req.full_url
        seen["body"] = json.loads(req.data.decode("utf-8"))
        seen["auth"] = req.get_header("Authorization")
        return _Resp([b"\x01\x00"])

    monkeypatch.setenv("PSYCHE_TTS_URL", "https://lab:8430/")
    monkeypatch.setenv("PSYCHE_TTS_TOKEN", "t0k")
    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    out = list(lab.synthesize("你好。", "check_in", voice="B", speech_rate=1.15))

    assert seen["url"] == "https://lab:8430/tts"
    assert seen["body"]["voice"] == "B"
    assert seen["body"]["emo"] == "calm"
    assert seen["body"]["alpha"] == 0.40
    assert seen["body"]["duration_factor"] == round(1 / (1.15 * lab.BASE_SPEECH_RATE), 3)
    assert seen["auth"] == "Bearer t0k"
    assert out == [(b"\x01\x00", 22050)]


def test_default_rate_already_includes_the_1_05_baseline(monkeypatch):
    # 2026-12-02 试听反馈“整体有一点点慢”：默认 1.0 偏好也要发 1.05×。
    seen = {}

    def fake_urlopen(req, timeout=None):
        seen["body"] = json.loads(req.data.decode("utf-8"))
        return _Resp([b"\x01\x00"])

    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    list(lab.synthesize("你好。", "neutral", voice="B"))

    assert lab.BASE_SPEECH_RATE == 1.05
    assert seen["body"]["duration_factor"] == round(1 / 1.05, 3)


def test_stream_keeps_every_chunk_an_even_byte_count(monkeypatch):
    monkeypatch.setattr(lab.urllib.request, "urlopen",
                        lambda req, timeout=None: _Resp([b"\x01\x02\x03", b"\x04\x05"]))

    chunks = list(lab.synthesize("你好。"))

    assert all(len(pcm) % 2 == 0 for pcm, _ in chunks)
    assert b"".join(pcm for pcm, _ in chunks) == b"\x01\x02\x03\x04\x05\x00"
    assert {hz for _, hz in chunks} == {22050}


def test_cancel_before_first_packet_is_sent_once_headers_arrive(monkeypatch):
    # 生成器在响应头到达前退出时 abort() 还没有 X-Task-ID；reader 拿到头后
    # 必须补发一次远端取消，不能让实验室继续合成没人要的音频。
    entered = threading.Event()
    release = threading.Event()
    calls = []

    def fake_urlopen(req, timeout=None):
        target = getattr(req, "full_url", str(req))
        calls.append(target)
        if target.endswith("/cancel"):
            return _Resp([b'{"ok": true}'])
        entered.set()
        release.wait(3)
        return _TaskResp([b"\x01\x00"])

    monkeypatch.setattr(lab.urllib.request, "urlopen", fake_urlopen)

    started = time.monotonic()
    assert list(lab.synthesize("你好。", cancelled=entered.is_set, voice="B")) == []
    assert time.monotonic() - started < 1.5
    release.set()
    deadline = time.monotonic() + 2.0
    while time.monotonic() < deadline:
        if any(url.endswith("/cancel") for url in calls):
            break
        time.sleep(0.02)
    assert any(url.endswith("/cancel") and "a" * 32 in url for url in calls)


def test_cancelled_stops_before_first_chunk(monkeypatch):
    monkeypatch.setattr(lab.urllib.request, "urlopen",
                        lambda req, timeout=None: _Resp([b"\x01\x00"]))

    assert list(lab.synthesize("你好。", cancelled=lambda: True)) == []


def test_voices_are_limited_to_what_server_health_advertises(monkeypatch):
    # 服务端注册表只有 B/01/13 时，ao/lin 绝不能在前端被宣称可用。
    health = {"ok": True, "loaded": True, "models": ["base", "lora01"],
              "queue": {"worker_alive": True},
              "voices": {"B": {"name": "小红", "backend": "base"},
                         "01": {"name": "小卡", "backend": "lora01"},
                         "13": {"name": "小优", "backend": "base"}}}
    monkeypatch.setattr(lab, "health", lambda timeout_s=2.0: health)
    assert lab.voices() == (
        {"id": "B", "name": "小红", "voice": "B"},
        {"id": "01", "name": "小卡", "voice": "01"},
        {"id": "13", "name": "小优", "voice": "13"},
    )
    catalog, _ = lab.voice_catalog()
    by_id = {entry["id"]: entry for entry in catalog}
    assert by_id["B"]["available"] is True and by_id["B"]["role_group"] == "female"
    assert by_id["ao"]["available"] is False and by_id["ao"]["reason"] == "not_deployed"
    assert by_id["lin"]["available"] is False and by_id["lin"]["reason"] == "not_deployed"
    assert all(entry["role_group"] == "male" for entry in (by_id["ao"], by_id["lin"]))


def test_health_200_but_not_loaded_or_dead_worker_is_not_available(monkeypatch):
    voices = {k: {"name": v, "backend": "base"} for k, v in lab.VOICES.items()}
    for health in (
        {"ok": True, "loaded": False, "models": ["base"], "voices": voices},
        {"ok": False, "loaded": True, "models": ["base"], "voices": voices},
        {"ok": True, "loaded": True, "models": ["base"], "voices": voices,
         "queue": {"worker_alive": False}},
    ):
        catalog, _ = lab.voice_catalog(health)
        assert not any(entry["available"] for entry in catalog), health
        monkeypatch.setattr(lab, "health", lambda timeout_s=2.0, h=health: h)
        assert lab.voices() == ()

    health = {"ok": True, "loaded": True, "models": ["base"],
              "queue": {"worker_alive": True},
              "voices": {"B": {"name": "小红", "backend": "base"}}}
    catalog, _ = lab.voice_catalog(health)
    assert [entry["id"] for entry in catalog if entry["available"]] == ["B"]


def test_voice_catalog_network_failure_is_unavailable_not_crash(monkeypatch):
    def fail(timeout_s=2.0):
        raise OSError("relay down")
    monkeypatch.setattr(lab, "health", fail)
    catalog, info = lab.voice_catalog()
    assert info["ok"] is False
    assert len(catalog) == 5
    assert all(not entry["available"] and entry["reason"] == "server_unhealthy"
               for entry in catalog)
    assert lab.voices() == ()


def test_bearer_token_refuses_remote_plain_http(monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_URL", "http://10.0.0.2:5041")
    monkeypatch.setenv("PSYCHE_TTS_TOKEN", "secret")
    try:
        lab.url()
    except ValueError as exc:
        assert "HTTPS" in str(exc)
    else:
        raise AssertionError("remote plain HTTP with bearer token must be rejected")
    # Loopback plain HTTP stays allowed for SSH tunnels.
    monkeypatch.setenv("PSYCHE_TTS_URL", "http://127.0.0.1:8430")
    assert lab.url() == "http://127.0.0.1:8430"
    # Remote plain HTTP without token (relay auth disabled) is still permitted.
    monkeypatch.delenv("PSYCHE_TTS_TOKEN")
    monkeypatch.setenv("PSYCHE_TTS_URL", "http://10.0.0.2:5041")
    assert lab.url() == "http://10.0.0.2:5041"


def test_worker_alive_must_be_explicit_true():
    voices = {k: {"name": v, "backend": "base"} for k, v in lab.VOICES.items()}
    for queue in ({}, {"worker_alive": None}, {"worker_alive": False}):
        health = {"ok": True, "loaded": True, "models": ["base"], "voices": voices, "queue": queue}
        catalog, _ = lab.voice_catalog(health)
        assert not any(e["available"] for e in catalog)
        assert all(e["reason"] == "worker_not_alive" for e in catalog)
