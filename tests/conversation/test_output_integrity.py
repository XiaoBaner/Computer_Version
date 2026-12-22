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
    # A closed quote ending in a hard mark is a stable sentence; the dash inside
    # the quote stays part of the same sentence.
    assert SentenceBuffer(max_chars=10, soft_split=False).feed(text) == ["“等等，我想想……”", "她停顿了一下。"]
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
