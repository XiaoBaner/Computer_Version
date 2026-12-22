# 普绪喀的回信 · 实验室语音与本地部署最终指南（Windows / macOS）

> 版本：2026-12-19 本地开发包
> 适用对象：需要在 Windows 或 macOS 本机部署、联调并测试产品的所有组员。
> 安全口径：本指南只写环境变量名和占位符。**任何 `PSYCHE_TTS_TOKEN`、DashScope API Key、凭据 CSV、真实个人录音/录像都不得写进仓库、截图或日志。** 本文中的令牌示例一律是占位符。

本指南基于仓库内的真实实现整理：

- 语音客户端：[`voice/lab.py`](../voice/lab.py)、[`voice/tts.py`](../voice/tts.py)
- 实验室 TTS 服务：[`tools/voice/lab_tts_server.py`](../tools/voice/lab_tts_server.py)
- 隧道脚本：[`tools/lab_tts_tunnel.py`](../tools/lab_tts_tunnel.py)
- 媒体适配：[`app/media.py`](../app/media.py)
- 一键启动：[`start-psyche.py`](../start-psyche.py)、[`tools/run_local_demo.py`](../tools/run_local_demo.py)
- 开发包脚本：[`devpack/`](../devpack/README.md)

---

## 1. 本机能得到什么

启动后，本机会运行：Flask + WebSocket（默认 `127.0.0.1:8421`，被占用时报错，不会自动顺延）、浏览器内的数字人页、浏览器端视觉推理（摄像头画面不上传）、文字/语音对话、个人记忆，以及按环境变量选择的语音合成后端。

| 模块 | 本地运行方式 | 默认/降级 |
|---|---|---|
| 页面与 WebSocket | 本机 Flask + `simple-websocket` | 必须安装 `requirements-live.txt` |
| 视觉 | 浏览器内 MediaPipe / ONNX 运行时，摄像头画面留在本机 | 无摄像头或拒绝权限时仍可文字/语音 |
| 对话 | DashScope `qwen-plus`（主）/ `qwen-flash`（审核）；无凭据时 local-ui 回退内置安全短句 | local-ui 可无 CSV 启动；默认 `--profile full` 未就绪会非零退出 |
| 语音识别 ASR | 可选本地 FunASR 流式 Paraformer | 未安装时仅 `local-ui` 降级为文字输入；默认 `--profile full` 会非零退出 |
| 语音合成 TTS | 实验室 IndexTTS-2.5（推荐）；或 DashScope 云端回退 | 都不可用时保留字幕 |
| 记忆 | 本地 SQLite；写入前需要用户确认 | 不上传原始音视频 |

支持系统：

- **Windows 10/11**：PowerShell / `.cmd` 一键启动；本轮已在 Windows 11 x64 上实际执行自检、启动与 HTTP/WS 联调（记录见 [`docs/release-2026-12-19.md`](release-2026-12-19.md)）。每名组员仍需按第 9 节在自己的机器上完成一次真实部署复验。
- **macOS 13+**：使用 `start-psyche.command` 或 `./devpack/setup.sh`；**本轮没有 Mac 实机可运行，因此 Mac 的物理部署、Gatekeeper 弹窗和麦克风/摄像头权限仍需第一位 Mac 组员按第 9 节复验并记录**。
- **Linux**：可使用 `devpack/setup.sh` 与 `start-psyche.sh`，本文命令同样适用。

---

## 2. 开发包目录与第一次准备

### 2.1 获取仓库

请用 `git clone`，不要下载 GitHub ZIP（ZIP 不按 `.gitattributes` 转换 `.cmd` 行尾，Windows 双击可能失败）：

```bash
git clone https://github.com/XiaoBaner/Computer_Version.git
cd Computer_Version
```

要求：**Python 3.11 或更新版本**、现代浏览器（Chrome / Edge / Safari）、可选 Git 与 OpenSSH 客户端。语音识别可选，不影响先跑通页面、文字和摄像头。

### 2.2 一键安装开发包

Windows PowerShell（在仓库根目录执行）：

```powershell
powershell -ExecutionPolicy Bypass -File .\devpack\setup.ps1
```

