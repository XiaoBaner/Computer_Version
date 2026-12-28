# 视觉系统接口（双向接入）

版本：`VISION_API_VERSION = 1`（`vision/runtime/api.js`）
适用：`vision/runtime` 全部模块；页面接入方、模型提供方、契约维护方。

本文档回答两件事：

1. **别人怎么接进这个系统**（页面/其他模块消费视觉结果）；
2. **系统怎么接别人的交付物**（模型、契约、手势分析），包括版本协商和各模块的接入条件。

---

## 一、别人接进系统

### 1.1 页面 / 其他模块：用门面

```js
import { createVisionSystem } from "./api.js";

const system = createVisionSystem(videoElement, {
  onObservation: (obs) => {},      // 行为事件 / model_result（离散，带 seq 的那条流）
  onState: (state) => {},          // 12 Hz 过程量（regions/asym/intensity/affect/events）
  onCalibration: (result) => {},   // 1.5 s 校准结论（含 52 维基线）
  onError: (message) => {},
});

await system.start();              // 等价于 startVision(...)

// ⚠️ 注意：门面/startVision **不读** contractVersion。
// contractVersion 属于"组帧/发送"环节，只有 attachVision 与 createTransportAdapter 认它；
// 把 contractVersion 传进 createVisionSystem 不会生效（见 2.2 节）。
system.capabilities;               // { processState, affectState, realModel, gestures }
system.state;                      // 最近一次过程量
system.calibration;                // 最近一次校准
const off = system.subscribe((state) => {});   // 订阅 12 Hz 过程量
await system.stop();
```

### 1.2 只有事件、不需要过程量：`attachVision`

```js
import { attachVision } from "./attach.js";
const stop = attachVision({ video, send, sessionId, now });
```

`attach.js` 负责补协议头与 `seq`，并把观察值发给你的传输层（不经页面）。

### 1.3 演示页（demo.html）的桥

页面只暴露一个对象，其他模块从这里进：

```js
window.visionDemo = {
  states,                    // 最近一次会话的过程量
  recording,                 // 正在记录的数组
  report(),                  // 基线指标对象
  subscribe(handler),        // 订阅 12 Hz 过程量
};
```

### 1.4 字段口径（消费方需要知道）

| 字段 | 出现位置 | 说明 |
| --- | --- | --- |
| `event/quality/confidence/seq/t_ms` | 所有事件 | 契约 v1 已有 |
| `labels[] / model_version` | `model_result` | 标签 id 与 `vision/training/labels.json` 一致 |
| `emission_status` | `model_result` | `ok` / `unknown`（`unknown` 表示"没看清"，此时 labels 为空） |
| `regions/asym/intensity/affect/events/blink` | 12 Hz 过程量 | 见 `docs/contract-v2-proposal.md` |
| `affect.source` | 过程量 | 固定 `blendshape-au-v2`：**动作直算**，不是标签反推 |

---

## 二、系统接别人的交付物

三个插槽，全部在 `api.js` 里声明与校验（`ADAPTER_CONTRACTS`）。

### 2.1 模型插槽（郭子毅）

契约：`{ modelVersion, predict({blendshapes, source, box, t_ms}) → [{label_id, score}], labelVersion?, labelIds? }`

交付后要改的只有一处：

```js
// 现在（占位）：规则版
const system = createVisionSystem(video, callbacks, { emotion: true });

// 交付后：注入真实模型（权重包先过 validateBundle）
const classifier = createOnnxClassifier({
  manifest,
  labels,
  ort,
  session,
  // 输入/输出名来自 manifest.io（或显式传 inputName/outputName），不写死
});
const system = createVisionSystem(video, callbacks, {
  emotionClassifier: classifier,  // ← 唯一改动
  useWorker: false,               // 真实模型依赖 ESM 运行时，只能主线程
});
```

