"""首块规划：只在自然标点处切，切不出就不切。"""

from wanghao.voice.stream_plan import normalize_text, split_first_chunk


def test_short_sentence_is_not_split():
    assert split_first_chunk("我在。") == (None, "我在。")


def test_first_chunk_prefers_sentence_end():
    first, rest = split_first_chunk("嗯，我在。你不用急着说清楚，想到哪儿说到哪儿就行。")
    assert first == "嗯，我在。"
    assert rest.startswith("你不用急着")
    assert first + rest == "嗯，我在。你不用急着说清楚，想到哪儿说到哪儿就行。"


def test_first_chunk_uses_comma_when_no_early_sentence_end():
    first, rest = split_first_chunk("我现在有点难过，也不想说话，想一个人待一会儿。")
    assert first == "我现在有点难过，"
    assert first + rest == "我现在有点难过，也不想说话，想一个人待一会儿。"


def test_too_early_punctuation_is_ignored():
    first, rest = split_first_chunk("好，我现在想说的是，这件事让我有点难受。")
    assert first == "好，我现在想说的是，"
    assert first + rest == "好，我现在想说的是，这件事让我有点难受。"


def test_closing_quote_stays_with_first_chunk():
    first, rest = split_first_chunk("他说：“别急。”然后我们都安静了下来。")
    assert first == "他说：“别急。”"
    assert first + rest == "他说：“别急。”然后我们都安静了下来。"


def test_long_text_without_punctuation_is_not_hard_split():
    text = "这是一句没有任何标点但是很长的句子需要保持完整"
    assert split_first_chunk(text) == (None, text)


def test_normalize_removes_zero_width_and_extra_spaces():
    assert normalize_text("你​好 ，  我在。") == "你好，我在。"