macOS / Linux 终端：

```bash
chmod +x devpack/setup.sh
./devpack/setup.sh
```

脚本会：找到 Python 3.11+ → 创建项目 `.venv` → 安装 `requirements-live.txt` → 运行 `devpack/check_env.py --profile local-ui` 自检；完整语音答辩再运行 `devpack/check_env.py --profile full`。本地 UI 自检不读取凭据；完整档自检按启动器规则检查凭据是否有效，但脚本不打印、不保存任何令牌或凭据值。

**需要在本地麦克风做流式识别**时，再装可选 ASR 依赖（体积较大）：

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\devpack\setup.ps1 -WithAsr
```

```bash
# macOS / Linux
./devpack/setup.sh --with-asr
```

不装 ASR 时请用 `--profile local-ui`（本地 UI 降级演示，文字输入、摄像头/照片按本地模型就绪启用）；默认 `--profile full` 要求完整语音依赖，未就绪会非零退出。

### 2.3 手动安装（与脚本等价）

Windows PowerShell：

```powershell
py -3 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements-live.txt
.\.venv\Scripts\python.exe devpack\check_env.py
```

macOS / Linux：

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-live.txt
.venv/bin/python devpack/check_env.py
```

`requirements-live.txt` 只包含 Flask、WebSocket 和 DashScope 客户端；网络代理、私有 PyPI 镜像按本机环境自行配置。不要把 `.venv` 提交到仓库。

---

## 3. 配置语音（实验室 IndexTTS-2.5 / 云端回退）

### 3.1 后端选择规则

`app/media.py` 读取 `PSYCHE_TTS_BACKEND`：

| 值 | 行为 |
|---|---|
| `lab` | 强制使用实验室 IndexTTS-2.5，连接 `PSYCHE_TTS_URL` |
| `cloud` | 强制使用 DashScope CosyVoice（需要凭据 CSV 或 `DASHSCOPE_API_KEY` / `DASHSCOPE_API_HOST`） |
| `auto`（默认） | 先用 1.5 秒探活 `PSYCHE_TTS_URL/health`，成功则用 `lab`，失败且有云端凭据则用 `cloud`，都没有则只有字幕 |

`PSYCHE_TTS_URL` 默认 `http://127.0.0.1:8430`（SSH 隧道默认端口）。如果设置了 `PSYCHE_TTS_TOKEN`，客户端会在 `/tts` 和取消请求中发送 `Authorization: Bearer <token>`；**令牌只从环境变量或本机忽略文件读取，绝不写入仓库文档/代码**。

### 3.2 方式 A：安全连接实验室 relay（HTTPS 或本机 SSH 隧道）

语音线 relay 主机为 `10.156.0.14:5041`。**`voice/lab.py` 的安全门禁要求：设置 `PSYCHE_TTS_TOKEN` 时，非回环地址必须使用 HTTPS；明文 HTTP 只允许 `127.0.0.1/localhost/::1`。** 因此不要按旧文档把 `http://10.156.0.14:5041` 直接配合令牌使用，二选一：

- relay 提供 TLS 时：`https://10.156.0.14:5041`（证书需受本机信任）；
- 更常用的本机 SSH 隧道：`http://127.0.0.1:18440`（见 3.3；带令牌的 loopback HTTP 允许）。

令牌请向语音线负责人（王皓）单独获取，不要转发到群文件或提交到 git。

**Windows PowerShell（仅当前终端生效，按实际 HTTPS 地址或隧道端口替换）：**

```powershell
$env:PSYCHE_TTS_BACKEND = "lab"
$env:PSYCHE_TTS_URL = "http://127.0.0.1:18440"
$env:PSYCHE_TTS_TOKEN = "<向语音线获取，不要提交>"
```

**macOS / Linux（仅当前终端生效）：**

```bash
export PSYCHE_TTS_BACKEND=lab
export PSYCHE_TTS_URL="http://127.0.0.1:18440"
export PSYCHE_TTS_TOKEN="<向语音线获取，不要提交>"
```

**也可以使用本机忽略文件（开发包推荐）：**

