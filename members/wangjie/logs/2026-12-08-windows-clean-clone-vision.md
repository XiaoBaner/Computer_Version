# 本地部署与真实操作日志

## 1. 环境

| 项 | 值 |
| --- | --- |
| 成员 | 王杰 |
| 日期 | 2026-12-08 |
| 操作系统 | Windows 11 家庭版 中文版 10.0.26200 |
| CPU / 内存 | AMD Ryzen 5 4600H with Radeon Graphics / 15.4 GB |
| GPU（如有） | NVIDIA GeForce GTX 1650 Ti |
| Python | 3.11.11 |
| Node（如用到前端构建） | v24.18.0 |
| 浏览器 | Microsoft Edge 158.0.4370.61 |
| 仓库分支 | `feat/vision-classifier-error-wiring` |
| commit SHA | `fa3f17e`（本条日志随后续提交一起入库） |

## 2. 干净安装

```bash
# 工作区根目录，克隆到仓库之外的新目录（不在本仓库内，避免 .venv 入库）
git clone <本地仓库路径> .clean-clone-20261208
cd .clean-clone-20261208
git checkout feat/vision-classifier-error-wiring
python -m venv .venv
.venv\Scripts\python.exe -m pip install -r requirements-live.txt
```

- 安装耗时：**未完成**。默认 PyPI 源 13 分钟无任何下载进度（进程 0% CPU），改用阿里云镜像重试，
  同样在 `dashscope` 解析阶段停滞（单包 Flask 在镜像下 3 秒装完，故排除网络整体不可用）。
- 是否报错：pip 未报错，只是长时间无进展，最终手动终止（exit code 非 0 为终止所致）。
- 报错原文（脱敏）：无（无异常输出，仅停滞）。
- 解决方式：改为**按包单独安装**（等价于 `requirements-live.txt` 的运行时部分）：
  - `Flask==3.1.2`：成功，约 3 s
  - `flask-sock==0.7.0`、`simple-websocket==1.1.0`：成功，约 3 s
  - `dashscope==2.1.2`：**未安装**（同样停滞）。启动脚本提示"未安装 dashscope，云端对话/TTS 不可用；
    页面仍可用内置短句"，故不影响本轮视觉验证。
- 验证：`import flask, flask_sock, simple_websocket` 全部成功（flask 3.1.2）。

> 说明：这是本机网络对批量安装的问题，不是仓库缺依赖；`requirements-live.txt` 本身可解析。

## 3. 启动

```bash
.venv\Scripts\python.exe start-psyche.py --no-creds --no-open
```

- 实际端口：8421
- 打开地址：`http://127.0.0.1:8421/`（302 → `/web/avatar-preview/index.html?live=1`）
- 启动是否成功：**是**，HTTP 200，页面标题「普绪喀」
- 启动日志关键行（脱敏）：

```text
正在加载应用与语音模型，首次启动可能需要十几秒…
对话与 TTS：未提供凭据，使用内置短句；页面仍可正常交互
 * Serving Flask app 'app'
 * Running on http://127.0.0.1:8421
127.0.0.1 - - "GET / HTTP/1.1" 302 -
127.0.0.1 - - "GET /web/avatar-preview/index.html?live=1 HTTP/1.1" 200 -
```

## 4. 真实操作

> 说明：本轮用脚本完成"页面级"真实交互（建立会话 cookie → bootstrap → WebSocket 握手 → 发消息 → 收回复），
> 不是只跑单元测试。摄像头部分无法脚本化，见第 7 节。

