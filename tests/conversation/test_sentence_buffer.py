"""Incremental sentence splitting for streamed dialogue (PR67)."""
from conversation.sentence_buffer import SentenceBuffer, split_sentences


def test_basic_chinese_terminals_split():
    assert split_sentences("你好。今天怎么样？很好！") == ["你好。", "今天怎么样？", "很好！"]


def test_repeated_marks_stay_together():
    assert split_sentences("真的吗？！太好了！！") == ["真的吗？！", "太好了！！"]


def test_commas_and_dashes_do_not_split_short_sentence():
    assert split_sentences("你好，世界——今天不错。") == ["你好，世界——今天不错。"]
    assert split_sentences("第一句；第二句。") == ["第一句；", "第二句。"]


def test_chinese_quotes_keep_closing_mark_and_dont_split_inside():
    assert split_sentences("他说：“今天很好。”然后走了。") == ["他说：“今天很好。”", "然后走了。"]
    assert split_sentences("她说「别担心」就走了。") == ["她说「别担心」就走了。"]
    assert split_sentences("他说：“你好。再见。”") == ["他说：“你好。再见。”"]


def test_ascii_quotes_and_parentheses_are_protected():
    assert split_sentences('He said "Hello. World." Then left.') == [
        'He said "Hello. World."', "Then left."
    ]
    assert split_sentences("（真的吗？）是的。") == ["（真的吗？）", "是的。"]
    assert split_sentences("结果（他说会来。）我们就等了。") == ["结果（他说会来。）", "我们就等了。"]


def test_decimals_abbreviations_ellipsis_not_split():
    assert split_sentences("圆周率是3.14，对吗？") == ["圆周率是3.14，对吗？"]
    assert split_sentences("我买了2.5公斤苹果。") == ["我买了2.5公斤苹果。"]
    assert split_sentences("Mr. Smith went home. Dr. Lee stayed.") == [
        "Mr. Smith went home.", "Dr. Lee stayed."
    ]
    assert split_sentences("U.S. officials arrived. They left.") == [
        "U.S. officials arrived.", "They left."
    ]
    assert split_sentences("这是…省略…号。") == ["这是…省略…号。"]
    assert split_sentences("等等……好吧，那就这样。") == ["等等……好吧，那就这样。"]
    assert split_sentences("等等…… 好吧。") == ["等等……", "好吧。"]
    assert split_sentences("Wait... What?") == ["Wait...", "What?"]


def test_per_character_streaming_matches_batch():
    text = "他说：“今天很好。”然后走了。价格是3.14元，对吧？"
    expected = split_sentences(text)
    buf = SentenceBuffer()
    got = []
    for ch in text:
        got.extend(buf.feed(ch))
    got.extend(buf.flush())
    assert got == expected
    assert len(got) == 3


def test_overlong_clause_can_soft_split_at_comma_outside_quotes():
    buf = SentenceBuffer(max_chars=10)
    out = buf.feed("一二三四五六七八九十，十一十二十三十四")
    assert out == ["一二三四五六七八九十，"]
    assert buf.flush() == ["十一十二十三十四"]
    # A comma inside a quote is not a soft boundary.
    quoted = SentenceBuffer(max_chars=4)
    assert quoted.feed("他说“一二三四五，”") == []
    assert quoted.flush() == ["他说“一二三四五，”"]


def test_flush_emits_unterminated_remainder():
    buf = SentenceBuffer()
    assert buf.feed("还没有结束") == []
    assert buf.flush() == ["还没有结束"]
    assert buf.flush() == []


def test_dotted_abbreviations_are_not_sentence_boundaries():
    for text in ("我们先看 e.g. 这个例子。", "这是 i.e. 的用法。", "她在读 Ph.D. 课程。",
                 "We try e.g. this example."):
        assert split_sentences(text) == [text], text
    assert split_sentences("先看 e.g. 这个例子。然后继续。") == [
        "先看 e.g. 这个例子。", "然后继续。"]


def test_dangling_connectives_chinese_and_english_are_flow_gated():
    from conversation.sentence_buffer import is_stable_sentence, sentence_units
    for bad in ("我正在准备汇报和。", "I like apples and.", "我们先看以及。", "I like apples but."):
        assert sentence_units(bad) == [bad], bad
        assert not is_stable_sentence(bad), bad
    for good in ("我正在准备汇报材料。", "I like apples and oranges.", "今天天气很温和。",
                 "I am happy for them.", "我正在准备汇报和材料。"):
        assert sentence_units(good) == [good], good
        assert is_stable_sentence(good), good
