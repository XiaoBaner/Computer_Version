# 郭子毅：片段采集、分类规范与训练 v2

交付日期：2026-12-03。基于仓库 `a420324`，落实《一周技术路线与验收方案》第 4.2、4.7 节。

**当前可完成本地采集、独立标注、裁定、NPZ 转换、人物隔离划分、评估、多任务训练与 ONNX 导出。真实片段为 0；本次通过的训练验证使用 60 条合成特征，只证明工程流程。**

## 先开始采集（不需安装 PyTorch）

双击 `vision/training/collector/start-collection.cmd`，或在仓库根运行：

```powershell
python -m vision.training.v2.serve
```

服务仅监听本机 `127.0.0.1`。默认端口 8432，占用时自动尝试后续端口，以终端打印地址为准。结束时在终端按 Ctrl+C。Chrome/Edge 的 localhost 页面可申请摄像头；不要直接双击 HTML 使用 file 协议。

1. 填匿名人物编号，如 `P01`。同一人跨会话始终用同一编号；编号不用姓名或学号。填会话编号和引导任务，参与者确认采集同意。
2. 点击“开启摄像头”，允许浏览器使用摄像头。首次需要联网下载固定版本 MediaPipe JS/WASM 与 FaceLandmarker 模型；加载失败会显示错误，可以重试。
   **离线演示前先联网把页面完整加载一次**（JS/WASM 与 `.task` 模型进入浏览器缓存），再断网复测同一浏览器配置文件；换机器或清缓存后需重新预热。现场若无网可用手机热点先预热一次。当前仓库不内置这些第三方文件（体积与许可原因），也没有本地化副本。
3. 画质可用后，开始片段。每段建议 3–8 秒，最长 30 秒：静息 → 动作 → 静息。自然说话、张口、思考皱眉等易混样本也要采集。
4. 结束片段后检查有效帧比例和实际 Hz。采集目标为 12 Hz，本工具在主线程使用 CPU 便于读取原始特征；低配机可能达不到，记录实测值。此工具不代表正式实时视觉链路已达到 12–15 Hz。
5. 第一位标注者填写自己的编号，标状态与类别。鼠标悬停类别可看定义、正反例。没有把握时保持“不确定”；画质差不能强行标为中性。峰值时间不确定就留空。
6. 保存后点“隐藏选择 / 下一位”，第二位现场观察过同一片段的标注者独立记录。标注记录按片段、标注者、角色区分，重复保存会被拒绝。
7. 双方讨论后，选择“讨论后的裁定”，展开独立记录作为参考并保存裁定。每个片段只保留一条裁定记录。训练只读取裁定；原独立记录用于一致性计算。
8. 分别点击“导出特征包”和“导出标注 JSONL”。浏览器默认放到下载目录。两类文件都必须保留。建议每完成 10–20 段导出一次。

页面不录音、不保存原始图像、视频或 landmarks；只在显式导出时保存动作特征。数值特征仍应按研究数据管理，只用于已同意的范围。未导出内容保存在内存，刷新关闭会丢失；页面会提示。

特征包可以导入恢复。先导入特征，再导入标注 JSONL，可合并两位标注者分别导出的文件。重复记录会被拒绝。独立模式隐藏他人标签，裁定模式可查看。**轨迹只能复核计算，不能替代原画面进行细微表情再标注**；未现场观察时选不确定。若要另存原视频，需要团队另定明确的采集授权与保存方案，本工具没有录像入口。

## 分类表与本周范围

`../labels.v2.json` 保持原八类 ID 与顺序，追加 amusement、confusion、engagement、frustration。每类有定义、正反例、易混项、动作线索、输出状态及规划支持量。所有新增类的 `emission_status=research_only`；原八类的 `legacy_rule_only` 表示已有规则输出，不代表已经训练验证。

四家族是待团队确认的工程分组：静息、正向外显、紧张/负向外显、定向/信息处理线索。类别可以跨家族共存，家族由多标签派生，辅助头用 BCE。它们不是经过验证的心理分类学结论。

四输出状态也是本次建议：`ok`、`uncertain`、`unavailable`、`stale`。状态与类别分离，不把“没看清”当成 neutral。输入超 1500 ms 是 stale；有效特征不足是 unavailable。新增模型默认不获准接入真实对话。

MediaPipe 52 项是 blendshape 系数，AU 只作动作依据参考。yaw/pitch 使用仓库 `headPose` 几何代理量，**不是弧度**；gaze 不是屏幕注视点。固定维度顺序和数组类型见 `../features.v2.json`。

## 120 条小验证采集计划

