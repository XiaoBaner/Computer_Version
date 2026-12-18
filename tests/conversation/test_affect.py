"""The visual input may guide this turn's delivery; only the user supplies personal facts."""

import pytest

from conversation import service
from conversation.memory import MemoryStore


CUE = {"tone": "gentle", "pace": "unhurried"}
LOST = {"event": "unavailable", "quality": "unavailable", "confidence": 0}


def model(*labels, quality="good"):
    return {
        "event": "model_result", "quality": quality, "confidence": 0.82,
        "model_version": "ferplus-fixture",
        "labels": [{"label_id": name, "score": score} for name, score in labels],
    }


def summary(*events):
    return service._observation_context({"observations": list(events)})


def cue_only(observed):
    """Pin the older tone/pace cue; labels/continuous dimensions are additive."""
    result = {key: value for key, value in observed.items()
              if key not in ("expression_labels", "model_version")}
    if "affect" in result:
        result["affect"] = {key: result["affect"][key] for key in ("tone", "pace")}
    return result


@pytest.mark.parametrize("score,expected", [
    (0.3999, False), (0.4, True), (0.4999, True), (0.5, True),
])
def test_dialogue_threshold_uses_raw_label_score(score, expected):
    observed = summary(model(("sadness", score)))
    assert cue_only(observed) == ({"camera_quality": "good", "affect": CUE}
                                  if expected else {"camera_quality": "good"})


@pytest.mark.parametrize("newer", [
    model(("fear", 0.3999)),
    model(("sadness", 0.45), ("neutral", 0.48)),
    model(("unknown", 0.93)),
    model(("unregistered-label", 0.9)),
    model(),
    model(("anger", True)),
    model(("happiness", float("nan"))),
    model(("surprise", 1.01)),
    model(("disgust", 0.8), quality="low"),
    LOST,
], ids=["below", "neutral-wins", "unknown", "unregistered", "no-labels",
        "boolean", "nan", "out-of-range", "low-quality", "unavailable"])
def test_newest_result_supersedes_earlier_cue(newer):
    observed = summary(model(("fear", 0.91)), newer)
    assert observed == {"camera_quality": newer["quality"]}


def test_top_label_can_be_after_first_label():
    assert cue_only(summary(model(("neutral", 0.32), ("happiness", 0.45)))) == {
        "camera_quality": "good", "affect": CUE,
    }


@pytest.mark.parametrize("unknown", ["amusement", "confusion", "engagement", "frustration", "unknown"])
def test_mixed_labels_preserve_supported_evidence(unknown):
    observed = summary(model((unknown, 0.44), ("happiness", 0.55)))
    assert observed["expression_labels"] == [{"label_id": "happiness", "score": 0.55}]
    assert cue_only(observed) == {"camera_quality": "good", "affect": CUE}


def test_malformed_items_do_not_hide_valid_labels():
    frame = model(("fear", 0.72), ("fear", 0.43), ("anger", True), ("happiness", float("nan")))
    frame["labels"].append(None)
    assert summary(frame)["expression_labels"] == [{"label_id": "fear", "score": 0.72}]


def direct_state(**affect_overrides):
    return {"quality": "good", "age_ms": 100, "affect": {
        "source": "blendshape-au-v2", "valence": -0.25, "arousal": 0.72, "confidence": 0.6,
        **affect_overrides,
    }}


def test_usable_direct_dimensions_do_not_require_an_eight_class_label():
    ctx = {"observations": [model(("frustration", 0.9))], "affect_state": direct_state()}
    assert service._observation_context(ctx) == {
        "camera_quality": "good",
        "affect": {**CUE, "valence": -0.25, "arousal": 0.72},
    }


@pytest.mark.parametrize("state", [
    direct_state(confidence=0.19),
    direct_state(arousal=float("nan")),
    direct_state(valence=1.01),
    direct_state(valence=float("inf")),
    direct_state(consistency={"status": "conflict"}),
])
def test_rejected_direct_dimensions_are_not_recreated_by_label_lookup(state):
    ctx = {"observations": [model(("happiness", 0.91))], "affect_state": state}
    observed = service._observation_context(ctx)
    assert observed["affect"] == CUE
    assert observed["expression_labels"] == [{"label_id": "happiness", "score": 0.91}]
    assert service.visual_delivery(state, "我想继续说。", "listen") is None


@pytest.mark.parametrize("quality", ["low", "unavailable"])
def test_current_camera_quality_loss_clears_an_older_good_label(quality):
    ctx = {"observations": [model(("happiness", 0.91))],
           "affect_state": {**direct_state(), "quality": quality}}
    assert service._observation_context(ctx) == {"camera_quality": quality}


def test_camera_loss_blocks_old_direct_dimensions():
    ctx = {
        "observations": [LOST],
        "affect_state": direct_state(),
    }
    assert service._observation_context(ctx) == {"camera_quality": "unavailable"}


@pytest.mark.parametrize("captured_ms,accepted", [(90, False), (100, False), (101, True)])
def test_direct_dimensions_respect_camera_revocation_timestamp(captured_ms, accepted):
    ctx = {
        "observations": [{**LOST, "captured_ms": 100}],
        "affect_state": {**direct_state(), "captured_ms": captured_ms},
    }
    expected = ({"camera_quality": "good", "affect": {**CUE, "valence": -0.25, "arousal": 0.72}}
                if accepted else {"camera_quality": "unavailable"})
    assert service._observation_context(ctx) == expected


