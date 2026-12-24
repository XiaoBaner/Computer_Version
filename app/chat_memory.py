"""Map explicit chat consent and approved drafts to the existing memory store."""

from conversation import memory_intent, service
from conversation.memory import DomainError, digest, preference_slot


def explicit_item(text):
    return memory_intent.explicit_excerpt(text)


def _revoke_target(user_id, value):
    """Locate the single saved address record the user just asked to withdraw."""
    if not value:
        return None
    try:
        records = service.list_memories(user_id)
    except DomainError as exc:
        if exc.status != 503:
            raise
        return None
    matches = [
        item for item in records
        if preference_slot("preference", item["text"], None) == "address_name"
        and value in item["text"]
    ]
    return matches[0] if len(matches) == 1 else None


def memory_event(ctx, text, draft):
    intent = memory_intent.parse_memory_intent(text)
    if intent.action == "revoke":
        target = _revoke_target(ctx["user_id"], intent.value)
        if target is None:
            return None
        return "memory.revoke", {
            "memory_id": target["memory_id"], "kind": target["kind"], "text": target["text"],
        }
    explicit = ((intent.kind, intent.value)
                if intent.action == "save" and intent.authorized else None)
    if explicit is None:
        # Questions, quoted speech, emotional statements and negations never
        # persist a model-proposed draft.  Only an explicit remember directive
        # or an explicit request to prepare an unconfirmed draft card may keep
        # the draft flow; even then the draft stays pending until confirmation.
        pending_request = (intent.action == "ordinary"
                           and memory_intent.pending_draft_request(text))
        if (intent.action != "remember" and not pending_request) or draft is None:
            return None
        user, sid, turn = (ctx["user_id"], ctx["session_id"], ctx["turn_id"])
        common = {"session_id": sid, "source_turn_id": turn}
        service.record_source(ctx, text)
        proposal = service.apply_memory(user, dict(
            common, op="propose", request_id=digest(sid, turn, "propose"), **draft,
        ))
        return "memory.propose", dict(
            draft_id=proposal["draft_id"], source_turn_id=turn, **draft,
        )
    user, sid, turn = (ctx["user_id"], ctx["session_id"], ctx["turn_id"])
    common = {"session_id": sid, "source_turn_id": turn}
    kind, value = explicit
    service.record_source(ctx, text, save_authorized=True, authorized_text=value)
    record = service.apply_memory(user, dict(
        common, op="save", request_id=digest(sid, turn, "save"), kind=kind, value=value,
    ))
    return "memory.saved", {"memory_id": record["memory_id"], "kind": record["kind"]}
