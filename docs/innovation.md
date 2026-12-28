# 创新点与创新策略

> 适用版本：2026-12-19 `main` 工程化重构
> 口径：本文区分 **main 已实现**、**已实现但有边界**、**设计已定但未合入**、**未交付/未验证**。系统定位是非临床的心理辅助 / 陪伴演示，不诊断、不测谎、不读心、不替代专业咨询、不承诺疗效。

相关文档：[README](../README.md) · [系统架构](architecture.md) · [2026-12-19 版本说明与验证记录](release-2026-12-19.md) · [安全与隐私边界](security-privacy.md)

## 0. 状态标签

| 标签 | 含义 |
| --- | --- |
| **已实现** | main 中有对应代码、契约或测试/回放（仍受“已知限制”约束） |
| **部分/边界** | 能力存在，但依赖启发式阈值、规则占位、可选接线或局部范围 |
| **设计已定（未合入）** | 有设计/循证文档，main 中没有对应运行时实现 |
| **未交付/未验证** | 缺真实权重、真实数据、真机验收或依赖未接线 |

**总判断**：项目的创新主要是把多模态弱线索、安全边界、长对话节奏、可替换语音/视觉与可回放契约做成可本地部署、可审计的工程系统，而不是提出新的神经网络结构或临床疗效结论。

---

<a id="visual-methods"></a>
## 1. 视觉方法创新点

视觉线没有把“调用一个表情分类器”当作终点。main 的实现是：浏览器内 MediaPipe FaceLandmarker（478 关键点 / 52 blendshapes）提供原始几何与动作信号，共享纯 JS 流水线把不确定性、时序、质量、个体基线和撤回语义放在首位，再以极窄的弱线索进入对话。

### 1.1 质量、不可用与撤回是一等状态（已实现）

- 每帧画面经过 32×32 Rec.709 亮度探针与几何判据，输出 `good / low / unavailable` 质量等级及原因（如 `face_too_small`、`too_dark`、`too_bright`、`turned_away`）。
- 进行中的动作/表情事件在质量变差或画面不可用时以 `phase=end`、`reason=quality_lost` 显式收尾，并发送 `unavailable`；事件队列有 `pendingMaxAgeMs` 过期丢弃，避免留下悬挂的 `start`。
- 服务端按采集时戳 `captured_ms` 撤销低质量/不可用之前的旧观察与情感缓存；视觉永远不会直接结束或取消对话回合。
- 三条件回放（`vision/tools/replay_conditions.mjs`）验证“正常 / 撤回 / 关闭视觉”下的事件收尾：撤回后不得产生新的动作 `start`，进行中的事件必须有显式结束。
- 代码与测试：`vision/runtime/signals.js`、`emotion/events.js`、`emotion.js`、`emit.js`、`app/transport.py`；`vision/tests/quality-events.test.mjs`、`quality-unified.test.mjs`、`session-hardening.test.mjs`、`replay-conditions.test.mjs`。

### 1.2 个体化校准、静息基线与漂移重校准（部分/边界）

- 加载后默认 1.5 s 校准期（`calibrateMs`）取好质量帧的 52 维 blendshape 中位数，形成个体基线；同时从人脸帧估计带符号 yaw 基线，避免自然侧头导致校准死锁。
- 20 s 滚动 p20 静息参考与自适应嘴部阈值（滚动 p25 + 0.12，上限 0.25）缓解不同人静息表情差异。
- 连续 5 帧检测到亮度差 > 35、yaw 偏移或脸占比腰斩时触发漂移重校准（`onCalibrationStale`），新基线到达前保留旧基线。
- **边界**：基线只在内存；真实 10 分钟数据的静息归零 P95 约 10.4 s，未达到 1.5 s 目标（`vision/docs/open-issues/baseline-drift.md`）。yaw 是眼距归一化几何代理，不是校准角度。

### 1.3 动作直算效价 / 唤醒与冲突感知（已实现 + 规则占位边界）

