# vision/ · 实时 CV 接入

王杰负责的模块（`docs/demo-development-baseline.md` §9 第 5 行）：

> **5 王杰 · 实时 CV 与对照** ｜ 目录 `vision/runtime/`、`evaluation/`
> 周六：接摄像头事件、置信度和画面质量，记录版本。
> 周日：接郭子毅交付物，完成至少 24 段标注片段的有无视觉对照与故障回退。

> 📌 进度、未完成任务与交付入口汇总在 [`wangjie/README.md`](../wangjie/README.md)；
> 调研/环境/交接文档在 [`wangjie/docs/`](../wangjie/docs/)。

## 目录

```
vision/
├── runtime/
│   ├── index.js      startVision(videoElement, onObservation) -> Promise<stop>
│   ├── signals.js    关键点/blendshape → 信号与事件（纯函数，可单测）
│   ├── pipeline.js   主线程与 Worker 共用的流水线
│   ├── emit.js       观察值 → vision.event 协议帧（补 seq / 校验枚举）
│   ├── attach.js     给页面的一行接入：startVision → 补头 → send（含 transport 门槛）
│   ├── timeline.js   固定时间轴调度器（无摄像头时替代摄像头）
│   ├── calibrate.js  加载期视觉校准（M2）：可见性/取景/侧脸/光照 → 建议
│   ├── worker.classic.js  生成物：classic worker（node tools/build_worker.mjs）
│   ├── demo.html     观察器页面：摄像头 + 有效/低质/不可用三类样例
│   ├── replay.html   同一 mp4 回放，做有/无视觉对照
│   └── timeline.html 固定时间轴替身：按 t_ms 发帧，可只打印也可直连 WebSocket
├── tests/
│   ├── signals.test.mjs   12 项
│   ├── emit.test.mjs      6 项
│   ├── pipeline.test.mjs  4 项
│   ├── attach.test.mjs    4 项（含 transport 门槛）
│   ├── test_model_result_adapter.py  6 项（python）
│   ├── make_fixture.mjs   生成可被 tools/replay_contract.py 校验的样例
│   └── fixtures/          生成物与测试用 manifest
├── evaluation/
│   ├── metrics.py         抢话率 / 该接未接率 / 等待时长 / 额外澄清数
│   ├── annotations.schema.json
│   └── samples/demo.jsonl
├── tools/
│   ├── serve.py           本地服务（application/wasm + no-store + 多线程）
│   ├── build_worker.mjs   生成 worker.classic.js
│   └── model_result_adapter.py  接郭子毅的 predict.py：权重包核对 + 结果转 model_result
└── README.md              本文件
```

文档（调研 / 环境 / 交接单）在 [`wangjie/docs/`](../wangjie/docs/)。

## 接口边界（谁负责什么）

| 环节 | 归属 | 说明 |
| --- | --- | --- |
| 摄像头轨道 | 陈跃权（页面） | 页面 `getUserMedia` 后把 `<video>` 传进来；`stop()` 不碰轨道 |
| 页面接入 | **王杰提供 `attach.js`** | `attachVision({video, send, sessionId, now})` 一行搞定补头、序号、断线停观察 |
| 视觉观察 | **王杰** | `startVision` 只读视频元素，输出观察值 |
| 协议头 / seq | 陈跃权（传输层） | 用 `emit.js` 的 `toVisionFrame` + `createSeqCounter` 补齐（`attach.js` 已封装） |
| 话轮决策 | 施孔烨 / 陈尧武 | 视觉只是证据之一，不直接决定接话 |
| 扩类推理 | 郭子毅训练、**王杰接入** | `predict.py` → `model_result_adapter.py` → `vision.event` |

### 下游的隐形门槛（`app/transport.py`）

服务端比契约更严，页面对齐时注意（`attach.js` 已内置判断）：

```python
usable = (frame["quality"] == "good" and frame["confidence"] >= 0.5
          and frame["event"] in {"mouth_motion", "head_turn"})
```

- 只有 `quality=good` 且 `confidence≥0.5` 才被算作“视觉可用”，之后 1.5 s 内表情置为 `attentive`；
- `seq` 必须**严格递增**（`frame["seq"] > logical.vision_seq`），重连要延续；
- `model_result` 自本轮起由 transport 留存：最近 24 帧里的 `labels` / `model_version` 会和嘴部、转头判据一起压成弱线索交给对话层（只取 `quality=good` 且 `score≥0.4` 的标签）；收到 `unavailable` 会清空此前缓存，等同撤回摄像头同意。
- 真权重交付前，`runtime/emotion.js` 先用 MediaPipe blendshape 做规则版八类输出（`model_version=blendshape-au-v1`，4 Hz、EMA 平滑、仅好质量帧），主线程与 Worker 两条路径都已调用 `pushModelResult`。它是 FACS 常见动作单元组合，不是训练模型；面板与对话都按弱线索展示。郭子毅交付 ONNX/权重后替换这个模块，事件字段与下游不变。

