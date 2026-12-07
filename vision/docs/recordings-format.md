# 录像帧序列（回放台输入）

这个目录放"帧序列"文件，用于 `vision/tools/replay_metrics.mjs` 离线算性能基线。
**不放视频**：只要 52 维 blendshape 与可选的头姿/视线，体积小、可脱敏。

## 格式（JSONL，一行一帧）

```json
{"t_ms":0,"quality":"good","brightness":132,"faceRatio":0.11,
 "values":{"jawOpen":0.04,"browInnerUp":0.05,"mouthSmileLeft":0.03,...},
 "gaze":{"gazeX":0.05,"gazeY":0.02},
 "head":{"yaw":0.02,"pitch":-0.01,"roll":0.0}}
```

- `t_ms`：毫秒时间戳，单调递增（相对会话开始即可）；
- `values`：52 维 blendshape 原值（0–1），键名与 MediaPipe 一致；
- `quality`：`good|low|unavailable`，缺省 `good`；
- `gaze`/`head`：可选，缺失时相关事件（视线偏离、转头、点头）不会触发；
- 最后一行写 `{"type":"stop"}` 表示会话结束，**之后不应再有帧**（回放台会检查）。

也接受 MediaPipe 原生形态：`{"t_ms":0,"blendshapes":[{"categories":[...]}]}`。

## 怎么产生

1. **页面录制**（推荐）：`demo.html` 打开摄像头即开始记录，关闭后点「**导出录像 JSONL**」
   下载 `.jsonl`（只含动作值，无画面）。详细录制脚本见 `docs/recording-guide.md`；
2. **回放台自测**：`node vision/tools/make_demo_recording.mjs` 生成 `demo-30s.jsonl`（合成样例）。

## 怎么算基线

```powershell
node vision/tools/replay_metrics.mjs --input vision/recordings/<file>.jsonl
# 需要落盘：--json vision/recordings/metrics-<file>.json
```

输出里 `pass` 四个布尔值对应文档 §3.5 的验收线：

| 键 | 含义 | 目标 |
| --- | --- | --- |
| `latency` | 事件起止延迟 P95 | ≤300 ms |
| `flips` | 标签翻转率 | ≤1 次 / 2 s |
| `reset` | 结尾 1.5 s 静息段内无活跃事件（释放延迟/强度归零仅诊断） | 通过；无静息收尾则不可判 |
| `stop` | 关摄像头后的输出条数 | 0 |

后续真实录像（10 分钟）放进来即可复算，不需要改代码。