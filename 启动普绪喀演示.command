#!/bin/zsh
# 普绪喀演示启动器（macOS：双击运行）
# 固定使用本目录里的 main（PR #21 数字人舞台）启动，自动找带 Flask 依赖的 Python。
set -u
setopt null_glob

HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE" 2>/dev/null || {
  printf '\n无法进入目录：%s\n按回车关闭窗口...' "$HERE"
  read -r
  exit 1
}

pause_and_exit() {
  printf '\n%s\n\n按回车关闭窗口...' "$1"
  read -r
  exit 1
}

# 防止把旧分支误当演示版：PR #21 才会同时有 reflex.mjs 与场景清单。
if [[ ! -f "$HERE/web/avatar-preview/reflex.mjs" || ! -f "$HERE/assets/scene/manifest.json" ]]; then
  pause_and_exit "当前目录缺少 2D 数字人舞台资源（需要 main 上的 PR #21）。请更新到最新 main 后再双击。"
fi

# 默认开本机语音识别（FunASR）；没有装 funasr 的解释器会自动降级为文字输入。
VOICE_ASR_BACKEND="${VOICE_ASR_BACKEND:-funasr}"
export VOICE_ASR_BACKEND

PYTHON="${PSYCHE_PYTHON:-}"
if [[ -z "$PYTHON" ]]; then
  candidates=(
    "$HERE/.venv/bin/python"
    "$HERE/.venv-asr/bin/python"
    "$HERE/.venv-demo/bin/python"
    "$HOME/Desktop/Computer_Version/.claude/worktrees/"*"/.venv/bin/python"
    "$HOME/Desktop/Computer_Version/.claude/worktrees/"*"/.venv-asr/bin/python"
    "$HOME/Desktop/Computer_Version/.claude/worktrees/"*"/.venv-demo/bin/python"
    "$(command -v python3)"
  )
  need_asr=0
  [[ "$VOICE_ASR_BACKEND" == "funasr" ]] && need_asr=1
  for candidate in "${candidates[@]}"; do
    [[ -n "$candidate" && -x "$candidate" ]] || continue
    check="import flask, flask_sock, simple_websocket"
    [[ "$need_asr" == "1" ]] && check="$check, funasr"
    if "$candidate" -c "$check" >/dev/null 2>&1; then
      PYTHON="$candidate"
      break
    fi
  done
  if [[ -z "$PYTHON" && "$need_asr" == "1" ]]; then
    for candidate in "${candidates[@]}"; do
      [[ -n "$candidate" && -x "$candidate" ]] || continue
      if "$candidate" -c "import flask, flask_sock, simple_websocket" >/dev/null 2>&1; then
        PYTHON="$candidate"
        VOICE_ASR_BACKEND="off"
        export VOICE_ASR_BACKEND
        printf '没有找到带 funasr 的 Python：本次仅支持文字输入。\n'
        break
      fi
    done
  fi
fi

if [[ -z "$PYTHON" ]]; then
  pause_and_exit "没有找到带 Flask 依赖的 Python。
请在项目根目录运行：
  python3 -m pip install -r requirements-live.txt"
fi

printf '普绪喀演示\n'
printf '  Python：%s\n' "$PYTHON"
if [[ "$VOICE_ASR_BACKEND" == "funasr" ]]; then
  printf '  语音识别：本机 FunASR（首次启动约 8 秒）\n'
else
  printf '  语音识别：未启用（可用文字输入）\n'
fi
printf '  代码：  %s\n' "$HERE"
printf '启动后浏览器会自动打开数字人页；第一次开摄像头请在地址栏允许权限。\n'
printf '如果页面连不上，请以终端打印的端口为准（8421 被占用时会自动顺延）。\n\n'

# 实验室语音（IndexTTS-2.5）的队列版在服务器 8440，且只对 SSH 开放。
# 本机 8430 映射到远端 8440（PSYCHE_TTS_REMOTE_PORT 可改）。
# 隧道已经通了就直接用；没通且本机配好了免密登录，就自动开一条。
# 探活失败也不会挡住启动：app 会按 PSYCHE_TTS_BACKEND=auto 退回云端。
TUNNEL_PID=""
cleanup() {
  if [[ -n "$TUNNEL_PID" ]]; then
    kill "$TUNNEL_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

if [[ "${PSYCHE_TTS_BACKEND:-auto}" != "cloud" ]] \
   && ! curl -sf --max-time 1 http://127.0.0.1:8430/health >/dev/null 2>&1; then
  if ssh -o BatchMode=yes -o ConnectTimeout=3 wh@10.103.108.118 true >/dev/null 2>&1; then
    "$PYTHON" "$HERE/tools/lab_tts_tunnel.py" >/dev/null 2>&1 &
    TUNNEL_PID=$!
    for _ in {1..20}; do
      curl -sf --max-time 1 http://127.0.0.1:8430/health >/dev/null 2>&1 && break
      sleep 0.3
    done
  fi
fi

if curl -sf --max-time 1 http://127.0.0.1:8430/health >/dev/null 2>&1; then
  printf '  语音：  实验室 IndexTTS-2.5（127.0.0.1:8430 隧道已通）\n\n'
else
  printf '  语音：  实验室 8430 未连通，将按需退回云端 TTS\n\n'
fi

if [[ "${PSYCHE_NO_OPEN:-0}" == "1" ]]; then
  set -- --no-open "$@"
fi
"$PYTHON" "$HERE/start-psyche.py" "$@"