观察值就是 `docs/weekend-modules.md` §5 的形态，不带 `v`/`type`/`session_id`：

```json
{"t_ms": 850, "event": "mouth_motion", "quality": "good", "confidence": 0.82}
```

> **接口文档（双向接入）**：`vision/docs/integration.md`
> —— 别人怎么接本系统、本系统怎么接别人的模型/契约/手势分析，以及"对方完成后改哪一行"。

## 30 秒跑起来

```powershell
# 1) 页面（需要一个 HTTP 源，不能直接 file:// 打开）
.\.venv\python.exe vision\tools\serve.py --port 8433
# 浏览器打开 http://127.0.0.1:8433/vision/runtime/demo.html
```

不接摄像头时，点「送一条有效/低质/不可用样例」也能验页面接线——这就是周六要交的“两类样例”。

页面是两栏：左边画面与操作，**右边是实时数据**（浏览器/设备、帧率、加载期校准结论、每帧判据含 `reasons`、
加载阶段耗时、事件表）。右上角「清空数据」可把本次会话产生的记录清掉重来；摄像头仍在运行时只清显示、
**保留 `seq`**（序号回退会被服务端当重复丢掉）。

### 队友 clone 之后怎么开（别双击 HTML）

```powershell
git clone -b vision/wangjie-runtime https://github.com/jie-wangjie/Computer_Version.git
cd Computer_Version
python vision/tools/serve.py --port 8433      # 任何 Python 3.8+ 都行，serve.py 只用标准库
# 打开 http://127.0.0.1:8433/vision/runtime/demo.html
```

Windows 也可以直接双击 `vision/tools/open-demo.bat`（没有 `.venv` 时会自动回退到系统 `python`）。

| 打开方式 | 结果 |
| --- | --- |
| 双击 `demo.html`（`file://`） | ❌ 空白/无反应：ES 模块被 CORS 拦、`new Worker` 抛 SecurityError、wasm 无法 fetch |
| `http://127.0.0.1:8433/vision/runtime/demo.html` | ✅ 正常 |

在 GitHub 网页上点这个文件只是**看源码**，同样不能运行。要在浏览器里直接演示，见「GitHub Pages」一节。

模型与 wasm 走 jsDelivr / Google Storage（版本写死在 `DEFAULT_OPTIONS`，`@mediapipe/tasks-vision@1.2.3`）。
若演示机不能连外网，把 `wasmRoot` 指向本地目录、把 `face_landmarker.task` 放到 `vision/runtime/models/`，
再把 `modelUrl` 改成本地路径即可。

### GitHub Pages（在浏览器里直接试用）

想让别人点个链接就能试（不用 clone、不用起服务），可以在自己的 fork 上开 Pages：

1. 仓库 `Settings → Pages → Source: Deploy from a branch`
2. Branch 选 `vision/wangjie-runtime`，目录 `/ (root)`
3. 等一两分钟后访问：

```
https://<你的用户名>.github.io/Computer_Version/vision/runtime/demo.html?cdn=1
```

为什么要带 `?cdn=1`：`vision/runtime/models/` 被 `.gitignore` 排除，Pages 上没有本地模型与 wasm；
带这个参数会**直接走 CDN**（jsDelivr + Google Storage），不带则会先尝试本地、失败后再回退（慢约 2 秒）。

Pages 的限制：需要能连外网（模型走 CDN）；摄像头需要 https ✓（Pages 是 https，满足 `getUserMedia` 的安全上下文要求）。

### 本地资产（已落盘，不入库）

`vision/runtime/models/` 已被 `.gitignore` 的 `models/` 规则排除，每台机器自己放：

| 文件 | 大小 | 来源 |
| --- | --- | --- |
| `models/face_landmarker.task` | 3.59 MB | `storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task` |
| `models/wasm/vision_wasm_internal.wasm` | 14.0 MB | `cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@1.2.3/wasm/` |
| `models/wasm/vision_wasm_internal.js` | 321 KB | 同上 |
| `models/wasm/vision_wasm_module_internal.{wasm,js}` | 14.0 MB / 321 KB | 同上（`useModule` 时才用） |

