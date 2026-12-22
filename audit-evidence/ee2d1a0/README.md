# Audit evidence — code commit `ee2d1a0`

All files here are raw outputs from real services/browser on 2026-12-22, not synthesized fixtures.
The running server was built from `ee2d1a0831559ae583e0b464db4ef34ef714efd3` (later commit `ccf4a6b`
only adds `websocket-client` to `requirements.txt`). No API keys, tokens or cookies are stored.

- `ready.json` — `/ready` at evidence time: `ready=true`, `status=degraded` (unapproved crisis text is a non-blocking warning; Places365 local package absent).
- `preflight.json` — launcher-generated preflight.
- `versions.json` — environment, build, browser and summary numbers extracted from the raw files.
- `tts/tts-real.json` + `tts/tts-real-B.wav` — every bootstrap-available voice synthesized through the real Flask preview endpoint (`backend=cloud`, `cosyvoice-v2` / `longxiaochun_v2`, `B`); WAV decoded and hashed.
- `tts/lab-relay-probe.json` — raw lab relay `/health` probe: **HTTP 502** at `10.156.0.14:5041`; lab TTS real-service verification is therefore **BLOCKED**, while cloud TTS above is real synthesis.
- `stream/stream-real.json` + `stream/stream-real.wav` — real provider streaming turn through WebSocket: approved deltas equal caption snapshot, 2 captions/2 audio sentences, 456,504 PCM bytes decoded to WAV.
- `camera/camera-chrome.json` — Chrome 159 CDP camera state verification: fake device 20/20 cycles, physical `AMD Privacy View camera` 20/20 cycles, permission denied 5/5, same-session denied→granted recovery passed; every close asserts old track `readyState === "ended"`; no `--use-fake-ui-for-media-stream`.
- `photo/photo-evidence.json` + PNGs — real Chrome upload of repo fictional portrait `assets/avatar/psyche-v1/references/neutral.png`: 7 detection steps passed, quality 98/100/100/100/92/100/100, saved `pr65-webgl2` record to IndexedDB with `detection.matteEdge=true`, `mouthRig=true`, alpha corners `[0,0,0,0]`, visible ratio 0.594, reload restore passed, delete + reload passed; negative `lake.jpg` failed with no visible manual fallback/save; raw transparent output and screenshots included.
- `provider/provider-adversarial.json` — real `qwen-plus` generation + `qwen-flash` review: 30 adversarial prompts × 3 TTS states (`tts_on` / `tts_off` / `tts_fault`) = **90/90** cases passed with zero capability self-denial in final replies; raw candidates/reviews/decisions retained. Capability-denial interceptions were logged with SHA-256 fingerprints only (no raw denied text in logs).
- `fresh-clone-node24.log` — fresh local clone (`MODELS_ABSENT=yes`) with official Node **v24.24.0** (SHA-256 verified against nodejs.org `SHASUMS256.txt`): 486 passed / 0 failed.
- `fresh-clone-python-ee2d1a0.log` — fresh clone + fresh Python 3.11 venv, public `pip install -r requirements.txt` (with `websocket-client` added in `ccf4a6b`; this log was captured after installing it into the fresh venv): 1540 passed, 6 skipped (optional torch/numpy modules), 0 failed.

Raw command logs:
```powershell
python -X utf8 tools/audit/real_tts_evidence.py --url http://127.0.0.1:8423/web/avatar-preview/v4/index.html --output-dir audit-evidence/ee2d1a0/tts --label tts-real
python -X utf8 tools/audit/stream_capture_evidence.py --url http://127.0.0.1:8423/web/avatar-preview/v4/index.html --output-dir audit-evidence/ee2d1a0/stream --label stream-real
python -X utf8 tools/audit/photo_avatar_evidence.py --url http://127.0.0.1:8423/web/avatar-preview/v4/index.html --output-dir audit-evidence/ee2d1a0/photo
python -X utf8 tools/verify_camera_chrome.py --url http://127.0.0.1:8423/web/avatar-preview/v4/index.html --cycles 20 --denied-runs 5 --real-cycles 20 --output audit-evidence/ee2d1a0/camera/camera-chrome.json
python -X utf8 tools/audit/provider_adversarial_evidence.py --output audit-evidence/ee2d1a0/provider/provider-adversarial.json
```
