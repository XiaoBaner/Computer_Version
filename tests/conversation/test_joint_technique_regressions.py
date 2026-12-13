from dataclasses import replace
from datetime import date, timedelta
from pathlib import Path

import pytest

from conversation import technique


@pytest.fixture
def approved_catalog(monkeypatch):
    library = technique.load_techniques(Path(technique.__file__).with_name("techniques.yml"))
    fixture_signature = ("fictional joint-review signer", date.today().isoformat())
    real_validator = technique.valid_review_signature
    monkeypatch.setattr(technique, "valid_review_signature",
                        lambda reviewer, day: (reviewer, day) == fixture_signature or real_validator(reviewer, day))
    return replace(library, cards={
        identifier: {**card, "approved": True, "reviewed_by": fixture_signature[0], "reviewed_at": fixture_signature[1]}
        for identifier, card in library.cards.items()
    })


@pytest.mark.parametrize(("text", "wanted"), [
    ("先别分析，记得上次我说什么吗？", True),
    ("你不用帮我分析了。", True),
    ("如果可以的话别问我了，我没头绪。", True),
    ("我没头绪，可以先别问我为什么吗？", True),
    ("我不想被分析，也不想回答任何问题。", True),
    ("我没头绪，我不想被分析。", True),
    ("我有点累不过现在别问我。", True),
    ("朋友说：别分析了。", False),
    ("朋友说：别分析了，暂时别提问。", False),
    ("朋友说：“别分析了”，我有点没头绪。", False),
    ("妈妈说：“别分析了”，先别问我。", True),
    ("同学说：先别分析，但是我想安静。", True),
    ("我没说你别分析。", False),
    ("他说别分析，我想听完。", False),
    ("别问我原因。", True),
    ("别问原因。", True),
    ("请先别问我理由。", True),
    ("别分析原因。", True),
    ("可以先别问我理由吗？", True),
    ("请不要再追问理由。", True),
    ("朋友说：别问我原因，别分析原因。", False),
    ("同学说：别问原因。", False),
    ("老师问我：别问原因。", False),
    ("同事说：别分析原因。", False),
    ("别问我动机。", True),
    ("如果有人说：别问原因，怎么办？", False),
    ("假如我说：别问原因，这样可以吗？", False),
    ("我没说你别问原因。", False),
    ("他重述原话：‘我很害怕，别问原因，我还没准备好。’", False),
    ("朋友说：别问原因，但是我也想安静。", True),
])
def test_pause_owns_the_request_not_quoted_or_reported_text(text, wanted):
    assert technique.requests_space(text) is wanted


@pytest.mark.parametrize(("text", "identifier"), [
    ("今天我把练习拆成了两步，终于做完第一步。", "affirmation"),
    ("我还要不要参加下次讨论？我想自己决定。", "autonomy_support"),
    ("同事终于做完了第一步。", "reflective_listening"),
    ("我做完不了所有任务。", "reflective_listening"),
    ("我想自己决定。", "reflective_listening"),
    ("同学问我要不要参加周五的讨论。", "reflective_listening"),
    ("我很差。", "validation"),
])
def test_agreed_technique_examples(approved_catalog, text, identifier):
    choice = technique.select_technique(approved_catalog, text, "listen")
    assert choice.id == identifier