建议 5 人，每人 24 段，共 120 段：原八类各 2 段（16）、新增四类各 1 段（4）、自然交流/易混淆对照 4 段。引导任务不是真值，类别由独立标注及裁定决定。没有拍出目标表情也保留真实结果，不能根据任务名自动填标签。

| 阶段 | 建议数量 | 判断与处理 |
| --- | ---: | --- |
| 试标 | 20–30 段 | 先发现定义不清与易混项，再修订规范 |
| 正式小验证 | 90–120 段 | 逐条记录身份、会话、画质、说话状态、上下文 |
| 双人独立标注 | 所有片段 | 不看对方选择；每类报告正例数和 κ |
| 裁定 | 所有有效目标片段 | 分歧可保持不确定，不强求单一标签 |

30 条正例、5 人的 `min_support` 是扩类规划门槛，不是精度保证。本次 120 条分配无法让四个新增类各达到 30 条正例，因此它们预计仍是候选；可以用试验结果决定下一轮补采、合并或暂缓输出。

`neutral` 不与其他类共选；多标签中的空集合不表示中性，必须用 `label_state` 区分。VA 可不填，量表统一为 [-1,1]，记录 `observer` 或 `self_report`。两种来源不能混为同一个训练目标。软分布字段 `dominant_distribution` 是对“主导表情类别”的独立投票分布，不是把多标签归一化；页面默认留空。

## 安装分析与训练环境

推荐 Python 3.12，建立独立环境，避免影响全组语音环境：

```powershell
python -m venv .venv-clip
.venv-clip\Scripts\python.exe -m pip install -r vision/training/v2/requirements.txt
```

以下命令均在仓库根目录运行；将 `python` 换成 `.venv-clip\Scripts\python.exe` 即可使用该环境。所有数据、标注与模型留在本地 `datasets/`、`models/`，不要提交真实参与者数据到 GitHub。

## 数据导入、一致性与划分

把下载的特征包和标注文件复制到 `datasets/guo-incoming/`，文件名按实际下载名称替换。命令中的文件不存在时应明确报错。

```powershell
python -m vision.training.v2 check-labels
python -m vision.training.v2 import --input datasets/guo-incoming/features-01.json datasets/guo-incoming/features-02.json --output datasets/guo-study-v1
python -m vision.training.v2 agreement --data-root datasets/guo-study-v1 --annotations datasets/guo-incoming/annotations-01.jsonl datasets/guo-incoming/annotations-02.jsonl --output datasets/guo-study-v1/agreement.json
python -m vision.training.v2 prepare --data-root datasets/guo-study-v1 --annotations datasets/guo-incoming/annotations-01.jsonl datasets/guo-incoming/annotations-02.jsonl --output datasets/guo-study-v1/split.jsonl
```

如果每次导出的标注包含早先记录，不要直接合并重复快照。使用最新完整文件，或先人工确认互不重复的批次。程序拒绝重复标注、重复裁定和重复片段。

导入生成每段的 `features/*.npz`、`clips.jsonl`、`import-audit.json`。NPZ 含 `t_ms[T]`、`blendshapes[T,52]`、`yaw/pitch[T]`、`gaze[T,2]`、`quality[T]`、`valid[T]`。只有 good 且字段完整的帧可用；零占位与 `valid=false` 不参与特征统计。

划分单位为匿名人物。默认固定种子 20261202，约 60%/20%/20% 人物进入 train/val/test；至少需 3 人，5 人也仅是探索性小验证。主体编号是人工声明，哈希检查不提供身份识别证明。测试集不用于选阈值、调参或挑选种子。划分文件已存在会拒绝覆盖。

一致性按类别对每对标注者计算 Cohen κ，报告双方正例数和共同片段数；不确定/不可用判断不进入类别 κ，但排除数量明确列出。无变化导致 κ 不可计算时输出 null，不编造 1。κ≥0.6 只作为修订标注规范的参考。

## 训练、评估与导出

```powershell
python -m vision.training.v2 train --split datasets/guo-study-v1/split.jsonl --data-root datasets/guo-study-v1 --output models/guo-clip-v1 --model-version guo-clip-v1 --data-license "填写本次采集授权记录编号" --family
python -m vision.training.v2 evaluate --manifest models/guo-clip-v1/manifest.json --split datasets/guo-study-v1/split.jsonl --data-root datasets/guo-study-v1 --output models/guo-clip-v1/evaluation.json --rule-baseline
python -m vision.training.v2 export --manifest models/guo-clip-v1/manifest.json --output models/guo-clip-v1/model.onnx
```

