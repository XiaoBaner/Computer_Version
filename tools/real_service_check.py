"""Optional smoke check against real LLM/TTS services (never run in CI by default).

Requires explicit environment configuration; prints timings only, never tokens or
audio payloads. Real microphone/ASR/camera/GPU acceptance still needs the manual
checklist in docs/pr67-delivery.md.
"""
from __future__ import annotations

import json
import os
import sys
import time


def main() -> int:
    from conversation.provider import ChatProvider
    from app.media import Media

    provider = ChatProvider.from_environment()
    if provider is None:
        print("SKIP LLM: LLM_BASE_URL/LLM_MODEL or CONVERSATION_* is not configured", file=sys.stderr)
        llm_ok = False
    else:
        context = {
            "text": "今天有点累，想找人说说话。", "history": [], "reply_mode": "brief",
            "reply_style": {"max_sentences": 3, "max_questions": 1},
            "strategy": {"tone": "gentle"},
        }
        started = time.monotonic()
        first = None
        chunks = []
        for chunk in provider.generate_stream(context):
            if first is None:
                first = time.monotonic() - started
            chunks.append(chunk)
        text = "".join(chunks)
        elapsed = time.monotonic() - started
        if not text.strip():
            print("FAIL LLM: empty streamed reply", file=sys.stderr)
            return 1
        print(json.dumps({"service": "llm", "firstTokenMs": round(first * 1000),
                          "totalMs": round(elapsed * 1000), "chars": len(text)}, ensure_ascii=False))
        llm_ok = True

    import logging
    media = Media.from_environment(logging.getLogger("real-service-check"))
    if media.synthesize is None or not media.voices:
        print("SKIP TTS: PSYCHE_TTS_BACKEND / voice configuration is not available", file=sys.stderr)
        tts_ok = False
    else:
        voice = media.voices[0]["id"]
        started = time.monotonic()
        first = None
        total = 0
        rate = None
        try:
            for pcm, hz in media.synthesize("你好，我在这里。", "neutral", lambda: False,
                                            speech_rate=1.0, voice=media.cloud_voice(voice)):
                if first is None:
                    first = time.monotonic() - started
                if not isinstance(pcm, bytes) or len(pcm) % 2 or hz not in (16000, 22050, 24000):
                    raise ValueError("invalid PCM")
                total += len(pcm)
                rate = hz
        except Exception as exc:
            print(f"FAIL TTS: {type(exc).__name__}: {exc}", file=sys.stderr)
            return 1
        if not total:
            print("FAIL TTS: no PCM returned", file=sys.stderr)
            return 1
        print(json.dumps({"service": "tts", "voice": voice, "firstPacketMs": round(first * 1000),
                          "totalMs": round((time.monotonic() - started) * 1000),
                          "bytes": total, "sampleRate": rate}, ensure_ascii=False))
        tts_ok = True

    if not llm_ok or not tts_ok:
        print("Real-service check incomplete: configure both LLM and TTS before running.", file=sys.stderr)
        return 2
    print("OK: real LLM stream + real TTS preview responded. This does not replace ASR/mic/camera/GPU acceptance.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
