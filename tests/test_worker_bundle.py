"""classic worker 生成物的语法守卫。

浏览器只在打开摄像头后才实例化 worker；一旦有 SyntaxError，页面表现为
“没有视觉事件、也关不掉”。这里在 Python 测试里提前拦下：
  * const/let/class 与任何同名声明冲突（包括 function）→ SyntaxError；
  * 有 jsc 时直接解析整份生成物。
"""

from __future__ import annotations

import re
import shutil
import subprocess

import pytest

from pathlib import Path

BUNDLE = Path(__file__).resolve().parents[1] / "vision/runtime/worker.classic.js"

DECL = re.compile(
    r"^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\("
    r"|^(?:const|let|class)\s+([A-Za-z_$][\w$]*)\b",
    re.MULTILINE,
)

JSC = shutil.which("jsc") or (
    "/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc"
)


def _declarations(text: str):
    for match in DECL.finditer(text):
        name = match.group(1) or match.group(2)
        kind = "function" if match.group(1) else "binding"
        line = text.count("\n", 0, match.start()) + 1
        yield name, kind, line


def test_worker_bundle_has_no_top_level_declaration_conflicts():
    seen: dict[str, tuple[str, int]] = {}
    for name, kind, line in _declarations(BUNDLE.read_text(encoding="utf-8")):
        previous = seen.get(name)
        if previous is None:
            seen[name] = (kind, line)
            continue
        # 同名 function 合法（后者覆盖前者），其余组合都会 SyntaxError。
        if previous[0] == "function" and kind == "function":
            continue
        raise AssertionError(
            f"顶层声明冲突 {name}：第 {previous[1]} 行（{previous[0]}）"
            f"与第 {line} 行（{kind}）；classic worker 会 SyntaxError"
        )


def test_worker_bundle_parses_in_javascriptcore():
    if not Path(JSC).exists():
        pytest.skip("没有 jsc，跳过整份脚本解析")
    result = subprocess.run(
        [JSC, str(BUNDLE)], capture_output=True, text=True, timeout=30
    )
    output = result.stdout + result.stderr
    # worker 里的 self/importScripts 在 jsc 中不存在，ReferenceError 是正常的；
    # 只关心解析阶段。
    assert "SyntaxError" not in output, output
