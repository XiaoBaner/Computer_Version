# 验收附件对照（视觉侧 FR1/FR2）

日期：2026-12-04　负责人：王杰　分支：`feat/vision-emotion-model`（PR #19）

| # | 验收项 | 状态 | 证据（可直接复跑） |
| --- | --- | --- | --- |
| 1 | v2 帧通过 `tools/replay_contract.py`，或明确「服务端未启用」 | **服务端未启用**（v2 帧必被拒） | `vision/tools/make_v2_frames.mjs` + `vision/tests/test_contract_v2_gate.py`（5 项） |
| 2 | v1 帧 key 集合的契约断言 | ✅ | `vision/tests/emit-contract.test.mjs`（4 项） |
| 3 | Node 测试命令与输出 | ✅ 142 项 / 19 文件 | 命令见下；完整输出见 PR #19 第十二节（折叠块） |
| 4 | 真实 ONNX 异步方案，或明确限制 + 显式失败测试 | **明确限制 + 显式失败** | `vision/tests/onnx-dryrun.test.mjs`（六/七）、`emotion-model.test.mjs`（tracker Promise） |
| 5 | 10 分钟真实录像的回放指标 | **合成样例通过；真机复位不可判** | 合成 10 分钟：`vision/docs/samples/metrics-synthetic-10min.md`；真机 10 min / 4 min 录像都以动作收尾，缺少 1.5 s 静息段，见 §6 |

## 1. 契约版本：明确「服务端未启用」

`contracts/events.v1.json:55` 的 `vision_event` 枚举只有
`mouth_motion / head_turn / unavailable / model_result`；`app/transport.py:145-153` 的
`parse_frame` 会调 `validate_message`，未知 event 直接 `ValueError` → `session.error/INVALID_EVENT`。

跨语言验证（`vision/tests/test_contract_v2_gate.py`）：

| 用例 | 断言 |
| --- | --- |
| `affect_state` | `validate_message` 抛 `expected one of [...]` |
| `model_result` + 空 `labels` | 抛 `model_result requires model_version and labels` |
| 两帧走 `app.transport.parse_frame` | 均抛 `ValueError` |
| `mouth_motion` + 多余字段 | 通过（字段被忽略，事件名不被忽略） |

客户端因此默认 `serverSupportsAffectState: false`：未声明服务端已支持前，`sendState()` 直接返回 false。

## 2. v1 帧 key 集合的契约断言

`vision/tests/emit-contract.test.mjs` 直接读 `contracts/events.v1.json` 生成期望集合：

- v1 帧的 key 集合 **完全等于** `common + vision.event.required + optional`
  （`v/type/session_id` + `seq/t_ms/event/confidence/quality` + `labels/model_version/classification_status`）；
- v1 帧不出现 `regions/asym/intensity/affect/events/blink/gaze/head/emission_status/label_version`，
  也不出现生命周期字段 `phase/start_ms/peak_ms/peak_value/end_ms/duration_ms`；
- v2（`contractVersion>=2`）才写入这些字段。

## 3. Node 测试：命令与输出

```powershell
# 仓库根目录
node --version    # v24.18.0
Get-ChildItem vision/tests -Filter *.test.mjs | Sort-Object Name |
  ForEach-Object { "`n$ node vision/tests/$($_.Name)"; node $_.FullName }
```

结果：**19 个文件 / 142 项通过 / 0 项失败**（此前口头提到的 129 项是加入
`scheduler / emit-contract / onnx-dryrun / report-privacy / api 重写`之前的旧数字）。
完整输出（每个用例名与耗时）贴在 PR #19 第十二节的折叠块里。

## 4. 真实 ONNX：明确限制 + 显式失败

- `onnxruntime-web` 的 `InferenceSession.run()` 返回 **Promise**；当前 tracker 与帧循环是**同步**的；
- 为防止"接上了但不生效"，`createOnnxClassifier` 检测到 Promise **立即抛错**，
  注入的任意 classifier 返回 Promise 时 `emotion.update()` 也抛错；
- 输入/输出名不再写死：`inputName/outputName` → `manifest.io.input/output` → 否则报错；
- 测试：`onnx-dryrun.test.mjs` 第六项（Promise 必失败）、第七项（缺 io 报错且可用参数覆盖）、
  `emotion-model.test.mjs`（tracker 收到 Promise 必须抛错）。

**异步改造方案（接权重前执行）**：

1. `createClassifier` 的 `predict` 允许返回 `Promise<labels>`；tracker 增加 `pending` 槽位：
   发起推理时记录 `t_ms`，异步完成后若该帧仍是最新帧则按原节流/EMA 逻辑落库；
2. 帧循环不再阻塞：`emotion.update()` 返回"本帧尚未产出标签"，过程量照常同步输出；
   标签以 4 Hz 目标节流，慢一帧不影响体验；
3. Worker 路径：`postMessage` 的 `state` 里增加 `label_pending` 标记，主线程在标签到达后补发
   `model_result`；`onStats` 增加 `classifierLatencyMs` 观测；
4. 端到端测试：用假异步运行时（`run()` 返回 Promise）验证"标签延迟到达但仍会发出且 seq 单调"。

在完成上述改造前，**服务端与页面都不应注入真实 session**（会显式报错，不会静默）。

## 5. 10 分钟回放：合成样例已跑通，真机待补测

### 5.1 合成 10 分钟（工具链验证，非真机指标）

```powershell
node vision/tools/make_long_recording.mjs --minutes 10 --out vision/recordings/synthetic-10min.jsonl
node vision/tools/replay_metrics.mjs --input vision/recordings/synthetic-10min.jsonl \
  --md vision/docs/samples/metrics-synthetic-10min.md