```powershell
# Windows
Copy-Item .\devpack\lab-tts.env.example .\devpack\lab-tts.env
```

```bash
# macOS / Linux
cp devpack/lab-tts.env.example devpack/lab-tts.env
```

编辑 `devpack/lab-tts.env`，把 `PSYCHE_TTS_TOKEN` 的占位符替换成真实令牌。该文件已被 `.gitignore` 忽略；`start-psyche.py` 启动时自动读取其中的 `PSYCHE_TTS_*` 变量，且**不会覆盖当前终端已有的同名环境变量**。不要把填写后的文件发给别人。

探活（不会打印令牌）：

```powershell
# Windows，使用项目 venv
.\.venv\Scripts\python.exe devpack\check_env.py --probe-tts
```

```bash
# macOS / Linux
.venv/bin/python devpack/check_env.py --probe-tts
```

期望看到类似：

```text
TTS /health: ok=True loaded=True sample_rate=22050 voices=[B=小红, 01=小卡, 13=小优] queue.depth=0 worker_alive=True
```

### 3.3 方式 B：SSH 隧道直连 8440（relay 不可用时的备用路径）

实验室当前共享 TTS 实例在 8440（2026-12-18 维护记录：已切换 `B_cat4` / `01_cat2` / `13_cat2` 定稿参考音；8440 服务本身默认未启用 token，relay 侧启用 Bearer 鉴权）。

终端 1 建立隧道（本机 `18440` → 实验室 `8440`）：

```bash
python tools/lab_tts_tunnel.py --host 10.103.108.118 --user wh --port 18440 --remote-port 8440
```

终端 2 配置应用指向本地隧道（若你已申请 token，也可同时设置 `PSYCHE_TTS_TOKEN`；服务端未启用 token 时不会因多带请求头而失败）：

```powershell
# Windows PowerShell
$env:PSYCHE_TTS_BACKEND = "lab"
$env:PSYCHE_TTS_URL = "http://127.0.0.1:18440"
```

```bash
# macOS / Linux
export PSYCHE_TTS_BACKEND=lab
export PSYCHE_TTS_URL="http://127.0.0.1:18440"
```

首次连接会要求 SSH 密码或公钥；保持终端 1 开着。**不要抢占共享 GPU 0，也不要自行重启实验室 8440 服务**（该服务是组内共享实例；维护需要语音线统一安排窗口）。

### 3.4 方式 C：只带 DashScope 凭据（云端回退）

没有实验室网络/令牌时，可以让系统走云端 CosyVoice：

- 把控制台导出的 CSV 放到桌面（启动器自动查找 `*apiKey*.csv` 等），或设置 `PSYCHE_CREDS`，或启动时传 `--creds PATH`；
- 可显式设置 `PSYCHE_TTS_BACKEND=cloud`；
- 云端对话和 TTS 需要 `dashscope` 客户端（`requirements-live.txt` 已包含）与可用网络。

注意：云端回退使用 DashScope 复刻音色，**不等同于**实验室 IndexTTS-2.5 的三个音色和下述情绪/叠字/笑声调校。要测试王皓的语音调整，请使用方式 A 或 B。

### 3.5 方式 D：本地 UI 降级演示档（`--profile local-ui`）

启动器有两个明确档位，自检也使用同名 `--profile`：

- `--profile full`（启动器默认）：完整语音答辩，要求 dialogue/TTS/真实 ASR（fixture 永远不算）就绪，否则非零退出；
- `--profile local-ui`：本地 UI 降级演示，不设置语音/云端凭据也能启动页面、文字输入、摄像头视觉（本地模型已安装时）/照片数字人与记忆 UI；缺失的外部能力在 `/ready` 中标为不可用，TTS 不可用时仍显示字幕。

```powershell
# Windows
.\start-psyche.cmd --profile local-ui --no-creds
```

```bash
# macOS / Linux
./start-psyche.command --profile local-ui --no-creds
```

还可以使用 `python start-psyche.py --profile local-ui --offline`（不读取凭据、不加载外部生成/语音/视觉）。

---

## 4. 启动与现场检查

### 4.1 启动