`face_landmarker.task` 的 SHA-256：`64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`
（基线要求"小组共享权重时记下来源和 SHA-256"，换版本时同步更新这里与 `../wangjie/docs/environment.md`）。

`demo.html` / `replay.html` 默认先加载本地资产，失败时自动回退到 CDN，所以断网也能跑。

## 自查命令

```powershell
# 纯逻辑单测（不需要摄像头、不需要模型）
cd vision
node tests/signals.test.mjs
node tests/emit.test.mjs
node tests/pipeline.test.mjs
node tests/attach.test.mjs
node tests/timeline.test.mjs
node tests/calibrate.test.mjs

# 固定时间轴替身（不接摄像头，直接给服务端喂帧）
#   浏览器打开 http://127.0.0.1:8421/vision/runtime/timeline.html

# 生成的帧能不能过团队契约（关键：这是和契约的唯一硬连接）
node tests/make_fixture.mjs
cd ..
.\.venv\python.exe tools/replay_contract.py --file vision/tests/fixtures/vision-events.json

# 接上家：权重包核对 + 推理结果转 model_result（python）
.\.venv\python.exe -m pytest vision/tests/test_model_result_adapter.py -q
.\.venv\python.exe vision/tools/model_result_adapter.py check-manifest --manifest vision/training/manifest.json
.\.venv\python.exe vision/tools/model_result_adapter.py emit --manifest vision/training/manifest.json --input some-face.jpg

# 对照实验指标
.\.venv\python.exe vision/evaluation/metrics.py --log vision/evaluation/samples/demo.jsonl --compare vision_off vision_on
```

## 已实现 / 未实现

已实现：

- 10–15 FPS 可调的逐帧观察，亮度取样与画面质量三级（good / low / unavailable）。
- 三条事件：`mouth_motion`（滞回 + 冷却，不刷屏）、`head_turn`（跨越阈值才发）、`unavailable`（宽限后只发一次，脸回来后重新计）。
- `model_result` 通道：`pushModelResult()` 强制 `model_version` + 非空 `labels`，与 `contracts/events.v1.json` 对齐。
- **Web Worker 推理**：`worker.classic.js` 是 classic worker（MediaPipe 用 `importScripts` 载 wasm，module worker 走不通），
  由 `node vision/tools/build_worker.mjs` 从 `signals.js` + `pipeline.js` + `worker.classic.body.js` 生成。
  改了这三个源文件后要重新生成；起不来会自动回退主线程。
- **固定时间轴替身**（`timeline.js` + `timeline.html`）：按 `t_ms` 依次发帧，没有摄像头也能让服务端验证时序与降级；
  内置 demo 夹具在 `tests/fixtures/timeline-demo.json`。
- **调试依据输出**（`onDebug` / `vision.lastDebug`）：每帧给出 `raw/smoothed/mouthActive/yaw/quality/reasons/
  brightness/faceRatio/centerX/gazeX/gazeY/lookingAtCamera/window`，页面调试面板可直接显示“为什么判成 low 或转头”。
- **加载期校准**（M2，`calibrateMs` 默认 1500）：进页面后取 1.5 s 画面，回调 `onCalibration` 给出
  `verdict/reasons/visibility/faceRatio/brightness/yaw` 与 `guidance`（距离、光照、头部朝向、视线、
  `initialGaze`、`engageFromFirstTurn`），对应基线 §2。
- **回视代理**（M3）：`eyeGaze()` 用虹膜相对眼框中心的偏移给出 -1..1 的方向代理（不是真实视点），
  `lookingAtCamera` 可作“看回镜头”的补充证据；不新增事件类型，只进调试快照。
- **自适应静息基线**：不同人静息的 blendshape 差异很大（实测可达 0.1–0.2），所以起判点按最近 600 ms 的
  25% 分位动态抬高（mouthRise 0.07，上限 mouthFloorMax 0.25）；不动时不再报 mouth_motion。
- **unavailable 防抖**：人脸偶尔丢一两帧很常见，只有人脸稳定 ≥ aceStableMs(600ms) 才重新武装，
  且两次上报至少间隔 unavailableCooldownMs(1500ms)。
- **滑动窗口**（M5）：`windowMs` 默认 600 ms（落在基线 0.5–1 s 内），调试快照给 `window.mean` 与
  `window.activeRatio`，让“仍在续说”可解释；判定仍用 EMA + 连续帧消抖。
- 与契约的自动校验链（Node 产帧 → Python 校验器）。
- 24 段对照的日志格式与指标脚本。

未实现（依赖他人或需要实机）：

