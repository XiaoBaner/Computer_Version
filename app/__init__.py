"""普绪喀联调应用。"""

import hashlib
import json
import logging
import os
import struct
import subprocess
import time
from pathlib import Path
from secrets import token_hex
from uuid import uuid4

from flask import Flask, Response, has_request_context, jsonify, redirect, render_template, request, send_from_directory, session
from flask_sock import Sock

from conversation import service
from conversation.memory import DomainError, MemoryStore, digest, invalid, missing
from conversation.provider import ChatProvider
from tools.replay_contract import CONTRACTS

from .media import Media
from .transport import SessionRegistry, serve
from voice import lab
from voice.catalog import ROLE_IDS, ROLE_VOICE_GROUP, allowed_voice_ids
from tools.model_hashes import PHOTO_MODEL_HASHES, PLACES_MODEL_HASHES, VISION_MODEL_HASHES


ROOT = Path(__file__).resolve().parents[1]
_FRONTEND_BUILD_FILES = (
    "web/avatar-preview/v4/live.mjs",
    "web/avatar-preview/v4/app.js",
    "web/avatar-preview/v4/index.html",
    "web/avatar-preview/v4/v4.css",
    "web/avatar-preview/live-session.mjs",
    "web/avatar-preview/devices.mjs",
    "web/avatar-preview/connection.mjs",
)


def _commit_sha(configured=None):
    if configured:
        return str(configured)
    if os.environ.get("PSYCHE_BUILD_COMMIT"):
        return os.environ["PSYCHE_BUILD_COMMIT"]
    try:
        result = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True,
            text=True, timeout=2, check=False,
        )
        value = result.stdout.strip()
        if result.returncode == 0 and len(value) in (40, 64):
            return value
    except Exception:
        pass
    return "unknown"


def build_info(configured_commit=None):
    # Normalize line endings before hashing so Git LF blobs and Windows CRLF
    # checkouts produce the same build identity; bind the expected commit too.
    digest = hashlib.sha256()
    sources = {}
    for name in _FRONTEND_BUILD_FILES:
        path = ROOT / name
        digest.update(name.encode("utf-8"))
        try:
            content = path.read_bytes().replace(b"\r\n", b"\n").replace(b"\r", b"\n")
        except OSError:
            content = b"<missing>"
        digest.update(content)
        sources[name] = hashlib.sha256(content).hexdigest()[:16]
    return {
        "commit": _commit_sha(configured_commit),
        "frontend_hash": digest.hexdigest()[:16],
        "frontend_hash_algorithm": "sha256-lf-normalized-first16",
        "source_manifest": sources,
        "started_at": round(time.time(), 3),
    }


_HASH_CACHE = {}


def _hash_file(path):
    try:
        stat = path.stat()
    except OSError:
        return None
    key = (str(path), stat.st_size, stat.st_mtime_ns)
    if key not in _HASH_CACHE:
        digest = hashlib.sha256()
        try:
            with path.open("rb") as handle:
                for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                    digest.update(chunk)
        except OSError:
            return None
        _HASH_CACHE[key] = digest.hexdigest()
    return _HASH_CACHE[key]


def _model_group(root, expected_hashes):
    missing, mismatched, files = [], [], {}
    for name, expected in expected_hashes.items():
        path = Path(root) / name
        try:
            size = path.stat().st_size
        except OSError:
            size = 0
        if size <= 0 or not path.is_file():
            missing.append(name)
            continue
        actual = _hash_file(path)
        files[name] = {"size": size, "sha256": actual, "expected_sha256": expected}
        if expected is not None and actual != expected:
            mismatched.append(name)
    return {"ready": not missing and not mismatched,
            "missing": missing, "mismatched": mismatched, "files": files,
            "expected_hashes": {k: v for k, v in expected_hashes.items() if v}}


