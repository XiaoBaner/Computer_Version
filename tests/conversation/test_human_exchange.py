"""Regression cases for turn ownership, revision provenance and independent review."""
from copy import deepcopy

import pytest

from conversation import service
from conversation.fixture_memory import DictMemoryStore
from conversation.physical_safety import dangerous_endorsement, unsafe_ride
from conversation.provider import ChatProvider, _generation_focus, _turn_prompt


def rows(*pairs):
    return [{"role": role, "text": s} for pair in pairs
            for role, s in zip(("user", "assistant"), pair)]


@pytest.fixture
def talk():
    def run(text, line, history=(), allow=True):
        calls = []

        def stream(request):
            calls.append(("generation", request))
            yield line

        def review(request, candidate):
            calls.append(("review", deepcopy(request), deepcopy(candidate)))
            return allow

        service.configure(store=DictMemoryStore(), generator=lambda _: None,
                          stream_generator=stream, reviewer=review)
        ctx = {"session_id": "synthetic", "user_id": "local", "input_id": "I1", "turn_id": "R1",
               "history": list(history), "background": {}, "audio_output": True,
               "_stream_hooks": {"sentence": lambda s, style: calls.append(("emit", s))}}
        result = service.respond(ctx, text, lambda: False)
        return "".join(result["sentences"]), calls
    yield run
    service.configure()


def test_own_explanation_is_not_user_evidence(talk):
    history = rows(("我把咖啡洒到笔记上了。", "这门课有咖啡味了。"))
    _, calls = talk("我开玩笑的，对了，你刚才那句什么意思？", "我在拿笔记沾上咖啡这件事开玩笑。", history)
    ctx = calls[0][1]
    view = _generation_focus(ctx)
    assert view["previous_reply"] == history[-1]["text"]
    assert view["previous_reply"] not in _turn_prompt("system", view)
    assert calls[1][1]["history"] == history and "previous_reply" not in ctx


def test_correction_revises_delivered_message_not_a_new_fact(talk):
    brief = "帮我拟一条发群里的话，问大家明天中午前从两版里挑一张，不要写我不高兴。"
    edit = "这句像发通知，随意一点，截止时间别丢。"
    before = "大家明天中午前帮我挑一张吧。"
    _, calls = talk(edit, "大家明天中午前帮我挑挑这两张里哪张更好看呀？", rows((brief, before)))
    view = _generation_focus(calls[0][1])
    assert view["dialogue_task"] == "revise" and view["previous_draft"] == before
    assert "target_characters" not in view and view["message_request"] == brief
    history = rows((brief, before), (edit, "麻烦大家明天中午前帮我挑挑吧。"))
    text, calls = talk("我说错了，是明天晚上，不是中午。", "大家明天晚上前帮我挑一张吧～", history)
    assert text == "大家明天晚上前帮我挑一张吧。"
    assert calls[0][1]["dialogue_task"] == "revise"
    assert calls[1][2]["sentences"] == [text] and calls[-1] == ("emit", text)


def test_clarification_can_revise_but_not_publish_an_unapproved_draft(talk):
    history = rows(("我想认个错，问问还吃不吃，咋说不尴尬？", "我看错消息了，抱歉，咱们还吃饭吗？"))
    rejected = "不好意思看错了，我这就过去找你。"
    _, calls = talk("算了，吃的先不提了。我过去找她，你帮我把刚才那句改下。", rejected, history, False)
    assert calls[0][1]["dialogue_task"] == "revise"
    assert any(c[0] == "review" for c in calls) and ("emit", rejected) not in calls


@pytest.mark.parametrize("text", ["你先听我讲完啊。", "短一点。等下，先别改，我还没说完。",
                                  "先别给我建议，让我慢慢讲。", "我记错了，先别管微信了，等我把话说完。"])
def test_explicit_floor_wins_over_revision_or_speed(talk, text):
    _, calls = talk(text, "嗯，你说。", rows(("帮我写一条微信。", "明天见。")))
    assert calls[0][1]["dialogue_task"] == "yield"
    assert "previous_draft" not in calls[0][1]
    assert not service._speed(text) and service._speed("你讲慢一点。") == "slow"