| # | 操作 | 预期 | 实际 | 结果 |
| --- | --- | --- | --- | --- |
| 1 | 打开首页 `/` | 建立会话并跳转联调页 | HTTP 200，302 到 `index.html?live=1`，拿到 `session` cookie | 通过 |
| 2 | `GET /api/session/bootstrap` | 返回 session_id 与 features | `features = {asr:false, memory:true, tts:false, vision:true, vision_revision:2}` | 通过 |
| 3 | WebSocket 首帧 `session.ready` | 建立逻辑会话 | 服务端回 `turn.state` 与欢迎语 | 通过 |
| 4 | 发送 `input.text`（带 `input_id`） | 收到针对该输入的回复 | `turn.cancel → turn.state → transcript → turn.state → reply.text`，回复文本「我在听。」，无 `session.error` | 通过 |
| 5 | 发送一条 `affect_state` 过程量帧 | 服务端按 `vision_revision=2` 接受 | 2 秒内无 `session.error`（0 条） | 通过 |
| 6 | 打开摄像头，观察视觉面板 | 面板更新 | **未执行**（需人工操作，见第 7 节） | 未验证 |

其他操作：`GET /health` 返回 `{"status":"ok","v":1}`。

> 附带发现：`input.text` 的必填字段是 `input_id`，不是 `seq`；只发 `seq` 会被服务端以
> `INVALID_EVENT` 拒绝（本轮第一次尝试即如此，修正后通过）。浏览器页面本身发送的是 `input_id`。

## 5. 测试与契约

干净 venv（`.clean-clone-20261208/.venv`，仅装 live 运行时依赖）：

```bash
.venv\Scripts\python.exe tools/replay_contract.py
```

- 结果：**5 个场景全部 OK**（opening-interrupt / text-and-memory / visual-practice / tts-fallback / voice-switch）。

```bash
.venv\Scripts\python.exe -m pytest -q
```

- 结果：**收集失败**，`vision/training/test_training.py` 需要 Pillow（`No module named 'PIL'`）。
  `pip install Pillow==11.3.0` 在本机网络下同样停滞（>5 分钟无进展），故未能在干净 venv 内跑完整 pytest。
- 是否与本次改动相关：**无关**。该缺口是干净 venv 缺测试依赖，不是本 PR 的视觉改动。
- 开发 venv（`Computer_Version/.venv`）里同一套测试：
  - `node --test vision/tests/*.test.mjs` → **171 项全部通过**
  - `python -m pytest vision/tests -q` → **35 项通过**
  - `node vision/tools/build_worker.mjs --check` → 生成物与源一致

## 6. 日志与证据

- 终端日志：本轮命令输出已摘录于第 2–5 节；完整会话在本地终端，未入库。
- 浏览器控制台日志：本轮未用浏览器交互（脚本完成），无控制台日志。
- 截图 / 录屏：无（本轮为接口级真实交互；摄像头人工验证未做，故不提供截图，避免伪造）。
- 脱敏说明：日志中无姓名、学号、联系方式、密钥、token、个人音视频；`session_id` 为随机值，
  已按前 8 位截断展示。

## 7. 已知问题与复现

- **摄像头链路未验证**：需要在有摄像头的机器上人工打开页面、授权、观察「视觉面板 / 过程量」是否更新，
  再依次测正脸、侧脸、低头、遮挡、离开画面、低光照，确认低质量时线索清空。
  本轮没有做，**不写成通过**。
- `dashscope` 未安装：云端对话与 TTS 不可用，页面走内置短句（启动脚本已提示）。复现：直接启动即可看到提示。
- ASR 不可用：启动日志 `ASR 预加载失败，当前不能语音输入`（未装 ASR 依赖）。
- 批量 `pip install -r requirements*.txt` 在本机网络下停滞：可改为逐包安装；不影响仓库本身。

## 8. 结论

- [x] 干净 clone 可创建 venv 并安装运行时依赖（逐包安装方式；批量安装受本机网络限制）
- [x] 可一键启动（`start-psyche.py`，端口 8421）
- [x] 至少一条真实操作通过（发消息收到回复；另验证 affect_state 被接受）
- [x] 日志已脱敏并提交（本文件）
- [x] 没有提交密钥、个人音视频、数据集、模型权重、`instance/`、`.venv/`
- [ ] 干净 venv 内完整 pytest（缺 Pillow，安装停滞；开发 venv 已通过）
- [ ] 摄像头人工验证（未执行）