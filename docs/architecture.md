# 系统架构与工程结构

> 依据：2026-12-19 `main` 当前代码与发布记录。
> 本文回答“系统怎样组成、一轮对话怎样流动、哪些能力真的接通、哪些只是设计/未接线”，比 README 更偏工程细节。创新点与策略见 [innovation.md](innovation.md)。

## 1. 定位与设计目标

**普绪喀的回信**是一个本地优先、单进程、浏览器端视觉的多模态心理辅助 / 陪伴演示系统：摄像头、语音/文字输入 → 弱线索状态 → 确定性安全路由与可选模型生成/审核 → 语音与数字人表达 → 经用户确认的记忆与有界摘要。

工程目标：

1. **本地 UI 降级可无凭据启动**：显式 `--profile local-ui --no-creds`（或 `--offline`）下内置安全短句、文字输入与浏览器视觉可独立运行，TTS/ASR/模型按 `/ready` 逐级降级；默认 `--profile full` 要求完整语音答辩必要项就绪，否则非零退出。
2. **外部依赖可替换**：对话 provider、语音 ASR/TTS、视觉分类器（ONNX 槽位）均以契约或适配层隔离。
3. **协议可校验**：事件以 `contracts/events.v1.json` 为唯一机读来源，离线回放与 CI 同时校验 Python/JS。
4. **隐私默认最小化**：原始摄像头画面在浏览器内处理，原始音视频/模型权重/凭据不入库。
5. **单机可复现**：Windows / macOS / Linux 共用 `start-psyche.py` 入口与 `devpack/` 安装自检。

非目标：不是生产级多租户服务、不是临床诊断/治疗系统、当前不迁移到全双工端到端语音或 LiveKit/Pipecat/Realtime。

## 2. 系统总览

```mermaid
flowchart LR
    subgraph Browser["浏览器（本机）"]
        UI["web/avatar-preview<br/>数字人页 / 协议预览"]
        VR["vision/runtime<br/>MediaPipe 478/52 + 弱线索事件"]
        MIC["web/audio<br/>麦克风 PCM 采集"]
        AV["数字人表演/场景/视觉面板"]
        UI --- VR
        UI --- MIC
        UI --- AV
    end

    subgraph Server["Python 进程（Flask + flask-sock）"]
        APP["app/__init__.py<br/>HTTP + 静态路由 + 身份 Cookie"]
        WS["app/transport.py<br/>/ws/session 会话/回合/取消"]
        CONV["conversation/<br/>策略/安全路由/生成审核/记忆/摘要"]
        MEDIA["app/media.py<br/>ASR/TTS 适配与降级"]
        DB[("SQLite<br/>instance/conversation.sqlite")]
        APP --- WS
        WS --- CONV
        WS --- MEDIA
        CONV --- DB
    end

    subgraph External["可选外部服务"]
        LLM["DashScope / qwen-plus + qwen-flash<br/>或测试 fixture"]
        LAB["实验室 IndexTTS-2.5 relay / SSH 隧道"]
        CLOUD["DashScope CosyVoice<br/>云端回退"]
        ASR["本机 FunASR 流式模型<br/>可选"]
    end

    Browser <-->|"WebSocket 契约事件（JSON / PCM base64）"| WS
    MEDIA --> ASR
    MEDIA --> LAB
    MEDIA --> CLOUD
    CONV --> LLM
    APP -->|"/contracts /vision /assets /web"| Browser
```

**边界要点**：

- 浏览器页面（`web/avatar-preview/`）持有摄像头轨道、麦克风和本地视觉反射；`vision/runtime/` 默认在 classic Web Worker 中运行 MediaPipe，失败时回退主线程。原始视频帧与 52 维关键点/特征不通过 WebSocket 上行；上行的是派生事件/过程量（`vision.event`）。
- `app/__init__.py` 负责 HTTP 路由、同源校验、匿名 Cookie 身份（`user_id`）、静态资源与 WebSocket 挂载；不是生产账号系统。
- `app/transport.py` 管理单个 WebSocket 会话的生命周期、话语聚合、回合状态机、并发槽位、音频队列与取消；不直接决定心理策略。
- `conversation/` 是确定性规则与可选 LLM 的组合层：安全路由、回复模式、生成/审核、记忆与摘要；所有安全分支在调用模型之前完成。
- `app/media.py` 统一 ASR/TTS provider 选择与退化；语音细节（IndexTTS 三音色、情绪、叠字、笑声、取消队列）在 `voice/lab.py`、`voice/tts.py`、`voice/asr/` 与 `tools/voice/lab_tts_server.py`。`voice/` 为唯一服务端语音包，`web/audio/` 为唯一浏览器音频模块。