> ✅ **异步推理已支持（2026-12-05）**：`onnxruntime-web` 的 `session.run()` 返回 **Promise**，
> 现在这条路径是通的：
> · `createOnnxClassifier` 的 `predict` 遇到 Promise 会原样返回；
> · `emotion.update()` 把它记为「在途请求」，帧循环不阻塞，过程量照常 12 Hz；
> · 结果回来后存进 `lateLabels`，**下一帧**按原有 EMA/节流逻辑落库并发 `model_result`；
> · 过期的结果（超过 `lateMaxAgeMs`，默认 400 ms）直接丢弃，不给用户贴旧标签；
> · 慢推理期间不会每帧重复下单（在途请求去重），失败走 `onClassifierError`，不打断帧循环；
> · `startVision` 的配置里已声明 `onClassifierError`，并会**回退到 `onError`**；
>   注入函数型 `emotionClassifier` 时自动切主线程（函数无法传给 Worker）。
>
> 测试：`vision/tests/emotion-async.test.mjs`（5 项）+ `onnx-dryrun` 第六项（端到端）。
> **仍然缺的只有真实权重**（郭子毅交付后直接注入即可，不需要再改 tracker）。

### 2.2 契约插槽（陈尧武）

契约：`{ send(frame), contractVersion, serverSupportsAffectState, sessionId, seq }`
**适配器负责组帧**：调用方给裸 `observation`，适配器补 `v/type/session_id/seq` 并按契约裁剪后
才调用 `send(frame)`；也可以直接把已组好的帧传进来（会先校验）。

```js
import { createTransportAdapter } from "./api.js";
import { createSeqCounter } from "./emit.js";

const serverSupportsAffectState = bootstrap.features.vision_revision >= 2;
const contractVersion = serverSupportsAffectState ? 2 : 1;
const transport = createTransportAdapter({
  contractVersion,
  serverSupportsAffectState,
  sessionId,                          // 组帧必需
  seq: createSeqCounter(0),           // 序号来源：数字 / 计数器 / 函数
  send: (frame) => socket.send(JSON.stringify(frame)),  // 收到的一定是完整帧
});

// 裸 observation 直接交给适配器即可（不需要自己拼 v/type/seq）
onObservation: (obs) => transport.sendObservation(obs)

// 12 Hz 过程量（仅 v2 且服务端已支持时才会真正发出）
const off = system.subscribe((state) => transport.sendState(state));
```

如果页面已经有 `attachVision`（它自己会组帧），把 `send` 接到适配器也行——
`sendObservation` 识别到完整帧后会**校验**而不是重复组帧：

```js
attachVision({ video, sessionId, contractVersion, send: (frame) => transport.sendObservation(frame) });
```

**v1 帧只带旧字段**：`toVisionFrame(obs, ctx)` 默认 `contractVersion=1`，
会裁掉 `regions/asym/intensity/affect/events/blink/gaze/head/emission_status/label_version`
以及生命周期字段（`phase/start_ms/peak_ms/peak_value/end_ms/duration_ms`）。
这些字段只在 `contractVersion>=2` 时写入（`vision/tests/emit-contract.test.mjs` 有断言：
v1 帧字段集合是 `contracts/events.v1.json` 中的 `common + required + optional` 排除 `EXTENDED_KEYS`）。

**跨语言验证**：`make_transport_frames.mjs` 生成旧帧，`make_v2_frames.mjs` 生成扩展帧。
`test_transport_frames.py` 与 `test_contract_v2_gate.py` 将帧交给 `validate_message` 和
`app.transport.parse_frame`，验证旧帧、`affect_state` 及显式声明 `unknown` 的空标签帧均可通过。

行为差异（已实现并有测试）：

| contractVersion | serverSupportsAffectState | 行为事件 | `affect_state` |
| --- | --- | --- | --- |
| 1 | — | 按旧字段组帧 | 关闭 |
| 2 | false（默认） | 按扩展字段组帧 | 关闭 |
| 2 | true | 按扩展字段组帧 | 构造扩展帧并发送 |

### 2.3 分析插槽（手势/姿态，未定归属）

契约：`{ id, run({landmarks, matrix, t_ms}) → 事件数组, everyN? }`

