# 2026-12-12 Windows 用户页结束对话复测

基于 [PR #38 首次提交](https://github.com/XiaoBaner/Computer_Version/commit/a7e16c85ab966916d73f2e846c4271901db6b4ef) 的源码导出，在独立目录应用本次修改。沿用 12 月 11 日为该 PR 新建的 Python 3.11.11 环境，使用隔离 SQLite 和内置短句。此次没有重装依赖。此前日志中的标签页历史行为已取消。

## 操作与结果

在 Windows 本机运行 `python start-psyche.py --host 127.0.0.1 --port 58638 --no-open --no-creds`，用内置浏览器访问 `/user`。

1. 等到「会话已连接」，发送虚构的笔记本整理计划，展开「本次对话记录」。开场白、输入和回复均可见，页面没有历史会话入口。
2. 点击「结束对话」。输入字幕、对话列表和发送入口消失。页面提示本页已结束，当前服务暂不支持关闭服务端会话。
3. 点击「重新开始」，再次展开记录。只显示新开场白，没有上一轮输入和回复。浏览器本次检查未见控制台 error。
4. 测试结束后关闭临时服务。未使用真实个人对话、麦克风或摄像头。

## 自动化复测

| 命令 | 结果 |
| --- | --- |
| `python -m pytest -q` | 723 项通过、5 项跳过，耗时 61.78 秒。没有排除测试。上次异常的两项 TLS 握手中断用例单独复跑也都通过，未修改 TLS 代码，偶发原因尚未定位。 |
| `node --test --test-reporter=spec "tests/web/*.mjs" tests/vision_device_epoch.test.mjs tests/vision_panel.test.mjs` | 29 项通过，含 5 项用户页隐私与关闭回归。 |
| `python tools/replay_contract.py` | 5 个场景通过。 |

## 验证边界

- 用户页不再读写浏览器历史会话。测试拦截两种 Web Storage 的访问，并检查会话更换、重复结束和迟到事件。
- 基线没有 [会话关闭接口](https://github.com/XiaoBaner/Computer_Version/pull/36) 或 [归档接口](https://github.com/XiaoBaner/Computer_Version/pull/37)。浏览器实测覆盖缺少接口时的本地结束。服务端能力开关和支持接口时的请求通过替身验证，未将替身结果计入后端联调。待两个接口落地后复核摘要和归档状态。
- ASR 预热失败，测试未启用真实 TTS。三分钟真机独白、完整长回复播报和插话后 300 毫秒内停声仍待与王皓共同实测。
- 「为什么这样说」只有空态。逐轮依据、共享文件负责人确认、非作者批准和 macOS 前端实测待补。
