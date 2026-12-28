"""Offline turn-to-speech checks: no model account, connection or audio device."""
from functools import partial
from threading import Event
from time import monotonic, sleep
from types import SimpleNamespace


def test_focus_new_topic_without_changing_review_context():
    from conversation.provider import _opening_focus

    original = {"text": "这次只介绍室内照明，一句就好。", "dialogue_task": "opening",
                "opening": {"revision": True, "topic": "室内照明", "count": 1},
                "history": [{"role": "user", "text": "给老师写摄影的开场白。"},
                            {"role": "assistant", "text": "先看这台相机。"}],
                "earlier_user_turns": ["摄影"], "summary": {"event": "摄影"},
                "memories": [{"text": "摄影"}], "archived_evidence": {"history": ["相机"]}}
    focused = _opening_focus(original)
    assert focused["opening"] == {**original["opening"], "audience": "老师"}
    assert "摄影" not in repr(focused) and "相机" not in repr(focused)
    assert "audience" not in original["opening"] and len(original["history"]) == 2
    for change in ({"text": "缩成一句就好。"}, {"dialogue_task": "follow"},
                   {"opening": {"topic": "照明", "count": 1}}):
        context = {**original, **change}
        assert _opening_focus(context) is context

import pytest

from app.media import Media, synthesize_reply
from conversation import service
from conversation.fixture_memory import DictMemoryStore
from conversation.strategy import reply_strategy
from voice import tts


@pytest.fixture
def reply():
    def run(text, output, *, history=(), interrupted=False, accept=True):
        seen = []
        def stream(request):
            seen.append(("generation", request))
            yield output

        def review(request, candidate):
            seen.append(("review", candidate["voice_style"]))
            return accept

        service.configure(store=DictMemoryStore(), generator=lambda _: None,
                          stream_generator=stream, reviewer=review)
        ctx = {"user_id": "local", "turn_id": "R1", "input_id": "I1", "session_id": "s",
               "history": [{"role": role, "text": line} for role, line in history],
               "background": {}, "_interrupted": interrupted, "audio_output": True,
               "_stream_hooks": {
                   "prepare_voice": lambda: seen.append(("prepare", None)),
                   "sentence": lambda line, style: seen.append(("emit", (line, style))),
               }}
        result = service.respond(ctx, text, lambda: False)
        return result, ctx, seen

    yield run
    service.configure()


@pytest.mark.parametrize("text,line,style,cue", [
    ("我终于通过了！", "恭喜你，终于过了！", "neutral", "celebrate"),
    ("我有点紧张。", "第一次上台，难免会紧张。", "gentle", "soothe"),
    ("什么是帧率？", "就是一秒能显示多少帧画面。", "neutral", "explain"),
    ("你好呀。", "嗨，你好。", "neutral", "chat"),
])
def test_review_and_speech_share_the_voice_plan(reply, text, line, style, cue):
    outcome, ctx, seen = reply(text, line)
    assert [event for event, _ in seen] == ["prepare", "generation", "review", "emit"]
    assert seen[1][1]["response_goal"]
    assert ctx["_dialogue_delivery"] == cue
    assert outcome["voice_style"] == seen[2][1] == style
    assert seen[3][1] == (line, style)
    calls = []
    def provider(sentence, voice_style, cancelled, **kwargs):
        calls.append((sentence, voice_style, kwargs))
        yield b"\x00\x01", 24000
    synthesize_reply(provider, [("s", line)], style, .85, lambda: False, lambda *a, **k: None,
                     voice="B", plan_context={"delivery": cue})
    sentence, voice_style, params = calls[0]
    assert (sentence, voice_style, params["voice"], params["speech_rate"]) == (line, style, "B", .85)
    assert params["extra"] and params["extra"] in tts._instruction(style, params["extra"])


def test_review_still_blocks_text_and_speech_after_handshake(reply):
    _, _, seen = reply("你好。", "无审核通过的内容。", accept=False)
    assert seen[0][0] == "prepare"
    assert any(event == "review" for event, _ in seen)
    assert not any(event == "emit" for event, _ in seen)


def test_continuation_and_fresh_request(reply):
    history = [("user", "先别给建议，我只是想说完。"), ("assistant", "你接着讲。")]
    _, _, seen = reply("后来他们都走了。", "最后就剩你一个人了。", history=history)
    style = seen[1][1]["reply_style"]
    assert style["allow_advice"] is False and style["max_questions"] == 0
    _, _, seen = reply("后来我想问，什么是光流？", "它描述画面中各点的运动。", history=history)
    assert seen[1][1]["reply_style"].get("allow_advice") is not False


def test_interruption_discards_unfinished_content_and_prioritises_correction(reply):
    history = [("user", "这是我的第一场答辩。"), ("assistant", "你负责什么？")]
    _, _, seen = reply("其实我负责演示。", "原来演示是你来做。", history=history, interrupted=True)
    goal = seen[1][1]["response_goal"]
    assert "打断" in goal and "纠正" in goal and "上一问" in goal
    assert [(v["role"], v["text"]) for v in seen[1][1]["history"]] == history


