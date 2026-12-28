"""Direct requests must win over background length without changing other turns."""
import pytest

from conversation.turn_focus import brief_focus, prefer_brief


LONG = "今天我和朋友排练了好多遍，台上的设备一直出问题，最后终于轮到我们。"*10


@pytest.mark.parametrize("ending,kind", [
    ("我只想说完，先别建议。", "listen"),
    ("先听我说。", "listen"),
    ("让我先把这件事讲完。", "listen"),
    ("我还没说完。", "listen"),
    ("不用长篇大论，谢谢。", "concise"),
    ("帮我确认一个简单事实。", "fact"),
    ("我只想确认一下，明天是周五吗？", "fact"),
    ("请帮我确认会议是不是明天。", "fact"),
    ("你好，你叫什么呀，能陪我练演讲吗？", "capability"),
    ("你可不可以陪我练口语？", "capability"),
])
def test_last_current_request_limits_reply(ending, kind):
    assert brief_focus(LONG+ending) == kind
    assert prefer_brief(ending)


@pytest.mark.parametrize("ending", [
    "", "再说一句，我今天真的很累。", "我不是只想说完。", "不是不用长篇。",
    "别只听我说。", "妈妈说，先听我说。", "同事告诉我：先别建议。",
    "我刚才问他“你能陪我练演讲吗？”", "老师说：“不用长篇，先听我说。”",
    "我告诉同学不要给建议。", "同学说「让我先说完」。", "假如我说，先听我说。",
    "帮我详细分析一下。", "能教我怎么练开场吗？", "带我练一下开场。",
    "我们练一遍。", "请陪我练演讲。", "你能帮我确认一下怎么做吗？",
    "先别建议，现在请你分步解释。", "先听我说，现在教我怎么做。",
    "能陪我练演讲吗？请你先给我一个方案。", "不用长篇，但我想听你详细讲讲。",
])
def test_no_override_for_reports_or_actual_tasks(ending):
    assert not prefer_brief(LONG+ending)
