"""ChatProvider real streaming transport (SSE parsing) tests, no network."""
from io import BytesIO
import json

import pytest

from conversation.provider import ChatProvider


def sse(*chunks):
    lines = []
    for chunk in chunks:
        if isinstance(chunk, str) and chunk.startswith(":"):
            lines.append(chunk + "\n\n")
        elif chunk == "[DONE]":
            lines.append("data: [DONE]\n\n")
        else:
            lines.append("data: " + json.dumps({"choices": [{"delta": {"content": chunk}}]},
                                               ensure_ascii=False) + "\n\n")
    return BytesIO("".join(lines).encode("utf-8"))


def provider(transport):
    return ChatProvider("http://localhost:8000/v1/chat/completions", "generator",
                        reviewer_model="reviewer", transport=transport)


def test_generate_stream_yields_sse_deltas_and_omits_json_schema():
    requests = []

    def transport(req, *, timeout):
        requests.append(json.loads(req.data))
        return sse("你好", "。今天", "怎么样？", "[DONE]")

    p = provider(transport)
    chunks = list(p.generate_stream({"text": "聊聊今天", "history": [], "reply_mode": "brief"}))
    assert chunks == ["你好", "。今天", "怎么样？"]
    assert len(requests) == 1
    body = requests[0]
    assert body["stream"] is True
    assert "response_format" not in body
    assert body["model"] == "generator"
    assert body["max_tokens"] == 600
    assert "输出格式" in body["messages"][0]["content"]
    assert "JSON" in body["messages"][0]["content"]
    assert json.loads(body["messages"][1]["content"])["text"] == "聊聊今天"


def test_generate_stream_accepts_non_sse_json_body_fallback():
    def transport(req, *, timeout):
        raw = json.dumps({"choices": [{"message": {"content": "你好。今天不错。"}}]},
                         ensure_ascii=False).encode("utf-8")
        return BytesIO(raw)

    assert list(provider(transport).generate_stream({"text": "你好"})) == ["你好。今天不错。"]


def test_generate_stream_ignores_comments_usage_and_empty_choices():
    def transport(req, *, timeout):
        lines = (
            ": keep-alive\n\n"
            'data: {"choices": [], "usage": null}\n\n'
            'data: {"choices": [{"delta": {"role": "assistant", "content": null}}]}\n\n'
            'data: {"choices": [{"delta": {"content": "第一句。"}}]}\n\n'
            "data: [DONE]\n\n"
        )
        return BytesIO(lines.encode("utf-8"))

    assert list(provider(transport).generate_stream({"text": "你好"})) == ["第一句。"]


def test_generate_stream_propagates_provider_error_envelope():
    def transport(req, *, timeout):
        return BytesIO(b'data: {"error": {"message": "rate limited"}}\n\n')
    with pytest.raises(ValueError, match="流式响应"):
        list(provider(transport).generate_stream({"text": "你好"}))


def test_service_configure_auto_detects_chat_provider_stream_generator():
    from conversation import service
    from conversation.fixture_memory import DictMemoryStore
    p = provider(lambda req, *, timeout: sse("[DONE]"))
    try:
        service.configure(store=DictMemoryStore(), generator=p.generate, reviewer=p.review)
        assert service._config().stream_generate is not None
        assert service._config().stream_generate.__self__ is p
    finally:
        service.configure()