## 3. 一轮对话的数据流

1. **页面初始化**：`preview.mjs` 以 `X-Page-ID` 调用 `GET /api/session/bootstrap`（匿名 Cookie 身份），获取 `session_id`、`ws_path`、`voice_style`、`voice`、`voices`、`features`；断线按指数退避重连。
2. **建立会话**：连接 `/ws/session`，发送 `session.ready`（`audio_output`，可选 `voice`）；服务端 `SessionRegistry.claim` 占用逻辑会话并发送欢迎回合（开场白不写入记忆）。
3. **输入**：
   - 文字：`input.text`（输入与语音单轮统一上限 8000 个 Unicode 码点，WebSocket 单帧上限 64 KiB，超限草稿保留。Enter 发送，Shift+Enter 换行。同 `input_id` 同文幂等重发，异文返回 `CONFLICT`）。
   - 语音：浏览器采集 16 kHz PCM 分帧为 `input.audio`；服务端 ASR 适配器输出临时/最终转写，`UtteranceBuffer` + `HoldPolicy` 合并为逻辑话轮（≤8000 字转写）。
4. **回合处理**：`service.respond` 先确定性路由与预审 fallback；仅 listen / practice / clarify 等可进入模型候选。候选依次经过结构检查、硬边界检查、轮次风格检查、独立审核（必须 `allow: true`）与最终门禁，最多一次纠正重写，失败用预审/恢复短句。
5. **输出**：逐句发送 `reply.text`；若 TTS 可用，按句流式发送 `reply.audio`（`pcm_s16le`，采样率 16000/22050/24000，句内固定），浏览器播放并回执 `reply.playback`（started/ended/shown）；仅实际展示或播完的助手句进入历史。
6. **视觉旁路**：`vision.event` 独立上行，按严格递增 `seq` 接收；服务端按采集时戳撤销过期/撤回前状态，保留有界观察窗口（24 条）供下一轮 `respond` 作为弱线索；低质/不可用/撤回时视觉状态清空，不取消对话回合。
7. **记忆与结束**：显式保存/模型草稿经 HTTP 确认/编辑/丢弃后落库；关闭会话、断线或删除会话时保存/删除会话摘要。取消（`turn.cancel`）后丢弃迟到的回复/音频/回合状态帧。

### 3.1 事件与契约

- 契约文件：`contracts/events.v1.json`（`version=1`，`vision_revision=2`）与 `contracts/examples.v1.json`（5 组回放样例：opening-interrupt、text-and-memory、visual-practice、tts-fallback、voice-switch）。
- 服务端事件：`transcript`、`turn.state`（ready/listening/waiting/preparing/speaking/interrupted/closing）、`reply.text`、`reply.audio`、`scene.set`、`memory.saved`、`memory.propose`、`session.error`；客户端事件：`session.ready`、`input.audio`、`input.text`、`vision.event`、`reply.playback`、`turn.cancel`。
- 视觉事件：`mouth_motion`、`head_turn`、`unavailable`、`model_result`、`affect_state`；v2 扩展字段只在 `vision_revision>=2` 发送，v1 字段保持兼容。
- 校验器：`tools/replay_contract.py` 为轻量自研校验器（非完整 JSON Schema 引擎），被 `app/transport.py` 的帧解析复用。

## 4. 模块边界