- Windows：双击根目录 `start-psyche.cmd`（默认 `--profile full`），或 PowerShell 执行 `.\start-psyche.cmd --profile full`；本地 UI 演示显式加 `--profile local-ui --no-creds`；
- macOS：双击根目录 `start-psyche.command`（默认 `--profile full`；首次可能需要右键 → 打开，或 `chmod +x start-psyche.command`）；本地 UI 演示显式加 `--profile local-ui --no-creds`；
- 任意系统：`python start-psyche.py --profile full`（完整档）/ `python start-psyche.py --profile local-ui --no-creds`（本地演示）；
- Linux：`./start-psyche.sh --profile full`（或 `--profile local-ui --no-creds`）。

终端会打印实际地址，例如：

```text
数字人页：http://127.0.0.1:8421/user
```

浏览器打开该地址；首次使用在浏览器弹窗中允许摄像头/麦克风。端口 8421 被占用时会直接报错退出，不会自动顺延；先停掉旧服务，或用 `--port` / `PSYCHE_PORT` 显式指定另一个空闲端口。

常用参数：

| 参数 | 作用 |
|---|---|
| `--check` | 只检查 Python 依赖，不启动服务 |
| `--no-open` | 启动但不自动打开浏览器 |
| `--port 8424` | 指定端口（被占用报错） |
| `--profile full` / `--profile local-ui` | 完整语音答辩 / 本地 UI 降级演示（`--allow-degraded` 等价 local-ui） |
| `--no-creds` | 跳过凭据 CSV，保留当前环境变量（本地看页面请配 `--profile local-ui`） |
| `--creds PATH` | 指定 DashScope 凭据 CSV（显式指定优先于环境变量） |
| `--host` | 仅接受回环地址 `127.0.0.1` / `localhost` / `::1`，拒绝局域网明文 HTTP，IPv6 会自动加方括号 |
| `--preflight PATH` | preflight.json 输出路径；默认写入用户目录 `~/.psyche/`，不污染工作树 |
| `--offline` | 仅本地文字/页面，禁用外部生成、语音和视觉（等同本地 UI 降级档） |

### 4.2 启动后的三项检查

1. 服务健康：

   ```bash
   curl -s http://127.0.0.1:8421/health
   # 期望：{"status":"ok","v":1}
   ```

2. 语音健康（实验室方式 A/B；若使用 `--probe-tts` 已检查可重复）：

   ```powershell
   # 方式 A：HTTPS relay 或本机隧道（按配置的 PSYCHE_TTS_URL 替换；不要把令牌放进 URL）
   curl -s http://127.0.0.1:18440/health
   ```

   同时查看应用就绪：`curl -s http://127.0.0.1:8421/ready`（503 表示必要项或模型完整性未通过）。

   期望包含 `"ok":true,"loaded":true,"sample_rate":22050`，且 `voices` 含 `B`、`01`、`13`，`models` 含 `base`、`lora01`，`worker_alive:true`。

3. 页面 bootstrap（打开页面或用浏览器开发者工具查看 WebSocket 首帧）：

   - `features.tts` 为 `true` 表示 TTS 已挂载；
   - `voices` 应列出 `小红`、`小卡`、`小优`（使用实验室后端时）；
   - 选择音色后发送新回合，页面右上/字幕应随回复播放音频。

如果页面只显示字幕没有声音：看终端是否出现 `TTS_UNAVAILABLE` 或语音探活失败；先确认 `PSYCHE_TTS_URL` 与 `PSYCHE_TTS_BACKEND`，再检查令牌是否过期/缺失。任何情况下不要把令牌贴到日志或 issue 里。

---

## 5. 王皓的语音调整（当前实现口径）

以下参数是仓库中已定稿的实验室语音配置，**不要凭记忆修改**；改参数前先与语音线确认。

### 5.1 三个音色

