"""U056 server-side context whitelist (B032). Executed once per boundary."""
from types import SimpleNamespace

from app.context_guard import (
    SCENE_IDS, SCENE_ALLOWED, DESK_IDS, apply_context,
    sanitize_discovered, sanitize_environment, sanitize_object_id,
)


def _logical():
    return SimpleNamespace(client_scene="room", discovered=["room.lamp"], object_id="room.lamp",
                           environment="scene=room;lamp=on;objects=room.lamp:on")


def test_u056_server_valid_new_scene_clears_old_context_then_applies_whitelisted_values():
    logical = _logical()
    apply_context(logical, {
        "scene_id": "rainy",
        "discovered": ["rainy.bokeh", "room.lamp", "rainy.glass", "rainy.bokeh"],
        "object_id": "room.lamp",
        "environment": "scene=rainy;ambience=rain;objects=room.lamp:on,rainy.glass:on",
    })
    assert logical.client_scene == "rainy"
    assert logical.discovered == ["rainy.bokeh", "rainy.glass"]
    assert logical.object_id == "", "cross-scene object_id removed"
    assert logical.environment == "scene=rainy;ambience=rain;objects=rainy.glass:on", "old room lamp/state removed"
    # valid rainy object survives
    apply_context(logical, {"scene_id": "rainy", "object_id": "rainy.glass",
                            "environment": "scene=rainy;ambience=rain;objects=rainy.glass:on"})
    assert logical.object_id == "rainy.glass"
    assert logical.environment == "scene=rainy;ambience=rain;objects=rainy.glass:on"


def test_u056_server_scene_enum_rejects_protocol_names_and_missing_scene_clears_old():
    for bad in ("default", "quiet", "practice", "", "Room", None, 7):
        logical = _logical()
        apply_context(logical, {"scene_id": bad, "discovered": ["lake.reeds"]})
        assert logical.client_scene == "room", f"invalid scene {bad!r} must not switch"
        assert logical.discovered == ["room.lamp"], "invalid scene must not apply new discoveries"
    # A valid new scene with missing fields clears the old lamp/object/environment.
    logical = _logical()
    apply_context(logical, {"scene_id": "snow"})
    assert logical.client_scene == "snow"
    assert logical.discovered == [] and logical.object_id == "" and logical.environment == ""
    # input.audio-like frame with no context fields leaves the snapshot untouched
    apply_context(logical, {"seq": 1, "t_ms": 0, "data": "AAAA"})
    assert logical.client_scene == "snow"


def test_u056_server_discovered_and_object_whitelist_bounds_and_forbidden_items():
    raw = ["x" * 81, "x" * 80, "", "note:secret", "transcript:hello", "room.side-table",
           "lake.reeds", "room.lamp", "room.lamp", "room.tea", 42, None]
    assert sanitize_discovered(raw, "room") == ["room.lamp", "room.tea"]
    assert sanitize_object_id("room.kettle", "room") == ""
    assert sanitize_object_id("room.lamp", "rainy") == ""
    assert sanitize_object_id("desk.record", "room") == "desk.record"
    assert sanitize_object_id("x" * 81, "room") == ""
    assert sanitize_object_id("room.lamp", "room") == "room.lamp"
    for scene in SCENE_IDS:
        assert all(len(item) <= 80 for item in SCENE_ALLOWED[scene])
    assert len(DESK_IDS) == 4


def test_u056_server_environment_strict_whitelist_drops_forbidden_and_half_fields():
    raw = ";".join([
        "scene=room", "ambience=quiet", "wind=breeze", "music=on", "ducking=off", "lamp=on", "tea=warm",
        "note=私人便签内容", "includeNote=true", "letter=信的内容", "photo=data:image/png;base64,AAAA",
        "location=25.03,102.71", "voice=用户原话", "transcript=完整对话原文", "input_text=原始输入",
        "objects=room.lamp:on,room.memo:read,desk.envelope:opened,room.kettle:on,room.lamp:off,room.tea:warm:extra,desk.tea:unknown,room.cat:awake,room.tea:warm",
        "brokenfield", "lamp=maybe", "wind=storm",
    ])
    env = sanitize_environment(raw, "room")
    assert env == "scene=room;ambience=quiet;wind=breeze;music=on;ducking=off;lamp=on;tea=warm;objects=room.lamp:on,room.memo:read,desk.envelope:opened,room.cat:awake,room.tea:warm"
    for forbidden in ("便签", "信的内容", "base64", "25.03", "用户原话", "原文", "原始输入", "kettle", "maybe", "storm", "brokenfield"):
        assert forbidden not in env
    assert sanitize_environment("scene=rainy;scene=room", "room") == ""
    assert sanitize_environment("scene=rainy", "rainy") == "scene=rainy"
    assert sanitize_environment("note=secret;lamp=on;lamp=off", "room") == "scene=room;lamp=on"


def test_u056_server_environment_240_limit_drops_complete_tail_items_only():
    objects = "room.curtain:closed,room.memo:read,room.lamp:on,room.cat:awake,room.tea:warm,room.record:playing,desk.memo:read,desk.tea:warm,desk.record:playing,desk.envelope:opened"
    raw = "scene=room;ambience=default;wind=breeze;music=on;ducking=off;lamp=on;tea=warm;objects=" + objects
    assert len(raw) > 240
    env = sanitize_environment(raw, "room")
    assert 0 < len(env) <= 240
    assert env.startswith("scene=room;")
    allowed_keys = {"scene", "ambience", "wind", "music", "ducking", "lamp", "tea", "objects"}
    for token in env.split(";"):
        assert "=" in token
        key, value = token.split("=", 1)
        assert key in allowed_keys and value
        if key == "objects":
            for pair in value.split(","):
                item, state = pair.split(":", 1)
                assert state in {"on", "off", "warm", "cold", "read", "opened", "open", "closed", "playing", "stopped", "awake", "touched"}
                assert item in SCENE_ALLOWED["room"] or item in DESK_IDS
    # removing complete tail objects must produce the same prefix family
    assert all(token in raw for token in env.split(";"))
    assert sanitize_environment("note=" + "密" * 500 + ";scene=room;lamp=on", "room") == "scene=room;lamp=on"
    assert sanitize_environment("scene=room", "room").startswith("scene=room")
