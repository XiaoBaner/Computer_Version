#!/usr/bin/env bash
# Create .venv and install the local development pack dependencies (macOS/Linux).
# Never asks for or prints credentials. Use --with-asr to add torch + FunASR.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

with_asr=0
check_only=0
for arg in "$@"; do
  case "$arg" in
    --with-asr) with_asr=1 ;;
    --check-only) check_only=1 ;;
    -h|--help)
      echo "Usage: ./devpack/setup.sh [--with-asr] [--check-only]"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

find_base_python() {
  local candidate
  for candidate in "${PSYCHE_BASE_PYTHON:-}" python3 python python3.12 python3.11; do
    [[ -n "$candidate" ]] || continue
    if command -v "$candidate" >/dev/null 2>&1 && "$candidate" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1; then
      command -v "$candidate"
      return 0
    fi
  done
  return 1
}

VENV_PY="$ROOT/.venv/bin/python"
if [[ ! -x "$VENV_PY" ]]; then
  BASE_PY="$(find_base_python || true)"
  if [[ -z "$BASE_PY" ]]; then
    echo "Python 3.11+ not found. Install Python 3.11 or newer, then run this script again." >&2
    exit 1
  fi
  echo "Creating .venv with $BASE_PY ..."
  "$BASE_PY" -m venv "$ROOT/.venv"
fi

if ! "$VENV_PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 11) else 1)'; then
  echo "The existing .venv is not Python 3.11+. Remove it and run this script again." >&2
  exit 1
fi

if [[ "$check_only" == "1" ]]; then
  exec "$VENV_PY" "$ROOT/devpack/check_env.py" --profile local-ui
fi

echo "Installing requirements-live.txt ..."
"$VENV_PY" -m pip install -r "$ROOT/requirements-live.txt"

if [[ "$with_asr" == "1" ]]; then
  echo "Installing optional local ASR dependencies (large download) ..."
  "$VENV_PY" -m pip install "torch==2.14.1"
  "$VENV_PY" -m pip install -r "$ROOT/requirements-asr.txt"
fi

"$VENV_PY" "$ROOT/devpack/check_env.py" --profile local-ui

cat <<'EOF'

Setup complete. Next steps:
  Local UI demo (no credentials needed):
    .venv/bin/python start-psyche.py --profile local-ui --no-creds
  Full voice-defense profile (requires provider/DashScope credentials, real ASR deps and TTS):
    1. cp devpack/lab-tts.env.example devpack/lab-tts.env  # then edit locally; never commit it
    2. .venv/bin/python devpack/check_env.py --profile full --probe-tts
    3. .venv/bin/python start-psyche.py --profile full
See docs/lab-tts-final-guide.md for full Windows/macOS instructions.
EOF
