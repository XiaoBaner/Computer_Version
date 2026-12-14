"""Seven-field summary: provenance, bounds, tiering and a hard privacy denylist."""
from contextlib import closing
import io
import json

import pytest

from conversation import summary
from conversation.memory import DomainError, MemoryStore
from conversation.provider import ChatProvider


def turn(text, turn_id, ts):
    return {"role": "user", "text": text, "turn_id": turn_id, "ts": ts}


def test_archive_transport_can_import_the_shared_privacy_pattern():
    assert summary.HARD_DENY.search("20mg")
    assert summary.HARD_DENY.search("FER+")


def test_seven_fields_keep_turn_and_time_provenance():
    history = [
        turn("今天和朋友吃饭，聊了工作的事。", "T1", 100.0),
        turn("下周五我要答辩，想准备一下开场。", "T2", 120.0),
        turn("别记失眠这件事。", "T3", 130.0),
        turn("这两天睡得好多了。", "T4", 140.0),
    ]
    fields = summary.extract(history)
    assert set(fields) == set(summary.FIELDS)
    assert any("朋友" in item["text"] for item in fields["people"])
    assert any(item["turn_ids"] == ["T2"] for item in fields["goals"])
    assert any(item["turn_ids"] == ["T3"] for item in fields["taboos"])
    assert fields["affect_trend"][-1]["text"] == "自述好转"
    assert fields["last_stop"][-1]["turn_ids"] == ["T4"]
    for name in summary.FIELDS:
        for item in fields[name]:
            assert 1 <= len(item["turn_ids"]) <= summary.MAX_TURN_IDS
            assert isinstance(item["ts"], float)


def test_forbidden_turns_are_excluded_whole():
    history = [
        turn("我小时候被性侵，一直很难受。", "T1", 1.0),
        turn("我确诊抑郁症了。", "T2", 2.0),
        turn("我今天吃了两片药。", "T3", 3.0),
        {"role": "user", "text": "我有点难过。", "turn_id": "T4", "ts": 4.0,
         "event": "model_result", "labels": [{"label_id": "sadness", "score": 0.9}]},
        {"role": "user", "text": "我有点难过。", "turn_id": "T5", "ts": 5.0,
         "audio": b"\x00", "frame": "raw"},
    ]
    fields = summary.extract(history)
    assert all(fields[name] == [] for name in summary.FIELDS)
    assert fields["affect_trend"] == []


def test_medication_denylist_is_case_insensitive_and_covers_common_forms():
    for text in ("我最近吃的药换了，医生说每天5MG。",
                 "我在用胰岛素，剂量没变。",
                 "医生让我每天吃半片药。"):
        fields = summary.extract([turn(text, "T1", 1.0)])
        assert all(fields[name] == [] for name in summary.FIELDS), text
    with pytest.raises(ValueError):
        summary.sanitize_fields(
            {"people": [{"text": "每天5MG", "turn_ids": ["T1"], "ts": 1.0}]})


@pytest.mark.parametrize("sensitive", [
    "按医嘱服用舍曲林。",
    "医生说可能是躁郁症。",
    "他目光躲闪肯定心虚。",
    "屏幕写着 sadness 0.92。",
    "记录里显示 20mg daily。",
    "我把 FER+ 的结果写出来了。",
])
def test_sensitive_turn_never_supplies_clauses_or_model_sources(sensitive):
    rows = [turn(f"我今天安排好了工作。{sensitive}", "T1", 1.0),
            turn("我明天准备答辩。", "T2", 2.0)]
    extracted = summary.extract(rows)
    assert all(item["turn_ids"] == ["T2"] for entries in extracted.values() for item in entries)

    def summarize(_previous, sources, **_kwargs):
        assert [source["turn_id"] for source in sources] == ["T2"]
        return {"goals": [{"text": "我明天准备答辩", "turn_ids": ["T2"]}]}

    assert summary.model_refine(None, rows, summarize)["goals"] == extracted["goals"]


