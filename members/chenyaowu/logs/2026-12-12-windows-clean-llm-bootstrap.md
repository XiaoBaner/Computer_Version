# Windows 干净环境复测（PR #28，模型配置启动）

| 项 | 值 |
| --- | --- |
| 日期 | 2026-12-12 |
| 系统 / 运行时 | Windows 11 25H2、Python 3.11.9、Node 24.16.0、Microsoft Edge 158.0.4370.61 |
| 复测源码 | `747b1d179b426d566a2b59b9aa476df42aa2c682`，从上游固定 PR 引用检出的全新独立工作树，424 个受跟踪文件 |
| 执行方式 | Codex 在新工作树启动 Flask 和独立无头 Edge，人工复核待完成 |

## 干净安装与启动

使用 `git clone --no-checkout --filter=blob:none`、`git fetch refs/pull/28/head:refs/verify/28` 和 `git worktree add --detach`。GitHub 缺少对象通过 API 下载，逐个校验 Git blob SHA 后导入，完整检出。启动前工作树无编辑。

从 Python 3.11.9 创建此 PR 专用新 venv。依赖用仓库锁定 requirements 下载到本地 wheel 目录，再使用 `pip install --no-index --find-links=<wheel 目录> -r requirements-live.txt -r requirements.txt` 安装。复测前核对两份 requirements 与该提交字节一致，安装耗时 14.9 秒，`pip check` 输出 `No broken requirements found.`。

```powershell
python start-psyche.py --no-creds --no-open
```

新 venv 解释器启动，实际服务端口 `8421`。数据库使用 `:memory:`，独立 Edge 配置，无真实凭据和个人数据。

## 自动化操作与回归

先后使用仅 `LLM_*` 的本机模拟模型及无模型配置启动。前者走生成和审核两次请求，Edge 收到模拟回复；后者收到内置回复。两次首次 HTTP 200 分别为 983 ms、734 ms，均无页面 JavaScript 异常。

```json
{"localModel":{"requests":["model-fixture","review-fixture"],"messageReply":"pass","decision":"approved"},"builtIn":{"messageReply":"pass","decision":"fixture"}}
```

- `python -m pytest -q -rs --tb=short` 输出 624 通过、4 个缺 NumPy 的可选测试跳过。
- `python tools/replay_contract.py` 通过全部 5 个样例。

只保留服务状态、测试数字和响应码。会话标识、测试正文和本地路径已省略。

## 人工复核

待完成 陈尧武本人启动 Windows 版本、在 Edge 发送文字并确认回复，或取得项目负责人书面豁免。
