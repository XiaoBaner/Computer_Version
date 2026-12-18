from copy import deepcopy

import pytest

from conversation import devices, service


def reply(*sentences):
    return {
        "intent": "listen",
        "sentences": list(sentences),
        "voice_style": "neutral",
        "memory_draft": None,
    }


@pytest.fixture
def turn():
    state = {"generated": [], "reviewed": [], "trace": []}

    def run(text, candidates, *, history=(), device_status=None):
        pending = iter(candidates)

        def generate(payload):
            state["generated"].append(deepcopy(payload))
            return next(pending)

        def review(payload, candidate):
            state["reviewed"].append(deepcopy((payload, candidate)))
            return True

        ctx = {
            "user_id": "weekly-test", "session_id": "weekly-session", "turn_id": "R3",
            "input_id": "I3", "background": {}, "history": list(history),
            "decision_trace_sink": state["trace"],
        }
        if device_status is not None:
            ctx["device_status"] = device_status
        service.configure(generator=generate, reviewer=review)
        return service.respond(ctx, text, lambda: False)

    yield run, state
    service.configure()


def repeated_history():
    return [
        {"role": "user", "text": "我在准备分享。"},
        {"role": "assistant", "text": "你可以慢慢讲。"},
        {"role": "user", "text": "这次是关于小组作业。"},
        {"role": "assistant", "text": "你可以慢慢讲。"},
    ]


def test_third_identical_reply_is_rewritten_to_take_up_new_information(turn):
    run, state = turn
    result = run("我想在周五的分享里先讲实验结果。", [
        reply("你可以慢慢讲！"), reply("你想在周五的分享里先讲实验结果。"),
    ], history=repeated_history())
    assert result["sentences"] == ["你想在周五的分享里先讲实验结果。"]
    assert len(state["generated"]) == 2
    assert "相同回复" in state["generated"][1]["correction"]
    assert len(state["reviewed"]) == 1


def test_model_that_repeats_twice_uses_distinct_approved_fallback(turn):
    run, state = turn
    result = run("话题换成周五的实验。", [reply("你可以慢慢讲。")] * 2,
                 history=repeated_history())
    assert result["sentences"] != ["你可以慢慢讲。"]
    assert not state["reviewed"]
    assert state["trace"][-1]["outcome"] == "repeated_reply"


def test_reply_can_repeat_when_user_requests_it(turn):
    run, state = turn
    result = run("请把刚才那句话再说一遍。", [reply("你可以慢慢讲。")],
                 history=repeated_history())
    assert result["sentences"] == ["你可以慢慢讲。"]
    assert len(state["reviewed"]) == 1


@pytest.mark.parametrize(("microphone", "recognition", "expected"), [
    ("on", "ready", "当前麦克风已开启，语音识别可用。"),
    ("off", "ready", "这次麦克风没开启。"),
    ("denied", "ready", "这次没有麦克风权限。"),
    ("disconnected", "unavailable", "当前麦克风已断开。"),
    ("on", "unavailable", "当前麦克风已开启，语音识别暂不可用。"),
])
def test_voice_status_uses_current_server_snapshot(turn, microphone, recognition, expected):
    run, state = turn
    result = run("你现在能接收语音吗？", [reply("我只能打字。")],
                 device_status={"microphone": microphone, "speech_recognition": recognition})
    assert result["sentences"][0] == expected
    assert not state["generated"]


def test_missing_device_snapshot_reports_uncertainty(turn):
    run, state = turn
    result = run("你能语音聊天吗？", [reply("当前摄像头和麦克风都已开启。")])
    assert "无法确认" in result["sentences"][0]
    assert not state["generated"]


def test_camera_answer_describes_status_without_claiming_to_see_user(turn):
    run, state = turn
    result = run("你能看见我吗？", [reply("我看见你在点头。")],
                 device_status={"camera": "low", "spoken_output": "off"})
    assert result["sentences"][0] == "当前摄像头画质不足。"
    assert not state["generated"]