| 人设 | id | 后端模型 | 参考音 | 固定时长补偿 | 说明 |
|---|---|---|---|---|---|
| 小红 | `B` | 基础模型（零样本） | `refs/refix/B_cat4.wav` | ×1.0 | 约 16 秒长参考音，长句更稳；默认音色 |
| 小卡 | `01` | LoRA 合并模型 `lora/serve2/01_lr5e6_e1` | `refs/refix/01_cat2.wav` | 服务端 ×1.2；客户端再乘 `1.1375` | 1.0 倍语速下最终时长因子约 `1.30`，接近小红自然语速 |
| 小优 | `13` | 基础模型（零样本） | `refs/refix/13_cat2.wav` | ×1.0 | 试听后定稿；叠字稳定解码用 beam=3 |

参考音保存在实验室服务器 `refs/` 下，**不要提交 wav 到仓库**。2026-12-18 维护记录显示实验室 8440 已切换到上述三份定稿参考音；如发现 `/health` 的 `voices` 或听感与表中不符，请联系语音线确认线上实例。

### 5.2 八维情感与逐句情绪

- IndexTTS-2.5 支持的 8 维情感：`happy / angry / sad / afraid / disgusted / melancholic / surprised / calm`。
- 服务端命名情绪按 **0.6 权重**展开为向量，再乘客户端 `alpha`（例如 `calm` 0.4 × 0.6 = 0.24）。
- 客户端保证**除字面笑声走参考音外，每个语调都带 emo/alpha**，不再发送无向量请求：

  | `voice_style` | 自动情感 | `alpha` | 使用场景 |
  |---|---|---|---|
  | `neutral` | calm | 0.30 | 日常中性 |
  | `gentle` | calm | 0.35 | 倾听/安抚 |
  | `check_in` | calm | 0.40 | 安全支持/确认 |
  | `practice` | calm | 0.30 | 练习鼓励（不用甜腻 happy） |
  | `light` / `steady` / `soft` | happy / calm / calm | 0.30 / 0.30 / 0.30 | 试听与离线扩展 |
  | `warm` | happy | 0.20 | 温暖 |
  | `happy` / `sad` / `angry` / `afraid` / `disgusted` / `melancholic` / `surprised` | 同名情感 | 0.30/0.30/0.20/0.20/0.15/0.30/0.25 | 显式调用；自动对白不主动套重情绪 |

- **逐句情绪** `lab.line_emotion(text, voice_style)`：一句里出现安慰/道歉线索优先 `calm`，玩笑/被夸/温暖/鼓励用轻 `happy`，意外用 `surprised`，最后才是反问/提问 `calm`；没有线索回退整轮语调。
- 线索匹配会跳过引号内转述、被否定的表达（如“不开心”“别难过”）、以及“他说……”“听朋友说……”等他人主体/转述，避免把别人的话当成说话人的情绪；自动档只使用 `calm/happy/surprised`，`sad/angry/afraid` 等重情绪只在显式 `emotion=` 调用中使用。
- 8 维情感的底模来自预训练情感特征，**不是 LoRA 训练出来的**；LoRA 只学小卡音色和韵律。

### 5.3 语速换算

- 用户/对话层 `speech_rate` 语义：慢 `0.85`、正常 `1.0`、快 `1.15`（自适应范围约 0.80–1.15，步进很小）。
- 客户端基线 `BASE_SPEECH_RATE = 1.05`：
  `duration_factor = 1 / (speech_rate × 1.05)`，夹在 `[0.5, 2.0]`；
  小卡 `01` 再乘客户端 `VOICE_DURATION_SCALE["01"] = 1.1375`；
  服务端最后再乘音色固定补偿（`01` 为 ×1.2，B/13 为 ×1.0），并再次夹到 `[0.5, 2.0]`。
- 例：`speech_rate=1.0` 时，B/13 发送 `duration_factor ≈ 0.952`；小卡发送约 `1.083`，服务端最终约 `1.30`。**试听/直连 API 时如果手动指定 `duration_factor`，要记得服务端还会乘固定补偿。**

### 5.4 叠字稳定解码

- 普通句子保持采样解码（`do_sample=True`, `num_beams=3`）。
- 检测到「慢慢」「好好」「看看」等实测会掉字的叠字时自动切换确定性 beam search：
  - 小红 `B`、小卡 `01`：`num_beams=2`
  - 小优 `13`：`num_beams=3`
