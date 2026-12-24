"""B003 / T013–T016：长对话等待（中停奖励、endpoint 抵扣、否定/转述保护、分段拼接）。"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # tests/conversation → 仓库根
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from conversation.turn_taking import (  # noqa: E402
    UtteranceBuffer,
    hold_ms,
    merge_segments,
)


def test_t013_mid_pause_bonus_once_and_cap():
    for run in range(10):
        # 12 秒有声：中性 1600；799ms 不算中停；800ms 加 300 一次。
        assert hold_ms(12000) == 1600
        assert hold_ms(12000, pause_history_ms=(799,)) == 1600
        assert hold_ms(12000, pause_history_ms=(800,)) == 1900
        # 两次 800ms 只加一次，不重复累计。
        assert hold_ms(12000, pause_history_ms=(800, 800)) == 1900
        assert hold_ms(12000, pause_history_ms=(799, 800, 800)) == 1900
        # 65 秒带中停和尾语“然后”：2200+300+600=3100，封顶 3000。
        assert hold_ms(65000, pause_history_ms=(800,), tail_text="然后") == 3000
        assert hold_ms(65000, pause_history_ms=(800, 900, 1000), tail_text="然后") == 3000
        assert hold_ms(65000, pause_history_ms=(800,), tail_text="然后，") == 3000
        # 无中停时不加 300；低于上限。
        assert hold_ms(65000, tail_text="然后") == 2800
        assert hold_ms(12000, pause_history_ms=(700, 750)) == 1600


def test_t014_endpoint_elapsed_boundary_and_resume_invalidates_old_timer():
    for run in range(20):
        last_voice = 1.0
        arrival = last_voice + 0.7  # 尾静音 700ms 时 final 到
        buf = UtteranceBuffer()
        u = buf.begin(now=last_voice - 5.0, input_id="A1", turn_id="turn-1")
        u.add("今天有点累", now=arrival, voiced_ms=5000, last_voice_at=last_voice)
        # 末音后 899ms：只剩 1ms，不提交；900ms 整：提交恰好一次。
        assert buf.due(last_voice + 0.899) is False
        assert u.wait_ms(last_voice + 0.899) == 1
        assert buf.due(last_voice + 0.900) is True
        item = buf.take()
        assert item == ("A1", "今天有点累", "turn-1")
        assert buf.take() is None
        assert buf.due(last_voice + 1.2) is False

        # 续说组：末音后 850ms 继续（旧截止前 50ms），旧计时器不得提交。
        buf2 = UtteranceBuffer()
        u2 = buf2.begin(now=last_voice - 5.0, input_id="A2", turn_id="turn-2")
        u2.add("今天有点累", now=arrival, voiced_ms=5000, last_voice_at=last_voice)
        assert buf2.due(last_voice + 0.85) is False
        u2.add("还有我想", now=last_voice + 0.85, voiced_ms=400,
               last_voice_at=last_voice + 0.85)
        # 原截止（末音后 900ms）已因续说后移，不得提交。
        assert buf2.due(last_voice + 0.899) is False
        assert buf2.due(last_voice + 0.900) is False
        assert u2.last_voice_at == last_voice + 0.85
        # 新截止 = 新末音 + 900ms。
        assert buf2.due(last_voice + 0.85 + 0.899) is False
        assert buf2.due(last_voice + 0.85 + 0.900) is True
        item2 = buf2.take()
        assert item2 is not None and item2[0] == "A2"
        assert item2[1] == "今天有点累，还有我想"
        assert buf2.take() is None


def test_t015_negated_and_reported_done_not_explicit_merge_one_turn():
    phrases = ("我还没说完", "他说我说完了")
    for run in range(10):
        phrase = phrases[run % 2]
        # 否定/转述保护：不能按明确结束立即提交。
        assert hold_ms(5000, tail_text=phrase) == 900
        assert hold_ms(5000, tail_text=phrase + "。") == 900
        # 对照：本人明确说完了仍为 0。
        assert hold_ms(5000, tail_text="我说完了") == 0
        assert hold_ms(5000, tail_text="他说完了") == 900

        last_voice = 1.0
        buf = UtteranceBuffer()
        u = buf.begin(now=last_voice - 5.0, input_id="A1", turn_id="T1")
        u.add(phrase, now=last_voice, voiced_ms=5000, last_voice_at=last_voice)
        assert buf.due(last_voice) is False  # 旧行为 hold=0 会立即提交
        assert buf.due(last_voice + 0.4) is False
        # 400ms 后继续“还有个问题”：合并为同一轮。
        u.add("还有个问题", now=last_voice + 0.4, voiced_ms=600,
              pause_ms=400, last_voice_at=last_voice + 0.4)
        assert buf.due(last_voice + 0.899) is False
        assert buf.due(last_voice + 0.900) is False  # 旧截止不提交
        assert buf.due(last_voice + 0.4 + 0.899) is False
        assert buf.due(last_voice + 0.4 + 0.900) is True
        item = buf.take()
        assert item is not None and item[0] == "A1"
        assert phrase in item[1] and item[1].endswith("还有个问题")
        assert buf.take() is None  # 只提交 1 轮
        assert u.last_voice_at == last_voice + 0.4
        assert not any(p >= 800 for p in u.pause_history_ms)


def test_t016_segmented_asr_keeps_number_unit_and_dedupes_repeat():
    assert merge_segments(["下午3", "点开会", "开会", "我说完了"]) == "下午3点开会，我说完了"
    for run in range(10):
        buf = UtteranceBuffer()
        u = buf.begin(now=0.0, input_id="A3", turn_id="T3")
        u.add("下午3", now=1.0, voiced_ms=1000, last_voice_at=1.0)
        assert buf.due(1.2) is False
        u.add("点开会", now=2.0, voiced_ms=1000, last_voice_at=2.0)
        assert u.text == "下午3点开会"  # 数字与单位之间不得插逗号
        assert buf.due(2.2) is False
        u.add("开会", now=2.8, voiced_ms=700, last_voice_at=2.8)
        assert u.text == "下午3点开会"  # 重合的“开会”仅保留一次
        assert buf.due(2.9) is False
        u.add("", now=3.0, voiced_ms=0, last_voice_at=3.0)  # 空片段不产生空轮
        assert u.text == "下午3点开会"
        u.add("我说完了", now=3.5, voiced_ms=500, last_voice_at=3.5)
        assert u.text == "下午3点开会，我说完了"
        assert buf.due(3.5) is True
        item = buf.take()
        assert item == ("A3", "下午3点开会，我说完了", "T3")
        assert buf.take() is None
        assert item[1].count("开会") == 1 and "下午3点" in item[1]
