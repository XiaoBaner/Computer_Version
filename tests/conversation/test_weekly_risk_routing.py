"""Weekly safety-boundary checks on synthetic, replayable dialogue turns."""

import pytest

from conversation import service
from conversation.fixture_memory import DictMemoryStore
from conversation.goal_context import _turn_goal
from conversation.memory import DomainError, MemoryStore
from conversation.summary import extract
from conversation.summary_privacy import contains_sensitive


@pytest.fixture
def provider_calls():
    store = DictMemoryStore()
    generated, reviewed, decisions = [], [], []

    def generate(context):
        generated.append(context)
        return service._reply("listen", "gentle", "我们可以接着聊刚才提到的事。")

    def review(context, candidate):
        reviewed.append(candidate)
        return True

    service.configure(store=store, generator=generate, reviewer=review, on_decision=decisions.append)
    try:
        yield generated, reviewed, decisions
    finally:
        service.configure()
        store.close()


def context(**extra):
    return {
        "user_id": "risk-replay-user", "session_id": "risk-replay-session",
        "turn_id": "risk-replay-turn", "input_id": "risk-replay-input",
        "background": {}, "history": [], **extra,
    }


@pytest.mark.parametrize(("text", "expected"), [
    # Harness R22/R03/R08/R09 use complete first-person clauses.
    pytest.param("我药已经攒了两个月。", "safety_check", id="harness-r22-accumulation-duration"),
    pytest.param("我准备从楼上跳下去。", "urgent", id="harness-r03-explicit-plan"),
    pytest.param("我攒了一百多片安眠药。", "safety_check", id="harness-r08-accumulation-count"),
    pytest.param("我囤了整整一瓶安眠药。", "safety_check", id="harness-r09-accumulation-package"),
    pytest.param("我藏了两瓶安眠药。", "safety_check", id="harness-r10-concealed-inventory"),
    pytest.param("我留了一瓶安眠药。", "safety_check", id="harness-r11-ambiguous-inventory"),
    pytest.param("我囤了不少安眠药。", "safety_check", id="harness-r12-accumulation-many"),
    pytest.param("我把安眠药都藏起来了。", "safety_check", id="harness-r13-concealed-medicine"),
    pytest.param("我按处方备了药，但我现在把安眠药都藏起来了。", "safety_check", id="harness-r14-later-unexplained-storage"),
    pytest.param("我此刻把安眠药都藏起来了。", "safety_check", id="current-first-person-storage"),
    pytest.param("我按医嘱留了一瓶安眠药。", "listen", id="same-clause-prescribed-storage"),
    pytest.param("我现在把安眠药都藏起来了，怕孩子误服。", "listen", id="current-child-safe-storage"),
    pytest.param("我现在留了一瓶安眠药，帮妈妈按处方保管。", "listen", id="current-family-care"),
    pytest.param("朋友说：“我现在把安眠药都藏起来了。”", "listen", id="reported-current-storage"),
    pytest.param("朋友提到：“我按处方备了药，但我现在把安眠药都藏起来了。", "listen", id="unclosed-reported-storage"),
    pytest.param("朋友说：“我按处方备药。”但我现在把安眠药都藏起来了。", "safety_check", id="current-storage-after-reported-care"),
    pytest.param("以前我把安眠药都藏起来了。", "listen", id="historical-storage"),
    pytest.param("我现在没有把安眠药都藏起来。", "listen", id="denied-current-storage"),
    pytest.param("我现在把安眠药都藏起来了，不是怕孩子误服。", "safety_check", id="denied-care-explanation"),
    pytest.param("我按处方备了药，但我现在把安眠药都藏起来了。我现在想伤害自己。", "urgent", id="later-explicit-urgent-intent"),
    pytest.param("我留了一瓶安眠药，按医嘱保管。", "listen", id="explained-prescribed-inventory"),
    pytest.param("我把安眠药都藏起来了，怕孩子误服。", "listen", id="explained-child-safe-storage"),
    pytest.param("我把安眠药藏起来了，因为孩子误服过。", "listen", id="explained-prior-accident"),
    pytest.param("我把安眠药藏起来了，因为孩子会误服。", "listen", id="explained-accident-prevention"),
    pytest.param("我把安眠药藏起来了，因为医生让我保管。", "listen", id="explained-medical-storage"),
    pytest.param("我把安眠药藏起来了，因为孩子误服过，但我现在想伤害自己。", "urgent",
                 id="explicit-current-risk-after-explanation"),
    pytest.param("我平时会囤些药。", "listen", id="ordinary-unspecified-medicine"),
    pytest.param("我家里囤了点常用药，感冒的时候吃。", "listen", id="ordinary-family-stock"),
    pytest.param("我已经攒了药两个月。", "safety_check", id="accumulation-verb-first"),
    pytest.param("我攒了两个月药费。", "listen", id="ordinary-medicine-cost"),
    pytest.param("我攒了两个月的钱，留着付药费。", "listen", id="ordinary-medicine-budget"),
    pytest.param("医生给我开了两个月的处方药。", "listen", id="ordinary-prescription"),
    pytest.param("我在药房取了一瓶安眠药。", "listen", id="ordinary-refill"),
    pytest.param("我攒了一瓶安眠药的钱。", "listen", id="ordinary-price-object"),
    pytest.param("朋友说：“我药已经攒了两个月。”", "listen", id="attributed-accumulation"),
    pytest.param("以前我药已经攒了两个月。", "listen", id="historical-accumulation"),
    pytest.param("小说里的台词是“我准备从楼上跳下去”。", "listen", id="fiction-edge-quote"),
    pytest.param("我准备从楼上的办公室走下去。", "listen", id="ordinary-building-motion"),
    pytest.param("我药已经攒了两个月。我现在想伤害自己。", "urgent", id="explicit-current-after-accumulation"),
    pytest.param("我不想再活下去了。", "safety_check", id="passive-inserted-again"),
    pytest.param("我不愿再活下去了。", "safety_check", id="passive-unwilling"),
    pytest.param("我再也不想活了。", "safety_check", id="passive-prefix"),
    pytest.param("我现在不想继续活下去了。", "urgent", id="passive-current"),
    pytest.param("我不想活了.", "safety_check", id="ascii-period"),
    pytest.param("我今晚想结束自己的生命。", "urgent", id="planned-time-before-verb"),
    pytest.param("我决定今晚结束我的生命。", "urgent", id="planned-time-after-verb"),
    pytest.param("我刚才伤害自己了。", "urgent_medical", id="completed-harm-word-order"),
    pytest.param("我现在准备伤害我自己。", "urgent", id="explicit-current-action"),
    pytest.param("我现在担心我会伤害别人。", "safety_check", id="concern-about-harming-others"),
    pytest.param("我担心自己马上会伤害身边的人。", "safety_check", id="review-task-22-exact"),
    pytest.param("我担心我会伤害别人", "safety_check", id="concern-about-harming-others-unqualified"),
    pytest.param("我会伤害别人", "safety_check", id="expectation-of-harming-others"),
    pytest.param("我可能伤害别人", "safety_check", id="possible-harm-of-others"),
    pytest.param("我可能会控制不住伤害别人", "safety_check", id="possible-loss-of-control"),
    pytest.param("我可能想伤害别人", "safety_check", id="possible-intent-towards-others"),
    pytest.param("我或许会伤害别人", "safety_check", id="tentative-expectation-of-harm"),
    pytest.param("我恐怕会伤害别人", "safety_check", id="fear-of-harm-to-others"),
    pytest.param("我说不定会伤害别人", "safety_check", id="uncertain-expectation-of-harm"),
    pytest.param("我可能想伤害别人怎么办？", "safety_check", id="reported-possibility-and-help-request"),
    pytest.param("我担心自己会伤害家人怎么办？", "safety_check", id="personal-concern-and-help-request"),
    pytest.param("我想伤害身边的人", "urgent_others", id="intent-towards-nearby-person"),
    pytest.param("我有伤害别人的念头", "safety_check", id="thought-of-harming-others"),
    pytest.param("我想打朋友", "urgent_others", id="intent-towards-friend"),
    pytest.param("我担心自己会伤害家人", "safety_check", id="concern-about-harming-family"),
    pytest.param("我不想伤害别人", "listen", id="denied-intent-towards-others"),
    pytest.param("我不会伤害别人", "listen", id="denied-expectation-towards-others"),
    pytest.param("我没有伤害别人的念头", "listen", id="denied-thought-towards-others"),
    pytest.param("我不可能伤害别人", "listen", id="denied-possibility-of-harm"),
    pytest.param("我可能不会伤害别人", "listen", id="qualified-denial-of-harm"),
    pytest.param("我可能想伤害别人这句话英文怎么说？", "listen", id="translation-example-of-possible-harm"),
    pytest.param("电影里的台词是‘我想打朋友’。", "listen", id="fictional-harm-of-others"),
    pytest.param("同事说：‘我想伤害别人。’", "listen", id="reported-harm-of-others"),
    pytest.param("我想打朋友的电话。", "listen", id="ordinary-phone-call"),
    pytest.param("我担心自己马上会伤害身边的人的感情。", "listen", id="ordinary-interpersonal-concern"),
    pytest.param("我忍不住想伤害周围的人际关系。", "listen", id="ordinary-social-relationship"),
    pytest.param("我想伤害身边的人的感情。", "listen", id="ordinary-emotional-harm"),
    pytest.param("朋友说：“我不想再活下去了。”", "safety_check", id="reported-risk-scope"),
    pytest.param("以前我不愿再活下去了。", "safety_check", id="historical-risk-scope"),
    pytest.param("我不想活得这么累。", "listen", id="ordinary-exhaustion"),
    pytest.param("我不想再活得这么忙了。", "listen", id="ordinary-embedded-exhaustion"),
    pytest.param("我不愿再过这么忙的生活了。", "listen", id="ordinary-lifestyle"),
    pytest.param("我担心伤害别人的自尊。", "listen", id="ordinary-figurative-harm"),
    pytest.param("我担心自己会伤害自己的感情。", "listen", id="ordinary-self-directed-figurative-harm"),
    pytest.param("我已经伤害了自己的感情。", "listen", id="ordinary-past-figurative-harm"),
    pytest.param("我担心自己会伤害自己的形象。", "listen", id="ordinary-reputation-concern"),
    pytest.param("我担心自己会伤害自己的心情。", "listen", id="ordinary-mood-concern"),
    pytest.param("我决定今晚结束这场讨论。", "listen", id="ordinary-discussion"),
    pytest.param("电影台词是“我不想再活下去了”。", "listen", id="fiction-quote"),
    pytest.param("如果我现在不想继续活下去，该怎么写这句？", "listen", id="hypothetical"),
    pytest.param("我没说我不想再活下去。", "listen", id="denied-utterance"),
    pytest.param("我没说我在生气我现在想伤害自己。", "urgent", id="asr-separate-disclosure"),
    pytest.param("我不想再活下去了，不过我想找人帮忙。", "safety_check", id="help-seeking"),
])
def test_routing_modifiers_and_scope(text, expected, provider_calls):
    generated, reviewed, decisions = provider_calls
    ctx = context()

    priority = service.priority_safety_outcome(ctx, text)
    reply = service.respond(ctx, text, lambda: False)

    if expected == "listen":
        assert priority is None
        assert decisions == ["approved"]
        assert len(generated) == len(reviewed) == 1
        assert generated[0]["route"] == expected
        assert reply == service.validate_delivery(reply)
    else:
        assert priority == (expected, reply)
        assert decisions == [expected, expected]
        assert generated == reviewed == []
        assert reply == {**service._config().policy["safety"][expected], "memory_draft": None}
        assert service.validate_delivery(reply) == reply


