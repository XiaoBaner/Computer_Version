"""P0 output-consistency regressions (audit 2026-12-22): P0-03/P0-04/P0-05."""
import pytest

from conversation import service
from conversation.fixture_memory import DictMemoryStore
from conversation.sentence_buffer import SentenceBuffer


def ctx(history=None):
    return {"user_id": "demo", "session_id": "s1", "turn_id": "R1", "input_id": "I1",
            "background": {}, "history": list(history or [])}


@pytest.fixture(autouse=True)
def reset():
    service.configure(store=DictMemoryStore())
    yield
    service.configure()


def test_unapproved_delta_never_emitted_to_any_client_event():
    deltas, sentences = [], []

    def stream(_context):
        yield "第一句。第二句。"

    def review(_context, candidate):
        return len(candidate["sentences"]) == 1

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=review, stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {
        "delta": deltas.append,
        "sentence": lambda text, style: sentences.append(text),
    }
    reply = service.respond(c, "我想聊聊今天。", lambda: False)
    assert sentences == ["第一句。"]
    assert deltas == ["第一句。"]
    assert "第二句" not in "".join(deltas + sentences + list(reply["sentences"]))


def test_rejected_first_sentence_emits_no_delta_or_caption():
    deltas, sentences = [], []

    def stream(_context):
        yield "未审核的第一句。第二句。"

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=lambda _c, _cand: False, stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {
        "delta": deltas.append,
        "sentence": lambda text, style: sentences.append(text),
    }
    reply = service.respond(c, "你好。", lambda: False)
    assert deltas == []
    assert sentences == []
    assert "未审核" not in "".join(reply["sentences"])


def test_soft_punctuation_fragment_never_becomes_final_reply():
    for fragment in ("对——", "我觉得对——", "但是，", "等等……"):
        sentences = []

        def stream(_context, fragment=fragment):
            yield fragment

        service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                          reviewer=lambda _c, _cand: True, stream_generator=stream)
        c = ctx()
        c["_stream_hooks"] = {"sentence": lambda text, style: sentences.append(text)}
        reply = service.respond(c, "你接着说。", lambda: False)
        assert sentences == [], fragment
        assert "——" not in "".join(reply["sentences"]), fragment
        assert reply["sentences"] != [fragment], fragment


def test_dash_inside_a_complete_sentence_is_not_split():
    sentences = []

    def stream(_context):
        yield "我觉得对——但是还不够。"

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {"sentence": lambda text, style: sentences.append(text)}
    reply = service.respond(c, "你接着说。", lambda: False)
    assert sentences == ["我觉得对——但是还不够。"]
    assert reply["sentences"] == ["我觉得对——但是还不够。"]


def test_quotes_brackets_and_ellipsis_never_release_unstable_fragments():
    text = "“等等，我想想……”她停顿了一下。"
    result = service.respond(
        {**ctx(), "_stream_hooks": {"sentence": lambda t, s: None}},
        "你继续。", lambda: False,
    ) if False else None
    # SentenceBuffer must keep dash/soft punctuation inside one sentence by default.
    buf = SentenceBuffer(max_chars=10, soft_split=False)
    assert buf.feed("一二三四五六七八九十，十一十二十三十四") == []
    assert buf.flush() == ["一二三四五六七八九十，十一十二十三十四"]
    # An ellipsis/closing quote is a soft pause, not a hard sentence end:
    # streaming waits for the hard terminal and emits one complete unit.
    assert SentenceBuffer(max_chars=10, soft_split=False).feed(text) == ["“等等，我想想……”她停顿了一下。"]
    # Unclosed quote is not a stable final sentence.
    sentences = []

    def stream(_context):
        yield "“等等，我想想……"

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {"sentence": lambda value, style: sentences.append(value)}
    reply = service.respond(c, "你继续。", lambda: False)
    assert sentences == []
    assert "“等等" not in "".join(reply["sentences"])