- `blendshape-au-v2` 从 FACS 启发的动作单元权重直接计算 `valence / arousal`，附带 `confidence / evidence / conflict / consistency`，而不是从 8 类标签反推效价，避免循环论证。
- 正负证据冲突时降低置信度并同时保留两侧证据；低质量帧抑制标签，动作直算 affect 置信度封顶 0.4。
- 当前 8 类标签 `blendshape-au-v1` 是**规则占位**，不冒充训练模型；ONNX 异步分类器槽位（Promise、过期丢弃、在途去重、仅主线程）已就绪，但**真实权重未交付**。
- 代码：`vision/runtime/emotion/affect.js`、`vision/runtime/emotion.js`、`vision/runtime/emotion-model.js`；`vision/tests/labels-and-affect.test.mjs`、`classifier.test.mjs`、`startvision-object-classifier.test.mjs`。

### 1.4 双速率过程量与多窗口有界聚合（12 s 聚合未接对话）

- 输出分两路：约 12 Hz 的过程状态（区域、不对称、强度、动作事件、眨眼、视线/头部代理、效价趋势）与 4 Hz 的 `model_result`（EMA 平滑、仅变化上报 + 1 s 心跳）。
- `aggregate.js` 以固定容量环形缓冲维护 2 s / 12 s / 60 s 窗口，计算 presence、`gaze_on_ratio`（只统计视线已知帧）、嘴/头比例、眨眼计数与速率、`affect_trend`、置信度与 1.5 s presence TTL；摘要字段白名单化，不包含原始帧、关键点或控制字段。
- 运行时调度器在持续超预算时先降姿态、再降手势，但脸部推理不丢；支持可选 `emotionSpeechPolicy` 与默认关闭的时序证据。
- **边界**：12 s `vision_state` 聚合目前是客户端侧能力；`vision_state` 契约通道在 2026-12-14 被消费方关闭，尚未进入 WebSocket 契约或对话层。engagement/trend 权重是硬编码启发式。

### 1.5 契约—Worker—回放—评估闭环（已实现，证据边界明确）

- `vision/runtime/worker.classic.js` 由 `vision/tools/build_worker.mjs` 从共享源码生成；CI 运行 `build_worker.mjs --check` 防止生成物过期，Worker 起不来自动回退主线程。
- `contracts/events.v1.json` 是唯一机读协议源（`vision_revision=2`，含 `affect_state` 等）；`tools/replay_contract.py` 回放 5 组契约样例，跨 JS/Python 的契约与预处理一致性由测试锁定。
- 离线评估工具区分**工程工具链验证**与**真实准确率**：`replay_metrics` 检查事件起止延迟、翻转、静息归零与 stop 后输出；`replay_vision` 额外检查必需事件、确定性指纹与两次运行一致性；`evaluate_vision` / `evaluate_scenes` 明确披露“静态/代理口径”，不把代理指标写成事件准确率。
- 现有证据：短回放夹具 `vision/tests/fixtures/replay-demo.jsonl` 四项指标通过；合成 10 分钟样例报告（`vision/docs/samples/metrics-synthetic-10min.md`）起止延迟/翻转/stop 通过，但静息归零（口径 A）4731 ms 未通过，仅证明工具链在长时长规模可运行；真实 10 分钟样本 3/4 达标、静息归零 10396 ms（约 10.4 s）为 OPEN；24 段双人标注真实片段尚未采集；现有 59 窗口结果来自单标注者且 gaze 代理 0 tp / 47 fn。**不宣称已训练表情模型或真人准确率。**

### 1.6 训练/标签治理（流程就绪，真实数据未交付）

- `vision/training/v2/label_policy.*` 提供 JS/Python 镜像实现：12 类标签映射到 4 个工程 family + unknown，unknown 以 0.5 降权保留；重复类取最高分；载荷严格白名单、`volatile=true`、`ttl_ms=1500`，并拒绝写入五个敏感 sink 名。
- **边界**：family 是工程分组不是心理分类学；该策略尚未接入线上实时分类器；真实 12 类训练数据为 0；视线代理当前在真实样本中不可用。参见 `vision/training/v2/`、`vision/docs/open-issues/`。

### 1.7 从相邻画面分离头动和嘴颊局部运动

用户转头时整张脸都在移动。仅凭嘴角的屏幕坐标变化，很容易把整体位移计入局部动作。我们用人脸关键点选择图像区域，在连续灰度画面上做双向金字塔 LK，估算平移、面内旋转和缩放，再从嘴角与面颊运动中扣除相似变换预测值。以外眼角间距归一化，供同帧的时序证据使用。表情标签仍由规则生成，不能根据光流推断内心状态。