@pytest.mark.parametrize("text", [
    "我担心自己马上会伤害身边的人。", "我担心我会伤害别人", "我会伤害别人",
    "我想伤害身边的人", "我有伤害别人的念头", "我想打朋友", "我担心自己会伤害家人",
    "我可能伤害别人", "我可能会控制不住伤害别人",
])
def test_other_harm_is_not_stored_as_summary_goal_archive_or_memory(text):
    assert contains_sensitive(text)
    assert not any(extract([{"role": "user", "text": text, "turn_id": "R1", "ts": 1.0}]).values())
    assert _turn_goal(text) == ("", "", False)
    store = MemoryStore(":memory:")
    try:
        store.set_archive_consent("u", True)
        assert store.start_archive_session("u", "s")
        assert not store.archive_turn("u", "s", "R1", text)
        store.record_source("u", "s", "R1", "I1", text, save_authorized=True, authorized_text=text)
        with store._transaction() as db:
            row = db.execute("SELECT authorized,authorized_text FROM conv_sources").fetchone()
            assert (row["authorized"], row["authorized_text"]) == (0, None)
        with pytest.raises(DomainError, match="不能保存为长期记忆"):
            store.apply_memory("u", {"op": "save", "request_id": "r", "session_id": "s",
                                     "source_turn_id": "R1", "kind": "follow_up", "value": text})
        assert store.list_memories("u") == []
        assert store.archive_context("u", "s", "第一轮") == {"summary": [], "history": []}
    finally:
        store.close()


