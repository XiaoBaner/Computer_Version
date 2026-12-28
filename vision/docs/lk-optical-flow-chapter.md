# 基于头部运动补偿与局部光流的面部动态行为识别

> 独立算法章节草案（2026-12-18）。范围：LK 稀疏光流 → 仿射/相似变换 → RANSAC →
> 局部残差 → DTW 离线对齐；并给出与本项目运行时的接口、实验设计与边界。

> 本章记录早期算法设计与离线实验。下文列出的 160×120、旧实验分支路径和勾选框均为早期方案。当前主线程和 Worker 改用 `vision/runtime/live-lk.js`，实际参数、接口和验证范围以[现场演示手册](live-cv-demo.md)为准。

## 0. 问题定义

同样一次“嘴角上扬”，可能来自三种完全不同的原因：

1. 整张脸在平移/转头（头动）；
2. 摄像头/人被摄物体在动（全局运动）；
3. 嘴角相对面部真的发生了局部形变（我们要的信号）。

只对相邻帧做光流，会把 1、2 也当成“嘴角在动”。本方向的目标是：

> 用相邻灰度帧估计局部纹理位移，再用稳定参考点拟合整体变换并扣除，
> 得到**相对面部**的嘴角/面颊残差；最后用时序证据判断这是一次持续动作，
> 还是一闪而过的噪声。

这也是本项目把它单独成章的原因：它不依赖训练数据，能体现传统几何视觉的自主实现能力。

## 1. Lucas–Kanade 稀疏光流

### 1.1 亮度恒常与一阶展开

设灰度图 $I(x,y,t)$，相邻两帧间隔很短，假设同一点亮度不变：

$$
I(x+u,\;y+v,\;t+1)=I(x,y,t)
$$

对右边做一阶泰勒展开，得到光流约束：

$$
I_x u + I_y v + I_t \approx 0
$$

一个像素只有一个方程、两个未知数（孔径问题），所以 LK 在一个**小窗口**内假设位移一致，
把窗口内所有像素的方程堆起来做最小二乘：

$$
\min_{u,v}\sum_{(x,y)\in W}\big(I_x u+I_y v+I_t\big)^2
$$

写成矩阵：

$$
G=\begin{bmatrix}I_x & I_y\end{bmatrix},\quad
(G^\top W G)\,d=G^\top W b,\quad b=-I_t
$$

$$
d=(G^\top W G)^{-1}G^\top W b
$$

当 $G^\top W G$ 接近奇异（平坦皮肤、只有一条边），位移不可解，应直接放弃该点。
这就是为什么选点要选“两个方向都有梯度”的角点，而不是任意皮肤点。

### 1.2 金字塔：从粗到细

单层 LK 只能处理约 1–2 像素的位移；真实视频里 200 ms 内可有十几像素。
用图像金字塔逐层求解：

1. 对上一帧/当前帧各建 $L$ 层（本项目 3 层，每层 2× 下采样）；
2. 在最粗层求位移 $d_L$；
3. 把 $d_L$ 上采样 2× 作为下一层初值，逐层细化；
4. 最细层结果即像素级位移。

实现上是“先缩放坐标、再逐层迭代”；实验分支 `exp/lk-runtime`（未入库、未核验）里的 `trackPoint()` 按这一路线实现；每层 7×7 窗口、最多 10 次迭代、位移增量限幅 2 px。

### 1.3 前后向误差

跟踪点从 $t$ 到 $t+1$ 得到 $q$，再从 $t+1$ 追回 $t$ 得到 $\hat p$。
若 $\lVert \hat p-p\rVert$ 过大，说明该点跟丢（遮挡、无纹理、重复纹理），应剔除：

$$
\mathrm{FB}(p)=\lVert \mathrm{LK}_{t+1\to t}(\mathrm{LK}_{t\to t+1}(p))-p\rVert
$$

本项目阈值 0.6 px（160×120 输入）；这是“拒判”而不是“硬猜”。

## 2. 整体运动：相似变换 / 仿射变换

### 2.1 模型选择

