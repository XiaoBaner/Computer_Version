# Psyche Live v4 — 当前交付说明（2026-12-21）

> **当前状态**：分支 `feat/v4-completion-20261221`（基于已合并的 `origin/main`：PR66 `018e5ef`、
> PR67 `06b43bd`）上的本地改动，**尚未 commit / push / 开 PR**；按用户要求先展示改动与测试证据。
> 保留现有 v4 单一 Liquid Glass 页面、14 个场景、42 个对象（40 可交互）、自定义数字人系统与
> 旧页面 `/web/avatar-preview/index.html?live=1` 回滚入口。PR66/PR67 历史记录见
> `docs/pr67-delivery.md`；本文件是当前唯一现行交付说明。

## 1. 入口

| 场景 | 入口 |
|---|---|
| 用户界面（隐藏技术参数、HUD、答辩面板） | `GET /` → `/user` → `/web/avatar-preview/v4/index.html?live=1&ui=user` |
| 答辩界面（显示技术面板 + 性能 HUD） | `GET /demo` → `/web/avatar-preview/v4/index.html?live=1&ui=defense`；`/v4` 等价 |
| 旧页面（回滚） | `/web/avatar-preview/index.html?live=1`（未改动其既有行为；照片旧弹窗仍保留） |
| 本地原型（明确显式，非静默回退） | `/web/avatar-preview/v4/index.html?live=0&scene=lake` |
| 对象/空间调试图 | 答辩界面加 `&debug=objects`（绘制 characterSafeRegion、subtitleRegion、deskSurface 与对象 hitArea） |

## 2. 本轮完成内容

### 阶段一：真实功能修复

- **v4 接入 `startVision`**（`v4/live.mjs`）：沿用旧页面同一 `/vision/runtime/index.js` 适配器（只使用本机固定哈希校验的 `vision/runtime/models/`，无 CDN 回退），
  传入 `bindDevices`；`devices.mjs` 只有在 `features.vision && startVision && navigator.mediaDevices` 时显示摄像头按钮。
  `/web/audio/clock.js` 在建立连接前统一加载，`input.audio`、摄像头 `unavailable` 与视觉事件使用同一页面时钟原点。
- **摄像头按钮真实可用与统一状态机（P0-1）**：`devices.mjs` 状态统一为
  `off / requesting / on / denied / unavailable / stopping / error`；`getUserMedia → video.srcObject → video.play → video.readyState≥2 → startVision`
  顺序执行并支持取消/重复调用幂等；关闭时停止全部 track、清空 `srcObject`、停止 vision loop 并持久化 off。
  `settings.camera=true` 首次挂载、刷新与 `SESSION_EXPIRED` 重挂载都显式调用 `devices.enableCamera()`（`resolveCameraAction`），
  不再依赖 checkbox change 偶然触发；页面 teardown (`dispose`) 不回调 settings，避免保存的 true 被重置。
  摄像头 Dock 开关与设置 `settings.camera` 双向同步，后端 `features.vision=false` 时设置项显示为不可用。
- **契约加载失败可重试**：`v4/contract-check.mjs` 校验 `data.events["turn.state"]`（修正点号键名 bug）、
  `session.ready`、`version/types`；失败时显示 `#boot-error` 遮罩与“重试 / 先以本地原型查看”，不再静默进 demoMode；
  `/api/session/bootstrap` 失败按退避自动重试并显示“初始化失败 · 重试中”。
- **流式**：v4 发送 `session.ready.streaming=true`；`reply.delta` 逐字显示；TTS 准备阶段保持完整已审核文本；
  播放当前句同时用 `#flow-next` 显示后续真实 `reply.delta` 尾巴；“共 N 句”按已收到句数计算。
