"""Aggregate per-turn TTS timing evidence (P50/P95, samples, failures).

    python tools/tts_report.py instance/timing.jsonl

No text or audio is stored in the log; this only reads ids and milliseconds.
"""

from __future__ import annotations

import json
import sys
from collections import defaultdict
from pathlib import Path


def percentile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    data = sorted(values)
    if len(data) == 1:
        return data[0]
    position = (len(data) - 1) * q
    low = int(position)
    high = min(low + 1, len(data) - 1)
    return data[low] + (data[high] - data[low]) * (position - low)


def summary(label: str, values: list[float], unit: str = "ms") -> str:
    if not values:
        return f"{label}: 0 个样本"
    p50 = percentile(values, 0.50)
    p95 = percentile(values, 0.95)
    return (f"{label}: n={len(values)}  P50={p50:.0f}{unit}  "
            f"P95={p95:.0f}{unit}  max={max(values):.0f}{unit}")


def main(argv: list[str]) -> int:
    path = Path(argv[1] if len(argv) > 1 else "instance/timing.jsonl")
    if not path.is_file():
        print(f"找不到 {path}；先跑一轮对话再汇总。")
        return 2
    buckets: dict[str, list[float]] = defaultdict(list)
    failures: dict[str, int] = defaultdict(int)
    estimated = 0
    turn_first: dict[str, float] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        try:
            item = json.loads(line)
        except json.JSONDecodeError:
            continue
        event = item.get("event")
        if event == "transport_first_audio":
            buckets["服务端每句首块（text→send）"].append(item["after_publish_ms"])
            turn = item.get("turn_id") or item.get("request_id")
            if turn:
                turn_first[turn] = min(turn_first.get(turn, float("inf")),
                                       item["after_publish_ms"])
        elif event == "playback" and item.get("state") == "started":
            if isinstance(item.get("queue_ms"), (int, float)):
                buckets["浏览器排队（text→开口）"].append(item["queue_ms"])
            if isinstance(item.get("first_sound_ms"), (int, float)):
                buckets["浏览器首声（text→first signal）"].append(item["first_sound_ms"])
        elif event == "playback" and item.get("state") == "cancelled":
            if item.get("measured") is True and isinstance(item.get("stopped_ms"), (int, float)):
                buckets["打断停声（request→silence）"].append(item["stopped_ms"])
            elif item.get("measured") is False:
                estimated += 1
        elif event in {"audio_timeout", "executor_error"}:
            failures[event] += 1
    print(summary("服务端每轮首块（text→send）", list(turn_first.values())))
    for label in ("服务端每句首块（text→send）", "浏览器排队（text→开口）",
                  "浏览器首声（text→first signal）", "打断停声（request→silence）"):
        print(summary(label, buckets.get(label, [])))
    print(f"未计入实测分位的停声（输出时钟不可用）: {estimated} 条")
    if failures:
        print("失败/超时: " + ", ".join(f"{k}={v}" for k, v in sorted(failures.items())))
    else:
        print("失败/超时: 0")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
