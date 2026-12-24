"""B002 / T011–T012：有声时长按样点总数换算、hold 等待与尾语口径。"""

from __future__ import annotations

import struct
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # tests/voice → 仓库根
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from conversation.turn_taking import HoldPolicy, Utterance, hold_ms  # noqa: E402
from voice.asr import open_stream  # noqa: E402

SILENCE = bytes(640)  # 20 ms @ 16 kHz s16le 静音


def _pcm(level: int, samples: int = 320) -> bytes:
    """交替 ±level 的 20 ms 整帧，RMS = level/32768。"""
    frame = struct.pack("<h", level) + struct.pack("<h", -level)
    return frame * (samples // 2)


class QuietBackend:
    name = "quiet"
    model_version = "test"

    def warmup(self) -> str:
        return self.model_version

    def reset(self) -> None:
        pass

    def accept(self, pcm: bytes) -> str:
        return ""

    def finish(self) -> str:
        return "测试语句。"

    def close(self) -> None:
        pass


def _run_voiced_ms(ms: int) -> list:
    voiced_frames = ms // 20
    segments: list = []
    stream = open_stream(
        "t011",
        lambda *args: None,
        backend=QuietBackend(),
        on_segment=segments.append,
        vad_threshold=0.01,
        min_speech_ms=120,
        pre_roll_ms=150,
        end_silence_ms=700,
        max_segment_ms=70_000,
        max_backlog_ms=70_000,
    )
    frames = [SILENCE] * 10 + [_pcm(1000)] * voiced_frames + [SILENCE] * 35
    for seq, pcm in enumerate(frames):
        stream.feed(pcm, seq, seq * 20)
    assert stream.flush(10.0)
    stream.close()
    return segments


def test_t011_voiced_ms_and_hold_exact_at_boundaries():
    # T011：前置 200 ms 静音 + 20 ms 整帧有效语音；9980/10000 与 59980/60000 两侧等号。
    cases = [
        (9980, 900),
        (10000, 1600),
        (59980, 1600),
        (60000, 2200),
    ]
    table = []
    for run in range(10):
        ms, expected_hold = cases[run % len(cases)]
        segments = _run_voiced_ms(ms)
        assert len(segments) == 1, f"run {run}: {segments}"
        seg = segments[0]
        frames = ms // 20
        assert seg.voiced_ms == ms, (
            f"run {run}: {ms}ms 被计成 {seg.voiced_ms}ms（少计120ms或计入静音）"
        )
        assert hold_ms(seg.voiced_ms) == expected_hold, (
            f"run {run}: hold {hold_ms(seg.voiced_ms)} != {expected_hold}"
        )
        assert seg.onset_t_ms == 200, f"run {run}: 起点应为首个有声帧，前置静音不计"
        assert seg.last_voice_t_ms == 200 + (frames - 1) * 20
        assert seg.end_t_ms == 200 + (frames - 1) * 20 + 700
        table.append((ms, seg.voiced_ms, hold_ms(seg.voiced_ms), expected_hold))
    assert table[0][1] == 9980 and table[1][1] == 10000
    assert table[2][1] == 59980 and table[3][1] == 60000


def test_t012_hold_table_and_endpoint_trailing_once():
    # T012：短句已说 5 秒；固定时钟表 + 显式结束；endpoint 尾静音只抵扣一次。
    rows = [
        ("我想说一下这件事", False, 900),
        ("你觉得呢？", False, 600),
        ("你觉得呢", False, 600),
        ("因为", False, 1500),
        ("因为，", False, 1500),
        ("我说完了。", False, 0),
        ("我说完了", False, 0),
        ("我想说一下这件事", True, 0),
    ]
    for run in range(10):
        for text, explicit_end, expected in rows:
            got = hold_ms(5000, tail_text=text, explicit_end=explicit_end)
            assert got == expected, f"run {run}: {text!r} end={explicit_end} -> {got} != {expected}"
        # 规范表其余两行：12 s 两次 ≥800ms 中停 → 1900；65 s 中停+“然后” → 3000。
        assert hold_ms(12000, pause_history_ms=(800, 1500), tail_text="后来他走了") == 1900
        assert hold_ms(12000, pause_history_ms=(800,), tail_text="后来他走了") == 1900
        assert hold_ms(65000, pause_history_ms=(900,), tail_text="然后") == 3000
        # 固定时钟表：final 到达时 endpoint 已静音 700ms，只抵扣一次。
        for text, expected_wait in (("我想说一下这件事", 200), ("你觉得呢？", 0), ("我说完了", 0)):
            u = Utterance(input_id="A1", started_at=8.0)
            u.add(text, now=10.0, voiced_ms=5000, last_voice_at=9.3)
            assert u.wait_ms(10.0) == expected_wait, (
                f"run {run}: {text!r} wait {u.wait_ms(10.0)} != {expected_wait}"
            )
        # 未到末有声时不得提前提交：真实末有声在 9.3s，now=9.0 时应仍剩满 hold。
        u = Utterance(input_id="A2", started_at=7.0)
        u.add("我想说一下这件事", now=9.3, voiced_ms=5000, last_voice_at=9.3)
        assert u.wait_ms(9.3) == 900
        assert u.wait_ms(10.2) == 0
        assert HoldPolicy().short_ms == 900