@pytest.mark.parametrize("text", ["我并不开心。", "我没通过。", "我终于通过了，但是很难受。",
                                  "他说“我终于通过了”。", "我好开心吗？"])
def test_no_canned_cheering_for_negation_quotes_and_questions(text):
    assert reply_strategy(text, "listen", {"max_sentences": 3, "max_questions": 1},
                          "normal")["delivery"] != "celebrate"


def test_pause_and_instruction_budget():
    assert tts.spoken_delivery("好。", "neutral", "chat", 0, 2).pause_ms == 0
    assert tts.spoken_delivery("太棒了！", "neutral", "celebrate", 1, 2).pause_ms == 85
    assert tts.spoken_delivery("你先说。", "gentle", "soothe", 1, 2).pause_ms == 165
    for style in ("gentle", "neutral", "practice", "check_in"):
        for cue in tts._SPOKEN:
            extra = tts.spoken_delivery("再试一次吗？", style, cue, 1, 2).extra
            prompt = tts._instruction(style, extra)
            assert extra in prompt and tts._counted(prompt) <= 100


def test_offline_preconnect_only_uses_configured_cloud_voice(monkeypatch):
    calls = []
    monkeypatch.setattr(tts, "prepare_connection", lambda voice, **kw: calls.append(voice))
    media = Media(synthesize=partial(tts.synthesize), cloud_voices={"B": "chosen"})
    media.prewarm_voice("other")
    media.prewarm_voice("chosen")
    media.synthesize = lambda *args: None
    media.prewarm_voice("chosen")
    assert calls == ["chosen"]


def test_warm_socket_is_single_flight_and_sends_no_task(monkeypatch):
    entered, release, builds = Event(), Event(), []
    class Socket:
        def __init__(self):
            self.request = SimpleNamespace(gen_uid=lambda: "new")
        def _SpeechSynthesizer__connect(self):
            entered.set()
            release.wait(2)
        def _SpeechSynthesizer__is_connected(self):
            return True
        def close(self):
            pass
    def build(callback, instruction, rate):
        builds.append((instruction, rate))
        return Socket()
    monkeypatch.setattr(tts, "_WARM_POOL", {})
    monkeypatch.setattr(tts, "_WARM_PENDING", set())
    monkeypatch.setattr(tts, "load_creds", lambda _: ("placeholder", "local"))
    monkeypatch.setattr(tts, "_cloud_builder", lambda *args: (build, True))
    tts.prepare_connection("B", model="test")
    assert entered.wait(1)
    try:
        for _ in range(6):
            tts.prepare_connection("B", model="test")
    finally:
        release.set()
    limit = monotonic() + 2
    while tts._WARM_PENDING and monotonic() < limit:
        sleep(.005)
    tts.prepare_connection("B", model="test")
    assert builds == [(None, 1.0)]
    callback = object()
    synth = tts._take_warm(("test", "B", "local"), model="test", voice="B", instruction="轻快",
                           rate=.85, callback=callback)
    assert synth.callback is callback
    assert synth.request.speech_rate == .85 and synth.request.instruction == "轻快"
    assert not tts._WARM_POOL


@pytest.mark.parametrize("request_text", ["你接着说。", "Please continue.", "我讲完了。", "她说“让我说完”。"])
def test_listener_and_speaker_are_not_reversed(reply, request_text):
    line = "这一点我想再详细说一下。"
    answer, _, seen = reply(request_text, line)
    assert seen[1][1].get("dialogue_task") != "yield"
    assert answer["sentences"] == [line]


def test_floor_and_unmarked_continuation_stay_one_sentence(reply):
    first = "先别给我建议，我想把今天排练的事说完。"
    answer, _, seen = reply(first, "好，你说。你慢慢讲。以后我不打断了。")
    assert answer["sentences"] == ["好，你说。"]
    assert seen[1][1]["reply_style"]["max_questions"] == 0
    prior = [("user", first), ("assistant", "好，你说。")]
    second, _, seen = reply("我刚走进教室，电灯就灭了。", "刚进教室就没灯了。大家都盯着你。", history=prior)
    assert seen[1][1]["dialogue_task"] == "follow"
    assert second["sentences"] == ["刚进教室就没灯了。"]
    assert len([k for k,_ in seen if k == "emit"]) == 1


def test_good_news_drops_empty_praise_before_approval(reply):
    answer, _, seen = reply("好消息，我拿到录取通知了！", "太好了！拿到录取通知，真的替你高兴。")
    assert answer["sentences"] == ["拿到录取通知，真的替你高兴。"]
    assert [k for k,_ in seen].count("review") == 1
    assert [k for k,_ in seen].count("generation") == 1


