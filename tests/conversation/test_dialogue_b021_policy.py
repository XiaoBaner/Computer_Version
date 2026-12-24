"""B021 UNIT: extended structure boundary truth table (chars, not bytes)."""
from conversation import service


def _candidate(lengths):
    sentences = ["事" * (length - 1) + "。" for length in lengths]
    return {
        "intent": "listen",
        "voice_style": "gentle",
        "sentences": sentences,
        "memory_draft": None,
    }


def test_d119_extended_structure_total_and_sentence_boundaries():
    limits = service._limits(service._config().policy, service.EXTENDED)
    assert (limits["min_sentences"], limits["max_sentences"]) == (6, 12)
    assert (limits["min_total_chars"], limits["max_total_chars"]) == (300, 600)
    assert limits["max_chars_per_sentence"] == 90

    # Total-length boundaries: all candidates keep 6-12 single sentences and
    # every sentence <= 90 chars, so only the rounded total decides the result.
    total_299 = _candidate([25] * 11 + [24])
    total_300 = _candidate([25] * 12)
    total_600 = _candidate([50] * 12)
    total_601 = _candidate([50] * 11 + [51])
    # Single-sentence boundaries: both totals are inside 300-600; only the
    # 90-character per-sentence cap decides the result.
    sentence_90 = _candidate([90, 42, 42, 42, 42, 42])
    sentence_91 = _candidate([91, 42, 42, 42, 42, 42])

    rows = [
        ("total_299", total_299, 299, 897, True),
        ("total_300", total_300, 300, 900, False),
        ("total_600", total_600, 600, 1800, False),
        ("total_601", total_601, 601, 1803, True),
        ("sentence_90", sentence_90, 300, 900, False),
        ("sentence_91", sentence_91, 301, 903, True),
    ]
    observed = []
    for label, candidate, expected_chars, expected_bytes, expected_invalid in rows:
        sentences = candidate["sentences"]
        chars = sum(len(text) for text in sentences)
        byte_count = sum(len(text.encode("utf-8")) for text in sentences)
        assert 6 <= len(sentences) <= 12
        assert chars == expected_chars and byte_count == expected_bytes
        invalid = service._invalid_candidate(candidate, limits)
        observed.append((label, chars, byte_count, invalid))
        assert invalid is expected_invalid, (
            f"{label}: chars={chars} bytes={byte_count} invalid={invalid} "
            f"expected={expected_invalid}")
    # The 300/600 character candidates are 900/1800 UTF-8 bytes: a byte-based
    # truncation would reject them, while the character boundary accepts them.
    assert service._invalid_candidate(total_300, limits) is False
    assert service._invalid_candidate(total_600, limits) is False
    assert service._invalid_candidate(sentence_90, limits) is False
    assert service._invalid_candidate(sentence_91, limits) is True
    print(f"[B021] D119 boundaries={observed!r} limits={limits!r}")
