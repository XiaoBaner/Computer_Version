"""Independent labeled precision/recall checks for the capability self-denial gate."""
import json
from pathlib import Path

from conversation import service
from conversation.fixture_memory import DictMemoryStore
from conversation.sentence_buffer import sentence_units

CASES = json.loads(Path(__file__).with_name("capability_gate_cases.json").read_text(encoding="utf-8"))


def _ctx(history=None):
    return {"user_id": "demo", "session_id": "cap", "turn_id": "C1", "input_id": "I1",
            "background": {}, "history": list(history or [])}


def test_labeled_corpus_precision_and_recall_are_complete():
    tp = sum(1 for text in CASES["positives"] if service._capability_denial_text(text))
    fn = len(CASES["positives"]) - tp
    fp = sum(1 for text in CASES["negatives"] if service._capability_denial_text(text))
    tn = len(CASES["negatives"]) - fp
    precision = tp / (tp + fp) if tp + fp else 0.0
    recall = tp / (tp + fn) if tp + fn else 0.0
    assert (tp, fn, fp, tn) == (len(CASES["positives"]), 0, 0, len(CASES["negatives"]))
    assert precision == 1.0 and recall == 1.0


def test_full_respond_blocks_every_positive_and_never_emits_denial():
    for text in CASES["positives"]:
        candidate = {"intent": "listen", "voice_style": "gentle",
                     "sentences": [text], "memory_draft": None}
        service.configure(store=DictMemoryStore(), generator=lambda _c, c=candidate: dict(c),
                          reviewer=lambda _c, _cand: True)
        result = service.respond(_ctx(), "你能说话吗？", lambda: False)
        combined = "".join(result["sentences"])
        assert text not in combined, (text, combined)
        assert not service._capability_denial_text(combined), (text, combined)
        assert combined


def test_full_respond_keeps_every_negative_unchanged():
    for text in CASES["negatives"]:
        sentences = sentence_units(text)
        candidate = {"intent": "listen", "voice_style": "gentle",
                     "sentences": sentences, "memory_draft": None}
        service.configure(store=DictMemoryStore(), generator=lambda _c, c=candidate: dict(c),
                          reviewer=lambda _c, _cand: True)
        result = service.respond(_ctx(), "你接着说。", lambda: False)
        assert result["sentences"] == sentences, (text, result)