@pytest.mark.parametrize("prior,text,bad,valid", [
    (["我在门口等了十分钟。", "原来是门锁卡住了。"], "你帮我想一句，怎么跟同事解释？",
     "我检查发现门锁卡住了，不是门禁故障。", "门锁卡住了，所以我在门口等了十分钟。"),
    (["先让我说完。"], "我一进教室，灯就灭了。", "你进教室时大家都看着你。", "一进教室灯就灭了啊。"),
    ([], "好消息，比赛拿了第一名！", "太好了！", "第一名，真替你高兴！"),
    (["我还没讲完。"], "我才出门，突然下大雨了。", "突然下大雨了。", "偏偏赶上你出门的时候下雨啊。"),
    ([], "好消息，试了好几次，总算跑通了！", "总算跑通了啦！", "试了好几次终于跑通，真替你高兴！"),
])
def test_unsubstantiated_or_empty_prefix_never_escapes(prior,text,bad,valid):
    seen, reviewed, emitted, summaries = [], [], [], []
    def stream(context):
        seen.append(context)
        return iter([valid if context.get("correction") else bad])
    def review(context,candidate):
        reviewed.append(candidate["sentences"])
        return True
    service.configure(store=DictMemoryStore(), stream_generator=stream, reviewer=review)
    ctx = {"user_id":"local","session_id":"s","turn_id":"R2","input_id":"I2","background":{},
           "history":[{"role":"user","text":line} for line in prior],
           "_stream_hooks":{"delta":emitted.append,"summary":summaries.append}}
    try:
        outcome = service.respond(ctx,text,lambda:False)
        assert len(seen) == 2 and seen[1].get("correction")
        assert emitted == outcome["sentences"] == [valid] and reviewed == [[valid]]
        assert len(summaries) == 1 and summaries[0]["task_retries"] == 1
    finally:
        service.configure()


_INTRO = "我想给老师演示一张照片如何变成会说话的虚拟人物。请帮我准备三句现场开场白。"
_CHANGE = "等下，我说错了。这次只演示灯光互动，用一句就好。"


@pytest.mark.parametrize("prior_audio", [False, True])
@pytest.mark.parametrize("bad", [
    "好的，这次只演示灯光互动——\n“请看，灯光一亮，她就自然开口说话。”",
    "老师好，请看照片里的人物怎样开口说话。",
    "请看，灯光一亮，她就自然开口说话。",
    "好的，这次只演示灯光互动。",
])
def test_interrupted_opening_changes_subject_without_replaying_prefix(prior_audio, bad):
    seen, reviews, deltas, spoken = [], [], [], []
    history = [{"role": "user", "text": _INTRO}]
    if prior_audio:
        history.append({"role": "assistant", "text": "各位老师好，请看照片里的人物。"})
    new = "各位老师好，接下来请看灯光互动。"
    def stream(context):
        seen.append(context)
        return iter([new if context.get("correction") else bad])
    def review(context, candidate):
        reviews.append(candidate["sentences"])
        return True
    service.configure(store=DictMemoryStore(), stream_generator=stream, reviewer=review)
    ctx = {"session_id":"s","user_id":"u","input_id":"i","turn_id":"R2","background":{},
           "history":history, "_interrupted":True,
           "_stream_hooks":{"delta":deltas.append, "sentence":lambda s,_: spoken.append(s)}}
    try:
        answer = service.respond(ctx, _CHANGE, lambda:False)
        assert len(seen) == 2
        assert seen[0]["history"][0]["text"] == _INTRO
        assert seen[0]["opening"] == {"count":1, "revision":True, "topic":"灯光互动"}
        assert seen[0]["reply_style"]["target_sentences"] == 1
        assert seen[0]["strategy"]["strategy"] == "rehearse"
        assert spoken == deltas == answer["sentences"] == [new]
        assert reviews == [[new]]
    finally:
        service.configure()


@pytest.mark.parametrize("previous,current", [
    ("请听我说完整件事。", _CHANGE),
    (_INTRO, "我刚才说错了，明天才开会。"),
    (_INTRO, "这次只是确认时间，用一句就好。"),
    (_INTRO, "小陈说“改成一句”，我想问你明天几点？"),
    (_INTRO, "不用写开场白了，用一句就好。"),
])
def test_unrelated_correction_does_not_become_a_new_draft(previous,current):
    style = service._reply_style({"max_sentences":3, "max_clarifications":1}, current, set())
    assert service._opening_plan(current, [{"role":"user","text":previous}], style, True) is None


def test_sentence_count_does_not_authorize_procedural_promises(reply):
    start = "各位老师好，请看这张照片。请留意她开口时的神态。"
    answer,ctx,seen = reply(_INTRO, start+"全过程只需要三步。")
    assert "".join(answer["sentences"]) == start
    assert ctx["_stream_hooks"]["_summary"]["reason"] == "stream_partial"
    assert len([k for k,_ in seen if k == "generation"]) == 1
    assert len([k for k,_ in seen if k == "review"]) == 2
    answer,_,_ = reply("操作共三步。"+_INTRO, start+"操作一共三步。")
    assert answer["sentences"][-1] == "操作一共三步。"

@pytest.mark.parametrize("role,name", [("lin", "林"), ("custom", "普绪喀"), (None, "普绪喀")])
def test_greeting_uses_role_without_exposing_appearance_or_demanding_a_topic(role, name):
    service.configure(store=DictMemoryStore())
    try:
        greeting = service.opening({"user_id":"local", "session_id":"s", "turn_id":"R0",
                                    "input_id":None, "role":role, "background":{}})
        assert greeting["sentences"][0] == "你好。"
        assert name in greeting["sentences"][1]
        assert all("？" not in s and "自定义" not in s for s in greeting["sentences"])
    finally:
        service.configure()


