import json

from voice import lab


def test_four_contract_styles_do_not_collapse_to_one_calm_intensity():
    values = {style: lab.line_emotion("好。", style) for style in
              ("neutral", "gentle", "practice", "check_in")}
    # 语调必须至少给出不同情绪或不同强度，否则四个风格在听觉上就是同一个。
    assert values["neutral"][0] == "calm"
    assert values["gentle"][0] == "calm"
    assert values["practice"][0] == "happy"
    assert len({(emo, alpha) for emo, alpha in values.values()}) >= 3
    assert values["neutral"][1] < values["gentle"][1] < values["check_in"][1]


def test_explicit_emotion_wins_over_laugh_reference():
    request = lab._request("哈哈，我在呢。", "gentle", "B", "", 1.0,
                           emotion="calm", alpha=0.3, request_id="t:s")
    payload = json.loads(request.data)
    assert payload["emo"] == "calm" and payload["alpha"] == 0.3
    assert "emo_audio" not in payload


def test_sentence_level_segments_with_short_pause_between():
    # 18 token 会把句子切成很多段，每段之间 200 ms 静音，听起来一字一顿。
    # 整句合成（120）只保留标点处的自然停顿，段间静音压到 80 ms。
    payload = json.loads(lab._request("今天外面在下雨，出门记得带伞。",
                                      "gentle", "B", "", 1.0).data)
    assert payload["max_tokens"] == 120
    assert payload["interval_silence"] == 80


def test_speech_rate_is_slightly_faster_without_style_drag():
    gentle = json.loads(lab._request("我在。", "gentle", "B", "", 1.0).data)
    check_in = json.loads(lab._request("我在。", "check_in", "B", "", 1.0).data)
    # 默认语速约 1.15×（duration_factor ≈ 0.87），不再是原来接近实时的 1.0。
    assert gentle["duration_factor"] < 0.9
    # check_in 只比 gentle 慢一点，不再被 0.90 的语调系数拖住。
    assert check_in["duration_factor"] < gentle["duration_factor"] * 1.05


def test_xiaoka_laugh_keeps_listening_condition():
    # 试听候选是在“不乘服务端 ×1.2 补偿”的条件下选出来的；笑声走参考音时
    # 必须显式关掉补偿，否则成品和试听不是同一条。
    payload = json.loads(lab._request("哈哈，我在呢。", "gentle", "01", "", 1.0).data)
    assert payload["emo_audio"] == lab.LAUGH_EMO_AUDIO
    assert payload["compensate"] is False
    assert payload["stable"] is False
    assert payload["duration_factor"] > 0.8  # 没有替 01 除掉 ×1.2


def test_xiaoka_compensation_does_not_cancel_speedup():
    # 服务端会给 01 再乘 ×1.2；客户端必须先除回去，净时长才和其他音色一致。
    payload = json.loads(lab._request("我在。", "gentle", "01", "", 1.0).data)
    assert payload["duration_factor"] < 0.75
    assert payload["duration_factor"] * 1.2 < 0.9


def test_question_punctuation_inherits_turn_style():
    # 旧版把裸“？”当 calm 线索，practice 轮的问句会突然变 calm。
    assert lab.line_emotion("你今天感觉如何？", "practice") == ("happy", 0.16)


def test_negated_cue_is_not_happy():
    emotion, _ = lab.line_emotion("我有点不开心。", "gentle")
    assert emotion != "happy"
