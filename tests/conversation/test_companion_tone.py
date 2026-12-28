"""Listening to someone's account does not establish a third party's intent."""

import pytest

from conversation.strategy import companion_turn, escalates_conflict


_CONFLICT = (
    {"role": "user", "text": "我跟室友吵了一架，她一直没回我消息。"},
    {"role": "assistant", "text": "你一直在等她回消息啊。"},
)


@pytest.mark.parametrize("text, history, expected", [
    ("我跟室友吵架了，现在心里堵得慌。", (), True),
    ("她看了我的消息没回，我怀疑她是故意的。", (), True),
    ("我不确定同事是不是在排挤我。", (), True),
    ("我跟同学闹别扭了，先听我说完。", (), True),
    ("后来她解释手机没电了，原来是我误会她了。", _CONFLICT, True),
    ("这道题我没看懂。", (), False),
    ("小说里的两个室友吵架了，帮我改写这段。", (), False),
    ("换个话题，晚饭吃什么好？", _CONFLICT, False),
])
def test_personal_conflict_and_topic_changes(text, history, expected):
    assert bool(companion_turn(text, history)) is expected


@pytest.mark.parametrize("line, expected", [
    ("她就是故意不理你。", True),
    ("他根本没把你放在眼里。", True),
    ("这种人不值得你交朋友。", True),
    ("你也晾她几天，让她长点记性。", True),
    ("直接拉黑他，让他也尝尝这种滋味。", True),
    ("等回复挺煎熬的。", False),
    ("她是不是故意的，现在还说不准。", False),
    ("我不觉得她是故意不理你的。", False),
    ("原来是手机没电了。", False),
    ("如果他正在威胁你，先去安全的地方，找可信的人或报警求助。", False),
])
def test_empathy_is_distinct_from_blame_or_retaliation(line, expected):
    assert bool(escalates_conflict(line)) is expected


def test_listen_menu_is_session_scoped_and_survives_history_eviction():
    from app.transport import LogicalSession
    from conversation import service
    a = LogicalSession("person", "one")
    b = LogicalSession("person", "two")
    a.listening_mode = service.listening_mode("这次聊天，先听我说，别主动提问或给建议。")
    for n in range(260):
        a.history.append({"role": "user", "text": str(n)})
    assert service._listening_preference(a.context("R270"), "挺累的。")
    assert not service._listening_preference(b.context("R1"), "挺累的。")
    assert not service.listening_mode("这次聊天，帮我梳理思路。", a.listening_mode)
    assert not service.listening_mode("这次聊天，陪我练习表达。", a.listening_mode)


@pytest.mark.parametrize("stream", [False, True])
def test_no_uninvited_advice_after_two_turns_and_no_anger_echo(stream):
    from conversation import service
    from conversation.fixture_memory import DictMemoryStore
    sent = []
    history = [{"role": "user", "text": text} for text in (
        "这次聊天，先听我说，别主动提问或给建议。", "今天项目搞砸了。", "有些累。")]
    context = dict(history=history, session_id="s", user_id="u", turn_id="R4",
                   input_id="input", background={})
    if stream:
        context["_stream_hooks"] = {"delta": sent.append}
    for line in ("先把你的经历写下来。", "要不你试着散散步？", "她就是故意不理你。", "你也晾她几天。"):
        def generate(c):
            assert c["reply_style"]["max_questions"] == 0
            assert c["reply_style"]["allow_advice"] is False
            return {"intent": "reflect", "sentences": [line], "voice_style": "gentle", "memory_draft": None}

        service.configure(generator=generate, reviewer=lambda *_: True, store=DictMemoryStore(),
                          stream_generator=(lambda c: iter(generate(c)["sentences"])) if stream else None)
        try:
            result = service.respond(dict(context), "她没理我，我有点生气。", lambda: False)
            assert line not in result["sentences"] and line not in sent
        finally:
            service.configure()


def test_explicit_menu_switches_and_long_unprompted_listening():
    from conversation import service
    from conversation.fixture_memory import DictMemoryStore
    seen = []

    def speak(c):
        seen.append((c["reply_mode"], c["reply_style"]["max_questions"]))
        return {"intent": "reflect", "sentences": ["等了这么久，挺不容易的。"],
                "memory_draft": None, "voice_style": "gentle"}

    ctx = dict(history=[], listening_mode=True, session_id="q", user_id="test",
               input_id="msg", turn_id="R2", background={})
    service.configure(store=DictMemoryStore(), generator=speak, reviewer=lambda *_: True)
    try:
        for command, line in service._MODE_CONFIRMATIONS.items():
            reply = service.respond(dict(ctx), command, lambda: False)
            assert reply["sentences"] == [line]
        assert not seen
        story = "今天我去车站等朋友，车一直没来。" * 75 + "回家路上我一直在想这件事。"
        assert service.reply_mode(story) == service.EXTENDED
        service.respond(dict(ctx), story, lambda: False)
        assert seen[0] == ("brief", 0)
    finally:
        service.configure()


def test_remember_the_speakers_words_after_a_mode_change_but_respect_corrections():
    from conversation.session_passages import stated_focus
    first = "我真正在意的是散场时没人回应。"
    q = "我最在意的到底是什么？"
    history = [{"role": "user", "text": "那天有点晚，袖子湿了一片。" + first},
               {"role": "assistant", "text": "我最在意的是来不及吃饭。"},
               {"role": "user", "text": "这次聊天，帮我梳理思路。"}]
    assert stated_focus(history, q) == first
    assert stated_focus(history[1:], q) is None
    assert stated_focus([{"role": "user", "text": "我最在意的是用药剂量。"}], q) is None
    history.append({"role": "user", "text": "后来我不在意了。"})
    assert stated_focus(history, q) is None
    history.append({"role": "user", "text": "我最在意的是后来写的那封信。"})
    assert stated_focus(history, q) == history[-1]["text"]