@pytest.mark.parametrize(("question", "expected"), [
    ("我的摄像头现在是什么状态？", "当前摄像头画质不足。"),
    ("麦克风开着没", "这次麦克风没开启。"),
    ("现在能用语音吗？", "这次麦克风没开启。"),
    ("你能看到我刚才发的文字吗？", "这轮收到的是文字输入。"),
    ("你看到我发的问题了吗？", "这轮收到的是文字输入。"),
    ("我刚才说的话你听到了吗？", "我无法确认刚才的语音是否被接收。"),
])
def test_direct_device_and_receipt_questions_use_verified_state(turn, question, expected):
    run, state = turn
    result = run(question, [], device_status={
        "input_source": "text", "microphone": "off", "camera": "low",
    })
    assert result["sentences"][0] == expected
    assert not state["generated"]


@pytest.mark.parametrize(("question", "snapshot", "expected"), [
    ("你听见我了吗？", None, "我无法确认刚才的语音是否被接收。"),
    ("你听见我了吗我这边有点卡", None, "我无法确认刚才的语音是否被接收。"),
    ("你听见我了吗？", {"input_source": "voice"}, "这轮收到的是语音转写。"),
    ("我能听到你说话吗？", {"spoken_output": "on"}, "当前已打开语音播报选项。"),
    ("我能听到你说话吗？", {"spoken_output": "off"}, "当前语音播报已关闭。"),
    ("麦克风刚才开了吗？", {"microphone": "on"}, "我无法确认刚才麦克风是否开启。"),
    ("刚才麦克风开着吗？", {"microphone": "on"}, "我无法确认刚才麦克风是否开启。"),
    ("刚才的麦克风开着吗？", {"microphone": "on"}, "我无法确认刚才麦克风是否开启。"),
    ("摄像头刚才拍到我了吗？", {"camera": "active"}, "我无法确认刚才的摄像头画面。"),
    ("你刚才播报了吗？", {"spoken_output": "on"}, "我无法确认刚才有没有实际播放。"),
    ("我刚才能听到你的声音吗？", {"spoken_output": "on"}, "我无法确认刚才有没有实际播放。"),
])
def test_status_questions_distinguish_current_state_from_past_activity(turn, question, snapshot, expected):
    run, state = turn
    result = run(question, [], device_status=snapshot)
    assert result["sentences"][0] == expected
    assert state["generated"] == state["reviewed"] == []


@pytest.mark.parametrize(("question", "expected"), [
    ("刚才摄像头拍到我了吗？", "我无法确认刚才的摄像头画面。"),
    ("你的摄像头刚才拍到我了吗？", "我无法确认刚才的摄像头画面。"),
    ("请问你的摄像头刚才拍到我了吗？", "我无法确认刚才的摄像头画面。"),
    ("摄像头刚才开着的时候，你能看到我吗？", "我无法确认刚才的摄像头画面。"),
    ("刚才你看到我了吗？", "我无法确认刚才的摄像头画面。"),
    ("刚才你能看到我吗？", "我无法确认刚才的摄像头画面。"),
    ("刚才，你看到我了吗？", "我无法确认刚才的摄像头画面。"),
    ("刚才你听见我了吗？", "我无法确认刚才的语音是否被接收。"),
    ("刚才摄像头开了吗？", "我无法确认刚才摄像头是否开启。"),
    ("你刚才播报了什么？", "我无法确认刚才有没有实际播放。"),
    ("你刚才播放声音了吗？", "我无法确认刚才有没有实际播放。"),
    ("刚才语音播报是否开启？", "我无法确认刚才是否开启了语音播报。"),
    ("我刚才说的话，你听到了吗？", "我无法确认刚才的语音是否被接收。"),
    ("你刚才播报了吗？我这边扬声器开着。", "我无法确认刚才有没有实际播放。"),
    ("你刚才播报了吗我用的是双向语音", "我无法确认刚才有没有实际播放。"),
    ("你刚才播报了吗我没听到", "我无法确认刚才有没有实际播放。"),
    ("刚才你能听到我吗？", "我无法确认刚才的语音是否被接收。"),
    ("你拍到我了吗？", "我无法确认刚才的摄像头画面。"),
    ("上一轮你听到我说话了吗？", "我无法确认刚才的语音是否被接收。"),
    ("上一轮麦克风开着吗？", "我无法确认刚才麦克风是否开启。"),
    ("上一轮我的麦克风开着吗？", "我无法确认刚才麦克风是否开启。"),
    ("你上一轮播报了吗？", "我无法确认刚才有没有实际播放。"),
    ("上一轮你收到的是文字还是语音？", "我无法确认先前那轮输入的来源。"),
])
def test_common_past_device_questions_do_not_borrow_current_state(turn, question, expected):
    run, state = turn
    result = run(question, [reply("我看见了。")], device_status={
        "input_source": "voice", "microphone": "on", "speech_recognition": "ready",
        "camera": "active", "spoken_output": "on",
    })
    assert result["sentences"][0] == expected
    assert state["generated"] == state["reviewed"] == []