| 目录 | 职责 | 主要入口/边界 |
| --- | --- | --- |
| `app/` | Flask 应用、HTTP 路由、WebSocket 传输、会话/回合状态机、媒体适配、旧联调模板 | `create_app`、`serve`、`Media.from_environment` |
| `conversation/` | 确定性路由、政策/提示词、生成/审核 provider、长对话轮次层、SQLite 记忆、七字段摘要 | `service.respond/configure/health`、`policy.yml`、`prompts/`、`memory.py`、`summary.py` |
| `vision/` | 浏览器端视觉运行时、质量/基线/聚合/评估、训练与标注流程、测试与文档 | `runtime/index.js`、`worker.classic.js`（生成物）、`evaluation/`、`training/` |
| `voice/` | 语音域主模块：ASR 流式包、云端/实验室 TTS 客户端、实验室 TTS 服务端接口与联调台 | `voice/asr/`、`voice/tts.py`、`voice/lab.py`、`voice/live_server.py` |
| `web/` | 数字人 live/离线预览前端、播放器、设备接入、反射、场景与面板；浏览器音频采集/播放 | `avatar-preview/` ES 模块；`web/audio/` 采集/播放（原兼容层已合并） |
| `contracts/` | 唯一机读事件契约与回放样例 | `events.v1.json`、`examples.v1.json` |
| `tools/` | 启动逻辑、契约/长对话回放、SSH 隧道、语音工具与实验室 TTS 服务端、旧 live/preview 工具 | `run_local_demo.py`、`replay_contract.py`、`tools/voice/`、`tools/asr/feed_wav.py` |
| `devpack/` | 跨平台安装脚本、自检、忽略 env 文件读取、实验室语音配置模板 | `setup.ps1`、`setup.sh`、`check_env.py`、`envfile.py` |
| `assets/` | 数字人素材、场景光照与环境声、三音色成品音频 | `assets/avatar/`、`assets/scene/`、`assets/voice/final/` |
| `tests/` | Python 单元/集成/devpack/语音测试、Node web 测试、固定夹具 | `tests/conversation/`、`tests/integration/`、`tests/devpack/`、`tests/voice/`、`tests/web/` |
| `members/` | 成员说明、脱敏部署日志、证据与模板；视觉个人文档与调研 | `members/<name>/logs/`、`evidence/`、`members/wangjie/docs/` |
| `reports/` | 语音基线、长文本指标与探针报告 | `reports/voice/` |
| `docs/` | 设计、协议、部署、语音调参、心理学依据、发布记录与历史文档 | 索引见 [docs/README.md](README.md)；语音文档在 `docs/voice/` |
| `.github/` | PR 模板与 `contract` CI workflow | `workflows/contract.yml` |

**架构边界（2026-12-19 架构重构）**：原个人顶层目录已归并到领域目录——`wanghao/voice` → `voice/`，`wanghao/web/audio` → `web/audio/`，`wanghao/tools/*` → `tools/`，`wanghao/tests/voice` → `tests/voice/`，`wanghao/assets/voice/final` → `assets/voice/final/`，`wanghao/docs` → `docs/voice/`，`wangjie/` → `members/wangjie/`（工作记录 `members/wangjie/vision-worklog.md`）。当前模块化目录为 `app/`、`conversation/`、`vision/`、`voice/`、`web/`、`contracts/`、`tools/`、`devpack/`、`tests/`、`assets/`、`docs/`、`members/`、`reports/`；后续移动模块需同步更新导入、路由、测试与 CI。`docs/lab-tts-final-guide.md` 中若干常量字符串仍被 `tests/devpack/test_devpack.py` 断言保护。

## 5. 降级与容错矩阵

| 组件 | 主路径 | 失败/缺失时 | 关键配置 |
| --- | --- | --- | --- |
| 对话生成 | DashScope `qwen-plus`（审核默认 `qwen-flash`）或环境指定 provider | 无凭据/不可达/超时/审核拒绝/门禁失败 → 预审/恢复短句轮换，安全路由不受影响 | `CONVERSATION_*` / `LLM_*`；`start-psyche.py` 读 CSV 时覆盖为 qwen 配置 |
| 语音识别 ASR | 可选 FunASR 流式 Paraformer | `local-ui` 下未安装/预热失败/运行错误 → `ASR_UNAVAILABLE`，继续文字输入；默认 `--profile full` 未就绪非零退出 | `VOICE_ASR_BACKEND`（devpack 可选安装） |
| 语音合成 TTS | `PSYCHE_TTS_BACKEND=lab` 实验室 IndexTTS-2.5；`cloud` DashScope CosyVoice；`auto` 默认先 1.5 s 探活 lab，再试 cloud | 无可用后端或整轮音频失败/3 s 交付超时 → `TTS_UNAVAILABLE`，整轮字幕（已播保留） | `PSYCHE_TTS_BACKEND/URL/TOKEN/TRIM_SILENCE`；`PSYCHE_CREDS` |
| 视觉 | 浏览器内 MediaPipe Worker/主线程 | 无摄像头/权限拒绝/模型加载失败 → `unavailable`，文字/语音继续；低质/撤回撤销服务端弱线索 | 离线可运行 `python tools/setup_vision_runtime.py` 安装并校验本地 `vision/runtime/models/`；缺失时 `/ready` 报不可用并禁用摄像头入口，不静默回退 CDN |
| 冷启动/离线 | `start-psyche.py` / 平台启动器 / devpack | `--offline` 禁用外部生成/语音/视觉，保留内置短句、页面与记忆；`--no-creds` 保留环境变量 | `--check`、`--port`、`PSYCHE_PORT` |
| 记忆 | SQLite 原子写入；草稿确认/编辑/丢弃；删除/撤回接口 | 冲突/过期/撤回/跨用户 → 拒绝或 404；会话关闭删除摘要 | `PSYCHE_MEMORY_DB`、`PSYCHE_SECRET_KEY`、`instance/` |

