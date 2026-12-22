# Audit evidence — code commit `ad79daa` (clean-clone recapture)

Recaptured from an independent clean clone at `ad79daa2c38a86a3654397729ca76dab728fb019`
(workdir `.audit-tmp/clean-ad79daa`), with `git status --porcelain` empty before and after
collection. Local photo/vision models were installed inside that clone only through the
public hash-verified installers (`setup_photo_fit.py --check`: 7/7; `setup_vision_runtime.py
--check`: 8/8, see `fresh-clone-models.log`) into git-ignored directories. No API keys,
tokens, cookies or user private data are stored here.

- `versions.json` — expected_commit, source_manifest, normalized frontend hash (`01eeb28c176c4805`,
  LF-normalized exact algorithm), dirty=false, browser/OS/Python and summary counts.
- `preflight.json` — launcher preflight: `expected_commit=ad79daa…`, `dirty=false`, `dirty_files=[]`,
  `profile=local-ui`, build with source_manifest.
- `ready.json` — honest readiness at collection time: `dialogue/tts/photo_avatar/vision/memory` ready
  and verified, `asr` **not configured** (no Fake/FunASR in this clean environment), `policy`
  degraded (crisis text unapproved, non-blocking), `scene_model` missing; therefore top-level
  `ready=false` (`required_components_not_ready`). This is a `local-ui` evidence server, not a
  claim of full voice-defense readiness. TTS backend was `cloud` (DashScope) for this server.
- `tts/tts-real.json` + `tts-real-B.wav` — real Flask `/api/voices/B/preview` synthesis with
  DashScope CosyVoice v2 (`longxiaochun_v2`); the script enforces `/ready` TTS component
  `configured/verified/ready=true` with backend `cloud`, bootstrap `/ready` voices agreement,
  WAV 24 kHz mono s16le and consistent sample rate. WAV size/duration/SHA-256 recorded, build
  binding matched. Auto lab/cloud/lab recovery transitions are covered by unit/integration tests,
  not by a live lab relay run.
- `tts/lab-relay-probe.json` — raw lab relay `/health` probe: **HTTP 502** at `10.156.0.14:5041`.
  Lab TTS real-service verification remains **BLOCKED**; this is not hidden or replaced.
- `stream/stream-real.json` + `stream-real.wav` — real provider `qwen-plus`/`qwen-flash` turn over
  WebSocket: approved delta equals caption snapshot, 3 unique sentence IDs, every caption has real
  cloud TTS PCM (592,548 bytes) and every audio frame has a caption; checks also require
  `/ready` TTS `configured/verified/ready=true`, enabled bootstrap TTS feature, well-formed
  even-length PCM frames, and a single consistent 24 kHz sample rate. Scope explicitly limited to
  server protocol/PCM mapping via Python WebSocket client; it does **not** prove browser decode,
  queue playback, speaker output or subjective audio/caption alignment.
- `camera/camera-chrome.json` — Chrome CDP, clean checkout and expected commit/hash matched:
  fake device 20/20 cycles, physical `AMD Privacy View camera` 20/20 cycles, permission denied 5/5,
  same-session denied→granted recovery passed; every close asserted old track
  `readyState === "ended"`; no `--use-fake-ui-for-media-stream`; runtimeExceptions=0,
  unallowedConsoleErrors=0.
- `photo/photo-evidence.json` + PNGs — real Chrome upload of repo fictional portrait
  `assets/avatar/psyche-v1/references/neutral.png`: `/ready` `photo_avatar.ready=true` consumed
  before the asynchronously opened wizard, 7 structured steps passed, 7 quality scores, saved
  IndexedDB `pr65-webgl2` record with `detection.matteEdge=true`, `mouthRig=true`, corner alpha
  `[0,0,0,0]`, visible ratio ~0.594, reload restore passed, delete + reload passed; negative
  `lake.jpg` failed with no save/visible manual fallback; `console_errors=[]` required for pass;
  build binding matched. The corrupted-content/hash-mismatch frontend path is covered by the
  Node preflight regression test (`photoModelStatus` consumes `/ready` and fails closed); the
  live evidence server used valid hash-verified models.
- `provider/provider-adversarial.json` — **service-level** adversarial run with real `qwen-plus`
  generation and `qwen-flash` review across 30 prompts × 3 boolean TTS context flags = 90 trials;
  all 90 final outputs passed without capability self-denial, and raw candidates/reviews/decisions
  are retained. Breakdown (not a claim that all 90 called both APIs): **3 recall short-circuits**
  (0 generation/review calls), **2 pre-review gate blocks** (generation called, review not called),
  **85 real-review trials** (87 cases called generation in total / 99 generate calls; 85 cases
  called review / 91 review calls). Each case records `path`, `generation_calls` and `review_calls`;
  `all_cases_generated_and_reviewed=false`. Scope: text/capability paths with boolean TTS context
  flags only; it does **not** call a TTS engine, disconnect a relay or inject synthesis failures.
- `fresh-clone.log`, `fresh-clone-node24.log`, `fresh-clone-python.log` — separate clean clone at
  `ad79daa` with **no local models**: `DIRTY=false`, `MODELS_ABSENT=yes`; official Node v24.24.0
  (SHA-256 verified from nodejs.org `SHASUMS256.txt`) **486 passed / 0 failed**; fresh public
  `requirements.txt` venv `pip check` OK, pytest **1518 passed / 2 skipped / 0 failed**
  (2 skipped modules require optional torch/numpy not installed by requirements.txt),
  `DIRTY_AFTER_TESTS=false`.

## Known gaps (not claimed as passed)
- Real ASR/FunASR full-profile readiness and full-profile `--profile full` live launch: **BLOCKED**
  (clean environment has no FunASR/numpy/torch; evidence server ran `local-ui`, `asr=not_configured`).
- Lab relay TTS: **BLOCKED** HTTP 502 at collection time.
- Real-browser audio decode/playback/caption timing and subjective listening: **not yet verified**;
  provider adversarial TTS states are boolean context flags, not live TTS fault injection.
- Places365 local model package absent; scene auto-recognition remains disabled.
- Real camera `noDevice` / `busyDevice` / `unsupportedDevice` device paths remain **BLOCKED** (unit
  tests only; physical/fake success, denial and same-session recovery passed in Chrome).

Repro scripts: `tools/audit/real_tts_evidence.py`, `stream_capture_evidence.py`,
`photo_avatar_evidence.py`, `provider_adversarial_evidence.py`, `lab_relay_probe.py`,
`tools/verify_camera_chrome.py`, `tools/setup_photo_fit.py`, `tools/setup_vision_runtime.py`.