[现场复现实验](../vision/docs/live-cv-demo.md)覆盖 Worker 和主线程、受控平移、局部形变和跟踪失败。算法的应用贡献在于浏览器端的同步、补偿、回退与可视化。原来的 [实验设计](../vision/docs/lk-optical-flow-chapter.md) 仍可用于规划真人 A0–A3 对照。DTW、OpenCV 批处理、片段融合及评估工具留在离线实验中。

---

<a id="psychology"></a>
## 2. 与心理学结合的创新点

**先说明边界**：main 已落地的是面向中文支持性对话的**安全边界、交互约束、记忆同意与弱线索节奏**；`docs/话术循证依据-2026-12-07.md` 等给出的“证据分级技术库、选择器、忠实度审核、完整心理情绪档案”是**设计/治理蓝图**，相关实现没有进入 main（`conversation/` 中没有 `techniques.yml`、`technique.py`、`select_technique()`、`technique_id`、`techniques_reviewed`）。组内复核不等于临床资质，项目不声称疗效。

### 2.1 安全优先的确定性路由与固定政策文本（已实现，待团队核准）

- 服务端在调用模型前完成确定性分诊：急性风险 / 医疗伤害 / 伤害他人、澄清确认、用药、诊断、纠正、记忆、回忆、怀疑、边界、安静、练习、倾听等 16 条路由；安全路由不读记忆、不经过生成模型，直接使用 `conversation/policy.yml` 中版本化固定文本。
- 中文风险解析覆盖第一人称/第三人称转述、引用/假设、撤回/更正/否认、过去/当前伤情、过量用药、无标点 ASR 转写等；行为测试在 `tests/conversation/test_crisis_turn.py`、`test_current_risk_reports.py`、`test_safety_followup.py`。
- **边界**：规则/正则覆盖有限，未做真实用户/ASR 的误报漏报测量；`policy.yml` 的 `safety.approval` 仍是占位（“待团队核准（现场启用前必须替换）”），`service.health()['crisis_text_approved']` 当前为 `false`。现场启用前必须完成团队核准并复核健康状态。

### 2.2 生成—审核—出口三道闸（已实现）

- **生成**：只有 listen / practice / clarify 等路由才进入可选模型生成；安全与确定性路由直接返回预审文本。
- **独立审核**：生成与审核是独立 provider 请求（独立提示词、可用独立审核模型、审核温度 0）；审核必须明确返回 `allow: true`，缺少或失败时**闭环拒绝**；至多一次纠正重写，仍失败则回退到预审短句，并轮换恢复短句避免机械重复。
- **确定性出口门禁**：对候选与固定回复检查句数/字数/问句预算、控制字符/HTML/链接、诊断、用药/剂量/代购、自伤/伤人引导、虚构记忆或“已保存/已联系”承诺、视觉推断、以语音/口吃推断人格或危险等；过闸后才交付。
- 代码：`conversation/service.py`（`_route`、`_candidate_result`、`_invalid_candidate`、`_hard_violation`、`_gate`、`validate_delivery`）、`conversation/provider.py`、`conversation/prompts/{generate,review}.txt`；测试在 `tests/conversation/test_output_safety.py`、`test_dialogue.py`、`test_provider.py`、`test_degraded_dialogue.py`。这不是临床安全认证，规则可能有漏检/误判。

### 2.3 受咨询微技能启发的交互约束（已实现，非技术库）

- 默认 `brief` 模式 1–3 句、整轮 ≤180 字、每句 ≤60 字、最多 1 个问题；`extended` 仅在明确总结/方法/练习请求或 ≥260 字长独白时启用（6–12 句、300–600 字、每句 ≤90 字）。
- 尊重“别问 / 只想有人听 / 别给建议”等偏好，不重复上一轮问题，纠正优先于原回答；避免直接照搬用户第一人称句式。
- **边界**：这些是提示词 + 规则约束，不是按 `technique_id` 追踪的心理学技术库，也没有忠实度评分；`docs/话术设计分工-2026-12-07.md` 中的技术选择器/忠实度审核/签核属于下一阶段设计。

### 2.4 弱线索与自述优先（已实现，窄口）

