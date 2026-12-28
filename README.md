# 普绪喀的回信（Psyche's Reply）

> 一个“看人—理解—回应—记住”的本地优先多模态心理辅助 / 陪伴系统
> A Project Designed for the Computer Vision Course · Grade 2026 Group No.1 · Yunnan Normal University

[![contract CI](https://github.com/XiaoBaner/Computer_Version/actions/workflows/contract.yml/badge.svg?branch=main)](https://github.com/XiaoBaner/Computer_Version/actions/workflows/contract.yml)
[当前版本与验证记录](docs/release-2026-12-19.md) · [系统架构](docs/architecture.md) · [创新点与策略](docs/innovation.md) · [部署指南](docs/lab-tts-final-guide.md) · [文档索引](docs/README.md)

> **边界声明**：本项目是课程项目与心理辅助 / 陪伴原型，**不是**诊断工具、不测谎、不读心、不替代专业咨询，也不承诺疗效。视觉与语音只作为弱线索用于节奏和表达微调，不单独对用户下结论。原始摄像头画面在本机浏览器内处理，真实个人音视频、密钥与模型权重不入库。

---

## 30 秒了解

系统用摄像头、语音和文字观察当下可观察的行为线索，用**确定性的安全路由 + 可选的生成/审核**回应，用数字人和语音表达，并用**经用户确认的记忆与有界会话摘要**保持连续：

```text
摄像头 / 麦克风 / 文字
        ↓
浏览器端视觉弱线索 + 语音/文字
        ↓
安全路由（规则优先）→ 可选生成 → 独立审核 → 硬门禁 → 预审/恢复短句兜底
        ↓
逐句字幕 + TTS（实验室 IndexTTS-2.5 / 云端回退 / 仅字幕） + 数字人口型/表情/场景
        ↓
用户回应 → 同意记忆（草稿确认/撤回/删除） + 七字段会话摘要 → 下一轮
```

**工程状态速览**（详见 [docs/innovation.md](docs/innovation.md) 的状态总表）：

| 方向 | 当前 main 的真实状态 |
| --- | --- |
| 视觉运行时/契约/回放 | 已实现并有测试：浏览器内 MediaPipe 478 点 / 52 blendshapes、质量/撤回生命周期、个体校准、动作直算效价/唤醒、Worker 生成物 CI 校验、契约回放与评估工具 |
| 视觉训练与交付边界 | 当前 8 类 `blendshape-au-v1` 是规则占位；真实 ONNX 权重、12 类训练数据、视线准确率、光流法运行时采集、12 s 聚合进对话均**未交付/未接线**（光流法已有算法章节、离线 DTW/评估工具与 `extras.lk`/`fuseClipLK` 接口，但无运行时生产者） |
| 对话安全与长对话 | 已实现并有测试：16 条确定性路由、固定安全文本、风险语言解析、生成/审核分离、硬出口门禁、brief/extended、轮次聚合、同意记忆、七字段摘要、弱线索 pacing |
| 心理技术库与完整档案 | **设计已定，未合入 main**：证据分级技术库、选择器、忠实度审核、`techniques_reviewed`、完整心理情绪档案/机构导出；危机话术团队核准仍为占位（`crisis_text_approved=false`） |
| 部署 | Windows / macOS / Linux 共用启动入口与 `devpack/`；Windows 已实测，macOS 仅脚本/文档检查未实机；TTS 首包约 1.6–2.3 s，不宣称 P95 ≤ 1.0 s |

---

## 核心创新点

### 1. 视觉方法创新点

视觉线不是“调用一个表情分类器”，而是把**不确定性、时序、个体差异与撤回语义**作为方法核心：

- **浏览器内可解释弱线索（已实现）**：MediaPipe FaceLandmarker 提供 478 关键点 / 52 blendshapes；共享纯 JS 流水线输出几何/动作信号、动作事件和过程量。默认在 classic Web Worker 中运行，失败回退主线程；原始画面不出浏览器，只上行派生事件/过程量。
- **质量、不可用与撤回是一等事件（已实现）**：`good / low / unavailable` 质量分级；进行中的动作/表情事件在低质或撤回时以 `end + quality_lost` 显式收尾并补发 `unavailable`；事件有防抖、过期丢弃、质量心跳；服务端按采集时戳撤销旧观察，不留下悬挂 `start`，视觉永不直接取消对话回合。
- **个体化校准与漂移重校准（部分/边界）**：加载期默认 1.5 s 取 52 维中位数建立个人基线，另估计 yaw 基线；20 s 滚动 p20 静息参考与自适应嘴部阈值；连续 5 帧检测亮度/yaw/人脸占比漂移时自动重校准。真实 10 分钟静息归零 P95 约 10.4 s（目标 1.5 s）仍为 OPEN。
- **动作直算效价/唤醒与冲突感知（已实现 + 规则占位边界）**：`blendshape-au-v2` 从 FACS 启发的动作单元权重直接算 `valence / arousal / confidence / evidence / conflict`，不从 8 类标签反推，避免循环论证；正负证据冲突时降低置信度。当前 8 类 `blendshape-au-v1` 明确是规则占位，ONNX 异步槽位已备但真实权重未交付。
- **双速率过程量与有界聚合**：约 12 Hz 过程状态、4 Hz `model_result`（EMA 平滑/仅变化/心跳）、1 Hz 的 2 s / 12 s / 60 s 环形窗口聚合；摘要白名单化、不含原始帧或控制字段。**12 s 聚合目前是客户端能力，未进入 WebSocket 契约或对话层**。
- **契约—Worker—回放评估闭环（已实现，证据边界明确）**：`contracts/events.v1.json`（`vision_revision=2`）是唯一机读协议；`worker.classic.js` 由源码生成并由 CI `--check` 防漂移；`replay_metrics` 检查起止延迟、翻转、静息归零与 stop 后输出，`replay_vision` 额外检查必需事件、确定性指纹与两次运行一致性；评估显式区分合成/代理/真实口径，不把代理指标写成准确率。短回放夹具四项通过，但合成/真实 10 分钟样例的静息归零仍未达标（4731 ms / 10396 ms，目标 1500 ms）；视线代理在真实样本不可用，24 段双人标注尚未采集。
- **光流法：LK 稀疏光流 + 头部运动补偿 + RANSAC 局部残差（算法设计 + 离线工具；运行时未交付）**：为区分“整体头动/相机运动”和“嘴角/面颊的真实局部形变”，仓库保留完整算法章节 `vision/docs/lk-optical-flow-chapter.md`：160×120 灰度 → 金字塔 LK（3 层、7×7 窗、每层 10 次迭代、前后向误差 0.6 px 剔除）→ 5 个稳定参考点最小二乘相似变换 + RANSAC（1.5 px、80 次）扣除整体运动 → 左右嘴角/面颊分区竖直残差按眼距归一化、区域中位数 → 可选时序协同 `extras.lk`；DTW（Sakoe–Chiba 带宽）只用于离线曲线对齐。主线已入库离线工具（`vision/tools/lk_extract.py`、`lk_eval.py`、`lk_fuse.mjs`、`lk_replay.mjs`、`dtw.mjs`、`requirements-lk.txt`）与 `fuseClipLK`/时序接口测试；**运行时 `vision/runtime/emotion/lk.js`、`startVision({ lk: true })`、demo 开关与 A0–A3 真机对照未随主线交付**（仅实验分支 `exp/lk-runtime`，未核验、不计入产品能力）。

> 详版含文件/测试路径与证据边界：[docs/innovation.md](docs/innovation.md)、[vision/docs/validation-protocol.md](vision/docs/validation-protocol.md)、[docs/expression-valence-design.md](docs/expression-valence-design.md)。

### 2. 与心理学结合的创新点

心理学在本项目里不是“回复里加几句安慰”，而是被工程化为**安全边界、交互约束、弱线索优先级与记忆规则**；同时保留一套证据分级的技术设计蓝图，但明确区分“已实现”与“设计”：

- **安全优先的确定性路由与固定政策文本（已实现，待团队核准）**：16 条服务端路由；安全/医疗/用药/诊断等分支不经过生成模型、不读记忆，直接使用 `conversation/policy.yml` 版本化固定文本。中文风险解析覆盖第一/第三人称、引用/假设、撤回/更正/否认、过去/当前伤情、过量用药与无标点 ASR 转写。**注意**：`safety.approval` 仍是占位（“待团队核准（现场启用前必须替换）”），`crisis_text_approved=false`，现场启用前必须完成核准。
- **生成—审核—出口三道闸（已实现）**：只有倾听/练习/澄清等路由才调用可选模型；生成与审核是独立 provider 请求，审核必须明确 `allow: true`，缺失或失败即拒绝；至多一次纠正重写，否则回退预审/恢复短句；确定性出口门禁阻断诊断、用药/剂量、自伤/伤人引导、虚构记忆/已保存、视觉推断、以语音/口吃推断人格或危险等输出。规则/正则存在漏检误判，不是临床安全认证。
- **受咨询微技能启发的交互约束（已实现，非技术库）**：默认 `brief` 1–3 句 / ≤180 字 / 最多 1 问；`extended` 仅在明确总结/方法/练习请求或 ≥260 字长独白时启用（6–12 句 / 300–600 字）；尊重“别问 / 只想有人听 / 别给建议”，不重复上一问，纠正优先，不直接照搬用户第一人称句式。它们不是按 `technique_id` 追踪的技术库或忠实度评分。
- **弱线索与自述优先（已实现，窄口）**：对话只接受 `quality=good`、时龄 ≤1.5 s、`source=blendshape-au-v2`、`confidence` 0.4–1 的 `affect_state`；仅 listen/practice/clarify 且无用户自述/明确语速/已保存偏好时，arousal ≥0.65 才可提示 `unhurried` 并把 TTS 语速因子降到 0.85。视觉分数不进回复或记忆；用户当前原话、自述、纠正、偏好永远优先。语音韵律弱线索（F0/能量）当前仅服务层钩子，未接线。
- **同意—来源—可删除的记忆与有界摘要（已实现）**：记忆仅允许 `preference` / `follow_up`；直接保存需匹配授权原文，模型只能提草稿，用户可确认/编辑/丢弃；支持版本冲突、撤回迟到写入、删除、过期、幂等键与跨用户 404 隔离。七字段摘要（people/events/goals/promises/taboos/affect_trend/last_stop）带 `turn_ids + ts` 来源，硬拒绝含创伤/诊断/用药/视觉推断的整轮，按会话存储并在关闭会话时删除；它是确定性抽取，不是模型摘要或跨会话心理档案。
- **长对话轮次层（已实现，阈值为项目假设）**：HoldPolicy 按连续发声时长等待 900/1600/2200 ms（600–3000 ms 夹取；继续发言 +600、提问 −400、明确说完 0）；UtteranceBuffer 聚合 ASR 片段（上限 300 s）并用真实发声时间；transport 驱动 `ready/listening/waiting/preparing/speaking/interrupted/closing` 七态。目标是让用户说完、不抢话，而不是让助手说更长。
- **循证分级与心理学技术蓝图（设计已定，未合入 main）**：[docs/话术循证依据-2026-12-07.md](docs/话术循证依据-2026-12-07.md) 把技术分为 `strong / moderate / emerging / limited`，区分“构念/整套疗法证据”与“这句具体中文话术的证据”，给出 10 个技术家族、默认 5 条低风险技术卡（`reflective_listening / open_question / affirmation / validation / autonomy_support`）、降级规则与已拒绝引用记录。但 `techniques.yml`、`select_technique()`、`technique_id`、忠实度运行时审核、`techniques_reviewed`、完整心理情绪档案均**未合入 main**（PR #39 已关闭）。组内复核不等于临床资质，默认话术无 RCT，不能宣称“循证疗法”或临床有效。
- **语音表达中的心理约束（已实现，参数未临床验证）**：实验室 IndexTTS-2.5 三音色（小红 `B` / 小卡 `01` / 小优 `13`）、8 维情感与逐句情绪；自动档只用 calm/happy/surprised，重情绪仅显式调用；线索匹配跳过引号转述、被否定表达、他人主体；字面笑声走 `happy_s11.wav`，叠字自动切确定性 beam，语速换算与 LoRA 时长补偿统一。参数是工程启发式，未做心理/临床验证，首包延迟限制见下。

> 详版与技术库状态：[docs/innovation.md](docs/innovation.md)、[conversation/README.md](conversation/README.md)、[docs/long-dialogue-strategy-2026-12-09.md](docs/long-dialogue-strategy-2026-12-09.md)。

### 3. 创新策略

一句话：**以弱线索与安全边界为前提，以契约与证据为骨架，以本地可部署、可回放、可降级的闭环为目标；不追逐新模型叙事，也不把设计写成临床结论。**

| 策略 | 定义 | main 工程抓手 | 边界 |
| --- | --- | --- | --- |
| **① 弱线索视觉与模态优先级** | 视觉/语音只调节奏与表达，不决定技术、话轮或用户事实；自述/纠正/偏好优先 | `conversation/strategy.py`、`service.py`、`app/transport.py`、输出门禁、视觉质量/撤回生命周期 | 映射未实证；阈值启发式；12 s 聚合未接对话 |
| **② 安全与伦理先行：确定性路由 + 生成—审核—出口三道闸** | 规则先分诊，高风险固定文本不过模型；模型只产候选；失败回退安全短句而非沉默或编造 | `conversation/policy.yml`、`service.py` 16 路由/门禁、`provider.py` 独立审核、`prompts/` | 规则可能漏检/误判；非临床认证；危机核准占位 |
| **③ 证据分级、双证据线与人类复核（兼克制口径）** | 证据分层、构念与具体话术分开、目标与实测分开；反杜撰、反过度宣称 | 话术循证文档、项目总览、`CONTRIBUTING.md`、PR 模板、成员日志/证据规范 | 技术库/选择器/忠实度/签核未落地；组内复核≠临床资质 |
| **④ 长对话优先：节奏、同意记忆与有界摘要** | 先保证用户说完、不抢话、被接住；brief 默认、extended 显式；记忆有同意、摘要可追溯且有界 | `turn_taking.py`、`service.py`、`memory.py`、`summary.py`、`app/transport.py` 七态 | 阈值为项目假设；摘要确定性且按会话删除；archive/档案未接线 |
| **⑤ 契约化事件、确定性回放与证据审计** | 协议先行、生成物不漂移、回放可复现、代理指标显式标注、数字带来源 | `contracts/events.v1.json`、`replay_contract.py`、`replay_long_dialogue.py`、`build_worker.mjs --check`、CI 双 job | 工具链正确≠真人准确率；缺并发/压力/长期留存测试 |
| **⑥ 本地优先、隐私最小化与模块化降级** | 能本地就本地；外部依赖失效时仍给出安全可理解结果；原始数据与密钥最小化 | 浏览器内视觉、运行时读凭据/忽略文件、`app/media.py` lab/cloud/auto/仅字幕、ASR 可选、`--offline`、`devpack/` | 本地优先≠默认完全离线；云端回退调校不同；单进程匿名 Cookie 仅本地演示认证 |

**明确不做什么**：不追求新神经网络结构/自研大模型叙事（MediaPipe / ONNX、IndexTTS-2.5 与既有 LoRA、Qwen / DashScope 均为现成或既有资产）；不把视觉/语音包装成读心、测谎、诊断；不声称临床疗效或“零漏检”；不为了全双工迁移 LiveKit / Pipecat / Realtime；不做依赖设计、焦虑制造或阻止退出。

**评估规划**：确定性工程回放与脚本化记忆探针已有测试；小样本人工安全裁定、5–7 人可用性/适当性研究尚未开展（见 [docs/innovation.md](docs/innovation.md) §3.2）。

---

## 系统架构与工程结构

```mermaid
flowchart LR
    subgraph B["浏览器（本机）"]
      UI["web/avatar-preview<br/>数字人 / 场景 / 面板"]
      VR["vision/runtime<br/>MediaPipe 478/52 弱线索"]
      MIC["web/audio<br/>麦克风 PCM"]
    end
    subgraph S["Python 进程（Flask + flask-sock）"]
      APP["app/__init__.py<br/>HTTP + 静态 + Cookie"]
      WS["app/transport.py<br/>/ws/session 回合状态机"]
      C["conversation/<br/>安全路由 / 生成审核 / 记忆 / 摘要"]
      M["app/media.py<br/>ASR/TTS 适配与降级"]
      DB[("SQLite")]
    end
    X["可选外部：qwen-plus/qwen-flash · 实验室 IndexTTS · CosyVoice · FunASR"]
    UI --- VR
    UI --- MIC
    B <-->|"契约事件 JSON / PCM base64"| WS
    APP --- WS
    WS --- C
    WS --- M
    C --- DB
    C --> X
    M --> X
    APP -->|"静态资源 / 契约 / 模型"| B
```

| 目录 | 职责 |
| --- | --- |
| `app/` | Flask 应用、HTTP 路由、WebSocket 传输、会话/回合状态机、媒体适配、旧文字联调页 |
| `conversation/` | 确定性路由、政策/提示词、生成/审核 provider、轮次层、SQLite 记忆、七字段摘要 |
| `vision/` | 浏览器端视觉运行时（信号/事件/校准/聚合/Worker）、评估与回放工具、训练 v1/v2、测试与文档 |
| `voice/` | 语音域主模块：ASR、云端/实验室 TTS 客户端、实验室 TTS 服务端接口与联调台（路径已从 `wanghao/` 归并） |
| `web/` | `/user` 用户对话页与 `/demo` 答辩演示页、3D 捏脸/写实预设/照片与 Live2D 形象、数字人播放器、反射/场景/面板；`web/audio/` 为浏览器采集与播放 |
| `contracts/` | 唯一机读事件契约 `events.v1.json` 与 5 组回放样例 |
| `tools/` | 启动逻辑、契约/长对话回放、实验室 SSH 隧道、语音工具与 TTS 服务端（`tools/voice/`、`tools/asr/`）、旧 live/preview 工具、浏览器核验 |
| `devpack/` | 跨平台安装脚本、自检、忽略 env 文件读取、实验室语音配置模板 |
| `assets/` | 数字人分层素材、场景光照与环境声、三音色成品音频（`assets/voice/final/`） |
| `tests/` | Python 单元/集成/devpack/语音测试（`tests/voice/`）、Node web 测试、T6/T7/T5 夹具 |
| `members/` · `reports/` · `docs/` | 成员脱敏日志/证据与模板（含视觉个人文档 `members/wangjie/`）、语音基线报告、设计与发布文档（索引见 [docs/README.md](docs/README.md)） |

完整边界、事件流、降级矩阵、依赖矩阵、测试/CI 地图与“未接线清单”见 [docs/architecture.md](docs/architecture.md)。2026-12-19 架构重构已把原 `wanghao/`、`wangjie/` 个人顶层目录归并到 `voice/`、`web/audio/`、`tools/`、`tests/voice/`、`assets/voice/final/`、`docs/voice/` 与 `members/wangjie/`；核心模块目录保持边界清晰。

---

## 快速开始

**环境要求**：Python 3.11+、现代浏览器（Chrome / Edge / Safari）；测试/Worker 校验使用 Node 24（公开官方安装包并校验 SHA-256），Git、OpenSSH 客户端。Windows 10/11、macOS 13+、Linux 均可使用同一启动入口。

### 1. 推荐：使用本地开发包

```powershell
# Windows PowerShell（仓库根目录）
powershell -ExecutionPolicy Bypass -File .\devpack\setup.ps1
# 需要本地麦克风 ASR 时（体积较大）：
powershell -ExecutionPolicy Bypass -File .\devpack\setup.ps1 -WithAsr
```

```bash
# macOS / Linux
chmod +x devpack/setup.sh
./devpack/setup.sh
# 需要本地麦克风 ASR 时：
./devpack/setup.sh --with-asr
```

脚本会查找 Python 3.11+、创建 `.venv`、安装 `requirements-live.txt` 并运行 `devpack/check_env.py`（默认 `local-ui` 档）自检；完整语音答辩请再运行 `python devpack/check_env.py --profile full`；自检与启动器共用归一的后端/凭据解析，不打印或保存任何令牌/凭据值（会按启动器规则检查 `devpack/lab-tts.env` 与本地凭据 CSV 是否存在且有效，只报告键名、状态与是否已设置）。详见 [devpack/README.md](devpack/README.md)。

首次使用「设置 → 照片生成」前，运行 `python tools/setup_photo_fit.py`（离线可用 `--cache 目录`）把本地 MediaPipe 人脸与人像模型安装到被忽略的 `web/avatar-preview/forge/models/`（约 19.5 MB）；来源、版本、SHA-256 与许可见 [docs/avatar-looks.md](docs/avatar-looks.md)「本地照片模型依赖」。首次使用实时摄像头/本地视觉前，运行 `python tools/setup_vision_runtime.py`（`--check` 只校验）把同一公开版本 MediaPipe 运行时与 Face Landmarker 安装到被忽略的 `vision/runtime/models/`；两个脚本都只从公开固定 URL 下载并逐一校验 SHA-256，缺失模型时页面按 `/ready` 禁用对应入口而不是回退 CDN。

**全新克隆与公开校验流程**：`git clone` 后在全新 Python 3.11 环境执行 `pip install -r requirements.txt && pip check`；Node 24 请从 <https://nodejs.org/dist/> 下载官方 Windows/macOS/Linux 包并用同目录 `SHASUMS256.txt` 校验（CI 用 `actions/setup-node@v4` + `node-version: 24`）。无任何本机缓存模型时 `pytest -q` 与 `node --test vision/tests/*.test.mjs tests/*.test.mjs tests/web/*.test.mjs` 仍应全绿；证据采集前再按需运行 `setup_photo_fit.py` / `setup_vision_runtime.py` 并执行 `--check`（7/7、8/8 哈希匹配）。

### 2. 配置实验室语音（可选，推荐）

按 [实验室语音与本地部署最终指南](docs/lab-tts-final-guide.md) 复制 `devpack/lab-tts.env.example` 为被 `.gitignore` 忽略的 `devpack/lab-tts.env`，填写 relay 地址与令牌（或设置环境变量）：

```powershell
Copy-Item .\devpack\lab-tts.env.example .\devpack\lab-tts.env
.\.venv\Scripts\python.exe devpack\check_env.py --profile full --probe-tts
```

```bash
cp devpack/lab-tts.env.example devpack/lab-tts.env
.venv/bin/python devpack/check_env.py --profile full --probe-tts
```

- 实验室 relay 主机 `10.156.0.14:5041`：带令牌时只允许 HTTPS relay 或本机 SSH 隧道（明文 HTTP 仅回环允许）；推荐隧道 `python tools/lab_tts_tunnel.py --host 10.103.108.118 --user wh --port 18440 --remote-port 8440`，应用指向 `http://127.0.0.1:18440`。
- 没有实验室网络/令牌时：可配置 `PSYCHE_TTS_BACKEND=cloud` 走 DashScope CosyVoice（需要凭据 CSV 或环境变量），或显式使用 `--profile local-ui --no-creds`（或 `--offline`）仅本地页面/文字/视觉 + 内置安全短句；默认 `--profile full` 必要项未就绪会非零退出。
- **任何 token、API Key、凭据 CSV 都不得写入仓库、日志或截图**；真实个人音视频/模型权重也不入库。

### 3. 启动

- Windows：双击 `start-psyche.cmd`，或 PowerShell 执行 `.\start-psyche.cmd`；
- macOS：双击 `start-psyche.command`，或 `./start-psyche.command`；
- Linux：`./start-psyche.sh`；
- 任意系统：`python start-psyche.py --profile full`（完整语音答辩，必要项未就绪会非零退出；只本地看页面/文字/摄像头用 `--profile local-ui`）。

默认打开 [用户对话页](http://127.0.0.1:8421/user)，[答辩演示页](http://127.0.0.1:8421/demo) 可查看开发参数和验收面板；端口被占用时拒绝启动（先停掉旧服务，或用 `--port` / `PSYCHE_PORT` 显式指定另一个空闲端口；不会静默顺延到其他端口）。完整说明见 [一键启动与部署](docs/one-click-start.md)。

| 参数 | 作用 |
| --- | --- |
| `--profile full` / `--profile local-ui` | 完整语音答辩（默认，未就绪即失败）/ 本地 UI 降级演示 |
| `--offline` | 本地 UI 降级且不读取凭据、不加载外部生成/语音/视觉，保留页面、内置短句、记忆 UI |
| `--no-creds` | 跳过凭据 CSV，保留当前环境变量；默认 full 仍要求必要项就绪，本地 UI 配 `--profile local-ui --no-creds` |
| `--creds PATH` | 指定 DashScope 凭据 CSV（显式指定优先于环境变量） |
| `--check` / `--no-open` / `--port N` / `--host H` | 依赖检查 / 不自动开浏览器 / 指定端口 / 回环监听地址（`0.0.0.0` 被拒绝；跨设备请用 `python -m app --host ... --cert ... --key ...`） |

### 4. 依赖矩阵

| 文件 | 用途 |
| --- | --- |
| `requirements-live.txt` | 运行页面/WS/云端客户端（Flask、flask-sock、simple-websocket、dashscope）；devpack 默认安装 |
| `requirements.txt` | CI 与测试基线（Flask、Flask-Sock、Pillow、pytest 等锁定依赖）；运行完整 pytest 时安装 |
| `requirements-cv.txt` | 离线训练/旧 YOLO+ByteTrack 工具的重依赖（torch/ultralytics/OpenCV 等）；浏览器端视觉不需要 |
| `requirements-asr.txt` | 可选 FunASR 本地流式 ASR（需先装 `torch==2.14.1`，见 `devpack/setup.* -WithAsr`） |

更多启动细节见 [docs/one-click-start.md](docs/one-click-start.md) 与 [docs/lab-tts-final-guide.md](docs/lab-tts-final-guide.md)。

---

## 验证与质量

在仓库根目录执行（运行 pytest 前先安装 `requirements.txt`；devpack 默认只安装 `requirements-live.txt`）：

```bash
python tools/replay_contract.py                  # 契约回放（5 组样例）
python -X utf8 -m pytest -q                      # Python 单元/集成/devpack 测试（Windows 建议 -X utf8）
python tools/replay_long_dialogue.py             # 长对话 T5/T6/T7 固定夹具回放
node vision/tools/build_worker.mjs --check       # Worker 生成物与源文件一致性
# 以下通配符由 bash/Git Bash 展开；PowerShell 请用 Git Bash/WSL 或显式列出文件（CI 在 bash 中运行）
node --test vision/tests/*.test.mjs tests/*.test.mjs tests/web/*.test.mjs
python devpack/check_env.py --profile full --probe-tts  # 完整答辩前置检查 + TTS /health（不打印令牌）
```

CI（[.github/workflows/contract.yml](.github/workflows/contract.yml)）包含两个 job：`contract`（Ubuntu 24.04 + Python 3.11：`pip check`、契约回放、pytest）与 `vision-node`（Node 24：Worker `--check`、视觉/前端/文档卫生测试）。

**2026-12-19 发布记录快照**（`main` `dfc3246`，详见 [docs/release-2026-12-19.md](docs/release-2026-12-19.md) §4）：pytest 1524 passed / 1 skipped；Node 371 passed / 0 failed；契约回放 5/5；`build_worker.mjs --check` 通过（3280 行）；Windows 11 x64 实机验证 `devpack` 自检、启动与 HTTP/WS 联调通过。macOS 实机、真实摄像头多设备、ASR 真机、TTS 听测与 P95 ≤ 1.0 s 未验证；本次工程化重构为文档/元数据改动，不改运行时代码，最新结果以实际运行的 PR/CI 为准。

---

## 安全、隐私与边界

- **原始数据**：视频帧只在浏览器内推理，不上传；WS 只传派生视觉事件/过程量；本地导出的视觉录制 JSONL（无视频但含 52 维特征）与真实录音/录像必须留在本机。**本地优先 ≠ 默认完全离线**：文字会发往配置的 LLM/TTS，`--offline` 可禁用外部生成、语音与视觉。
- **凭据**：`PSYCHE_TTS_TOKEN`、DashScope API Key/CSV 只存在本机环境变量或被忽略的 `devpack/lab-tts.env`；不写入文档、脚本、日志、截图、issue 或提交历史。检查工具只报告键名/是否设置，不打印值。
- **记忆与摘要**：视觉推断、模型草稿、审核结果不得直接写用户事实库；记忆需授权/草稿确认，可编辑、撤回、删除、跨用户隔离；七字段摘要按会话存储、关闭会话删除，硬拒绝创伤/诊断/用药/视觉推断内容。
- **安全边界**：非临床、非诊断、非测谎、非读心；规则/正则门禁有限，未做真实用户误报漏报评估，不宣称“零漏检”；危机话术团队核准仍为占位，现场启用前必须完成核准。
- **部署边界**：单进程 Flask + 内存会话 + 匿名 Cookie 是本地演示架构，不是生产级多租户/高并发服务；跨设备监听需 TLS 配置；实验室 relay/8440 为共享 GPU 实例，不抢占、不自行重启。

详见 [docs/security-privacy.md](docs/security-privacy.md) 与 [SECURITY.md](SECURITY.md)。

---

## 文档导航

- **当前工程与发布**：[系统架构](docs/architecture.md) · [创新点与策略](docs/innovation.md) · [安全与隐私](docs/security-privacy.md) · [2026-12-19 版本说明](docs/release-2026-12-19.md) · [CHANGELOG](CHANGELOG.md) · [完整文档索引](docs/README.md)
- **部署与语音**：[实验室语音与本地部署最终指南](docs/lab-tts-final-guide.md) · [一键启动](docs/one-click-start.md) · [devpack](devpack/README.md) · [开发环境说明](docs/development-environment.md)
- **协议与设计**：[事件契约](contracts/events.v1.json) / [回放样例](contracts/examples.v1.json) · [长对话策略](docs/long-dialogue-strategy-2026-12-09.md) · [长对话自适应设计](docs/long-dialogue-adaptive-design-2026-12-09.md) · [效价与表情设计](docs/expression-valence-design.md) · [话术循证依据](docs/话术循证依据-2026-12-07.md) · [话术设计分工](docs/话术设计分工-2026-12-07.md)
- **团队与规范**：[CONTRIBUTING](CONTRIBUTING.md) · [团队开发与提交规范](docs/团队开发与提交规范-2026-12-08.md) · [成员目录](members/README.md) · [PR 模板](.github/pull_request_template.md)
- **历史设计快照**：[项目总览与阶段目标（2026-12-08，基线 bba8422）](docs/项目总览与阶段目标-2026-12-08.md)（当前状态以上述 architecture/innovation/release 为准）

---

## 已知限制与路线

1. **心理学技术库/档案未合入**：证据分级技术库、选择器、忠实度审核、`techniques_reviewed`、完整心理情绪档案/机构导出、30 轮抽检与 5–7 人研究未实现/未执行；PR #39 已关闭未合并。
2. **危机话术待核准**：`conversation/policy.yml` 的 `safety.approval` 仍是占位，`service.health()['crisis_text_approved']` 为 `false`；现场启用前必须由团队核准并复核。
3. **视觉未交付部分**：真实 ONNX 表情权重/12 类训练数据、视线准确率、多脸/旁观者、光流法运行时采集、12 s 聚合进对话未交付/未接线（光流法仅有算法章节、离线 DTW/评估工具与可选接口，实验分支未核验）；真实 10 分钟静息归零 P95 约 10.4 s（目标 1.5 s）为 OPEN；现有真实摄像头证据为部分/单机/单标注者。
4. **语音限制**：IndexTTS-2.5 为整句自回归合成，首包随首句长度增长（工程样本约 1.6–2.3 s，G0 单请求首个完整 PCM 1.705/3.402/3.790 s），**不宣称 P95 ≤ 1.0 s**；首块切分修复未合入；3 s 交付期限会触发整轮字幕降级；云端回退调校不同。
5. **平台/运行边界**：macOS 未实机；真实摄像头多设备/光照、ASR 真机、TTS 盲测/真人打断验收未完成；单进程/内存会话/匿名 Cookie 仅本地演示；仓库尚未声明 LICENSE/CODEOWNERS。
6. **未接线钩子**：`active_safety_route`/`safety_answer_open`、`priority_safety_*`、`early_safety_notice`、`archive_enabled`/周存档、`decision_trace_sink`/决策链 UI、`voice_delivery`（语音韵律弱线索）目前只在库/测试或设计文档中存在，Flask 未全部接线。

---

## 团队与贡献

- 提交前请读 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [PR 模板](.github/pull_request_template.md)：每个 PR 写清“依据与出处”、Agent 参与范围、本地部署与真实操作日志；禁止编造论文/DOI/数据/指标/截图/日志；所有成员（含负责人）适用。
- 成员目录：[王皓](members/wanghao/README.md)、[陈尧武](members/chenyaowu/README.md)、[施孔烨](members/shikongye/README.md)、[陈跃权](members/chenyuequan/README.md)、[王杰](members/wangjie/README.md)、[郭子毅](members/guoziyi/README.md)。
- 分工概览（详见成员目录与 [项目总览 §6.4](docs/项目总览与阶段目标-2026-12-08.md)）：语音线与实验室 TTS（王皓）、视觉运行时/评估（王杰）、训练与标签治理（郭子毅）、对话/规则/记忆/安全审核（施孔烨）、Flask/WebSocket/集成（陈尧武）、前端/数字人/可理解性复核（陈跃权）。
- 模型/素材归属：MediaPipe / ONNX、IndexTTS-2.5 与既有 LoRA、参考音、Qwen / DashScope 均为现成或既有资产；本项目贡献在系统集成、安全约束、契约、回放评估与本地可部署交付。借用代码/数据/模型/素材必须署名并遵守许可；仓库暂无 LICENSE 文件，正式对外分发前需由团队补齐许可与第三方致谢。

> **当前阶段**：2026-12-19 新 `main` 已发布（#54/#55/#34/#36/#44/#50/#51/#56/#57），开发包与指南可支持组员本地测试；请按 [指南第 9 节复验清单](docs/lab-tts-final-guide.md) 完成各自机器上的真实部署并提交脱敏日志。