模型先做片段内有效帧的均值、标准差、最大值、末帧减首帧：56 通道 × 4，共 224 维。标准化参数仅由训练集估计，接 32 维共享层和多任务头。当前版本不做个人基线校正；未来加入时须升级特征版本，不能混合。

- 多标签 BCE 默认启用，仅训练有正例也有负例的类别；无支持的类在推理评估中置零，并在报告中列明。
- `--family` 启用派生多标签家族 BCE。
- 有真实 VA 标注时加 `--va --va-source observer` 或 `self_report`；损失为 MSE 加 CCC 项，单个有效目标时只用 MSE。
- 有独立软分布标注时加 `--soft`，使用 KL。页面不会自动制造这类标注。

验证集宏 F1 选模型。各类阈值先固定 0.5，尚未校准。测试报告含多标签 micro F1、支持量非零类宏 F1、逐类指标、缺支持类、拒绝率、每类二元 ECE、可选 VA CCC、可选分布 KL、家族指标、错误记录与纯模型 CPU 延迟。没有正例的类 F1 为 null，并同时保留其误报数，不伪装成完整十二类验收。

`--rule-baseline` 调用真实的 `runtime/emotion.js`，对有效帧规则分数取均值再 argmax；它没有复现线上 tracker 的 EMA/节流，因此报告明确限定为离线八类规则对照。旧八类和新十二类必须使用相同保留人物和测试片段，不能把原图像模型与动作特征模型的分数当成同一实验直接相减。

ONNX 导出固定 opset 17，并用 ONNX Runtime CPU 对随机输入和均值输入逐输出核对；这仍不代表已经完成真实浏览器性能验收。输出是 label logits、VA、distribution logits、family logits：类别/家族用 sigmoid，分布用 softmax；未训练的头必须忽略。

## 12 类 → family 映射与未知类降权

`labels.v2.json` 的每个 label 自带 `family`（resting / positive / tension / orienting），`label-policy.v1.json` 只放策略常量：未知 `label_id` 按 0.5 降权**保留**、不整包丢弃；同一 label_id 只留最高分；超长截断优先保已知类；输出包固定 `volatile` / `ttl_ms=1500`；`apply(..., sink=...)` 对 `memory` / `facts` / `profile` / `archive` / `summary` 五个显式 sink 名称直接报错（不是通用写入护栏）。

```powershell
python -m vision.training.v2.label_policy validate
python -m vision.training.v2.label_policy replay
python -m pytest -q vision/training/v2/test_label_policy.py
node --test vision/training/v2/label_policy.test.mjs
```

2026-12-10 实测：`validate` 12 类 / 4 family 一致，`replay` 19 例全过，`pytest` 15 passed，`node` 9 pass。family 只是工程分组，不产出准确率，也不代表已经接入实时链路；完整说明见 [`../labels-v2-family-map.md`](../labels-v2-family-map.md)。

## 给王杰、陈尧武的交接

`labels.v2.json` 与 `features.v2.json` 是首要接口。ONNX 包含权重、标签顺序、预处理、受训类别掩码、头启用状态、哈希及阈值。`inference.mjs` 提供浏览器统计特征和四状态门控函数：只使用当前与过去的窗口，输入过期或不足时不输出旧标签。

所有本模块生成模型均 `approved_for_runtime=false`、`evaluation_only=true`，新增四类仍 `research_only`。给出真实按人结果、易混案例与逐类准入决定后，再由团队建立正式发布流程。不得通过改一个开关将合成权重当成识别成果。

现有传输契约是 v1，`inference.mjs` 的四状态是交接建议，不会自动写入 `app/transport.py`。需要王杰接入 ONNX 推理、陈尧武贯通字段回归后，才能声称已接入实时系统。原实时演示保持已有规则链路。

旧 `train.py` 继续用于单标签图片；新表任务类型不同，不能直接喂入旧训练器。需要验证八类前缀兼容时，可导出纯图像标签投影：

```powershell
python -m vision.training.v2 check-labels --legacy-output datasets/labels.image-projection.json
```

投影只解决 schema 和顺序，不会生成图片或单标签训练数据。

## 复现本次工程检查

```powershell
python -m unittest vision.training.v2.test_v2 -v
node --test --test-isolation=none vision/training/collector/core.test.mjs vision/training/v2/inference.test.mjs
python -m vision.training.v2 smoke --output datasets/clip-smoke-new --onnx
```

合成流程使用 5 个虚构主体、60 条片段。输出目录必须为空，模型清单始终标记为合成与仅评估。真实采集、人工一致性、真实错误原因、真实识别成绩、真实摄像头的画质与帧率需由后续采集补齐。实际通过项目见同目录 `VERIFICATION.json`。
