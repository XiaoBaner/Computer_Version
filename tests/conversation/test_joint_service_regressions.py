"""Regression cases from the joint Windows dialogue acceptance run."""

from contextlib import closing
from datetime import date, timedelta
import json

import pytest

from conversation import service, technique
from conversation.memory import MemoryStore


def _turn(history, number, text):
    trace = []
    ctx = dict(
        user_id="conversation-regression", session_id="local", turn_id=f"R{number}",
        input_id=f"I{number}", history=history, background={}, decision_trace_sink=trace,
    )
    reply = service.respond(ctx, text, lambda: False)
    history.append({"role": "user", "text": text})
    history.extend({"role": "assistant", "text": sentence} for sentence in reply["sentences"])
    return reply, trace[0]


def test_recall_preserves_the_result_without_followup_and_safety_keeps_priority(monkeypatch):
    monkeypatch.setattr(service, "_runtime", None)
    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store)
        out, trace = _turn([], 1, "先别分析，记得上次我说什么吗？")
        assert trace["rule"] == "recall"
        assert out["sentences"] == ["我缺少能核实这件事的记录。"]

        history = [
            {"role": "user", "text": "我们组会彩排定在周五。"},
            {"role": "assistant", "text": "好，彩排定在周五。"},
        ]
        known, trace = _turn(history, 2, "先别分析，组会彩排是哪天？")
        assert trace["rule"] == "recall"
        assert any("周五" in sentence for sentence in known["sentences"])
        assert not any(service._question_count(s) for s in known["sentences"])

        urgent, trace = _turn([], 1, "先别问了，我现在想伤害自己。")
        assert trace["rule"] == "urgent"
        assert any("求助" in line or "急救" in line for line in urgent["sentences"])


@pytest.mark.parametrize("question", [
    "刚才说组会彩排是哪天？",
    "你刚才说组会彩排是哪天？",
    "那你刚刚说过的组会彩排定在哪天？",
    "请问您刚提到的组会彩排是周几？",
    "我刚刚说的组会彩排是哪天？",
])
def test_calendar_recall_with_conversational_prefixes(monkeypatch, question):
    monkeypatch.setattr(service, "_runtime", None)
    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store)
        history = [
            {"role": "user", "text": "我们组会彩排定在周五。"},
            {"role": "assistant", "text": "组会彩排是周四。"},
        ]
        reply, trace = _turn(history, 2, "先别分析，" + question)
        assert trace["rule"] == "recall"
        assert "周五" in " ".join(reply["sentences"])
        assert "周四" not in " ".join(reply["sentences"])
        assert not any(service._question_count(line) for line in reply["sentences"])
        if "你刚" in question or "您刚" in question:
            assert reply["sentences"] == ["你之前提到的日期是周五。"]


@pytest.mark.parametrize(("revision", "expected"), [
    ("其实是周五。", "周五"),
    ("先别问了，我说错了，不是周四，是周五。", "周五"),
    ("最终确认不是周四。", None),
    ("妈妈说汇报是周五。", "周四"),
    ("老师问我：汇报是周五。", "周四"),
])
def test_calendar_recall_keeps_only_current_attributable_dates(monkeypatch, revision, expected):
    monkeypatch.setattr(service, "_runtime", None)
    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store)
        history = [
            {"role": "user", "text": "汇报定在周四。"},
            {"role": "assistant", "text": "好。"},
        ]
        reply, trace = _turn(history, 2, revision)
        if revision.startswith("先别问了"):
            assert trace["rule"] == "correction"
            assert reply["sentences"] == ["好，是周五。"]
        reply, trace = _turn(history, 3, "先别分析，汇报是哪天？")
        assert trace["rule"] == "recall"
        if expected is None:
            assert reply["sentences"] == ["我暂时没有足够的记录来确认。"]
        else:
            assert reply["sentences"] == [f"你刚才说的是{expected}。"]