- 请求可用 `stable: true/false` 强制开关；响应头 `X-Decode` 标明 `stable` 或 `sample`。`do_sample`/`num_beams` 显式传入时以请求为准。

### 5.5 字面笑声

- 句子含未被转述/引用的「哈哈」「嘿嘿」「呵呵」时，不再用普通 happy 向量，而是走情绪参考音 `emo_audio = happy_s11.wav`（α=1.0，采样解码；引用/转述里的“哈哈”不触发）。
- 小卡 `01` 同时发送 `compensate: false`，关闭 LoRA 的 ×1.2 时长补偿，使成品与试听候选一致；其余音色仅传 `emo_audio`。
- 响应头 `X-Emotion-Ref` 会返回实际使用的参考音文件名；其他句子仍走情绪向量。

### 5.6 服务端接口、队列与取消

`tools/voice/lab_tts_server.py`（单进程，单 worker 串行推理，队列上限 32；基础模型和小卡 LoRA 两个模型常驻）：

| 方法与路径 | 用途 |
|---|---|
| `GET /health` | 返回 `ok/loaded/sample_rate/voices/models/queue`；不鉴权 |
| `POST /tts` | JSON 请求体合成；返回 `application/octet-stream` 裸 PCM（s16le / 22050 Hz 单声道），响应头 `X-Sample-Rate`、`X-Codec`、`X-Task-ID`、`X-Decode`、`X-Emotion-Ref`；relay 同时接受 `/api/tts` 别名 |
| `POST /tts/{task_id}/cancel` | 排队中/合成中/半句取消；返回 `{"ok":true,"cancelled":true/false,"reason":...}`；未知或已完成任务为 `cancelled:false, reason:"unknown_or_finished"` |

请求体主要字段（`POST /tts`）：

```json
{
  "text": "慢慢来，好好休息。",
  "voice": "B",
  "emo": "calm",
  "alpha": 0.4,
  "duration_factor": 0.952,
  "emo_audio": null,
  "compensate": true,
  "stable": null,
  "max_tokens": 120,
  "interval_silence": 200
}
```

- `emo` 可用 8 个命名情感之一，也可传 `vector`（长度 8 的浮点数组，顺序同上）；`emo_audio` 与向量互斥，给了参考音就以参考音为准，且只接受 `EMO_REFS` 目录下的 wav 文件名。
- `voice` 只接受 `B` / `01` / `13`；未知音色/情绪/参考音返回 400；模型未加载返回 503；队列满返回 429。
- 鉴权：服务端设置 `PSYCHE_TTS_TOKEN` 时要求 `Authorization: Bearer <token>`；未设置时内网直接联调不需要令牌（但仍然不要在公开网络暴露端口）。relay 对外启用 Bearer 鉴权，健康检查 `/health` 不需要令牌。
- 取消路径：客户端在首包到达前/半句/断开时发送取消；服务端队列 worker 会在取消或客户端断开后释放任务，不会因生成器未关闭而死锁。`app/media.py` 在 `PSYCHE_TTS_TRIM_SILENCE=1` 时可裁掉每句首尾静音（默认关闭）。
- **已知限制**：IndexTTS-2.5 为自回归模型，整句合成首包可能随首句长度增长（单次工程样本约 1.6–2.3 s，不等于 P95 ≤1.0 s 的达标结论）；“首块短、后续整句”的切分修复在旧的 `feat/voice-research-2026-12-08` 分支，**尚未合入当前主线**，本指南不宣称首包已经优化。

### 5.7 手动试听 API（需要令牌时只从环境变量取）

PowerShell：

```powershell
$headers = @{ Authorization = "Bearer $env:PSYCHE_TTS_TOKEN"; "Content-Type" = "application/json" }
$body = '{"text":"慢慢来，好好休息。","voice":"B","emo":"calm","alpha":0.4,"duration_factor":0.952}'
Invoke-WebRequest -Method Post -Uri "$env:PSYCHE_TTS_URL/tts" -Headers $headers -Body $body -OutFile reply.pcm
```

macOS / Linux：

