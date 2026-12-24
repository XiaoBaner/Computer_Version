"""B002 / T010：ASR 流代次队列在入队与出队两端作废旧流回调。"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # tests/integration → 仓库根
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from app.transport import AsrEpochQueue  # noqa: E402


def test_t010_asr_epoch_queue_checks_enqueue_and_dequeue():
    q = AsrEpochQueue()
    a = q.open()
    assert a == 1 and q.epoch == 1
    assert q.put(a, "transcript", ("A", "旧稿", False)) is True
    # 切到 B：队列里遗留的 A 事件在消费端被丢弃，迟到的 A 事件在入队端被拒。
    b = q.open()
    assert b == 2 and b != a
    assert q.put(a, "error", ("ASR_UNAVAILABLE", "旧错误", True)) is False
    assert q.take() is None
    assert q.put(b, "transcript", ("B", "新一句", True)) is True
    assert q.put(a, "segment", ("旧段",)) is False
    assert q.take() == (2, "transcript", ("B", "新一句", True))
    assert q.take() is None
    q.invalidate()
    assert q.epoch == 0
    assert q.put(b, "speech", (True, 0, 0.5)) is False
    assert q.take() is None
    assert q.put(0, "error", ("OLD", "", True)) is False
    assert q.take() is None
    # 作废后重新打开必须拿到新的代次号，旧回调永不复用。
    c = q.open()
    assert c == 3 and q.put(b, "segment", ("旧段",)) is False
    assert q.put(a, "segment", ("旧段",)) is False
    assert q.put(c, "speech", (True, 20, 0.5)) is True
    assert q.take() == (3, "speech", (True, 20, 0.5))
