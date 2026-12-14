"""Real WebSocket transport with the repository's unsigned catalog."""

import pytest

from app import create_app
from app.media import Media
from conversation import service
from tests.integration import test_app as wire
from tests.integration.test_app import origin


PROVIDER_REPLY = "听起来今天的工作让你有些疲惫。"
USER_TEXT = "今天工作有点累，想找人说说话。"


class ProviderProbe:
    def __init__(self, approved):
        self.approved = approved
        self.generated = []
        self.reviewed = []

    def generate(self, context):
        self.generated.append(context)
        return {"intent": "listen", "voice_style": "gentle",
                "sentences": [PROVIDER_REPLY], "memory_draft": None}

    def review(self, context, candidate):
        self.reviewed.append((context, candidate))
        return self.approved


@pytest.fixture
def provider(approved):
    return ProviderProbe(approved)


@pytest.fixture
def app(tmp_path, provider):
    app = create_app({
        "TESTING": True,
        "SECRET_KEY": "pr39-catalog-test",
        "MEMORY_DB": tmp_path / "memory.sqlite",
        "AVATAR_ROOT": tmp_path,
        "DIALOGUE_PROVIDER": provider,
        "MEDIA": Media(),
    })
    try:
        yield app
    finally:
        app.extensions["psyche_memory"].close()
        service.configure()


@pytest.mark.parametrize("approved", [True, False], ids=["approved", "review-rejected"])
def test_unsigned_catalog_keeps_independently_reviewed_model_reply_available(app, origin, provider, approved):
    health = service.health()
    assert health["technique_version"] != "builtin"
    assert health["techniques_reviewed"] is False
    assert health["fidelity_enforced"] is False
    assert health["crisis_text_approved"] is False
    assert service.early_safety_notice() == ""
    assert service.has_provisional_risk("我现在想伤害自己。")
    assert not service.should_show_safety_notice("我现在想伤害自己。")

    client = app.test_client()
    assert client.get("/").status_code == 200
    sid = wire.bootstrap(client)
    with wire.connect(client, origin) as ws:
        wire.ready(ws, sid)
        assert wire.receive(ws, sid, "turn.state")["reason"] == "greeting"
        for _ in range(2):
            wire.shown(ws, sid, wire.receive(ws, sid, "reply.text"))
        assert wire.receive(ws, sid, "turn.state")["state"] == "ready"

        wire.send(ws, sid, "input.text", input_id="catalog-turn", text=USER_TEXT)
        assert wire.receive(ws, sid, "transcript")["text"] == USER_TEXT
        started = wire.receive(ws, sid, "turn.state")
        reply = wire.receive(ws, sid, "reply.text")
        assert reply["turn_id"] == started["turn_id"]
        assert (reply["text"] == PROVIDER_REPLY) is approved
        wire.shown(ws, sid, reply)
        assert wire.receive(ws, sid, "turn.state")["state"] == "ready"

    expected_calls = 1 if approved else 2
    assert len(provider.generated) == len(provider.reviewed) == expected_calls
    assert all(context["text"] == USER_TEXT and "technique" not in context for context in provider.generated)
    assert all(context["text"] == USER_TEXT and "technique" not in context
               and candidate["sentences"] == [PROVIDER_REPLY] for context, candidate in provider.reviewed)
