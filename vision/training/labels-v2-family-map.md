# 12 类标签 → 4 个工程分组（family）映射与未知类降权

> 负责人：郭子毅（分类与训练）。对应 2026-12-09 组内要求「labels v2 + family 映射」「未知类降权而不是整包丢弃」「置信度与标签不得写入用户事实库」。
> 单一事实来源：`labels.v2.json`（每个 label 自带 `family`）+ `label-policy.v1.json`（只放策略常量）。本文件解释这两份文件怎么用，不新增第二份映射表。

## 1. 边界（先看这段）

- family 只是**工程分组**，用于 12 类模型不稳时给下游一个更粗、但同样不做结论的量；它不是效价/唤醒度，也不是心理诊断类别，不能据此推断人格、动机、病情或“用户真实情绪”。
- 本模块**不产出准确率**。12 类的真实评测仍然只在 `vision/training/v2/reports/` 与模型卡里，按数据、划分、指标、限制写清楚。
- 视觉仍然只是弱线索：标签与置信度只在本轮 1.5 s 窗口内参与“放慢、留白、换语气”，不改变技术选择，更不写进用户事实库。

## 2. 映射表

| family | 含义（工程用） | label |
| --- | --- | --- |
| `resting` | 静息、没有明确目标表情 | `neutral` |
| `positive` | 正性 | `happiness`、`amusement` |
| `tension` | 紧张 / 负性 | `sadness`、`anger`、`disgust`、`fear`、`contempt`、`frustration` |
| `orienting` | 定向 / 信息寻求 | `surprise`、`confusion`、`engagement` |

共 12 个 label、4 个 family。`validate()` 会检查：每个 label 的 family 都在声明列表里、每个 family 至少被一个 label 使用、`label_version` 与策略文件一致；任何一项不满足直接报错，不静默通过。

## 3. 未知类怎么办：降权保留，不整包丢弃

模型或上游给出不在 `labels.v2.json` 的 `label_id` 时：

| 做法 | 结果 | 为什么不行 / 可以 |
| --- | --- | --- |
| 丢弃整包标签 | 这一轮完全没有视觉输入 | ❌ 一次未知类就让下游误以为“没看清”，与真实质量无关 |
| 静默忽略该条 | 表面正常，但分数分布被悄悄改写 | ❌ 下游无法判断是“没有这类”还是“不认识这类” |
| **降权保留（当前做法）** | 该条 `score × 0.5`，`known=false`，`family="unknown"`，其余标签不变 | ✅ 下游仍拿到线索，同时能看见“有一条不认识” |

规则写在 `label-policy.v1.json` 的 `unknown` 段（`weight: 0.5`、`keep: true`、`family: "unknown"`）。只有未知类、且降权后仍 ≥ `min_score` 时，输出是 `status="uncertain"` 但 `labels` 非空——**不会出现“因为一个未知类而整轮无视觉输入”**。

## 4. 输出契约（弱线索包）

`apply()` / `applyLabelPolicy()` 返回固定字段，多一个字段都会被 `validate_payload()`（Python）或 `validatePayload()`（JS）拒绝：

```json
{
  "schema_version": 1,
  "policy_version": "cv-label-policy-v1-20261210",
  "label_version": "cv-clip-v2-proposed-20261202",
  "status": "ok | uncertain",
  "volatile": true,
  "ttl_ms": 1500,
  "labels": [{"label_id": "happiness", "family": "positive", "score": 0.55, "known": true, "weight": 1.0}],
  "families": {"resting": 0.0, "positive": 0.55, "tension": 0.0, "orienting": 0.0, "unknown": 0.0},
  "unknown": {"count": 0, "weight": 0.5, "max": 0.0},
  "dropped": [],
  "counts": {"input": 1, "kept": 1, "dropped": 0}
}
```

- `status="ok"` 需要至少一个已知标签的分数 ≥ `min_known_score`（0.3）；否则 `uncertain`。
- 空输入是合法结果（`labels: []`、`uncertain`），代表“此刻没有可用的视觉线索”，不是错误。
- `volatile: true` + `ttl_ms: 1500` 是硬约束：消费者只能在本轮短窗口内使用，过期即视为“现在没有视觉”。

## 5. 不写入用户事实库

`apply(..., sink=...)` / `applyLabelPolicy(..., {sink})` 对 `memory` / `facts` / `profile` / `archive` / `summary` 这五类**显式 sink 名称**（去空格、转小写后精确匹配）直接抛错；`privacy.forbidden_sinks` 是唯一清单。测试 `test_fact_sinks_are_refused` 与 `test_payload_is_volatile_and_whitelisted` 锁住这条。

口径说明（评审提出后收窄）：这只是“按名称拒绝五类已知 sink”，**不是**一个能识别任意写入路径的通用护栏；`facts_store`、`user_memory` 这类没在清单里的名字不会被拦。真正的写入路径在 `app/` 与 `conversation/`，由陈尧武与施孔烨的模块负责，本 PR 不改那两处。

## 6. 怎么跑

```bash
# 1) 校验标签表与策略一致（12 类、4 family、版本号）
python -m vision.training.v2.label_policy validate

# 2) 单条标签应用策略
python -m vision.training.v2.label_policy apply \
  --labels-json '[{"label_id":"happiness","score":0.55},{"label_id":"excitement","score":0.61}]'

# 3) 12 类样例回放（含未知类、混合、空输入、低分、超长五条边界）
python -m vision.training.v2.label_policy replay

# 4) 测试
python -m pytest -q vision/training/v2/test_label_policy.py
node --test vision/training/v2/label_policy.test.mjs
```

2026-12-10 的实测结果（Windows 10 10.0.19044、Python 3.12.10、Node v26.13.1）：

```
validate -> {"ok": true, "labels": 12, "families": 4,
             "per_family": {"resting": 1, "positive": 2, "tension": 6, "orienting": 3}}
replay   -> passed True, cases 19
pytest   -> 15 passed
node     -> 9 pass / 0 fail
```

回放样例是人写的测试分值，不是模型输出，也不代表任何准确率；它只验证映射与未知类策略的行为。真实的模型输出、macro-F1 / UAR / 混淆矩阵仍待补，见 §7。

## 7. 已知限制

1. **还没有在实时链路上生效**：`vision/runtime/` 是王杰的目录，本 PR 只提供策略、参考实现与回放；接线由王杰决定（可以直接读 `label-policy.v1.json`，也可以把 `applyLabelPolicy` 搬过去）。
2. **12 类模型本身还没有真实对话情绪基线**：family 映射不改变这一点，macro-F1 / UAR 仍然必须报告，不能隐藏失败类。
3. **`0.5` 的未知类权重是工程取舍**，没有用数据调过；如果后续有真实未知类样本，应按同一套回放重新评估并记录。
4. **family 分数是截断到 1 的累加**，只用于粗粒度对照，不是概率，也不做校准。
5. **标签表还没被团队批准**：`labels.v2.json` 仍是 `status: proposed_for_team_review`，本策略按它当 canonical 用。团队批准时应同步 bump `label_version` 与 `policy_version`，否则 `validate()` 会按新版本号直接失败（这是有意的，避免旧策略悄悄套新表）。
6. **回放只证明策略层行为**：`fixtures/labels-v2-replay.json` 的分值是人写的；它不能替代真实模型输出，也不能当作准确率证据。
