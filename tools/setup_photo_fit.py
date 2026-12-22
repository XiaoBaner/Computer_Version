"""Install pinned MediaPipe web files for the automatic browser portrait rig."""
import argparse
import hashlib
from io import BytesIO
from pathlib import Path
import sys
import tarfile
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
DEST = ROOT / "web/avatar-preview/forge/models"
PACKAGE = "mediapipe-tasks-vision-0.10.22-rc.20250304.tgz"
MODEL = "face_landmarker.task"
MASK = "selfie_segmenter.tflite"
ASSETS = {
    MASK: ("https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite",
           "191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b"),
    PACKAGE: ("https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-0.10.22-rc.20250304.tgz",
              "22394f64b4ad92d1e97a586ea08002d73735a390b726af40beac9bb3b0cc6563"),
    MODEL: ("https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task",
            "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff"),
}
from tools.model_hashes import PHOTO_MODEL_HASHES
INSTALLED_HASHES = dict(PHOTO_MODEL_HASHES)


def read_asset(name, cache):
    url, digest = ASSETS[name]
    if cache:
        data = (cache / name).read_bytes()
    else:
        with urlopen(url, timeout=90) as response:
            data = response.read(32 * 1024 * 1024)
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"Integrity check failed for {name}")
    return data


def check_installed():
    """Verify required files exist, are non-empty, and pinned models match hashes."""
    names = ["vision_bundle.mjs"] + [
        f"wasm/vision_wasm{suffix}_internal.{ext}"
        for suffix in ("", "_nosimd") for ext in ("js", "wasm")
    ] + [MODEL, MASK]
    missing, bad, ok = [], [], []
    for name in names:
        path = DEST / name
        if not path.is_file() or path.stat().st_size <= 0:
            missing.append(name)
            continue
        expected = INSTALLED_HASHES.get(name)
        if expected:
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            if digest != expected:
                bad.append(name)
                continue
        ok.append(name)
    print(f"installed={len(ok)}/{len(names)} missing={len(missing)} hash_mismatch={len(bad)}")
    for name in missing:
        print(f"  missing: {name}")
    for name in bad:
        print(f"  hash_mismatch: {name}")
    return 0 if not missing and not bad else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, help="Use already downloaded files")
    parser.add_argument("--check", action="store_true",
                        help="Verify the local model package without downloading anything")
    args = parser.parse_args()
    if args.check:
        raise SystemExit(check_installed())
    data = read_asset(PACKAGE, args.cache)
    files = {name: read_asset(name, args.cache) for name in (MODEL, MASK)}
    names = ["vision_bundle.mjs"] + [
        f"wasm/vision_wasm{suffix}_internal.{ext}"
        for suffix in ("", "_nosimd") for ext in ("js", "wasm")
    ]
    with tarfile.open(fileobj=BytesIO(data), mode="r:gz") as archive:
        for name in names:
            with archive.extractfile("package/" + name) as source:
                files[name] = source.read()
    for name, content in files.items():
        target = DEST / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
    print("Installed local MediaPipe Face Landmarker and Selfie Segmenter")


if __name__ == "__main__":
    main()