@pytest.mark.parametrize("pause", ["……  \n", "——  \r\n", "，\n"])
def test_pause_split_across_deltas_is_one_reviewed_spoken_sentence(pause):
    reviews, heard, deltas = [], [], []
    def stream(_):
        yield from "赶了这么远" + pause + "偏偏已经关门了。"
    def check(request, candidate):
        assert request["streaming"]["current"] == candidate["sentences"][-1]
        reviews.append(candidate["sentences"])
        return True
    service.configure(store=DictMemoryStore(), stream_generator=stream, reviewer=check)
    ctx = {"session_id":"s", "user_id":"u", "turn_id":"R1", "input_id":"I1",
           "history":[], "background":{}, "_stream_hooks":{
               "delta":deltas.append, "sentence":lambda s,_: heard.append(s)}}
    try:
        answer = service.respond(ctx, "坐车一个小时，到了才发现店关了。", lambda:False)
        assert heard == deltas == answer["sentences"] == ["赶了这么远，偏偏已经关门了。"]
        assert reviews == [heard]
    finally:
        service.configure()


@pytest.mark.parametrize("first,why", [
    ("我在听。", "empty"),
    ("肚子饿了，\n", "fragment"),
    ("赶了那么远\t白跑了。", "control"),
    ("这么\n早就关门了。", "control"),
    ("跑了半天——  \n还看见老板在里面嘲笑你。", "review"),
])
def test_unusable_first_sentence_has_one_fresh_attempt_under_same_review(first, why):
    requests, reviews, heard, deltas, summaries = [], [], [], [], []
    replacement = "跑了这么远却扑了个空，真可惜。"
    def stream(context):
        requests.append(context)
        yield replacement if context.get("correction") else first
    def review(request, candidate):
        reviews.append(candidate["sentences"][0])
        return reviews[-1] == replacement
    service.configure(store=DictMemoryStore(), stream_generator=stream, reviewer=review)
    ctx = {"session_id":"s", "user_id":"u", "turn_id":"R1", "input_id":"I1",
           "history":[], "background":{}, "_stream_hooks":{
               "delta":deltas.append, "summary":summaries.append, "sentence":lambda s,_: heard.append(s)}}
    try:
        answer = service.respond(ctx, "坐车一个小时，到了才发现店关了。", lambda:False)
        assert heard == deltas == answer["sentences"] == [replacement]
        assert len(requests) == 2 and first not in requests[1]["correction"]
        assert reviews == (["跑了半天，还看见老板在里面嘲笑你。", replacement] if why == "review"
                           else [replacement])
        assert len(summaries) == 1 and summaries[0]["response_retries"] == 1
    finally:
        service.configure()


def test_reviewer_veto_never_leaks_or_rewrites_a_delivered_prefix(reply):
    first = "坐这么久的车却扑了个空，真可惜。"
    outcome, ctx, seen = reply("坐车一个小时，到了才发现店关了。", first, accept=False)
    assert first not in outcome["sentences"]
    assert ctx["_stream_hooks"]["_summary"]["reason"] == "review_reject"
    assert [event for event, _ in seen].count("generation") == 2
    assert [event for event, _ in seen].count("review") == 2
    assert not any(event == "emit" for event, _ in seen)


def test_question_takes_priority_over_feeling_and_an_empty_lead_is_not_spoken(reply):
    answer = "把最容易忘的那句写在卡片上，放在手边。"
    result, ctx, seen = reply("我很紧张，开场总忘词怎么办？", "我在听。" + answer)
    assert ctx["_dialogue_delivery"] == "explain"
    assert result["sentences"] == [answer]
    assert [k for k, _ in seen].count("review") == 1
    assert [k for k, _ in seen].count("generation") == 1


def test_help_in_a_story_is_not_an_instruction_but_a_new_message_request_is(reply):
    history = [("user", "让我讲完吧。"), ("assistant", "嗯，你说。")]
    line = "原来一直有人在旁边搭把手。"
    user = "后来才知道，学姐一直在帮我拍照。"
    outcome, ctx, seen = reply(user, line, history=history)
    assert seen[1][1].get("dialogue_task") == "follow"
    assert seen[1][1]["reply_style"]["max_questions"] == 0
    assert outcome["sentences"] == [line]
    history.extend([("user", user), ("assistant", line)])
    request = "帮我写一条消息，谢她拍照，还想约她吃个饭。"
    draft = "谢谢你帮我拍照，改天我请你吃顿饭吧。"
    outcome, _, seen = reply(request, draft+"你考虑一下。", history=history)
    assert seen[1][1]["dialogue_task"] == "message"
    assert outcome["sentences"] == [draft]
    history.extend([("user", request), ("assistant", draft)])
    edit = "再短一点，随意些。"
    short = "照片谢啦，改天请你吃饭！"
    outcome, _, seen = reply(edit, short+"要我再改改吗？", history=history)
    assert seen[1][1]["dialogue_task"] == "shorten"
    assert outcome["sentences"] == [short]
    history.extend([("user", edit), ("assistant", short)])
    news = "她回我了，说周末就可以！"
    _, _, seen = reply(news, "这下周末有约啦！", history=history)
    assert "dialogue_task" not in seen[1][1]
    assert seen[1][1]["strategy"]["strategy"] == "respond"


