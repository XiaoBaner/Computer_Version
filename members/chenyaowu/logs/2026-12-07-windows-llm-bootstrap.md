# Windows 启动与对话模型配置复测

## 1. 环境

| 项 | 值 |
| --- | --- |
| 成员目录 | `members/chenyaowu/` |
| 执行方式 | Codex 自动化执行；Windows 启动及 Edge 操作均待陈尧武人工复核 |
| 日期 | 2026-12-07 |
| 操作系统 | Windows 11 25H2（26200.9974） |
| CPU / 内存 | AMD Ryzen 9 6900HX / 约 15 GiB 可见内存 |
| GPU | 复测使用 Edge 无 GPU 模式 |
| Python | 3.11.9 |
| Node | 24.16.0 |
| 浏览器 | Microsoft Edge 158.0.4370.61（无头模式） |
| 仓库分支 | 上游 `main` 加本 PR 补丁 |
| 基线 commit | `bba8422632e3a526f010f5d0985c6ee30a116804` |

## 2. 干净安装

```powershell
git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=40 clone --depth 1 --single-branch --branch main --progress https://github.com/XiaoBaner/Computer_Version.git <验证目录>
python -m venv .task-team-venv
.task-team-venv/Scripts/python.exe -m pip install --disable-pip-version-check -r <来源目录>/requirements-live.txt -r <来源目录>/requirements.txt
```

- 浅克隆途中连接断开，终端报 `RPC failed; curl 18` 和 `fatal: early EOF`。复测使用独立源码目录，从 GitHub 固定提交补齐联调源码，保留了音频制作素材等与本次复测无关的缺项。
- 新虚拟环境的依赖安装成功。安装使用的两份 requirements 与复测基线逐字节一致。安装耗时未单独计时。

## 3. 启动

```powershell
python start-psyche.py --no-creds --no-open
```

两次均使用新虚拟环境和独立 Edge 配置，记忆库设为 `:memory:`。首轮清除外部模型配置，次轮仅设置 `LLM_BASE_URL`、`LLM_MODEL` 和 `LLM_REVIEW_MODEL`，指向回环地址的模拟服务。

- `8421` 被占用，入口自动选用 `8422`。两次 HTTP 均返回 200，网页 WebSocket 均显示在线。
- 页面 `http://127.0.0.1:8422/web/avatar-preview/index.html?live=1`

## 4. 自动化浏览器操作记录（待人工复核）

| # | 操作 | 预期 | 实际 | 结果 |
| --- | --- | --- | --- | --- |
| 1 | 在 Edge 新建会话并提交文字，环境无模型配置 | 收到内置回复 | 页面显示新回复，服务端决策为 `fixture` | 待复核 |
| 2 | 在 Edge 新建会话并提交文字，仅设置 `LLM_*` | 模拟模型生成后由审核模型判断，再显示回复 | 服务先收到生成请求再收到审核请求，网页出现审核通过的模拟回复 | 待复核 |
| 3 | 打开开发者检查窗，查看连接和视觉契约 | 显示已连接及协商版本 | 连接在线，视觉契约版本为 2，默认相机关闭 | 待复核 |

自动化 WebSocket 跟踪记录显示 `input.text` 的 `input_id` 出现在对应的 `turn.state`，同一轮 `reply.text` 带有匹配的 `session_id`、`turn_id` 和独立 `sentence_id`。两次浏览器均未捕获 JavaScript 未处理异常。

## 5. 测试与契约

| 命令 | 结果 |
| --- | --- |
| `python -m pytest -q -rs --tb=short` | 624 通过，4 个可选视觉训练测试因缺少 NumPy 跳过 |
| `python tools/replay_contract.py` | 5 个样例通过 |
| `node --test`，按 CI 配置运行 `vision/tests/`、`tests/` 和 `tests/web/` 的 `.test.mjs` | 171 通过 |

修复前，新增回归用例中的 `LLM_*` 单独配置场景失败。修复后该用例与旧变量、双配置优先级、不完整配置、显式禁用用例均通过。

## 6. 日志与证据

服务端关键行节选（有配置与无配置分别摘录）

```text
对话提供方：未配置（使用内置短句）
对话决策：fixture
对话提供方：已配置
对话决策：approved
```

浏览器复测记录了连接结果、协商版本、事件类型和标识匹配状态。本文件只保留脱敏节选，省略本机路径、会话标识和原始帧。未截图、录屏或使用真实密钥。

## 7. 已知问题与复现范围

- 只配置 `LLM_BASE_URL` 和 `LLM_MODEL` 时，旧 Flask 入口会跳过适配器；本 PR 修复。`--no-creds` 仍只控制 CSV，Flask 日志负责报告对话提供方的实际配置状态。
- 完整干净克隆未验证。此次复测覆盖 Windows 的 Python 启动入口、本地模拟模型和文字会话。macOS、外部模型服务、实体摄像头、麦克风和语音播报待复测。

## 8. 结论

- [x] 新虚拟环境可以安装依赖
- [ ] 人工复核：Python 启动入口可运行
- [ ] 人工复核：Edge 两种文字会话通过
- [x] 日志已脱敏
- [ ] 完整干净克隆与实体设备复测