- 真实摄像头下的帧率/光照实测（需要展示机和 Chrome 158）。
- 接郭子毅的 `vision/training/predict.py`：契约已定，等权重与标签表。
- 24 段标注片段本身：属于实验素材，不在代码里。



## 过程量字段（FR1 / FR2）

emotion.js 已拆成三个纯逻辑模块（emotion/features.js、ffect.js、events.js），
薄壳保持不变，createEmotionTracker 的返回值多了这些字段：

| 字段 | 含义 | 来源 |
| --- | --- | --- |
| 
egions | 眉 / 眼 / 口鼻 / 下颌的均值与峰值 | 52 维 blendshape 聚合 |
| sym | 眉 / 嘴 / 脸颊的左右差 |L−R| | 成对动作单元 |
| intensity | 相对个人基线的 0–1 强度（用区域峰值，避免被 5 个点稀释） | features.js |
| ffect | alence(-1..1) / arousal(0..1) / confidence / source / evidence / consistency | **动作直算**，不从标签反推 |
| events | row_flash / smile_onset / lip_press / gaze_aversion / nod / head_turn / blink，各带 start_ms / peak_ms / end_ms / duration_ms | events.js |
| link | 左右眨眼水平与是否单眼 | features.js |
| emission_status | ok / unknown；**unknown 表示没看清，此时 labels 为空、调用方不发 model_result** | tracker |

三条约定：

1. **事件在持续满 minMs 后才对外宣布 start**（80–200 ms，仍在 300 ms 预算内），
   单帧噪声不会产生有头无尾的事件；
2. **ffect 与标签只做一致性检查**（ffect.consistency 报告 agree/conflict），不互相修正——
   文档明确说由标签反推效价是循环论证；
3. **v1 帧不带这些字段**：`toVisionFrame` 默认按 `contractVersion=1` 裁剪，
   只发契约声明的 `seq/t_ms/event/confidence/quality + labels/model_version/classification_status`；
   过程量与生命周期字段只在 `contractVersion>=2` 时写入（有测试断言 v1 帧的 key 集合与契约完全一致）。
4. **契约尚未升版**：这些字段随 model_result 一起发出，但 pp/transport.py 目前只取
   event/quality/at 与 labels[:8]，会忽略这些**字段**。注意：`affect_state` 是**新事件名**，v1 枚举不接受，升版前客户端不发（见 `docs/contract-v2-proposal.md` 第 7 节）；
   emit.js 已放宽校验（extended fields），	ools/replay_contract.py 仍只按 v1 校验。


### 个人基线与条件漂移（第 2 步）

- calibrate.js 在 1.5 s 窗口内对**好帧**的 52 维逐维取中位数，聚合成四区域后产出 aseline
  （{frames, values, regions}），**只留内存、不落库**（文档 §0.4 隐私硬约束）；
- emotion.setBaseline(baseline) 把它接到强度计算：同一帧在“静息就高”的人身上强度更低；
- isDrifted(sample, calibration) 监测三类变化：光照（|Δ亮度|>35）、姿态（|Δyaw|>0.3）、
  取景（脸占比掉一半）；
- pipeline 在漂移连续 5 帧后**自动重采**：先保留旧基线，新基线到位再替换，
  并通过 onCalibrationStale(reasons) 通知页面；
- 手工重采：pipeline.finishCalibration() 可在摄像头关闭时提前结项。


### 输出速率与分时调度（第 3 步）

- **双速率**：过程量（regions/asym/intensity/affect/events/blink）按 emotionStateIntervalMs
  （默认 83 ms ≈ 12 Hz）输出；标签（model_result）按 emotionIntervalMs（默认 250 ms = 4 Hz），
  且默认 onlyOnChange，稳定时不重复发。
- **分时调度已接入帧循环**（主线程与 Worker 两条路径）：
  · 正常情况下**每帧全跑**（脸/姿态/手势），这是为了守住事件延迟 ≤300 ms；
  · 单帧推理耗时连续超预算（默认约 1.3× 帧预算、连续 6 帧）才降级：
    先按每 3 帧抽姿态，再把手势一起丢掉，**脸永远不丢**；
  · 连续富余（30 帧低于 60% 预算）逐级恢复；
  · onStats 带 level（0/1/2），页面可直接看到当前是否降级。
- 说明：文档同时要求「姿态每 3–5 帧」和「事件 P95 ≤300 ms」。按 3 帧节奏，转头要连续两帧
  才触发，延迟会超过 300 ms，所以把「抽帧」实现为**降级手段**而不是常态。

## 性能基线回放台（第 5 步）

`vision/tools/replay_metrics.mjs` 把一份帧序列跑完整流水线，直接给出文档 §3.5 的四个判定：