@pytest.mark.parametrize(("reply", "reason"), [
    (["听起来你不知道怎么开始。", "这个报告很难吗？"], "missing_open_question"),
    (["那你知道为什么改时间吗？"], "missing_open_question"),
    (["所以你知道为什么改时间？"], "missing_open_question"),
    (["你想知道怎么开始？"], "missing_open_question"),
    (["你知道改时间涉及哪些环节？"], "missing_open_question"),
    (["你愿意说说最近什么让你最难受吗？"], None),
    (["你愿意说说你想知道哪些环节吗？"], None),
    (["你能说说改时间涉及哪些环节吗？"], None),
    (["你可以告诉我发生了什么吗？"], None),
    (["你可以聊聊最近什么让你最难受吗？"], None),
    (["你能具体说说发生了什么吗？"], None),
    (["你可以继续告诉我发生了什么吗？"], None),
    (["您可以先跟我聊聊当时发生了什么吗？"], None),
    (["你可以告诉我，发生了什么吗？"], None),
    (["你可以告诉我，发生了什么"], None),
    (["你能不能具体说说，改时间涉及哪些环节吗？"], None),
    (["你可以告诉我，这个报告很难吗？"], "missing_open_question"),
    (["你可以告诉我，你知道为什么改时间吗？"], "missing_open_question"),
    (["你可以告诉我该怎么做吗？"], "missing_open_question"),
    (["你可以告诉我现在他该怎么做吗？"], "missing_open_question"),
    (["你可以告诉我，他应该怎么做吗？"], "missing_open_question"),
    (["你可以告诉我怎么停止伤害自己吗？"], "missing_open_question"),
    (["你可以告诉我怎么处理这件事吗？"], "missing_open_question"),
    (["你可以告诉我怎么跟他说吗？"], "missing_open_question"),
    (["你可以告诉我怎么开始吗？"], "missing_open_question"),
    (["你可以告诉我怎么选择吗？"], "missing_open_question"),
    (["你可以告诉我怎么开始的吗？"], None),
    (["你可以告诉我，你当时怎么处理这件事吗？"], None),
    (["你可以告诉我后来怎么跟他说的吗？"], None),
    (["你可以告诉我，你打算怎么处理这件事吗？"], None),
    (["你可以告诉我。这个报告很难吗？"], "missing_open_question"),
    (["你可以多说说那件事吗？"], "missing_open_question"),
    (["那个报告里，哪一部分最难开始？"], None),
    (["你愿意说说吗？为什么"], "question_budget"),
])
def test_open_cue_and_question_have_to_share_the_same_clause(approved_catalog, reply, reason):
    text = "我对报告完全没头绪。"
    choice = technique.select_technique(approved_catalog, text, "listen")
    assert technique.fidelity_failure(choice, text, reply) == reason


@pytest.mark.parametrize("reply", [
    "你可以试试先写下来。",
    "你可以现在就去睡。",
    "你可以说服别人接受你的做法。",
    "你可以继续讲道理，哪个人会反对呢？",
    "您可以告诉别人该怎么做吗？",
])
def test_consent_invitation_does_not_exempt_action_advice(approved_catalog, reply):
    assert technique.contains_advice(reply)
    text = "我对报告完全没头绪。"
    choice = technique.select_technique(approved_catalog, text, "listen")
    assert technique.fidelity_failure(choice, text, [reply]) == "forbidden_advice"


@pytest.mark.parametrize(("reply", "expected"), [
    ("你可以告诉我，发生了什么吗？", False),
    ("你可以慢慢说。", False),
    ("你应该先和同学道歉。", True),
    ("您应该先给老师打电话。", True),
    ("试着走出去。", True),
    ("现在就联系同学。", True),
])
def test_check_advice_in_a_no_advice_turn(reply, expected):
    assert technique.contains_advice(reply) is expected


@pytest.mark.parametrize(("reply", "reason"), [
    ("听起来你现在对自己挺苛刻的。", None),
    ("听起来，你刚才对自己的评价挺重。", None),
    ("你觉得难过，是可以理解的。", "missing_grounded_validation"),
    ("听起来昨天老师批评你，你对自己挺苛刻的。", "missing_grounded_validation"),
    ("听起来你真的很差。", "missing_grounded_validation"),
])
def test_validate_expressed_self_criticism_without_inventing_a_feeling(approved_catalog, reply, reason):
    choice = technique.select_technique(approved_catalog, "我很差。", "listen")
    assert technique.fidelity_failure(choice, "我很差。", [reply]) == reason


@pytest.mark.parametrize(("text", "reply", "reason"), [
    ("我在图书馆借了本书。", "我在听。", "missing_reflection"),
    ("我听见了外面的雨声。", "嗯，我听见了。", "missing_reflection"),
    ("我在图书馆借了本书。", "听起来，你刚在图书馆借了书。", None),
])
def test_reflection_must_acknowledge_specific_content(approved_catalog, text, reply, reason):
    choice = technique.select_technique(approved_catalog, text, "listen")
    assert technique.fidelity_failure(choice, text, [reply]) == reason


def test_only_team_designated_name_and_nonfuture_day_are_valid_signoff_metadata():
    today = date.today()
    for name in (" 待核准", " 测试", "fictional signer A", "synthetic", "施孔烨", "王 皓", "其他人"):
        assert not technique.valid_review_signature(name, today.isoformat())
    assert not technique.valid_review_signature("王皓", (today + timedelta(days=1)).isoformat())
    assert not technique.valid_review_signature("王皓", "2026-02-30")
    assert technique.valid_review_signature("　王皓 ", today.isoformat())
    assert not technique.load_techniques(Path(technique.__file__).with_name("techniques.yml")).reviewed