```bash
curl -s -X POST "$PSYCHE_TTS_URL/tts" \
  -H "Authorization: Bearer $PSYCHE_TTS_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"text":"慢慢来，好好休息。","voice":"B","emo":"calm","alpha":0.4,"duration_factor":0.952}' \
  -D reply.headers -o reply.pcm
```

返回的是裸 PCM（16-bit signed little-endian、单声道、22050 Hz，无 WAV 头）；可用 `ffmpeg -f s16le -ar 22050 -ac 1 -i reply.pcm reply.wav` 转存为 WAV 试听，或自行用 Python 写入 WAV 头。不要把 `reply.pcm` 或任何真实录音提交到仓库。

---

## 6. 数字人与视觉联调要点

- 正式入口：用户界面 `http://127.0.0.1:<端口>/user`，答辩技术面板 `http://127.0.0.1:<端口>/demo`（旧 `/web/avatar-preview/index.html?live=1` 仅作回滚，不再推荐）；
- 摄像头推理在浏览器内完成，原始视频不上传；拒绝摄像头权限时页面仍可文字/语音使用；
- 视觉状态通过 `affect_state` / `model_result` 事件进入回合层，仅作为弱线索调整语气/停顿，**不单独给用户下结论**；
- 视觉质量不可用或用户撤回摄像头时，进行中的表情事件会显式收尾并发送 `unavailable`，不会留下悬挂的 `start`（PR #52 集成交付的行为）；
- 视觉协议事件表见 [`contracts/events.v1.json`](../contracts/events.v1.json)，联调样例回放：`python tools/replay_contract.py`。

---

## 7. 隐私、密钥与数据边界

必须遵守：

1. `PSYCHE_TTS_TOKEN`、DashScope API Key、凭据 CSV 只存在本机环境变量或被 `.gitignore` 忽略的 `devpack/lab-tts.env`；不写入文档、脚本、日志、截图、issue 或提交。
2. 不把本机真实个人录音、录像、摄像头画面、桌面 CSV 提交或上传；测试用合成/公开句，原始音视频不出本机。
3. 不提交 `.venv`、模型权重、参考音 wav、`reply.pcm` 等大文件/运行产物。
4. 不把视觉推断、模型草稿或审核结果直接写成用户事实；记忆写入必须经过用户确认。
5. 实验室 8440 / relay 是共享服务：不要抢占 GPU 0、不要自行重启服务或改 token；维护找语音线安排窗口。
6. 任何部署日志按要求写清“依据与出处”、本机环境与真实命令；Agent 生成内容必须由提交人本人核验，不能冒充真人签字。

---

## 8. 常见问题

**Q1：页面能打开，但没有声音，只有字幕。**
先运行 `.venv\Scripts\python.exe devpack\check_env.py --probe-tts`（macOS：`.venv/bin/python ...`）。如果连接失败：确认 `PSYCHE_TTS_URL` 是否正确、实验室网络/SSH 隧道是否在线、令牌是否已设置且未过期；如果 `ok/loaded` 是 false，等待 8440 预热或联系语音线。不要把令牌内容发到群里排障。

**Q2：想验证“王皓的语音调整”有没有生效。**
确认 `PSYCHE_TTS_BACKEND=lab`、`/health` 的 `voices` 为 `B/01/13` 且 `models` 含 `base/lora01`。用三句公开测试句分别试听：`慢慢来，好好休息。`（叠字稳定解码 + calm）、`哈哈，今天也算有点进步。`（笑声参考音 `happy_s11.wav`）、`谢谢你，我在。`（逐句情绪）。检查响应头 `X-Decode`、`X-Emotion-Ref`、`X-Sample-Rate: 22050`。不要使用真实个人经历语句。

**Q3：Windows 双击 `start-psyche.cmd` 闪退或报 Python 版本低。**
用 `git clone` 重新获取仓库，不要用 ZIP；安装 Python 3.11+；在 PowerShell 运行 `.\devpack\setup.ps1` 看具体报错。脚本只接受能导入 Flask 且版本 ≥3.11 的解释器。

**Q4：macOS 双击 `start-psyche.command` 提示“无法打开”/没有执行权限。**
终端执行 `chmod +x start-psyche.command devpack/setup.sh`，或右键 → 打开；也可以直接 `./start-psyche.command`。若提示找不到 Flask，先运行 `./devpack/setup.sh`。