- **播报按钮**：`await session.setVoice(next)` + 防重入 + 失败提示。角色无可用音色时不再留下未处理 Promise。
- **bootstrap 能力**：`features.tts/asr/vision/memory`、`voices`、`voice` 被正确消费，Dock 标签与设置项随能力变化。
- **错误区分**：ASR 积压默认上限从 2 s 提到 6 s（`VOICE_ASR_MAX_BACKLOG_MS` 可调，溢出保留最新块、动态文案），
  TTS 超时分出“语音首包等待超时 / 语音合成超时 / 服务不可用”，`turn_timing.errorMessage` 保留原因；
  客户端 19 s 等待超时、首包/合成超时与服务不可用在 UI 上有不同标题；`view.notice` 不再静默丢失。
- **真实 history**：`v4-history` 打开真实本次会话记录（同一轮多句合并）；`SESSION_EXPIRED` 重挂载前释放旧设备/会话，
  清空旧会话历史，避免跨会话污染与监听泄漏。
- **统一时延日志**：服务端 `turn_timing`（PR67）；客户端新增 `v4/telemetry.mjs`，按 turn 记录 submit/首 delta/
  首句文本/首音频/开始播放/字幕/结束时间并输出 `turn_timing_client`，答辩面板消费。
- **时间与天气**：`v4/clock-weather.mjs` 替换原型各场景假的 `15:40 / 昆明`；使用真实当地时钟与 Open-Meteo 天气，
  默认昆明，可在设置中修改显示城市或使用浏览器定位（沿用旧页面 `psyche-display-city` 键）。
- **音色**：`voice/lab.py` 登记 5 个音色（B/01/13/ao/lin）；2026-12-21 实测 8422 试听接口五个音色均 200（见 §3）。
- **8421 与 8422 bootstrap 对比**：两端口 `features`（asr/tts/vision/memory/session_close/archive_close/vision_revision）
  与 `voices`（B/01/13/ao/lin）、`voice=B` 完全一致；差异仅在 8422 本次联调为节省内存使用 fixture ASR 后端。

### 阶段二：统一 SceneManifest 与空间关系

- `v4/scene-manifest.js`：为 14 个场景生成统一 `window.SCENE_MANIFEST`，保留现有 42 对象/40 可交互并补充：
  `characterSafeRegion`、`subtitleRegion`、`dockRegion`、`deskSurface`、`foreground`、`occlusionOrder`、
  `contactShadow`、`surfaces`、`objects`（每个对象带 contactShadow）。
- **中央桌面**：`#desk-layer` 使用 `sound-room/desk.png`，位于人物（z8）之前、字幕/输入栏（z45）之后；
  桌面茶杯、唱片机、便签、信封四个真实可点物件，带热区、悬停/聚焦提示与点击反馈；`desk` 区域与
  `subtitleRegion` 保持不重叠（14 场景自动校验通过）。
- **场景生活层**：`v4/scene-life.mjs` 接入环境声/风声/背景音乐与对话 ducking（speaking/preparing/tts_preparing）；
  茶杯温热、唱片机播放（增益提升）、便签可写（可选写入回信）、信封拆开预览/结束回信；回信包含场景名、
  发现物件数、茶/唱片/便签内容；`desk.*` 与 `room.*` 独立状态持久化。
- **对话上下文**：`input.text` / `session.ready`／契约／`app/transport.py`／`conversation/service.py` 新增
  `object_id` 与 `environment`（场景、环境声/风/音乐/duck、灯、茶、引擎状态与对象状态摘要，最大 240 字符）；
  提示词说明这些是界面背景数据，不得声称现实中看见用户或复述内部字段名。
- **14 场景空间校验**：`validateSceneLayout()` 与 `tests/web/scene-manifest.test.mjs` 检查人物安全区不压字幕/顶栏、
  桌面在人物前且在字幕上沿以上、桌面物件在桌面内且不压字幕、前景层级与 occlusionOrder 顺序、contactShadow 完整。

### 阶段三：自定义数字人上传与 Rig 升级

