"""B022 UNIT: visual pacing gate truth table and no pacing change for invalid hints."""
import pytest

from conversation import service, strategy
from conversation.memory import MemoryStore


def visual(*, quality="good", age_ms=120, source="blendshape-au-v2",
           confidence=0.6, arousal=0.82):
    affect = {"valence": -0.2, "arousal": arousal, "confidence": confidence}
    if source is not None:
        affect["source"] = source
    return {"quality": quality, "age_ms": age_ms, "affect": affect}


INVALID_HINTS = [
    ("quality_low", visual(quality="low")),
    ("age_1501", visual(age_ms=1501)),
    ("no_source", visual(source=None)),
    ("low_confidence", visual(confidence=0.39)),
]


@pytest.mark.parametrize("label,hint", INVALID_HINTS,
                         ids=[label for label, _ in INVALID_HINTS])
def test_d129_invalid_high_arousal_hint_returns_no_visual_delivery(label, hint):
    assert strategy.fresh_visual_affect(hint) is None
    assert strategy.visual_delivery(hint, "我想继续说。", "listen") is None
    assert strategy.visual_delivery(hint, "明天要汇报。", "practice") is None
    print(f"[B022] D129 invalid={label} hint={hint!r} delivery=None")


def test_d129_visual_gate_parameter_table_and_no_pacing_change(tmp_path):
    # Parameter table: age 0..1500 ms, confidence 0.4..1, arousal 0.65..1,
    # source blendshape-au-v2, quality good.  Only the edges are exercised.
    rows = [
        ("valid_control", visual(), "listen", "unhurried"),
        ("age_0", visual(age_ms=0), "listen", "unhurried"),
        ("age_1500", visual(age_ms=1500), "listen", "unhurried"),
        ("age_1501", visual(age_ms=1501), "listen", None),
        ("confidence_0_4", visual(confidence=0.4), "listen", "unhurried"),
        ("confidence_0_39", visual(confidence=0.39), "listen", None),
        ("arousal_0_65", visual(arousal=0.65), "listen", "unhurried"),
        ("arousal_0_64", visual(arousal=0.64), "listen", None),
        ("quality_low", visual(quality="low"), "listen", None),
        ("wrong_source", visual(source="other-model"), "listen", None),
        ("non_listening_route", visual(), "quiet", None),
    ]
    observed = []
    for label, hint, route, expected in rows:
        got = strategy.visual_delivery(hint, "我想继续说。", route)
        observed.append((label, route, got))
        assert got == expected, f"{label}: route={route} got={got!r} expected={expected!r}"

    # Invalid hints must not turn into self-report, safety routing or pacing.
    store = MemoryStore(tmp_path / "d129.sqlite")
    try:
        service.configure(store=store)
        for label, hint in INVALID_HINTS:
            ctx = {
                "user_id": "b022-d129", "session_id": "d129-session",
                "turn_id": f"R-{label}", "input_id": f"I-{label}",
                "background": {}, "history": [], "affect_state": hint,
                "decision_trace_sink": [],
            }
            outcome = service.respond(ctx, "我想继续说。", lambda: False)
            trace = ctx["decision_trace_sink"][-1]
            evidence = [ref for sentence in trace["sentences"]
                        for ref in sentence.get("available_evidence", [])
                        if ref.get("type") == "delivery_rule"]
            assert trace["rule"] == "listen", f"{label}: route={trace['rule']}"
            assert trace["rule"] not in {"safety_check", "safety_clarified",
                                         "urgent", "urgent_medical", "urgent_others"}
            assert "_visual_pacing" not in ctx, f"{label}: pacing leaked"
            assert service.speech_rate_factor(ctx, "我想继续说。") == 1.0
            assert trace["strategy"]["delivery_hint"] is None
            assert trace["strategy"]["speech_rate"] == "normal"
            assert not evidence, f"{label}: visual rule evidence leaked: {evidence}"
            assert outcome["sentences"] and outcome["memory_draft"] is None
    finally:
        service.configure()
        store.close()
    print(f"[B022] D129 gate_table={observed!r} invalid_cases={len(INVALID_HINTS)}")
