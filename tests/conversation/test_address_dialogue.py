"""Regression coverage for direct address requests and short, factual replies."""
import pytest

from conversation import memory_intent, service
from conversation.fixture_memory import DictMemoryStore
from conversation.provider import ChatProvider


@pytest.fixture
def chat():
    store = DictMemoryStore()
    service.configure(store=store)
    try:
        yield store
    finally:
        service.configure()
        store.close()


def turn(text, **extra):
    ctx = {"user_id": "u", "session_id": "s", "turn_id": "R1", "input_id": "I1",
           "history": [], "background": {}, **extra}
    result = service.respond(ctx, text, lambda: False)
    assert result["memory_draft"] is None
    return "".join(result["sentences"]), ctx


@pytest.mark.parametrize("request_text,name", [
    ("叫我小舟", "小舟"), ("就叫我小舟吧", "小舟"), ("叫我爸爸。", "爸爸"),
    ("能不能以后叫我阿林？", "阿林"), ("以后叫我小北就好了", "小北"),
    ("你就叫我小雨可以吗？", "小雨"), ("请称呼我为Alex。", "Alex"),
])
def test_bare_address_is_scoped_to_one_chat(chat, request_text, name):
    answer, ctx = turn(request_text)
    assert ctx["_session_address_change"] == ("set", name)
    assert name in answer
    for question in ("我是谁", "你还记得我是谁吗？", "我叫什么名字呀？", "你该叫我什么？"):
        response, follow = turn(question, session_address=name)
        assert name in response and "叫你" in response
        assert "你是我" not in response and "_session_address_change" not in follow
    assert chat.list_memories("u") == []
    assert name not in turn("你还记得我叫什么吗？", session_id="fresh")[0]


@pytest.mark.parametrize("text", [
    "叫我什么？", "叫我什么名字？", "叫我干嘛", "叫我去吃饭", "叫我起床",
    "他叫我小舟", "‘叫我小舟’", "记住叫我小舟", "不要叫我小舟", "叫我做什么？",
])
def test_dont_take_questions_commands_or_quotes_as_names(text):
    assert memory_intent.session_address_action(text) is None


def test_paused_and_superseded_names_are_excluded(chat, monkeypatch):
    monkeypatch.setattr(service, "list_memories", lambda uid: [
        {"kind": "preference", "text": "以后叫我小舟。", "memory_id": "m1"}
    ])
    question = "你还记得我的称呼吗？"
    assert "小舟" in turn(question)[0]
    assert "小舟" not in turn(question, paused_memory_ids={"m1"})[0]
    response, _ = turn(question, session_address="小北")
    assert "小北" in response and "小舟" not in response
    _, ctx = turn("这次聊天先别叫我小舟了。", session_address="小舟")
    assert ctx["_session_address_change"] == ("clear", "小舟")
    assert "小舟" not in turn(question, session_paused_address="小舟")[0]


@pytest.mark.parametrize("role,name", [("custom", "普绪喀"), ("tang", "小棠"), ("lin", "林")])
def test_identity_fallback_uses_role_not_product_settings(chat, role, name):
    answer, _ = turn("你好你是谁？", role=role)
    assert name in answer and all(term not in answer for term in ("自定义", "播报", "语音", "字幕"))
    history = [{"role": "user", "text": "你好你是谁？"}, {"role": "assistant", "text": answer}]
    follow, _ = turn("你是谁", role=role, history=history)
    assert name in follow and answer != follow


def test_address_lookup_is_not_a_global_override(chat):
    seen = []

    def generate(context):
        seen.append(context)
        return {"intent": "listen", "voice_style": "gentle", "memory_draft": None,
                "sentences": ["我是小棠。"]}

    service.configure(store=chat, generator=generate, reviewer=lambda *_: True)
    assert turn("你是谁？", session_address="小舟", role="tang")[0] == "我是小棠。"
    assert seen[-1]["session_address"] == "小舟"
    turn("我是谁这个问题让我困惑。", session_address="小舟")
    assert seen[-1]["text"] == "我是谁这个问题让我困惑。"
    turn("我是谁？我现在打算伤害自己。", session_address="小舟")
    assert len(seen) == 2


@pytest.mark.parametrize("streaming", [False, True])
def test_blocked_self_denial_keeps_the_address_confirmation(chat, streaming):
    denied = "我只能打字。"
    delivered = []
    service.configure(
        store=chat, reviewer=lambda *_: True,
        generator=lambda _: {"intent": "listen", "voice_style": "gentle",
                             "sentences": [denied], "memory_draft": None},
        stream_generator=lambda _: iter([denied]),
    )
    hooks = {"sentence": lambda text, style: delivered.append(text)} if streaming else None
    reply, ctx = turn("能不能叫我小舟？", _stream_hooks=hooks)
    assert delivered == [] and reply == "好呀，小舟。"
    assert ctx["_session_address_change"] == ("set", "小舟")


def test_address_statement_and_direct_follow_up_do_not_generate_filler(chat):
    calls = []
    service.configure(store=chat, generator=lambda context: calls.append(context))
    response, ctx = turn("这次聊天叫我小舟。")
    assert response == "好呀，小舟。"
    assert ctx["_session_address_change"] == ("set", "小舟")
    for question in ("刚才我请你怎么称呼我？", "我刚才让你叫我什么？"):
        assert turn(question, session_address="小舟")[0] == "你让我叫你小舟。"
    assert not calls