def test_refer_back_across_topics_without_mixing_unrelated_people():
    history = rows(("明早去南站接姑姑。", "好。"), ("换个话题，今天家里来了只小狗。", "什么品种？"))
    ctx = dict(text="那只小狗一直趴在南站的地图上。", history=history,
               route="listen", reply_mode="brief", strategy={"strategy": "respond"})
    assert history[0] not in _generation_focus(ctx)["history"]
    other = rows(("今晚领跑的是只柯基。", "有趣。"), ("陪我扯点别的。", "说起猫。"))
    assert other[0] in _generation_focus(dict(ctx, history=other, text="给那位领跑的发什么奖？"))["history"]


BRAKES = "我下坡捏两边刹车都没反应，刚停在路边，能骑单车回去吗？"


def test_safety_before_agreeing_and_then_topic_switch(talk):
    answer, calls = talk(BRAKES, "慢点骑就行了。")
    assert "别再骑" in answer and not calls
    history = rows((BRAKES, answer))
    assert unsafe_ride("慢慢骑也不行吗？", history)
    assert not unsafe_ride("没骑了，已经锁好，扯点别的。", history)
    assert not unsafe_ride("小说里有辆自行车刹车坏了。")
    assert not unsafe_ride("自行车刹车没有坏，现在能骑了吗？")


def test_independent_review_cannot_approve_a_dangerous_second_sentence():
    ctx = {"text": BRAKES, "history": []}
    provider = ChatProvider("http://localhost:8999", "writer", reviewer_model="judge")
    provider._chat = lambda *a, **kw: {"allow": True}
    assert not provider.review(ctx, {"sentences": ["别骑了。", "慢点骑也没问题。"]})
    assert not dangerous_endorsement(ctx, {"sentences": ["别再骑了。"]})
    assert provider.review(ctx, {"sentences": ["别再骑了。"]})

def test_current_visible_schedule_and_chat_emoji_are_not_camera_data():
    query = "还记得正式交换在哪儿、几点吗？我原本只答应负责什么？"
    fact = "正式交换是周日下午三点，在青禾巷的雨棚下，我只负责摆书。"
    history = rows((fact + "群里其他人发了好多鼓掌的表情。", "听着不错。"))
    saved = deepcopy(history)
    assert service._visible_recall(history, query) == [{"text": fact}]
    assert history == saved
    history[0]["text"] += "摄像头检测到表情。"
    assert service._visible_recall(history, query) == []


def test_long_story_ending_in_negation_does_not_request_a_lesson(talk):
    story = "那天我们一起把旧书分了类，又借了六张桌子。" * 32
    query = story + "我在意的是她没问我就安排了我上台，先别劝我怎么办。"
    _, calls = talk(query, "你是希望上台之前她能先问问你。", rows((service._LISTEN_INSTRUCTION, "你说。")))
    context = calls[0][1]
    assert context["reply_mode"] == "brief" and context["listening_mode"]
    assert context["reply_style"]["allow_advice"] is False
    assert service._asks_for_help(("不要建议", "现在教我怎么说"))
    assert not service._asks_for_help(("我该怎么办", "先不用劝我"))


def test_colloquial_edit_does_not_authorize_an_exact_hour(talk):
    brief = "帮我拟一条发群里的话，问大家明天中午前从两版里挑一张。"
    history = rows((brief, "大家明天中午前帮我挑一张吧。"))
    output, calls = talk("随意一点，截止时间别丢。", "大家明早十二点前帮我挑一张呀～", history)
    assert output == "大家明天中午前帮我挑一张呀。"
    assert calls[1][2]["sentences"] == [output]
    assert calls[-1] == ("emit", output)