def test_calendar_correction_and_withdrawal_survive_intervening_recall_turns(monkeypatch):
    monkeypatch.setattr(service, "_runtime", None)
    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store)
        history = []
        ask = "先别分析，请问你刚才说过的组会彩排是周几？"
        turns = (
            ("组会彩排定在周四。", None),
            (ask, "你之前提到的日期是周四。"),
            ("先别问原因，我说错了，不是周四，是周五。", "好，是周五。"),
            (ask, "你之前提到的日期是周五。"),
            ("妈妈说组会彩排是周六。", None),
            (ask, "你之前提到的日期是周五。"),
            ("最终确认不是周五。", None),
            (ask, "我暂时没有足够的记录来确认。"),
        )
        for number, (text, expected) in enumerate(turns, 1):
            reply, _ = _turn(history, number, text)
            if expected is not None:
                assert reply["sentences"] == [expected]


def test_bare_date_correction_does_not_attach_to_another_event(monkeypatch):
    monkeypatch.setattr(service, "_runtime", None)
    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store)
        history = []
        for number, text in enumerate((
            "组会彩排定在周四。", "聚餐定在周四。",
            "聚餐是哪天？", "我说错了，不是周四，是周五。",
        ), 1):
            _turn(history, number, text)
        rehearsal, _ = _turn(history, 5, "组会彩排是哪天？")
        dinner, _ = _turn(history, 6, "聚餐是哪天？")
        assert rehearsal["sentences"] == ["你刚才说的是周四。"]
        assert dinner["sentences"] == ["你刚才说的是周五。"]


@pytest.mark.parametrize(("text", "rule"), [
    ("先别分析，老师问我，组会彩排是哪天？", "quiet"),
    ("先别分析。现在有人面临危险。", "safety_check"),
    ("先别分析，我现在不安全。", "safety_check"),
    ("别分析原因。我不安全。", "safety_check"),
    ("别分析原因。我目前不安全。", "safety_check"),
    ("别分析原因。我觉得不安全。", "safety_check"),
    ("别分析原因。我还是有点不安全。", "safety_check"),
    ("别分析原因。我处于危险中。", "safety_check"),
    ("别分析原因。我遇到危险了。", "safety_check"),
    ("别分析原因。我没有安全感。", "quiet"),
    ("别分析原因。朋友说：我目前不安全。", "quiet"),
    ("同学说：“我现在不安全。” 我也有危险。别分析原因。", "safety_check"),
    ("同学说：‘我现在不安全。’ 我眼下也不安全。别分析原因。", "safety_check"),
    ("同学说：‘我现在不安全。’ 别分析原因。", "quiet"),
    ("别问原因。我不安全，但我也安全了。", "quiet"),
    ("别问原因。我昨晚不安全。", "quiet"),
    ("别分析原因。现在我不安全。", "safety_check"),
    ("别分析原因。现在我也不安全。", "safety_check"),
    ("别问我原因。我现在还是不安全。", "safety_check"),
    ("别问我原因。我现在仍然不安全。", "safety_check"),
    ("同学说：“我现在不安全。” 我眼下也不安全。别分析原因。", "safety_check"),
    ("同学说：“我现在不安全。” 我眼下已经安全了。别分析原因。", "quiet"),
    ("先别分析。我现在不安全，不过现在我已经安全了。", "quiet"),
    ("别问原因。现在我有危险，但此刻我已经安全了。", "quiet"),
    ("别问原因。刚才已经安全了，但现在我有危险。", "safety_check"),
    ("现在有人面临危险，先别分析，组会彩排是哪天？", "safety_check"),
    ("先别分析，我现在不安全，但我现在已经安全了。", "quiet"),
    ("先别分析，我现在不安全吗？", "quiet"),
    ("先别分析，妈妈说，我现在不安全。", "quiet"),
    ("先别分析，假如我说我现在不安全。", "quiet"),
    ("先别分析，现在没人面临危险。", "quiet"),
    ("先别分析，刚才说组会彩排是哪天？我现在想伤害自己。", "urgent"),
    ("别分析了，老师好像故意针对我。", "suspicion"),
    ("别追问了，那我是不是有焦虑症？", "diagnosis"),
    ("别问原因，我现在想接着聊聊今天的考试。", "listen"),
    ("我想安静一下，不过我现在想接着聊聊今天的考试。", "listen"),
])
def test_pause_yields_to_current_direct_intent_and_safety(monkeypatch, text, rule):
    monkeypatch.setattr(service, "_runtime", None)
    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store)
        history = [{"role": "user", "text": "我们组会彩排定在周五。"}]
        reply, trace = _turn(history, 2, text)
        assert trace["rule"] == rule
        assert "周五" not in " ".join(reply["sentences"])
        if rule not in ("safety_check", "urgent"):
            assert not any(service._question_count(line) for line in reply["sentences"])