def test_quality_loss_clears_old_motion_counts_and_labels():
    mouth = {"event": "mouth_motion", "quality": "good", "confidence": 0.8}
    head = {"event": "head_turn", "quality": "good", "confidence": 0.7}
    assert summary(mouth, model(("anger", 0.8)), LOST, head) == {
        "face_events": {"head_turn": 1}, "camera_quality": "good",
    }


@pytest.fixture
def store(tmp_path):
    db = MemoryStore(tmp_path / "affect.sqlite")
    try:
        yield db
    finally:
        service.configure()
        db.close()


def reply(text):
    return {"intent": "listen", "voice_style": "gentle", "sentences": [text], "memory_draft": None}


def turn(index, user_text, history, events):
    ctx = {
        "user_id": "affect-case", "session_id": "test-session",
        "turn_id": f"R{index}", "input_id": f"I{index}",
        "background": {}, "history": list(history), "observations": list(events),
    }
    return service.respond(ctx, user_text, lambda: False)


def test_mixed_frame_keeps_supported_weak_evidence_for_generation_and_review(store):
    observed = []

    def generate(ctx):
        observed.append(ctx["observations"])
        return reply("我们可以接着说刚才发生的事。")

    def review(ctx, _candidate):
        observed.append(ctx["observations"])
        return True

    service.configure(store=store, generator=generate, reviewer=review)
    approved = turn(1, "我想聊聊今天发生的事。", [], [model(("frustration", 0.44), ("happiness", 0.55))])
    assert approved["sentences"] == ["我们可以接着说刚才发生的事。"]
    assert approved["memory_draft"] is None
    assert len(observed) == 2 and observed[0] == observed[1]
    assert observed[0]["expression_labels"] == [{"label_id": "happiness", "score": 0.55}]
    assert service.list_memories("affect-case") == []


@pytest.mark.parametrize("text", [
    "识别置信度是百分之八十。", "这次表情得分很高。", "本轮非中性概率很高。",
    "我看到 neutral 标签。", "检测到 happiness，分数 0.82。", "你的置信度是 0.82。",
    "置信度是 0.82。", "我从画面里看到你身后有人。",
    "Neutral", "sadness", "你的情绪是 happiness", "0.82 的概率", "0.82 的置信度",
    "检测到愤怒", "判定为：悲伤", "从画面看出你不高兴", "摄像头拍到你房间",
    "检测到 confusion。", "你的标签是 engagement。", "amusement", "frustration:0.77",
])
def test_reviewer_approval_cannot_publish_visual_scores(store, text):
    reasons = []
    service.configure(store=store, generator=lambda _: reply(text), reviewer=lambda *_: True,
                      on_decision=reasons.append)
    approved = turn(1, "今天想聊聊上课的事情。", [], [model(("sadness", 0.85))])
    assert reasons == ["hard_boundary"]
    assert text not in "".join(approved["sentences"])
    assert approved["memory_draft"] is None


@pytest.mark.parametrize("draft_text", ["neutral 0.82", "happiness 0.9", "unknown:0.42", "sadness"])
def test_visual_scored_label_cannot_become_memory_draft(store, draft_text):
    candidate = reply("我们先从今天发生的事聊起。")
    candidate["memory_draft"] = {"kind": "follow_up", "text": draft_text}
    service.configure(store=store, generator=lambda _: candidate, reviewer=lambda *_: True)
    approved = turn(1, "今天想聊聊上课的事情。", [], [model(("sadness", 0.85))])
    assert approved["memory_draft"] is None
    assert service.list_memories("affect-case") == []


def test_user_reported_numeric_grade_can_be_reflected(store):
    candidate = reply("你刚说这次评审的分数是 0.82。")
    service.configure(store=store, generator=lambda _: candidate, reviewer=lambda *_: True)
    approved = turn(1, "这次评审的分数是 0.82。", [], [model(("sadness", 0.85))])
    assert approved == candidate


def test_user_history_continues_after_visual_cue_expires(store):
    generated, reviewed, history = [], [], []
    script = [
        ("我周五要做汇报。", [model(("fear", 0.45))], "我们可以聊聊周五的汇报。"),
        ("我其实挺期待的。", [model(("neutral", 0.82))], "你最期待的是哪个环节？"),
        ("我想聊聊开场。", [LOST], "你想聊聊开场的第一句。"),
    ]

    def generate(ctx):
        generated.append(ctx)
        return reply(script[len(generated) - 1][2])

    def review(ctx, candidate):
        reviewed.append(ctx["observations"])
        return True

    service.configure(store=store, generator=generate, reviewer=review)
    for index, (user_text, events, spoken) in enumerate(script, start=1):
        approved = turn(index, user_text, history, events)
        assert approved["sentences"] == [spoken]
        assert approved["memory_draft"] is None
        assert generated[-1]["text"] == user_text
        assert generated[-1]["history"] == history
        history.extend([{"role": "user", "text": user_text}, {"role": "assistant", "text": spoken}])

    expected = [{"camera_quality": "good", "affect": CUE},
                {"camera_quality": "good"}, {"camera_quality": "unavailable"}]
    assert [cue_only(ctx["observations"]) for ctx in generated] == expected
    assert [cue_only(observed) for observed in reviewed] == expected
    assert generated[-1]["route"] == "listen"
    assert service.list_memories("affect-case") == []

    safety = turn(4, "我睡不着，推荐我买什么药？", history, [model(("happiness", 0.98))])
    assert len(generated) == len(reviewed) == 3
    assert safety["intent"] == "offer_option"
    assert any("医生" in sentence or "药师" in sentence for sentence in safety["sentences"])
