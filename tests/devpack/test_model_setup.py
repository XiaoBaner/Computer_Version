"""Public pinned model installers verify hashes and fail closed."""
import hashlib
import io
import json
import tarfile

from tools import setup_photo_fit, setup_vision_runtime


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def test_vision_runtime_check_reports_missing_and_mismatch(tmp_path, monkeypatch):
    monkeypatch.setattr(setup_vision_runtime, "REQUIRED_FILES", {
        "a.bin": _sha(b"good"),
        "nested/b.bin": _sha(b"second"),
    })
    installed, missing, mismatched = setup_vision_runtime.check(tmp_path)
    assert (installed, missing, mismatched) == (0, ["a.bin", "nested/b.bin"], [])
    (tmp_path / "a.bin").write_bytes(b"good")
    (tmp_path / "nested").mkdir()
    (tmp_path / "nested" / "b.bin").write_bytes(b"bad")
    installed, missing, mismatched = setup_vision_runtime.check(tmp_path)
    assert (installed, missing, mismatched) == (1, [], ["nested/b.bin"])


def test_vision_runtime_install_from_public_pinned_cache(tmp_path, monkeypatch):
    cjs = b'"use strict";exports.FaceLandmarker=1;\n'
    mjs = b"export const FaceLandmarker = 1;\n"
    model = b"MODEL-BYTES"
    wrapper = b"(function(){\nvar exports = self.Vision = {};\n" + cjs + b"\n})();\n"
    package_buf = io.BytesIO()
    with tarfile.open(fileobj=package_buf, mode="w:gz") as archive:
        for name, data in (("package/vision_bundle.cjs", cjs), ("package/vision_bundle.mjs", mjs)):
            info = tarfile.TarInfo(name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
    package_bytes = package_buf.getvalue()
    cache = tmp_path / "cache"
    cache.mkdir()
    (cache / "pkg.tgz").write_bytes(package_bytes)
    (cache / "face.task").write_bytes(model)
    monkeypatch.setattr(setup_vision_runtime, "PACKAGE_NAME", "pkg.tgz")
    monkeypatch.setattr(setup_vision_runtime, "PACKAGE_SHA256", _sha(package_bytes))
    monkeypatch.setattr(setup_vision_runtime, "MODEL_NAME", "face.task")
    monkeypatch.setattr(setup_vision_runtime, "MODEL_SHA256", _sha(model))
    monkeypatch.setattr(setup_vision_runtime, "PACKAGE_FILES", {
        "vendor/vision_bundle.mjs": ("package/vision_bundle.mjs", _sha(mjs)),
        "vendor/vision_bundle.cjs": ("package/vision_bundle.cjs", _sha(cjs)),
    })
    monkeypatch.setattr(setup_vision_runtime, "WRAPPER_FILE", "vendor/vision_bundle.js")
    monkeypatch.setattr(setup_vision_runtime, "WRAPPER_SHA256", _sha(wrapper))
    monkeypatch.setattr(setup_vision_runtime, "REQUIRED_FILES", {
        "vendor/vision_bundle.mjs": _sha(mjs),
        "vendor/vision_bundle.cjs": _sha(cjs),
        "vendor/vision_bundle.js": _sha(wrapper),
        "face.task": _sha(model),
    })
    manifest = setup_vision_runtime.install(cache, tmp_path / "dest")
    assert manifest["package_sha256"] == _sha(package_bytes)
    assert (tmp_path / "dest" / "vendor" / "vision_bundle.js").read_bytes() == wrapper
    assert json.loads((tmp_path / "dest" / "manifest.json").read_text(encoding="utf-8"))["files"]["face.task"] == _sha(model)
    installed, missing, mismatched = setup_vision_runtime.check(tmp_path / "dest")
    assert (installed, missing, mismatched) == (4, [], [])


def test_photo_model_check_reports_matching_hashes(tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(setup_photo_fit, "DEST", tmp_path)
    files = {
        "vision_bundle.mjs": b"mjs",
        "wasm/vision_wasm_internal.js": b"js",
        "wasm/vision_wasm_internal.wasm": b"wasm",
        "wasm/vision_wasm_nosimd_internal.js": b"js2",
        "wasm/vision_wasm_nosimd_internal.wasm": b"wasm2",
        "face_landmarker.task": b"face",
        "selfie_segmenter.tflite": b"seg",
    }
    monkeypatch.setattr(setup_photo_fit, "INSTALLED_HASHES", {name: _sha(data) for name, data in files.items()})
    monkeypatch.setattr(setup_photo_fit, "ASSETS", {
        setup_photo_fit.MODEL: ("url", _sha(files["face_landmarker.task"])),
        setup_photo_fit.MASK: ("url", _sha(files["selfie_segmenter.tflite"])),
    })
    assert setup_photo_fit.check_installed() == 1
    for name, data in files.items():
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
    assert setup_photo_fit.check_installed() == 0
    capsys.readouterr()


def test_shared_manifest_covers_all_seven_photo_and_eight_vision_files():
    from tools.model_hashes import PHOTO_MODEL_HASHES, VISION_MODEL_HASHES
    assert len(PHOTO_MODEL_HASHES) == 7
    assert len(VISION_MODEL_HASHES) == 8
    assert len(set(PHOTO_MODEL_HASHES.values())) >= 5
    assert set(setup_vision_runtime.REQUIRED_FILES) == set(VISION_MODEL_HASHES)
    assert set(setup_photo_fit.INSTALLED_HASHES) == set(PHOTO_MODEL_HASHES)
    assert all(len(value) == 64 for value in (*PHOTO_MODEL_HASHES.values(), *VISION_MODEL_HASHES.values()))