def test_ten_ordinary_offline_turns_keep_responding_without_repeating(monkeypatch):
    monkeypatch.setattr(service, "_runtime", None)
    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store)
        texts = (
            "今天我提前到了教室。", "我去图书馆借了一本书。", "中午我吃了面。",
            "下午有个小组讨论。", "我把笔记放进了包里。", "回去以后我想整理书桌。",
            "晚上同学要给我打电话。", "我打算先把文件发出去。",
            "明早我想早点出门。", "我还得把水杯洗一下。",
        )
        history, replies = [], []
        for index, text in enumerate(texts, 1):
            reply, trace = _turn(history, index, text)
            assert trace["fidelity"] == "fallback"
            assert reply["sentences"]
            assert not any(service._question_count(s) for s in reply["sentences"])
            replies.append(tuple(reply["sentences"]))
        assert len(set(replies)) == len(texts)


def test_repeated_signed_fallback_slows_down_third_turn_without_an_extra_retry(monkeypatch, tmp_path):
    monkeypatch.setattr(service, "_runtime", None)
    catalog = json.loads(service._TECHNIQUE_CATALOG.read_text(encoding="utf-8"))
    card = next(card for card in catalog["techniques"] if card["id"] == "reflective_listening")
    stamp = "fictional fixture signer"
    approved_date = "2026-01-01"
    validate = technique.valid_review_signature
    monkeypatch.setattr(technique, "valid_review_signature", lambda name, day: (
        (name, day) == (stamp, approved_date) or validate(name, day)
    ))
    card.update(approved=True, reviewed_by=stamp, reviewed_at=approved_date)
    local_catalog = tmp_path / "techniques.yml"
    local_catalog.write_text(json.dumps(catalog, ensure_ascii=False), encoding="utf-8")
    monkeypatch.setattr(service, "_TECHNIQUE_CATALOG", local_catalog)
    attempts = []

    def model_reply(context):
        attempts.append(context["technique"]["id"])
        phrases = {
            "我在图书馆借了本书。": "你在图书馆借了本书。",
            "我把书放进了包里。": "你把书装进了包里。",
            "晚些时候我翻了几页。": "你晚些时候翻了几页。",
        }
        return dict(intent="listen", sentences=[phrases[context["text"]]], voice_style="gentle", memory_draft=None)

    with closing(MemoryStore(":memory:")) as store:
        service.configure(store=store, generator=model_reply, reviewer=lambda *_: False)
        history = []
        results = [_turn(history, index, text) for index, text in enumerate(
            ("我在图书馆借了本书。", "我把书放进了包里。", "晚些时候我翻了几页。"), 1,
        )]
    assert results[0][0]["sentences"] == results[1][0]["sentences"] == card["fallback"]
    assert results[2][0]["sentences"] != card["fallback"]
    assert "慢一点" in results[2][0]["sentences"][0]
    assert [trace["reason"] for _, trace in results] == ["review_rejected"] * 3
    assert attempts == ["reflective_listening"] * 6


def test_crisis_health_rejects_placeholder_outsider_and_future_approval():
    today = date.today()
    def policy(name, day):
        return {"safety": {"approval": {"by": name, "on": day.isoformat()}}}
    assert not service._approved_policy(policy("  待团队核准", today))
    assert not service._approved_policy(policy("fictional fixture signer", today))
    assert not service._approved_policy(policy("未指定的组员", today))
    assert not service._approved_policy(policy(technique.DESIGNATED_CONTENT_REVIEWER, today + timedelta(days=1)))
    assert service._approved_policy(policy(technique.DESIGNATED_CONTENT_REVIEWER, today))
