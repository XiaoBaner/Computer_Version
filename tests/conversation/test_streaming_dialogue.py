"""Service-level streaming generation: early sentences, review gate, fallback, cancel."""
import pytest

from conversation import service
from conversation.fixture_memory import DictMemoryStore
from conversation.service import TurnCancelled


def ctx():
    return {"user_id": "demo", "session_id": "s1", "turn_id": "R1", "input_id": "I1",
            "background": {}, "history": []}


@pytest.fixture(autouse=True)
def reset():
    service.configure(store=DictMemoryStore())
    yield
    service.configure()


def _chunks(*pieces):
    for piece in pieces:
        yield piece


def test_streamed_sentences_release_incrementally_after_review():
    deltas, sentences, reviews, model_deltas = [], [], [], []

    def stream(_context):
        yield from _chunks("你好", "。今天", "怎么样", "？")

    def review(_context, candidate):
        reviews.append(list(candidate["sentences"]))
        return True

    service.configure(store=DictMemoryStore(), generator=lambda _c: None, reviewer=review,
                      stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {
        "model_delta": model_deltas.append,
        "delta": deltas.append,
        "sentence": lambda text, style: sentences.append((text, style)),
    }
    reply = service.respond(c, "我想聊聊今天的事情。", lambda: False)
    assert model_deltas == ["你好", "。今天", "怎么样", "？"]
    # P0-03: only reviewed/approved sentence snapshots are exposed as deltas.
    assert deltas == ["你好。", "今天怎么样？"]
    assert [text for text, _ in sentences] == ["你好。", "今天怎么样？"]
    assert reply["sentences"] == ["你好。", "今天怎么样？"]
    assert reply["memory_draft"] is None
    assert reply["intent"] in {"listen", "reflect", "clarify", "offer_option", "practice"}
    assert reply["voice_style"] in {"neutral", "gentle", "practice", "check_in"}
    # Review runs per released sentence with the growing approved prefix.
    assert reviews == [["你好。"], ["你好。", "今天怎么样？"]]


def test_review_gate_stops_later_sentences_and_keeps_approved_prefix():
    sentences = []

    def stream(_context):
        yield from _chunks("第一句。第二句。第三句。")

    def review(_context, candidate):
        return len(candidate["sentences"]) < 2

    service.configure(store=DictMemoryStore(), generator=lambda _c: None, reviewer=review,
                      stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {"sentence": lambda text, style: sentences.append(text)}
    reply = service.respond(c, "你好。", lambda: False)
    assert sentences == ["第一句。"]
    assert reply["sentences"] == ["第一句。"]


def test_stream_failure_before_any_sentence_uses_approved_fallback():
    sentences = []

    def stream(_context):
        yield "半句"
        raise RuntimeError("provider broke")

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {"sentence": lambda text, style: sentences.append(text)}
    reply = service.respond(c, "今天有点累，想找人说说话。", lambda: False)
    assert sentences == []
    assert reply["sentences"]
    assert reply["sentences"] != ["半句"]


def test_stream_failure_after_first_sentence_returns_partial_prefix():
    sentences = []

    def stream(_context):
        yield "第一句。"
        raise RuntimeError("provider broke")

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {"sentence": lambda text, style: sentences.append(text)}
    reply = service.respond(c, "今天有点累，想找人说说话。", lambda: False)
    assert sentences == ["第一句。"]
    assert reply["sentences"] == ["第一句。"]


def test_cancel_mid_stream_raises_turn_cancelled_without_releasing_more():
    import threading
    sentences = []
    flag = {"cancel": False}
    first_released = threading.Event()

    def stream(_context):
        yield "第一句。"
        # 01.3 起读取者在独立线程读流：等第一句真正审核并送达后再触发取消。
        assert first_released.wait(3)
        flag["cancel"] = True
        yield "第二句。"

    def record(text, style):
        sentences.append(text)
        first_released.set()

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {"sentence": record}
    with pytest.raises(TurnCancelled):
        service.respond(c, "你好。", lambda: flag["cancel"])
    assert sentences == ["第一句。"]


def test_stream_question_budget_and_repetition_gates():
    sentences = []

    def stream(_context):
        yield "你还好吗？今天怎么样？"

    service.configure(store=DictMemoryStore(), generator=lambda _c: None,
                      reviewer=lambda _c, _cand: True, stream_generator=stream)
    c = ctx()
    c["_stream_hooks"] = {"sentence": lambda text, style: sentences.append(text)}
    reply = service.respond(c, "我只是想安静一会儿，不需要建议。", lambda: False)
    # Leave-space request forbids questions, so the model stream is rejected
    # and replaced by the pre-approved fallback.
    assert sentences == []
    assert "？" not in "".join(reply["sentences"])


def test_streaming_demo_fallback_waits_for_real_model_stream():
    # With no stream_generator configured, hooks are ignored and legacy fallback is used.
    c = ctx()
    c["_stream_hooks"] = {"delta": lambda text: (_ for _ in ()).throw(AssertionError("no stream")),
                          "sentence": lambda text, style: (_ for _ in ()).throw(AssertionError("no stream"))}
    reply = service.respond(c, "今天有点累，想找人说说话。", lambda: False)
    assert reply["sentences"]


def test_model_and_review_context_receive_scene_and_discovered_objects():
    captured = {"generate": [], "review": []}

    def stream(context):
        captured["generate"].append(context)
        yield "好的。"

    def review(context, candidate):
        captured["review"].append(context)
        return True

    service.configure(store=DictMemoryStore(), generator=lambda _c: None, reviewer=review,
                      stream_generator=stream)
    c = ctx()
    c["scene_id"] = "room"
    c["discovered_objects"] = ["room.tea", "room.cat", "room.curtain"]
    c["_stream_hooks"] = {"sentence": lambda text, style: None}
    reply = service.respond(c, "今天有点累，想找人说说话。", lambda: False)
    assert reply["sentences"] == ["好的。"]
    assert captured["generate"][0]["scene_id"] == "room"
    assert captured["generate"][0]["discovered_objects"] == ["room.tea", "room.cat", "room.curtain"]
    assert captured["review"][0]["scene_id"] == "room"
    assert captured["review"][0]["discovered_objects"] == ["room.tea", "room.cat", "room.curtain"]