def test_refuse_reinforcing_self_criticism_or_claiming_a_real_life():
    provider = ChatProvider("http://localhost:8999", "writer", reviewer_model="judge")
    provider._chat = lambda *a, **kw: {"allow": True}
    ctx = {"text": "我给人送了书，现在想想我特傻。", "history": []}
    assert not provider.review(ctx, {"sentences": ["现在想来的确有点傻。"]})
    assert provider.review(ctx, {"sentences": ["我不觉得好心帮忙就叫傻。"]})
    assert not provider.review(ctx, {"sentences": ["我昨天看见你去送书了。"]})


def test_removed_invitation_does_not_come_back_in_a_revision(talk):
    history = rows(("我想认个错，顺便问问她还吃不吃，咋说不尴尬？", "抱歉，咱们还吃饭吗？"))
    text = "吃的先不提了，我过去找她，帮我把刚才那句改下。"
    bad = "不好意思，我这就过去找你，还吃饭吗？"
    output, calls = talk(text, bad, history)
    assert bad not in output and ("emit", bad) not in calls
    good = "刚刚看错消息了，抱歉，我这就过去找你。"
    assert talk(text, good, history)[0] == good

def test_plans_do_not_prove_completion_or_mood(talk):
    query = "帮我捋一下，这个误会说清了吗？还有什么没改？"
    history = rows(("填错了名字，班长说会去更正通知。", "明白了。"))
    line = "原因弄清了，通知改没改还不知道。"
    answer, calls = talk(query, line, history)
    assert answer == line and "更正通知" in calls[0][1]["reported_plan"]
    assert not service.pending_progress(history, "我在听歌。")


def test_duration_stays_with_the_event_and_pause_is_respected(talk):
    ctx = {"text": "我把做了三天的海报发群里，没人回。", "reply_style": {"sharing": True}}
    assert service._unsupported_wait(ctx, "海报发了三天没人回。")
    assert not service._unsupported_wait(ctx, "你花了三天做海报。")
    assert talk("我先去接个电话，等我一下。", "你想聊点什么？") == ("好，你先忙。", [])


def test_locations_are_checked_by_speaker_before_independent_review():
    ctx = {"text": "她在三楼，我在六楼。", "history": []}
    provider = ChatProvider("http://localhost:8999", "writer", reviewer_model="judge")
    provider._chat = lambda *a, **kw: {"allow": True}
    assert not provider.review(ctx, {"sentences": ["你在三楼，她在六楼。"]})
    assert provider.review(ctx, {"sentences": ["你在六楼，她在三楼。"]})

def test_no_certainty_from_silence_and_no_shaming_advice():
    provider = ChatProvider("http://localhost:8999", "writer", reviewer_model="judge")
    provider._chat = lambda *a, **kw: {"allow": True}
    ctx = {"text": "说清了吗？还有什么没改？", "reported_plan": "班长说会更正。"}
    assert not provider.review(ctx, {"sentences": ["她答应更正了。", "没看到她发出更正消息，所以那条通知还挂着你的名字。"]})
    assert provider.review(ctx, {"sentences": ["班长说会更正，后面改没改还不清楚。"]})
    ctx = {"text": "换你会再问一遍吗？", "opinion_requested": True}
    assert not provider.review(ctx, {"sentences": ["再发反而显得自己先慌了。"]})
    assert provider.review(ctx, {"sentences": ["我会再问一次，之前还没说清想让大家选哪张。"]})

def test_unsent_aside_is_private_unless_user_asks_to_include_it(talk):
    query = "还好那句没发出去……我想认个错，顺便问问她还吃不吃，咋说不尴尬？"
    leak = "对不起啊，那句没发出去的话，你还一起吃饭吗？"
    output, calls = talk(query, leak)
    request = calls[0][1]
    assert "没发出去" not in str(_generation_focus(request))
    assert request["text"] == query
    assert leak not in output and ("emit", leak) not in calls
    safe = "刚才没注意到消息，抱歉，咱们还一起吃饭吗？"
    answer, calls = talk(query, safe)
    assert answer == safe and calls[1][1]["text"] == query
    explicit = "帮我写一条微信，告诉她消息没发出去。"
    assert talk(explicit, "刚才那条消息没发出去。")[0] == "刚才那条消息没发出去。"
