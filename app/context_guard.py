"""Server-side scene context whitelist.

Mirrors web/avatar-preview/v4/context-whitelist.mjs and spec/03-ui.md §03.7.
Both sides must reject unknown IDs, cross-scene objects, forbidden fields
(notes, letters, transcripts, photos, location, voice) and half fields.
"""
from __future__ import annotations

SCENE_IDS = (
    "lake", "room", "rainy", "urban", "dian", "forest", "hills",
    "fog", "dawn", "sunset", "night", "city", "rain", "snow",
)

SCENE_ALLOWED = {
    "lake": ("lake.reeds", "lake.boat", "lake.lamp", "lake.water"),
    "room": ("room.curtain", "room.memo", "room.lamp", "room.cat", "room.tea", "room.record"),
    "rainy": ("rainy.bokeh", "rainy.glass"),
    "urban": ("urban.sign", "urban.taxi", "urban.shop", "urban.snow"),
    "dian": ("dian.gulls", "dian.boat", "dian.water"),
    "forest": ("forest.ferns", "forest.leaves", "forest.light"),
    "hills": ("hills.cloud", "hills.car", "hills.sun"),
    "fog": ("fog.ferns", "fog.dew", "fog.light"),
    "dawn": ("dawn.grass", "dawn.tree", "dawn.sun"),
    "sunset": ("sunset.reeds", "sunset.trees", "sunset.glow"),
    "night": ("night.fireflies", "night.star"),
    "city": ("city.windows", "city.tower"),
    "rain": ("rain.umbrella", "rain.puddle", "rain.car"),
    "snow": ("snow.frost", "snow.pane"),
}
DESK_IDS = ("desk.memo", "desk.tea", "desk.record", "desk.envelope")
AMBIENCE = {"quiet", "default", "lake", "rain"}
ENV_KEYS = ("scene", "ambience", "wind", "music", "ducking", "lamp", "tea", "objects")
ENUM_VALUES = {
    "wind": ("calm", "breeze"), "music": ("on", "off"), "ducking": ("on", "off"),
    "lamp": ("on", "off"), "tea": ("warm", "cold"),
}
STATES = {
    "on", "off", "open", "closed", "warm", "cold", "playing", "stopped",
    "read", "opened", "awake", "touched", "lit", "unlit", "active", "inactive",
}
MAX_DISCOVERED = 64
MAX_ID_LEN = 80
MAX_ENV_LEN = 240
MAX_OBJECTS = 10


def valid_scene(scene):
    return isinstance(scene, str) and scene in SCENE_IDS


def sanitize_discovered(items, scene):
    if not valid_scene(scene) or not isinstance(items, list):
        return []
    out = []
    seen = set()
    allowed = SCENE_ALLOWED[scene]
    for item in items:
        if not isinstance(item, str) or not (0 < len(item) <= MAX_ID_LEN):
            continue
        if item not in allowed or item in seen:
            continue
        seen.add(item)
        out.append(item)
        if len(out) >= MAX_DISCOVERED:
            break
    return out


def sanitize_object_id(value, scene):
    if not valid_scene(scene) or not isinstance(value, str) or not (0 < len(value) <= MAX_ID_LEN):
        return ""
    if value not in SCENE_ALLOWED[scene] and value not in DESK_IDS:
        return ""
    return value


def _assemble(fields, objects):
    parts = ["scene=" + fields["scene"]]
    for key in ("ambience", "wind", "music", "ducking", "lamp", "tea"):
        value = fields.get(key)
        if value:
            parts.append(key + "=" + value)
    if objects:
        parts.append("objects=" + ",".join(objects))
    return ";".join(parts)


def sanitize_environment(raw, scene):
    if not valid_scene(scene) or not isinstance(raw, str):
        return ""
    parsed = {}
    seen_keys = set()
    scene_mismatch = False
    for token in (part.strip() for part in raw.split(";")):
        if not token or "=" not in token:
            continue
        key, value = token.split("=", 1)
        if key not in ENV_KEYS or key in seen_keys or "=" in value:
            continue
        seen_keys.add(key)
        if key == "scene":
            if value == scene:
                parsed[key] = value
            else:
                scene_mismatch = True
        elif key == "ambience":
            if value in AMBIENCE:
                parsed[key] = value
        elif key in ENUM_VALUES:
            if value in ENUM_VALUES[key]:
                parsed[key] = value
        elif key == "objects":
            items = []
            seen = set()
            for pair in (part.strip() for part in value.split(",")):
                if not pair or ":" not in pair:
                    continue
                item_id, state = pair.split(":", 1)
                if not (0 < len(item_id) <= MAX_ID_LEN):
                    continue
                if item_id not in SCENE_ALLOWED[scene] and item_id not in DESK_IDS:
                    continue
                if state not in STATES or item_id in seen:
                    continue
                seen.add(item_id)
                items.append(item_id + ":" + state)
                if len(items) >= MAX_OBJECTS:
                    break
            if items:
                parsed[key] = ",".join(items)
    if scene_mismatch:
        return ""
    fields = {"scene": scene}
    for key in ("ambience", "wind", "music", "ducking", "lamp", "tea"):
        if parsed.get(key):
            fields[key] = parsed[key]
    objects = parsed["objects"].split(",") if parsed.get("objects") else []
    result = _assemble(fields, objects)
    drop_order = ("tea", "lamp", "ducking", "music", "wind", "ambience")
    while len(result) > MAX_ENV_LEN:
        if objects:
            objects = objects[:-1]
            result = _assemble(fields, objects)
            continue
        key = next((item for item in drop_order if fields.get(item)), None)
        if key is None:
            return ""
        del fields[key]
        result = _assemble(fields, objects)
    return result


def apply_context(logical, frame):
    """Apply one validated context-bearing frame onto logical session state.

    A valid new scene clears old object/discovery/environment first so absent
    fields can never inherit the previous scene's lamp/tea/note state. Frames
    without any scene/context field (e.g. input.audio) leave state untouched.
    """
    frame = frame if isinstance(frame, dict) else {}
    scene_id = frame.get("scene_id")
    if "scene_id" in frame and not valid_scene(frame.get("scene_id")):
        # Reject protocol-internal or malformed scene names as a whole frame;
        # never apply partial discoveries/objects against the previous scene.
        return
    if valid_scene(scene_id):
        if scene_id != logical.client_scene:
            logical.client_scene = scene_id
            logical.discovered = []
            logical.object_id = ""
            logical.environment = ""
        else:
            logical.client_scene = scene_id
    scene = logical.client_scene if valid_scene(logical.client_scene) else None
    if scene is None:
        return
    if "discovered" in frame:
        logical.discovered = sanitize_discovered(frame.get("discovered"), scene)
    if "object_id" in frame:
        logical.object_id = sanitize_object_id(frame.get("object_id"), scene)
    if "environment" in frame:
        logical.environment = sanitize_environment(frame.get("environment"), scene)