### 5.1 依赖矩阵

| 文件 | 用途 | 是否运行主程序必需 |
| --- | --- | --- |
| `requirements-live.txt` | 本地页面 + WS + 云端客户端（Flask / flask-sock / simple-websocket / dashscope） | 是（devpack 安装这一份） |
| `requirements.txt` | CI 与测试基线（Flask、Flask-Sock、Pillow、pytest 及锁定传递依赖） | 运行测试/CI 需要 |
| `requirements-cv.txt` | 离线训练/旧 YOLO+ByteTrack 工具的重依赖（torch/ultralytics/OpenCV 等） | 否；浏览器端视觉不需要 |
| `requirements-asr.txt` | 可选 FunASR 依赖（需先装 `torch==2.14.1`，见 `devpack/setup.* -WithAsr`） | 否；不装仅 `local-ui` 用文字输入，`full` 非零退出 |
| `vision/training/v2/requirements.txt` | v2 训练/评估辅助依赖 | 否 |

> `devpack` 默认只装 `requirements-live.txt`，用于直接运行页面与实验室/云端语音；要运行完整 pytest，请另装 `requirements.txt`（或使用已有开发环境）。

## 6. 运行模式与配置

- **统一入口**：`start-psyche.py` 先读取可选的被忽略文件 `devpack/lab-tts.env`（只接受 `PSYCHE_TTS_*`，不覆盖已有环境、不打印值），再交给 `tools/run_local_demo.py`。
- **启动档位与参数**：`--profile full`（默认，完整语音答辩，必要项/TTS/ASR/provider/模型哈希未就绪即非零退出）或 `--profile local-ui`（本地 UI 降级演示，允许缺失外部能力）；`--check`、`--no-open`、`--port`、`--host`、`--no-creds`、`--creds PATH`、`--offline`、`--preflight PATH`（默认 `~/.psyche/preflight.json`）。默认端口 8421，被占用时报错退出（不会自动顺延）。`--host` 仅接受回环地址（含 `::1` 时端口检查使用 AF_INET6 且 URL 自动加方括号），拒绝 `0.0.0.0` 明文 HTTP；跨设备请使用 `python -m app --host ... --cert ... --key ...`（TLS ≥ 1.2）或 HTTPS 反向代理。
- **实验室 TTS 外部依赖**：relay 主机 `10.156.0.14:5041` 需使用 HTTPS relay，或本机 SSH 隧道 `127.0.0.1:18440 / 8430`（loopback HTTP 允许带 token）；带 token 的非回环明文 HTTP 被 `voice/lab.py` 拒绝。token 只从环境变量/忽略文件读取，不能写入文档或日志。完整步骤见 [lab-tts-final-guide.md](lab-tts-final-guide.md)。
- **本地数据**：SQLite 默认 `instance/conversation.sqlite`；会话密钥 `PSYCHE_SECRET_KEY` 或 `instance/session.key`；`PSYCHE_MEMORY_DB`、`PSYCHE_AVATAR_ROOT` 可覆盖。`.gitignore` 已覆盖 `instance/`、`.venv`、`devpack/lab-tts.env`、`recordings/`、`models/`、`vision-recording-*.jsonl` 与常见视频格式（`.mp4/.mov/.webm`）；任意命名的个人音视频/截图不会自动忽略，请保存在仓库外并在提交前检查 `git status`。

## 7. 测试与 CI 地图

