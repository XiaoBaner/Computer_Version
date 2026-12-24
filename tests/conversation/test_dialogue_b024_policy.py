"""B024 UNIT: one archived turn keeps 12 delivered sentences.

D162: a turn that already holds 12 distinct approved sentences must answer a
replay of the 12th sentence idempotently, refuse a different body under that
same id with 409, refuse a 13th distinct sentence with 400, and leave the
original 12 sentences and the retention limits untouched.
"""
from __future__ import annotations

import json
import sqlite3

import pytest

from conversation import memory, service
from conversation.memory import DomainError, MemoryStore

# Twelve distinct complete sentences (each 40 chars), the same compliant shape
# the extended reply policy allows for one turn.
TWELVE_SENTENCES = [
    "第一句先说午后沿着河边慢慢散步时看见柳枝轻轻摇动并听见远处钟声，心里觉得很安静。",
    "第二句接着说傍晚在厨房煮了一锅小米粥又切了一盘清爽的黄瓜片，味道尝起来十分清淡。",
    "第三句讲讲上午在图书馆靠窗的位置读完了三章关于植物生长的故事，合上书本休息一会。",
    "第四句提到下午整理书桌时把旧明信片和车票按年份认认真真分好类，再把桌面擦得干净。",
    "第五句说说周末打算去公园看菊花展再顺路买些新鲜水果带回家去，回来再慢慢整理照片。",
    "第六句回忆小时候在院子里追着蜻蜓跑却被风吹乱了帽檐的有趣事，现在想起来还会发笑。",
    "第七句描述清晨推开窗户看见薄雾慢慢散开阳光落在阳台的绿萝上，然后给自己泡杯热茶。",
    "第八句说说昨晚听完一段轻音乐后心情渐渐平静下来并睡得很安稳，醒来以后精神好许多。",
    "第九句讲讲今天中午和朋友一起包了白菜饺子还分享了各自的近况，大家聊到很晚才散去。",
    "第十句提到最近在练习把每天要做的小事按轻重缓急认真列成清单，完成一项就做个记号。",
    "第十一句说说雨停之后空气格外清新路边的银杏叶也慢慢变成了金黄，路上风也凉丝丝的。",
    "第十二句最后把上面这些小事收在一起提醒自己一步一步踏实往前走，把明天也安排妥当。",
]


def test_d162_single_turn_archive_accepts_twelve_sentences_and_refuses_overflow(tmp_path):
    assert len(TWELVE_SENTENCES) == 12 and len(set(TWELVE_SENTENCES)) == 12
    assert all(len(sentence) == 40 for sentence in TWELVE_SENTENCES)
    policy = service._config().policy
    assert policy["extended"]["max_sentences"] == 12
    assert memory._ARCHIVE_TURN_LIMIT == 150
    assert memory._ARCHIVE_SESSION_LIMIT == 30
    assert memory._ARCHIVE_TEXT_LIMIT == 16_000

    db_path = tmp_path / "d162.sqlite"
    store = MemoryStore(db_path)
    uid, sid, turn = "D162-user", "D162-session", "R1"
    try:
        assert store.set_archive_consent(uid, True) is True
        assert store.start_archive_session(uid, sid)
        user_text = "这一轮用来核对单轮归档的句数上限。"
        assert store.archive_turn(uid, sid, turn, user_text) is True
        ids = [f"d162-s{i:02d}" for i in range(1, 13)]
        expected = [{"sentence_id": i, "text": t} for i, t in zip(ids, TWELVE_SENTENCES)]
        for sentence_id, text in zip(ids, TWELVE_SENTENCES):
            assert store.archive_sentence(uid, sid, turn, sentence_id, text) is True

        def exported_pairs():
            exported = store.export_archive(uid, sid)
            assert len(exported["turns"]) == 1
            assert exported["turns"][0]["text"] == user_text
            return exported["turns"][0]["sentences"]

        assert exported_pairs() == expected

        # Retrying the 12th sentence with the same id and body is idempotent.
        assert store.archive_sentence(uid, sid, turn, ids[-1], TWELVE_SENTENCES[-1]) is True
        assert exported_pairs() == expected

        # Same id, different body: conflict 409, original body untouched.
        with pytest.raises(DomainError) as conflict:
            store.archive_sentence(uid, sid, turn, ids[-1], "改写后的第十二句。")
        assert conflict.value.status == 409 and conflict.value.code == "CONFLICT"
        assert exported_pairs() == expected

        # A 13th distinct sentence is rejected with 400; nothing is overwritten
        # and nothing is trimmed from the existing twelve.
        with pytest.raises(DomainError) as overflow:
            store.archive_sentence(uid, sid, turn, "d162-s13", "越界的第十三句。")
        assert overflow.value.status == 400 and overflow.value.code == "INVALID_ARGUMENT"
        assert exported_pairs() == expected

        with sqlite3.connect(str(db_path)) as db:
            row = db.execute(
                "SELECT sentences FROM conv_archive_turns WHERE uid=? AND sid=? AND turn_id=?",
                (uid, sid, turn)).fetchone()
        assert json.loads(row[0]) == expected
        assert len(json.loads(row[0])) == 12
        with sqlite3.connect(str(db_path)) as db:
            assert db.execute("SELECT COUNT(*) FROM conv_archive_turns WHERE uid=?",
                              (uid,)).fetchone()[0] == 1
    finally:
        store.close()

    # Retention is not reduced to hide the sentence limit: 151 archived turns
    # still retain exactly the newest 150.
    retention = MemoryStore(":memory:")
    try:
        ruid, rsid = "D162-retention", "D162-retention-session"
        assert retention.set_archive_consent(ruid, True) is True
        assert retention.start_archive_session(ruid, rsid)
        for number in range(1, 152):
            assert retention.archive_turn(ruid, rsid, f"T{number}", f"第{number}轮用于核对保留。")
        past = retention.export_archive(ruid, rsid)
        assert [row["ordinal"] for row in past["turns"]] == list(range(2, 152))
        assert len(past["turns"]) == 150
        assert set(past) == {"session_id", "started_at", "closed_at", "turns", "summary"}
    finally:
        retention.close()
    print("[B024] D162 ids=12 replay=idempotent conflict=409 overflow=400 "
          "stored=12 retention=150/151 policy_extended_max=12")