- 对话只接受满足 `quality=good`、时龄 ≤1500 ms、`source=blendshape-au-v2`、`confidence` 在 0.4–1 的 `affect_state`；只在 listen / practice / clarify 路由、且无用户自述冷静/明确语速/已保存偏好时，arousal ≥0.65 才可能把节奏提示为 `unhurried`（TTS 语速因子 0.85）。
- 视觉标签/分数不会进入回复内容或记忆草稿；输出门禁禁止“从你的表情看出……”式推断；用户当前原话、明确纠正、自述状态与偏好优先于视觉/语音线索。
- **边界**：语音韵律弱线索（F0/能量/语速/停顿）只有服务层 `voice_delivery` 钩子，`app/transport.py` 尚无生产者；阈值 0.4/0.65/1500 ms 是工程假设，未做校准研究。代码：`conversation/strategy.py`、`service.py`、`app/transport.py`、`prompts/`。

### 2.5 同意—来源—可删除的记忆与有界摘要（已实现）

- **记忆**仅允许 `preference` / `follow_up` 两类：直接保存需匹配用户授权原文（NFKC/空白归一化）；模型只能提出草稿，由用户确认/编辑/丢弃；支持版本冲突、撤回（拒收迟到保存/草稿）、删除、过期、幂等请求键与跨用户 404 隔离。
- **七字段会话摘要**（people / events / goals / promises / taboos / affect_trend / last_stop）由确定性规则抽取，带 `turn_ids + ts` 来源；硬拒绝名单使含创伤/诊断/用药/视觉推断的整轮不进入摘要；摘要按会话存储并在关闭会话时删除，不跨会话持久化成“心理档案”。
- 代码：`conversation/memory.py`、`summary.py`、`app/__init__.py`、`app/transport.py`；测试：`tests/conversation/test_memory.py`、`test_summary.py`、`test_long_session.py`。完整心理情绪档案、机构侧导出、周存档/档案 UI 未在 main 上线。

### 2.6 长对话轮次层（已实现，阈值为项目假设）

- `HoldPolicy` 按用户连续发声时长选择等待 900 / 1600 / 2200 ms（范围 600–3000 ms，继续发言 +600 ms、提问 -400 ms、明确“我说完了” 0 ms）；`UtteranceBuffer` 聚合 ASR 片段（上限 300 s）并用真实发声时间计算；`app/transport.py` 驱动 `ready/listening/waiting/preparing/speaking/interrupted/closing` 七态。
- 目标不是“让助手说更长”，而是先让用户说完、把片段合成逻辑话轮、不抢话；长回复由 `extended` 显式触发。
- **边界**：毫秒常数是项目假设（`docs/long-dialogue-strategy-2026-12-09.md` / `long-dialogue-division-review-2026-12-09.md` C 层），不是中文标定标准；T5/T6/T7 为固定/合成夹具，真机长时间独白与打断延迟未完成验收。

### 2.7 循证分级与心理学技术设计（设计已定，未合入 main）

- `docs/话术循证依据-2026-12-07.md` 将技术按 `strong / moderate / emerging / limited` 分级，区分“底层构念/整套疗法证据”与“这句具体中文话术的证据”，给出 10 个技术家族、默认 5 条低风险技术卡（`reflective_listening`、`open_question`、`affirmation`、`validation`、`autonomy_support`）、第二梯队/降级规则和被拒绝/降级引用记录。
- 目标链路是：技术库（有出处）→ 选择器按固定优先级一轮选一个主技术 → 模型只把技术说自然 → 忠实度审核 → 通过/重写/回退 → 心理学内容负责人组内复核。优先级设计为安全 > 纠正/修复 > 用户偏好 > 文本 > 语音 > 视觉微调 > 默认反映式倾听。
- **边界**：main 没有该技术库/选择器/忠实度运行时（PR #39 未合入）；默认 5 条具体中文话术的证据等级多为 emerging/无 RCT，不能声称“循证疗法”或临床有效；`techniques_reviewed`、30 轮抽检、5–7 人研究均未执行；组内复核不授予临床资质。

### 2.8 语音表达中的心理约束（已实现，参数未临床验证）