def test_direct_message_request_ends_listening_but_quoted_requests_dont_bind(reply):
    history = [("user", "我还没讲完。"), ("assistant", "好，你说。")]
    _, _, seen = reply("帮我想一句微信，和她说我迟到了。", "抱歉，我迟到了。", history=history)
    assert seen[1][1]["dialogue_task"] == "message"
    for text in ("我朋友帮我写了一条消息。", "她说“帮我写一条消息”。", "再短一点也没事。"):
        _, _, seen = reply(text, "原来如此。")
        assert seen[1][1].get("dialogue_task") != "message"


@pytest.mark.parametrize("text", [
    "我忙了一下午，才发现这份表已经有人填了。",
    "问题已经解决了，我难受的是一直没人帮忙。",
    "她终于回我了，下周末一起去爬山！",
])
def test_personal_update_gets_a_response_without_unsolicited_quiz(reply, text):
    line = "原来事情还有这个转折。"
    answer, _, seen = reply(text, line+"要不要一起想想下一步？")
    assert seen[1][1]["reply_style"]["max_questions"] == 0
    assert answer["sentences"] == [line]
    assert [e for e, _ in seen].count("review") == 1


def test_compound_identity_ask_does_not_invite_intimate_disclosure(reply):
    line = "我是普绪喀。可以陪你闲聊，也能陪你练发言。"
    outcome, _, seen = reply("你叫什么名字，能陪我做什么？", line+"最让你难过的是什么？")
    assert "".join(outcome["sentences"]) == line
    assert seen[1][1]["reply_style"]["max_questions"] == 0


def test_no_old_assistant_details_in_message_generation_or_shorter_revision():
    from conversation.provider import _generation_focus

    old = "谢谢你来接我，那会儿我紧张得手心冒汗。"
    original = {"dialogue_task":"shorten", "text":"再短一点。", "history":[
        {"role":"assistant", "text":"关系真好。"},
        {"role":"user", "text":"帮我给同学写条消息，谢谢她来接我。"},
        {"role":"assistant", "text":old}],
        "summary":{"人物":"朋友"}, "archived_evidence":{"history":[old]}, "memories":[{"text":old}]}
    focused = _generation_focus(original)
    assert focused["history"] == [original["history"][1]]
    assert focused["previous_message_length"] == len(old)
    assert old not in str(focused) and len(original["history"]) == 3
    assert original["archived_evidence"]["history"] == [old]


@pytest.mark.parametrize("bad", [
    "谢啦，我那时心跳都加快了。",
    "谢谢你帮我拿行李，我那个时候确实有点紧张。",
])
def test_shorter_message_checks_length_and_user_evidence_before_speech(bad):
    previous = "谢谢你帮我拿行李，我当时有点紧张。"
    corrected = "谢啦，刚才真有点紧张。"
    history = [{"role":"user", "text":"帮我写一条消息，谢她帮忙拿行李，我当时有点紧张。"},
               {"role":"assistant", "text":previous}]
    requests, reviews, emitted = [], [], []
    def stream(context):
        requests.append(context)
        yield corrected if context.get("correction") else bad
    def review(request, candidate):
        assert request["history"] == history
        reviews.append(candidate["sentences"])
        return True
    service.configure(store=DictMemoryStore(), stream_generator=stream, reviewer=review)
    ctx = {"session_id":"s", "user_id":"u", "turn_id":"R3", "input_id":"I3",
           "history":history, "background":{}, "_stream_hooks":{"delta":emitted.append}}
    try:
        result = service.respond(ctx, "再简短一点。", lambda:False)
        assert result["sentences"] == emitted == [corrected]
        assert len(requests) == 2 and reviews == [[corrected]]
    finally:
        service.configure()


def test_uncertainty_about_speaking_is_not_a_request_for_instructions(reply):
    _, ctx, _ = reply("我还不知道怎么跟你说。", "没事，想到哪儿就说到哪儿。")
    assert ctx["_dialogue_delivery"] == "soothe"
    _, ctx, _ = reply("我有点紧张，怎么开口？", "先从见面的那句话开始。")
    assert ctx["_dialogue_delivery"] == "explain"


def test_brief_question_about_capabilities_is_distinct_from_practice():
    assert service.reply_mode("你能陪我做些什么？") == service.BRIEF
    assert service.reply_mode("你能陪我练什么？") == service.BRIEF
    assert service.reply_mode("陪我做一遍练习。") == service.EXTENDED


def test_update_allows_a_setup_and_a_personal_reaction(reply):
    line = "都快到家了才想起来。偏偏得再跑一趟，真够折腾的。"
    answer, _, seen = reply("我都到家门口了，才想起钥匙在单位。", line+"要不要一起想想办法？")
    assert "".join(answer["sentences"]) == line
    assert seen[1][1]["reply_style"]["max_sentences"] == 2


