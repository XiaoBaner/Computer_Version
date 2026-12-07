# 部署说明

仓库里有两块可以分开部署的服务：

| 服务 | 目录 | 作用 | 端口 |
| --- | --- | --- | --- |
| 实验室 TTS | `deploy/lab-tts/` | IndexTTS-2.5，常驻 GPU，输出 22050 Hz PCM | 8430/8440 |
| 演示应用 | `deploy/demo/` | Flask + WebSocket + 网页，调用 TTS | 8421（可改） |

密钥、音色参考音、模型权重都不进仓库。TTS 所需的 `PSYCHE_TTS_TOKEN`、
`DASHSCOPE_API_KEY` 用环境变量或服务器上的 env 文件注入。

## 1. 实验室 TTS

最短路径：

```bash
scp deploy/lab-tts/lab_tts_server.py user@lab-host:~/psyche/index-tts/
ssh user@lab-host
cd ~/psyche/index-tts
cp /path/to/.env.example .env    # 按实际路径改 BASE / REFS
set -a; . ./.env; set +a
CUDA_VISIBLE_DEVICES=1 .venv/bin/python lab_tts_server_queue.py \
  --port 8440 --warmup
```

验证：

```bash
curl -s http://127.0.0.1:8440/health | python -m json.tool
curl -s -X POST http://127.0.0.1:8440/tts \
  -H 'Content-Type: application/json' \
  -H 'X-Request-ID: deploy-check:1' \
  -d '{"text":"你好，我在。","voice":"B","emo":"calm","alpha":0.3}' \
  -o /tmp/check.pcm -D /tmp/check.hdr
wc -c /tmp/check.pcm        # 应接近 1 秒 × 22050 × 2 字节
```

`/health` 里必须有 `"loaded": true` 和 `queue.worker_alive: true`。
日志里每个任务应有 `queued_ms=... first_audio_ms=... total_ms=...`。
systemd 部署见 `deploy/lab-tts/psyche-lab-tts.service`。

### 客户端怎么连

- 服务器只开 SSH 时，用隧道：本机 `127.0.0.1:8430` → 服务器 `8440`。
  ```bash
  PSYCHE_TTS_REMOTE_PORT=8440 python tools/lab_tts_tunnel.py
  ```
- 若 TTS 已经在同一台机器/内网可直连，设置
  `PSYCHE_TTS_URL=http://10.x.x.x:8440`，不必开隧道。
- 默认远程端口是 `8440`（队列版）。旧版 8430 的全局锁服务请勿继续使用。

## 2. 演示应用

### 本机直接跑

```bash
python -m pip install -r requirements-live.txt
PSYCHE_TTS_BACKEND=lab PSYCHE_TTS_URL=http://127.0.0.1:8430 \
  python start-psyche.py --port 8421
```

打开 `http://127.0.0.1:8421/user`（用户端）或 `/demo`（答辩端）。

### Docker

```bash
cd deploy/demo
docker compose up --build
```

`compose` 默认把容器端口 8421 映射到本机 8421，并通过
`PSYCHE_TTS_URL` 连宿主/实验室的 TTS。没有 TTS 时应用会退字幕，不影响对话。

### systemd

`deploy/demo/psyche-demo.service` 是一个示例单元；把 `WorkingDirectory`、
`User`、`PSYCHE_TTS_URL` 换成实际值。

## 3. 计时证据

应用把每轮结构化计时写进 `instance/timing.jsonl`（可用
`PSYCHE_TIMING_LOG` 改路径）。汇总：

```bash
python tools/tts_report.py instance/timing.jsonl
```

报告给出首声、服务端发送首块、浏览器排队/首声、停声的 P50/P95、样本数、
失败数。`measured=false` 的浏览器停声不混入实测分位。