- **新上传向导** `v4/photo-upload.mjs`（v4 内替换旧单按钮流程，旧页面回滚仍用旧弹窗）：
  拖拽/选择照片 → 文件类型/大小/像素校验 → 本地预览与授权确认 → 自动检测步骤界面 → 成功确认使用；
  自动检测/前景抠图失败时明确要求更换正面清晰单人照，**不再提供可保存的四点人工 fallback**。
- **结构化检测**（`photo-fit.mjs`）：`inspectFace()` 返回人物/单人/眼睛/嘴部/姿态/分辨率检查；
  `analyze()` 逐阶段回调 `person/single/eyes/mouth/matteEdge/mouthRig/rigManifest` 状态；
  `matte()` 返回覆盖率、边缘分与边缘问题；检测失败错误附带结构化 `detection`。
- **四点人工定位已禁止保存**（2026-12-22 审计 P0-06）：`v4/photo-upload.mjs` 的兼容入口只提示“没有前景抠图，不能保存”，
  `photoRigSaveGate` 拒绝 `manual-4pt` / 未通过 `matteEdge` / `mouthRig` / 零 `matteScore` 的产物；`photoRestoreGate` 拒绝恢复旧人工记录。
- **RigManifest v2**：`buildRigManifest()/validateRigManifest()` 自动生成来源、canvas、anchors、landmark digest、
  rig 参数、3 眼睑（open/half/closed）、5 口型（closed/slightly_open/wide/round/pressed）、textures；
  photo / sculpt / preset 三种正式来源均有测试；`manual-4pt` 仅保留为不可保存的旧契约历史类型测试。
- **7 项质量评分**：`faceConfidence/eyesScore/mouthScore/matteScore/poseScore/occlusionScore/resolutionScore`；
  兼容旧 4 项记录；2× PNG 导出保留（`exportCurrentAvatar`）。
- **版本保存/恢复/删除**：`avatar-store.mjs` 记录 `baseId/version/label/createdAt/updatedAt`，新增
  `listVersions/saveAvatarVersion/restoreVersion/deleteVersion`；3D 角色按配方哈希生成独立记录，可多版本并存/恢复/删除。
- **五组口型 + 三组眼睑**：`portrait-rig.mjs` 的 `mouthTargets` 映射 pressed/round/wide/slightly_open/closed；
  `human.mjs` 3D 角色映射 mouthClose/mouthPucker/mouthSmile；`reflex`/`portrait-rig` 保留 open/half/closed 三眼睑。
- **切换/纹理残留修复**：`sculpt.mjs` 暴露 `reset()/refresh()`，`portraits.mjs` 暴露 `sculptReset/sculptRefresh/invalidate`；
  删除当前 3D 角色时清理内存 figure、舞台与已删配方，重开编辑器不再载入已删配方；切换角色强制重绘。

### 阶段四：用户 / 答辩界面分离与设置

- **模式分离**：`ui=user` 为真实用户界面；`/demo`、`/v4` 与默认打开为答辩界面。用户界面隐藏
  `.design-note`、`#defense-panel`、`#perf-hud`、设置中的性能 HUD/资源行，`?debug=objects` 与 P 快捷键不生效。
- **答辩面板** `#defense-panel`：显示视觉算法/摄像头质量/事件/置信度/FPS/校准/debug、场景状态
  （场景/角色/物件数/characterSafeRegion/deskSurface/环境混音/ducking/发现数/播报状态）、
  最近 4 轮客户端时延（提交→首字、文本→首音频、音频→播放、总时长）、性能指标与事件日志（环形 240 条）。
  性能 HUD 答辩模式默认显示。
- **设置**：音量（环境声/背景音乐开关 + 主/人声/环境/音乐音量）、字幕字号/透明度、动效、沉浸模式
  （新增仅沉浸时显示的“退出沉浸”按钮，Esc 可退出）、自动监听、摄像头视觉开关、时间与天气城市/定位；
  持久化在 `psyche.live.settings.v1`。
