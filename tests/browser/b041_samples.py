"""Deterministic B041 photo samples derived from in-repo fictional portrait assets.

A061/A062 require the real local MediaPipe model (no detector doubles). The repo
ships only fictional illustration portraits (assets/avatar/psyche-v1 and
web/avatar-preview/characters). This helper copies those as positive samples and
builds the six negative classes from the same fictional assets:

  no_person       repo scenery photo (no face)
  multi_faces     two fictional faces side by side
  severe_profile  perspective yaw warp of the fictional face (no usable frontal face)
  closed_eyes     closed-eyelid layer composited on the base portrait
  open_mouth      wide-mouth layer composited on the base portrait
  no_foreground   tight face crop whose matte fails the foreground gate

No real person's photo is used or written outside the isolated runtime folder.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import shutil
from pathlib import Path

import numpy as np
from PIL import Image


def yaw_warp(img: Image.Image, theta_deg: float, d: float, cx: float, cy: float) -> Image.Image:
    w, h = img.size
    arr = np.asarray(img)
    th = np.radians(theta_deg)
    yy, xx = np.mgrid[0:h, 0:w]
    v = xx - cx
    u = v * d / (np.cos(th) - v * np.sin(th))
    xs = np.clip(np.round(cx + u), 0, w - 1).astype(np.int32)
    ys = np.clip(np.round(yy), 0, h - 1).astype(np.int32)
    return Image.fromarray(arr[ys, xs])


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--root", required=True)
    parser.add_argument("--out", required=True)
    args = parser.parse_args()
    root = Path(args.root).resolve()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    neutral_path = root / "assets/avatar/psyche-v1/references/neutral.png"
    lin_path = root / "web/avatar-preview/characters/lin.png"
    tang_path = root / "web/avatar-preview/characters/tang.png"
    lake_path = root / "web/avatar-preview/photos/lake.jpg"
    eyelids_closed = root / "assets/avatar/psyche-v1/eyelids/closed.png"
    mouth_wide = root / "assets/avatar/psyche-v1/mouths/wide.png"

    neutral = Image.open(neutral_path).convert("RGBA")
    lin = Image.open(lin_path).convert("RGBA")
    closed = Image.open(eyelids_closed).convert("RGBA")
    wide = Image.open(mouth_wide).convert("RGBA")

    samples = []

    def record(name: str, kind: str, path: Path, source: str, note: str) -> None:
        with Image.open(path) as im:
            size = list(im.size)
        samples.append({
            "name": name, "kind": kind, "file": str(path), "source": source,
            "note": note, "size": size,
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
        })

    for name, kind, src, note in [
        ("pos_psyche", "positive", neutral_path, "fictional Psyche portrait (repo asset, copied)"),
        ("pos_lin", "positive", lin_path, "fictional Lin character portrait (repo asset, copied)"),
        ("pos_tang", "positive", tang_path, "fictional Tang character portrait (repo asset, copied)"),
    ]:
        dst = out / f"{name}.png"
        shutil.copyfile(src, dst)
        record(name, kind, dst, str(src.relative_to(root)), note)

    dst = out / "neg_no_person.jpg"
    shutil.copyfile(lake_path, dst)
    record("neg_no_person", "negative:no_person", dst, str(lake_path.relative_to(root)),
           "repo scenery photo, no person")

    dst = out / "neg_multi_faces.png"
    multi = Image.new("RGBA", (2200, 1448), (0, 0, 0, 0))
    multi.alpha_composite(neutral, (0, 0))
    multi.alpha_composite(lin, (1114, 0))
    multi.save(dst)
    record("neg_multi_faces", "negative:multi_faces", dst, "assets/avatar/psyche-v1/references/neutral.png + web/avatar-preview/characters/lin.png",
           "two fictional faces side by side on transparent canvas")

    dst = out / "neg_severe_profile.png"
    yaw_warp(neutral, 40, 700, 545, 420).save(dst)
    record("neg_severe_profile", "negative:severe_profile", dst, "assets/avatar/psyche-v1/references/neutral.png",
           "perspective yaw warp (40 deg, depth 700px) simulating a severe side turn")

    dst = out / "neg_closed_eyes.png"
    Image.alpha_composite(neutral, closed).save(dst)
    record("neg_closed_eyes", "negative:closed_eyes", dst, "assets/avatar/psyche-v1/eyelids/closed.png",
           "closed eyelid layer composited on the base portrait")

    dst = out / "neg_open_mouth.png"
    Image.alpha_composite(neutral, wide).save(dst)
    record("neg_open_mouth", "negative:open_mouth", dst, "assets/avatar/psyche-v1/mouths/wide.png",
           "wide-open mouth layer composited on the base portrait")

    dst = out / "neg_no_foreground.png"
    neutral.crop((330, 180, 760, 660)).save(dst)
    record("neg_no_foreground", "negative:no_foreground", dst, "assets/avatar/psyche-v1/references/neutral.png",
           "tight face crop (430x480): subject fills frame so matte finds no valid separated foreground")

    (out / "samples.json").write_text(json.dumps(samples, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps(samples, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