| 层 | 命令（仓库根目录） | 覆盖 |
| --- | --- | --- |
| 契约回放 | `python tools/replay_contract.py` | 5 组契约样例；帧结构与取消后迟到丢弃 |
| Python 全量 | `python -X utf8 -m pytest -q`（先装 `requirements.txt`） | 对话/安全/记忆/摘要/长对话/传输/媒体/devpack/视觉 Python 适配 |
| 长对话回放 | `python tools/replay_long_dialogue.py` | T5/T6/T7 固定夹具 |
| Worker 一致性 | `node vision/tools/build_worker.mjs --check` | `worker.classic.js` 与共享源同步 |
| Node 全量 | `node --test vision/tests/*.test.mjs tests/*.test.mjs tests/web/*.test.mjs`（bash/Git Bash 展开通配符；PowerShell 请用 bash/WSL 或显式文件列表） | 视觉运行时/聚合/评估、浏览器模块、文档卫生 |
| 开发包自检 | `python devpack/check_env.py --profile local-ui\|full [--probe-tts]` | 档位与启动器对齐；full 校验依赖/ASR/provider/TTS/模型哈希，local-ui 只要求页面基础（不打印令牌） |
| 离线启动冒烟 | `python start-psyche.py --offline --no-open --port <port>` | `/health` 与页面/bootstrap 可用 |

> `devpack` 默认只安装 `requirements-live.txt`；要运行完整 pytest，请另装 `requirements.txt`。

CI（`.github/workflows/contract.yml`）：`contract` job 在 Ubuntu 24.04 + Python 3.11 安装 `requirements.txt`，执行 `pip check`、契约回放与 pytest；`vision-node` job 在 Ubuntu 24.04 + Node 24 执行 Worker `--check` 与 Node 测试。2026-12-19 发布记录（`dfc3246`）显示本地 Windows 复验 pytest 1524 passed / 1 skipped、Node 371 passed、契约 5/5、worker 检查 3280 行；随后的架构重构只归并路径与导入/文档引用，不改业务逻辑，结果以实际运行的 PR/CI 为准。

## 8. 当前明确未接线或仅为设计的能力

为避免把设计当现状，集中记录：

- **视觉**：默认 8 类 `blendshape-au-v1` 是规则占位，真实 ONNX 权重未交付；12 s 聚合 `onVisionState` 未接 WebSocket/对话（契约通道已关闭）；视线代理在真实样本不可用；光流法（LK + 头部运动补偿）仅有算法章节 `vision/docs/lk-optical-flow-chapter.md`、离线工具（`lk_extract.py`/`lk_eval.py`/`lk_fuse.mjs`/`lk_replay.mjs`/`dtw.mjs`）与 `extras.lk`/`fuseClipLK` 可选接口，运行时 `lk.js`/`startVision({lk:true})` 未交付；多脸/旁观者未实现。
- **心理学**：`techniques.yml`、`select_technique()`、`technique_id`、忠实度技术审核、`techniques_reviewed`、完整心理情绪档案/机构导出、30 轮抽检/5–7 人研究未合入/未完成（PR #39 已关闭）。
- **安全/记忆钩子**：`app/transport.py` 尚未提供 `active_safety_route` / `safety_answer_open`（生产 WS 的多轮安全澄清/撤回更依赖旧历史路径）；`priority_safety_*`、`early_safety_notice`、`archive_enabled`（周存档）、`decision_trace_sink`（持久决策链）、`voice_delivery`（语音韵律弱线索）目前只在库/测试中存在或未由 Flask 设置。
- **危机话术核准**：`conversation/policy.yml` 的 `safety.approval` 为占位，`service.health()['crisis_text_approved']` 为 `false`；现场启用前必须完成团队核准。
- **平台/性能**：macOS 实机、真实摄像头多设备、ASR 真机、TTS 首包 P95 ≤ 1.0 s、多用户并发/压力/长期留存均未验证。

## 9. 工程约定

- 分支从最新 `origin/main` 切出；一个 PR 只做一件事；不直接 push `main`。提交前按 [CONTRIBUTING](../CONTRIBUTING.md) 填写依据与出处、Agent 参与范围、本地真实操作日志（仅文档改动做链接/渲染检查）。
- 新增/修改事件字段先改 `contracts/events.v1.json` 与 `contracts/examples.v1.json`，再跑 `python tools/replay_contract.py` 与相关测试。
- 修改 `vision/runtime/` 共享源后必须重跑 `node vision/tools/build_worker.mjs` 并提交生成物；CI `--check` 会拦截漂移。
- 不在仓库中写入密钥、真实凭据 CSV、真实个人音视频、模型权重或 `.venv`；文档不得包含 C0 控制字符（由 `vision/tests/docs-hygiene.test.mjs` 检查）。
- 新增事实性说明请注明来源文件/测试/命令与口径（合成/真实/代理），不在 README 中保留无来源的百分比或“已临床验证”表述。