- **UI/UX 修复**：真实时钟/天气、桌面交互、看一眼（avatar glance 反馈）、历史面板、本地原型显式提示。

## 3. 验证记录（只记录实际执行过的）

环境：Windows 11，venv Python 3.11.8，Node v20.20.2（`.audit-tools/node20`），Chrome 159 仅用于浏览器面板预览；
Flask 联调实例：8422（worktree + `start-psyche.py --no-open --port 8422`，`VOICE_ASR_BACKEND=fixture` +
`devpack/lab-tts.env` + 本机 DashScope 凭据，用于验证真实云端流式与真实实验室 TTS）、8423（浏览器面板自动启动的隔离实例，
`--no-creds`）；8421 为旧 D: 检出服务（未改动）。

| 验证 | 命令 / 方式 | 结果 |
|---|---|---|
| Python 全量测试（2026-12-22 未提交工作树） | `python -X utf8 -m pytest -q -rs` | **1602 passed, 1 skipped**（68.62 s；skip 为 `tests/voice/test_asr.py:561` FunASR 已安装时不跑单测） |
| Node 全量测试（2026-12-22 未提交工作树） | `node --test vision/tests/*.test.mjs tests/*.test.mjs tests/web/*.test.mjs` | **486 passed, 0 failed, 0 skipped**（2.9 s） |
| 契约样例回放 | `python -X utf8 tools/replay_contract.py` | 6/6 OK |
| 真实实验室 TTS 试听 | 8422 `POST /api/voices/<id>/preview`（带同源 Origin/Referer 与会话 Cookie） | B/01/13/ao/lin 均 `200 audio/wav`，4.0–6.4 s；记录 `docs/evidence/tts-preview-voices-20261221.json` |
| 真实云端 LLM 流式 + 真实 TTS 单轮 | 浏览器面板 8422 `/user`，播报开，发送“你是谁” | 1 s 内进入“文字生成中”并显示真实 `reply.delta`；2 s 进入“语音准备中”保留全文；约 7 s 收到真实 `reply.audio` 并进入“正在说”（客户端 firstAudioAt 1797848187517 / playbackStartedAt 1797848187926）；未触发 TTS_UNAVAILABLE；未做人工听感验收 |
| 30 轮真实云端 LLM 流式 | 浏览器面板 8422 `/user`，播报关，10 条中性短句循环 30 轮 | 30/30 无错误，总耗时 94.8 s；首 delta 平均 707 ms / 最大 1176 ms；轮次总时延平均 2744 ms / 最大 5089 ms；原始记录 `docs/evidence/soak-30rounds-20261221.json` |
| 用户界面/答辩界面分离 | 浏览器面板 8423 `/user` 与 `/demo` DOM 检查 + 截图 | `/user`：`data-ui=user`、defense/design-note 隐藏、HUD hidden、Dock 麦克风/摄像头/播报按能力启用；`/demo`：defense 可见，HUD 100 FPS/P95 10.1 ms；截图 `docs/evidence/user-mode-room-desk-20261221.jpg`、`defense-debug-room-20261221.jpg` |
| 桌面与回信 | 浏览器面板 8422 真实点击桌面茶杯/唱片/便签/信封 | 茶杯 `tea=true`、唱片 `musicOn/musicPlayed` 与 `.playing`、便签保存 `note/includeNote`、信封打开回信含场景/茶与唱片/便签；均通过，无 JS 异常 |
| 历史/看一眼/沉浸 | 浏览器面板点击 `#v4-history`、`#v4-look`、设置切换沉浸并点退出 | 历史显示本次会话；看一眼有反馈；沉浸可进入并经按钮退出 |
| 照片上传向导 | 浏览器面板 8422 上传 `assets/avatar/psyche-v1/references/neutral.png` | 7 步检测全部通过；质量 人脸98%/眼睛100%/嘴部100%/抠图100%/姿态92%/遮挡100%/清晰度100%；确认后 `look=photo`、`role=custom`、本机保存；刷新后成功恢复 |
| 自动检测失败 → 不可保存 | 浏览器面板上传无人物背景图 `lake.jpg`（本次仅自动化门禁验证；真实浏览器复跑未完成） | 显示“自动检测未通过…不能保存为照片数字人”；不再提供可保存的人工四点按钮；旧 `manual-4pt` 记录不被恢复 |
| 摄像头 P0-1 真实 Chrome 验证（2026-12-21，历史 PR70 证据，P1-04 后状态机/持久化语义已变更，须重录） | `python -X utf8 tools/verify_camera_chrome.py --url http://127.0.0.1:8422/web/avatar-preview/v4/index.html?live=1\&ui=user --cycles 20 --denied-runs 5 --real-cycles 20 --output docs/evidence/camera-p0-1-chrome-20261221.json` | Chrome/159.0.8154.108 on Windows：fake device 首次挂载恢复 `settings.camera=true` 成功 + 刷新恢复成功 + 20/20 开关循环；真实主机摄像头（`AMD Privacy View camera`，videoWidth 1280，readyState 4）首次挂载恢复成功 + 刷新恢复成功 + 20/20 开关循环（首开 1078 ms，后续 204–719 ms）；权限拒绝 5/5 → `denied` 且 `settings.camera=false`，授权后再次开启成功；0 JS 异常/console error；证据 `docs/evidence/camera-p0-1-chrome-20261221.json` |
| 摄像头错误路径单元测试（2026-12-22） | `node --test tests/web/camera-state.test.mjs tests/web/devices-camera.test.mjs tests/web/audio-rollback.test.mjs` | `camera-state` 11 passed：`denied/no-device/unsupported/insecure-context/error/disconnected`、`video.play()` 超时与取消、模型加载中断开、`disconnect()` 释放轨道；麦克风 init 失败回滚 3 passed；真实浏览器重录、无设备/占用/不支持与同会话重授权仍 BLOCKED |
| 8421 / 8422 bootstrap 对比 | 两端口 `/api/session/bootstrap` | 字段完全一致：features 六项 + voices 5 + voice B；记录 `docs/evidence/bootstrap-compare-20261221.json` |

