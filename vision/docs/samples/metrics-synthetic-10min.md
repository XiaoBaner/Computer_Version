### 视觉性能基线

| 指标 | 目标 | 实测 | 判定 |
| --- | --- | --- | --- |
| 事件起止延迟 P95 | ≤300 ms | 249 ms（P50 83 ms） | ✅ |
| 标签翻转率 | ≤1 次/2 s | 0.13 | ✅ |
| 事件状态复位 | 结尾 1.5 s 静息段内无活跃事件 | 166 ms（73 个 end） | ✅ |
| 强度归零（仅诊断） | — | 166 ms | — |
| stop 之后的输出 | 0 条 | 0 条 | ✅ |

- 时长：599.9 s · 过程量 7209 条 · 事件 590 条
- 事件分布：smile_onset:start×19、smile_onset:end×19、brow_flash:start×18、brow_flash:end×18、blink:start×18、blink:end×18、gaze_aversion:start×18、gaze_aversion:end×18、head_shake:start×36、head_shake:end×36、nod:start×18、nod:end×18、mouth_motion:start×267、mouth_motion:end×19、head_turn:start×25、head_turn:end×25
- 标签变化：38 次（序列 neutral → neutral → neutral → neutral → neutral → neutral → neutral → neutral → neutral → neutral → neutral → neutral）
- 事件状态复位：结尾静息 ✓；释放延迟 P50 83 ms（73 个 end，仅诊断）；静息段仍活跃 无

> 隐私：本报告只含**聚合指标**（延迟/翻转/复位/条数）与标签序列，不含 52 维原值、画面、会话 id 或时间戳；数据仅在本机生成与保存。