```js
const gesture = createAnalysisProvider({
  id: "gesture",
  everyN: 2,                       // 手势每 2 帧
  run: ({ landmarks, t_ms }) => {
    // 只返回本模块认定的事件；合并进事件流由调用方负责
    return [{ event: "model_result", labels: [...], model_version: "gesture-rules-v1", t_ms, quality: "good", confidence: 0.6 }];
  },
});
```

调度顺序由 `scheduler.js` 给出（脸每帧、姿态每 3 帧、手势每 2 帧；掉帧先丢姿态）。

---

## 三、就绪条件表

| 交付物 | 提供方 | 我们这边状态 | 页面接入方式或剩余动作 |
| --- | --- | --- | --- |
| 真实表情/扩类权重 | 郭子毅 | 预处理、权重包校验、可注入接口、体检页全就绪 | 构造 `createOnnxClassifier(...)`，通过 `emotionClassifier` 传入（并置 `useWorker:false`） |
| 视觉契约第 2 版（`affect_state` 和过程量） | 陈尧武 | PR #23 已实现服务端校验与浏览器上报，跨语言验收通过 | bootstrap 声明 `features.vision_revision: 2` 后，客户端启用视觉扩展。适配器调用方设置 `contractVersion: 2` 和 `serverSupportsAffectState: true` |
| 手势/姿态模型或规则 | 待定 | 调度器 + 分析插槽 + 测试就绪 | 实现 `run()` 并注册 |
| 10 分钟录像 | 王杰本人 | 回放台 + 页面一键报告就绪 | 录一段放进 `vision/recordings/` |

## 四、版本与兼容

- `VISION_API_VERSION` 在插槽语义变化时 +1；
- `VISION_API_VERSION`、WebSocket 公共帧的 `v: 1` 和视觉契约版本各自独立。客户端通过 bootstrap
  的 `features.vision_revision` 选择视觉契约版本；
- `vision/tests/test_contract_v2_gate.py` 覆盖扩展帧的接受条件以及缺字段、越界和非法空标签的拒绝条件；
- 所有插槽都会在**构造时校验**（缺字段直接抛错），避免"接上了但静默不生效"。

## 五、权重包就绪体检（郭子毅交付当天用它验收）

```powershell
node vision/tools/model_readiness.mjs --bundle <权重包目录>
```

逐项输出：

| 检查 | 通过条件 |
| --- | --- |
| `manifest.json` | 可解析，`kind` 为 `resnet18` |
| `labels.json` | 可解析，`label_version` 与 manifest 一致 |
| `weights 文件` | 存在，且 SHA-256 与 manifest 一致 |
| `结构校验` | 与 `check-manifest` 同规则（预处理/阈值/label_order/SHA-256） |
| `推理链路` | 用假运行时跑一次 224×224 NCHW 推理，类别数/顺序正确 |
| `归一化` | ImageNet mean/std 与训练侧一致 |

结论只有两种：`✅ 结构就绪`（退出码 0）或 `⚠️ 尚不可推理` + **还缺什么**清单。

> 体检里的「推理链路」用的是**假运行时**（同步返回）。真实 `onnxruntime-web` 的 `run()` 返回 Promise，
> tracker 已支持异步路径（见上文），所以体检通过 + 注入真实 session 即可跑；
> 但体检只证明**结构**（形状/类别顺序/归一化），不等于**数值**与真机延迟已验证。

仓库里有两份夹具可直接对照：

```powershell
node vision/tools/model_readiness.mjs --bundle vision/training                        # fixture 包 → 报告"还缺真实权重"
node vision/tools/model_readiness.mjs --bundle vision/tests/fixtures/bundle-resnet   # 结构齐全 → 全绿，证明链路就绪
```

## 时序模块接入（`emotionTemporal`，布尔开关，主线程与 Worker 都支持）

`startVision(video, onObservation, { emotionTemporal: true })` 开启时序证据模块（`vision/runtime/emotion/temporal.js`，负责人郭子毅）：