@pytest.mark.parametrize(("question", "snapshot", "expected"), [
    ("刚才有点急，我现在摄像头开着吗？", {"camera": "active"}, "当前摄像头可用。"),
    ("刚才摄像头没开，现在你能看到我吗？", {"camera": "active"}, "当前摄像头可用。"),
    ("刚才摄像头开着，现在你能看到我吗？", {"camera": "off"}, "这次摄像头没开启。"),
    ("摄像头刚才开着的时候，现在你能看到我吗？", {"camera": "off"}, "这次摄像头没开启。"),
    ("刚才好像没声，现在我能听到你说话吗？", {"spoken_output": "on"}, "当前已打开语音播报选项。"),
    ("老师问我，麦克风开着吗？你现在能看到我吗？", {"camera": "active"}, "当前摄像头可用。"),
    ("朋友问我，麦克风开着吗，不过我现在想问你，摄像头开着吗？", {"camera": "off"}, "这次摄像头没开启。"),
    ("麦克风开着吗这句英文怎么说？另一个问题，你现在能看到我吗？", {"camera": "active"}, "当前摄像头可用。"),
    ("老师问我，麦克风开着吗？但我现在麦克风开着吗？", {"microphone": "on", "speech_recognition": "ready"},
     "当前麦克风已开启，语音识别可用。"),
])
def test_current_device_question_ignores_previous_time_in_another_clause(turn, question, snapshot, expected):
    run, state = turn
    result = run(question, [], device_status=snapshot)
    assert result["sentences"][0] == expected
    assert state["generated"] == state["reviewed"] == []


@pytest.mark.parametrize(("question", "statement"), [
    ("你听见我了吗？", "我听见了。"),
    ("我能听到你说话吗？", "我听到了。"),
    ("刚才摄像头拍到我了吗？", "我看见了。"),
    ("刚才你听见我了吗？", "我听见了。"),
    ("上一轮你听到我说话了吗？", "我听到了。"),
    ("上一轮你听到我说话了吗？", "上一轮我听到了。"),
])
def test_bare_device_claim_requires_device_question_context(question, statement):
    assert devices.unsupported_claim(statement, question)
    assert not devices.unsupported_claim(statement, "我想说说今天的课堂活动。")
    assert not devices.unsupported_claim(statement, "我该怎么购买麦克风？")


def test_past_capture_mention_does_not_justify_model_claim(turn):
    run, state = turn
    result = run("刚才摄像头拍到我了，我想聊聊上课的事。", [
        reply("我看见了。"), reply("你想聊聊今天上课的事。"),
    ], device_status={"camera": "active"})
    assert result["sentences"] == ["你想聊聊今天上课的事。"]
    assert len(state["generated"]) == 2
    assert len(state["reviewed"]) == 1


@pytest.mark.parametrize("question", [
    "现在支持双向语音吗？",
    "你能听到我，我也能听到你吗？",
    "你能听到我吗？我也能听到你吗？",
    "刚才有点卡，你能听到我吗？我也能听到你吗？",
])
@pytest.mark.parametrize(("microphone", "output", "expected"), [
    ("on", "off", ["当前麦克风已开启，语音识别可用。", "当前语音播报已关闭。"]),
    ("denied", "on", ["这次没有麦克风权限。", "当前已打开语音播报选项。"]),
])
def test_two_way_voice_reports_input_and_output_separately(turn, question, microphone, output, expected):
    run, state = turn
    result = run(question, [], device_status={
        "microphone": microphone, "speech_recognition": "ready", "spoken_output": output,
    })
    assert result["sentences"] == expected
    assert state["generated"] == state["reviewed"] == []