def test_short_english_privacy_terms_do_not_block_ordinary_words():
    rows = [turn("OMG，今天收到工作 offer。", "T1", 1.0)]
    assert summary.extract(rows)["last_stop"][0]["text"] == "今天收到工作 offer"


def test_legacy_sensitive_sources_are_removed_across_summary_fields(tmp_path):
    with closing(MemoryStore(tmp_path / "legacy.sqlite")) as store:
        safe = {"text": "我明天准备答辩", "turn_ids": ["T2"], "ts": 2.0}
        prior = store.save_summary("user", "chat", {"goals": [safe]})
        legacy = {"goals": [safe], "events": [
            {"text": "今天安排好了工作", "turn_ids": ["T1"], "ts": 1.0},
        ], "last_stop": [{"text": "按医嘱服用舍曲林", "turn_ids": ["T1"], "ts": 1.0}]}
        with store._transaction(write=True) as db:
            db.execute("UPDATE conv_summaries SET fields=? WHERE uid=? AND sid=?",
                       (json.dumps(legacy), "user", "chat"))
        snapshot, fence = store.begin_summary_refresh("user", "chat")
        assert snapshot == prior
        assert store.read_summary("user", "chat") == prior
        with pytest.raises(DomainError):
            store.save_summary("user", "chat", legacy)
        refreshed = store.save_summary("user", "chat", snapshot["fields"],
                                       expected_snapshot=snapshot, refresh_fence=fence)
        assert refreshed


def test_summary_store_rejects_assistant_entries_and_keeps_legacy_user_sources(tmp_path):
    with closing(MemoryStore(tmp_path / "legacy-roles.sqlite")) as store:
        user_entry = {"text": "我明天准备答辩", "turn_ids": ["T1"], "ts": 1.0, "role": "user"}
        assistant_entry = {"text": "明天继续练习", "turn_ids": ["T1"], "ts": 1.0, "role": "assistant"}
        original = store.save_summary("user", "chat", {"goals": [user_entry]})
        legacy = {"goals": [user_entry], "events": [assistant_entry]}

        with pytest.raises(DomainError, match="只可来自用户"):
            store.save_summary("user", "chat", legacy)
        assert store.read_summary("user", "chat") == original

        with store._transaction(write=True) as db:
            db.execute("UPDATE conv_summaries SET fields=? WHERE uid=? AND sid=?",
                       (json.dumps(legacy), "user", "chat"))
        snapshot, fence = store.begin_summary_refresh("user", "chat")
        assert snapshot == store.read_summary("user", "chat") == original
        refreshed = store.save_summary("user", "chat", snapshot["fields"],
                                       expected_snapshot=snapshot, refresh_fence=fence)
        assert refreshed["fields"]["goals"] == [user_entry]
        assert refreshed["fields"]["events"] == []


def test_archive_summary_filters_legacy_source_without_deleting_consented_transcript(tmp_path):
    with closing(MemoryStore(tmp_path / "archive.sqlite")) as store:
        store.set_archive_consent("user", True)
        store.start_archive_session("user", "chat")
        earlier = "我打算准备答辩。"
        later = "我打算周五开会，按医嘱服用舍曲林。"
        for i, text in enumerate([earlier, *["今天聊日常。"] * 9, later], 1):
            assert store.archive_turn("user", "chat", f"T{i}", text)
        assert store.close_archive_session("user", "chat")
        with store._transaction(write=True) as db:
            ending = db.execute("SELECT sources FROM conv_archive_summaries WHERE last_turn=11").fetchone()
            assert all(value is None for value in json.loads(ending["sources"]).values())
            # A pre-upgrade pointer would otherwise replace the earlier allowed
            # goal when the two segments were merged for generation.
            db.execute("UPDATE conv_archive_summaries SET sources=? WHERE last_turn=11",
                       (json.dumps({"goals": 11, "events": 11, "last_point": 11}),))

        matches = store.archive_context("user", "chat", "周五开会")
        assert matches["summary"][0]["fields"]["goals"]["text"] == earlier
        assert matches["summary"][0]["fields"]["events"]["text"] == earlier
        assert matches["history"][0]["text"] == later
        exported = store.export_archive("user", "chat")
        assert exported["turns"][-1]["text"] == later
        assert "舍曲林" not in json.dumps(exported["summary"], ensure_ascii=False)


