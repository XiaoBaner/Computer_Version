# 本人会话档案接口复测

| 项 | 值 |
| --- | --- |
| 日期 | 2026-12-11 |
| 系统 | Windows 11 25H2（26200.9974） |
| Python / Node / 浏览器 | 3.11.9 / 24.16.0 / Edge 158.0.4370.61 |
| 基线 | `4f0833cf723e43d9c2666b2fa7ec0b04e513b7b4` |
| 执行方式 | Codex 自动化运行，Windows 与浏览器操作待成员人工复核 |

本轮复用项目虚拟环境和独立源码验证目录，未重新执行完整克隆。使用内存 SQLite 和无头 Edge，无真实凭据或个人内容。

```powershell
python start-psyche.py --no-creds --no-open
```

启动端口为 `8421`。自动化从 Edge 查看默认同意状态、启用同意、创建新会话、发送测试文字、导出档案、关闭并撤回同意。脱敏输出节选：

```json
{"archive":{"listed":true,"turns":1,"close":204,"revoke":200,"after":404},"connection":"online","browserErrors":0}
```

| 验证 | 自动化结果 |
| --- | --- |
| `python -m pytest -q -rs --tb=short` | 713 通过，5 个缺 NumPy 的可选测试跳过 |
| `python tools/replay_contract.py` | 5 个契约样例通过 |
| Node 视觉和前端套件 | 175 通过 |
| 档案集成用例 | 覆盖默认关闭、跨身份隔离、敏感整轮排除、回执写入、跨次召回、删除后不召回、撤回后不追加 |

这份记录只保留用例状态及响应码，省略会话标识、测试句子和本机路径。话术 ID、版本、忠实度及机构侧授权待上游对接，浏览器操作待陈尧武人工复核。