**未完成 / 未验证（不得当作通过）**：
- **30 分钟连续长稳**未运行（只完成 30 轮文本流式约 95 s，以及 2 次真实 TTS 单轮）。
- **真实麦克风 + 真实 FunASR 长句**：本机可用内存不足以在当前会话再加载一份 FunASR 模型（warmup 失败），
  8422 联调用 fixture ASR；8421 旧服务的 FunASR 未用于新 UI 端到端录音测试。ASR 积压修复通过单元/集成测试验证。
- **真实摄像头成功路径**：Windows Chrome 159 已用主机摄像头（`AMD Privacy View camera`）完成 P0-1 首次挂载/刷新恢复与 20/20 开关循环（见 `docs/evidence/camera-p0-1-chrome-20261221.json`）；但 macOS Chrome/Safari 未测，`NotFoundError/NotReadableError/NotSupportedError` 的真实设备场景在本机 BLOCKED（仅单元 mock 覆盖）。`vision/runtime/models` 需由 `python tools/setup_vision_runtime.py` 安装并校验 SHA-256，当前实现不回退 CDN；摄像头实时人脸跟踪视觉事件未做人工验收。
- **真实 TTS 30 轮/30 分钟、听感验收、唇形与音频对齐人工检查、跨浏览器**未做；云端 CosyVoice 未测试。
- **录屏**未生成；截图仅由浏览器面板 1600×900 舞台缩放生成，分辨率有限。
- **未 commit / push / 开 PR**：按用户要求，提交与 PR 需当轮明确确认。

## 2026-12-22 审计修复状态（未提交工作树；基线 PR70 `88c83f4`）

