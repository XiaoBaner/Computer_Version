from contextlib import closing

from conversation import service
from conversation.memory import MemoryStore


def test_closed_summary_cannot_be_saved_again_without_refresh_fence(tmp_path):
    path = tmp_path / "memory.sqlite"
    before = {"goals": [{"text": "今天想准备答辩开场。", "turn_ids": ["R1"], "ts": 1.0}]}
    with closing(MemoryStore(path)) as store:
        assert store.save_summary("owner", "closed", before)
        store.delete_summary("owner", "closed")

    with closing(MemoryStore(path)) as store:
        assert store.save_summary("owner", "closed", before) is None
        assert store.read_summary("owner", "closed") is None
        assert store.save_summary("owner", "new", before)
        assert store.save_summary("another", "closed", before)


def test_delayed_context_summary_is_not_consumed_after_session_close(tmp_path):
    path = tmp_path / "memory.sqlite"
    history = [{"role": "user", "text": "今天想准备答辩开场。", "turn_id": "R1", "ts": 1.0}]
    generated = []

    def generate(payload):
        generated.append(payload)
        return {"intent": "listen", "sentences": ["我在听。"],
                "voice_style": "neutral", "memory_draft": None}

    ctx = {
        "user_id": "owner", "session_id": "closed", "turn_id": "R2",
        "input_id": "I2", "background": {}, "history": history,
    }
    first_ctx = {**ctx, "turn_id": "R1", "input_id": "I1"}
    try:
        with closing(MemoryStore(path)) as store:
            service.configure(store=store, generator=generate, reviewer=lambda *_: True)
            saved = service.refresh_summary(first_ctx, history[0]["text"], history)
            assert saved["fields"]["goals"]
            service.respond({**ctx, "summary": saved}, "今天想继续聊工作。", lambda: False)
            assert generated[-1]["summary"]["goals"]
            store.delete_summary("owner", "closed")

        with closing(MemoryStore(path)) as store:
            service.configure(store=store, generator=generate, reviewer=lambda *_: True)
            for snapshot in (saved, saved["fields"]):
                service.respond({**ctx, "summary": snapshot}, "今天想继续聊工作。", lambda: False)
                assert generated[-1]["summary"] is None
            assert service.refresh_summary(first_ctx, history[0]["text"], history) is None
            service.respond({**ctx, "session_id": "new", "history": []},
                            "今天想继续聊工作。", lambda: False)
            assert generated[-1]["summary"] is None
    finally:
        service.configure()