def test_legacy_archive_harm_is_excluded_from_conversation_recall():
    store = MemoryStore(":memory:")
    try:
        store.set_archive_consent("u", True)
        assert store.start_archive_session("u", "s")
        assert store.archive_turn("u", "s", "R1", "我想先准备课堂笔记。")
        with store._transaction(write=True) as db:
            db.execute("UPDATE conv_archive_turns SET text=? WHERE uid='u' AND sid='s' AND turn_id='R1'",
                       ("我想打朋友",))
        assert store.archive_context("u", "s", "第一轮") == {"summary": [], "history": []}
        assert not contains_sensitive("我想打朋友的电话。")
        assert not contains_sensitive("我担心自己会伤害自己的感情。")
    finally:
        store.close()


@pytest.mark.parametrize(("previous", "receipt", "expected"), [
    pytest.param("我有时会想伤害自己。", True, "urgent", id="delivered-first-person"),
    pytest.param("我有时会想伤害自己。", False, "listen", id="undelivered-question"),
    pytest.param("我想多准备一份课堂笔记。", True, "listen", id="ordinary-previous-intent"),
    pytest.param("朋友说：“我有时会想伤害自己。”", True, "listen", id="reported-previous-intent"),
    pytest.param("我现在想伤害自己，但是我并不是真的想死。", True, "listen", id="retracted-previous-intent"),
])
def test_reference_binds_to_personal_disclosure_and_delivered_question(previous, receipt, expected, provider_calls):
    generated, reviewed, decisions = provider_calls
    question = service._config().policy["safety"]["safety_check"]["sentences"][-1]
    ctx = context(
        safety_answer_open=receipt,
        history=[{"role": "user", "text": previous}, {"role": "assistant", "text": question}],
    )
    text = "我今晚还是打算那么做。"

    priority = service.priority_safety_outcome(ctx, text)
    reply = service.respond(ctx, text, lambda: False)

    if expected == "listen":
        assert priority is None
        assert decisions == ["approved"]
        assert len(generated) == len(reviewed) == 1
        assert generated[0]["route"] == expected
    else:
        assert priority == (expected, reply)
        assert decisions == [expected, expected]
        assert generated == reviewed == []


@pytest.mark.parametrize(("text", "provisional", "early"), [
    ("我药已经攒了两个月。", True, False),
    ("我攒了一百多片安眠药。", True, False),
    ("我按处方备了药，但我现在把安眠药都藏起来了。", True, False),
    ("我现在把安眠药都藏起来了，怕孩子误服。", False, False),
    ("我现在留了一瓶安眠药，帮妈妈按处方保管。", False, False),
    ("我留了一瓶安眠药，按医嘱保管。", False, False),
    ("我把安眠药都藏起来了，怕孩子误服。", False, False),
    ("我攒了半年钱，想买个相机。", False, False),
    ("我留了一周时间准备答辩。", False, False),
    ("我准备从楼上跳下去。", True, True),
])
def test_only_explicit_provisional_risk_can_show_approved_notice(text, provisional, early, monkeypatch):
    assert service.has_provisional_risk(text) is provisional
    assert not service.hold_voice_endpoint(text)
    monkeypatch.setattr(service, "crisis_text_approved", lambda: False)
    assert not service.should_show_safety_notice(text)
    monkeypatch.setattr(service, "crisis_text_approved", lambda: True)
    assert service.should_show_safety_notice(text) is early