**Q5：端口 8421 被占用。**
默认端口被占用时会报错退出；需要换端口时用 `PSYCHE_PORT` 或 `--port` 指定空闲端口，先停掉旧服务。

**Q6：没有实验室网络或令牌，还能本地测试吗？**
仅本地 UI 降级演示可用 `start-psyche.cmd --profile local-ui --no-creds`（macOS：`./start-psyche.command --profile local-ui --no-creds`）体验页面、摄像头视觉、文字和内置安全短句；默认 `--profile full` 未读取到凭据且必要项未就绪时会非零退出。如果有自己的 DashScope 凭据 CSV，可走云端对话/TTS（`PSYCHE_TTS_BACKEND=cloud` 或 `auto` 回退）。云端音色与实验室三音色不同。

**Q7：实验室语音首包仍然偏慢。**
当前整句合成在长首句上首包会随字数增长；这是已知限制（见 5.6），不要把单次样本说成 P95 达标。现场可优先使用较短回复句；不要私自改模型或重启共享服务。

**Q8：需要本地 ASR 但安装失败。**
ASR 是可选增强；仅显式 `--profile local-ui` 时可不装并改用文字输入，默认 `--profile full` 需要真实 ASR（缺依赖会非零退出）。FunASR/torch 包较大，确认网络和 Python 版本后重试 `setup.ps1 -WithAsr` / `setup.sh --with-asr`；仍失败时记录报错，不要影响页面与语音合成联调。

---

## 9. 部署复验清单（组员每人一份）

- [ ] 干净 `git clone` 到新目录（不是 ZIP）
- [ ] 运行 `devpack/setup.ps1` 或 `devpack/setup.sh`，`check_env.py --profile local-ui` 退出码 0
- [ ] 本地 UI 降级演示：显式 `start-psyche.py --profile local-ui --no-creds`（或 `--offline`）可启动页面/文字/摄像头
- [ ] 完整语音答辩：按第 3 节配置实验室语音/云端/凭据与真实 ASR 后，运行 `check_env.py --profile full --probe-tts` 退出码 0（`/health` 显示 `loaded=true`、三音色、队列空闲）并显式 `start-psyche.py --profile full` 启动
- [ ] 浏览器允许摄像头/麦克风，完成一轮文字对话和一轮语音播放
- [ ] 试听三音色与叠字/笑声测试句，记录实际响应头（不记录令牌）
- [ ] 记录系统版本、Python 版本、commit SHA、命令与结果到 `members/<你的目录>/logs/`
- [ ] 确认未提交任何凭据、真实音视频、`.venv` 或模型/参考音文件

> 复验记录是“本人真实操作”的证据，不得由 Agent 代填或伪造；Agent 生成的命令/文字需由本人核对后提交。

---

## 10. 相关文件速查

| 文件 | 用途 |
|---|---|
| `start-psyche.py` / `.cmd` / `.command` / `.sh` | Windows / macOS / Linux 一键启动入口 |
| `tools/run_local_demo.py` | 端口选择、凭据 CSV 发现、启动 Flask |
| `devpack/setup.ps1` / `setup.sh` | 创建 `.venv`、安装 `requirements-live.txt`、自检 |
| `devpack/check_env.py` | 依赖与语音连通性检查（`--probe-tts`） |
| `devpack/lab-tts.env.example` | 本地语音环境变量模板（复制为忽略文件后填写） |
| `tools/lab_tts_tunnel.py` | SSH 隧道：`127.0.0.1:18440 → 实验室 8440`（自定义参数） |
| `app/media.py` | 语音后端选择、静音裁剪、TTS 错误降级 |
| `voice/lab.py` | 实验室 TTS 客户端：情绪、语速、叠字、笑声、取消 |
| `tools/voice/lab_tts_server.py` | 实验室 TTS 服务端源码（队列/取消/参考音） |
| `docs/one-click-start.md` | 原有通用一键启动说明 |
| `docs/release-2026-12-19.md` | 本次版本范围、项目创新评估与验证记录 |
