# 实验室 IndexTTS-2.5 服务

`lab_tts_server.py` 是一个常驻 FastAPI 进程：加载基础模型和“小卡”LoRA
合并模型，把一句话合成成裸 PCM（`s16le / 22050 Hz / mono`）流式返回。

## 为什么用队列

旧版在所有合成外面套一把 `threading.Lock`，并在生成器 `yield` 之间一直持有。
浏览器断开后生成器可能停在“已 yield、未 resume”，锁永远不释放，后续请求
拿到 200 响应头却没有音频。本版改成：

- 一个 `queue.Queue(maxsize=32)` + 一个 worker 线程；
- 每个任务有 `cancel` 事件；
- 响应体用异步生成器每 50 ms 检查 `request.is_disconnected()`，断开即
  `cancel.set()`（用阻塞 `out.get()` 时要等整句合成完才进 `finally`，实测
  下一句白等 11 s）；
- 客户端也可以 `POST /tts/{task_id}/cancel` 主动取消，不依赖连接探测；
- worker 只在块边界检查 cancel，所以已开始的那一段会合成完（实测约 2.4 s）
  才停；客户端侧停声是立即的；
- worker 是唯一接触模型的人，任何路径都不会把锁跨 yield 持有。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PSYCHE_TTS_BASE` | `/mnt/data1/home/wh/psyche` | 模型/参考音根目录 |
| `PSYCHE_TTS_CKPT` | `$BASE/index-tts/checkpoints` | IndexTTS 配置与权重 |
| `PSYCHE_TTS_REFS` | `$BASE/refs/refix` | 三个音色的参考音 |
| `PSYCHE_TTS_EMO_REFS` | `$BASE/refs/emo` | 情绪参考音目录 |
| `PSYCHE_TTS_TOKEN` | 空 | 设置后要求 `Authorization: Bearer` |

## 接口

```http
POST /tts
X-Request-ID: turn-id:sentence-id
{"text":"你好呀。","voice":"B","emo":"calm","alpha":0.3,
 "max_tokens":45,"duration_factor":1.0}
→ 200 application/octet-stream
  X-Sample-Rate: 22050
  X-Task-ID: <id>
  X-Request-ID: <回显>
```

`GET /health` 返回 `loaded`、模型、音色和 `queue.{depth,active,worker_alive}`。
`POST /tts/{task_id}/cancel` 取消排队/合成中的任务。

## 日志与验收

每个任务至少三行：

```
task <id> queued request_id=... voice=B chars=...
task <id> first_audio_ms=... request_id=...
task <id> done queued_ms=... first_audio_ms=... total_ms=... cancelled=...
```

首声是“任务真正开始→第一块 PCM”，不含客户端网络。应用侧另记
`transport_first_audio` 和浏览器 `first_sound_ms`，三者不要混用。
