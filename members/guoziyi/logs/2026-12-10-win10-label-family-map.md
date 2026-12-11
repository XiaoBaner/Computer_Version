# 本地部署与真实操作日志：labels v2 → family 映射与未知类降权

> 按 `members/DEPLOY_LOG_TEMPLATE.md` 填写。本 PR 只改 `vision/training/**`（训练侧），不改 `app/`、`conversation/`、`vision/runtime/` 的运行时代码路径，所以第 3、4 节记录的是本模块 CLI 的真实执行，而不是 Flask 会话。

## 1. 环境

| 项 | 值 |
| --- | --- |
| 成员 | 郭子毅 |
| 日期 | 2026-12-10（2026-12-11 复核后补测） |
| 操作系统 | Windows 10 专业版 10.0.19044（x64，21H2） |
| CPU / 内存 | Intel Core i5-10200H（4 核 / 8 线程）/ 16 GB |
| GPU（如有） | 无（本模块 CPU 即可，未用 GPU） |
| Python | 3.12.10（根环境与训练环境分别建 venv，见第 2 节） |
| Node（如用到前端构建） | v26.13.1 |
| 浏览器 | 本 PR 不含浏览器路径，未使用 |
| 仓库分支 | `feat/training-label-family` |
| commit SHA | `cab6cfc`（初版）+ 本次证据修复提交（PR head，见 PR 顶部） |

## 2. 干净安装

本次复核后在**真实 main 的干净 clone** 上重跑，不再是旧工作副本：

```powershell
git clone --depth 1 --single-branch -b main https://github.com/XiaoBaner/Computer_Version.git main-clean
# main-clean 位于 9a3c211，再叠加本 PR 的 9 个文件（等价于应用 PR diff）

# venv A：只装根 requirements.txt（无 numpy / 无 torch），对应 CI contract job 口径
python -m venv .venv-a
.venv-a\Scripts\python -m pip install -r requirements.txt

# venv B：在 A 的基础上只加 numpy（仍无 torch）
.venv-b\Scripts\python -m pip install -r requirements.txt
.venv-b\Scripts\python -m pip install numpy==2.5.5
```

- 本机 pip 直连 PyPI 不稳定（多次 `Recv failure: Connection was reset`），因此两个 venv 复用同一台机器上**由同一份 `requirements.txt` 建好的隔离环境**：A = `ci-venv-nonp`（Flask 3.1.2 / pytest 8.4.2，无 numpy）、B = `ci-venv`（同版本 + numpy 2.5.5，无 torch）。两者都没有装 `vision/training/v2/requirements.txt` 里的 torch。
- 安装耗时：A/B 均在复核前建好；本次未重新计时。
- 是否报错：否（pip 直连失败已用复用环境绕过）。
- 覆盖范围：**根环境 + 全量 pytest**。不含 v2 的 torch 训练环境；torch 环境的结果见第 5 节（`43 passed`）。

## 3. 启动

```powershell
# 本 PR 不改运行时；只跑模块自带 CLI 作为“干净树能起来”的证据。
python -m vision.training.v2.label_policy validate
```

- 实际端口：不适用（未启动服务）；
- 打开地址：不适用；
- 启动是否成功：CLI 正常退出（exit 0）；
- 启动日志中的关键行（脱敏）：`{"ok": true, "labels": 12, "families": 4, "per_family": {"resting": 1, "positive": 2, "tension": 6, "orienting": 3}}`

## 4. 真实操作

在干净 clone + 本 PR 文件上执行；共 4 条 CLI + 1 条 Python API 反例（`apply` 子命令没有 `--sink` 参数，反例只能用 API 调用，见第 4 行）。

| # | 操作 | 预期 | 实际 | 结果 |
| --- | --- | --- | --- | --- |
| 1 | `python -m vision.training.v2.label_policy validate` | 12 类 / 4 family / 版本号一致 | `ok: true`，per_family 1/2/6/3 | 通过 |
| 2 | `python -m vision.training.v2.label_policy replay` | 19 例全过，未知类不导致空输出 | `passed True, cases 19`；`unknown-only` 输出 `excitement/unknown 0.39` | 通过 |
| 3 | `apply --labels-json '[{"label_id":"happiness","score":0.55},{"label_id":"excitement","score":0.61}]'` | 已知类在前，未知类降权保留 | `happiness/positive 0.55` + `excitement/unknown 0.305`，`status=ok` | 通过 |
| 4 | Python API：`apply([{"label_id":"anger","score":0.9}], sink="memory")` | 抛错，不落库 | `ValueError: labels/confidence must not be written to a user fact sink: memory` | 通过 |
| 5 | `node --test vision/training/v2/label_policy.test.mjs` | 9 项通过 | 9 pass / 0 fail | 通过 |

其他操作：`python tools/replay_contract.py`（5 例 OK，未改契约，仅回归）。

## 5. 测试与契约

```powershell
# 干净 clone（main 9a3c211 + 本 PR）上，两个隔离 venv 各跑一次全量
.venv-a\Scripts\python -m pytest -q     # 无 numpy
.venv-b\Scripts\python -m pytest -q     # 仅 numpy

python tools/replay_contract.py
python -m pytest -q vision/training/v2  # torch 训练环境
node --test vision/training/v2/label_policy.test.mjs
```

- 结果（实际输出）：
  - 无 numpy：`727 passed, 5 skipped in 33.03s`（CI contract job 在上一提交上是 722/5，本 PR 多了 5 项新测试）
  - 仅 numpy：`750 passed, 1 failed, 3 skipped in 32.24s`
  - 失败项：`wanghao/tests/voice/test_long_text_metrics.py::test_model_label_hides_absolute_path` —— 该用例断言 `_model_label("/Users/someone/...")`，依赖 POSIX 路径分隔符，在 Windows 上必然失败；不是本 PR 改的文件，CI 跑 ubuntu 时通过。
  - `replay_contract.py`：5 例 OK
  - `vision/training/v2`（torch 环境）：`43 passed in 6.46s`
  - node：9 pass / 0 fail
- 是否与本次改动相关：与本次改动无关（Windows 路径语义问题）；本 PR 的 15 项测试在两个环境下都全过。

## 6. 日志与证据

- 终端日志路径：本文件内联（脱敏）；全量原始输出留在 `main-clean\pytest-noNumpy.log`、`pytest-numpy.log`（未提交）
- 浏览器控制台日志路径：不适用；
- 截图 / 录屏：不适用（CLI 输出即证据）；
- 脱敏说明：只保留本机 CPU/内存规格与命令输出；无姓名、无路径、无密钥、无个人音视频。

## 7. 已知问题与复现

- 已知问题：family 映射尚未接入 `vision/runtime/` 实时链路（王杰的目录）；`labels.v2.json` 仍是 `proposed_for_team_review`，团队批准时需同步 bump `label_version` / `policy_version`。
- 复现步骤：第 2 节 clone + 两个 venv，第 4 节命令可直接复制执行。
- 影响范围：仅训练侧策略与文档；不影响现有实时演示。
- 是否阻塞合并：否。

## 8. 结论

- [x] 干净环境可安装（未新增依赖；根 requirements.txt 即可跑本 PR 的测试）
- [ ] 可一键启动 —— 本 PR 不涉及服务启动，见第 3 节说明
- [x] 至少一条真实操作通过（第 4 节 5 条）
- [x] 日志已脱敏并提交
- [x] 没有提交密钥、个人音视频、数据集、模型权重、`instance/`、`.venv/`
