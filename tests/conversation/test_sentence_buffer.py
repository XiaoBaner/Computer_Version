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
    for bad in ("我正在准备汇报和。", "I like apples and.", "我们先看以及。", "I like apples but.",
                "我先准备以及。"):
        assert sentence_units(bad) == [bad], bad
        assert not is_stable_sentence(bad), bad
    for good in ("我正在准备汇报材料。", "I like apples and oranges.", "今天天气很温和。",
                 "I am happy for them.", "我正在准备汇报和材料。", "I think so.", "I hope so.",
                 "Why is it so?", "我现在后悔莫及。", "这件事让他追悔莫及。",
                 "结果完全始料未及。", "这件事只属于你和我。", "I haven't finished yet.",
                 "It's okay, though.", "Stay for a while."):
        assert sentence_units(good) == [good], good
        assert is_stable_sentence(good), good


def test_terminal_case_abbreviations_split_before_new_sentence():
    assert split_sentences("He earned a Ph.D. Then he left.") == [
        "He earned a Ph.D.", "Then he left."]
    assert split_sentences("E.g. Next sentence.") == ["E.g.", "Next sentence."]
    assert split_sentences("He visited the U.S. Then he returned.") == [
        "He visited the U.S.", "Then he returned."]
    for protected in ("She is a Ph.D. candidate.", "We try e.g. this item.",
                      "U.S. officials arrived.", "Mr. Smith went home.", "Dr. Lee stayed."):
        assert split_sentences(protected) == [protected], protected


def test_abbreviation_ambiguity_keeps_names_titles_and_proper_nouns_joined():
    for text in (
        "John F. Kennedy was president.",
        "Dr. J. R. R. Tolkien wrote books.",
        "Sen. Smith met Gov. Newsom and Capt. Miller.",
        "Mt. Fuji is tall.",
        "He lives on 5th Ave. near the park.",
        "She earned an M.Sc. in computer science.",
        "Smith et al. reported the results.",
        "We compared several backbones, e.g. ResNet and VGG.",
        "The final was Spain vs. Brazil.",
        "He met the U.S. President yesterday.",
        "The store opens at 9 a.m. Monday.",
        "As shown in Fig. A, the curve rises.",
        "Mr. Smith went home.",
        "U.S. officials arrived.",
        "She is a Ph.D. candidate.",
        "We try e.g. this item.",
    ):
        assert split_sentences(text) == [text], text


def test_abbreviation_sentence_end_requires_recognized_new_sentence_head():
    assert split_sentences("He lives on Main St.") == ["He lives on Main St."]
    assert split_sentences("He lives on Main St. Then he turns left.") == [
        "He lives on Main St.", "Then he turns left."]
    assert split_sentences("The winner was John Smith Jr. He smiled.") == [
        "The winner was John Smith Jr.", "He smiled."]
    assert split_sentences("Plan B. Then we left.") == ["Plan B.", "Then we left."]
    assert split_sentences('He said "Pi is 3.14." Then he left.') == [
        'He said "Pi is 3.14."', "Then he left."]
    assert split_sentences('She said "I live in the U.S." Then she moved.') == [
        'She said "I live in the U.S."', "Then she moved."]


def test_dangling_connective_idioms_and_nouns_are_not_flagged():
    from conversation.sentence_buffer import is_stable_sentence, sentence_units
    for good in (
        "成功需要天时、地利、人和。",
        "请计算这两个数的和。",
        "他说话一向心平气和。",
        "他激动得忘乎所以。",
        "人生没有如果。",
        "这件事以后再说。",
        "他来自埃及。",
        "这个目标并非遥不可及，而是触手可及。",
        "他来自山西大同。",
        "这双鞋是平跟。",
        "这个运算符表示逻辑与。",
        "这个门电路实现的是异或。",
    ):
        assert sentence_units(good) == [good], good
        assert is_stable_sentence(good), good
    for bad in (
        "他忘了带钥匙，于是。",
        "他淋了雨，因此。",
        "我们明天出发，要是。",
        "他本来想去的，尽管。",
        "我们必须快点，否则。",
        "I stayed home until.",
        "I like all of them except.",
    ):
        assert sentence_units(bad) == [bad], bad
        assert not is_stable_sentence(bad), bad