def test_message_question_stays_a_question_and_user_words_are_never_system_prompts(reply):
    from conversation.provider import _generation_focus, _turn_prompt
    request = "帮我写一条短信，问他周一有空过来吗？"
    answer, _, seen = reply(request, "周一有空过来吗？")
    assert answer["sentences"] == ["周一有空过来吗？"]
    context = {"text":"再短点。", "dialogue_task":"shorten", "history":[
        {"role":"user", "text":request}, {"role":"assistant", "text":"你下星期一有时间来吗？"}]}
    focused = _generation_focus(context)
    assert focused["message_request"] == request
    assert 0 < focused["target_characters"] < focused["previous_message_length"]
    assert request not in _turn_prompt("system", focused)


@pytest.mark.parametrize("streaming", [True, False])
@pytest.mark.parametrize("accepted", [True, False])
def test_two_part_short_message_is_reviewed_and_delivered_as_one(streaming, accepted):
    first, second = "谢谢啦！", "我当时挺紧张的。"
    complete = "谢谢啦，我当时挺紧张的。"
    reviewed, emitted = [], []
    def review(request, candidate):
        reviewed.append(candidate["sentences"])
        return accepted
    def stream(_):
        yield first
        assert not emitted
        yield second
    def generate(_):
        return {"intent":"practice", "voice_style":"practice", "sentences":[first, second],
                "memory_draft":None}
    service.configure(store=DictMemoryStore(), stream_generator=stream, generator=generate, reviewer=review)
    ctx = {"session_id":"s", "user_id":"u", "turn_id":"R2", "input_id":"I2", "background":{},
           "history":[{"role":"user", "text":"帮我写一句消息，谢谢他，也说我刚才很紧张。"},
                      {"role":"assistant", "text":"谢谢你刚才的帮忙，我那个时候特别紧张。"}]}
    if streaming:
        ctx["_stream_hooks"] = {"delta":emitted.append}
    try:
        result = service.respond(ctx, "再短一点。", lambda:False)
        assert reviewed and all(r == [complete] for r in reviewed)
        assert (result["sentences"] == [complete]) is accepted
        assert emitted == ([complete] if accepted and streaming else [])
    finally:
        service.configure()


def test_completed_writing_request_does_not_steer_the_next_update(reply):
    from conversation.provider import _generation_focus
    history = [("user","帮我写一句短信，问问他有没有空。"), ("assistant","明晚有空吗？"),
               ("user","再短点。"), ("assistant","有空吗？")]
    _, _, seen = reply("他回我了，明天一起去图书馆！", "这下有伴了。", history=history)
    original = seen[1][1]
    assert original["reply_style"]["after_message"]
    focused = _generation_focus(original)
    assert "有空吗" not in repr(focused) and "图书馆" in focused["text"]
    assert len(original["history"]) == len(history)


def test_chain_of_direct_edits_uses_original_message_not_last_edit(reply):
    from conversation.provider import _generation_focus
    original = "给我写一句微信，谢谢他帮忙带伞。"
    history = [("user",original), ("assistant","谢谢你特意帮我带伞。"),
               ("user","再短点。"), ("assistant","谢谢你带伞。")]
    _, _, seen = reply("精简一点。", "谢啦。", history=history)
    request = next(ctx for kind, ctx in seen if kind == "generation")
    assert request["dialogue_task"] == "shorten"
    assert _generation_focus(request)["message_request"] == original
    _, _, seen = reply("她回复了，说“好呀”。", "她答应了！", history=history)
    assert seen[1][1]["reply_style"].get("after_message")
    history += [("user","我们聊点别的。"),("assistant","好。")]
    _, _, seen = reply("再短点。", "好。", history=history)
    assert seen[1][1].get("dialogue_task") != "shorten"


def test_short_request_for_help_is_concise_unless_steps_are_requested():
    assert service.reply_mode("我紧张，应该怎么做？") == service.BRIEF
    assert service.reply_mode("请你详细分析一下，具体应该怎么做？") == service.EXTENDED


def test_ongoing_story_respects_a_recent_explicit_request_to_listen(reply):
    history = [("user","让我说完。"), ("assistant","好。"),
               ("user","我今天差点迟到了。"), ("assistant","早上赶时间确实挺累的。")]
    _, _, seen = reply("然后我发现钥匙落家里了。", "偏偏赶上这么多事。", history=history)
    assert seen[1][1]["reply_style"]["floor"] == "follow"
    _, _, seen = reply("现在帮我写一句微信，谢谢他。", "谢谢你。", history=history)
    assert seen[1][1]["reply_style"].get("message") == "message"


def test_revision_does_not_expand_the_user_brief_using_an_older_story():
    from conversation.provider import _generation_focus
    people = [{"role":"user","text":"他之前还替我取了快递。"},
              {"role":"assistant","text":"他挺细心的。"},
              {"role":"user","text":"帮我写一条消息，向他道谢，说我有点不好意思。"},
              {"role":"assistant","text":"谢谢你，我有点不好意思。"}]
    ctx = {"dialogue_task":"shorten", "text":"再短些。", "history":people}
    focused = _generation_focus(ctx)
    assert focused["history"] == people[2:3]
    assert "快递" not in str(focused)
    assert len(ctx["history"]) == 4
    assert focused["target_characters"] < len(people[-1]["text"])


