# 验收附件对照（视觉侧 FR1/FR2）

首次验收：2026-12-04，王杰（PR #20）。契约与自动化测试已按 PR #23 更新。

| # | 验收项 | 状态 | 证据（可直接复跑） |
| --- | --- | --- | --- |
| 1 | 视觉扩展帧通过服务端契约校验 | **服务端已启用**（`vision_revision=2`） | `tools/replay_contract.py --case visual-practice`；`vision/tests/test_contract_v2_gate.py`（4 项） |
| 2 | v1 帧 key 集合的契约断言 | ✅ | `vision/tests/emit-contract.test.mjs`（4 项） |
| 3 | Node 测试命令与输出 | ✅ 163 项 / 25 文件 | 命令见下，与 CI 的 `vision-node` 使用同一套件 |
| 4 | 真实 ONNX 异步推理（Promise 分类器 → tracker） | ✅ **已实现**（仅差真实权重） | `vision/tests/emotion-async.test.mjs`（5 项）、`onnx-dryrun.test.mjs` 第六项（Promise → 标签 → `model_result`）、`index-wiring.test.mjs`（11 项，含 `onClassifierError` 接线与 useWorker 冲突）、`worker-bundle.test.mjs`（4 项，生成物与源一致） |
| 5 | 10 分钟真实录像的回放指标 | **3/4 达标；归零项已移交** | 真实 10.2 分钟：`vision/docs/samples/metrics-real-10min.md`；P95 264 ms ✅ / 翻转 0.07 ✅ / stop 0 ✅ / 归零 10.4 s ❌ → `docs/open-issues/baseline-drift.md`（负责人待指派） |

## 1. 视觉契约第 2 版已启用

`contracts/events.v1.json` 的 `vision_revision` 为 2，`vision_event` 包含 `affect_state`。
WebSocket 公共帧仍用 `v: 1`。页面看到 bootstrap 的 `features.vision_revision >= 2` 后上报过程量。
旧服务端未声明能力时，页面继续发送原有视觉事件，适配器的 `sendState()` 返回 `false`。

运行 `node vision/tools/make_v2_frames.mjs` 生成浏览器帧，再运行
`python -m pytest vision/tests/test_contract_v2_gate.py -q`。四项断言如下。

| 用例 | 断言 |
| --- | --- |
| `test_fixture_has_both_v2_cases` | 夹具同时包含 `affect_state` 与空标签的 `model_result` |
| `test_transport_accepts_browser_extension_frames` | 两帧均通过 `validate_message`，且 `parse_frame` 返回原帧和空错误码。空标签帧声明 `emission_status="unknown"` |
| `test_required_affect_and_ranges` | 缺少 `affect` 或效价越界时拒绝该帧 |
| `test_empty_labels_require_explicit_unknown` | `emission_status="ok"` 搭配空标签时拒绝该帧 |

## 2. v1 帧 key 集合的契约断言

`vision/tests/emit-contract.test.mjs` 直接读 `contracts/events.v1.json` 生成期望集合：

- v1 帧的字段集合为 `common + vision.event.required + optional` 排除 `EXTENDED_KEYS`
  （`v/type/session_id` + `seq/t_ms/event/confidence/quality` + `labels/model_version/classification_status`）；
- v1 帧不出现 `regions/asym/intensity/affect/events/blink/gaze/head/emission_status/label_version`，
  也不出现 `baseline_frames` 和生命周期字段 `phase/start_ms/peak_ms/peak_value/end_ms/duration_ms`；
- v2（`contractVersion>=2`）才写入这些字段。

## 3. Node 测试：命令与输出

```powershell
# Windows / PowerShell（仓库根目录）
node --version
$files = (Get-ChildItem vision/tests/*.test.mjs, tests/*.test.mjs, tests/web/*.test.mjs).FullName
node --test $files
```

```bash
# macOS / Linux / CI
node --version
node --test vision/tests/*.test.mjs tests/*.test.mjs tests/web/*.test.mjs
python -m pytest vision/tests -q
python tools/replay_contract.py
```

2026-12-06 复跑结果（Node v24.16.0）：**25 个文件，163 项通过，0 项失败**。
CI 的 `vision-node` 使用 Node 20 执行同一套件，包括关镜后回调、数字人反射和分类面板回归。

## 4. 真实 ONNX：异步已支持（仅差权重）

- `onnxruntime-web` 的 `InferenceSession.run()` 返回 **Promise**；
- `createOnnxClassifier` 把 Promise 原样返回，`emotion.update()` 接住它：
  - 在途请求去重（慢推理不会每帧重发）；
  - 结果回来存 `lateLabels`，**下一帧**按 EMA/节流落库并发 `model_result`；
  - 超过 `lateMaxAgeMs`（默认 400 ms）的过期结果丢弃；
  - 失败走 `onClassifierError`，不打断帧循环；