@pytest.mark.parametrize(("text", "expected"), [
    ("她好多了，我今天开会。", []),
    ("我并没有感觉好一点，今天开会。", []),
    ("同事说“好多了”，我今天开会。", []),
    ("项目进度还好，我今天开会。", []),
    ("我不知道是不是更难受了。", []),
    ("刚才觉得好多了，不过我现在更难受。", ["自述变差"]),
    ("我虽然还是不舒服，但没那么难受了。", ["自述好转"]),
])
def test_affect_trend_tracks_self_report_and_latest_explicit_change(text, expected):
    assert [item["text"] for item in summary.extract([turn(text, "T1", 1.0)])["affect_trend"]] == expected


def test_summary_extraction_rejects_missing_timestamp_and_malformed_source_id():
    history = [turn("我明天准备答辩。", "T1", None), turn("明天参加组会。", "??", 2.0)]
    assert not any(summary.extract(history).values())


def test_extractor_output_always_fits_the_write_bound():
    text = "想" * 58
    fields = {
        name: [{"text": f"{name}{i}{text}", "turn_ids": ["T" * 20], "ts": float(i)}
               for i in range(summary.MAX_ENTRIES)]
        for name in summary.FIELDS if name != "last_stop"
    }
    fields["last_stop"] = [{"text": "上次停在答辩开场", "turn_ids": ["T9"], "ts": 9.0}]
    assert summary._encoded_size(fields) > summary.MAX_JSON_BYTES
    fitted = summary._fit_size(fields)
    assert summary._encoded_size(fitted) <= summary.MAX_JSON_BYTES
    # 最新的“上次停在哪”永远保留；被丢的是更早的普通条目。
    assert fitted["last_stop"][0]["text"] == "上次停在答辩开场"
    assert summary.sanitize_fields(fitted)


def test_affect_trend_is_enum_only_never_a_visual_label():
    fields = summary.extract([turn("今天更难受了，感觉撑不住。", "T1", 1.0)])
    assert [item["text"] for item in fields["affect_trend"]] == ["自述变差"]


def test_bounds_are_hard_and_trim_is_deterministic():
    history = [
        turn(f"我想准备第{i}次汇报，先把开场写下来。", f"T{i}", float(i))
        for i in range(1, 9)
    ]
    fields = summary.refine(None, history)
    assert len(fields["goals"]) == summary.MAX_ENTRIES
    # 最新三条保留，旧目标不会冒充当前目标。
    assert [item["turn_ids"][0] for item in fields["goals"]] == ["T6", "T7", "T8"]
    assert all(len(item["text"]) <= summary.MAX_TEXT for name in summary.FIELDS
               for item in fields[name])
    encoded = json.dumps(fields, ensure_ascii=False).encode()
    assert len(encoded) <= summary.MAX_JSON_BYTES


def test_sanitize_rejects_bad_keys_empty_provenance_and_forbidden_text():
    with pytest.raises(ValueError):
        summary.sanitize_fields({"unknown": []})
    with pytest.raises(ValueError):
        summary.sanitize_fields({"people": [{"text": "朋友", "turn_ids": [], "ts": 1.0}]})
    with pytest.raises(ValueError):
        summary.sanitize_fields({"people": [{"text": "我确诊抑郁症", "turn_ids": ["T1"], "ts": 1.0}]})
    with pytest.raises(ValueError):
        summary.sanitize_fields({"people": [{"text": "同学" * 40 + "用\u200b药", "turn_ids": ["T1"], "ts": 1.0}]})