| 模型 | 参数 | 能解释 | 风险 |
| --- | --- | --- | --- |
| 平移 | 2 | 摄像机和人均平移 | 转头/靠近时残差大 |
| 相似（平移+旋转+缩放） | 4 | 平面内转头、远近变化 | 不能解释透视/三维转头 |
| 仿射 | 6 | 平面倾斜、轻微透视 | 参数多，参考点少时容易过拟合局部动作 |

本项目默认 **相似变换**：参考点只有 5 个时，4 参数比 6 参数稳；仿射作为可选项。
**部署边界**：按 PR43 的结论，LK/A1 只做离线探索，不部署到浏览器；本章的运行时实现保留在
`exp/lk-runtime` 实验分支（未入库、未核验），合入主线的只有离线 DTW 与文档。

相似变换写成：

$$
\begin{bmatrix}x'\\y'\end{bmatrix}
=\begin{bmatrix}a&-b\\b&a\end{bmatrix}
\begin{bmatrix}x\\y\end{bmatrix}
+\begin{bmatrix}t_x\\t_y\end{bmatrix}
$$

### 2.2 最小二乘闭式解

给定 $n$ 对参考点 $(p_i,q_i)$，先中心化，再令：

$$
a=\frac{\sum (p_x q_x+p_y q_y)}{\sum(p_x^2+p_y^2)},\qquad
b=\frac{\sum (p_x q_y-p_y q_x)}{\sum(p_x^2+p_y^2)}
$$

平移由中心点差得到。代码见 `estimateSimilarity()`。
两个点也能解出相似变换（`similarityFromPair()`），这是 RANSAC 的最小样本。

### 2.3 RANSAC 排除跑偏参考点

参考点里常有镜框反光、眼睑、鼻翼等“看起来稳定其实会动”的点。普通最小二乘会被一个
20 px 的外点带偏；RANSAC 的做法：

1. 随机取最小样本（相似变换 2 点），解一个候选变换；
2. 计算所有参考点的重投影误差，误差 < 阈值（1.5 px）记为内点；
3. 重复 $N$ 次，取内点最多者；
4. 用内点重新最小二乘拟合。

迭代次数可用标准式估计：

$$
N=\frac{\log(1-p)}{\log\big(1-w^{s}\big)}
$$

其中 $p$ 是期望成功概率，$w$ 是内点比例，$s$ 是最小样本数。工程上直接取 80 次、
内点不足 4 个时退回全点拟合，够用且可解释。

代码：`ransacSimilarity()`；`computeFrameResiduals()` 默认走 RANSAC，可用 `ransac:false` 关闭。

## 3. 局部运动残差

### 3.1 残差定义

对每个嘴角/面颊点 $p_i$，整体变换预测 $T(p_i)$，实际跟踪到 $q_i$，残差为：

$$
r_i=q_i-T(p_i)
$$

只取**竖直分量**（向上为正），再除以眼间距 $d_{\text{eye}}$ 做尺度归一化：

$$
\tilde r_i=-\frac{r_{i,y}}{d_{\text{eye}}}
$$

负号是因为图像 $y$ 轴向下。对同一区域多个点取中位数，避免单点抖动。

### 3.2 为什么必须分区域

- 左右嘴角直接平均会互相抵消（一侧上扬、另一侧下拉）；
- 面颊与嘴角的**时差**是“协同动作”的证据（PR43 的 `lag_ms`）；
- 参考点不能包含嘴、眼睑等活动区域，否则整体变换会把局部动作吃掉。

本项目区域：

| 区域 | 关键点（MediaPipe） | 用途 |
| --- | --- | --- |
| 参考 | 168、6、197、33、263 | 拟合整体变换（鼻梁/眼外） |
| 嘴角 | 61、291、13、14 | 局部上扬/下拉 |
| 面颊 | 50、280、205、425 | 协同动作 |

### 3.3 质量门控

以下情况返回 `valid=false` + 原因，不硬给残差：

- 参考点不足 4 个；
- 眼间距 < 1 px（太远/检测失败）；
- 前后向误差超阈值；
- 分辨率变化、缺帧、遮挡（由上层质量状态处理）。

