#!/bin/zsh
# 双击启动明日演示。
# 真正运行的代码在 .demo-checkout（origin/main，含 PR #21 数字人舞台），
# 不会改动本工作区里尚未提交的视觉改动。
set -u

HERE="$(cd "$(dirname "$0")" && pwd)"
TARGET="$HERE/.demo-checkout/启动普绪喀演示.command"

if [[ ! -x "$TARGET" ]]; then
  printf '\n找不到演示代码：%s\n请确认 .demo-checkout 目录还在，或重新获取 main。\n\n按回车关闭窗口...' "$TARGET"
  read -r
  exit 1
fi

exec "$TARGET" "$@"