@pytest.mark.parametrize("streaming", [False, True])
def test_story_generation_focus_is_separate_from_independent_review(streaming):
    """Check what the provider receives over each contract, without any network."""
    import json
    from io import BytesIO
    from conversation.provider import ChatProvider

    event = "小区那家面包店要搬家了，今天过去没开门。"
    previous = "没开门这三个字让人心里空了一块。"
    topic = "店搬哪儿我知道了，遗憾的是没赶上和店主道别。"
    reaction = "常去的店突然搬了，连声再见都没来得及说，真挺可惜的。"
    history = [{"role":"user","text":event}, {"role":"assistant","text":previous}]
    calls = []
    def exchange(req, *, timeout):
        payload = json.loads(req.data)
        system, content = (m["content"] for m in payload["messages"])
        data = json.loads(content)
        calls.append((payload["model"], system, data))
        if payload["stream"]:
            chunk = json.dumps({"choices":[{"delta":{"content":reaction}}]})
            return BytesIO(("data: " + chunk + "\n\ndata: [DONE]\n\n").encode())
        answer = {"allow":True} if payload["model"] == "review" else {
            "intent":"reflect", "voice_style":"gentle", "sentences":[reaction], "memory_draft":None}
        return BytesIO(json.dumps({"choices":[{"message":{"content":json.dumps(answer)}}]}).encode())

    provider = ChatProvider("http://localhost:8999", "generation", reviewer_model="review",
                            transport=exchange)
    service.configure(store=DictMemoryStore(), generator=provider.generate, reviewer=provider.review,
                      stream_generator=provider.generate_stream)
    ctx = {"session_id":"s", "user_id":"u", "turn_id":"R2", "input_id":"I2",
           "history":history, "role":"tang", "background":{}}
    if streaming:
        ctx["_stream_hooks"] = {"delta":lambda _:None}
    try:
        result = service.respond(ctx, topic, lambda:False)
        assert result["sentences"] == [reaction]
        assert [name for name, *_ in calls] == ["generation","review"]
        _, system, focused = calls[0]
        assert focused["reply_style"]["sharing"]
        assert focused["role"]["id"] == "tang" and focused["history"] == history[:1]
        assert list(focused)[-1] == "text" and focused["text"] == topic
        assert previous not in str(focused)
        assert all(line not in system for line in (event, previous, topic))
        assert calls[1][2]["context"]["history"] == history
    finally:
        service.configure()


@pytest.mark.parametrize("edits", [0, 1, 2])
def test_post_draft_event_keeps_one_real_link_but_not_the_commission(edits, reply):
    from conversation.provider import _generation_focus

    background = "同学上回送了我一小盆薄荷。"
    history = [("user", "我前天买了个书包。"), ("assistant","很不错。"),
               ("user",background), ("assistant","闻起来挺清爽。"),
               ("user","给我写一句短信，感谢她送的绿植。"), ("assistant","谢谢你送来的绿植。")]
    history += [("user","再短些。"), ("assistant","绿植谢了。")] * edits
    current = "她回我了，周日要一起逛花市！"
    _, _, seen = reply(current, "这回可以一起去挑喜欢的花了。", history=history)
    original = next(c for kind, c in seen if kind == "generation")
    focused = _generation_focus(original)
    assert focused["history"] == [{"role":"user","text":background}]
    assert focused["text"] == current
    assert "绿植" not in str(focused) and "书包" not in str(focused)
    assert len(original["history"]) == len(history)


def test_listener_can_connect_events_without_rehearsing_the_previous_reply(reply):
    from conversation.provider import _generation_focus
    history = [("user","我的单车不见了。"), ("assistant","这太令人失落了。"),
               ("user","我先讲完。"), ("assistant","嗯，你继续。")]
    _, _, seen = reply("后来才知道，管理员帮我把车挪到棚里了。", "原来是换了个停车的地方。", history=history)
    original = seen[1][1]
    focused = _generation_focus(original)
    assert focused["dialogue_task"] == "follow"
    assert focused["reply_style"]["max_questions"] == 0
    assert focused["reply_style"]["allow_advice"] is False
    assert all(row["role"] == "user" for row in focused["history"])
    assert "单车" in str(focused) and "失落" not in str(focused)
    assert len(original["history"]) == 4


@pytest.mark.parametrize("streaming", [False, True])
def test_story_duration_is_not_transferred_to_another_activity(streaming):
    bad, good = "等了两小时才知道，肯定很失望。", "要是早点通知，你也不用白跑一趟啊。"
    seen, approved, spoken = [], [], []

    def line(request):
        seen.append(request)
        return good if request.get("correction") else bad

    def generate(request):
        return {"intent": "reflect", "voice_style": "neutral", "sentences": [line(request)],
                "memory_draft": None}

    def review(request, candidate):
        approved.extend(candidate["sentences"])
        return True

    service.configure(store=DictMemoryStore(), generator=generate, reviewer=review,
                      stream_generator=lambda request: iter([line(request)]))
    ctx = {"user_id": "local", "turn_id": "R2", "input_id": "I2", "session_id": "s",
           "history": [{"role": "user", "text": "我开了两个小时的车。"},
                       {"role": "assistant", "text": "你等了两小时。"}], "background": {}}
    if streaming:
        ctx["_stream_hooks"] = {"delta": spoken.append}
    try:
        answer = service.respond(ctx, "票退了，我气的是到了门口才通知取消。", lambda: False)
        assert len(seen) == 2 and seen[-1].get("correction")
        assert answer["sentences"] == approved == [good]
        assert spoken == ([good] if streaming else [])
        original = dict(seen[0], history=[{"role": "user", "text": "我等了两个小时。"}])
        assert not service._unsupported_wait(original, bad)
    finally:
        service.configure()