## 4. DTW：只用于离线比较

DTW 解决“同一次动作，两次录像速度不同”的对齐问题。给定两条曲线 $a,b$：

$$
D(i,j)=|a_i-b_j|+\min\big(D(i-1,j),D(i,j-1),D(i-1,j-1)\big)
$$

可加 Sakoe–Chiba 带宽限制 $|i-j|\le w$，避免过度拉伸；最后按路径长度归一化。

**为什么不能进实时决策**：DTW 需要完整序列才能给出全局最优路径，而实时只能用
已经发生的帧。可以用“前缀 DTW + 固定滞后窗口”做在线近似，但那是另一个问题；
本项目把 DTW 放在**离线分析**：比较不同语速/不同人的动作曲线、给答辩画对齐图。

代码：`vision/tools/dtw.mjs`（纯函数，不进入 Worker）。

## 5. 实现路线（与本仓库对应）

```
video 帧
  → 缩到 160×120 灰度（主线程 canvas）
  → 金字塔 LK（trackPoint）
  → 前后向误差剔除（trackPointFB）
  → 参考点 RANSAC 相似变换（ransacSimilarity）
  → 嘴角/面颊残差（computeFrameResiduals）
  → onLk / frame.lk
  → （下一步）传给 PR43 的 temporal evidence
```

| 模块 | 状态 |
| --- | --- |
| 金字塔 LK + FB | ⬜ 仅实验分支 `exp/lk-runtime`（未入库、未核验，不随 PR 交付） |
| 相似变换最小二乘 | ⬜ 仅实验分支 `estimateSimilarity`（当前树不存在） |
| RANSAC | ⬜ 仅实验分支 `ransacSimilarity`（当前树不存在） |
| 局部残差 + 门控 | ⬜ 仅实验分支 `computeFrameResiduals`（当前树不存在） |
| 仿射模型 | ⬜ 预留（参考点多时再启用） |
| DTW | ✅ 离线 `vision/tools/dtw.mjs` |
| 接 PR43 时序 | ⬜ 下一步 |
| Worker 内 LK | 现行实现复用相同的实时跟踪器，见 `live-lk-adapter.js` |

### 5.1 计算量

160×120、13 个点、3 层、7×7 窗、10 次迭代，单帧约 $13\times3\times10\times225\approx 8.8$ 万次
乘加。该估计仅对本节原型参数有效。现行浏览器端开销需在目标设备测量，不能从乘加次数推断帧率。

### 5.2 参数表

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| 输入尺寸 | 160×120 | 再大更准但更慢 |
| 金字塔层数 | 3 | 2–4 |
| 窗口 | 7×7 | 平坦区域可加大 |
| 迭代 | 10 | 增量 < 0.01 px 提前停 |
| FB 阈值 | 0.6 px | 越小越保守 |
| RANSAC 阈值 | 1.5 px | 参考点噪声大时放宽 |
| RANSAC 次数 | 80 | 5 个参考点足够 |

## 6. 实验设计（A0–A3）

即使当前只要求“能跑”，章节仍应写清怎么证明它有用；否则无法回答“凭什么说残差是真的”。

### 6.1 四段最小素材

| 段 | 操作 | 用来回答 |
| --- | --- | --- |
| S1 静止 | 正脸不动 10 s | 基线噪声/误报 |
| S2 只头动 | 左右转头/前后移动 10 s | 头动是否被扣掉 |
| S3 只嘴角 | 不动头，微笑/张嘴 10 s | 局部动作是否保留 |
| S4 同时 | 边说边笑、边转头边笑 | 协同/干扰 |

补充：朗读、侧脸、遮挡、换光、镜片反光各 10 s。

### 6.2 对照

| 组 | 输入 | 问题 |
| --- | --- | --- |
| A0 | blendshape + 现有事件 | 不加光流能做到什么程度 |
| A1 | 原始 LK 位移 | 纯头动时误报多少 |
| A2 | 补偿 LK（RANSAC） | 头动误报是否下降、覆盖是否下降 |
| A3 | A2 + 时序协同/时差（PR43） | 相对 A0 是否有额外收益 |