def test_voice_fallback_honors_current_playback(chat):
    for extra, expected in (({}, "打开播报"), ({"audio_output": True}, "声音"),
                            ({"audio_output": True, "tts_degraded": True}, "字幕")):
        response, _ = turn("你能说话吗？", **extra)
        assert expected in response and not service._capability_denial_text(response)


DRAFT = "我的课题是让数字人听懂语气、跟着声音做口型。帮我写两句简短的答辩开场白吧。"
LINES = ["各位老师好，今天我想展示一个会接话的数字人。", "请留意它的口型怎样跟上声音。"]


@pytest.mark.parametrize("text,count", [
    (DRAFT, 2), ("请替我拟三句开场白。", 3), ("用两句短话陪我练练开场吧。", 2),
    ("给我2句开场白。", 2), ("不要帮我写两句。", None),
    ("我说了两句就卡住了。", None), ("老师说：“帮我写两句。”", None),
    ("请写三句以内。", None), ("帮我写两句，还是只回答一句。", None),
])
def test_short_draft_budget(text, count):
    style = service._reply_style({"max_sentences": 3, "max_clarifications": 1}, text, 0)
    assert style.get("target_sentences") == count
    if count:
        assert service.reply_mode(text) == service.BRIEF
        assert style["max_sentences"] == count


@pytest.mark.parametrize("n", [1, 2, 3])
def test_streamed_short_draft_keeps_approved_prefix(chat, n):
    delivered = []
    seen = []

    def stream(context):
        seen.append(context)
        return iter((LINES + ["多余的一句。"])[:n])

    reviews = []

    def review(context, candidate):
        reviews.append(context)
        return True

    service.configure(store=chat, reviewer=review, stream_generator=stream)
    hooks = {"sentence": lambda text, style: delivered.append(text)}
    answer, _ = turn(DRAFT, _stream_hooks=hooks)
    assert len(reviews) == min(n, 2)
    for i, ctx in enumerate(reviews):
        assert ctx["text"] == DRAFT and ctx["reply_style"]["max_sentences"] == 2
        assert "draft_task" not in ctx and "target_sentences" not in ctx["reply_style"]
        assert ctx["streaming"]["sentences"] == LINES[:i+1]
        assert ctx["streaming"]["delivered"] == LINES[:i]
        assert ctx["streaming"]["current"] == LINES[i]
    assert seen[0]["reply_style"]["target_sentences"] == 2
    assert delivered == LINES[:n] and answer == "".join(delivered)
    assert hooks["_summary"]["complete"] == (n >= 2)


def test_short_draft_retry_before_non_streaming_delivery(chat):
    requests = []

    def generate(context):
        requests.append(context)
        return {"intent": "practice", "voice_style": "gentle", "memory_draft": None,
                "sentences": LINES[:len(requests)]}

    service.configure(store=chat, generator=generate, reviewer=lambda *_: True)
    assert turn(DRAFT)[0] == "".join(LINES)
    assert len(requests) == 2 and "2 句" in requests[1]["correction"]


@pytest.mark.parametrize("keep_original,persistent", [(False,False),(False,True),(True,True)])
def test_short_draft_echo_only_retries_before_delivery(chat,keep_original,persistent):
    seen, delivered, deltas, summaries = [], [], [], []
    original = DRAFT.split("。")[0]+"。"

    def stream(context):
        seen.append(context)
        if len(seen)==1 or persistent:
            return iter([original,LINES[1]])
        return iter(LINES)

    service.configure(store=chat,reviewer=lambda *_: True,stream_generator=stream)
    hooks = {"sentence": lambda text,style: delivered.append(text),
             "delta": deltas.append, "summary": summaries.append}
    answer, _ = turn(DRAFT + ("请保留原话。" if keep_original else ""), _stream_hooks=hooks)
    assert len(summaries)==1 and delivered==deltas
    if keep_original:
        assert len(seen)==1 and delivered[0]==original
    else:
        assert len(seen)==2 and seen[-1]["correction"]
        assert original not in answer
        assert delivered==([] if persistent else LINES)


def test_short_draft_padding_is_still_a_copy():
    context = {"reply_style":{"target_sentences":2},"text":DRAFT}
    source = service._draft_background(context)
    def repeats(text):
        return service._copies_draft_line(service._loose_duplicate_key(text), source)
    assert repeats("我的课题是让数字人听懂语气、跟着声音自然做口型。")
    assert not repeats("各位老师好，今天请看数字人是怎样对口型的。")
    assert not repeats("我的课题是研究虚拟人物对话中的停顿。")


def test_generation_prompts_allow_simple_short_answers():
    provider = ChatProvider("http://localhost:8080/v1/chat/completions", "test")
    for prompt in (provider.generate_prompt, provider.generate_stream_prompt):
        assert "1–3 个短句" in prompt and "两到三句" not in prompt
        assert "自称普绪喀" in prompt and "context.capabilities" in prompt