| 指标 | 目标 | 现状（合成样例） |
| --- | --- | --- |
| 事件起止延迟 P95 | ≤300 ms | **249 ms**（P50 166 ms） |
| 标签翻转率 | ≤1 次 / 2 s | **0.25** |
| 事件状态复位 | 结尾 1.5 s 静息段空闲 | **通过**（释放 P95 166 ms，73 个 end） |
| 强度归零（仅诊断） | — | **166 ms** |
| stop 之后的输出 | 0 条 | **0** |

用法：

```powershell
node vision/tools/make_demo_recording.mjs          # 生成合成样例（可选）
node vision/tools/replay_metrics.mjs --input vision/tests/fixtures/replay-demo.jsonl
```

真实录像：用 `demo.html` 打开摄像头录制 → 关闭后点「**导出录像 JSONL**」（只含动作值，无画面），放进
`vision/recordings/`（已 gitignore）即可复算，格式见 `vision/docs/recordings-format.md`。
回放台同时支持 MediaPipe 原生的 `blendshapes` 形态，不需要改代码。


### 页面内直接出基线报告（第 6 步）

`demo.html` 把回放台搬进了页面，不需要命令行：

1. 点「打开摄像头」——页面**自动开始记录**（12 Hz 过程量，含 52 维原值）；
2. 点「关闭摄像头」——记录冻结，「生成基线报告」按钮亮起；
3. 点「生成基线报告」——右侧「基线报告（本次会话）」出现判定表；
4. 点「下载 .md」——得到可直接贴进文档/答辩的 Markdown。

报告口径与命令行完全一致（共用 `vision/runtime/metrics.js`），四项验收分别是：
事件起止延迟 P95、标签翻转率、事件状态复位、stop 之后的输出；强度归零与释放延迟只作诊断。

### 唯一对外接口（给别人的模块）

页面只留了一个入口，其他模块（手势、姿态、新模型）都从这里接，不再新增挂点：

```js
window.visionDemo = {
  states,                    // 最近一次会话的过程量（已结束后是冻结的）
  recording,                 // 当前正在记录的数组（摄像头开着时）
  report(),                  // 直接拿指标对象（未结束时返回 null）
  subscribe(handler),        // 订阅 12 Hz 过程量，返回取消函数
};
```

示例：接一个手势模块时，在 `subscribe` 里读 `state.regions` / `state.values`，
把新手势作为 `events` 追加即可，不需要改 `emotion.js`。

## 表情分类器（可注入）

现在默认是**规则版**：MediaPipe 的 52 个 blendshape → FER+ 八类，model_version=blendshape-au-v1。
它只是把 model_result 链路跑通的占位实现，从不冒称训练模型。

换成真实模型（郭子毅交付权重后）：

`js
// 1) 校验权重包（与 python 的 check-manifest 同规则）
const report = validateBundle({ manifest, labels });   // emotion-model.js
if (!report.ok) throw new Error(report.problems.join(；));

// 2) 用调用方注入的 ort / session 造分类器
const classifier = createOnnxClassifier({ manifest, labels, ort, session });

// 3) 注入。注意真实模型依赖 ESM 运行时，只能跑主线程
await startVision(video, onObservation, { useWorker: false, emotionClassifier: classifier });
`

三条硬约束：

| 约束 | 原因 |
| --- | --- |
| 真实模型只能 useWorker: false | worker 是 classic 脚本（MediaPipe 需要 importScripts），不能动态 import ONNX 运行时 |
| 预处理必须与 ision/training/common.py 一致 | 224×224 / bilinear / RGB / ÷255 / ImageNet mean-std；ision/tests/test_preprocess_parity.py 会跨语言比对，任一边改了都会 fail |
| label_version 不进事件 | 契约的 model_result 只有 model_version 与 labels；label_version 只用于本地校验与调试展示。要写进事件必须先改 contracts（找陈尧武） |

preprocess.js 提供 cropFaceTo224()（按脸框扩成正方形再缩放）与 	oNCHWTensor()（NCHW + 归一化），
两者都是纯函数，可单独测试；没有 canvas 的环境会返回 
ull 而不是抛错。

## 已知取舍

- 头部姿态用几何代理（鼻尖相对两眼中点），不用变换矩阵求逆——日志里能解释“为什么判定转头”。
- `delegate` 默认 `GPU`；核显上实测若更慢，改 `"CPU"`（改 `DEFAULT_OPTIONS.delegate`）。
- 阈值集中在 `DEFAULT_THRESHOLDS`，正式对照期间应冻结，调参只用验证片段。