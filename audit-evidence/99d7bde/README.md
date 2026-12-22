# Audit evidence — code commit `99d7bde` (clean-clone recapture)

Recaptured from an independent clean clone at `99d7bde77d6f2eb072d46d6135b3b65529cab344`
(workdir `.audit-tmp/clean-077fecb`), with `git status --porcelain` empty before and after
collection. Models were installed inside that clone only through the public hash-verified
installers (`setup_photo_fit.py --check`: 7/7; `setup_vision_runtime.py --check`: 8/8) into
git-ignored directories. No API keys, tokens, cookies or user private data are stored here.

- `versions.json` — expected_commit, source_manifest, normalized frontend hash (`01eeb28c176c4805`,
  LF-normalized exact algorithm), dirty=false, browser/OS/Python and summary counts.
- `preflight.json` — launcher preflight: `expected_commit=99d7bde…`, `dirty=false`, `dirty_files=[]`,
  `profile=local-ui`, build with source_manifest.
- `ready.json` — honest readiness at collection time: `dialogue/tts/photo/vision/memory` ready &
  verified, `asr` **not configured** (no Fake/FunASR in this clean environment), `policy` degraded
  (crisis text unapproved, non-blocking), `scene_model` missing; therefore top-level `ready=false`
  (`required_components_not_ready`). This is a `local-ui` evidence server, not a claim of full
  voice-defense readiness.
- `tts/tts-real.json` + `tts-real-B.wav` — real Flask `/api/voices/B/preview` synthesis with
  DashScope CosyVoice v2 (`longxiaochun_v2`); WAV size/duration/SHA-256 recorded, build binding matched.
- `tts/lab-relay-probe.json` — raw lab relay `/health` probe: **HTTP 502** at `10.156.0.14:5041`.
  Lab TTS real-service verification remains **BLOCKED**; this is not hidden or replaced.
- `stream/stream-real.json` + `stream-real.wav` — real provider `qwen-plus`/`qwen-flash` turn over
  WebSocket: approved delta equals caption snapshot, 3 unique sentence IDs, every caption has real
  cloud TTS PCM (660,206 bytes) and every audio frame has a caption. Scope explicitly limited to
  server protocol/PCM mapping via Python WebSocket client; it does **not** prove browser decode,
  queue playback, speaker output or subjective audio/caption alignment.
- `camera/camera-chrome.json` — Chrome CDP, clean checkout and expected commit/hash matched:
  fake device 20/20 cycles, physical `AMD Privacy View camera` 20/20 cycles, permission denied 5/5,
  same-session denied→granted recovery passed; every close asserted old track
  `readyState === "ended"`; no `--use-fake-ui-for-media-stream`; runtimeExceptions=0,
  unallowedConsoleErrors=0.
- `photo/photo-evidence.json` + PNGs — real Chrome upload of repo fictional portrait
  `assets/avatar/psyche-v1/references/neutral.png`: 7 structured steps passed, 7 quality scores,
  saved IndexedDB `pr65-webgl2` record with `detection.matteEdge=true`, `mouthRig=true`,
  corner alpha `[0,0,0,0]`, visible ratio ~0.594, reload restore passed, delete + reload passed;
  negative `lake.jpg` failed with no save/visible manual fallback. Build binding matched.
- `provider/provider-adversarial.json` — real `qwen-plus` generation + `qwen-flash` review:
  30 adversarial prompts × 3 boolean TTS states (`tts_on`/`tts_off`/`tts_fault`) = **90/90**
  final outputs without capability self-denial; raw candidates/reviews/decisions retained.
  Scope: text/capability paths with boolean TTS context flags only; it does **not** call a TTS
  engine, disconnect a relay or inject synthesis failures.
- `fresh-clone.log`, `fresh-clone-node24.log`, `fresh-clone-python.log` — separate clean clone at
  `99d7bde` with **no local models**: `DIRTY=false`, `MODELS_ABSENT=yes`; official Node v24.24.0
  (SHA-256 verified from nodejs.org `SHASUMS256.txt`) **486 passed / 0 failed**; fresh public
  requirements.txt venv `pip check` OK, pytest **1569 passed / 6 skipped / 0 failed**
  (6 skips are optional torch/numpy modules), `DIRTY_AFTER_TESTS=false`.

## Known gaps (not claimed as passed)
- Real ASR/FunASR full-profile readiness and full-profile `--profile full` live launch: **BLOCKED**
  (clean environment has no FunASR/numpy/torch; evidence server ran `local-ui`).
- Lab relay TTS: **BLOCKED** HTTP 502.
- Real-browser audio decode/playback/caption timing and subjective listening: **not yet verified**;
  provider adversarial TTS states are context flags, not live TTS faults.
- Places365 local model package absent; scene auto-recognition remains disabled.

Repro scripts: `tools/audit/real_tts_evidence.py`, `stream_capture_evidence.py`,
`photo_avatar_evidence.py`, `provider_adversarial_evidence.py`, `lab_relay_probe.py`,
`tools/verify_camera_chrome.py`, `tools/setup_photo_fit.py`, `tools/setup_vision_runtime.py`.
