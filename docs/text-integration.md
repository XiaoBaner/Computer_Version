# Flask 集成与验收

在仓库根目录用项目虚拟环境启动。

```powershell
python -m pip install -r requirements.txt
python -X utf8 -m app
```

打开 [本机联调页](http://127.0.0.1:8421/)。看到普绪喀开场后，输入「今天想练一下开场」可收到内置审核回复。用普通和无痕浏览器窗口建立两套测试身份。刷新会建立新的页面会话，浏览器原来的身份仍有效。

网页先取得签名 Cookie，再携同页的 `X-Page-ID` 调用 `GET /api/session/bootstrap`。连接 `/ws/session` 后送 `session.ready`，按实际播放能力设置 `audio_output`。同页重连沿用逻辑会话并跳过开场。完成文字展示后发 `shown`，播完后发 `ended`。使用同一 `input_id` 重发相同文字会收到最终转写回执，重复的回复会被抑制。

默认在 Flask 的 `instance/` 保存会话签名密钥和 SQLite 文件。可用环境变量 `PSYCHE_SECRET_KEY` 与 `PSYCHE_MEMORY_DB` 指定其值或路径。此入口供单进程本机联调。

## 结束会话并删除摘要

显式结束时，使用当前浏览器身份向 `DELETE /api/session/<session_id>` 发同源请求。会话 ID 取自 bootstrap 响应。成功返回 `204`，重复请求同一 ID 也返回 `204`。

```js
const response = await fetch(`/api/session/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
if (!response.ok) throw new Error(`结束会话失败（${response.status}）`);
```

关闭后旧会话不可重连，使用原页面 ID 再 bootstrap 会取得新会话。删除只作用于当前身份的指定会话摘要，保留其他会话及已确认的记忆。临时断网或 WebSocket 断开继续支持同页恢复，会保留摘要。此 HTTP 入口沿用签名 Cookie 与 Origin 校验。

## 跨设备 HTTPS / WSS

统一启动入口是 `python -m app`。本机回环可直接用 HTTP/WS。跨设备监听必须提供与访问地址匹配、演示设备已信任的 PEM 证书和私钥。

```powershell
python -X utf8 -m app --host 0.0.0.0 --port 8421 --cert path/to/cert.pem --key path/to/key.pem
```

浏览器访问证书涵盖的 HTTPS 地址，网页会在同一个来源建立 WSS。签名会话 Cookie 带 `Secure`，写请求和 WebSocket 继续校验 Origin。远端模型接口同样要求 HTTPS。

## 模块开关

| 能力 | 启用和验证 |
| --- | --- |
| 数字人页面 | 根路由自动进入数字人。要测试另一版页面与素材，可将 `PSYCHE_AVATAR_ROOT` 指到含有 `web/avatar-preview` 和 `assets` 的检出目录。`/integration` 始终可打开。 |
| 对话模型 | 设置 `CONVERSATION_ENDPOINT`（完整的 `chat/completions` 地址）和 `CONVERSATION_MODEL`，按服务设置 `CONVERSATION_TOKEN`、`CONVERSATION_REVIEW_MODEL` 和单次请求 `CONVERSATION_TIMEOUT`。不配置时使用内置审核回复。每轮回复 2–3 句、整轮最多一个问句；模型超出格式或初稿被审核拒绝时，会带着具体原因按同一生成器重写一次，仍不合规才退回内置短句；12 秒从服务端接纳输入开始计时，排队、生成、审核与可能的重写共用同一截止时间。模型调用为字幕交付留 250 毫秒；预算用完时优先交付预审短句，迟到的模型结果会被丢弃。语音合成与播放有各自超时。生成与审核是两个独立请求，修正稿同样要过审核。最近 8 条视觉观察会整理成弱线索随 context 下发，只用于节奏判断，不得据此描述用户情绪。 |
| 语音识别 | PowerShell 中执行 `$env:VOICE_ASR_BACKEND = "fixture"` 可用固定转写走一轮。安装 [识别依赖](../requirements-asr.txt) 并准备权重后切换为 `funasr`。预热失败时保留文字。 |
| 语音合成 | 安装团队使用的 DashScope SDK，设置 `DASHSCOPE_API_KEY`、`DASHSCOPE_API_HOST` 和 `PSYCHE_TTS_VOICE`，或沿用语音模块配置的音色。先在 `/integration` 点击「开启语音」。服务按原字幕合成，超时会保留字幕。bootstrap 的 `voices` 列出本机 `~/.cache/voice-cloud/voices.json` 里复刻好的音色（小红/小卡/小优），`voice` 是默认值；网页换音色时重发带可选 `voice` 的 `session.ready`，只影响后续句子。 |
| 视觉 | Flask 消费正式 `vision.event`。短时有效的嘴部或转头观察可改变回合表情。低质量、过期或关闭相机时回默认。数字人页已接上王杰的 `vision/runtime`（Flask 以 `/vision/` 静态路由提供，页面勾选「摄像头」后经 `startVision` 上报（seq 与协议头由页面补全））；MediaPipe 模型与 wasm 只从本机 `vision/runtime/models/` 加载（`python tools/setup_vision_runtime.py` 固定 URL 下载并逐文件校验 SHA-256，不回退 CDN；缺失或哈希不符时 `/ready` 报不可用并禁用摄像头入口）；Worker 起不来时回退主线程，但不会绕过本地模型校验。右侧「微表情识别」面板显示本地镜像画面、识别事件、质量/置信度，以及展开后可见的 CV 判据（原始/平滑嘴部值、阈值、窗口活动占比、视线、亮度、判定原因、校准）。这些判据只在本页展示，不走 wire contract；「情绪识别」一行只有在运行时真的产出 `model_result` 时才有标签；当前 `vision/runtime` 没有分类器入口、训练侧也未附 FER+ 权重，所以显示「未接入模型」，实际参与对话的只有行为类弱线索（嘴部活动、转头、画面质量）。关闭摄像头会清空服务端缓存，此前标签不会再进入下一轮 context。 |
| 记忆 | 在任一联调页输入「记住语速慢一点，别记今天失眠。」只保存明确授权的语速。用「修改」「撤回」更新同一条记录。模型可提出草稿，需在页面明确确认。含多个事项或授权不明的输入不会触发直接保存。 |

## 回归与展示验收

```powershell
python -X utf8 tools/replay_contract.py
python -X utf8 -m pytest -q tests
```

1. 在展示机记录 Git 提交、浏览器版本、麦克风/扬声器、实际模型及素材版本。固定录入脚本和设备，用另一浏览器身份复盘隔离。
2. 走三次「开场 → 说话 → 角色回复 → 插话 → 保存 → 刷新 → 撤回」。断开网络一次，检查连接恢复、旧回合取消和未确认文字。
3. 实测至少 20 次正常接话和 20 次有效打断。使用同一页面的单调时钟，记录结束发言到首音、插话开始到停声、停声到闭口。记录每项的样本数、中位数、P95 及失败数。合成与相机失败时验证文字仍可使用。
4. 用 [验收标准](demo-development-baseline.md#8-demo-验收标准) 记录通过版本，切回上一次通过版本复测失败项。将实测环境、模型版本和冻结提交补到 [模型与验收记录](model-lock.md)。