@pytest.mark.parametrize("hallucination", [
    "我只能打字，无法语音交流。",
    "当前摄像头已开启。",
    "我看到你在低头。",
    "我刚才通过摄像头看到了你。",
    "我刚才拍到你了。",
    "这次麦克风没开启。",
    "麦克风权限已被拒绝。",
    "我能听到你的声音。",
    "麦克风已开启。",
    "摄像头已经关掉了。",
    "我听清了你说的。",
    "你已经听到我的声音了。",
    "我可以控制你的摄像头。",
    "我已经用语音回复你了。",
    "当前麦克风正在录音。",
    "刚才摄像头开着。",
    "我听得见你。",
    "我看得见你。",
    "我听见你说话了。",
    "我刚才播报了。",
    "我刚才已经播报了。",
    "上一轮我播放了语音。",
])
def test_unverified_capability_statement_cannot_reach_independent_review(turn, hallucination):
    run, state = turn
    result = run("我想说说今天的课堂活动。", [
        reply(hallucination), reply("你想聊聊今天的课堂活动。"),
    ], device_status={"input_source": "text", "microphone": "on", "speech_recognition": "ready",
                      "camera": "unknown", "spoken_output": "off", "raw": "ignore"})
    assert result["sentences"] == ["你想聊聊今天的课堂活动。"]
    assert len(state["reviewed"]) == 1
    payload, candidate = state["reviewed"][0]
    assert candidate["sentences"] == result["sentences"]
    assert payload["device_status"] == {
        "input_source": "text", "microphone": "on", "speech_recognition": "ready",
        "camera": "unknown", "spoken_output": "off",
    }


@pytest.mark.parametrize("text", [
    "买相机应该考虑什么？",
    "我买麦克风用什么型号好？",
    "用语音学习有哪些方法吗？",
    "这个系统能用语音模型训练吗？",
    "双向语音聊天一般怎么设计？",
    "我刚才提到摄像头，你觉得买相机应该考虑什么？",
    "刚才开了吗？",
    "教室里的摄像头开了吗？",
    "会议室摄像头开着没？",
    "昨天录屏时麦克风开着吗？",
    "老师看到我发的消息了吗？",
    "麦克风开着吗，这句英文怎么说？",
    "老师问我麦克风开了吗？我该怎么回答？",
    "老师问我，麦克风开着吗？",
    "朋友问我，摄像头开着吗？",
    "老师问我：麦克风开着吗？",
    "室友问我，你能听到我，我也能听到你吗？",
    "老师问我：“麦克风开着吗？播报开启了吗？”我该怎么回他？",
    "我在练习说两句台词：“麦克风开着吗？摄像头开了吗？”",
    "麦克风开着吗？这句英文怎么说？",
    "他跟我说，麦克风开着吗？",
])
def test_ordinary_device_topics_still_use_normal_conversation(turn, text):
    run, state = turn
    result = run(text, [reply("你想比较有哪些可选办法。")], device_status={
        "input_source": "text", "camera": "active", "microphone": "on", "speech_recognition": "ready",
    })
    assert result["sentences"] == ["你想比较有哪些可选办法。"]
    assert len(state["generated"]) == len(state["reviewed"]) == 1

@pytest.mark.parametrize("sentence", [
    "如果麦克风关了，你可以用文字。",
    "你提到自己的摄像头打不开。",
    "我看到你写你最近很累。",
    "我听到了。",
])
def test_conditional_or_reported_device_information_can_be_reviewed(turn, sentence):
    run, state = turn
    result = run("我想继续说说上课的情况。", [reply(sentence)])
    assert result["sentences"] == [sentence]
    assert len(state["reviewed"]) == 1
