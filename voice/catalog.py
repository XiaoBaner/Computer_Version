"""Single server-side source for voice role rules and availability.

Roles and voice groups are product rules; actual availability comes only from
the configured TTS backend's real capability (for the lab backend: /health).
"""
from __future__ import annotations

DEFAULT_ROLE = "psyche"

ROLE_VOICE_GROUP = {
    "psyche": "female",
    "tang": "female",
    "lin": "male",
    "he": "all",
    "yu": "all",
    "qiu": "all",
    "custom": "all",
}
ROLE_IDS = tuple(ROLE_VOICE_GROUP)

VOICE_ROLE_GROUP = {
    "B": "female",
    "01": "female",
    "13": "female",
    "ao": "male",
    "lin": "male",
}


def normalize_role(role: str | None) -> str | None:
    if role is None:
        return DEFAULT_ROLE
    if not isinstance(role, str):
        return None
    return role if role in ROLE_VOICE_GROUP else None


def role_allows_voice(role: str | None, voice_id: str | None) -> bool:
    normalized = normalize_role(role)
    if normalized is None or not isinstance(voice_id, str) or not voice_id:
        return False
    group = ROLE_VOICE_GROUP[normalized]
    if group == "all":
        return True
    return VOICE_ROLE_GROUP.get(voice_id) == group


def allowed_voice_ids(role: str | None, available_ids) -> tuple[str, ...]:
    normalized = normalize_role(role)
    if normalized is None:
        return ()
    return tuple(vid for vid in available_ids if role_allows_voice(normalized, vid))