def test_reply_after_a_draft_retries_on_new_facts_only_and_keeps_review(reply):
    from conversation.provider import _generation_focus
    history = [("user", "我的单车借给邻居了。"), ("assistant", "原来是借出去了。"),
               ("user", "帮我写一句短信，问下她什么时候还。"), ("assistant", "你什么时候方便还车？")]
    text = "她回我了，说周末送来。"
    answer, _, seen = reply(text, "她是想给你个惊喜。", history=history, accept=False)
    attempts = [record for kind, record in seen if kind == "generation"]
    assert len(attempts) == 2 and attempts[-1].get("correction")
    assert attempts[0]["reply_style"]["max_sentences"] == 1
    assert attempts[0]["strategy"]["max_sentences"] == 1
    assert _generation_focus(attempts[0])["history"]
    assert _generation_focus(attempts[-1])["history"] == []
    assert attempts[-1]["history"] == attempts[0]["history"]
    assert [k for k, _ in seen].count("review") == 2
    assert not any(k == "emit" for k, _ in seen)
    assert answer["sentences"] == ["噢，原来是这么回的啊。"]
    result, _, _ = reply("她没回我，我有点担心了。", "对方肯定忙。", history=history, accept=False)
    assert result["sentences"] != answer["sentences"]


def test_correction_invites_a_response_to_the_new_issue_without_removing_facts(reply):
    history = [("user", "等了一个星期才收到包裹。"), ("assistant", "你等了挺久啊。")]
    msg = "东西收到了，我在意的是他们发错了颜色。"
    _, _, seen = reply(msg, "拿到的偏偏不是你挑的那个颜色啊。", history=history)
    turn = next(context for kind, context in seen if kind == "generation")
    assert "不重新叙述前面的过程或数字" in turn["response_goal"]
    assert turn["text"] == msg and turn["history"][0]["text"] == history[0][1]


def test_personal_win_at_end_of_turn_uses_the_event_not_unrelated_scenery(reply):
    from conversation.provider import _generation_focus
    msg = "这张画终于画完了，我可太开心啦！"
    answer, _, seen = reply(msg, "终于把这张画画完了，真为你开心！")
    req = next(r for k, r in seen if k == "generation")
    assert req["dialogue_task"] == "celebrate"
    assert req["strategy"]["delivery"] == "celebrate"
    assert len(answer["sentences"]) == 1
    original = dict(req, scene_id="lake", environment={"weather":"sunny"})
    assert "scene_id" not in _generation_focus(original)
    assert original["environment"] == {"weather":"sunny"}
    assert _generation_focus(dict(original, object_id="lake.boat"))["scene_id"] == "lake"


@pytest.mark.parametrize("text", ["周末能去玩，我很高兴吗？", "他还说，我真的开心才怪。",
                                  "那是她说的，我很开心。", "但我还很紧张，我好开心。"])
def test_ambiguous_tail_is_not_a_win(text):
    style = {"max_sentences":2, "max_questions":0}
    assert reply_strategy(text, "listen", style, "normal")["delivery"] != "celebrate"


def test_combined_introduction_offers_one_natural_example_without_extra_review(reply):
    from conversation.provider import _turn_prompt
    question = "你好，你叫什么呀，平常能帮我做点什么？"
    line = "我是普绪喀，你讲一段，我帮你听听哪儿不顺。"
    answer, ctx, seen = reply(question, line)
    request = next(c for k, c in seen if k == "generation")
    assert request["reply_style"]["introduction"] and ctx["_dialogue_delivery"] == "chat"
    prompt = _turn_prompt("system", request)
    assert "一口气说完" in prompt and question not in prompt
    assert answer["sentences"] == [line]
    assert sum(k == "review" for k, _ in seen) == 1


def test_good_news_does_not_inherit_the_previous_assistant_slogan(reply):
    from conversation.provider import _generation_focus
    old = "这真是个了不起的突破！"
    history = [("user", "前几回上路都得教练陪着。"), ("assistant", old)]
    line = "这次拿到驾照，你可以自己开车了！"
    answer, _, seen = reply("好消息，我拿到驾照了！", line, history=history)
    request = next(c for k, c in seen if k == "generation")
    focused = _generation_focus(request)
    assert old not in str(focused) and old in str(request)
    assert focused["history"] == request["history"][:1]
    assert answer["sentences"] == [line]
    assert sum(k == "generation" for k, _ in seen) == 1