- **只认严格布尔 `true`**，默认 `false`（旧行为：`blendshape-au-v1` 单帧规则打分）；
- 开启后默认 `predict` 用 `scoreEmotions(blendshapes, temporalEvidence)` 把时序 boost 并入打分，`model_version` 标为 `blendshape-temporal-v2`；
- 校准拿到个人基线后 `setBaseline(baseline)` 调 `dynamics.calibrate(baseline)` 并清空旧时序累积（个人静息基线生效）；
- `speaking=true` 时暂停除 `surprise` 外的口部时序增强；低质帧（`quality !== "good"`）重置时序状态；
- 输出状态可带 `temporal`（逐类证据）与 `temporal_events`（已完成的时序事件）；
- **Worker 支持**：`workerInitConfig` 把 `emotionTemporal: config.emotionTemporal === true` 传入 Worker `init`，worker body 用 `temporal: config.emotionTemporal === true` 创建 tracker，主线程与 Worker 行为一致（`vision/tests/speech-policy.test.mjs`、`index-wiring.test.mjs`）；
- 离线复算：`computeMetrics(frames, { emotionTemporal: true, emotionSpeechPolicy: "mask" })` 透传同一配置（`replay-metrics.test.mjs`）；
- `extras.lk` 可接收同帧 `{t_ms, mouth, cheek, mode}`。无效、说话或不同步时不注入 LK 数据，继续走既有时序及质量判断。

### 讲话干扰策略（speechPolicy）

startVision({ emotionSpeechPolicy: "off" | "mask" | "downweight" })：

| 策略 | 行为 | 用途 |
| --- | --- | --- |
| off（默认） | 原样送分类器 | 保持旧行为 |
| mask | 讲话时把 jawOpen 置 0 | 消除“只张口→惊讶”的路径 |
| downweight | 讲话时 jawOpen ×0.3 | 保留部分口部证据 |

只调整**送进分类器**的口部输入；`mouth.active` 与 `mouth_motion` 事件仍用原始值，
续说判断不受影响。**主线程与 Worker 都接通**：pump 每帧消息带 `speaking: readSpeaking(config)`
（布尔/函数/字符串配置统一求值后序列化），worker body 以 `message.speaking === true` 送入 tracker；
`emotionTemporal` 与 `emotionSpeechPolicy` 都经 `workerInitConfig` 进 Worker。

## v2 片段适配器（接口已冻结，待郭子毅的包）

§06 改动四要求 v2 接收 **224 维片段统计**、输出四个头。仓库当前没有正式片段包，
所以只冻结接口，不冒充接通：

```js
import { buildSegmentVector, segmentTensorShape } from "./segment-adapter.js";

const spec = { featureOrder: manifest.feature_order, statsOrder: ["mean", "std", "max", "delta"] };
const vector = buildSegmentVector(statsByChannel, spec); // Float32Array(224)
// 输入形状 [1, 224]；缺通道/非有限值直接抛错，不补零
```

- 56 通道 × 4 统计量 = 224；通道顺序与统计量顺序必须由 manifest 显式给出；
- `SEGMENT_SPEC_VERSION = "v2-224"`，字段顺序变化必须升版本；
- 现有 `createOnnxClassifier` 是单图/测试替身，**不能**只换文件名当成 v2 接通；
  郭子毅的片段包到位后，再在适配器上接 session 与四个输出头。

## 浏览器 LK 光流

`startVision(video, onObservation, { emotion: true, emotionTemporal: true, onLiveLK })` 使用本地相机路径。默认 Worker 与主线程共用 `live-lk-adapter.js`。在默认规则分类器下，传入函数 `onLiveLK(diag)` 便可接收跟踪状态、点数、归一化位移、去头动残差和矢量。收到 `null` 时清空旧画面。勿将此回调写入持久化记录或发送给后端。完整实验见[视觉演示手册](live-cv-demo.md)。

按需加载的旧 `lk: true` 接口不适用于当前版本。DTW 与片段评估仍为离线工具。
