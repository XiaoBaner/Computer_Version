"""把实验室 TTS 服务（IndexTTS-2.5，8430）转发到本机。

实验室服务器的 8430 只对 SSH 开放，所以应用连 ``127.0.0.1:8430``，
由这条隧道转到服务器。先开隧道，再启动应用：

    python tools/lab_tts_tunnel.py
    python start-psyche.py            # 另一个终端

默认 ``wh@10.103.108.118``；换机器用 ``--host/--user``。首次会要 SSH 密码，
装过公钥就免密。Ctrl-C 结束隧道。
"""

from __future__ import annotations

import argparse
import os
import subprocess
import sys


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--host", default="10.103.108.118", help="实验室服务器地址")
    ap.add_argument("--user", default="wh", help="SSH 用户名")
    ap.add_argument("--port", type=int, default=8430, help="本机监听端口")
    ap.add_argument("--remote-port", type=int,
                    default=int(os.environ.get("PSYCHE_TTS_REMOTE_PORT", "8440")),
                    help="服务器上的 TTS 端口（默认 8440：队列版服务）")
    args = ap.parse_args()

    cmd = [
        "ssh", "-N",
        "-o", "ExitOnForwardFailure=yes",
        "-o", "ServerAliveInterval=30",
        "-o", "ServerAliveCountMax=3",
        "-L", f"{args.port}:127.0.0.1:{args.remote_port}",
        f"{args.user}@{args.host}",
    ]
    print(f"隧道：127.0.0.1:{args.port} → {args.host}:{args.remote_port}", flush=True)
    print("保持这个终端开着；Ctrl-C 结束。", flush=True)
    try:
        return subprocess.call(cmd)
    except KeyboardInterrupt:
        return 0
    except FileNotFoundError:
        print("找不到 ssh 命令。", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