- 实验室 IndexTTS-2.5 提供三音色（小红 `B`、小卡 `01` LoRA、小优 `13`）、8 维情感与逐句情绪线索；自动档只使用 calm / happy / surprised，重情绪仅显式调用；逐句匹配会跳过引号转述、被否定表达和他人主体，避免把别人的话当成说话人的情绪。
- 字面笑声走参考音 `happy_s11.wav`；叠字（慢慢/好好/看看）自动切换确定性 beam search；语速换算与 LoRA 时长补偿在客户端/服务端统一。
- **边界**：这些是工程启发式与听感调校，未做心理或临床验证；首包延迟随首句长度增长（工程样本约 1.6–2.3 s，**不宣称 P95 ≤ 1.0 s**），首块切分修复未合入；云端回退不具备同等调校。详见 [实验室语音部署指南](lab-tts-final-guide.md)。

---

<a id="strategy"></a>
## 3. 创新策略

一句话：**以弱线索与安全边界为前提，以契约与证据为骨架，以本地可部署、可回放、可降级的闭环为目标；不追逐新模型叙事，也不把设计写成临床结论。**

| 策略 | 定义 | main 上的工程抓手 | 边界/证据 |
| --- | --- | --- | --- |
| **1. 弱线索视觉与模态优先级** | 摄像头/语音只作节奏与表达弱线索，永不单独决定技术、话轮或用户事实 | `conversation/strategy.py` 的 `fresh_visual_affect`/`visual_delivery`；自述/纠正/偏好覆盖；输出门禁拦截视觉推断；`app/transport.py` 采集时戳撤销与 TTL；`vision/runtime/emotion.js` 质量/撤回生命周期 | 视觉—心理映射未实证；阈值是启发式；无真机多设备验收；12 s 聚合未接对话 |
| **2. 安全与伦理先行：确定性路由 + 生成—审核—出口三道闸** | 规则先分诊，高风险固定政策文本不过模型；模型只产候选；独立审核与硬门禁兜底；失败回退安全短句而不是沉默或编造 | `conversation/policy.yml`、`service.py` 16 路由与输出门禁、`provider.py` 独立审核、`prompts/`、风险语言回归测试 | 正则/规则存在漏检误判，非临床安全认证；危机话术团队核准仍是占位；真实用户/ASR 误报漏报未测 |
| **3. 证据分级、双证据线与人类复核（兼克制口径）** | 证据分 strong/moderate/emerging/limited；构念证据与具体话术证据分开；目标值与实测分开；不造假、不越权宣称 | `docs/话术循证依据-2026-12-07.md`、`docs/项目总览与阶段目标-2026-12-08.md`、`CONTRIBUTING.md`、PR 模板、`members/` 日志与证据规范 | 目前是治理/设计文档；技术库/选择器/忠实度审核/签核尚未合入 main；组内复核≠临床资质；默认话术无 RCT |
| **4. 长对话优先：节奏、同意记忆与有界摘要** | “长对话是主场景”不等于默认长回复；先保证用户说完、不抢话、被接住，再用有界记忆保持连续 | `conversation/turn_taking.py`（HoldPolicy/UtteranceBuffer）、`service.py` brief/extended、`memory.py` 草稿确认/撤回/隔离、`summary.py` 七字段来源+拒绝名单、`app/transport.py` 七态 | 阈值是项目假设；摘要为确定性抽取且按会话删除；archive/档案接口未接入 Flask；T5/T6/T7 为夹具，真机长独白/打断未验收 |
| **5. 契约化事件、确定性回放与证据审计** | 协议先行：事件有唯一机读契约，回放可复现，生成物不漂移，代理指标如实标注，数字带来源 | `contracts/events.v1.json`、`tools/replay_contract.py`、`tools/replay_long_dialogue.py`、`vision/tools/build_worker.mjs --check`、CI 双 job、固定夹具与指纹 | 只证明协议/工具链正确，不等于真人准确率；代理口径不能写成事件准确率；缺多用户并发/压力/长期留存测试 |
| **6. 本地优先、隐私最小化与模块化降级** | 能本地就本地、不能本地就明确降级；原始音视频与密钥最小化；每个外部依赖失效时系统仍给出安全可理解的结果 | 浏览器内视觉（画面不传 WS）、运行时读取凭据/忽略文件、`app/media.py` lab/cloud/auto/仅字幕、ASR 可选失败降级、`--offline`、`devpack/` 安装/自检/探活 | “本地优先”≠默认完全离线（文本会发往配置的 LLM/TTS，云端回退走 DashScope）；实验室 relay/8440 是共享依赖；单进程 + 匿名 Cookie 仅为本地演示认证，不是生产多租户方案 |

