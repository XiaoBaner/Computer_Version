# 照片生成数字人 · 本地部署与操作记录

## 1. 环境

| 项 | 值 |
| --- | --- |
| 成员 / 日期 | 陈尧武，2026-12-20 |
| 系统 | Windows 11，10.0.26300 |
| CPU / 内存 | AMD Ryzen 9 6900HX，系统可见约 15 GiB |
| 图形 | Edge 无头测试使用 SwiftShader，未测硬件帧率 |
| Python / Node / 浏览器 | 3.11.9 / 24.16.0 / Edge 159 |
| 分支 / 基线 | feat/avatar-auto-portrait，main 的 27da8932ad77f995ed293119516ec78086106a9c 加本次修改 |

## 2. 安装

从基线独立解压目录验证，复用已有的隔离 Python 环境，未重新安装全部依赖。模型使用已有下载缓存，安装耗时未计。

```powershell
python -m pip check
python tools/setup_photo_fit.py --cache ../.avatar-tools
```

离线缓存需包含安装脚本列出的三个原文件。全新部署先按项目要求安装 Python 依赖，然后运行 `python tools/setup_photo_fit.py`。脚本校验 SHA-256 并写入忽略目录。此次校验通过，未提交文件包或模型。

## 3. 启动

```powershell
python start-psyche.py --offline --no-open --port 8489
```

本机服务启动成功，Edge 打开 http://127.0.0.1:8489/user，WebSocket 会话连接成功。

## 4. 真实操作

临时浏览器配置，使用项目自带的虚构人物素材。通过页面文件输入控件、动作按钮和会话表单自动化操作。

| 操作 | 预期 | 实际 | 结果 |
| --- | --- | --- | --- |
| 选择带背景的 JPG 和透明 PNG | 自动生成，无需编辑 | 弹窗关闭，人物可见，连续帧变化，默认动作层没有遮挡 | 通过 |
| 预览动作，切换至默认再切回 | 人物可继续显示 | 面部区域可见，切回成功 | 通过 |
| 用损坏的 JPG 替换 | 失败保留原角色 | 页面提示错误，照片角色仍选中 | 通过 |
| 移除或刷新 | 恢复之前的默认角色 | 两种操作后均回到默认，未调用旧上传接口 | 通过 |
| 发送一条文字消息 | 同轮回复 | 收到与输入同一轮的 reply.text，检查 390 × 844 视口 | 通过 |

## 5. 测试与契约

- `python tools/replay_contract.py` 五组通过。
- `python -m pytest -q -rs` 1460 通过，6 跳过（缺少可选 torch / numpy）。
- `node --test --test-concurrency=2` 指定 tests、vision 下所有 *.test.mjs，433 通过。初次与浏览器并跑时 vision/tests/emotion-async.test.mjs 的 150 ms 用例超时，单文件复测 5 项通过，未修改该测试。
- `node vision/tools/build_worker.mjs --check` 一致。

## 6. 日志与证据

本机测试目录的 py.log、node2.log 和 browser.log 结果摘录如下。已省略机器路径、临时会话信息。仅提交文字记录，截图留在本地。

```text
1460 passed, 6 skipped in 67.91s (0:01:07)
ℹ tests 433
ℹ pass 433
ℹ fail 0
passed
```

## 7. 已知问题与复现

- 未配置模型时选择照片会提示安装。需要支持 WebGL 2 的浏览器。正面单图仅支持有限角度，复杂背景和遮挡会影响轮廓。
- 未使用真实麦克风、摄像头或实验室语音服务，未在实体手机上测帧率。动作预览和文字收发不代表真实语音同步已验收。

## 8. 结论

- [x] 本地启动及照片生成、切换、移除、文字收发通过
- [x] 日志脱敏，未提交个人照片、密钥、音视频、模型、虚拟环境或运行目录
- [ ] 全新机器联网安装和真人语音体验待复测