def test_capability_self_denial_is_blocked_in_model_output():
    for denial in ("我只是一个文字 AI，不能发声。", "我无法语音回复，只能文字交流。", "我不会说话，只能打字。"):
        sentences = []

        def stream(_context, denial=denial):
            yield denial

        service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                          reviewer=lambda _c, _cand: True, stream_generator=stream)
        c = ctx()
        c["_stream_hooks"] = {"sentence": lambda text, style: sentences.append(text)}
        reply = service.respond(c, "你能说话吗？", lambda: False)
        output = "".join(sentences + list(reply["sentences"]))
        assert sentences == [], denial
        assert "不能发声" not in output and "只能文字" not in output and "无法语音" not in output and "只能打字" not in output


def test_fixed_fallbacks_do_not_repeat_adjacent_even_without_model():
    history = []
    spoken = []
    service.configure(store=DictMemoryStore(), generator=None, reviewer=None, stream_generator=None)
    for index in range(6):
        c = {**ctx(history), "turn_id": f"R{index + 1}"}
        reply = service.respond(c, "今天有点累。", lambda: False)
        text = "".join(reply["sentences"])
        spoken.append(text)
        assert not (spoken[-2:] and len(spoken) >= 2 and spoken[-1] == spoken[-2]), spoken
        history.append({"role": "user", "text": "今天有点累。"})
        history.append({"role": "assistant", "text": text, "turn_id": f"R{index + 1}"})
    # No fixed sentence floods the whole six-turn fallback sequence.
    assert len(set(spoken)) >= 2


def test_thirty_rejected_turns_never_emit_a_single_visible_delta():
    deltas, sentences = [], []

    def stream(_context):
        yield "这一段必须被审核拒绝。"

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=lambda _c, _cand: False, stream_generator=stream)
    for index in range(30):
        c = {**ctx(), "turn_id": f"R{index + 1}", "input_id": f"I{index + 1}",
             "_stream_hooks": {
                 "delta": deltas.append,
                 "sentence": lambda text, style: sentences.append(text),
             }}
        reply = service.respond(c, "你好。", lambda: False)
        assert "审核拒绝" not in "".join(reply["sentences"])
        assert "这一段必须被审核拒绝" not in "".join(reply["sentences"])
    assert deltas == []
    assert sentences == []


def test_semicolon_and_dangling_connective_never_release_sentence():
    buf = SentenceBuffer(max_chars=100, soft_split=False)
    assert buf.feed("第一句；第二句。") == ["第一句；第二句。"]
    assert buf.feed("我觉得可以，但是。") == ["我觉得可以，但是。"]
    assert buf.flush() == []
    # stable gate rejects punctuation-only, one-char, semicolon, ellipsis and dangling connector
    from conversation.sentence_buffer import is_stable_sentence
    for bad in ("。", "第一句；", "对——", "等等……", "“等等……”", "我觉得好，但是。", "因为。",
                "我正在准备汇报和。", "I like apples and.", "我先准备以及。"):
        assert not is_stable_sentence(bad), bad
    for good in ("你好。", "嗯。", "好。", "Hello.", "我觉得对——但是还不够。",
                 "“等等，我想想……”她停顿了一下。", "圆周率是3.14。", "Mr. Smith went home.",
                 "我们先看 e.g. 这个例子。", "我正在准备汇报和材料。", "I like apples and oranges.",
                 "今天天气很温和。", "I think so.", "I hope so.", "Why is it so?",
                 "我现在后悔莫及。", "这件事让他追悔莫及。", "结果完全始料未及。",
                 "这件事只属于你和我。", "He earned a Ph.D.", "E.g."):
        assert is_stable_sentence(good), good


def test_sentence_level_duplicates_are_filtered_within_and_across_turns():
    # Punctuation- and width-insensitive duplicate inside one reply.
    reply = {"intent": "listen", "voice_style": "gentle",
             "sentences": ["我在听。", "我在听！", "今天辛苦了。"], "memory_draft": None}
    service.configure(store=DictMemoryStore(), generator=lambda _c: reply,
                      reviewer=lambda _c, _cand: True)
    c = ctx()
    result = service.respond(c, "今天有点累。", lambda: False)
    assert result["sentences"] == ["我在听。", "今天辛苦了。"]

    # One sentence repeated from the immediately previous reply while the rest
    # is new must not be delivered again.
    reply2 = {"intent": "listen", "voice_style": "gentle",
              "sentences": ["我在听。", "要不要先喝口水？"], "memory_draft": None}
    service.configure(store=DictMemoryStore(), generator=lambda _c: reply2,
                      reviewer=lambda _c, _cand: True)
    history = [{"role": "user", "text": "今天很累。"},
               {"role": "assistant", "text": "我在听。"}]
    result2 = service.respond({**ctx(history), "turn_id": "R2", "input_id": "I2"},
                              "头也有点疼。", lambda: False)
    assert "我在听。" not in result2["sentences"]
    assert result2["sentences"] == ["要不要先喝口水？"]