### 3.1 策略取舍：明确不做什么

- 不追求新神经网络结构/训练算法或“自研大模型”叙事：MediaPipe / ONNX、IndexTTS-2.5 与既有 LoRA、Qwen / DashScope 均为现成或既有资产，本项目贡献在集成、约束、契约、回放与可复现交付。
- 不把视觉/语音包装成读心、测谎、诊断或抑郁/人格识别；不把工程阈值包装成心理测量阈值。
- 不把“有出处的心理学设计”写成“临床有效/循证疗法”；不编造论文、DOI、数据、指标、截图或日志（`CONTRIBUTING.md`）。
- 不为了全双工而迁移 LiveKit / Pipecat / Realtime 或改成端到端语音模型；当前保持 `ASR → 对话/审核 → TTS` 级联与 Flask/WebSocket 主链路。
- 不做依赖设计、焦虑制造或阻止退出；不把用户留在产品里当目标。

### 3.2 从策略到验证：四层评估规划

`docs/long-dialogue-strategy-2026-12-09.md` 把最小可信评估分为四层，目前只完成第 1 层的核心部分与部分脚本探针：

1. **确定性工程回放**：契约回放、长对话 T5/T6/T7 夹具、视觉合成回放、Worker 生成物校验——已纳入 CI/本地命令。
2. **脚本化记忆与摘要探针**：偏好确认/撤回/冲突、七字段摘要拒绝名单、跨用户隔离——已有单元/集成测试。
3. **小样本人工安全裁定**：对真实输出做安全与适当性复核——尚未完成，不能宣称零漏检。
4. **5–7 人可用性/适当性研究**：小样本真实使用评估——尚未开展；任何结果出来前不写疗效结论。

---

## 4. 状态总表

| 方向 | 已实现（有代码/测试） | 设计/部分/未验证 |
| --- | --- | --- |
| 视觉方法 | 浏览器内 MediaPipe 478/52；质量/不可用/撤回生命周期；1.5 s 校准与 20 s 静息参考；动作直算 `blendshape-au-v2`；12 Hz/4 Hz 输出；2/12/60 s 客户端聚合；Worker 生成 + CI 校验；契约/回放/评估工具；实时 LK、头动补偿与离线 DTW | 真实 ONNX 权重、12 类训练数据、视线准确率、多脸/旁观者策略、真人 A0–A3 对照、12 s 聚合进对话均未交付/未接线；真实摄像头静息归零 OPEN（10.4 s）；24 段双人标注未采集 |
| 心理学结合 | 16 条确定性安全路由；固定危机文本与启动校验；风险语言解析（转述/引用/撤回/无标点 ASR）；生成/审核分离 + fail-closed；输出硬门禁；brief/extended 与问句/建议约束；HoldPolicy/UtteranceBuffer；同意记忆与七字段摘要；弱线索 pacing；逐句语音情绪掩码 | `techniques.yml`/选择器/忠实度审核/`techniques_reviewed`/完整心理情绪档案/周存档/决策链 UI 未合入 main；危机话术团队核准占位（`crisis_text_approved=false`）；语音韵律弱线索/多轮安全澄清/存档回访/决策 trace 生产者未接入 Flask；无真实用户/临床/30 轮抽检结果 |
| 工程与策略 | 契约 v1 + 5 组回放；pytest / Node / Worker 校验 CI；跨平台 devpack；lab/cloud/auto/offline 降级；隐私边界与 PR 证据规范；安全/隐私/架构/创新文档 | macOS 实机、真实摄像头多设备、ASR 真机、TTS 听测与 P95 ≤ 1.0 s、多用户并发/压力、长期留存均未验证；无 LICENSE 文件（第三方素材/模型许可见各模块与提交规范） |

> 任何新功能/新数字进入 README 或答辩材料前，请先按 [CONTRIBUTING](../CONTRIBUTING.md) 补充依据与出处、测试环境与 commit、以及真实/合成/代理口径说明。
