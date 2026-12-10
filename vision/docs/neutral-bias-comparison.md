# 中性偏置对比（2026-12-10）

对应文档：`docs/项目总览与阶段目标-2026-12-08.md` §5 第 3 项、§6.2「12.08–12.11 视觉中性偏置与校准」。

## 1. 改了什么

| 改动 | 说明 | 代码 |
| --- | --- | --- |
| 按人基线归一 | 先减掉该用户静息时的动作单元水平，再算证据；避免"天生微皱眉"被系统性判成 sadness | `emotion.js: scoreEmotions(..., { baseline })` |
| top-2 margin | top1 与 top2 分差 < 0.08 时按"未确定"处理，不硬给标签 | `emotion.js: scoresToSorted` |
| 时间窗 | 改标签需连续 2 帧同一 top1；**第一条标签不延迟** | `emotion.js: stableFrames` |
| 中性斜率可调 | `neutral = 1 − k·peak` 的 k 从固定 1.7 改为可配（实测取 8.0） | `emotion.js: neutralSlope` |
| 校准单位 bug | `calibrate` 的 `turnedYaw` 写成 0.35（注释还写"弧度"），而偏航单位是"鼻尖偏移×100"；且 `thresholds` 只做了浅合并从未生效 → 正脸被判 turned_away | `calibrate.js` |

## 2. 复现命令

```bash
node vision/tools/compare_neutral_bias.mjs --input vision/recordings/real-10min.jsonl
node vision/tools/compare_neutral_bias.mjs --input vision/recordings/synthetic-10min.jsonl
node vision/tools/sweep_neutral_bias.mjs   --input vision/recordings/real-10min.jsonl
```

- 旧配置：斜率 1.7、不做基线归一、margin 0、窗口 1；
- 新配置：斜率 8.0、基线归一、margin 0.08、窗口 2。

## 3. 真机 10 分钟（real-10min.jsonl，4150 帧）

| 指标 | 旧配置 | 新配置 | 变化 |
| --- | --- | --- | --- |
| 中性占比 | 97.9% | 96.9% | −1.0 pp |
| 弱微笑帧召回（AU 0.2–0.5） | 8.9% | 14.3% | **+5.4 pp（相对 +61%）** |
| 弱抬眉帧非中性占比（AU 0.2–0.5） | 2.0% | 3.0% | +1.0 pp |
| 标签翻转 / 2s | 0.07 | 0.07 | 持平 |
| smile_onset / brow_flash 事件数 | 10 / 10 | 10 / 10 | 持平 |
| 同一录像两次回放一致 | — | ✅ 一致 | — |

## 4. 合成 10 分钟（synthetic-10min.jsonl，含 segment 真值）

| 指标 | 旧配置 | 新配置 |
| --- | --- | --- |
| 中性占比 | 94.1% | 94.1% |
| 弱微笑帧召回 | 6.8% | 8.5% |
| 微笑段召回（真值 19 段） | 100% | 100% |
| 抬眉段召回（真值 19 段） | 100% | 100% |
| 标签翻转 / 2s | 0.13 | 0.13 |

## 5. 诚实的结论

1. **改善有限**：真机弱微笑召回从 8.9% 提到 14.3%，绝对水平仍低；中性仍占 96.9%。
2. **根因不是单一参数**：真机数据的 AU 本身很弱（微笑 p90≈0.01、p99≈0.54），
   在 `temperature=0.16` 的 softmax 下，弱证据很难压过中性先验；
   把斜率从 1.7 扫到 8.0 才带来上述提升，继续加大斜率收益递减（见 `sweep_neutral_bias.mjs`）。
3. **按人基线不是万灵药**：开基线后召回反而从 19.6%（斜率 8、关基线）降到 14.3%，
   但翻转率更低、对"天生高 AU"的人更公平；当前按"安全优先"保留开启。
4. **扩类（12 类）没有做**：现有 8 类来自 FACS 组合规则；再加 4 类需要真实训练/标注支撑，
   属于郭子毅的训练侧工作，不在本文件内编造。

## 6. 下一步（12.11–12.20）

| 事项 | 建议做法 |
| --- | --- |
| 提高弱表情召回 | 用真机数据按 AU 分位数做**按人阈值**，而不是全局 `minScore`；需要更多带标注的录像 |
| 12 类词表 | 等郭子毅的训练/标注；契约侧已支持 12 条标签 |
| 验收口径 | 以"弱表情召回 + 翻转率 + 中性占比"三项一起看，不用单一中性占比做结论 |
| 数据质量 | 现有真机录像的微笑帧仅约 2.4%，建议重录一段包含明确微笑/抬眉的素材用于对比 |

## 7. 依据与出处

- 无外部论文依据：本文件所有数字来自本仓库工具对两段录像的实际回放（命令见 §2）。
- 中性/效价的定义与推导见 `vision/runtime/emotion.js`、`emotion/affect.js`；
  52 维 blendshape 名称来自 MediaPipe Face Landmarker 官方输出（见 `vision/README.md` 既有记录），
  本项目未引入新的外部数据集或模型。