```

结果（7230 帧 / 599.9 s / 12 Hz，覆盖静息、说话、微笑、抬眉、眨眼、视线偏离、转头、点头、摇头）：

| 指标 | 目标 | 实测 | 判定 |
| --- | --- | --- | --- |
| 事件起止延迟 P95 | ≤300 ms | **249 ms**（P50 83 ms） | ✅ |
| 标签翻转率 | ≤1 次/2s | **0.13** | ✅ |
| 事件状态复位 | 结尾 1.5 s 静息段内无活跃事件 | **通过**（释放 P95 166 ms，73 个 end） | ✅ |
| 强度归零（仅诊断） | — | **166 ms** | — |
| stop 之后输出 | 0 条 | **0 条** | ✅ |

事件共 590 条（含 `mouth_motion` 267 次起、`head_turn` 25 对、表情 5 类各 ~18 对、手势 start/end 成对），
`truncated` 为 0。样例报告已入库：`vision/docs/samples/metrics-synthetic-10min.md`。

> **口径说明**：原「静息后强度归零」已改为「事件状态复位」——录像最后 1.5 s 必须是静息段，
> 该段内不得有新事件、也不得有事件保持活跃。**录像必须以静息收尾**，否则这一项不可判并在报告里注明；
> 两份真机录像（10 min / 4 min）都是直接停在动作上，因此无法评估，不是通过也不是失败。
> 事件释放延迟与强度归零仍会打印，但都只作诊断（释放延迟≈1 个采样，强度噪声底 0.02–0.09）。

> 这套数字**只说明工具链在 10 分钟规模上可用**，不代表真人指标；真机指标仍需按 5.2 补测。

### 5.2 真机补测（负责人与日期）

| 项 | 值 |
| --- | --- |
| 负责人 | 王杰 |
| 补测日期 | **2026-12-06** |
| 素材 | 10 分钟真实会话（`demo.html` 录制后点「导出录像 JSONL」，只含动作值无画面） |
| 复算 | `node vision/tools/replay_metrics.mjs --input vision/recordings/<file>.jsonl --md <out>.md` |
| 产出 | 事件 P95 / 翻转率 / 事件状态复位 / stop 后输出，与合成样例对照 |

补测完成后把 `metrics-*.md` 附到 PR #19 评论，并同步本节状态。

录制脚本与环境检查见 `vision/docs/recording-guide.md`（10 分钟脚本、导出方式、交付方式、隐私说明）。


| 项 | 值 |
| --- | --- |
| 负责人 | 王杰 |
| 补测日期 | **2026-12-06** |
| 素材 | 10 分钟真实会话录像（通过 `demo.html` 的录制按钮导出 JSONL，含 52 维原值） |
| 复算命令 | `node vision/tools/replay_metrics.mjs --input vision/recordings/<file>.jsonl --md <out>.md` |
| 产出 | 事件 P95、翻转率、事件状态复位、stop 后输出 四项，与合成样例对照 |
| 现状 | 合成样例（`vision/tests/fixtures/replay-demo.jsonl`）：P95 249 ms、翻转 0.25 次/2s、复位 166 ms、stop 后 0 条——**仅代表工具可用，不代表真机指标** |

补测完成后把 `metrics-*.md` 附到 PR #19 评论，并同步本节状态。

## 6. 2026-12-07 P0 修正

| 项 | 修正 | 证据 |
| --- | --- | --- |
| 校准偏航量纲 | `vision/runtime/calibrate.js` 的 `turnedYaw` 从 **0.35**（误注弧度）改为 **8**，与 `signals.js` 的「鼻尖位移 ×100 / % 脸宽」标度对齐。旧值会把真机正脸（约 2–5）判成侧脸 | `vision/tests/calibrate.test.mjs`：yaw 4 不判侧脸、yaw 12 判侧脸 |
| 逐帧过曝 | `vision/runtime/signals.js` 的 `assessQuality()` 新增 `too_bright`（亮度 > 210）；此前只在加载期校准判过曝 | `vision/tests/signals.test.mjs`：亮度 240 → low + `too_bright`，210 → good |
| 静息归零口径 | 已改为「事件状态复位」：录像最后 1.5 s 必须是静息段，段内无新事件、无活跃事件；强度归零与释放延迟只作诊断 | `vision/tests/replay-metrics.test.mjs`（含“无静息段 → 不可判”“静息段仍活跃 → 失败”）；合成 10 分钟复位 P95 166 ms / 73 个 end |
| 真机录像 | 现有 10 min / 4 min 录像都直接停在动作上，复位项 **不可判（no_rest_tail）**，不是通过也不是失败；需按录制脚本最后 30 s 静置重录 | `vision/docs/recording-guide.md` §二 9:30–10:00 |

本机复跑（2026-12-07）：核心视觉 Node **151 项通过**；`vision/tests` Python **36 项通过**；合成 10 分钟四项全过（P95 249 ms / 翻转 0.13 / 复位 166 ms / stop 0）。Worker 生成物已用 `vision/tools/build_worker.mjs` 重建，无 import/export 残留、无重复顶层声明。