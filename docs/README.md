# 文档索引

> 文档很多且跨越多轮迭代，日期文件名保留历史轨迹。**当前状态**以代码、[architecture.md](architecture.md)、[innovation.md](innovation.md) 和 [release-2026-12-19.md](release-2026-12-19.md) 为准；旧文档中标为“历史快照/设计稿”的内容不要直接当作已实现能力或最新测试数。

## 1. 当前工程与发布入口

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [架构与工程结构](architecture.md) | 系统边界、数据流、模块职责、降级矩阵、依赖与测试/CI 地图、未接线清单 | 当前（本次新增） |
| [创新点与创新策略](innovation.md) | 视觉方法创新、心理学结合创新、创新策略、状态总表与不宣称清单 | 当前（本次新增） |
| [安全、隐私与数据边界](security-privacy.md) | 数据流、凭据、同意/撤回/删除、已知限制与报告渠道 | 当前（本次新增） |
| [2026-12-19 版本说明](release-2026-12-19.md) | 发布范围、项目整体检查与创新评估、验证记录、已知限制 | 当前发布记录 |
| [实验室语音与本地部署最终指南](lab-tts-final-guide.md) | Windows/macOS 安装、实验室 relay/SSH 隧道、三音色/情绪/叠字/笑声/语速、排障与复验清单 | 当前部署指南（测试保护） |
| [一键启动与部署](one-click-start.md) | 原有启动脚本、参数、依赖说明 | 参考（语音配置以最终指南为准） |
| [开发环境说明](development-environment.md) | 早期 PyCharm/虚拟环境与依赖记录 | 部分过时（命令/端口以 README 为准） |

## 2. 设计与规范依据

| 文档 | 内容 | 状态 |
| --- | --- | --- |
| [项目总览与阶段目标（2026-12-08）](项目总览与阶段目标-2026-12-08.md) | 产品逻辑、心理学层设计、阶段差距与最终效果 | 历史设计快照（基线 `bba8422`；部分状态已被后续合并更新） |
| [团队开发与提交规范（2026-12-08）](团队开发与提交规范-2026-12-08.md) | 分支/PR、证据与出处、部署日志、反杜撰规则 | 当前流程依据（细则以 `CONTRIBUTING.md` 为准） |
| [话术循证依据（2026-12-07）](话术循证依据-2026-12-07.md) | 证据分级、双证据线、10 个技术家族、默认 5 条低风险技术卡、引用核对与拒绝记录 | 设计/治理依据（技术库/选择器未合入 main） |
| [话术设计分工（2026-12-07）](话术设计分工-2026-12-07.md) | 技术卡、选择器、忠实度审核与签核分工 | 设计稿（未在 main 实现） |
| [话术任务单（2026-12-07）](话术任务单-2026-12-07.md) | 话术落地任务与验收清单 | 设计/过程材料 |
| [长对话策略（2026-12-09）](long-dialogue-strategy-2026-12-09.md) | 外部调研、证据分级 A/B/C、四层评估与取舍 | 策略依据（部分已实现；评估规划未全部执行） |
| [长对话自适应设计（2026-12-09）](long-dialogue-adaptive-design-2026-12-09.md) | 轮次层、hold、brief/extended、摘要与长独白 | 设计依据（多数已部分落地） |
| [长对话分工复盘（2026-12-09）](long-dialogue-division-review-2026-12-09.md) | 能力缺口与逐人任务复盘 | 过程材料 |
| [P0 轮次层状态（2026-12-09）](p0-turn-layer-status-2026-12-09.md) | 已落地/未完成清单 | 状态快照（后续合并已推进部分项） |
| [语音训练依据（2026-12-09）](voice-training-rationale-2026-12-09.md) | 语音参数、情绪映射、证据等级 A–D 与未验证说明 | 依据/经验口径 |
| [团队工作要求更新（2026-12-09）](团队工作要求更新-2026-12-09.md) | 阶段要求与截止事项 | 历史过程材料 |
| [效价与具体表情对应设计](expression-valence-design.md) | 动作决定类别、效价决定排序的双证据设计 | 设计依据（`blendshape-au-v2` 已实现） |
| [浏览器与 Flask 协议](weekend-wire.md) | HTTP/WS 事件流与字段（早期协议说明） | 协议参考（以 `contracts/events.v1.json` 为准） |
| [模块接口与交接样例](weekend-modules.md) | 模块边界与事件样例 | 参考（部分被后续契约扩展） |
| [文本联调说明](text-integration.md) | Flask 启动、模块接入与验收 | 部分过时（视觉/TTS 描述以当前代码为准） |
| [模型锁](model-lock.md) | 早期模型版本锁定记录 | 历史记录（TTS/模型已变化） |

## 3. 历史/过程与归档材料

以下文件保留用于追溯，不应作为当前能力或指标来源：

- [周末开发安排](weekend-development.md)
- [Demo 基线与验收（2026-11-28）](demo-development-baseline.md)
- [Live 验收说明](live-verification.md) 与 [live-verification.json](live-verification.json)
- [头像美术说明](avatar-artwork.md)
- [团队通知与基线（2026-11-29）](team-notice-and-baseline-2026-11-29.md)
- [微信群通知（2026-11-29）](wechat-notice-2026-11-29.txt)
- [本周汇报（2026-11-30）](本周汇报-2026-11-30.md) 与 [docx](本周汇报-2026-11-30.docx)
- [一周技术路线与验收方案](一周技术路线与验收方案.md)

## 4. 模块内文档

- 视觉：`vision/README.md`（目录与接口说明，部分测试数/未实现清单为旧快照）、`vision/docs/integration.md`、`vision/docs/validation-protocol.md`、`vision/docs/vision-state-12s.md`、`vision/docs/replay-events.md`、`vision/docs/acceptance.md`、`vision/docs/lk-optical-flow-chapter.md`（早期设计）、[实时视觉演示与验证](../vision/docs/live-cv-demo.md)、`vision/docs/open-issues/`
- 对话：`conversation/README.md`（记忆/摘要/接口细节，部分描述与实际接线有差异，以 `conversation/` 代码与 `docs/architecture.md` 为准）
- 语音：`voice/README.md`、`voice/asr/README.md`、`docs/voice/`、`docs/lab-tts-final-guide.md`
- 视觉个人材料：`members/wangjie/README.md`、`members/wangjie/vision-worklog.md`、`members/wangjie/docs/`
- 成员与日志：`members/README.md`、`members/<name>/README.md`、`members/<name>/logs/`

## 5. 文档写作与检查约定

1. 事实性内容必须能落到代码、契约、测试、命令或成员脱敏日志；禁止编造论文、DOI、数据、指标、截图或日志（见 [CONTRIBUTING](../CONTRIBUTING.md)）。
2. 区分 **已实现 / 已实测 / 设计已定 / 未验证 / 代理口径**；任何指标注明环境、commit、日期、样本量/口径。
3. 新增或修改 Markdown 后检查相对链接与渲染；文件不得包含 C0 控制字符（`vision/tests/docs-hygiene.test.mjs` 会在 CI 检查）。
4. 未经团队决定不要新增 LICENSE / CODEOWNERS / 联系邮箱等法律或治理承诺；第三方模型/素材来源与许可按模块文档和提交规范记录。
