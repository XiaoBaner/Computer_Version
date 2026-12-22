"""Clean-checkout identity binding for raw evidence scripts."""
from __future__ import annotations
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))


def _git(args):
    try:
        result = subprocess.run(["git", *args], cwd=ROOT, capture_output=True,
                                text=True, timeout=5, check=False)
        return result.stdout.strip() if result.returncode == 0 else ""
    except Exception:
        return ""


def local_identity():
    from app import build_info
    head = _git(["rev-parse", "HEAD"])
    dirty_output = _git(["status", "--porcelain"])
    dirty_files = [line for line in dirty_output.splitlines() if line.strip()]
    build = build_info(head)
    return {
        "expected_commit": head,
        "source_manifest": build.get("source_manifest"),
        "frontend_hash": build.get("frontend_hash"),
        "frontend_hash_algorithm": build.get("frontend_hash_algorithm"),
        "dirty": bool(dirty_files),
        "dirty_files": dirty_files,
    }


def build_matches(identity: dict, server_build: dict | None) -> tuple[bool, str | None]:
    if identity.get("dirty"):
        return False, "local checkout is dirty: " + ", ".join(identity.get("dirty_files", []))
    if not identity.get("expected_commit") or not identity.get("frontend_hash"):
        return False, "local expected commit/frontend hash unavailable"
    if not isinstance(server_build, dict):
        return False, "server build metadata missing"
    if server_build.get("commit") != identity.get("expected_commit"):
        return False, (f"commit mismatch: expected {identity.get('expected_commit')}, "
                       f"server {server_build.get('commit')}")
    if server_build.get("frontend_hash") != identity.get("frontend_hash"):
        return False, (f"frontend_hash mismatch: expected {identity.get('frontend_hash')}, "
                       f"server {server_build.get('frontend_hash')}")
    return True, None