- **P0-01 背压/epoch**：音频 seq/epoch 由 transport 单一分配；丢弃帧不消费 seq；WebSocket 重开/麦克风重开/半双工恢复递增 epoch，服务端按 epoch 重置 ASR。测试 `tests/web/backpressure-epoch.test.mjs`、`tests/integration/test_app.py::test_audio_epoch_resets_sequence_without_audio_gap`。
- **P0-02/P1-05 音色目录与角色校验**：`voice/catalog.py` 唯一角色规则；`voice/lab.py` 从 `/health` 生成目录（只列真实部署且健康音色）；`app/media.py` 不再把 HTTP 200/未加载当可用；bootstrap 仅下发 available 音色与不可用原因；`session.ready` 原子校验 `role+voice`，伪造组合返回 `VOICE_NOT_ALLOWED` / `VOICE_NOT_AVAILABLE`；服务端日志记录实际 `voiceId` 与整轮 plan。测试 `tests/voice/test_lab.py`、`tests/integration/test_media.py`、`tests/integration/test_app.py` 新增 4 组。
- **P0-03 先审后显**：`conversation/service.py` 不再把原始模型增量交给 `delta`；仅审核通过后发送已批准句子；`app/transport.py` 只把原始首 token 用于计时。测试 `tests/conversation/test_output_integrity.py`（含 30 轮必拒绝零闪现）、`tests/integration/test_streaming.py`。
- **P0-04/05 边界与能力门禁**：`SentenceBuffer(soft_split=False)` + `is_stable_sentence` 拒绝软标点/未闭合引号括号；流式 TTS 传入整轮 `position/total_hint/plan_context`；提示词注入 `context.capabilities` 能力事实，门禁拦截“只是文字 AI/不能发声/只能打字”；fallback 精确/近重复轮换。测试 `test_output_integrity.py`、`tests/integration/test_media.py`、`tests/voice/test_tts_delivery.py`。
- **P0-06 照片数字人**：新增本地模型预检 `photo-models.mjs`；缺模型禁用自动检测入口；保存门禁要求 `matteEdge && mouthRig && matteScore>0`；`matte()` 四角透明 + 覆盖率/边界硬门禁；人工四点不可保存且旧 `manual-4pt` 不可恢复；contract 持久化 `detection`；`/ready` 报告本地模型文件 SHA256。
- **P0-07/P1-04 设备生命周期**：结束确认在任何网络 await 前同步 dispose 设备/会话/连接；麦克风初始化任一步失败回滚轨道/节点/AudioContext；`video.play()`/就绪等待带 3s 超时与取消；状态机区分 `off/requesting/ready/on/denied/no-device/unsupported/insecure-context/disconnected/reconnecting/stopping/error`；断线释放设备并把 `settings.camera` 写回 false；刷新不再静默自动开摄像头。
- **P0-08/P1-06 就绪与启动**：`/health` 仅存活；新增 `/ready`（实时重探 TTS、模型文件 SHA256、每项状态/原因/探测时间、transport 安全上下文）与 bootstrap 同源 features；启动器写 `preflight.json`（工作目录/HEAD/dirty/PID/端口/build/readiness），必要项未就绪默认非零退出；拒绝非回环明文 HTTP；显式环境变量优先于 CSV；默认端口被占用时不静默顺延；移除视觉运行时 CDN 回退。
- **P0-09 Places365**：本地模型包缺失时自动识别按钮禁用并说明缺少模型，只保留手动场景/当地时间建议，不再失败后假装识别成功。
- **P1/P2 顺手项**：云端 TTS 非正常退出统一 `streaming_cancel`（`tests/voice/test_tts_cancel.py`）；ASR 错误文案不再暗示只能文字；`#profile-letter` 重复 id 修复；答辩面板展示 readiness/build/reason；实验室 TTS 带 Bearer token 时禁止非回环明文 HTTP。

