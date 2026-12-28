"""The generation view can narrow a topic. Review must still see the evidence."""
from copy import deepcopy

from conversation.provider import ChatProvider, _generation_focus
from conversation.session_passages import asks_for_history, session_passages


def chat(text, history):
    return dict(text=text, route="listen", reply_mode="brief", history=history,
                strategy={"strategy": "respond"}, summary={"event": "旧主题"},
                environment={"objects": ["咖啡"]}, scene_id="room")


def test_topic_switch_is_not_memory_loss():
    earlier = [{"role": "user", "text": "我准备给项目起名。"},
               {"role": "assistant", "text": "打算叫什么？"}]
    source = chat("先换个话题吧。", earlier)
    clone = deepcopy(source)
    fresh = _generation_focus(source)
    assert not fresh["history"] and not fresh["summary"] and "environment" not in fresh
    assert source == clone
    new = earlier + [{"role": "user", "text": "先换个话题吧。"},
                     {"role": "assistant", "text": "听你的，先放下项目。"}]
    assert not _generation_focus(chat("我的晚饭到了，竟然没醋。", new))["history"]
    assert _generation_focus(chat("就叫夏天。", earlier))["history"] == earlier
    assert _generation_focus(chat("还记得我说的项目吗？", new))["history"] == new


def test_visible_long_turn_can_supply_an_adjacent_change():
    old = "原来交到绿厅的安排作废。"
    fact = "更正，交图纸地点改到东厅。"
    source = "我在准备展览。"*500 + fact + old + "同学在找尺子。"*360
    visible = [{"role": "user", "turn_id": "one", "text": source}]
    query = "刚才我提到的交图纸旧地点是哪？"
    assert asks_for_history(query)
    assert [e["text"] for e in session_passages(visible, visible, query)] == [fact, old]
    assert not asks_for_history("你觉得谁来负责比较好？")


def test_lookup_does_not_replay_stale_request_or_drop_review_evidence(monkeypatch):
    monkeypatch.setenv("PSYCHE_CONTEXT_REVIEW_MODEL", "long-judge")
    provider = ChatProvider("https://example.com/v1", "writer", reviewer_model="judge")
    current = chat("刚才谁负责开门？", [{"role": "user", "text": "请只答颜色。"}])
    current.update(fact_check=True, session_passages=[{"text": "小蓝负责开门。", "turn_id": "one"}])
    clone = deepcopy(current)
    assert _generation_focus(current)["history"] == [{"text": "小蓝负责开门。", "role": "user", "turn_id": "one"}]
    decisions = []

    def reject(model, prompt, data, *args, **kwargs):
        decisions.append((model, data["context"]["history"]))
        return {"allow": False}

    monkeypatch.setattr(provider, "_chat", reject)
    assert not provider.review(current, {"sentences": ["小红。"]})
    assert decisions == [("long-judge", current["history"])]
    assert current == clone
    assert not provider.review(chat("你好。", []), {"sentences": ["你好。"]})
    assert decisions[-1] == ("judge", [])


def test_named_recipient_and_revision_only_follow_direct_requests():
    from conversation.strategy import message_task
    brief = ("帮我写一句发给小宁的微信", "谢谢她帮我录了视频")
    assert message_task(brief, ()) == "message"
    assert message_task(("再短点",), brief) == "shorten"
    assert message_task(("她写了一句发给小宁的微信",), ()) is None


def test_counted_intro_does_not_promote_background_to_a_capability():
    from conversation.service import _short_draft_count
    from conversation.strategy import task_mismatch
    q = "能用两句话简单介绍一下我们的计算机视觉项目吗？"
    assert _short_draft_count((q,)) == 2
    context = dict(chat(q + "有数字人和语音对话。", []), project_brief=True)
    context["reply_style"] = {"target_sentences": 2}
    assert "environment" not in _generation_focus(context)
    assert task_mismatch(context, "它能看懂你桌上的茶杯。")
    assert not task_mismatch(context, "你能和数字人语音对话。")
    context["text"] += "也能做手势识别。"
    assert not task_mismatch(context, "它还可以识别手势。")
