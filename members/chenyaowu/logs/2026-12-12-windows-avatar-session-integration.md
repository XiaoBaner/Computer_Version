# Windows 用户页与会话关闭、档案接口联调

2026-12-12，Windows 11，Python 3.11.9，Node 24.16.0，Edge 158。Codex 自动化执行，使用虚构文字、独立无头浏览器配置和内存数据库。未使用真实用户数据、麦克风、摄像头或云端模型。成员人工确认及独立评审待完成。

## 版本与复现

- 基线为 main `4f0833c`。在新目录解压 [#38](https://github.com/XiaoBaner/Computer_Version/pull/38) 的 `98ed35b`，取 [#36](https://github.com/XiaoBaner/Computer_Version/pull/36) 的 `6af59cb` 和 [#37](https://github.com/XiaoBaner/Computer_Version/pull/37) 的 `59cdbbf` 相对基线的改动。源码由 Git 固定提交导出，统一使用 LF 比较。
- #36 与 #37 原本都在 `test_memory_http_lifecycle_and_isolation` 后新增测试，三方合并有一处冲突。本次只将 #37 的 `test_archive_http_and_websocket_lifecycle` 整体移到该测试之前，文件 Git blob 为 `796a2808b67a6eb3815346430886275d29c4af42`。内容和断言不变。按 #38、#36、调整后的 #37 顺序对重叠文件执行 `git merge-file`，全部自动合并。仅本地联调，未合入主分支。
- 联调目录新建 venv，使用本地 wheel 缓存和两份 requirements 安装，`python -m pip check` 通过。启动时使用临时签名密钥、`PSYCHE_MEMORY_DB=:memory:` 和内置短句。

```powershell
python -m pip install --no-index --find-links=<wheel目录> -r requirements-live.txt -r requirements.txt
python -m pytest -q -rs --tb=short
python tools/replay_contract.py
node --test "vision/tests/*.test.mjs" "tests/*.test.mjs" "tests/web/*.test.mjs"
python start-psyche.py --no-open --no-creds
```

三项改动联调时 Python 726 通过、5 项缺 NumPy 跳过，Node 185 通过，契约回放 5 例通过。启动地址为 `http://127.0.0.1:8421/user`，首次 HTTP 200 用时 2511 ms。

## 共享入口和真实接口

- 核对 #38 的 Flask 入口、启动器、README 与一键启动文档。启动器输出 `/user`。访问 `/` 和 `/user` 最终进入 `?live=1&ui=user`，`/demo` 进入 `?live=1` 且可打开开发参数，`/integration` 可用，四个入口最终均为 HTTP 200。
- 在用户页等待 WebSocket 连接，发送虚构文字并收到回复，点击“结束对话”。记录浏览器实际 HTTP 请求，再用同一身份尝试以旧 ID 建立新 WebSocket。重开后核对会话 ID 变化和旧文字清除。
- 默认不授权时，读取同意状态返回 200，未发出关闭档案的 POST，删除会话返回 204，查询该档案返回 404。
- 通过同源 PATCH 开启同意后，新开一轮会话重复操作。读取同意状态返回 200，关闭档案 POST 和删除会话 DELETE 均返回 204。导出含 1 轮且 `closed_at` 有值。撤回同意后导出返回 404。
- 两种状态下，关闭请求均未携带正文，旧 ID 均得到 `SESSION_EXPIRED`。重开无上轮测试文字。结束前后检查当前域的 sessionStorage、localStorage 均未发现测试原文。浏览器运行时异常为 0。

## 分支单独复测

- 单独解压 #38，复用其专用 venv，页面路由 11 项和前端隐私 5 项通过。Edge 实际点击结束时清屏，明确提示服务端暂不支持关闭，无额外 API 请求，浏览器存储未发现测试原文。
- 单独解压 #37 并应用上述测试移动，复用 #37 专用 venv。首次全量运行在 Windows 的 `test_stalled_tls_handshake_returns_before_socket_timeout` 遇到 `0xc0000008` 进程异常。单独执行 `python -m pytest tests/conversation/test_provider.py -k stalled_tls_handshake -q` 得到 2 通过，随后不排除任何用例全量重跑 713 通过、5 项缺 NumPy 跳过。未修改 TLS 实现，偶发异常原因未确认。

本记录只覆盖上述版本的入口、文字和关闭流程。真机长语音、打断、负责人确认及非作者人工验收仍待完成。已省略真实路径、会话标识和测试正文。
