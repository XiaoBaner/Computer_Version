#!/usr/bin/env python3
"""检查本地开发包是否具备启动与实验室语音所需条件。

不打印令牌、API Key 或凭据 CSV 内容；只报告环境变量/配置键名与是否已设置。
用法：
    python devpack/check_env.py                         # 默认 local-ui 档
    python devpack/check_env.py --profile local-ui      # 本地 UI 降级演示
    python devpack/check_env.py --profile full --probe-tts  # 完整语音答辩
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from devpack.envfile import DEFAULT_ENV_FILE, load_env_file  # noqa: E402

REQUIRED_FILES = (
    "start-psyche.py",
    "tools/run_local_demo.py",
    "requirements-live.txt",
    "contracts/events.v1.json",
    "web/avatar-preview/index.html",
    "vision/runtime/worker.classic.js",
    "voice/lab.py",
    "voice/tts.py",
)


def _module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def probe_tts(url: str, token: str = "", timeout: float = 2.5) -> dict:
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url.rstrip("/") + "/health", headers=headers)
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read(65536))


def _credential_resolution(explicit: str | None = None) -> dict:
    from tools.run_local_demo import resolve_launch_credentials
    return resolve_launch_credentials(explicit)


def _cloud_tts_problem(credential_state: dict | None = None) -> str | None:
    """Return why cloud TTS is not usable, or None when configured with voices.

    Credentials use the same normalized resolution as the launcher: env wins,
    a complete provider env prevents mixing in auto-discovered CSV, and a
    missing/invalid PSYCHE_CREDS or CSV path does not count as configured.
    """
    if not _module_available("dashscope"):
        return "cloud TTS 需要 dashscope（pip install -r requirements-live.txt）"
    state = credential_state if credential_state is not None else _credential_resolution()
    from voice.config import resolve_tts_credentials
    configured, _ = resolve_tts_credentials(state)
    if not configured:
        if "PSYCHE_TTS_CREDS" in os.environ:
            return "PSYCHE_TTS_CREDS 无效，请检查云语音凭据文件。"
        return ("cloud TTS 需要有效的 DashScope 凭据（DASHSCOPE_API_KEY/HOST，"
                "或启动器实际会采用的凭据 CSV）")
    try:
        from voice import tts as cloud_tts
        if not cloud_tts.voices():
            return "cloud TTS 没有可用音色（检查 PSYCHE_TTS_VOICES_STATE / voices.json）"
    except Exception as exc:
        return f"cloud TTS 音色清单不可读：{type(exc).__name__}"
    return None


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--profile", choices=["local-ui", "full"], default="local-ui",
                        help="local-ui=本地 UI 降级演示；full=完整语音答辩（与启动器 --profile 对齐）")
    parser.add_argument("--probe-tts", action="store_true",
                        help="访问 PSYCHE_TTS_URL/health 检查实验室 TTS 是否已加载")
    parser.add_argument("--timeout", type=float, default=2.5, help="TTS 探活超时秒数")
    parser.add_argument("--env-file", default=None,
                        help="覆盖默认 devpack/lab-tts.env 的本地配置文件路径")
    parser.add_argument("--creds", default=None,
                        help="指定启动器将使用的 DashScope 凭据 CSV 路径（与 start-psyche.py --creds 对齐）")
    args = parser.parse_args(argv)

    failures: list[str] = []
    version = sys.version_info
    print(f"Python: {version.major}.{version.minor}.{version.micro} ({sys.executable})")
    if version < (3, 11):
        failures.append("需要 Python 3.11 或更新版本")

    missing_files = [name for name in REQUIRED_FILES if not (ROOT / name).is_file()]
    print("关键文件：" + ("齐全" if not missing_files else "缺少 " + ", ".join(missing_files)))
    if missing_files:
        failures.append("项目文件不完整，请在仓库根目录重新 git clone")

    required_modules = (("flask", "Flask"), ("flask_sock", "flask-sock"),
                        ("simple_websocket", "simple-websocket"))
    optional_modules = (("dashscope", "云端对话/TTS"), ("PIL", "人像上传接口"),
                        ("funasr", "本地流式 ASR"), ("torch", "FunASR 依赖"))
    for module, label in required_modules:
        ok = _module_available(module)
        print(f"依赖 {label}: {'可用' if ok else '缺失'}")
        if not ok:
            failures.append(f"缺少 {label}，请运行 pip install -r requirements-live.txt")
    for module, label in optional_modules:
        ok = _module_available(module)
        print(f"可选 {label}: {'已安装' if ok else '未安装（local-ui 可用；full 可能需要）'}")

    env_file = Path(args.env_file) if args.env_file else DEFAULT_ENV_FILE
    loaded = load_env_file(env_file)
    env_label = args.env_file or "devpack/lab-tts.env"
    print(f"本地语音配置 {env_label}：" + ("已读取 " + ", ".join(loaded) if loaded else "未读取或为空"))
    from voice.config import normalize_tts_backend
    raw_backend = os.environ.get("PSYCHE_TTS_BACKEND", "auto")
    backend = normalize_tts_backend(raw_backend)
    url = os.environ.get("PSYCHE_TTS_URL", "http://127.0.0.1:8430")
    token_set = bool(os.environ.get("PSYCHE_TTS_TOKEN", "").strip())
    normalized_note = "" if (raw_backend or "auto").strip().lower() == backend else "（已按运行时规则归一）"
    print(f"TTS 后端: {backend}{normalized_note}；地址: {url}；令牌: {'已设置' if token_set else '未设置'}")
    url_safe, url_error = True, None
    try:
        from voice import lab as lab_client
        lab_client.url()
    except ValueError as exc:
        url_safe, url_error = False, str(exc)
        print(f"TTS URL 安全校验失败：{url_error}")
    credential_state = None
    if args.profile == "full":
        credential_state = _credential_resolution(args.creds)
        csv_path = credential_state.get("csv_path")
        csv_status = credential_state.get("csv_status")
        if csv_path:
            status_text = {
                "applied": "将由启动器采用",
                "ignored_complete_provider_env": "已有完整 provider 环境变量，启动器会忽略该 CSV",
                "missing_file": "文件不存在（启动器不会采用）",
                "invalid_file": "缺少 apiKey/apiHost（启动器不会采用）",
            }.get(csv_status, csv_status or "未采用")
            print(f"DashScope 凭据 CSV: {status_text}")
        else:
            print("DashScope 凭据 CSV: 未发现（可设置 PSYCHE_CREDS、--creds 或放到桌面）")
        print("DashScope 凭据解析: " + ("有效（env/CSV）" if credential_state.get("dashscope_configured")
                                      else "未配置有效 DashScope key/host"))
    else:
        print("DashScope 凭据解析: local-ui 档不检查，也不读取凭据 CSV")

    if args.profile == "full":
        if not _module_available("dashscope"):
            failures.append("full 档案需要 dashscope（pip install -r requirements-live.txt）")
        if args.creds and credential_state.get("csv_status") in ("missing_file", "invalid_file"):
            failures.append("--creds 凭据文件不存在或缺少 apiKey/apiHost（启动器会拒绝启动）")
        asr_backend = os.environ.get("VOICE_ASR_BACKEND", "funasr").strip().lower()
        if asr_backend == "fixture":
            failures.append("full 档案不接受 VOICE_ASR_BACKEND=fixture（test-only 替身）")
        elif asr_backend == "funasr":
            for module in ("funasr", "torch"):
                if not _module_available(module):
                    failures.append(f"full 档案的默认 FunASR 需要 {module}（安装 requirements-asr.txt 与 torch，或配置真实 ASR 后端）")
        provider_ready = bool(credential_state.get("provider_configured"))
        if not provider_ready:
            failures.append("full 档案需要对话 provider 配置（完整环境变量或启动器实际采用的凭据 CSV）")
        # Model integrity: missing optional packs are warnings, corrupted hashes fail.
        from tools.model_hashes import PHOTO_MODEL_HASHES, PLACES_MODEL_HASHES, VISION_MODEL_HASHES
        import hashlib
        for label, base, hashes in (
            ("photo_avatar", ROOT / "web/avatar-preview/forge/models", PHOTO_MODEL_HASHES),
            ("vision_models", ROOT / "vision/runtime/models", VISION_MODEL_HASHES),
            ("scene_model", ROOT / "web/avatar-preview/places365", PLACES_MODEL_HASHES),
        ):
            bad, missing = [], []
            for name, expected in hashes.items():
                path = base / name
                if not path.is_file() or path.stat().st_size <= 0:
                    missing.append(name)
                elif hashlib.sha256(path.read_bytes()).hexdigest() != expected:
                    bad.append(name)
            if bad:
                failures.append(f"{label} 模型哈希不符（model_hash_mismatch）：{', '.join(bad)}")
            elif missing:
                print(f"提示：{label} 本地模型未安装（{len(missing)} 个），对应 UI 会由 /ready 禁用")
        # In full profile verify lab TTS whenever it is the selected/auto backend;
        # auto accepts a usable cloud fallback when lab is offline, matching Media.
        lab_failure = None
        lab_ok = False
        if backend in ("lab", "auto"):
            if not url_safe:
                lab_failure = ("带令牌的实验室 TTS 不能使用非回环明文 HTTP；"
                               "请改用 HTTPS relay 或本机 SSH 隧道（如 http://127.0.0.1:18440）")
            else:
                try:
                    health = probe_tts(url, os.environ.get("PSYCHE_TTS_TOKEN", ""), args.timeout)
                    queue = health.get("queue") or {}
                    voices = health.get("voices") or {}
                    voice_names = ", ".join(f"{key}={value.get('name', '?')}"
                                            for key, value in voices.items())
                    print(f"TTS /health: ok={health.get('ok')} loaded={health.get('loaded')} "
                          f"voices=[{voice_names}] worker_alive={queue.get('worker_alive')}")
                    if (health.get("ok") is not True or health.get("loaded") is not True
                            or queue.get("worker_alive") is not True or not voices):
                        lab_failure = "TTS 服务未就绪（需 ok/loaded/worker_alive=true 且有已部署音色）"
                    else:
                        lab_ok = True
                except (urllib.error.URLError, OSError, ValueError, json.JSONDecodeError) as exc:
                    print(f"TTS /health: 连接失败（{type(exc).__name__}）", file=sys.stderr)
                    lab_failure = "无法连接 PSYCHE_TTS_URL；请检查 HTTPS relay 或本机 SSH 隧道与令牌"
        cloud_problem = _cloud_tts_problem(credential_state) if backend in ("cloud", "auto") else None
        if backend == "lab":
            if not lab_ok:
                failures.append(lab_failure or "TTS 服务未就绪")
        elif backend == "cloud":
            if cloud_problem:
                failures.append(cloud_problem)
            else:
                print("提示：cloud TTS 为 configured；启动时 /ready 会做一次真实合成探活后才显示 ready")
        elif backend == "auto":
            if lab_ok:
                pass
            elif cloud_problem is None:
                print(f"提示：实验室 TTS 当前不可用（{lab_failure}）；"
                      "auto 将回退到云端 cloud TTS（configured，启动时 /ready 做真实合成探活）")
            else:
                failures.append(
                    f"auto TTS 无可用后端：实验室不可用（{lab_failure}）；"
                    f"云端回退不可用（{cloud_problem}）")
    elif args.probe_tts:
        if not url_safe:
            print("TTS URL 安全校验失败：--probe-tts 无法探测", file=sys.stderr)
            failures.append("TTS URL 会被运行时安全门禁拒绝，无法通过 --probe-tts 检查")
        else:
            try:
                health = probe_tts(url, os.environ.get("PSYCHE_TTS_TOKEN", ""), args.timeout)
                voices = health.get("voices") or {}
                voice_names = ", ".join(f"{key}={value.get('name', '?')}" for key, value in voices.items())
                queue = health.get("queue") or {}
                print("TTS /health: ok={ok} loaded={loaded} sample_rate={rate} voices=[{voices}] "
                      "queue.depth={depth} worker_alive={alive}".format(
                          ok=health.get("ok"), loaded=health.get("loaded"),
                          rate=health.get("sample_rate"), voices=voice_names,
                          depth=queue.get("depth"), alive=queue.get("worker_alive")))
                if (health.get("ok") is not True or health.get("loaded") is not True
                        or queue.get("worker_alive") is not True or not voices):
                    print("TTS 服务未就绪：--probe-tts 要求 ok/loaded/worker_alive 为真且音色清单非空",
                          file=sys.stderr)
                    failures.append("TTS 服务未通过 --probe-tts 检查（ok/loaded/worker_alive/音色清单不完整）")
            except (urllib.error.URLError, OSError, ValueError, json.JSONDecodeError) as exc:
                print(f"TTS /health: 连接失败（{type(exc).__name__}）", file=sys.stderr)
                failures.append("无法连接 PSYCHE_TTS_URL（--probe-tts）")

    if failures:
        print("检查未通过：")
        for item in failures:
            print(f"- {item}")
        return 1
    if args.profile == "full":
        print("检查通过：完整语音答辩档（--profile full）前置检查通过；启动时 /ready 仍会做真实 provider/TTS 探活。")
    else:
        print("检查通过：本地 UI 降级演示档（--profile local-ui）可启动页面/文字/摄像头；"
              "完整语音答辩请用 --profile full。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
