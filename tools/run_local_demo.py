"""跨平台启动本机联调版数字人页（Flask + WebSocket + TTS + 对话模型）。

为什么要有这个入口：现场演示和组员部署都不该依赖临时脚本，也不该把 API Key
写进仓库。这个脚本只接收**凭据 CSV 的路径**（或从桌面自动发现），在进程内读一次，
设置到环境变量后不再打印；不写文件、不入库。

Windows、macOS、Linux 共用这一个入口：

    python start-psyche.py                 # 自动找凭据、自动选端口、打开浏览器
    python start-psyche.py --no-open       # 只启动，不开浏览器
    python start-psyche.py --check         # 只检查 Python 依赖，不启动
    python start-psyche.py --port 8421     # 指定端口（被占用则报错）
    python start-psyche.py --no-creds      # 跳过凭据 CSV，保留环境变量配置
    python start-psyche.py --offline       # 使用内置文字，禁用外部生成、语音和视觉

也可以直接双击仓库根目录的 start-psyche.cmd（Windows）或
start-psyche.command（macOS）。
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_PORT = 8421
PORT_WINDOW = range(DEFAULT_PORT, DEFAULT_PORT + 20)


def _desktop_dirs():
    """返回可能存放凭据 CSV 的桌面目录；兼容 Windows OneDrive 桌面。"""
    home = Path.home()
    candidates = [home / "Desktop", home / "桌面"]
    onedrive = os.environ.get("OneDrive") or os.environ.get("OneDriveConsumer")
    if onedrive:
        candidates.append(Path(onedrive) / "Desktop")
    userprofile = os.environ.get("USERPROFILE")
    if userprofile:
        candidates.append(Path(userprofile) / "Desktop")

    seen = set()
    for directory in candidates:
        try:
            resolved = directory.resolve()
        except OSError:
            continue
        if resolved in seen or not resolved.is_dir():
            continue
        seen.add(resolved)
        yield resolved


def _csv_has_creds(path: Path) -> bool:
    """桌面上常有一些名字像凭据、实际不是的 CSV；只认同时含 apiKey/apiHost 的。"""
    try:
        text = path.read_text(encoding="utf-8-sig")
    except (OSError, UnicodeError):
        return False
    fields = {}
    for line in text.splitlines():
        if "," in line:
            key, value = line.split(",", 1)
            fields[key.strip()] = value.strip().strip('"')
    return bool(fields.get("apiKey")) and bool(fields.get("apiHost"))


def discover_creds(explicit: str | None) -> Path | None:
    """按优先级找凭据：命令行 > PSYCHE_CREDS > 桌面常见导出文件名。"""
    if explicit:
        return Path(explicit).expanduser()
    env = os.environ.get("PSYCHE_CREDS", "").strip()
    if env:
        return Path(env).expanduser()

    patterns = ("*apiKey*.csv", "*apikey*.csv", "*APIKEY*.csv", "*DashScope*.csv", "*dashscope*.csv")
    for directory in _desktop_dirs():
        for pattern in patterns:
            for candidate in sorted(directory.glob(pattern)):
                if _csv_has_creds(candidate):
                    return candidate
    return None


def _complete_provider_env(environ=None) -> bool:
    env = os.environ if environ is None else environ
    if env.get("LLM_BASE_URL", "").strip() and env.get("LLM_MODEL", "").strip():
        return True
    if (env.get("CONVERSATION_ENDPOINT", "").strip()
            and env.get("CONVERSATION_MODEL", "").strip()):
        return True
    return False


def configure(creds: Path | None, *, explicit: bool = False) -> bool:
    """Apply a credential CSV with deterministic precedence.

    Priority: explicit CLI ``--creds`` > complete provider environment config >
    PSYCHE_CREDS/auto-discovered CSV defaults. A complete explicit provider
    configuration is never mixed with an automatically discovered CSV. Passing
    ``explicit=True`` (CLI flag) overwrites stale CSV-derived variables in this
    process and clears competing LLM_* provider variables so the chosen file is
    actually used. Returns True when CSV values were applied.
    """
    env = os.environ
    if creds is None:
        return False
    if not creds.is_file():
        raise SystemExit(f"凭据文件不存在：{creds}")
    if not explicit and _complete_provider_env(env):
        return False

    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    from voice.tts import load_creds

    key, host = load_creds(creds)
    base = host if host.startswith(("http://", "https://")) else f"https://{host}"
    endpoint = base.rstrip("/") + "/compatible-mode/v1/chat/completions"
    values = {
        "DASHSCOPE_API_KEY": key,
        "DASHSCOPE_API_HOST": host,
        "CONVERSATION_ENDPOINT": endpoint,
        "CONVERSATION_MODEL": "qwen-plus",
        "CONVERSATION_REVIEW_MODEL": "qwen-flash",
        "CONVERSATION_TOKEN": key,
        "CONVERSATION_TIMEOUT": "25",
    }
    if explicit:
        # Competing LLM_* variables take priority inside ChatProvider; clear
        # stale process values so an explicit --creds file is the real source.
        for name in ("LLM_BASE_URL", "LLM_MODEL", "LLM_REVIEW_MODEL", "LLM_API_KEY",
                     "LLM_TIMEOUT", "LLM_RESPONSE_FORMAT"):
            env.pop(name, None)
        env.update(values)
    else:
        for name, value in values.items():
            env.setdefault(name, value)
    return True


def _port_in_use(host: str, port: int) -> bool:
    family = socket.AF_INET6 if ":" in host else socket.AF_INET
    with socket.socket(family, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.2)
        return sock.connect_ex((host, port)) == 0


def _url_host(host: str) -> str:
    return f"[{host}]" if ":" in host and not host.startswith("[") else host


def _site_url(host: str, port: int) -> str:
    return f"http://{_url_host(host)}:{port}/user"


def choose_port(host: str, requested: int | None) -> int:
    """Select one port; refuse to silently shift away from an occupied port."""
    port = requested if requested is not None else DEFAULT_PORT
    if _port_in_use(host, port):
        raise SystemExit(
            f"端口 {port} 已被占用。请先停掉旧服务（避免同时打开多个版本），"
            "或显式用 --port 指定另一个端口。"
        )
    return port


def is_loopback_host(host: str) -> bool:
    return host.lower() in {"127.0.0.1", "localhost", "::1"}


def default_preflight_path() -> Path:
    """Default preflight file outside the repository so startup never dirties git."""
    return Path.home() / ".psyche" / "preflight.json"


def _git(args, *, strip=True):
    try:
        result = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True,
                                timeout=3, check=False)
        if result.returncode != 0:
            return ""
        return result.stdout.strip() if strip else result.stdout
    except Exception:
        return ""


def write_preflight(path, readiness, *, host, port, url, offline, profile="full"):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    def plain(value):
        if isinstance(value, dict):
            return {str(k): plain(v) for k, v in value.items() if isinstance(k, str)}
        if isinstance(value, (list, tuple)):
            return [plain(item) for item in value]
        if value is None or isinstance(value, (str, int, float, bool)):
            return value
        return None
    head = _git(["rev-parse", "HEAD"])
    # Keep the raw porcelain lines: the two status columns (including the
    # leading space of " M path"), quoted/rename paths and untracked markers
    # must not be destroyed by a global .strip().
    dirty_output = _git(["status", "--porcelain"], strip=False)
    dirty_files = [line for line in dirty_output.splitlines() if line]
    build = readiness.get("build") or {}
    payload = plain({
        "workdir": str(Path.cwd().resolve()),
        "root": str(ROOT),
        "head": head,
        "expected_commit": head,
        "dirty": bool(dirty_files),
        "dirty_files": dirty_files,
        "pid": os.getpid(),
        "host": host,
        "port": port,
        "url": url,
        "offline": bool(offline),
        "profile": profile,
        "browser": {
            "version": os.environ.get("PSYCHE_BROWSER_VERSION") or None,
            "device_labels": [],
            "note": "browser/device labels are collected by browser verification evidence",
        },
        "build": readiness.get("build"),
        "ready": readiness.get("ready"),
        "status": readiness.get("status"),
        "required": readiness.get("required"),
        "warnings": readiness.get("warnings") or [],
        "components": readiness.get("components"),
        "voices": readiness.get("voices"),
        "voice_catalog": readiness.get("voice_catalog"),
        "transport": readiness.get("transport"),
    }) or {}
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    return payload


def check_dependencies() -> bool:
    """只检查启动所需依赖；dashscope 只影响云端对话/TTS，不作为硬门槛。"""
    missing = []
    for module in ("flask", "flask_sock", "simple_websocket"):
        try:
            __import__(module)
        except ModuleNotFoundError:
            missing.append(module)

    if missing:
        print("缺少启动依赖：" + ", ".join(missing))
        print("请在项目根目录运行：")
        print(f"  {sys.executable} -m pip install -r requirements-live.txt")
        return False

    try:
        __import__("dashscope")
    except ModuleNotFoundError:
        print("提示：未安装 dashscope，云端对话/TTS 不可用；页面仍可用内置短句。")
        print(f"  {sys.executable} -m pip install dashscope")
    else:
        print("依赖检查通过：Flask / WebSocket / DashScope 可用。")
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--creds", help="控制台导出的 DashScope 凭据 CSV；不传就自动找桌面 CSV")
    parser.add_argument("--no-creds", action="store_true", help="跳过凭据 CSV，保留环境变量配置")
    parser.add_argument("--offline", action="store_true", help="仅使用内置文字，不连接生成、语音和视觉服务")
    parser.add_argument("--port", type=int, default=None, help=f"监听端口；默认 {DEFAULT_PORT}，被占用时报错")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--open", dest="open_browser", action="store_true", default=True, help="启动后打开浏览器（默认）")
    parser.add_argument("--no-open", dest="open_browser", action="store_false", help="不打开浏览器（测试/远程用）")
    parser.add_argument("--check", action="store_true", help="只检查依赖，不启动服务")
    parser.add_argument("--profile", choices=["full", "local-ui"], default="full",
                        help="full=完整语音答辩（必要项未就绪即失败）；local-ui=本地 UI 降级演示（无外部语音/模型也可看页面、文字、摄像头/照片）")
    parser.add_argument("--preflight", default=str(default_preflight_path()),
                        help="preflight.json 输出路径（默认在用户目录 ~/.psyche/，不污染工作树）")
    parser.add_argument("--allow-degraded", action="store_true",
                        help="向后兼容别名：等同 --profile local-ui")
    args = parser.parse_args()

    if not is_loopback_host(args.host):
        parser.error("监听地址必须是回环地址（127.0.0.1/localhost/::1）；"
                     "非回环地址需要 HTTPS 反向代理，本启动器拒绝局域网明文 HTTP。")

    if args.check:
        raise SystemExit(0 if check_dependencies() else 1)

    if (args.allow_degraded or args.offline) and args.profile == "full":
        args.profile = "local-ui"
    if args.offline and args.creds:
        parser.error("--offline 与 --creds 不可同时使用")
    creds = None if args.no_creds or args.offline else discover_creds(args.creds)
    try:
        enabled = configure(creds, explicit=bool(args.creds))
    except SystemExit as exc:
        if args.creds:
            # An explicitly requested credential file must never silently fall
            # back to unrelated inherited environment variables.
            raise SystemExit(f"凭据读取失败：{exc}") from exc
        # 桌面上可能有同名但不是 DashScope 的 CSV；不要因此让整个页面起不来。
        print(f"凭据读取失败：{exc}；将保留环境变量配置继续启动。", file=sys.stderr)
        creds, enabled = None, False
    if creds is not None and not enabled:
        # A complete explicit provider environment won; do not claim the CSV
        # was used (and do not merge auto-discovered credentials into it).
        print("环境变量已提供完整的对话模型配置，未使用自动发现的凭据 CSV。")
        creds = None
    # ASR 预热失败只影响麦克风，文字输入和摄像头不受影响；app 会自己降级。
    if not args.offline:
        os.environ.setdefault("VOICE_ASR_BACKEND", "funasr")

    # 先选端口再加载模型：端口被占用时可以立即退出，不用白等 ASR 预热。
    env_port = os.environ.get("PSYCHE_PORT", "").strip()
    requested = args.port if args.port is not None else (int(env_port) if env_port else None)
    port = choose_port(args.host, requested)

    if str(ROOT) not in sys.path:
        sys.path.insert(0, str(ROOT))
    try:
        from app import create_app
    except ModuleNotFoundError as exc:
        print(f"启动失败：缺少依赖 {exc.name}。", file=sys.stderr)
        print(f"请在项目根目录运行：{sys.executable} -m pip install -r requirements-live.txt", file=sys.stderr)
        raise SystemExit(1) from exc

    if args.offline:
        from app.media import Media
        application = create_app({"DIALOGUE_PROVIDER": False, "MEDIA": Media(), "VISION_ENABLED": False})
    else:
        print("正在加载应用与语音模型，首次启动可能需要十几秒……", flush=True)
        application = create_app()
    url = _site_url(args.host, port)
    extensions = getattr(application, "extensions", {})
    readiness_fn = extensions.get("psyche_readiness") if isinstance(extensions, dict) else None
    readiness = readiness_fn() if callable(readiness_fn) else {"ready": False, "status": "unknown",
                                                               "components": {}}
    if not isinstance(readiness, dict):
        readiness = {"ready": False, "status": "unknown", "components": {}}
    preflight = write_preflight(args.preflight, readiness, host=args.host, port=port,
                                url=url, offline=args.offline, profile=args.profile)
    print(f"preflight：{args.preflight}（profile={args.profile}）")
    for warning in (readiness.get("warnings") or []):
        print(f"降级警告：{warning.get('component')} · {warning.get('reason')}", file=sys.stderr)
    if not preflight["ready"]:
        failures = list(readiness.get("failures") or [])
        print("未就绪项：" + (", ".join(item.get("component", "unknown") for item in failures)
                              or "unknown"), file=sys.stderr)
        for item in failures:
            print(f"  - {item.get('component')}: {item.get('reason')}", file=sys.stderr)
        if args.profile == "full":
            print("完整语音答辩档案（--profile full）必要依赖未就绪，已拒绝启动。"
                  "修复依赖后重试；仅本地看页面/文字/摄像头可用 --profile local-ui。",
                  file=sys.stderr)
            raise SystemExit(1)
        print("本地 UI 降级演示（--profile local-ui）：允许未就绪项，缺失的语音/对话能力会按 /ready 禁用。",
              file=sys.stderr)
    print(f"数字人页：{url}")
    if args.offline:
        print("离线文字模式，未启用外部生成、语音与视觉。")
    elif enabled and creds is not None:
        print(f"DashScope 凭据 CSV：已读取 {creds.name}")
    else:
        print("DashScope 凭据 CSV：未读取，保留环境变量配置。")
    print("关闭这个终端窗口或按 Ctrl+C 停止服务。", flush=True)

    if args.open_browser:
        # create_app 会预热 ASR，端口要过几秒才真正监听；固定 sleep 会让浏览器
        # 先打开一个“连接被拒绝”的页面。这里轮询端口，就绪后再开。
        def open_when_ready() -> None:
            deadline = time.monotonic() + 40
            while time.monotonic() < deadline:
                try:
                    with socket.create_connection((args.host, port), timeout=0.5):
                        break
                except OSError:
                    time.sleep(0.3)
            webbrowser.open(url)

        threading.Thread(target=open_when_ready, daemon=True).start()

    try:
        application.run(host=args.host, port=port, debug=False, use_reloader=False)
    except OSError as exc:
        # 另一个窗口刚好抢占了端口时，不要甩一整段 traceback 给演示者。
        print(f"启动失败：{args.host}:{port} 无法监听（{exc}）。", file=sys.stderr)
        print("请关闭占用该端口的窗口，或用 --port 指定另一个端口。", file=sys.stderr)
        raise SystemExit(1) from exc
    except KeyboardInterrupt:
        print("\n服务已停止。")


if __name__ == "__main__":
    main()
