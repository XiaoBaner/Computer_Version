"""B037 real-browser fixture server (stdlib only).

Serves the real product ES modules from the repository root plus a minimal
same-origin harness page (b037_page.html) and synthetic image samples written
by b037_browser.mjs. The model readiness endpoint is deliberately intercepted
in-page by the test; this server still exposes a plain /ready for safety.
"""
from __future__ import annotations

import argparse
import json
import sys
import threading
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlparse

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
PAGE = HERE / "b037_page.html"
SAMPLES: Path | None = None


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT), **kwargs)

    def log_message(self, fmt, *args):
        pass

    def translate_path(self, path):
        parsed = urlparse(path).path
        if parsed in ("/", "/b037.html"):
            return str(PAGE)
        if parsed.startswith("/__samples/"):
            name = unquote(parsed[len("/__samples/"):])
            if not SAMPLES or "/" in name or "\\" in name or ".." in name:
                return str(HERE / "__missing__")
            return str(SAMPLES / name)
        return super().translate_path(path)

    def guess_type(self, path):
        lower = str(path).lower()
        if lower.endswith(".mjs") or lower.endswith(".js"):
            return "text/javascript; charset=utf-8"
        if lower.endswith(".html"):
            return "text/html; charset=utf-8"
        return super().guess_type(path)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self):
        parsed = urlparse(self.path).path
        if parsed == "/ready":
            payload = {
                "ready": True,
                "components": {"photo_avatar": {
                    "ready": True, "reason": None, "missing": [], "mismatched": [], "checked": 7,
                }},
            }
            body = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()


def main():
    global SAMPLES
    parser = argparse.ArgumentParser()
    parser.add_argument("--samples", required=True)
    args = parser.parse_args()
    SAMPLES = Path(args.samples).resolve()
    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    print("PORT %d" % server.server_address[1], flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
