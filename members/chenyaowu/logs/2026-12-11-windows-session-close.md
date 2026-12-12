# 会话关闭与摘要删除复测

## 1. 环境

| 项 | 值 |
| --- | --- |
| 日期 | 2026-12-11 |
| 系统 | Windows 11 25H2（26200.9974） |
| 运行时 | Python 3.11.9、Node 24.16.0、Edge 158.0.4370.61 |
| 源码基线 | `4f0833cf723e43d9c2666b2fa7ec0b04e513b7b4` 加本 PR 改动 |
| 执行方式 | Codex 自动化运行，Windows 与浏览器操作待成员人工复核 |

## 2. 安装与启动

使用独立源码验证目录及已有项目虚拟环境。本轮没有新增依赖，未重新执行完整克隆和依赖安装。Flask 监听本机 `8421`，Edge 使用无头静音配置。浏览器验证使用内存 SQLite，未配置云端凭据。

```powershell
python start-psyche.py --no-creds --no-open
```

## 3. 自动化操作记录

| 操作 | 自动化记录 | 人工复核 |
| --- | --- | --- |
| Edge 建立 WebSocket、发送文字、调用关闭接口 | 收到内置回复，`DELETE /api/session/<session_id>` 返回 204 | 待复核 |
| Edge Web Audio 播放合成的 22050 Hz PCM | 仓库播放器依次回报 `started`、`ended` | 待复核 |
| WebSocket 断开后重连，再显式关闭 | 断线摘要可读取。显式关闭后摘要消失，旧 ID 拒绝重连，原页重新 bootstrap 取得新会话 | 集成测试断言通过 |
| 异步摘要刷新与重复关闭 | 已排队的刷新在关闭后执行，摘要仍为空。重复关闭返回 204，其他会话与已确认记忆保持原值 | 集成测试断言通过 |

## 4. 测试与契约

| 命令 | 结果 |
| --- | --- |
| `python -m pytest -q -rs --tb=short` | 714 通过，5 个需 NumPy 的可选测试跳过 |
| `python tools/replay_contract.py` | 5 个 v1 样例通过 |
| `python tools/replay_long_dialogue.py --set t5` | 7 例通过，3 分钟独白夹具只提交一轮 |
| `node --test`，按 CI 配置运行视觉和前端套件 | 175 项通过，含 12 项 `tests/web/*.mjs` |

## 5. 脱敏证据与范围

自动化浏览器输出节选，省略会话标识及页面内容。

```json
{"audio":{"sampleRate":22050,"feedback":["started","ended"]},"closeStatus":204,"connection":"online","browserErrors":0}
```

未使用个人音视频、真实服务密钥或实验室 TTS。浏览器测试覆盖软件播放链路，实体扬声器、实验室首包和停声实测留待人工复核。
