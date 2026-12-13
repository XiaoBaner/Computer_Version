# 本地部署与真实操作日志（中性偏置 / 校准分支）

> 追加日志，对应分支 `fix/vision-neutral-calibration`。

## 1. 环境

| 项 | 值 |
| --- | --- |
| 成员 | 王杰 |
| 日期 | 2026-12-10 |
| 操作系统 | Windows 11 家庭版 中文版 10.0.26200 |
| CPU / 内存 | AMD Ryzen 5 4600H / 15.4 GB |
| GPU | NVIDIA GeForce GTX 1650 Ti |
| Python / Node | 3.11.11 / v24.18.0 |
| 浏览器 | Microsoft Edge 158.0.4370.61 |
| 仓库分支 | `fix/vision-neutral-calibration` |
| commit SHA | `78a1ff8` + 本分支改动（未推送前为工作区状态） |

## 2. 安装

- 复用本机 `Computer_Version/.venv`（依赖已装）；本分支未新增依赖。
- 干净 clone 安装流程与已知网络问题见 `2026-12-08-windows-clean-clone-vision.md`，本次未重复。

## 3. 启动

```bash
.venv\Scripts\python.exe start-psyche.py --no-creds --no-open
```

- 端口：8421；首页 `http://127.0.0.1:8421/` → 302 → `/web/avatar-preview/index.html?live=1`
- 启动日志关键行：`Running on http://127.0.0.1:8421`；`GET / 302`、`GET /web/avatar-preview/index.html?live=1 200`

## 4. 真实操作

| # | 操作 | 实际 | 结果 |
| --- | --- | --- | --- |
| 1 | 首页 + bootstrap | 200；`features.vision_revision = 2` | 通过 |
| 2 | WebSocket `session.ready` → `input.text`（带 `input_id`） | 收到 `turn.cancel → turn.state → transcript → turn.state → reply.text`「我在听。」，无 `session.error` | 通过 |
| 3 | 发送 `affect_state` 帧 | 2 秒内 0 条 `session.error` | 通过 |
| 4 | 视觉回放对比 | 见 `vision/docs/neutral-bias-comparison.md`（两段录像、同一录像两次一致） | 通过 |
| 5 | 摄像头人工验证 | 未执行（需真人操作） | 未验证 |

## 5. 测试与契约

```bash
node --test vision/tests/*.test.mjs      # 163 passed / 0 failed
python -m pytest vision/tests -q         # 35 passed
python tools/replay_contract.py          # 5 场景 OK
node vision/tools/build_worker.mjs  # 重新生成 worker.classic.js（当时分支还没有 --check）
```

## 6. 日志与证据

- 回放对比表：`vision/docs/neutral-bias-comparison.md`
- 扫码参数扫描：`vision/tools/sweep_neutral_bias.mjs`（输出在终端，未落盘）
- 脱敏：无姓名/学号/联系方式/密钥；session_id 仅展示前 8 位。

## 7. 已知问题

- 真机录像里微笑帧仅约 2.4%，pilot 弱表情召回绝对值仍低（14.3%，未入库、不可复现）；
- 摄像头人工验证未做；
- 12 类扩类未做（等训练侧）。

## 8. 结论

- [x] 可一键启动
- [x] 至少一条真实操作通过（文字回复 + affect_state 接受）
- [x] 回放可复现（同一录像两次结果一致）
- [x] 日志已脱敏并提交
- [ ] 摄像头人工验证（未执行）