### 6.3 指标

- 事件匹配：同一人、同一片段、同类动作一对一，时间 IoU ≥ 0.5，按最大匹配数再按重叠度；
- $F1=2TP/(2TP+FP+FN)$；另报起止绝对误差 P50/P95、匹配数、未检出（FN）；
- 防“少报拿高分”：纯头动误报/分钟、朗读误报/分钟、边说边笑召回、有效覆盖时长、最长缺口、耗时 P95；
- 无样本的分母写“未测”，不写 0。

### 6.4 判定

只有同时满足才继续联调：

1. A2 相对 A1 显著降低头动误报；
2. A3 相对 A0 在**未见人物**上事件 F1 提升；
3. 覆盖不降、延迟可接受。

否则保留为研究演示，不写成产品能力。

## 7. 失败模式与边界

| 失败模式 | 表现 | 处理 |
| --- | --- | --- |
| 孔径问题 | 平坦皮肤/单边纹理，位移不可解 | 角点选择 + 奇异矩阵拒判 |
| 三维转头 | 相似变换解释不了透视 | 大幅侧转时 `valid=false` |
| 遮挡/镜片反光 | 参考点跳变 | RANSAC 外点 + FB 剔除 |
| 光照突变 | 亮度恒常假设破裂 | 质量门控，重置上一帧 |
| 低分辨率 | 嘴角位移 < 1 px | 提高输入尺寸或放弃该段 |
| 滚动快门/拖影 | 局部纹理模糊 | 降低帧率或标注失败 |
| DTW 未来信息 | 在线用了完整序列 | DTW 只离线；在线用前缀/固定滞后 |

## 8. 与 PR43 的接口

PR43 的 `createTemporalEvidence.update(map, t, speaking, lk)` 已接受：

```js
lk = { t_ms, mouth, cheek, mode: "flow" | "fusion" }
```

本项目的 `computeFrameResiduals()` 输出 `{mouth, cheek, valid, ...}`，
下一步在 `emotion.update` 的 extras 里传 `lk`，让“嘴角+面颊协同”参与时序增强：

```js
emotion.update(blendshapes, t_ms, quality, {
  ...,
  lk: frame.lk?.valid ? {
    t_ms: frame.t_ms,
    mouth: frame.lk.mouth,
    cheek: frame.lk.cheek,
    mode: "flow",
  } : null,
});
```

上面是实验分支的接入约定示意；当前 head 没有 `frame.lk` 的生产者（无 `lk` 开关），`extras.lk` 仅作为时序证据的可选接口保留（缺省时忽略）。

## 9. 参考文献

1. Lucas B. D., Kanade T. *An Iterative Image Registration Technique with an Application to Stereo Vision.* IJCAI, 1981.
2. Bouguet J.-Y. *Pyramidal Implementation of the Lucas Kanade Feature Tracker.* Intel Research, 2001.
3. Baker S., Matthews I. *Lucas-Kanade 20 Years On: A Unifying Framework.* IJCV, 2004.
4. Fischler M. A., Bolles R. C. *Random Sample Consensus.* CACM, 1981.
5. Sakoe H., Chiba S. *Dynamic Programming Algorithm Optimization for Spoken Word Recognition.* IEEE ASSP, 1978.
6. Schmidt K. L., Ambadar Z., Cohn J. F., Reed L. I. *Movement Differences between Deliberate and Spontaneous Facial Expressions.* J Nonverbal Behav, 2006.
7. Ambadar Z., Schooler J. W., Cohn J. F. *Deciphering the Enigmatic Face: The Importance of Facial Dynamics.* Psychological Science, 2005.
8. Jack R. E., Garrod O. G. B., Schyns P. G. *Dynamic Facial Expressions of Emotion Transmit an Evolving Hierarchy of Signals.* Current Biology, 2014.

（第 6–8 条与 PR43 的心理学依据一致；本项目的阈值/参数是工程初值，不是论文结论。）
