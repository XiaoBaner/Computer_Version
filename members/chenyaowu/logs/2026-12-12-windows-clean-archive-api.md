# Windows 干净环境复测（PR #37，档案同意与撤回）

| 项 | 值 |
| --- | --- |
| 日期 | 2026-12-12 |
| 系统 / 运行时 | Windows 11 25H2、Python 3.11.9、Node 24.16.0、Microsoft Edge 158.0.4370.61 |
| 复测源码 | `5c9d70e111f14827362958e142b160c2a80e3108`，从上游固定 PR 引用检出的全新独立工作树，476 个受跟踪文件 |
| 执行方式 | Codex 在新工作树启动 Flask 和独立无头 Edge，人工复核待完成 |

## 干净安装与启动

使用 `git clone --no-checkout --filter=blob:none`、`git fetch refs/pull/37/head:refs/verify/37` 和 `git worktree add --detach`。GitHub 缺少对象通过 API 下载，逐个校验 Git blob SHA 后导入，完整检出。Git 显示两个现有批处理文件的换行提示，文件原始 Git blob SHA 与提交一致，无内容差异。

从 Python 3.11.9 创建此 PR 专用新 venv。依赖用仓库锁定 requirements 下载到本地 wheel 目录，再使用 `pip install --no-index --find-links=<wheel 目录> -r requirements-live.txt -r requirements.txt` 安装。复测前核对两份 requirements 与该提交字节一致，安装耗时 14.5 秒，`pip check` 输出 `No broken requirements found.`。

```powershell
python start-psyche.py --no-creds --no-open
```

新 venv 解释器启动，实际服务端口 `8421`。数据库使用 `:memory:`，独立 Edge 配置，无真实凭据和个人数据。

## 自动化操作与回归

Edge 在新会话打开存档功能后发送测试文字，档案列表包含该会话，导出为 1 轮。关闭返回 204，撤回返回 200，随后导出返回 404。首次 HTTP 200 为 2347 ms。集成测试另验证隔离、删除后不召回和撤回后不追加。

```json
{"connection":"online","messageReply":"pass","archive":{"listed":true,"turns":1,"close":204,"revoke":200,"after":404},"browserErrors":0}
```

- `python -m pytest -q -rs --tb=short` 输出 713 通过、5 个缺 NumPy 的可选测试跳过。
- `python tools/replay_contract.py` 通过全部 5 个样例。

只保留服务状态、测试数字和响应码。会话标识、测试正文和本地路径已省略。

## 人工复核

待完成 非作者成员独立复核同意、文字会话、导出、关闭和撤回。
