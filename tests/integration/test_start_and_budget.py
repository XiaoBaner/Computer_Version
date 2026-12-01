from io import BytesIO
import json
from types import SimpleNamespace

import pytest

from app import __main__ as cli
from conversation import deadline, service
from conversation.provider import ChatProvider


def test_http_allowed_only_on_loopback(monkeypatch):
    args = []
    monkeypatch.setattr(cli, "create_app", lambda config: SimpleNamespace(
        run=lambda **kwargs: args.append((config, kwargs))))
    cli.main([])
    assert args == [({"SESSION_COOKIE_SECURE": False},
                     {"host": "127.0.0.1", "port": 8421, "ssl_context": None})]
    with pytest.raises(SystemExit):
        cli.main(["--host", "0.0.0.0"])
    with pytest.raises(SystemExit):
        cli.main(["--cert", "server.pem"])


def test_model_calls_use_remaining_budget(monkeypatch):
    monkeypatch.setattr(deadline, "monotonic", lambda: 105.5)
    calls = []

    def transport(request, *, timeout):
        calls.append(timeout)
        body = {"choices": [{"message": {"content": '{"allow":true}'}}]}
        return BytesIO(json.dumps(body).encode())

    provider = ChatProvider("https://example.test/chat/completions", "model",
                            timeout=5, transport=transport)
    token = deadline.provider_deadline.set(107.0)
    try:
        assert provider.review({}, {})
    finally:
        deadline.provider_deadline.reset(token)
    assert calls == [1.5]
    assert deadline.provider_deadline.get() is None


def test_late_review_returns_fallback(monkeypatch):
    clock = [10.0]
    monkeypatch.setattr(deadline, "monotonic", lambda: clock[0])
    reply = service._reply("listen", "neutral", "先喝一口水。", "然后坐下来。")
    def review(context, candidate):
        clock[0] = 22.1
        return True

    runtime = SimpleNamespace(generate=lambda context: reply, review=review,
                              policy={"max_sentences": 3, "max_chars_per_sentence": 80})
    monkeypatch.setattr(service, "_invalid_candidate", lambda *_: False)
    monkeypatch.setattr(service, "_hard_violation", lambda _: False)
    fallback = service._reply("listen", "neutral", "我在听。")
    context = {"history": [], "reply_style": {"max_sentences": 3, "max_questions": 1}}
    assert service._candidate_result(runtime, context, fallback, lambda: False, 22.0) == (
        fallback, "model_budget")
    assert deadline.provider_deadline.get() is None
