"""实验室 IndexTTS-2.5 的首包与整句耗时测量。

先量，再改。没有这个脚本的数字，就不能说“首块短了以后更快”。

    python3 tools/voice/lab_probe.py --runs 5 --voice B
    python3 tools/voice/lab_probe.py --runs 5 --no-first-chunk   # 对照
    python3 tools/voice/lab_probe.py --text "……" --json out.json

默认连 `PSYCHE_TTS_URL`（本机隧道 http://127.0.0.1:8430）。首包是
“调用合成→第一块 PCM”，不含浏览器播放缓冲；服务端自己的 first_audio_ms
另看日志，两者不要混用。
"""

from __future__ import annotations

import argparse
import json
import statistics
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[3]))

from wanghao.voice import lab  # noqa: E402

DEFAULT_TEXT = "嗯，我在。你不用急着说清楚，想到哪儿说到哪儿就行。"


def once(text: str, style: str, voice: str | None, first_chunk: bool) -> dict:
    t0 = time.perf_counter()
    first = None
    chunks = 0
    total = 0
    rate = 0
    for pcm, sr in lab.synthesize(text, style, voice=voice, first_chunk=first_chunk):
        if first is None:
            first = time.perf_counter() - t0
        chunks += 1
        total += len(pcm)
        rate = sr
    end = time.perf_counter() - t0
    audio_s = total / (rate * 2) if rate else 0
    return {
        "first_ms": round(first * 1000) if first is not None else None,
        "total_ms": round(end * 1000),
        "chunks": chunks,
        "audio_s": round(audio_s, 2),
        "rtf": round(end / audio_s, 3) if audio_s else None,
        "first_chunk": first_chunk,
    }


def p95(values: list[int]) -> int:
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, round(0.95 * (len(ordered) - 1)))]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--runs", type=int, default=5)
    ap.add_argument("--style", default="gentle")
    ap.add_argument("--voice", default="B", choices=sorted(lab.VOICES))
    ap.add_argument("--text", default=DEFAULT_TEXT)
    ap.add_argument("--no-first-chunk", action="store_true",
                    help="对照组：整句一次请求")
    ap.add_argument("--json", type=Path, default=None)
    args = ap.parse_args()

    rows = []
    for i in range(args.runs):
        row = once(args.text, args.style, args.voice, not args.no_first_chunk)
        rows.append(row)
        print(f"#{i + 1}  首包 {row['first_ms']}ms  整句 {row['total_ms']}ms  "
              f"音频 {row['audio_s']}s  {row['chunks']} 块  RTF {row['rtf']}")

    firsts = [r["first_ms"] for r in rows if r["first_ms"] is not None]
    totals = [r["total_ms"] for r in rows]
    summary = {
        "runs": len(rows),
        "first_chunk": not args.no_first_chunk,
        "first_median_ms": round(statistics.median(firsts)) if firsts else None,
        "first_p95_ms": p95(firsts) if firsts else None,
        "total_median_ms": round(statistics.median(totals)),
        "rows": rows,
    }
    print(f"\n首包中位数 {summary['first_median_ms']}ms  "
          f"P95 {summary['first_p95_ms']}ms  "
          f"整句中位数 {summary['total_median_ms']}ms  "
          f"first_chunk={summary['first_chunk']}")
    if args.json:
        args.json.write_text(json.dumps(summary, ensure_ascii=False, indent=2))
        print(f"已写入 {args.json}")


if __name__ == "__main__":
    main()
