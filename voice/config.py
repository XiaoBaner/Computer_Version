"""Shared launch configuration and credential resolution helpers.

Runtime (``app/media.py``), launcher (``tools/run_local_demo.py``) and
self-check (``devpack/check_env.py``) must agree on backend normalization and
which credential CSV (if any) is actually applied. Nothing here prints or logs
credential values.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Mapping

VALID_TTS_BACKENDS = ("auto", "cloud", "lab")


def normalize_tts_backend(value: str | None) -> str:
    """Normalize PSYCHE_TTS_BACKEND exactly like the runtime selector."""
    backend = (value or "auto").strip().lower()
    return backend if backend in VALID_TTS_BACKENDS else "auto"


def complete_provider_env(environ: Mapping[str, str] | None = None) -> bool:
    """True when env alone provides a complete dialogue provider config."""
    env = os.environ if environ is None else environ
    return bool(
        (env.get("LLM_BASE_URL", "").strip() and env.get("LLM_MODEL", "").strip())
        or (env.get("CONVERSATION_ENDPOINT", "").strip()
            and env.get("CONVERSATION_MODEL", "").strip())
    )


def read_credential_fields(path: str | Path) -> tuple[str, str]:
    """Parse apiKey/apiHost from a DashScope console CSV; raise on missing fields."""
    fields: dict[str, str] = {}
    for line in Path(path).read_text(encoding="utf-8-sig").splitlines():
        if "," in line:
            key, value = line.split(",", 1)
            fields[key.strip().lstrip("\ufeff")] = value.strip().strip('"')
    api_key = fields.get("apiKey", "").strip()
    api_host = fields.get("apiHost", "").strip()
    if not (api_key and api_host):
        raise ValueError("凭据 CSV 缺少 apiKey/apiHost")
    return api_key, api_host


def tts_override() -> tuple[str, str, str] | None:
    """Optional speech-only CSV. An invalid explicit choice must fail closed."""
    value = os.environ.get("PSYCHE_TTS_CREDS")
    if value is None:
        return None
    try:
        path = Path(value.strip()).expanduser()
        key, host = read_credential_fields(path)
    except (OSError, ValueError, RuntimeError):
        raise ValueError("PSYCHE_TTS_CREDS 无效，请检查云语音凭据文件。") from None
    return str(path), key, host


def resolve_tts_credentials(launch_state: dict | None = None) -> tuple[bool, str | None]:
    """Return configured/path only. Never change credentials for the chat provider."""
    try:
        override = tts_override()
    except ValueError:
        return False, None
    if override is not None:
        return True, override[0]
    if launch_state is None:
        launch_state = resolve_launch_credentials(None, discover_desktop=False)
    env_pair = (os.environ.get("DASHSCOPE_API_KEY", "").strip()
                and os.environ.get("DASHSCOPE_API_HOST", "").strip())
    path = (launch_state.get("csv_path")
            if launch_state.get("csv_applied") and not env_pair else None)
    return bool(launch_state.get("dashscope_configured")), path


def _has_credential_fields(path: Path) -> bool:
    try:
        read_credential_fields(path)
        return True
    except (OSError, UnicodeError, ValueError):
        return False


def desktop_dirs(environ: Mapping[str, str] | None = None):
    env = os.environ if environ is None else environ
    home = Path.home()
    candidates = [home / "Desktop", home / "桌面"]
    onedrive = env.get("OneDrive") or env.get("OneDriveConsumer")
    if onedrive:
        candidates.append(Path(onedrive) / "Desktop")
    userprofile = env.get("USERPROFILE")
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


def discover_credential_path(explicit: str | None = None,
                             environ: Mapping[str, str] | None = None, *,
                             discover_desktop: bool = True) -> Path | None:
    """Priority: explicit CLI > PSYCHE_CREDS > desktop CSV patterns."""
    if explicit:
        return Path(explicit).expanduser()
    env = os.environ if environ is None else environ
    configured = env.get("PSYCHE_CREDS", "").strip()
    if configured:
        return Path(configured).expanduser()
    if not discover_desktop:
        return None
    patterns = ("*apiKey*.csv", "*apikey*.csv", "*APIKEY*.csv",
                "*DashScope*.csv", "*dashscope*.csv")
    for directory in desktop_dirs(env):
        for pattern in patterns:
            for candidate in sorted(directory.glob(pattern)):
                if _has_credential_fields(candidate):
                    return candidate
    return None


def resolve_launch_credentials(explicit: str | None = None,
                               environ: Mapping[str, str] | None = None, *,
                               discover_desktop: bool = True) -> dict:
    """Return non-secret metadata describing the launcher's effective credentials.

    Mirrors ``tools.run_local_demo.configure`` precedence:
    explicit CLI --creds > complete provider env > PSYCHE_CREDS/desktop CSV.
    A missing/invalid auto-discovered CSV is ignored (launcher falls back to
    existing env); a complete provider env causes auto-discovered CSV to be
    ignored rather than mixed in.
    """
    env = os.environ if environ is None else environ
    provider_complete = complete_provider_env(env)
    info = {
        "explicit": bool(explicit),
        "provider_env_complete": provider_complete,
        "csv_path": None,
        "csv_status": "none",
        "csv_applied": False,
        "dashscope_key_source": "env" if env.get("DASHSCOPE_API_KEY", "").strip() else "none",
        "dashscope_host_source": "env" if env.get("DASHSCOPE_API_HOST", "").strip() else "none",
        "dashscope_configured": False,
        "provider_configured": False,
    }
    key = env.get("DASHSCOPE_API_KEY", "").strip()
    host = env.get("DASHSCOPE_API_HOST", "").strip()
    csv_key = csv_host = None

    if explicit:
        path = Path(explicit).expanduser()
        info["csv_path"] = str(path)
        if not path.is_file():
            info["csv_status"] = "missing_file"
        else:
            try:
                csv_key, csv_host = read_credential_fields(path)
                info["csv_status"] = "applied"
                info["csv_applied"] = True
            except (OSError, UnicodeError, ValueError):
                info["csv_status"] = "invalid_file"
        if info["csv_applied"]:
            key, host = csv_key, csv_host
            info["dashscope_key_source"] = "csv"
            info["dashscope_host_source"] = "csv"
        else:
            # Launcher refuses to start when explicit --creds cannot be used.
            key = host = ""
            info["dashscope_key_source"] = info["dashscope_host_source"] = "none"
    elif provider_complete:
        # Launcher explicitly refuses to mix auto-discovered CSV into complete env.
        info["csv_status"] = "ignored_complete_provider_env"
        if discover_desktop:
            ignored_path = discover_credential_path(None, env)
            if ignored_path is not None:
                info["csv_path"] = str(ignored_path)
        elif env.get("PSYCHE_CREDS", "").strip():
            info["csv_path"] = str(Path(env["PSYCHE_CREDS"].strip()).expanduser())
    else:
        path = discover_credential_path(None, env, discover_desktop=discover_desktop)
        if path is not None:
            info["csv_path"] = str(path)
            if not path.is_file():
                info["csv_status"] = "missing_file"
            else:
                try:
                    csv_key, csv_host = read_credential_fields(path)
                    info["csv_status"] = "applied"
                    info["csv_applied"] = True
                except (OSError, UnicodeError, ValueError):
                    info["csv_status"] = "invalid_file"
        if info["csv_applied"]:
            # configure() uses env.setdefault: existing env wins, missing key/host fills from CSV.
            if not key:
                key, info["dashscope_key_source"] = csv_key, "csv"
            if not host:
                host, info["dashscope_host_source"] = csv_host, "csv"

    if explicit and not info["csv_applied"]:
        info["dashscope_configured"] = False
        info["provider_configured"] = False
    else:
        info["dashscope_configured"] = bool(key and host)
        info["provider_configured"] = bool(provider_complete or info["csv_applied"])
    return info
