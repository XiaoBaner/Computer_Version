"""普绪喀联调应用。"""

import json
import logging
import os
import struct
from pathlib import Path
from secrets import token_hex
from uuid import uuid4

from flask import Flask, Response, jsonify, redirect, render_template, request, send_from_directory, session
from flask_sock import Sock

from conversation import service
from conversation.memory import DomainError, MemoryStore, digest, invalid, missing
from conversation.provider import ChatProvider
from tools.replay_contract import CONTRACTS

from .media import Media
from .transport import SessionRegistry, serve


ROOT = Path(__file__).resolve().parents[1]


def create_app(config=None):
    app = Flask(__name__, instance_relative_config=True)
    # 本机联调需要看到每轮的决策原因；默认 WARNING 会把 INFO 全部吞掉。
    app.logger.setLevel(logging.INFO)
    app.config.from_mapping(
        SECRET_KEY=os.environ.get("PSYCHE_SECRET_KEY"),
        SESSION_COOKIE_SAMESITE="Lax",
        SOCK_SERVER_OPTIONS={"ping_interval": 25, "max_message_size": 16_384},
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

    @app.get("/health")
    def health():
        return {"status": "ok", "v": 1}

    @app.get("/api/session/bootstrap")
    def bootstrap():
        user_id = current_user()
        page_id = request.headers.get("X-Page-ID", "").strip()
        if not 1 <= len(page_id) <= 128:
            raise invalid("X-Page-ID 必须为 1–128 字符。")
        logical = registry.bootstrap(user_id, page_id)
        return {
            "v": 1, "session_id": logical.id, "ws_path": "/ws/session",
            "scene_id": "default", "voice_style": "neutral",
            "voice": logical.voice or media.default_voice, "voices": list(media.voices),
            "features": {"asr": media.open_asr is not None, "tts": media.synthesize is not None,
                         "vision": vision_enabled, "memory": True,
                         "session_close": "close_session" in app.view_functions,
                         "archive_close": ("archive_consent" in app.view_functions
                                           and "close_archive" in app.view_functions),
                         "vision_revision": catalog["vision_revision"] if vision_enabled else 1},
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
        return {"enabled": enabled}

    @app.get("/api/archives")
    def list_archives():
        return {"items": service.archive_operation("list_archives", current_user())}

    @app.get("/api/archives/<session_id>")
    def export_archive(session_id):
        return service.archive_operation("export_archive", current_user(), session_id)

    @app.post("/api/archives/<session_id>/close")
    def close_archive(session_id):
        if not service.archive_operation("close_archive_session", current_user(), session_id):
            raise missing()
        return "", 204

    @app.delete("/api/archives/<session_id>")
    def delete_archive(session_id):
        service.archive_operation("delete_archive", current_user(), session_id)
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
