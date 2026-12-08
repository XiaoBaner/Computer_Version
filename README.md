# Computer_Version
A Project Designed for Computer Version Course Coverd by Grade 2026 Group No.1 YunNan Normal University

## 这个系统是什么

普绪喀的回信是一个“看人—理解—回应—记住”的心理辅助 / 陪伴系统：用摄像头、语音和文字理解用户当下状态，用有出处的对话技术回应，用数字人和语音表达，用个人心理情绪档案把对话接起来。它不是诊断工具，不测谎、不读心、不替代专业咨询，也不承诺疗效。

- [项目总览与阶段目标（系统是什么、议定了什么、差距与最终效果）](docs/项目总览与阶段目标-2026-12-08.md)

## 普绪喀的回信 · 周末开发入口

全组按 2026 年 11 月 28–29 日集中开发。先看[六人分工与两天联调时间表](docs/weekend-development.md)，再按自己的模块接接口。

- [浏览器和 Flask 的 HTTP / WebSocket 协议](docs/weekend-wire.md)
- [六人模块接口与交接样例](docs/weekend-modules.md)
- [效价与具体表情对应设计](docs/expression-valence-design.md)
- [语音 ASR 流式接口、离线工具与后端说明](wanghao/voice/asr/README.md)
- [声音线调研与首块优化（2026-12-08）](docs/voice-research-2026-12-08.md)与[实验室 IndexTTS-2.5 服务](deploy/lab-tts/README.md)
- [可机读事件表](contracts/events.v1.json)与[离线联调样例](contracts/examples.v1.json)。仓库根目录运行 `python tools/replay_contract.py` 核对样例。
- [PyCharm 环境与依赖](docs/development-environment.md)及[完整 Demo 基线和验收](docs/demo-development-baseline.md)
- [Flask 启动、模块接入与联调验收](docs/text-integration.md)

## 团队开发与提交（2026-12-08 起）

- [项目总览与阶段目标](docs/项目总览与阶段目标-2026-12-08.md)
- [团队开发与提交规范](docs/团队开发与提交规范-2026-12-08.md)
- [PR 模板](.github/pull_request_template.md)
- [成员目录](members/README.md)、[出处模板](members/REFERENCES_TEMPLATE.md)、[部署日志模板](members/DEPLOY_LOG_TEMPLATE.md)

每个 PR 必须写清“依据与出处”、Agent 参与范围、本地部署与真实操作日志；禁止编造论文、DOI、数据、指标、截图或日志；借用代码/数据/模型/素材必须署名并遵守许可。**所有成员（含项目负责人）适用。**

时间节点：**2026-12-20 开发冻结**，12-21 – 12-27 缓冲（只修缺陷、补证据、做部署复现），**12-28 最终提交**。

成员入口：[王皓](members/wanghao/README.md)、[陈尧武](members/chenyaowu/README.md)、[施孔烨](members/shikongye/README.md)、[陈跃权](members/chenyuequan/README.md)、[王杰](members/wangjie/README.md)、[郭子毅](members/guoziyi/README.md)。

## 启动普绪喀

### 一键启动（Windows / macOS / Linux）

先安装依赖：

```bash
python -m pip install -r requirements-live.txt
```

然后任选一种：

- Windows：双击 `start-psyche.cmd`；
- macOS：双击 `start-psyche.command`；
- Linux：`./start-psyche.sh`；
- 任意系统：`python start-psyche.py`。

默认打开 `http://127.0.0.1:8421/web/avatar-preview/index.html?live=1`；端口被占用时会自动顺延。
完整说明见 [一键启动与部署](docs/one-click-start.md)。

也可以按 [开发环境说明](docs/development-environment.md) 准备 `.venv` 后手动运行：安装
`requirements.txt`，再执行 `python -m app`；Windows 的 `start-avatar.cmd` 调用同一入口。
默认监听 `127.0.0.1:8421`；跨设备演示使用 HTTPS/WSS，配置步骤见
[Flask 启动与验收](docs/text-integration.md)。

离线协议回放运行 `python tools/replay_contract.py`。数字人与固定样音的旧流程保留为独立的 [开发验收工具](docs/live-verification.md)。