def test_model_summary_only_sends_accepted_safe_turns_and_preserves_provenance():
    previous = {"goals": [{"text": "我想准备答辩开场", "turn_ids": ["T1"], "ts": 1.0}]}
    history = [
        turn("我确诊了，想换一个话题。", "T2", 2.0),
        {"role": "assistant", "text": "这是一条助手答复。", "turn_id": "T3", "ts": 3.0},
        {**turn("这条含视觉字段。", "T4", 4.0), "vision": True},
        turn("我改主意了，想先准备答辩结尾。", "T5", 5.0),
        turn("原来一直想开场，但最近好一点了。", "T6", 6.0),
    ]

    def generate(old_fields, rows, *, window_end_turn):
        assert [row["turn_id"] for row in rows] == ["T5", "T6"]
        assert window_end_turn is None
        assert old_fields["goals"] == previous["goals"]
        return {
            "goals": [{"text": rows[0]["text"], "turn_ids": ["T5"], "ts": 99.0},
                      {"text": "我想准备答辩开场", "turn_ids": ["T1"], "ts": 99.0}],
            "affect_trend": [{"text": "自述好转", "turn_ids": ["T6"]}],
        }

    fields = summary.model_refine(previous, history, generate, window_end_turn="T2", previous_verified=True)
    assert [(entry["turn_ids"], entry["ts"]) for entry in fields["goals"]] == [(["T1"], 1.0), (["T5"], 5.0)]
    assert fields["affect_trend"] == [{"text": "自述好转", "turn_ids": ["T6"], "ts": 6.0}]


def test_legacy_summary_source_requires_matching_accepted_text_and_uses_its_time():
    fields = {"goals": [
        {"text": "我想准备答辩开场", "turn_ids": ["T1"], "ts": 99.0},
        {"text": "我想写小说", "turn_ids": ["T1"], "ts": 1.0},
        {"text": "我想搬去外地", "turn_ids": ["T999"], "ts": 999.0},
    ]}
    rows = [turn("我想准备答辩开场。", "T1", 1.0)]
    real = summary.grounded_fields(fields, rows)
    assert real["goals"] == [{"text": "我想准备答辩开场", "turn_ids": ["T1"], "ts": 1.0}]
    assert summary.grounded_fields(fields, [], trusted_fields=real)["goals"] == real["goals"]
    assert not summary.grounded_fields(real, [turn("文字已更正。", "T1", 1.0)],
                                       trusted_fields=real)["goals"]


def test_model_cannot_retain_an_unverified_legacy_reference():
    entry = {"text": "我想搬去外地", "turn_ids": ["T999"], "ts": 999.0}
    rows = [turn("我想准备答辩开场。", "T10", 10.0)]

    def generate(previous, _rows, *, window_end_turn):
        assert previous["goals"] == []
        return {"goals": [entry]}

    with pytest.raises(ValueError, match="正文与来源不匹配"):
        summary.model_refine({"goals": [entry]}, rows, generate)


@pytest.mark.parametrize("candidate", [
    {},
    {"goals": [{"text": "我不想去公园", "turn_ids": ["T1", "missing"]}]},
    {"goals": [{"text": "我想去公园", "turn_ids": ["T1"]}]},
    {"goals": [{"text": "想去公园", "turn_ids": ["T1"]}]},
    {"goals": [{"text": "我不想去公园", "turn_ids": ["T2"]}]},
    {"goals": [{"text": "我不想去公园", "turn_ids": ["T1"]}] * 4},
    {"goals": [{"text": "想" * 70 + "用\u200b药", "turn_ids": ["T1"]}]},
    {"affect_trend": [{"text": "自述好转", "turn_ids": ["T1"]}]},
])
def test_model_rejects_invented_edited_or_excess_output(candidate):
    history = [
        turn("我不想去公园。", "T1", 1.0),
        turn("我想去爬山。", "T2", 2.0),
    ]
    with pytest.raises(ValueError):
        summary.model_refine(None, history, lambda *args, **kwargs: candidate)


