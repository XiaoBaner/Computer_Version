"""Cross-platform build identity must not depend on CRLF vs LF checkout bytes."""
from app import build_info, ROOT
import app as app_module


def test_frontend_hash_is_line_ending_normalized(tmp_path, monkeypatch):
    files = ["a.mjs", "b.css"]
    lf = tmp_path / "lf"
    crlf = tmp_path / "crlf"
    for root, newline in ((lf, b"\n"), (crlf, b"\r\n")):
        root.mkdir()
        for name in files:
            (root / name).write_bytes(b"line1" + newline + b"line2" + newline)
    monkeypatch.setattr(app_module, "_FRONTEND_BUILD_FILES", tuple(files))
    monkeypatch.setattr(app_module, "ROOT", lf)
    a = build_info("deadbeef")
    monkeypatch.setattr(app_module, "ROOT", crlf)
    b = build_info("deadbeef")
    assert a["frontend_hash"] == b["frontend_hash"]
    assert a["source_manifest"] == b["source_manifest"]
    assert a["commit"] == b["commit"] == "deadbeef"
    assert a["frontend_hash_algorithm"] == "sha256-lf-normalized-first16"
