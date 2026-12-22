"""Collect raw evidence from a REAL running app: bootstrap voices + every preview.

No secrets are read or printed. The server must already be configured with a
real TTS backend (lab relay or cloud). If a voice fails, the script records the
failure and exits nonzero instead of claiming success.
"""
from __future__ import annotations

import argparse
import hashlib
import http.cookiejar
import json
import struct
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
import sys
ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
from tools.audit.identity import build_matches, local_identity


def wav_info(data: bytes) -> dict:
    if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return {"valid_wav": False}
    pos = 12
    rate = channels = bits = 0
    pcm_len = 0
    while pos + 8 <= len(data):
        chunk_id = data[pos:pos + 4]
        size = struct.unpack("<I", data[pos + 4:pos + 8])[0]
        body = data[pos + 8:pos + 8 + size]
        if chunk_id == b"fmt " and len(body) >= 16:
            fmt, channels, rate, _byte_rate, _align, bits = struct.unpack("<HHIIHH", body[:16])
            if fmt != 1:
                return {"valid_wav": False}
        elif chunk_id == b"data":
            pcm_len = len(body)
        pos += 8 + size + (size & 1)
    duration = round(pcm_len / max(1, rate * channels * (bits // 8)), 3) if rate else 0
    return {"valid_wav": True, "channels": channels, "sample_rate": rate,
            "bits": bits, "pcm_bytes": pcm_len, "duration_s": duration}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--label", default="real-tts")
    args = parser.parse_args()
    parsed = urllib.parse.urlsplit(args.url)
    if parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise SystemExit("loopback URL required")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    outdir = Path(args.output_dir)
    outdir.mkdir(parents=True, exist_ok=True)
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    opener.open(origin + "/", timeout=10).read()
    page_id = "audit-tts-" + datetime.now(timezone.utc).strftime("%Y%m%d%H%M%S")
    bootstrap = json.loads(opener.open(urllib.request.Request(
        origin + "/api/session/bootstrap", headers={"X-Page-ID": page_id}), timeout=10).read())
    try:
        ready = json.loads(urllib.request.urlopen(origin + "/ready", timeout=10).read())
    except urllib.error.HTTPError as error:
        ready = json.loads(error.read()) if error.headers.get_content_type() == "application/json" else {"error": error.code}
    voices = bootstrap.get("voices", [])
    results = []
    for voice in voices:
        vid = voice["id"]
        started = time.monotonic()
        request = urllib.request.Request(
            origin + f"/api/voices/{urllib.parse.quote(vid)}/preview",
            data=b"{}", method="POST",
            headers={"Content-Type": "application/json", "Origin": origin},
        )
        record = {"voice_id": vid, "name": voice.get("name")}
        try:
            with opener.open(request, timeout=60) as response:
                body = response.read()
                record.update({
                    "status": response.status,
                    "content_type": response.headers.get("Content-Type"),
                    "x_voice_id": response.headers.get("X-Voice-ID"),
                    "bytes": len(body),
                    "sha256": hashlib.sha256(body).hexdigest(),
                    **wav_info(body),
                })
                wav_path = outdir / f"{args.label}-{vid}.wav"
                wav_path.write_bytes(body)
                record["wav_file"] = wav_path.name
                ok = (response.status == 200 and record.get("valid_wav") is True
                      and record.get("duration_s", 0) > 0
                      and response.headers.get("X-Voice-ID") == vid)
        except urllib.error.HTTPError as error:
            raw = error.read()
            record.update({"status": error.code, "error_body": raw[:1000].decode("utf-8", "replace")})
            ok = False
        except Exception as error:
            record.update({"status": None, "error": f"{type(error).__name__}: {error}"})
            ok = False
        record["elapsed_ms"] = round((time.monotonic() - started) * 1000)
        record["passed"] = bool(ok)
        results.append(record)
    identity = local_identity()
    server_build = ready.get("build") if isinstance(ready, dict) else bootstrap.get("build")
    identity_ok, identity_error = build_matches(identity, server_build)
    tts_component = (ready.get("components", {}).get("tts") if isinstance(ready, dict) else None)
    tts_ready_ok = bool(isinstance(tts_component, dict)
                        and tts_component.get("ready") is True
                        and tts_component.get("verified") is True
                        and tts_component.get("configured") is True
                        and tts_component.get("backend") in ("lab", "cloud"))
    ready_available = set((tts_component or {}).get("available_voices") or [])
    bootstrap_ids = [v["id"] for v in voices]
    # README claims complete agreement, so require set equality (both non-empty),
    # not merely a subset.
    voices_match_readiness = bool(bootstrap_ids) and set(bootstrap_ids) == ready_available
    rates = [r.get("sample_rate") for r in results if r.get("passed")]
    valid_rate_values = (16000, 22050, 24000)
    sample_rates_ok = bool(rates) and all(rate in valid_rate_values for rate in rates)
    consistent_sample_rate = sample_rates_ok and len(set(rates)) == 1
    pcm_format_ok = all(r.get("channels") == 1 and r.get("bits") == 16 for r in results if r.get("passed"))
    checks = {
        "build_identity_matched": identity_ok,
        "tts_backend_ready_and_verified": tts_ready_ok,
        "bootstrap_tts_feature_enabled": bool((bootstrap.get("features") or {}).get("tts") is True),
        "bootstrap_voices_match_readiness": voices_match_readiness,
        "all_voices_passed": bool(results) and all(r["passed"] for r in results),
        "valid_sample_rates": sample_rates_ok,
        "consistent_sample_rate": consistent_sample_rate,
        "pcm_s16le_mono": pcm_format_ok,
    }
    output = {
        "date": datetime.now(timezone.utc).isoformat(),
        "url": args.url,
        "identity": identity,
        "buildBinding": {"matched": identity_ok, "error": identity_error,
                         "server_build": server_build},
        "bootstrap": {k: bootstrap.get(k) for k in ("voice", "voices", "voice_catalog", "build")},
        "bootstrap_features": bootstrap.get("features"),
        "readiness": {k: ready.get(k) for k in ("ready", "status", "warnings", "components", "build")} if isinstance(ready, dict) else ready,
        "tts_component": tts_component,
        "enumeration": {"available_voices": bootstrap_ids,
                        "attempted": len(results),
                        "passed": sum(1 for r in results if r["passed"]),
                        "failed": [r for r in results if not r["passed"]],
                        "sample_rates": sorted(set(rates))},
        "checks": checks,
        "results": results,
    }
    output["passed"] = all(checks.values())
    path = outdir / f"{args.label}.json"
    path.write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"passed": output["passed"], "voices": output["enumeration"],
                      "backend": (output["tts_component"] or {}).get("backend"),
                      "output": str(path)}, ensure_ascii=False))
    return 0 if output["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