def create_app(config=None):
    app = Flask(__name__, instance_relative_config=True)
    # 本机联调需要看到每轮的决策原因；默认 WARNING 会把 INFO 全部吞掉。
    app.logger.setLevel(logging.INFO)
    app.config.from_mapping(
        SECRET_KEY=os.environ.get("PSYCHE_SECRET_KEY"),
        SESSION_COOKIE_SAMESITE="Lax",
        # 8,000 Unicode characters plus escaping and the event envelope.
        SOCK_SERVER_OPTIONS={"ping_interval": 25, "max_message_size": 65_536},
        MAX_CONTENT_LENGTH=16_384,
        MEMORY_DB=os.environ.get("PSYCHE_MEMORY_DB"),
        AVATAR_ROOT=os.environ.get("PSYCHE_AVATAR_ROOT") or ROOT,
    )
    app.config.update(config or {})
    instance = Path(app.instance_path)
    if not app.secret_key or not app.config["MEMORY_DB"]:
        instance.mkdir(parents=True, exist_ok=True)
    if not app.secret_key:
        secret_path = instance / "session.key"
        try:
            with secret_path.open("x", encoding="ascii") as handle:
                handle.write(token_hex(32))
        except FileExistsError:
            pass
        app.secret_key = secret_path.read_text(encoding="ascii").strip()
        if not app.secret_key:
            raise RuntimeError("会话签名密钥文件为空。")

    provider = app.config.get("DIALOGUE_PROVIDER")
    if provider is None:
        provider = ChatProvider.from_environment()
    app.logger.info("对话提供方：%s", "已配置" if provider else "未配置（使用内置短句）")
    store = MemoryStore(app.config["MEMORY_DB"] or instance / "conversation.sqlite")
    # 每轮只记决策原因（approved/fallback 原因），不记用户原话，便于现场排查。
    service.configure(store=store, on_decision=lambda reason: app.logger.info("对话决策：%s", reason), **(
        {"generator": provider.generate, "reviewer": provider.review} if provider else {}
    ))
    app.extensions["psyche_memory"] = store
    registry = SessionRegistry()
    media = app.config.get("MEDIA") or Media.from_environment(app.logger)
    vision_enabled = bool(app.config.get("VISION_ENABLED", True))
    catalog = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))
    build = build_info(app.config.get("BUILD_COMMIT"))
    app.extensions["psyche_build"] = build
    avatar_root = Path(app.config["AVATAR_ROOT"]).resolve()
    avatar_page = avatar_root / "web" / "avatar-preview"
    avatar_assets = avatar_root / "assets"

    @app.after_request
    def no_store(response):
        response.headers["Cache-Control"] = "no-store"
        return response

    @app.errorhandler(DomainError)
    def domain_error(error):
        return jsonify(error={
            "code": error.code, "message": error.message, "retryable": error.retryable,
        }), error.status

    @app.before_request
    def check_origin():
        protected = request.path == "/ws/session" or request.method in {"PATCH", "POST", "DELETE"}
        scheme = {"ws": "http", "wss": "https"}.get(request.scheme, request.scheme)
        if protected and request.headers.get("Origin") != f"{scheme}://{request.host}":
            raise DomainError(403, "ORIGIN_NOT_ALLOWED", "请从当前网页连接。")
        if request.path == "/ws/session":
            current_user()

    def current_user():
        user_id = session.get("user_id")
        if not user_id:
            raise DomainError(401, "UNAUTHENTICATED", "请先打开联调页面。")
        return user_id

    def ensure_user():
        if "user_id" not in session:
            session["user_id"] = uuid4().hex

    def has_avatar():
        return ((avatar_page / "index.html").is_file()
                and (avatar_assets / "avatar" / "manifest.json").is_file()
                and (avatar_assets / "scene" / "manifest.json").is_file())

    @app.get("/")
    def index():
        ensure_user()
        return redirect("/user") if has_avatar() else render_template("integration.html")

    @app.get("/user")
    def user_page():
        ensure_user()
        if has_avatar():
            return redirect("/web/avatar-preview/v4/index.html?live=1&ui=user")
        return render_template("integration.html")

    @app.get("/demo")
    def demo_page():
        ensure_user()
        if has_avatar():
            return redirect("/web/avatar-preview/v4/index.html?live=1&ui=defense")
        return render_template("integration.html")

    @app.get("/integration")
    def integration():
        ensure_user()
        return render_template("integration.html")

    @app.get("/v4")
    def v4_page():
        ensure_user()
        if has_avatar():
            return redirect("/web/avatar-preview/v4/index.html?live=1&ui=defense")
        return render_template("integration.html")

    @app.get("/web/avatar-preview/<path:name>")
    def avatar(name):
        if name in ("index.html", "v4/index.html"):
            ensure_user()
        return send_from_directory(avatar_page, name)

    @app.get("/assets/avatar/<path:name>")
    def avatar_asset(name):
        return send_from_directory(avatar_assets / "avatar", name)

    @app.post("/api/avatars/generate")
    def generate_avatar():
        current_user()
        from .portrait import generate_portrait
        return generate_portrait()

    @app.get("/assets/scene/<path:name>")
    def scene_asset(name):
        return send_from_directory(avatar_assets / "scene", name)

    @app.get("/contracts/<any(events.v1.json,examples.v1.json):name>")
    def contract_asset(name):
        return send_from_directory(CONTRACTS, name)

    @app.get("/web/audio/<path:name>")
    def browser_audio(name):
        return send_from_directory(ROOT / "web" / "audio", name)

    @app.get("/vision/<path:name>")
    def vision_asset(name):
        # 王杰的浏览器侧运行时。显式 MIME：Windows 的注册表会让 .js 猜成 text/plain。
        mimetype = ("text/javascript" if name.endswith((".js", ".mjs"))
                    else "application/wasm" if name.endswith(".wasm") else None)
        return send_from_directory(ROOT / "vision", name, mimetype=mimetype)

    def readiness():
        """Live dependency readiness; files/health/cloud probes re-checked per call."""
        policy = service.health()
        provider = service.provider_readiness()
        photo_models = _model_group(
            Path(app.config.get("PHOTO_MODEL_ROOT")
                 or (ROOT / "web" / "avatar-preview" / "forge" / "models")),
            PHOTO_MODEL_HASHES)
        vision_models = _model_group(
            Path(app.config.get("VISION_MODEL_ROOT")
                 or (ROOT / "vision" / "runtime" / "models")),
            VISION_MODEL_HASHES)
        scene_model = _model_group(
            Path(app.config.get("SCENE_MODEL_ROOT")
                 or (ROOT / "web" / "avatar-preview" / "places365")),
            PLACES_MODEL_HASHES,
        )
        tts_status = (media.refresh_tts_readiness()
                      if hasattr(media, "refresh_tts_readiness")
                      else dict(media.tts_status or {}))
        if not isinstance(tts_status, dict):
            tts_status = dict(media.tts_status or {})
        tts_ready = bool(tts_status.get("ready") is True and media.synthesize is not None)
        available_voice_ids = list(tts_status.get("available_voices") or [])
        if not available_voice_ids and tts_ready:
            available_voice_ids = [v["id"] for v in media.voices]
        available_voice_set = set(available_voice_ids)
        live_voices = ([v for v in media.voices if v["id"] in available_voice_set]
                       if tts_ready else [])
        live_voice_catalog = list(media.voice_catalog)
        asr_status = dict(media.asr_status or {})
        if not asr_status:
            asr_ready = media.open_asr is not None
            asr_status = {"backend": None, "status": "ready" if asr_ready else "unavailable",
                          "configured": asr_ready, "verified": asr_ready, "ready": asr_ready,
                          "test_only": False,
                          "reason": None if asr_ready else "not_configured"}
        else:
            asr_ready = bool(media.open_asr is not None
                             and asr_status.get("ready") is not False
                             and asr_status.get("status") not in ("test_only", "unavailable"))
            asr_status = {**asr_status, "configured": bool(asr_status.get("configured", True)),
                          "verified": bool(asr_status.get("verified", asr_ready)),
                          "ready": asr_ready}
        dialogue_ready = bool(provider.get("ready"))
        dialogue = {**provider, "ready": dialogue_ready,
                    "interaction_modes": list(service.INTERACTION_MODES) if dialogue_ready else [],
                    "state": "ready" if dialogue_ready else (
                        "degraded" if provider.get("configured") else "unavailable"),
                    "reason": provider.get("reason") if not dialogue_ready else None}
        photo_reason = (None if photo_models["ready"] else
                        ("model_hash_mismatch" if photo_models["mismatched"]
                         else "missing_local_models"))
        vision_reason = (None if vision_models["ready"] else
                         ("model_hash_mismatch" if vision_models["mismatched"]
                          else "missing_local_models"))
        scene_reason = (None if scene_model["ready"] else
                        ("model_hash_mismatch" if scene_model["mismatched"]
                         else "missing_local_models"))
        components = {
            "app": {
                "ready": True, "state": "ready", "configured": True, "verified": True,
                "commit": build["commit"], "frontend_hash": build["frontend_hash"],
                "started_at": build["started_at"],
            },
            "photo_avatar": {
                "ready": photo_models["ready"],
                "state": "ready" if photo_models["ready"] else "unavailable",
                "configured": True, "verified": photo_models["ready"],
                "reason": photo_reason, "missing": photo_models["missing"],
                "mismatched": photo_models["mismatched"], "files": photo_models["files"],
                "expected_hashes": photo_models["expected_hashes"],
                "mode": "local-mediapipe" if photo_models["ready"] else "unavailable",
                "probed_at": round(time.time(), 3),
            },
            "vision_models": {
                "ready": vision_models["ready"],
                "state": "ready" if vision_models["ready"] else "unavailable",
                "configured": True, "verified": vision_models["ready"],
                "reason": vision_reason, "missing": vision_models["missing"],
                "mismatched": vision_models["mismatched"], "files": vision_models["files"],
                "expected_hashes": vision_models["expected_hashes"],
                "mode": "local-mediapipe" if vision_models["ready"] else "unavailable",
                "probed_at": round(time.time(), 3),
            },
            "scene_model": {
                "ready": scene_model["ready"],
                "state": "ready" if scene_model["ready"] else "unavailable",
                "configured": True, "verified": scene_model["ready"],
                "reason": scene_reason, "missing": scene_model["missing"],
                "mismatched": scene_model["mismatched"], "files": scene_model["files"],
                "expected_hashes": scene_model["expected_hashes"],
                "mode": "places365-local" if scene_model["ready"] else "manual_only",
                "probed_at": round(time.time(), 3),
            },
            "dialogue": dialogue,
            "tts": {
                "ready": tts_ready,
                "state": "ready" if tts_ready else "unavailable",
                "configured": bool(tts_status.get("configured")),
                "verified": bool(tts_status.get("verified")),
                "backend": tts_status.get("backend"),
                "status": tts_status.get("status", "ready" if tts_ready else "unavailable"),
                "reason": tts_status.get("reason"),
                "loaded": tts_status.get("loaded"),
                "worker_alive": tts_status.get("worker_alive"),
                "available_voices": available_voice_ids,
                "probed_at": tts_status.get("probed_at", round(time.time(), 3)),
            },
            "asr": {
                "ready": asr_ready,
                "state": "ready" if asr_ready else (
                    "test_only" if asr_status.get("test_only") else "unavailable"),
                "configured": bool(asr_status.get("configured")),
                "verified": bool(asr_status.get("verified")),
                "test_only": bool(asr_status.get("test_only")),
                "backend": asr_status.get("backend"),
                "status": asr_status.get("status", "ready" if asr_ready else "unavailable"),
                "reason": asr_status.get("reason"),
                "probed_at": round(time.time(), 3),
            },
            "vision": {
                "ready": bool(vision_enabled and vision_models["ready"]),
                "state": "ready" if (vision_enabled and vision_models["ready"])
                else ("degraded" if vision_enabled else "unavailable"),
                "configured": True, "verified": bool(vision_enabled and vision_models["ready"]),
                "enabled": vision_enabled,
                "reason": (vision_reason if vision_enabled
                           else ("disabled" if not vision_enabled else None)),
                "probed_at": round(time.time(), 3),
            },
            "memory": {"ready": bool(policy.get("memory_ready")),
                       "state": "ready" if policy.get("memory_ready") else "unavailable",
                       "configured": bool(policy.get("memory_ready")),
                       "verified": bool(policy.get("memory_ready")),
                       "reason": None if policy.get("memory_ready") else "store_missing",
                       "probed_at": round(time.time(), 3)},
            "policy": {
                "ready": bool(policy.get("crisis_text_approved")),
                "state": "ready" if policy.get("crisis_text_approved") else "degraded",
                "reason": None if policy.get("crisis_text_approved") else "crisis_text_unapproved",
                "blocking": False,
                "early_safety_notice_enabled": bool(policy.get("crisis_text_approved")),
                "version": policy.get("policy_version"),
                "crisis_text_approved": bool(policy.get("crisis_text_approved")),
                "probed_at": round(time.time(), 3),
            },
        }
        integrity_mismatches = {
            "photo_avatar": photo_models["mismatched"],
            "vision_models": vision_models["mismatched"],
            "scene_model": scene_model["mismatched"],
        }
        integrity_ok = not any(integrity_mismatches.values())
        required = ("dialogue", "tts", "asr", "memory")
        failures = []
        for name in required:
            if not components[name]["ready"]:
                failures.append({"component": name, "reason": components[name].get("reason")
                                 or components[name].get("status")})
        if not integrity_ok:
            for name, items in integrity_mismatches.items():
                if items:
                    failures.append({"component": name, "reason": "model_hash_mismatch",
                                     "files": items})
        ready = all(components[name]["ready"] for name in required) and integrity_ok
        warnings = [
            {"component": name, "state": item.get("state"), "reason": item.get("reason")}
            for name, item in components.items()
            if not item.get("ready") and name not in required
            and name not in integrity_mismatches
        ]
        if has_request_context():
            scheme = request.scheme
            host = (request.host.rsplit(":", 1)[0] if not request.host.startswith("[")
                    else request.host.split("]")[0] + "]")
        else:
            scheme, host = "http", "127.0.0.1"
        loopback = host in {"127.0.0.1", "localhost", "::1", "[::1]"}
        secure_context = bool(scheme == "https" or loopback)
        if tts_ready:
            voice_entries = [{
                **entry,
                "state": "ready" if entry.get("available") else (
                    "degraded" if entry.get("deployed") else "unavailable"),
                "probed_at": round(time.time(), 3),
            } for entry in live_voice_catalog]
        elif live_voice_catalog:
            voice_entries = [{
                **entry, "available": False,
                "state": "degraded" if entry.get("deployed") else "unavailable",
                "reason": entry.get("reason") or tts_status.get("reason") or "tts_unavailable",
                "probed_at": round(time.time(), 3),
            } for entry in live_voice_catalog]
        else:
            voice_entries = []
        status_label = "not_ready" if not ready else ("degraded" if warnings else "ready")
        return {
            "v": 1, "ready": ready, "status": status_label,
            "reason": ("model_hash_mismatch" if not integrity_ok
                       else (None if ready else "required_components_not_ready")),
            "required": list(required), "failures": failures, "warnings": warnings,
            "components": components,
            "integrity": {"ready": integrity_ok, "mismatched": {
                k: v for k, v in integrity_mismatches.items() if v}},
            "voices": live_voices, "voice_catalog": voice_entries,
            "transport": {
                "scheme": scheme, "host": host, "loopback": loopback,
                "secure_context_likely": secure_context,
                "media_requires_secure_context": True,
                "reason": None if secure_context else "plain_http_non_loopback",
            },
            "build": build,
        }

    app.extensions["psyche_readiness"] = readiness

    @app.get("/health")
    def health():
        # 仅表示进程存活；业务依赖、commit 与前端哈希请查 /ready 或 bootstrap。
        return {"status": "ok", "v": 1}

    @app.get("/ready")
    def ready():
        payload = readiness()
        return jsonify(payload), 200 if payload["ready"] else 503

    @app.get("/api/session/bootstrap")
    def bootstrap():
        user_id = current_user()
        page_id = request.headers.get("X-Page-ID", "").strip()
        if not 1 <= len(page_id) <= 128:
            raise invalid("X-Page-ID 必须为 1–128 字符。")
        logical = registry.bootstrap(user_id, page_id)
        status = readiness()
        bootstrap_voices = list(status.get("voices") or [])
        available_ids = tuple(v["id"] for v in bootstrap_voices)
        role_voices = {
            role: list(allowed_voice_ids(role, available_ids)) for role in ROLE_IDS
        }
        default_voice = media.default_voice if media.default_voice in available_ids else (
            available_ids[0] if available_ids else None)
        return {
            "v": 1, "session_id": logical.id, "ws_path": "/ws/session",
            "scene_id": "default", "voice_style": "neutral",
            "role": logical.role, "role_voices": role_voices,
            "voice": logical.voice or default_voice, "voices": bootstrap_voices,
            "voice_catalog": list(status.get("voice_catalog") or []),
            "features": {"asr": status["components"]["asr"]["ready"],
                         "tts": status["components"]["tts"]["ready"],
                         "vision": status["components"]["vision"]["ready"],
                         "memory": status["components"]["memory"]["ready"],
                         "session_close": "close_session" in app.view_functions,
                         "archive_close": ("archive_consent" in app.view_functions
                                           and "close_archive" in app.view_functions),
                         "vision_revision": catalog["vision_revision"] if vision_enabled else 1},
            "readiness": status, "build": build,
        }

    @app.get("/api/memories")
    def memories():
        return {"items": service.list_memories(current_user())}

    @app.post("/api/voices/<voice_id>/preview")
    def voice_preview(voice_id):
        """Real TTS preview for one selectable voice; never fakes success."""
        current_user()
        known = {voice["id"] for voice in media.voices}
        if voice_id not in known:
            raise DomainError(404, "VOICE_NOT_FOUND", "这个音色当前不可用。")
        if media.synthesize is None:
            raise DomainError(503, "TTS_UNAVAILABLE", "当前语音服务暂不可用。")
        sample = "你好，我在这里。今天想聊点什么？"
        max_bytes = 8 * 24000 * 2
        chunks = []
        total = 0
        rate = None
        try:
            for pcm, hz in media.synthesize(sample, "neutral", lambda: False,
                                            speech_rate=1.0,
                                            voice=media.cloud_voice(voice_id)):
                if (not isinstance(pcm, bytes) or not pcm or len(pcm) % 2
                        or type(hz) is not int or hz not in (16000, 22050, 24000)):
                    raise ValueError("TTS returned invalid PCM")
                if rate is None:
                    rate = hz
                elif rate != hz:
                    raise ValueError("TTS sample rate changed mid-stream")
                total += len(pcm)
                if total > max_bytes:
                    raise ValueError("TTS preview too long")
                chunks.append(pcm)
        except Exception:
            app.logger.warning("音色试听失败 voice_id=%s", voice_id)
            raise DomainError(503, "TTS_UNAVAILABLE", "当前语音服务暂不可用。")
        if not chunks or rate is None:
            raise DomainError(503, "TTS_UNAVAILABLE", "当前语音服务暂不可用。")
        data = b"".join(chunks)
        header = struct.pack("<4sI4s4sIHHIIHH4sI", b"RIFF", 36 + len(data), b"WAVE",
                             b"fmt ", 16, 1, 1, rate, rate * 2, 2, 16, b"data", len(data))
        return Response(header + data, mimetype="audio/wav",
                        headers={"Cache-Control": "no-store", "X-Voice-ID": voice_id})

    @app.delete("/api/session/<session_id>")
    def close_session(session_id):
        registry.close_session(current_user(), session_id, store)
        return "", 204

    def memory_command(op, key, resource_id, **fields):
        user_id = current_user()
        command = dict(
            op=op, request_id=digest(op, resource_id, fields.get("expected_revision")),
            **{key: resource_id}, **fields,
        )
        result, status = service.apply_memory_with_status(user_id, command)
        return ("", 204) if status == 204 else (jsonify(result), status)

    def memory_body():
        data = request.get_json(silent=True)
        if not isinstance(data, dict):
            raise invalid("请求正文必须是 JSON 对象。")
        return data

    @app.get("/api/archives/consent")
    def archive_consent():
        return {"enabled": service.archive_operation("archive_consent", current_user())}

    @app.patch("/api/archives/consent")
    def update_archive_consent():
        user_id = current_user()
        enabled = service.archive_operation("set_archive_consent", user_id,
                                            memory_body().get("enabled"))
        if enabled is False:
            registry.clear_archive_pending(user_id=user_id, disable=True)
        return {"enabled": enabled}

    @app.get("/api/archives")
    def list_archives():
        return {"items": service.archive_operation("list_archives", current_user())}

    @app.get("/api/archives/<session_id>")
    def export_archive(session_id):
        return service.archive_operation("export_archive", current_user(), session_id)

    @app.post("/api/archives/<session_id>/close")
    def close_archive(session_id):
        user_id = current_user()
        if not service.archive_operation("close_archive_session", user_id, session_id):
            raise missing()
        registry.clear_archive_pending(user_id=user_id, session_id=session_id, disable=True)
        return "", 204

    @app.delete("/api/archives/<session_id>")
    def delete_archive(session_id):
        user_id = current_user()
        service.archive_operation("delete_archive", user_id, session_id)
        registry.clear_archive_pending(user_id=user_id, session_id=session_id, disable=True)
        return "", 204

    @app.patch("/api/memories/<memory_id>")
    def update_memory(memory_id):
        data = memory_body()
        return memory_command("update", "memory_id", memory_id,
                              value=data.get("text"), expected_revision=data.get("revision"))

    @app.delete("/api/memories/<memory_id>")
    def delete_memory(memory_id):
        return memory_command("delete", "memory_id", memory_id)

    @app.post("/api/memory-drafts/<draft_id>/confirm")
    def confirm_draft(draft_id):
        data = memory_body()
        if "text" in data:
            if not isinstance(data["text"], str):
                raise invalid("text 必须是文本。")
            return memory_command("confirm", "draft_id", draft_id, value=data["text"])
        return memory_command("confirm", "draft_id", draft_id)

    @app.delete("/api/memory-drafts/<draft_id>")
    def discard_draft(draft_id):
        return memory_command("discard_draft", "draft_id", draft_id)

    @Sock(app).route("/ws/session")
    def websocket(ws):
        serve(ws, current_user(), registry, catalog, app.logger, media, vision_enabled)

    return app