- **入口接线**（`vision/runtime/index.js`）：`startVision` 的配置里有 `onClassifierError`
  （未传回退 `onError`），由 `createEmotionFromConfig` 统一传给 tracker；
  注入函数型 `emotionClassifier` 但未关 `useWorker` 时，显式写 `true` 直接**抛错**，
  未写则自动切主线程并触发 `onNotice`（未接则 `console.warn`）——不留静默分支；
- **生成物一致性**：`worker.classic.js` 由 `build_worker.mjs` 拼装，
  `--check` 会在 CI 里比对，源改了没重跑构建直接失败；
- 测试：
  - `emotion-async.test.mjs`（5 项：正常返回 / 等待期过程量 / 过期丢弃 / 错误回调 / 在途去重）
  - `onnx-dryrun.test.mjs` 第六项（Promise → 标签 → tracker 触发 `model_result`）
  - `index-wiring.test.mjs`（11 项：`onClassifierError` 接线、回退 `onError`、useWorker 冲突抛错/通知）
  - `worker-bundle.test.mjs`（4 项：生成物不得回退到旧同步逻辑）
- **仍缺**：郭子毅的真实权重（`.onnx` + manifest/labels）。权重到位后直接注入，
  再做数值一致性（ONNX vs PyTorch）与真机延迟复测；tracker 不需要再改。

## 5. 10 分钟回放：真机已测（3/4 达标，归零项已移交）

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
| 静息后强度归零 | ≤1500 ms | **83 ms** | ✅ |
| stop 之后输出 | 0 条 | **0 条** | ✅ |

事件共 538 条（含 `mouth_motion` 267 次起、`head_turn` 25 对、表情 5 类各 ~19 对、手势若干），
`truncated` 为 0。样例报告已入库：`vision/docs/samples/metrics-synthetic-10min.md`。

> 这套数字**只说明工具链在 10 分钟规模上可用**，不代表真人指标；真机指标见 5.2（已测），补测与复算见 5.3。

### 5.2 真机实测结果（2026-12-04，4150 帧 / 614.9 s / 11.2 Hz / quality 全 good）

素材：`demo.html` 导出（`vision-recording-2026-12-04-06-45-53.jsonl`，只含动作值，无画面）。

| 指标 | 目标 | 实测 | 判定 |
| --- | --- | --- | --- |
| 事件起止延迟 P95 | ≤300 ms | **264 ms**（P50 90 ms） | ✅ |
| 标签翻转率 | ≤1 次/2s | **0.07** | ✅ |
| 静息后强度归零（口径 A） | ≤1500 ms | **10396 ms**（静息地板 0.02） | ❌ 已知问题，已移交 |
| stop 之后输出 | 0 条 | **0 条** | ✅ |

事件共 910 条（gaze 92 对、blink 141 对、mouth 179 起 / 62 结束、head_turn 34/33、表情 4 类各 10 对、手势若干），
`truncated` 93 条（单次活动超过 8 s 上限自动分段）。

**归零项按口径 A（强度回落到静息地板）判定，未达标，已作为已知问题移交**

- **当前结果**：P95 **10396 ms**（目标 ≤1500 ms），静息地板 0.02、静息强度中位数 0.094
- **已做的改进**：一次性校准基线 → 滚动静息参考（20 s p20），P95 从 31.9 s 降到 10.4 s
- **事件侧状态**：悬空 0 / 泄漏 0（状态机是干净的，问题仅在强度归一化口径）
- **移交文档**：`docs/open-issues/baseline-drift.md`（现象、复现、根因、四个候选方案、验收标准）
- **接口**：`createEmotionTracker({ restReferenceProvider })` —— 接手人实现一个函数即可替换，不改核心
- **负责人**：待指派（建议：训练/基线负责人）

> 说明：期间曾评估"口径 B（事件状态复位）"，其在真机数据上 0 悬空 / 0 泄漏。
> 但按负责人决定，验收仍以口径 A 为准，因此该项保持 ❌；
> 复位指标保留在报告里作为参考信息（`reset.dangling/stale`）。

### 5.3 复算方式（真机已测，可选复测）

真机 10 分钟已于 **2026-12-04** 完成（4150 帧 / 614.9 s），结果见 5.2；
本节保留复算方式，方便任何人用同一份数据复现，或后续如需更干净的数据再复测。

| 项 | 值 |
| --- | --- |
| 已完成 | **2026-12-04**（王杰，4150 帧 / 614.9 s）|
| 是否需要复测 | 不需要；仅当想要"无断帧"数据时可选再录（本次有 15 次 >200 ms 断帧，最大 101.8 s） |
| 素材 | 10 分钟真实会话（`demo.html` 录制后点「导出录像 JSONL」：含 52 维动作值与头姿/视线，**不含画面**） |
| 复算 | `node vision/tools/replay_metrics.mjs --input vision/recordings/<file>.jsonl --md <out>.md` |
| 产出 | 事件 P95 / 翻转率 / 静息归零 / stop 后输出，与合成样例对照 |

补测完成后把 `metrics-*.md` 附到 PR #20 评论，并同步本节状态。

录制脚本与环境检查见 `vision/docs/recording-guide.md`（10 分钟脚本、导出方式、交付方式、隐私说明）。