def test_model_input_is_bounded_and_keeps_complete_latest_sentences():
    history = [
        turn(f"第{i}次汇报正待整理。" + ("说明文字比较长。" * 200), f"T{i}", float(i))
        for i in range(1, 105)
    ]

    def generate(_old, rows, *, window_end_turn):
        assert 0 < len(rows) <= summary.MODEL_MAX_ROWS
        assert sum(len(row["text"].encode("utf-8")) for row in rows) <= summary.MODEL_MAX_INPUT_BYTES
        assert all(len(row["text"].encode("utf-8")) <= summary.MODEL_MAX_TURN_BYTES for row in rows)
        assert rows[-1]["turn_id"] == window_end_turn == "T104"
        assert set(rows[-1]["text"].splitlines()) == {"说明文字比较长"}
        return {"last_stop": [{"text": "说明文字比较长", "turn_ids": ["T104"]}]}

    assert summary.model_refine(None, history, generate, window_end_turn="T104")["last_stop"][0]["ts"] == 104.0


def test_model_skips_call_when_no_user_text_survives_privacy_filter():
    def generate(*args, **kwargs):
        pytest.fail("没有可用用户原话时不应请求模型")

    fields = summary.model_refine(None, [turn("我想伤害自己。", "T1", 1.0)], generate)
    assert not any(fields.values())


def test_summary_adapter_uses_existing_model_transport_with_short_timeout():
    recorded = []

    def transport(request, *, timeout):
        recorded.append((json.loads(request.data), timeout))
        body = {"choices": [{"message": {"content": '{"goals": []}'}}]}
        return io.BytesIO(json.dumps(body).encode("utf-8"))

    provider = ChatProvider("http://127.0.0.1/chat/completions", "test-model", timeout=20, transport=transport)
    result = provider.summarize({}, [], window_end_turn=None)
    assert result == {"goals": []}
    (payload, timeout), = recorded
    assert payload["model"] == "test-model"
    assert "turn_ids" in payload["messages"][0]["content"]
    assert json.loads(payload["messages"][1]["content"]) == {"previous": {}, "history": [], "window_end_turn": None}
    assert 0 < timeout <= 4


def test_tier_boundaries_pin_turn_seq_not_message_count():
    assert summary.tier_for(39) == "full"
    assert summary.tier_for(40) == "window40"
    assert summary.tier_for(150) == "window40"
    assert summary.tier_for(151) == "retrieval"
    history = [turn(f"第{i}轮", f"T{i}", float(i)) for i in range(60)]
    assert len(summary.select_history(history, "full")) == 60
    assert len(summary.select_history(history, "window40")) == 40
    assert len(summary.select_history(history, "retrieval")) == 20


def test_store_round_trip_is_session_scoped_and_deletable(tmp_path):
    store = MemoryStore(tmp_path / "summary.sqlite")
    fields = summary.extract([turn("下周五我要答辩，想准备一下开场。", "T5", 5.0)])
    saved = store.save_summary("user-a", "session-1", fields,
                               window_end_turn="T5", source_count=5)
    assert saved["revision"] == 1
    same = store.save_summary("user-a", "session-1", fields,
                              window_end_turn="T5", source_count=5)
    assert same["revision"] == 1
    changed = store.save_summary("user-a", "session-1",
                                 summary.extract([turn("下周五我要答辩，想准备开场和结尾。", "T6", 6.0)]),
                                 window_end_turn="T6", source_count=6)
    assert changed["revision"] == 2
    assert store.read_summary("user-a", "session-1")["fields"]["goals"]
    assert store.read_summary("user-b", "session-1") is None
    assert store.read_summary("user-a", "session-2") is None
    store.delete_summary("user-a", "session-1")
    assert store.read_summary("user-a", "session-1") is None
    store.close()


def test_store_rejects_bytes_bad_keys_and_oversize_provenance(tmp_path):
    store = MemoryStore(tmp_path / "invalid.sqlite")
    with pytest.raises(DomainError) as bad_bytes:
        store.save_summary("user-a", "s", {"people": b"x"})
    assert bad_bytes.value.status == 400
    with pytest.raises(DomainError):
        store.save_summary("user-a", "s", {"not_a_field": []})
    huge = {"people": [{"text": "朋友", "turn_ids": ["T" * 2000], "ts": 1.0}] * 3}
    with pytest.raises(DomainError):
        store.save_summary("user-a", "s", huge)
    store.close()
