"""Raw probe of the configured lab TTS relay /health (never prints the token)."""
from __future__ import annotations
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from devpack.envfile import DEFAULT_ENV_FILE, load_env_file


def main() -> int:
    out = Path(sys.argv[1])
    out.parent.mkdir(parents=True, exist_ok=True)
    loaded = load_env_file(DEFAULT_ENV_FILE)
    url = os.environ.get("PSYCHE_TTS_URL", "").rstrip("/")
    token_present = bool(os.environ.get("PSYCHE_TTS_TOKEN", "").strip())
    record = {"date": datetime.now(timezone.utc).isoformat(),
              "env_keys_loaded": loaded, "url_configured": bool(url),
              "url_host": urllib.parse.urlsplit(url).hostname if url else None,
              "token_present": token_present}
    if not url:
        record.update({"reached": False, "reason": "PSYCHE_TTS_URL not configured"})
    else:
        headers = {}
        if token_present:
            headers["Authorization"] = "Bearer " + os.environ["PSYCHE_TTS_TOKEN"]
        try:
            request = urllib.request.Request(url + "/health", headers=headers)
            with urllib.request.urlopen(request, timeout=8) as response:
                body = response.read().decode("utf-8", "replace")
                record.update({"reached": True, "status": response.status,
                               "body": body[:4000]})
        except urllib.error.HTTPError as error:
            body = error.read().decode("utf-8", "replace")
            record.update({"reached": True, "status": error.code, "body": body[:1000]})
        except Exception as error:
            record.update({"reached": False, "error": f"{type(error).__name__}: {error}"})
    out.write_text(json.dumps(record, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k: record.get(k) for k in ("url_configured", "url_host", "token_present", "reached", "status", "error")}, ensure_ascii=False))
    ok = record.get("reached") and record.get("status") == 200
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