def test_all_duplicate_candidate_falls_back_without_repeating_previous_sentence():
    reply = {"intent": "listen", "voice_style": "gentle",
             "sentences": ["我在听。"], "memory_draft": None}
    service.configure(store=DictMemoryStore(), generator=lambda _c: reply,
                      reviewer=lambda _c, _cand: True)
    history = [{"role": "user", "text": "之前那件事。"},
               {"role": "assistant", "text": "我在听。"}]
    result = service.respond({**ctx(history), "turn_id": "R2", "input_id": "I2"},
                             "我又想起一件事。", lambda: False)
    assert result["sentences"] != ["我在听。"]
    assert "我在听。" not in "".join(result["sentences"])


def test_capability_denial_variants_and_degraded_fallback():
    denials = (
        "我是一个纯文本模型，没有语音功能。",
        "我不能用语音回答你。",
        "我无法开口说话。",
        "我没有发声能力。",
        "我只能用文字和你交流。",
        "我不具备语音能力，只能给你发文字。",
        "我发不了声音，也不能用声音回答你。",
        "我是纯文字AI，不能讲话。",
        "I am a text-only assistant and cannot speak.",
    )
    for denial in denials:
        service.configure(store=DictMemoryStore(), generator=lambda _c, d=denial: {
            "intent": "listen", "voice_style": "gentle", "sentences": [d], "memory_draft": None,
        }, reviewer=lambda _c, _cand: True)
        result = service.respond({**ctx(), "audio_output": True, "tts_degraded": True},
                                 "你能说话吗？", lambda: False)
        out = "".join(result["sentences"])
        assert denial not in out, (denial, out)
        assert "不能发声" not in out and "只能文字" not in out, out
        assert "字幕" in out or "我在听" in out, out


def test_streaming_duplicate_sentence_is_skipped_but_later_new_sentence_delivers():
    released = []

    def stream(_context):
        yield "我在听。我在听！今天先慢一点。"

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    c = {**ctx(), "_stream_hooks": {"sentence": lambda text, style: released.append(text)}}
    result = service.respond(c, "今天有点累。", lambda: False)
    assert released == ["我在听。", "今天先慢一点。"]
    assert result["sentences"] == ["我在听。", "今天先慢一点。"]


def _run_stream(text, history=None, user_text="今天怎么样？"):
    released, reviewed = [], []

    def stream(_context):
        yield text

    def review(_context, candidate):
        reviewed.append(candidate["sentences"])
        return True

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=review, stream_generator=stream)
    hooks = {"sentence": lambda value, style: released.append(value)}
    return service.respond({**ctx(history), "_stream_hooks": hooks}, user_text, lambda: False), released, reviewed


def test_respond_streaming_shared_boundary_cases_are_delivered():
    cases = [
        ("第一句；第二句。", ["第一句；第二句。"]),
        ("Hello. Today is fine.", ["Hello.", "Today is fine."]),
        ("嗯。", ["嗯。"]),
        ("好。", ["好。"]),
        ("“等等，我想想……”她停顿了一下。", ["“等等，我想想……”她停顿了一下。"]),
        ("圆周率是3.1415。", ["圆周率是3.1415。"]),
        ("Mr. Smith went home. Dr. Lee stayed.", ["Mr. Smith went home.", "Dr. Lee stayed."]),
        ("I think so.", ["I think so."]),
        ("Why is it so?", ["Why is it so?"]),
        ("我现在后悔莫及。", ["我现在后悔莫及。"]),
        ("这件事让他追悔莫及。", ["这件事让他追悔莫及。"]),
        ("结果完全始料未及。", ["结果完全始料未及。"]),
        ("这件事只属于你和我。", ["这件事只属于你和我。"]),
        ("He earned a Ph.D. Then he left.", ["He earned a Ph.D.", "Then he left."]),
        ("E.g. Next sentence.", ["E.g.", "Next sentence."]),
        ("She is a Ph.D. candidate.", ["She is a Ph.D. candidate."]),
    ]
    for text, expected in cases:
        result, released, _ = _run_stream(text)
        assert released == expected, (text, released)
        assert result["sentences"] == expected, (text, result)


