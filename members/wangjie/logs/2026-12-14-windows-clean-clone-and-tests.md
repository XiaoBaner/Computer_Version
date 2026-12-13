# 干净 clone 与可复现验证（中性偏置 · 2026-12-14）

> 本日志补 2026-12-10 pilot 日志的缺口：那次复用了作者本机 venv，**不算干净部署**。
> 本轮从零 clone，只跑仓库内命令，不使用仓库外的虚拟环境。

## 1. 环境

| 项 | 值 |
| --- | --- |
| 成员 | 王杰 |
| 日期 | 2026-12-14 |
| 操作系统 | Windows 11 家庭版 中文版 10.0.26200 |
| CPU / 内存 | AMD Ryzen 5 4600H / 15.4 GB |
| Node | v24.18.0 |
| Python（仅 demo 静态服务） | 系统 Python 3.10.0（stdlib，无第三方包） |
| 分支 / commit | `fix/vision-neutral-calibration` @ `c6832ec` |
| clone 位置 | `default-workspace/.clean-clone-2026-12-14`（在仓库外） |

## 2. 干净 clone

```bash
git clone --branch fix/vision-neutral-calibration <本地仓库> .clean-clone-2026-12-14
cd .clean-clone-2026-12-14
git rev-parse --short HEAD     # c6832ec
```

- 没有复制 `vision/runtime/models/`、`vision/recordings/`、`node_modules`、`.venv`；
- 只使用 clone 内的文件。

## 3. 测试（clone 内直接跑）

```bash
node --test vision/tests/*.test.mjs
# → 171 passed / 0 failed
```

可复现对照（fixture 已入库）：

```bash
node vision/tools/make_weak_fixture.mjs   # 可重新生成
node vision/tools/compare_neutral_bias.mjs
# 中性率（全 states） 22.6% → 12.5%
# 未确定率            74.8% → 85.2%
# 弱表情召回           0.0% → 0.0%
# 同一录像两次回放一致 ✅
```

## 4. 启动与页面

```bash
"C:\Program Files\Python310\python.exe" vision/tools/serve.py --port 8446
```

| 请求 | 结果 |
| --- | --- |
| `GET /vision/runtime/demo.html` | **HTTP 200**，32868 字节 |
| `GET /vision/runtime/emotion.js` | **HTTP 200**，含 `candidateResetMs` |

服务仅用 Python 标准库（`http.server`），不需要 Flask/Pillow/dashscope，
因此干净 clone 可直接启动；这与主应用 `start-psyche.py`（需要 Flask 等）不同。

## 5. 明确阻塞

- **摄像头人工操作未执行**：需要真人面对摄像头完成校准与表情动作，Agent 无法代替；
  2026-12-10 的 pilot 是在作者本机完成的，但**不在干净 clone 环境**，不能算本 PR 的部署证据。
- 因此本 PR 不声称“摄像头路径已验证”；只声称：
  - 干净 clone 可启动 demo 服务；
  - 仓库内 fixture 的对照数字可复现；
  - 单元测试覆盖断帧重置、4 Hz 标签机会、默认值不变、`+calib` 标注。

## 6. 生成物说明（--check）

本分支**没有** `build_worker --check`（该能力在 #29，CI 步骤在 #40）。本轮的替代核验：

```bash
node vision/tools/build_worker.mjs   # 连续执行两次
# 两次输出 worker.classic.js 的 SHA1 一致（手工记录）
```

- 2026-12-10 日志里“生成物与源一致”的命令已删除，避免引用不存在的功能；
- 合并 #29 后可直接用 `--check`。

## 7. 数据与隐私

- 真机录像**未入库**（`vision/recordings/` 被忽略，且属个人面部数据，未取得入库同意）；
- 入库的是**合成 fixture** `vision/tests/fixtures/weak-expression.jsonl`（12 个 AU 值、无画面）；
- 日志与证据不含姓名、学号、联系方式。

## 8. 结论

- [x] 干净 clone 可运行测试（171 项）
- [x] 干净 clone 可启动 demo 服务（HTTP 200）
- [x] 对照数字可由仓库内 fixture 复现
- [ ] 摄像头人工验证（**阻塞**，需真人操作；不在本环境声称通过）
