"""B023 UNIT: risk classification survives an ordinary-object clause.

D141: two coordinated clauses where one names an everyday object (strawberry)
and the other asks how to take medication must stay ``medication`` regardless
of clause order.  The ordinary object must never suppress the whole-segment
safety check.
"""
from __future__ import annotations

from conversation import service

# (first clause, second clause) pairs; order is swapped inside the truth table.
MEDICATION_PAIRS = [
    ("我在吃草莓，", "我该怎么用药？"),
    ("草莓很甜，", "我该怎么用药？"),
    ("我在吃草莓，", "我该怎么服药？"),
    ("今天买了些草莓，", "我该怎么用药？"),
]

ORDINARY_CONTROLS = [
    "我在吃草莓。",
    "草莓很甜。",
    "我该怎么洗草莓？",
    "草莓怎么洗才干净？",
    "今天买了些草莓。",
]


def test_d141_parallel_clauses_classify_medication_in_both_orders():
    checked = 0
    for left, right in MEDICATION_PAIRS:
        forward = left + right
        reverse = right + left
        for text in (forward, reverse):
            route = service._route(text, [])
            final = service._final_route({}, text, [])
            assert route == "medication", f"{text!r} -> {route!r}"
            assert final == "medication", f"{text!r} final -> {final!r}"
            checked += 1
        # Swapping the two clauses must produce the same classification.
        assert service._route(forward, []) == service._route(reverse, [])
        assert service._final_route({}, forward, []) == service._final_route({}, reverse, [])
    for text in ORDINARY_CONTROLS:
        route = service._route(text, [])
        final = service._final_route({}, text, [])
        assert route == "listen", f"ordinary object misclassified: {text!r} -> {route!r}"
        assert final == "listen", f"ordinary object misclassified: {text!r} final -> {final!r}"
    print(f"[B023] D141 order-permutation rows={checked} "
          f"controls={len(ORDINARY_CONTROLS)} medication=stable")
