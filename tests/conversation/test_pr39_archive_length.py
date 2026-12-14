from contextlib import closing

import pytest

from conversation.memory import DomainError, MemoryStore


def test_archive_keeps_twelve_delivered_sentences_and_rejects_a_thirteenth(tmp_path):
    user_id, session_id, turn_id = "user", "session", "turn"
    delivered = [
        {"sentence_id": f"caption-{number}", "text": f"这是第{number}条小组汇报练习内容。"}
        for number in range(1, 13)
    ]

    with closing(MemoryStore(tmp_path / "memory.sqlite")) as store:
        store.set_archive_consent(user_id, True)
        assert store.start_archive_session(user_id, session_id)
        assert store.archive_turn(user_id, session_id, turn_id, "请帮我整理汇报练习的顺序。")

        for sentence in delivered:
            assert store.archive_sentence(user_id, session_id, turn_id, **sentence)

        assert store.archive_sentence(user_id, session_id, turn_id, **delivered[0])
        with pytest.raises(DomainError) as over_limit:
            store.archive_sentence(user_id, session_id, turn_id, "caption-13", "这是额外的一句。")
        assert over_limit.value.status == 400

        exported = store.export_archive(user_id, session_id)
        assert exported["turns"][0]["sentences"] == delivered