**仍未验证 / BLOCKED（不得当作通过）**：
- 真实 Chrome 设备验收（P0-07/P1-15）未重录：当前工作树 `vision/runtime/models` 不存在，`/ready` 诚实报告 `vision` 不可用，摄像头入口在真实 UI 被禁用；`tools/verify_camera_chrome.py` 已补严格 loopback、旧 track `ended` 断言、build 绑定与 `requirements-verify.txt`，需部署本地视觉模型后重跑真实设备。
- 真实实验室 TTS relay 当前探测返回 HTTP 502（2026-12-22），未能对 `B/01/13` 做实时试听复核；P0-02 的真实服务枚举证据记为 BLOCKED。
- 真实 provider 30 条对抗 × 三态 90 次服务级试验（短路/预审拦截/真实审核路径已拆分，非 90 次都调用生成+审核）、真人盲听/整轮韵律主观验收、跨浏览器与 30 分钟长稳未做。
- 自定义头像记录目前仅由客户端 IndexedDB 保存，服务端只校验白名单角色 `custom`，尚无可核验的“服务端自定义角色记录”；P1-05 的该子项未完全关闭。
- 本工作树未 commit/push，故所有结果尚未绑定新 commit SHA；需用户确认后再提交并生成冻结版本证据。

## 4. 主要新增/修改文件

| 文件 | 说明 |
|---|---|
| `web/avatar-preview/v4/live.mjs` | startVision 适配、同一页面时钟、契约校验/重试、bootstrap 重试、流式显示、播报 await、设备/摄像头同步、通知与事件区分、telemetry、上下文 |
| `web/avatar-preview/v4/app.js` | 用户/答辩模式、答辩面板、沉浸退出、设置联动、中央桌面交互、SceneManifest 调试图、时钟更新、摄像头设置回写 |
| `web/avatar-preview/v4/clock-weather.mjs` | 真实本地时钟 + Open-Meteo 天气 + 城市/定位 |
| `web/avatar-preview/v4/contract-check.mjs` | 契约加载纯校验 |
| `web/avatar-preview/v4/telemetry.mjs` | 事件环形缓冲、轮次时延、答辩快照 |
| `web/avatar-preview/v4/scene-manifest.js` | 14 场景统一空间清单与 `validateSceneLayout` |
| `web/avatar-preview/v4/photo-upload.mjs` / `photo-calibrate.mjs` | 上传向导、检测步骤、四点人工校正、校准 rig |
| `web/avatar-preview/v4/avatar-contract.mjs` / `avatar.mjs` / `avatar-store.mjs` | RigManifest v2、7 项质量、版本保存/恢复/删除、向导接入、残留清理 |
| `web/avatar-preview/v4/scene-life.mjs` | 桌面物件状态、便签、信封/回信、上下文环境状态、ducking |
| `web/avatar-preview/photo-fit.mjs` | 结构化检测、抠图评分、RigManifest 生成 |
| `web/avatar-preview/portrait-rig.mjs` / `human.mjs` / `sculpt.mjs` / `portraits.mjs` | 5 口型、3 眼睑、3D 清理/刷新、重置/重绘 |
| `app/transport.py` / `app/media.py` / `voice/*` / `conversation/*` / `contracts/*` | 17 s/19 s 时限、五音色、ASR 6 s 积压、超时文案、objectId/environment 上下文、契约字段 |
| `tests/web/*`、`tests/integration/*`、`tests/voice/*` | 新增/更新单元与集成测试 |

## 5. 证据与截屏

- `docs/evidence/soak-30rounds-20261221.json`
- `docs/evidence/tts-preview-voices-20261221.json`
- `docs/evidence/bootstrap-compare-20261221.json`
- `docs/evidence/user-mode-room-desk-20261221.jpg`
- `docs/evidence/defense-debug-room-20261221.jpg`
- 旧 PR66/67 截图仍位于仓库外的 `D:\Computer_Version\output\design-20261220\v4\screenshots-*`，未复制入库。
