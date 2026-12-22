# 普绪喀本地开发包（Windows / macOS / Linux）

这个目录把“让每个人都能在自己电脑上跑起来”所需的内容集中到一处：依赖安装、
环境自检、实验室语音配置模板，以及完整指南。

完整部署与语音说明见 [`docs/lab-tts-final-guide.md`](../docs/lab-tts-final-guide.md)。

## 快速开始

Windows（PowerShell）：

```powershell
powershell -ExecutionPolicy Bypass -File .\devpack\setup.ps1
# 可选：需要本地麦克风流式识别时（下载较大）
powershell -ExecutionPolicy Bypass -File .\devpack\setup.ps1 -WithAsr
```

macOS / Linux：

```bash
chmod +x devpack/setup.sh
./devpack/setup.sh
# 可选：需要本地麦克风流式识别时（下载较大）
./devpack/setup.sh --with-asr
```

脚本会创建项目 `.venv`、安装 `requirements-live.txt` 并运行 `devpack/check_env.py --profile local-ui` 自检；完整语音答辩请用 `devpack/check_env.py --profile full`（与 `start-psyche.py --profile` 对齐；fixture ASR 永远不算就绪）。自检与启动器共用归一的后端/凭据解析（按启动器规则检查本地凭据 CSV 是否会被采用），不会打印或保存任何令牌/凭据值。

配置实验室语音（token 只放本机环境变量或忽略文件，不要提交）：

```bash
cp devpack/lab-tts.env.example devpack/lab-tts.env
# 编辑 devpack/lab-tts.env：推荐 SSH 隧道 http://127.0.0.1:18440（或 HTTPS relay）
# 带 PSYCHE_TTS_TOKEN 的非回环明文 http://10.156.0.14:5041 会被安全门禁拒绝
.venv/bin/python devpack/check_env.py --profile full --probe-tts   # Windows 用 .venv\Scripts\python.exe
```

然后启动（完整语音答辩档需要先完成上一步自检与凭据/ASR/TTS 配置）：

- 任意系统完整档：`python start-psyche.py --profile full`（Windows 可用 `start-psyche.cmd --profile full`，macOS 可用 `./start-psyche.command --profile full`）；
- 本地 UI 降级演示（无需凭据/ASR）：`python start-psyche.py --profile local-ui --no-creds`（Windows `start-psyche.cmd --profile local-ui --no-creds`；macOS `./start-psyche.command --profile local-ui --no-creds`）。

## 文件说明

| 文件 | 作用 |
|---|---|
| `setup.ps1` | Windows PowerShell 安装脚本，创建 `.venv`、安装依赖并自检 |
| `setup.sh` | macOS/Linux bash 安装脚本，功能同上 |
| `check_env.py` | 检查 Python/依赖/关键文件/语音配置；`--probe-tts` 访问 `/health` |
| `envfile.py` | 读取 `devpack/lab-tts.env` 中的 `PSYCHE_TTS_*`（不打印值，不覆盖已有环境） |
| `lab-tts.env.example` | 实验室语音配置模板（只有占位符，不含真实 token） |
