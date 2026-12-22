"""Install or verify local browser vision runtime files from public pinned sources.

This is the public, hash-verified equivalent of the photo-fit setup for the
realtime camera runtime under ``vision/runtime/models/``. It downloads only
from the two pinned public URLs below, verifies the tarball/model hashes, and
extracts a fixed allow-list into the git-ignored runtime directory. It never
executes the downloaded JavaScript and never prints credentials.

Usage:
    python tools/setup_vision_runtime.py            # install/update
    python tools/setup_vision_runtime.py --check    # verify local files/hashes
    python tools/setup_vision_runtime.py --cache DIR
"""
from __future__ import annotations

import argparse
import hashlib
import io
import json
import tarfile
from pathlib import Path
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
DEST = ROOT / "vision" / "runtime" / "models"

PACKAGE_NAME = "mediapipe-tasks-vision-0.10.22-rc.20250304.tgz"
PACKAGE_URL = "https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-0.10.22-rc.20250304.tgz"
PACKAGE_SHA256 = "22394f64b4ad92d1e97a586ea08002d73735a390b726af40beac9bb3b0cc6563"
MODEL_NAME = "face_landmarker.task"
MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task"
MODEL_SHA256 = "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"

# Pinned hashes of the extracted files as shipped in the pinned tarball.
PACKAGE_FILES = {
    "vendor/vision_bundle.mjs": ("package/vision_bundle.mjs",
                                 "3252b10e0fd26c4095e4b6ee545c1c898120b3a3813388ecd4876abe6f1399a9"),
    "vendor/vision_bundle.cjs": ("package/vision_bundle.cjs",
                                 "ea86a96c1f61c4ff97e4b7ba764cd0a61a78d30ccebe766daa0f8f15f79049d1"),
    "wasm/vision_wasm_internal.js": ("package/wasm/vision_wasm_internal.js",
                                     "4a97e2520ba506c680ecd6ba6acfb146888afa0e2746d57f205352bc6ebb82eb"),
    "wasm/vision_wasm_internal.wasm": ("package/wasm/vision_wasm_internal.wasm",
                                       "f00ec4731faa23b3e714d00e88d4d10e2df5c0a427d3a2b4ae6e3526fdd14ef7"),
    "wasm/vision_wasm_nosimd_internal.js": ("package/wasm/vision_wasm_nosimd_internal.js",
                                           "927def7b465c51b86e4b3060f93646aca4e27121f4b8fc0483786e407ea9cf1f"),
    "wasm/vision_wasm_nosimd_internal.wasm": ("package/wasm/vision_wasm_nosimd_internal.wasm",
                                             "3821ea9b1f7fb8c549ef2a064ef5c85750bf375c545a49fd6eea0df44a95f1f4"),
}
# Classic worker importScripts needs a global `Vision`; the package ships only
# ESM/CJS. This deterministic wrapper exposes `self.Vision` from the pinned CJS.
WRAPPER_FILE = "vendor/vision_bundle.js"
WRAPPER_SHA256 = "853a3aee2e0d6562a13296f863cf177c40758ea97c74e37ec2e2270eb1d1176a"
REQUIRED_FILES = {
    **{name: digest for name, (_, digest) in PACKAGE_FILES.items()},
    WRAPPER_FILE: WRAPPER_SHA256,
    MODEL_NAME: MODEL_SHA256,
}


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _read_source(url: str, cache: Path | None, name: str) -> bytes:
    if cache is not None:
        path = cache / name
        if not path.is_file():
            raise ValueError(f"cache file missing: {name}")
        return path.read_bytes()
    with urlopen(url, timeout=120) as response:
        data = response.read(64 * 1024 * 1024)
    return data


def _extract_package(data: bytes) -> dict[str, bytes]:
    files: dict[str, bytes] = {}
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
        for target, (member_name, expected) in PACKAGE_FILES.items():
            try:
                member = archive.getmember(member_name)
            except KeyError as exc:
                raise ValueError(f"package member missing: {member_name}") from exc
            source = archive.extractfile(member)
            if source is None:
                raise ValueError(f"package member is not a file: {member_name}")
            content = source.read()
            if sha256_bytes(content) != expected:
                raise ValueError(f"hash mismatch for extracted {member_name}")
            files[target] = content
    cjs = files["vendor/vision_bundle.cjs"]
    wrapper = b"(function(){\nvar exports = self.Vision = {};\n" + cjs + b"\n})();\n"
    if sha256_bytes(wrapper) != WRAPPER_SHA256:
        raise ValueError("generated classic bundle hash mismatch")
    files[WRAPPER_FILE] = wrapper
    return files


def install(cache: Path | None = None, dest: Path = DEST) -> dict:
    package = _read_source(PACKAGE_URL, cache, PACKAGE_NAME)
    if sha256_bytes(package) != PACKAGE_SHA256:
        raise ValueError("tasks-vision package SHA-256 mismatch")
    model = _read_source(MODEL_URL, cache, MODEL_NAME)
    if sha256_bytes(model) != MODEL_SHA256:
        raise ValueError("face_landmarker.task SHA-256 mismatch")
    files = _extract_package(package)
    files[MODEL_NAME] = model
    for name, content in files.items():
        target = dest / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
    manifest = {
        "source": "public-pinned",
        "package": PACKAGE_URL,
        "package_sha256": PACKAGE_SHA256,
        "model": MODEL_URL,
        "model_sha256": MODEL_SHA256,
        "files": {name: sha256_bytes(content) for name, content in sorted(files.items())},
    }
    (dest / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    return manifest


def check(dest: Path = DEST) -> tuple[int, list[str], list[str]]:
    missing, mismatched = [], []
    for name, expected in sorted(REQUIRED_FILES.items()):
        path = dest / name
        if not path.is_file() or path.stat().st_size <= 0:
            missing.append(name)
            continue
        if sha256_bytes(path.read_bytes()) != expected:
            mismatched.append(name)
    installed = len(REQUIRED_FILES) - len(missing) - len(mismatched)
    return installed, missing, mismatched


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, help="Use already downloaded files from this directory")
    parser.add_argument("--check", action="store_true", help="Verify local files/hashes without downloading")
    parser.add_argument("--dest", type=Path, default=DEST, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.check:
        installed, missing, mismatched = check(args.dest)
        print(f"installed={installed}/{len(REQUIRED_FILES)} missing={len(missing)} hash_mismatch={len(mismatched)}")
        for name in missing:
            print(f"  missing: {name}")
        for name in mismatched:
            print(f"  hash_mismatch: {name}")
        return 0 if not missing and not mismatched else 1
    manifest = install(args.cache, args.dest)
    print(f"Installed local vision runtime ({len(manifest['files'])} files) into {args.dest}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
