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

# 白名单角色的显示名与允许的表达差异。只向模型提供这三个安全字段，
# 不包含照片、文件名、设备信息或其他形象素材元数据。
ROLE_PROFILES = {
    "psyche": {
        "id": "psyche",
        "name": "普绪喀",
        "expression": "温和、不评判，先接住对方刚说的内容，再自然往下走，不替对方下结论。",
    },
    "lin": {
        "id": "lin",
        "name": "林",
        "expression": "沉稳、少言，句子简短克制，认真听对方说，不抢话也不堆砌安慰。",
    },
    "tang": {
        "id": "tang",
        "name": "小棠",
        "expression": "好奇、直率，语气明快；只在 reply_style.max_questions 大于零时才可以提问。",
    },
    "he": {
        "id": "he",
        "name": "小禾",
        "expression": "保留名称“小禾”，使用中性、自然、尊重的默认表达，不擅自添加身世、经历或关系。",
    },
    "yu": {
        "id": "yu",
        "name": "知屿",
        "expression": "保留名称“知屿”，使用中性、自然、尊重的默认表达，不擅自添加身世、经历或关系。",
    },
    "qiu": {
        "id": "qiu",
        "name": "秋棠",
        "expression": "保留名称“秋棠”，使用中性、自然、尊重的默认表达，不擅自添加身世、经历或关系。",
    },
    "custom": {
        "id": "custom",
        "name": "自定义形象",
        "expression": "仅指用户选择的自定义形象，温和尊重；不以照片人物本人身份发言，不推断照片人物身份、年龄或病情",
    },
}


def role_profile(role: str | None) -> dict[str, str] | None:
    """Return a copy of the safe whitelist profile for generation/review context."""
    if not isinstance(role, str) or role not in ROLE_PROFILES:
        return None
    return dict(ROLE_PROFILES[role])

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
