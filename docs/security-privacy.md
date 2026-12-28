# 安全、隐私与数据边界

> 适用于 2026-12-19 `main`。本项目是本地优先的课程演示 / 心理辅助陪伴原型，**不是**生产级多租户服务、医疗设备或临床系统。

## 1. 数据流与最小化

| 数据 | 位置 / 流向 | 边界说明 |
| --- | --- | --- |
| 摄像头原始画面 | 仅浏览器内 `vision/runtime/`（MediaPipe，本机静态目录） | 视频帧不通过 HTTP/WebSocket 上传；模型/wasm 只从本机 `vision/runtime/models/` 加载（`python tools/setup_vision_runtime.py` 固定 URL 下载并逐文件校验 SHA-256，无 CDN 回退；缺失或哈希不符时 `/ready` 报不可用并禁用摄像头入口） |
| 本地照片 / 2D 图片（照片生成数字人、动态立绘） | 浏览器内存/画布处理（动态立绘在本机保留透明通道或去背，按双眼和嘴的位置裁出半身，复杂背景可选本机分割模型）；确认保存后写入本机浏览器 IndexedDB（`psyche-avatars-v1`，小记录回退 localStorage），不通过 HTTP/WebSocket 上传、不写服务端；刷新可恢复，删除按钮/移除自定义形象会删除对应记录（删除后刷新不复活） | 保存前需用户勾选授权确认；模型文件由 `python tools/setup_photo_fit.py` 安装到被忽略的 `web/avatar-preview/forge/models/`。原生 Cubism 加载服务同源目录下另行部署的运行库和模型，目录只应放置允许向该服务访问者分发的文件。旧版服务器 `/api/avatars/generate` 仍在内存处理、不落盘 |
| 关键点 / 52 维 blendshape | 浏览器内存 | 默认不外发原始 52 维；WS 只发送派生事件/过程量（`vision.event` / `affect_state`） |
| 视觉录制 JSONL | 仅当用户主动导出到本机（浏览器下载） | 本地录制文件**包含** 52 维特征（无视频）；`vision-recording-*.jsonl` 与 `recordings/` 已被 `.gitignore` 忽略，但任意文件名不会自动忽略，必须保存在仓库外或忽略目录，不得提交或上传 |
| 麦克风音频 PCM | 浏览器 → 本机 Flask `/ws/session` 或本地 ASR | 默认由本机服务处理；若启用外部 ASR 由部署者自行确认外部边界 |
| 文字对话 | 本机 Flask → 配置的 LLM（如 DashScope `qwen-plus` / 审核 `qwen-flash`） | 无凭据/离线模式使用内置短句；联网后文本会发送给配置的模型服务 |
| TTS 文本 | 本机 Flask → 实验室 IndexTTS relay/隧道或 DashScope CosyVoice | 云端回退与实验室语音调校不同；relay 为团队共享服务 |
| 记忆偏好/跟进 | 本机 SQLite（`instance/` 默认） | 需显式授权或草稿确认；可编辑/撤回/删除；跨用户 404 隔离 |
| 七字段会话摘要 | 本机 SQLite，按会话存储 | 关闭会话时删除；含创伤/诊断/用药/视觉推断的整轮被硬拒绝；不是跨会话心理档案 |
| 会话身份 | 浏览器签名 Cookie（匿名 `user_id`） | 首次访问页面生成；不是账号认证系统，重启/清 Cookie 即新身份 |

**本地优先 ≠ 默认完全离线**：原始视觉帧不出浏览器，但文字生成/TTS 在配置后会访问外部模型服务；`--offline` 可禁用外部生成、语音与视觉，仅保留页面、内置短句与记忆 UI。

## 2. 凭据与密钥

必须遵守：

1. `PSYCHE_TTS_TOKEN` 只存在于当前终端环境变量或被 `.gitignore` 忽略的 `devpack/lab-tts.env`；禁止写入文档、脚本、截图、日志、issue、PR 或提交历史。
2. DashScope 凭据 CSV（`*apiKey*.csv` / `*DashScope*.csv` 等）只留在本机桌面/指定路径；`start-psyche.py` 在进程内读取一次并设置到环境变量，不打印内容、不写文件、不入库。
3. 旧的 `PSYCHE_TTS_URL` 地址可以出现在部署文档中，但 token 永远只显示为占位符（如 `replace-with-token-from-voice-owner`）。
4. 检查脚本（`devpack/check_env.py`）只报告“令牌是否设置”和键名，不输出值；`devpack/lab-tts.env.example` 不含真实密钥。
5. 一旦怀疑 token/API Key 泄露：立即在对应平台轮换/吊销，清理日志/缓存/历史中的泄露内容；不要在公开 issue 中贴密钥。

## 3. 同意、撤回与删除

- 摄像头/麦克风使用浏览器权限模型；拒绝权限或关闭设备后，页面发送 `unavailable`，服务端清空对应的实时视觉/情感缓存，对话仍可文字继续。
- 记忆只有 `preference` / `follow_up` 两类：直接保存必须匹配用户明确授权原文；模型只能生成待确认草稿，用户可确认、编辑或丢弃；支持撤回来源、版本冲突、删除、跨用户隔离。
- 删除会话（`DELETE /api/session/<session_id>`）会停止摘要并删除该会话摘要；视觉观察与影响窗口有 TTL（约 1.5–12 s），不会自动变成长期用户事实。
- 视觉推断、模型草稿、审核结果**不得直接写入**用户事实库；记忆写入必须经过确认。
- 真实个人录音/录像、原始数据集、模型权重、`.venv`、`instance/` 一律留在本机，不提交、不公开。

## 4. 安全边界与已知限制

- **非临床**：不诊断、不测谎、不读心、不替代专业咨询、不承诺疗效；组内复核不等于临床资质。
- **危机话术待核准**：`conversation/policy.yml` 的 `safety.approval` 仍是占位（“待团队核准（现场启用前必须替换）”），`service.health()['crisis_text_approved']` 当前为 `false`；现场启用前必须由团队完成核准并复核。
- **规则边界有限**：中文风险解析、输出门禁、审核器均为规则/模型提示与有限正则的组合，不是临床安全认证；未完成真实用户/ASR 的误报漏报评估，不宣称“零漏检”。
- **单进程演示**：Flask 单进程 + 内存会话 + 匿名 Cookie 适合本机/局域网受控演示，不是生产级认证、多租户隔离或高并发架构。
- **跨设备访问**：`start-psyche.py --host` 仅接受回环地址，拒绝局域网明文 HTTP；跨设备监听请使用 `python -m app --host ... --cert ... --key ...`（TLS ≥ 1.2）或 HTTPS 反向代理，不要在公开网络暴露本地联调端口。
- **共享实验室服务**：IndexTTS relay/8440 为团队共享 GPU 实例，不抢占、不自行重启或改 token；维护由语音线安排窗口。

## 5. 报告问题

- 一般缺陷：按 `.github/pull_request_template.md` / issue 描述，附最小复现与脱敏日志，不要贴 token、凭据 CSV、真实录音/录像或个人信息。
- 敏感安全/隐私问题：请通过仓库的 GitHub 私下渠道联系维护者（仓库 owner：`XiaoBaner`），不要在公开 issue 披露细节；仓库未配置专门安全邮箱，请勿编造联系地址。
