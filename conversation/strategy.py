"""Server-side reply strategy and in-memory decision evidence."""

import logging
import re
from time import monotonic

logger = logging.getLogger("app.conversation")


_SELF_REPORT = re.compile(r"我(?:现在|其实|没有|并不|有点|很|感觉|觉得|心里)*(?:平静|放松|开心|高兴|难过|紧张|担心|害怕|难受|烦躁)")


def fresh_visual_affect(state):
    """Accept only a fresh, high-quality state from the server's visual pipeline."""
    if not isinstance(state, dict) or state.get("quality") != "good":
        return None
    received_at = state.get("at")
    age = state.get("age_ms")
    if "at" in state:
        if type(received_at) not in (int, float):
            return None
        age = (monotonic() - received_at) * 1000
    affect = state.get("affect")
    if (type(age) not in (int, float) or not 0 <= age <= 1500
            or not isinstance(affect, dict) or affect.get("source") != "blendshape-au-v2"):
        return None
    confidence = affect.get("confidence")
    arousal = affect.get("arousal")
    if (type(confidence) in (int, float) and .4 <= confidence <= 1
            and type(arousal) in (int, float) and 0 <= arousal <= 1):
        return affect
    return None


def visual_delivery(state, text, route):
    """Consume a fresh server-validated state only as an optional speaking cue."""
    if _SELF_REPORT.search(text) or route not in {"listen", "practice", "clarify"}:
        return None
    affect = fresh_visual_affect(state)
    if affect is not None and affect["arousal"] >= .65:
        return "unhurried"
    return None


def reply_strategy(text, route, style, rate, delivery_hint=None):
    scene, strategy, voice = "everyday", "respond", "neutral"
    if route in {"urgent", "urgent_medical", "urgent_others", "safety_check", "safety_clarified"}:
        scene, strategy, voice = "safety", "fixed_support", "check_in"
    elif route == "practice":
        scene, strategy, voice = "practice", "rehearse", "practice"
    elif route == "clarify":
        scene, strategy, voice = "uncertain", "clarify_one", "check_in"
    elif route == "quiet":
        scene, strategy, voice = "quiet", "leave_space", "gentle"
    elif re.search(r"只想(?:说|聊)|想让你听|心里很难受|我(?:有点|很)?(?:难过|紧张|担心|害怕|难受)", text):
        scene, strategy, voice = "sharing", "listen", "gentle"
    elif re.search(r"[?？]|怎么|如何|为什么", text):
        scene, strategy = "question", "answer"
    return {
        "scene": scene, "strategy": strategy, "voice_style": voice, "speech_rate": rate,
        "max_sentences": style["max_sentences"], "max_questions": style["max_questions"],
        "delivery_hint": delivery_hint,
    }


def trace_decision(ctx, started, route, reason, reply, model, *,
                   strategy=None, evidence=(), technique=None, fidelity="fixed"):
    """Record the decision without copying user text, camera data or credentials."""
    metadata = {
        "intent": reply["intent"],
        "technique_id": technique.id if technique else "reflective_listening",
        "technique_version": technique.version if technique else "builtin",
        "technique_reason": technique.reason if technique else "fixed_route",
        "technique_source": technique.source if technique else "rule",
        "technique_reviewed": technique is not None and technique.card is not None,
        "technique_confidence": None,
        "fidelity": fidelity,
        "reason": reason,
    }
    logger.info(
        "conversation route=%s intent=%s technique=%s version=%s selection=%s fidelity=%s reason=%s",
        route, metadata["intent"], metadata["technique_id"], metadata["technique_version"],
        metadata["technique_reason"], fidelity, reason,
    )
    output = ctx.get("decision_trace_sink")
    if output is None:
        return
    current = {"type": "rule", "id": "opening"} if route == "opening" else {
        "type": "user_turn", "id": ctx["turn_id"],
    }
    refs = [current, *evidence]
    output.append({
        **metadata,
        "turn_id": ctx["turn_id"], "rule": route, "outcome": reason, "model": model,
        "elapsed_ms": round((monotonic() - started) * 1000, 2),
        "strategy": strategy or {"scene": route, "strategy": "fixed", "voice_style": reply["voice_style"]},
        "sentences": [
            {"index": index, "available_evidence": refs} for index in range(len(reply["sentences"]))
        ],
        "basis": "reviewed_context" if reason == "approved" else "server_rule",
    })