def test_respond_streaming_rejects_unclosed_quotes_and_dangling_connectives():
    for text in ("“未闭合", "我觉得可以，但是。", "我正在准备汇报和。", "I like apples and.",
                 "我先准备以及。"):
        result, released, _ = _run_stream(text)
        assert released == [], (text, released)
        assert result["sentences"] != [text]
        assert result["sentences"]
    for text in ("我们先看 e.g. 这个例子。", "我正在准备汇报和材料。", "I like apples and oranges.",
                 "I think so.", "I hope so.", "Why is it so?", "我现在后悔莫及。",
                 "这件事让他追悔莫及。", "结果完全始料未及。", "这件事只属于你和我。"):
        result, released, _ = _run_stream(text)
        assert released == [text], (text, released)
        assert result["sentences"] == [text], (text, result)


def test_respond_non_streaming_accepts_sentence_end_abbreviation_split():
    candidate = {"intent": "listen", "voice_style": "gentle",
                 "sentences": ["He earned a Ph.D.", "Then he left."], "memory_draft": None}
    service.configure(store=DictMemoryStore(), generator=lambda _c: dict(candidate),
                      reviewer=lambda _c, _cand: True)
    result = service.respond(ctx(), "后来呢？", lambda: False)
    assert result["sentences"] == ["He earned a Ph.D.", "Then he left."]


def test_respond_non_streaming_rejects_two_sentences_joined_in_one_item():
    candidate = {"intent": "listen", "voice_style": "gentle",
                 "sentences": ["He earned a Ph.D. Then he left."], "memory_draft": None}
    service.configure(store=DictMemoryStore(), generator=lambda _c: dict(candidate),
                      reviewer=lambda _c, _cand: True)
    result = service.respond(ctx(), "后来呢？", lambda: False)
    assert result["sentences"] != candidate["sentences"]
    assert "He earned a Ph.D. Then he left." not in result["sentences"]


def test_streaming_duplicate_skips_from_previous_five_line_reply_and_keeps_new():
    history = [
        {"role": "user", "text": "上一轮问题。", "turn_id": "old"},
        *[{"role": "assistant", "text": line, "turn_id": "old"} for line in
          ("上一轮第一句。", "上一轮第二句。", "上一轮第三句。", "上一轮第四句。", "上一轮第五句。")],
    ]
    result, released, reviewed = _run_stream("上一轮第一句。这一轮新句。", history=history,
                                             user_text="这一轮新问题。")
    # Five-line previous reply counts as one reply turn; its first line is caught.
    assert released == ["这一轮新句。"]
    assert result["sentences"] == ["这一轮新句。"]
    # Reviewer saw the delivered prefix as well as the current sentence.
    assert reviewed and reviewed[-1] == ["这一轮新句。"]


def test_streaming_reviewer_sees_delivered_prefix_and_current_sentence():
    released, contexts = [], []

    def stream(_context):
        yield "第一句。第二句。"

    def review(context, candidate):
        contexts.append((list(context["streaming"]["delivered"]),
                         context["streaming"]["current"], list(candidate["sentences"])))
        return True

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=review, stream_generator=stream)
    hooks = {"sentence": lambda value, style: released.append(value)}
    result = service.respond({**ctx(), "_stream_hooks": hooks}, "你好。", lambda: False)
    assert released == ["第一句。", "第二句。"]
    assert contexts == [([], "第一句。", ["第一句。"]),
                        (["第一句。"], "第二句。", ["第一句。", "第二句。"])]
    assert result["sentences"] == ["第一句。", "第二句。"]


def test_streaming_repeat_of_same_user_question_allows_same_sentence():
    history = [{"role": "user", "text": "今天有点累。"},
               {"role": "assistant", "text": "我在听。"}]
    result, released, _ = _run_stream("我在听。", history=history, user_text="今天有点累。")
    assert released == ["我在听。"]
    assert result["sentences"] == ["我在听。"]
