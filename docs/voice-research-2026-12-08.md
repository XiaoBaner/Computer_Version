# 普绪喀的回信 · 声音线（IndexTTS-2.5）调研合并报告

**日期**：2026-12-08  
**范围**：2022–2026，CCF-A/B 会议与期刊为主；INTERSPEECH、Computer Speech & Language 作为补充并标注；arXiv 技术报告单独标注。  
**数据来源**：六份方向 JSON，共约 180 条（含跨方向重复）。本报告精选 48 条，逐条保留 venue、CCF、年份、URL、训练方式、最强点、对 IndexTTS-2.5 的借鉴。  
**引用口径**：只使用 JSON 中实际出现且 verified 不是“待核”的条目；2 条“待核”已剔除。论文中的延迟/加速数字均为原文或摘要报告，未在实验室复现，不得当作本项目基线。

## 调研与核验方法（本报告的执行口径）

- **检索维度**：六条并行，分别为零样本/音色克隆/情感与风格、韵律与长文本、流式低延迟与打断、低资源微调与数据、评测与听感验收、中文/日文文本前端。
- **候选规模**：六份方向结果共约 180 条（含跨方向重复），本报告精选 48 条，每方向 8 条；其余作为同方向补充阅读，不进入结论。
- **核验方式**：对 48 条逐条打开条目 URL，核对页面标题、第一作者、年份、venue；打不开的再用 Crossref DOI 记录交叉核对。结果：41 条由页面直接确认，7 条有出入，已在本报告正文修正：
  1. **IndexTTS2（AAAI 2026）**：AAAI OJS 页面被反爬挑战页拦截，但 Crossref DOI `10.1609/aaai.v40i41.40820` 登记为 *Proceedings of the AAAI Conference on Artificial Intelligence*，2026-03-14，标题与作者一致，按 CCF-A 引用。
  2. **CosyVoice 2**：主文是 arXiv 技术报告（2024-12-13），**不是 ICASSP 2025 论文**；ICASSP 2025 收录的是 2 页伴生论文 *Build LLM-Based Zero-Shot Streaming TTS with Cosyvoice*（DOI `10.1109/ICASSP49660.2025.10890358`）。正文按“arXiv 技术报告 + ICASSP 2025 伴生论文”写，不把主文标成 ICASSP。
  3. **Direct comparison tests（CSL）**：Crossref 记录为 Volume 102、2027 年 2 月出版（DOI 后缀是 2026 在线优先年）；正文年份改为 2027。
  4. **DCAR**：arXiv 页面本身是 2025 预印本，但 Crossref DOI `10.1109/icassp55912.2026.11460315` 已登记为 ICASSP 2026，按 ICASSP 2026 引用。
  5. **FlatTN**：IEEE Xplore 返回反爬空页，Crossref DOI `10.1109/icassp43922.2022.9747316` 确认为 ICASSP 2022。
  6. **Prompt-to-Correct**：IEEE Xplore 返回反爬空页，Crossref DOI `10.1109/icassp49660.2025.10889824` 确认为 ICASSP 2025。
  7. **Speaker-conditioned phrase break**：Elsevier 落地页 403，Crossref DOI `10.1016/j.specom.2025.103331` 确认为 *Speech Communication* Vol. 176，2026-01。
- **不能写成结论的**：所有首包/加速数字（97 ms、102 ms、150 ms、2.28×、3.6× 等）都是原文报告值，未在本实验室复现；本项目自己的数字必须用 `tools/voice/stream_probe.py` 一类脚本实测后再写。
- **本报告的边界**：这是“调研合并 + 执行方案”，不含新训练、新听测、新代码结果；第 5 节所有通过线都是建议值，必须先用 baseline 校准再冻结。

---

## 0. 结论摘要

1. **先评测、再推理、最后微调。** 12-20 冻结前，评测体系和推理期优化的收益远高于一次仓促微调；微调最多保留一个受控实验，12-14 做 go/no-go。
2. **最可能立刻让声音变好听的三件事**：多参考音 prompt bank（每音色 3–5 条，零训练）；用 IndexTTS2 原生 token-count duration 取代全局 `duration_factor≈0.870`；把四语调从“形容词 prompt”改成“音高/语速/能量/停顿/气声”五因素结构化模板，并做每音色、每情绪的 α 剂量扫描。
3. **首包不要回退到 18 token。** 采用“首块 10–12 字或首个逗号，后续整句/40–60 字”，配合 stateful chunk、前段 token/文本摘要 prefix、TensorRT/分模块 batching、vocoder 增量推理。目标是“首块短、后续块长”，不是把整句切碎。
4. **段间韵律重置是零重训最值得修的问题。** MagpieTTS-LF 的 stateful chunk、CUC-VAE 的跨句条件、CAM 的跨段 memory、PSW-Speech 的 voice-anchoring，四者可以组合成一个推理封装层。
5. **打断先做系统层，不要等模型层。** cancel/hold 协议、20–40 ms 淡出、流式 VAD + 语义 end-of-turn、误打断过滤；control token / 全双工模型留到课程后。
6. **评测是当前最大缺口。** 5 人 × 30 句只能做 pilot，主指标用 AB/CMOS，不用单人 MOS；必须报告 95% CI、效应量、ICC，不能把 p<0.05 当强证据。
7. **明确不做**：全参微调、换 NAR 架构、改 tokenizer、DPO 偏好对齐、靠 temperature 提情绪、把 FGO 日语包放进商用/正式报告、把 arXiv 的 97 ms/102 ms/150 ms 当作可达基线。

---

## 1. 实验室约束与判断标准

### 1.1 硬约束

- 算力：2×5090，单卡 24GB；不能大规模预训练；优先低资源微调、推理期优化、数据工程、评测体系。
- 周期：2026-12-20 开发冻结，12-28 最终提交；所有建议必须在这个窗口内可落地或明确延期。
- 系统：IndexTTS-2.5，22050 Hz PCM，中文为主；三音色红红/小卡/小U；小卡是 LoRA 合并模型。
- 已知问题：24–37 字句首包 3.4–4.9 s；整句一段时打断粒度粗；段间韵律重置；逗号停顿 0.6–1.0 s；四语调情绪差异不足；三音色语速/情绪未分别标定；没有多人盲听 MOS/ABX。
- 已有工程改动：18 token 碎片改 120 token 整句；段间静音 200→80 ms；`duration_factor` 默认约 0.870；播放端连续时间线、裁尾、淡出。
- 版权：音色/参考音必须授权；FGO 日语语音包只能内部研究，不能商用；不克隆未授权真人。

### 1.2 六道判断闸

每条建议进入执行清单前，必须过以下六项；通过 5–6 项为 P0/P1，3–4 项为实验，≤2 项只作参考。

| 闸门 | 判断问题 | 不通过的表现 |
|---|---|---|
| 算力可行性 | 能否在 2×5090/24GB、1–2 周内完成 | 需要全参微调、需要 A100/H100 集群、需要 1000 小时以上数据 |
| 架构兼容 | 作用在 T2S AR GPT、S2M flow DiT、vocoder、文本前端还是服务层 | 需要换 tokenizer、换声学架构、改训练目标 |
| 中文证据 | 是否有中文实验，或机制可迁移到中文 | 只有英文结果且强依赖英文音素/重音 |
| 听感收益 | 是否直接改善自然度、韵律、音色或情绪 | 只降延迟/只提吞吐，听感无变化 |
| 可验收 | 能否用首包、打断、CMOS/SMOS、韵律、音色指标量化 | 只能“感觉更好”，无法回滚、无法归因 |
| 合规 | 数据/音色授权是否清楚，FGO 是否隔离 | 需要未授权真人音色、需要商用 FGO、公开数据许可不明 |

### 1.3 现象—根因—首选动作

| 现象 | 可能根因 | 首选动作 | 主要依据 |
|---|---|---|---|
| 首包 3.4–4.9 s | 等 120 token 才开始合成；AR 步数长；S2M/vocoder 非因果；服务排队；播放端缓冲 | 先做逐模块 latency 分解；首块 10–12 字/首个逗号，后续整句；request pool + 分模块 batching；vocoder 分块 overlap-add | Faster IndexTTS-2；Efficient Incremental TTS；Prosodic Boundary-Aware Streaming；MagpieTTS-LF |
| 打断粒度粗 | 整句生成；客户端 `/cancel` 只停拉流，无状态保留 | cancel/hold 协议；20–40 ms 淡出；流式 VAD + 语义 end-of-turn；误打断过滤 | FireRedChat；FD-Bench；VoiceChat-TTS |
| 段间韵律重置 | 每段重置 speaker/emotion prompt；无跨段上下文 | stateful chunk：前段末尾 token + 文本摘要作 prefix；不重置 speaker/emotion；S2M 用前段最后 0.3–0.5 s mel 作 left context | MagpieTTS-LF；CUC-VAE；CAM；PSW-Speech |
| 逗号停顿 0.6–1.0 s | 标点映射常数；无停顿预测；全局 duration_factor 均匀缩放 | 统计三音色逗号/句号/段末停顿分布；训练 speaker-conditioned 停顿预测；总时长条件时长模型；标点 A/B | ProsodyFM；Total-Duration-Aware；Speaker-conditioned phrase break；PINTs |
| 四语调差异不足 | 句级静态标签；形容词 prompt；8 维情感无强度轴；每音色敏感度不同 | 结构化五因素 prompt；每音色/每情绪 α 扫描；few-shot 情感示例；TED-TTS 段内情感轨迹 | TED-TTS；EmoDiff；EmoKnob；PromptTTS2；EmoSphere++ |
| 三音色未分别标定 | 无 per-voice 参考音库、语速/停顿规范、情绪敏感度 | 每音色 3–5 条参考音；per-voice adapter/LoRA；per-voice 停顿/语速统计；α 剂量曲线 | Mega-TTS2；ADAPTERMIX；PEFT；Rasa |
| 没有多人 MOS/ABX | 无协议、无统计方案、无听测平台 | 30 句分层测试集；5 人 AB/CMOS；客观指标并行；报告 CI/效应量 | CSL 2024；CSL 2026；TTSDS2；Prosodic ABX |

---

## 2. 三档优先级

### 2.1 现在就能做（0–3 天，可回滚，不改模型权重）

**P0-A 评测基座**
- 建立 30 句分层测试集：中性短 4、中性中 5、长句 24–37 字 5、疑问/感叹/祈使 4、逗号多/停顿敏感 4、克制情绪 4、易错读音 2、对话短接话 2；另留 10 句 held-out 不参与调参。
- 建立 60–80 句固定回归集：多音字 30、数字/单位 10、中英混 10、人名/术语 10、情绪句 10；三音色各跑一遍。
- 写 latency 分解脚本：T2S、S2M、vocoder、网络、播放缓冲各占多少；先测 QPS=1/2/4 的 first-chunk 与 P95。
- 搭 5 人盲听页面：随机化、拉丁方、匿名音色 V1/V2/V3、锚点、重复题、耳机筛选、-23 LUFS、22.05 kHz 单声道、首尾 100 ms 裁剪 + 10 ms 淡入淡出。
- 客观指标并行：Paraformer + Whisper CER、删除/插入/替换、重复 n-gram、空音频/早停率、ASR 回译失败率、SECS 均值 + 5% 分位、U3D/语速/停顿分布、UTMOS/Squim 校准分。

**P0-B 首包与推理工程**
- 先做逐模块 profiling，再决定是否上 TensorRT；24GB 显存下 batch 上限先设 1–2，优先保首包而不是吞吐。
- 服务改为 request pool + 模块级动态 batching（T2S 批、S2M 批、vocoder 批分开）。
- BigVGANv2 按 20–40 ms 分块、带 left context overlap-add，测边界爆音与音质；若伪影明显，再考虑因果 vocoder。
- 首块策略：10–12 字或首个逗号先出；后续 40–60 字或整句；不要把 120 token 回退成 18 token。

**P0-C 参考音与音色**
- 每音色建 3–5 条同风格参考音，10–15 s，授权清楚；做 SNR、混响、削波、响度准入门槛。
- 单参考 vs 多参考融合 vs 10–30 s 长参考，做受控 A/B；记录 SECS 稳定性。
- 小卡 LoRA 暂不合并，保留 alpha 旋钮；先测合并前/后同句 ABX，确认音色漂移和情绪迟钝。

**P0-D 时长与停顿**
- 用 IndexTTS2 原生 token-count duration 取代全局 `duration_factor≈0.870`：按目标秒数换算 token 数，按音色语速先验估计目标秒数。
- 统计红红/小卡/小U 在逗号、句号、段末的停顿时长分布；把固定 0.6–1.0 s 改为按分布取值，保留上限约束。
- 标点 A/B：逗号删除、换「、」、换「。」三种；配合播放端 80 ms 拼接，测停顿是否下降且自然度不降。

**P0-E 文本前端**
- 先确认 IndexTTS 已内置 TN（Linux 用 WeTextProcessing/tn，macOS 用 wetext），不要重复全量归一化；只补领域数字/单位/缩写白名单。
- 多音字：pypinyin + 100–200 条领域短语词典；只把高风险且与默认读音不同的字改写成 `<字|PINYIN+声调>`，不要全句标注。
- 若回归集错误率仍高，再上 g2pW（pip/ONNX，CPU 可跑）替换 pypinyin。
- 英文词用 `<word|CMU 音素>`；CBT/PTSD 等缩写进白名单，固定逐字母或中文全称；中英之间不加空格。
- 日语仅内部研究：pyopenjtalk/Sudachi 取 kana，注入 `<汉字|かな>`；重音核不可控，不进入商用演示。

**P0-F 情绪与音色标定**
- 四语调改成五因素结构化模板：音高范围、语速、能量、停顿、气声边界；不要只写“温柔/关心”。
- 每音色、每情绪做 α 扫描（0.2/0.4/0.6/0.8），用 emotion2vec + ABX 找“克制但听得出”的甜点。
- 四语调各录 5–10 句真人/精品示例，做 few-shot 情感参考；用 EmoKnob 的 faithfulness/recognizability 指标做小评测。
- 评分用“情绪贴切度”1–5，不用“情绪强度”；强度高不等于克制真实。

**P0-G 打断协议**
- 协议里区分 `cancel`（丢弃）与 `hold`（保留状态）；播放端 20–40 ms 淡出；记录 cancel residual。
- 加流式 VAD + 语义 end-of-turn + 主说话人过滤；区分真打断与噪声/旁人。
- 造 50–100 条中文打断脚本（不同位置/语速/噪声），测打断成功率、停止延迟、误打断率、打断后残留、再进入自然度。

### 2.2 1–2 周实验（有明确 go/no-go）

1. **Stateful chunk 推理封装**：前段末尾 N 个语义 token + 一句文本摘要作固定 prefix；不重置 speaker/emotion prompt；S2M 用前段最后 0.3–0.5 s mel 作 left context；vocoder overlap-add。离线 A/B 段间 F0/能量连续性。依据：MagpieTTS-LF、CUC-VAE、CAM、PSW-Speech。
2. **停顿预测器**：每音色 30–60 分钟授权录音，强制对齐得到边界与静音长度；训练 speaker-conditioned 停顿分类 + 时长回归；输出 SSML break 或边界 token。依据：Speaker-conditioned phrase break、Duration-aware pause insertion、PINTs。
3. **DCAR 多 token 预测头轻量微调**：给 T2S 加 2–4 个 MTP head，固定 chunk=2/3，不上 RL 策略；测 WER/自然度/首包。这是课程期内最可能落地的模型级加速。依据：DCAR。
4. **LoRA+bias 或 Bayesian PEFT**：冻结主干，新增情绪/语气条件；LoRA+bias 为默认配方；每次微调后加 Kronecker-factored Laplace 正则，固定 50 句回归集监控基座情绪与音色漂移。依据：Chien et al.、Bayesian PEFT、VoiceTailor。
5. **多参考音受控实验**：单参考 vs 3–5 条多参考 vs 10–30 s 长参考；测 SECS、SMOS、自然度。依据：Mega-TTS2、Noise-robust zero-shot TTS。
6. **TED-TTS 段内情感/时长控制复现**：在 IndexTTS-2 上做 segment-aware 条件，安排“轻—重—收”的句内情感/时长轨迹；先离线验证逗号停顿和四语调。依据：TED-TTS。
7. **TTSDS2/SpeechJudge 校准**：用 10 条中文锚点做线性校准；只用于预排序和回归报警，不做最终验收。依据：TTSDS2、SpeechJudge、UTMOS。
8. **Adapter vs 全量微调对照**：1–5 分钟/音色，比较 ADAPTERMIX、PEFT 三 adapter、LoRA+bias 与全量微调；记录 MOS/SECS/UTMOS 和遗忘。依据：ADAPTERMIX、PEFT cross-lingual、Rasa、YourTTS。

### 2.3 需要重训或长期

- **流式 S2M**：CosyVoice 2 的 chunk-aware causal flow matching；CaDiS 的 block-causal + 4 步一致性蒸馏 + 分布匹配；VoxAudio 的随机 chunk 边界 + 滑动窗口 KV cache；FlashTTS 的 2-NFE mean flow。课程期内不做，写进后续工作。
- **Tokenizer/帧率改造**：Qwen3-TTS 的 12.5 Hz 多码本 + 因果 ConvNet；IndexTTS-2.5 已从 50→25 Hz，下一步是否再降需重训验证。
- **全双工模型**：NeurIPS 2024 的 control token/FSM；SALM-Duplex 的 channel fusion；VoiceChat-TTS 的“打断不重置 KV cache”。需要重训对话模型，课程后。
- **偏好对齐**：ACL 2025 INTP 的 DPO、Emo-DPO、Emo-LiPO 的 listwise 强度排序。需要偏好数据与额外算力，12-20 前不现实。
- **架构替换**：NaturalSpeech 3 的因子化、ControlSpeech 的解耦 codec、MaskGCT/F5-TTS 的 NAR 路线。只作架构对照，不替换主模型。
- **大规模预训练**：明确超出实验室算力，不做。

### 2.4 明确不做

- 不做全参微调；不改 tokenizer；不换 NAR 主模型；不做 DPO；不把 MUSHRA 当主指标；不靠提高 temperature 增加情感；不用 3 人 MOS 下结论；不把 FGO 日语包放进商用链路或正式报告；不把 arXiv 的延迟/加速数字当作本项目可达基线。

---

## 3. 六个方向的精选论文与借鉴

### 3.1 方向一：零样本/少样本 TTS、音色克隆、情感与风格控制、参考音频工程

**本方向回答**：IndexTTS-2.5 的同族模型还能怎么改；音色、情感、时长三者如何解耦；参考音怎么选；四语调怎么从“写 prompt”变成“可标定”。

**1. IndexTTS2: A Breakthrough in Emotionally Expressive and Duration-Controlled Auto-Regressive Zero-Shot Text-to-Speech**  
Venue: AAAI 2026；CCF-A；2026。URL: https://ojs.aaai.org/index.php/AAAI/article/download/40820/44781  
- 训练方式：多阶段训练；GPT latent 表征稳定 AR；T2S 自回归 + CFM 声学解码；GRL + speaker classifier 去情感中的音色；DeepSeek-R1 情感分布蒸馏到 Qwen3-1.7B（LoRA）。  
- 最强点：少见地把“精确时长控制”和“情感/音色解耦”同时做进 AR 零样本 TTS，中文表现强，有官方开源实现。  
- 对 IndexTTS-2.5：当前 `duration_factor≈0.870` 是按音色全局缩放，可改为按句指定 token 数；GRL 说明 8 维情感向量与参考音色理论上可分开调；T2E 路径就是 STYLE_PROMPT 的模型内版本。

**2. IndexTTS 2.5 Technical Report**  
Venue: arXiv 2026（技术报告，非 CCF）；2026。URL: https://arxiv.org/abs/2601.03888  
- 训练方式：继承 IndexTTS2 的 AR + CFM 框架；语义 codec 帧率 50→25 Hz；U-DiT S2M 换 Zipformer；中英日西跨语言策略；T2S 做 GRPO 后训练。  
- 最强点：RTF 提升 2.28 倍而 WER/说话人相似度基本不变；正是实验室常驻版本，升级点可直接复现。  
- 对 IndexTTS-2.5：首包慢的一个根因是 AR token 序列长；25 Hz 把 token 数减半，是最直接的推理期优化。先在本地代码核实实际帧率、S2M 结构和 GRPO 是否已启用，再决定是否继续降帧率。

**3. CosyVoice 2: Scalable Streaming Speech Synthesis with Large Language Models**  
Venue: arXiv 技术报告（2024-12-13，非 CCF）；ICASSP 2025 另有 2 页伴生论文 *Build LLM-Based Zero-Shot Streaming TTS with Cosyvoice*（CCF-B，DOI 10.1109/ICASSP49660.2025.10890358）。URL: https://arxiv.org/abs/2412.10117  
- 训练方式：监督语义 token + 自回归 LM + chunk-aware CFM；训练时模拟流式分块，推理可边收文本边出声。  
- 最强点：原文报告首包约 150 ms 量级（未在本实验室复现），中文自然度高；流式与情感 instruct 在同一系统里。  
- 对 IndexTTS-2.5：其分块文本调度、chunk-aware CFM、双向流式接口可借鉴到句子切分/解码调度；但 IndexTTS 的 S2M 是非因果结构，不能直接套。引用时不要把主文写成 ICASSP 2025 论文。

**4. Mega-TTS 2: Boosting Prompting Mechanisms for Zero-Shot Speech Synthesis**  
Venue: ICLR 2024；CCF-A；2024。URL: https://proceedings.iclr.cc/paper_files/paper/2024/hash/ff997469ac66cf893c4183efeb22212a-Abstract-Conference.html  
- 训练方式：VQ 韵律编码器 + 8 层内容编码器 + 151M 解码器 P-LLM + mel 解码器 + GAN；多参考训练；MRTE 从多条参考音提取音色。  
- 最强点：参考音从 10 秒到 5 分钟都能用；SIM 0.905→0.932、DTW 32.30→29.95；去掉 MRTE 后 SIM 掉到 0.841。  
- 对 IndexTTS-2.5：目前每音色只用一条 3–10 秒参考音，音色相似度上限被压低。应为红红/小卡/小U 各建 3–5 条同风格参考音的 prompt bank，推理时做多参考融合；这是零成本、最快见效的“变好听”手段之一。

**5. TED-TTS: Training-Free Intra-Utterance Emotion and Duration Control for Text-to-Speech Synthesis**  
Venue: ACL 2026；CCF-A；2026。URL: https://aclanthology.org/2026.acl-long.1077/  
- 训练方式：完全免训练；运行时基于 IndexTTS-2；分段情感条件 + 因果掩码 + 单调流对齐；局部时长嵌入引导 + 全局 EOS logit 调制；构建 MED-TTS 3 万条多情感/时长标注文本。  
- 最强点：首次把情感和时长控制做到句内分段级别，且不破坏全局语义与终止；直接跑在 IndexTTS-2 上，代码已开源。  
- 对 IndexTTS-2.5：与当前痛点最贴合。段间韵律重置、四语调差异不足、逗号停顿 0.6–1.0 s，都可用 segment-aware 条件在句内安排“轻—重—收”的情感/时长轨迹。优先级最高。

**6. PromptTTS 2: Describing and Generating Voices with Text Prompt**  
Venue: ICLR 2024；CCF-A；2024。URL: https://proceedings.iclr.cc/paper_files/paper/2024/hash/fed1ea8dcc2a13f3835cc854e8c8294c-Abstract-Conference.html  
- 训练方式：variation network 建模“同一描述对应多种声音”的一对多问题；用 LLM + 语音属性识别器自动生成文本 prompt。  
- 最强点：解决文本 prompt 信息不全与数据标注贵两个核心问题。  
- 对 IndexTTS-2.5：三个音色对同一指令敏感度不同（Serena 温柔档几乎不变、Vivian 明显变慢），正是一对多问题。可用 variation 思路为每音色学一个“敏感度/变异”向量，并把录音自动打标成中文风格描述。

**7. EmoDiff: Intensity Controllable Emotional Text-to-Speech with Soft-Label Guidance**  
Venue: ICASSP 2023；CCF-B；2023。URL: https://cantabile-kwok.github.io/publication/2023-emodiff-intensity-controllable  
- 训练方式：扩散 TTS + 软标签引导；目标情感权重 α、中性权重 1−α，α∈[0,1] 直接表示情感强度。  
- 最强点：连续、可解释的强度控制，同时保持音质与情感内多样性。  
- 对 IndexTTS-2.5：`emo_alpha` 与软标签同源。应对每个音色、每种语调做 α 扫描（0.2/0.4/0.6/0.8），用 emotion2vec + ABX 找“克制但听得出”的甜点，而不是全局一个值。

**8. iEmoTTS: Toward Robust Cross-Speaker Emotion Transfer and Control for Speech Synthesis Based on Disentanglement Between Prosody and Timbre**  
Venue: IEEE/ACM TASLP 2023；CCF-B；2023。URL: https://arxiv.org/abs/2206.14866  
- 训练方式：不解耦“说话人 vs 风格”，而是解耦“韵律（情感载体）vs 音色（身份载体）”；分开预测韵律和音色，实现跨说话人情感迁移与强度控制。  
- 最强点：情感迁移时音色泄漏少，强度可控；主观评测优于同期跨说话人情感迁移系统。  
- 对 IndexTTS-2.5：用情感参考音驱动小卡时，最怕“情感像了、音色跑了”。iEmoTTS 的韵律/音色分离是检查 IndexTTS 情感参考音是否泄漏音色的理论依据；可据此设计 ABX（同情感不同人、同人不同情感）。

**同方向补充阅读（不展开）**：ControlSpeech（ACL 2025，解耦 codec）；InstructTTS（TASLP 2024，自然语言风格 prompt）；ZEST（ICASSP 2024，音频到音频情感迁移）；EmoSphere++（TAFFC 2025，球面情感向量）；EmoKnob（EMNLP 2024，few-shot 情绪控制）；SpeechCraft（ACM MM 2024，中英风格描述语料）；TextrolSpeech（ICASSP 2024，五因素风格分类）；Emo-DPO/Emo-LiPO（偏好优化，课程后）。

**本方向判断**：现在做 Mega-TTS2 多参考音、TED-TTS 段内控制、EmoDiff α 扫描、PromptTTS2 结构化模板；1–2 周做 PromptTTS2 自动标注、EmoKnob few-shot 示例；ControlSpeech/NaturalSpeech3 只作架构参考，不重训。

---

### 3.2 方向二：韵律建模、长句/段落级 TTS、跨句韵律延续、停顿预测、口语节奏

**本方向回答**：段间韵律重置、逗号停顿、长句节拍器感，能否在不重训的情况下缓解；哪些上下文注入/停顿建模值得做。

**1. MagpieTTS-LF: Inference-Time Long-Form Speech Generation Without Training on Long-Form Data**  
Venue: Interspeech 2026；CCF-C；2026。URL: https://arxiv.org/abs/2606.18485  
- 训练方式：无需重训、无需长文本训练数据；基座仍是句级/短块训练的 TTS，只改推理时的注意力掩码、块间状态传递与文本编码。  
- 最强点：与实验室约束几乎完全吻合；零训练成本，直接针对段间韵律重置和句边界伪影。  
- 对 IndexTTS-2.5：在 IndexTTS-2.5 外实现 stateful chunk 推理：每段生成时把上一段末尾 N 个语义 token + 一句文本摘要作为固定前缀，段间不重置 speaker/emotion prompt；同时给文本-声学注意力加单调对齐先验，先在离线回放上验证段间 F0/能量连续性。

**2. Cross-Utterance Conditioned VAE for Non-Autoregressive Text-to-Speech**  
Venue: ACL 2022；CCF-A；2022。URL: https://aclanthology.org/2022.acl-long.30/  
- 训练方式：FastSpeech2 + 条件 VAE；每个音素韵律隐变量的后验同时包含前一句和后一句的声学、文本与说话人信息；推理从句子级先验采样。  
- 最强点：同时利用过去句与未来句，显式给出“段间韵律重置”的建模机制；对韵律方差建模比确定性回归更自然。  
- 对 IndexTTS-2.5：不改主干，在 T2S 前加轻量 context encoder：输入前一句声学 token 的均值/方差与后一句文本，输出当前句韵律 latent 的均值与方差；训练用教师强制，推理低方差采样。

**3. ParaTTS: Learning Linguistic and Prosodic Cross-Sentence Information in Paragraph-Based TTS**  
Venue: IEEE/ACM TASLP 2022；CCF-B（CAAI 语音类列 A）；2022。URL: https://arxiv.org/abs/2209.06484  
- 训练方式：三个子网分别建模段落级语言学信息、韵律信息和句子相对位置，再用多头注意力学习句间关系；仅 4.08 小时中文评书/有声书单女声数据。  
- 最强点：用 4 小时级中文数据证明跨句韵律可学，并能外推到更长段落；句子位置网络非常便宜。  
- 对 IndexTTS-2.5：中文、低资源、段间韵律三个条件同时满足。在文本编码侧加 sentence-position embedding 与跨句 attention bias（只用前 1–2 句），先用 4–6 小时中文授权数据做消融；把“第几句/共几句”作为条件输入。

**4. ProsodyFM: Unsupervised Phrasing and Intonation Control for Intelligible Speech Synthesis**  
Venue: AAAI 2025；CCF-A；2025。URL: https://arxiv.org/abs/2412.11795  
- 训练方式：flow-matching 主干；Phrase Break Encoder 捕捉短语边界，Duration Predictor 调整停顿长度，Terminal Intonation Encoder 学习语调形状 token 库；全程不需要显式韵律标注。  
- 最强点：把“停顿”从固定常数变成可学习的时长分布，并能生成多种语调形状；对长复杂句断句错误与不自然语调直接有效。  
- 对 IndexTTS-2.5：直击“逗号停顿固定 0.6–1.0 s”和节拍器感。先统计三音色在逗号、句号、段末的停顿时长分布，用一个小 duration head 按“边界类型+上下文”预测分布并采样；把固定 0.6–1.0 s 改为按分布取值，保留上限约束以防拖沓。

**5. Total-Duration-Aware Duration Modeling for Text-to-Speech Systems**  
Venue: Interspeech 2024；CCF-C；2024。URL: https://www.isca-archive.org/interspeech_2024/eskimez24_interspeech.html  
- 训练方式：时长模型以“文本 + 目标总时长”为条件预测每个音素时长；MaskGIT 式时长模型提升质量与多样性；总时长可控，但各音素不必等比例缩放。  
- 最强点：控制整体语速的同时重新分配局部时长与停顿，避免“全局乘一个系数”的机械、均匀压缩感。  
- 对 IndexTTS-2.5：`duration_factor≈0.870` 正是节拍器感与停顿比例失真的来源之一。把全局缩放改为“目标总时长条件”：给定每段目标秒数，让时长头重新分配字/音素时长与停顿；先做 A/B：固定 0.870 vs 总时长条件，比较段内语速方差与盲听自然度。

**6. Long-Context Speech Synthesis with Context-Aware Memory**  
Venue: Interspeech 2025；CCF-C；2025。URL: https://arxiv.org/abs/2508.14713  
- 训练方式：Context-Aware Memory（CAM）块把长期记忆与局部上下文结合，跨段落动态更新并传递记忆；prefix mask 允许对前缀 token 双向注意力，同时保持生成单向。  
- 最强点：在不大幅增加上下文推理成本的前提下保持段落级韵律与音色一致；对“逐句合成再拼接”的伪段落问题有直接针对性。  
- 对 IndexTTS-2.5：维护跨段 memory（文本语义摘要 + 上一段声学 token 压缩表示），每段生成后更新；生成当前段时只对 memory 做 attention，不扩张完整 KV cache。

**7. Speaker-conditioned phrase break prediction for text-to-speech with phoneme-level pre-trained language model**  
Venue: Speech Communication 2026；CCF-B；2026。URL: https://doi.org/10.1016/j.specom.2025.103331  
- 训练方式：音素级预训练语言模型做短语断句预测，注入 speaker embedding；支持少样本说话人适配；LibriTTS-R 多说话人训练 + few-shot adaptation。  
- 最强点：少样本即可学新音色的断句偏好，正好解决“三音色语速/情绪未分别标定”。  
- 对 IndexTTS-2.5：每个音色录 5–10 分钟、标 100–200 个断句点，做 few-shot adapter；与停顿时长模型串联，先断句再定停顿长度。

**8. Comprehensive Benchmarking of Long-Form Speech Generation in Diverse Scenarios (LFSBench)**  
Venue: Findings of ACL 2026；CCF-A（Findings）；2026。URL: https://aclanthology.org/2026.findings-acl.112/  
- 训练方式：评测基准，不训练模型；1,101 个样本、17 个场景、7 项自动指标，覆盖声学、语义、表达性。  
- 最强点：把“韵律连贯、结构层级、长程一致性”量化，能暴露系统与真人录音在一致性和层级上的差距。  
- 对 IndexTTS-2.5：抽其 prosodic coherence/consistency 指标做中文小规模内测：固定 20 段脚本（含逗号、句号、段末三类边界），三音色各 3 个 seed，记录段间 F0/能量跳变与停顿分布；再补 8–12 人盲听做校准。

**同方向补充阅读**：Simple and Effective Multi-sentence TTS（Interspeech 2022）；TACA（Interspeech 2024）；ContextSpeech（Interspeech 2023）；CCSP（ACM MM 2024）；HiGNN-TTS（ASRU 2023）；Long-Form from Sentence-Level Corpus（Interspeech 2024）；PINTs（Interspeech 2023）；DiffProsody（TASLP 2024）；Rhythm-TTS（EACL Findings 2027）；GPT-Talker/CONCSS（对话上下文）。

**本方向判断**：现在做 MagpieTTS-LF 的 stateful chunk、停顿分布统计、标点 A/B；1–2 周做 CUC-VAE/ParaTTS 轻量 context encoder、speaker-conditioned 停顿预测、CAM 跨段 memory；ProsodyFM/Total-Duration-Aware 的完整训练留到长期。

---

### 3.3 方向三：流式/低延迟 TTS、分块生成、首包优化、打断与取消

**本方向回答**：首包 3.4–4.9 s 能压到多少；哪些是推理工程、哪些要改架构；打断和取消怎么验收。

**1. Faster IndexTTS-2: Accelerating and Streaming Autoregressive Zero-Shot Text-to-Speech Synthesis on GPUs**  
Venue: arXiv 2026（技术报告，非 CCF）；2026。URL: https://arxiv.org/abs/2607.21042  
- 训练方式：不重训，纯推理优化；对 512M AR GPT、96M flow-matching DiT、113M BigVGAN 类 vocoder 全部上 TensorRT/TensorRT-LLM，并做分模块 batching 与流式调度。  
- 最强点：与实验室模型同源，是唯一能直接照搬到 IndexTTS-2.5 的加速工作；GPT 最高 5.0×、端到端 3.6× 加速，质量基本不掉。  
- 对 IndexTTS-2.5：先做逐模块 latency profile，再依次接 TensorRT-LLM（GPT）与 TensorRT（DiT、vocoder）；24GB 显存下 batch 上限先设 1–2，优先保首包。注意这是 arXiv 数字，未复现，不能当基线。

**2. Efficient Incremental Text-to-Speech on GPUs**  
Venue: arXiv 2022（预印本，非 CCF）；2022。URL: https://arxiv.org/abs/2211.13939  
- 训练方式：不重训；Instant Request Pooling + Module-wise Dynamic Batching，把 T2S、声学模型、vocoder 各自做成可动态合批的流水线。  
- 最强点：把高并发下的首块延迟拆成“请求池 + 模块级动态批”的工程解法，与具体模型无关；单张 A10、100 QPS 下首块延迟 <80 ms。  
- 对 IndexTTS-2.5：实验室是队列版服务 + 2×5090，当前首包慢可能有一部分来自排队与模块串行；先测 QPS=1/2/4 下的 first-chunk 与 P95，再决定 batch 上限。

**3. Prosodic Boundary-Aware Streaming Generation for LLM-Based TTS with Streaming Text Input**  
Venue: Interspeech 2026；CCF-C；2026。URL: https://www.isca-archive.org/interspeech_2026/liu26i_interspeech.html  
- 训练方式：对预训练 LLM-based TTS 做“韵律边界感知”后训练；用 WhisperX 弱时间对齐数据教模型在内容边界早停；推理时用滑动窗口 prompt 保留上文文本与语音 token。  
- 最强点：直接解决“首段短”带来的韵律断裂与长文本崩溃；长文本 WER 从 71.0% 降到 4.8%，说话人/情感相似度分别相对提升 16.1%/1.5%。  
- 对 IndexTTS-2.5：与项目 P0“首段 10–12 字、首选第一个逗号、其余整句”完全同题；可照此做中文边界后训练，同时缓解段间韵律重置。先在 10–12 字首段 vs 整句做 A/B，盲听段间是否更顺。

**4. X2Streaming-TTS: Causal Token-Level Text-to-Speech from Streaming Text with Speech-State Inheritance**  
Venue: arXiv 2026（预印本，非 CCF）；2026。URL: https://arxiv.org/abs/2608.18661  
- 训练方式：token 级因果 TTS；uncertainty-aware buffering + 标点感知切分处理不完整文本；跨段用 causal speech-state inheritance 继承 Code2Wav 状态与 Talker 历史状态。  
- 最强点：直接针对“伪流式（等句子）”和“段间韵律/音色重置”两个痛点；单请求 TTFT 15.8 ms，128 并发中位 260.8 ms。  
- 对 IndexTTS-2.5：课程期内不重训；先做轻量版状态继承：S2M 用上一段最后 0.3–0.5 s mel 作 left context，vocoder overlap-add，T2S 用上一段末尾 token 作 prompt；完整状态继承写进后续工作。

**5. Robust and Efficient Autoregressive Speech Synthesis with Dynamic Chunk-wise Prediction Policy (DCAR)**  
Venue: ICASSP 2026；CCF-B；2026。URL: https://arxiv.org/abs/2506.22023  
- 训练方式：chunk-to-frame attention + multi-token prediction 训练；轻量 on-policy 模块按上下文决定每步预测几个 token；1 个 base head + n−1 个额外 head。  
- 最强点：不改 tokenizer，只在 AR 解码上做 chunk，和 IndexTTS 的 T2S 结构最兼容；2.61× 推理加速，WER 最多改善 72.27%。  
- 对 IndexTTS-2.5：给 T2S 加 2–4 个多 token 预测 head，用现有语音数据 finetune；先固定 chunk=2/3，不上 RL 策略，测 WER/自然度/首包。这是最可能在课程期内落地的模型级加速。

**6. Qwen3-TTS Technical Report**  
Venue: arXiv 2026（技术报告，非 CCF）；2026。URL: https://arxiv.org/abs/2601.15621  
- 训练方式：双轨 LM + 两套 tokenizer：25 Hz 单码本 + block-wise DiT；12.5 Hz 16 层多码本 + 轻量 causal ConvNet；5M+ 小时、10 语种；tokenizer 与模型 Apache 2.0。  
- 最强点：12.5 Hz 低帧率 + 因果 ConvNet 是首包 97 ms 的关键，且开源可复现。  
- 对 IndexTTS-2.5：直接证明“降 token 帧率”对首包的杠杆；IndexTTS-2.5 已把语义帧率 50→25 Hz，下一步可评估再降或改多码本并行。课程期内作为对照/备选引擎，不替换主模型。

**7. FireRedChat: A Pluggable, Full-Duplex Voice Interaction System with Cascaded and Semi-Cascaded Implementations**  
Venue: arXiv 2025（预印本，非 CCF）；2025。URL: https://arxiv.org/abs/2509.06502  
- 训练方式：系统级工程，不改模型；turn-taking controller（流式个性化 VAD + 语义 end-of-turn）、interaction module、dialogue manager；支持可控 barge-in。  
- 最强点：不改模型就能把现有级联链路升级为全双工；工程可落地。  
- 对 IndexTTS-2.5：实验室就是级联（ASR→LLM→TTS）；在现有链路加“流式 VAD + 语义 end-of-turn + 主说话人过滤”，区分真打断与噪声/旁人；把误打断率作为指标。

**8. FD-Bench: A Full-Duplex Benchmarking Pipeline Designed for Full Duplex Spoken Dialogue Systems**  
Venue: Interspeech 2025；CCF-C；2025。URL: https://www.isca-archive.org/interspeech_2025/peng25b_interspeech.html  
- 训练方式：评测 pipeline，不训练模型；用 LLM+TTS+ASR 生成 40+ 小时、293 段对话、1200 次打断，评打断处理、延迟管理与噪声鲁棒性。  
- 最强点：提供可复用的打断场景生成与指标框架；Moshi/Freeze-Omni/VITA-1.5 都仍不会好好打断。  
- 对 IndexTTS-2.5：目前“浏览器真实首声、打断停声 0 样本”；用其思路造 50–100 条中文打断脚本（不同位置/语速/噪声），测打断成功率、打断延迟、误打断率、打断后残留。

**同方向补充阅读**：CosyVoice 2；VoXtream（ICASSP 2026，首词即出声）；S5-TTS（Interspeech 2026，limited lookahead）；InstantSpeech（ICASSP 2025，首批词即流式）；PSW-Speech（NeurIPS 2026，prefixed sliding window）；VALL-E（TASLP 2025，codec LM 背景）；SALM-Duplex（Interspeech 2025，barge-in 指标）；VoiceChat-TTS（arXiv 2026，cancel/hold 与 KV cache）。

**本方向判断**：现在做 latency 分解、request pool/分模块 batching、vocoder 分块、首块短策略；1–2 周做 TensorRT 集成、DCAR MTP 头、stateful chunk；CosyVoice2/CaDiS 的流式 S2M 重训留到长期。

---

### 3.4 方向四：低资源微调与数据工程（让 TTS 更好听）

**本方向回答**：1–5 分钟/音色能做什么；如何避免 LoRA 合并后的遗忘；录音该选哪些句子；情绪数据怎么配比。

**1. ADAPTERMIX: Exploring the Efficacy of Mixture of Adapters for Low-Resource TTS Adaptation**  
Venue: Interspeech 2023；CCF-C；2023。URL: https://www.isca-archive.org/interspeech_2023/mehrish23_interspeech.html  
- 训练方式：每个 decoder 层放多个 residual adapter，用 top-k token 路由混合；只训练 11.62% 参数；1 分钟和 10 分钟新说话人数据适配。  
- 最强点：极低数据（1 分钟）下说话人偏好提升约 5%，超过全量微调与单 adapter。  
- 对 IndexTTS-2.5：直接对应每人 1–5 分钟；MoA 可让三音色共享主干、各自路由，降低 5090 显存与训练成本。先离线合并上线，再评估是否影响首包延迟。

**2. VoiceTailor: Lightweight Plug-In Adapter for Diffusion-Based Personalized Text-to-Speech**  
Venue: Interspeech 2024；CCF-C；2024。URL: https://www.isca-archive.org/interspeech_2024/kim24_interspeech.html  
- 训练方式：用权重变化率分析选出扩散解码器中最该适配的模块，只插 LoRA（0.25% 参数）；speaker embedding 与 LoRA 双条件；classifier-free guidance 强化说话人一致性。  
- 最强点：约 500 步、lr 1e-4、单卡 A100 约 15 秒；只调 0.25% 参数；alpha 是可解释的音色相似度旋钮。  
- 对 IndexTTS-2.5：小卡 LoRA 合并后可保留一个 alpha 旋钮，按场景调“像小卡”的程度；红红/小U 也可用同样方式各训轻量 adapter，避免全参微调。四语调可各训 rank 4–8 的 LoRA，不 merge，推理热插拔。

**3. Parameter-Efficient Fine-Tuning for Low-Resource Text-to-Speech via Cross-Lingual Continual Learning**  
Venue: Interspeech 2025；CCF-C；2025。URL: https://www.isca-archive.org/interspeech_2025/kwon25_interspeech.html  
- 训练方式：Conditioning Adapter（文本嵌入）、Prompt Adapter（输入表征）、DiT LoRA Adapter（语音生成）三类 adapter；冻结主干；仅 1.72% 参数、12 小时单说话人数据、单张 TITAN RTX。  
- 最强点：资源预算与实验室几乎 1:1，是可直接复现的低资源配方；持续学习思路适合在已有中文基座上加新音色/新风格。  
- 对 IndexTTS-2.5：直接照搬三 adapter 组合；先冻结基座，只训 adapter；在 12 小时级数据上做音色与韵律风格适配；保留中文回归集防遗忘。

**4. Bayesian Parameter-Efficient Fine-Tuning for Overcoming Catastrophic Forgetting**  
Venue: IEEE/ACM TASLP 2024；CCF-B；2024。URL: https://publications.idiap.ch/publications/show/5428  
- 训练方式：指出 LoRA 等 PEFT 仍会灾难性遗忘；用对角或 Kronecker 分解的 Laplace 近似正则约束微调层，保住预训练能力。  
- 最强点：直接命中“小卡 LoRA 合并后基座能力/情绪被洗掉”的风险，方法通用且实现成本不高。  
- 对 IndexTTS-2.5：三音色+四语调多 adapter 合并时最需要；2×5090 可承受 Kronecker 近似。每次 LoRA/Adapter 微调后加正则，用固定 50 句回归集监控基座情绪与音色是否漂移。

**5. Rasa: Building Expressive Speech Synthesis Systems for Indian Languages in Low-resource Settings**  
Venue: Interspeech 2024；CCF-C；2024。URL: https://www.isca-archive.org/interspeech_2024/srinivasavaradhan24_interspeech.html  
- 训练方式：多语言表达性 TTS 数据配比：每语言 10 小时中性 + 每种 Ekman 情绪 1–3 小时；1h 中性+30min 表达性仅达 Fair，中性扩到 10h 可显著提升表达性。  
- 最强点：少见的情绪数据配比定量结论，直接指导数据工程。  
- 对 IndexTTS-2.5：1–5 分钟/人远低于 30 分钟表达性门槛；必须靠预训练+adapter，且应优先扩中性数据。情绪数据按 10–30% 配；1–5 分钟场景只做 adapter，不指望从零学情绪。

**6. Diversity-Based Core-Set Selection for Text-to-Speech with Linguistic and Acoustic Features**  
Venue: ICASSP 2024；CCF-B；2024。URL: https://keio.elsevierpure.com/en/publications/diversity-based-core-set-selection-for-text-to-speech-with-lingui/  
- 训练方式：用语言与声学特征的多样性 core-set 选择，从大语料抽轻量子集且保持合成质量，优于音素均衡选样。  
- 最强点：直接回答“5 分钟该读哪些句子”，比随机或音素均衡更稳。  
- 对 IndexTTS-2.5：录制脚本改为多样性选句（覆盖音素/声调/句长/情绪），每音色 60–80 句；先做随机与 core-set 的 ABX。

**7. TTSOps: A Closed-Loop Corpus Optimization Framework for Training Multi-Speaker TTS Models From Dark Data**  
Venue: IEEE/ACM TASLP 2025；CCF-B；2025。URL: https://arxiv.org/abs/2506.15614  
- 训练方式：自动收集、按质量选择清洗方法、用预测 MOS 做 evaluation-in-the-loop 选样，语料与模型共同迭代；日语 YouTube 数据实验。  
- 最强点：把数据选择做成可自动迭代的闭环，兼顾自然度与说话人多样性。  
- 对 IndexTTS-2.5：实验室缺 MOS/ABX，正好可用自动 MOS 代理补评测；搭轻量闭环“录 5 分钟→UTMOS/SEC 打分→剔除异常句→重训 adapter”；先把评测脚本落地。

**8. Learning Fine-Grained Controllability on Speech Generation via Efficient Fine-Tuning**  
Venue: Interspeech 2024；CCF-C；2024。URL: https://www.isca-archive.org/interspeech_2024/chien24b_interspeech.html  
- 训练方式：冻结 Voicebox，加 cross-attention 条件模块；系统比较 full fine-tuning、LoRA、bias-tuning、adapter 等组合；跨三种条件生成任务验证。  
- 最强点：给出可直接照抄的 PEFT 配方（LoRA+bias），并证明不会牺牲生成质量。  
- 对 IndexTTS-2.5：IndexTTS 若要新增情绪/语气条件，最稳的是 LoRA+bias，而不是全量微调；先做小规模消融（仅 LoRA、仅 bias、两者合用）。

**同方向补充阅读**：YourTTS（ICML 2022，20 秒微调）；Noise-Augmented ForwardTacotron（ICASSP 2025，5 分钟加噪）；UnitSpeech（Interspeech 2023，无转写适配）；ATP-TTS（ICASSP 2025，伪标签）；Unsupervised Pre-Training（ICASSP 2023）；EmoKnob（EMNLP 2024，few-shot 情绪）。

**本方向判断**：现在做 60–80 句多样性录音脚本、参考音质量门槛、LoRA alpha + 50 句回归；1–2 周做 ADAPTERMIX/PEFT/LoRA+bias 对照、Bayesian 正则、TTSOps 闭环；全参微调不做。

---

### 3.5 方向五：TTS 评测与听感验收

**本方向回答**：5 人 × 30 句能得出什么结论；主指标用什么；哪些客观指标只能做预筛；怎么避免“改了但听不出”。

**1. Direct comparison tests for effective evaluation of text-to-speech with a small number of listeners**  
Venue: Computer Speech & Language, Vol. 102；CCF-C（补充）；2027（2026 年在线优先）。URL: https://doi.org/10.1016/j.csl.2026.102042  
- 训练方式：感知实验方法学研究，非训练；比较 MOS、AB 成对偏好、Best-Worst Scaling 在会话时长、听者一致性、显著差异数量、系统排序四个维度的表现。  
- 最强点：直接回答“人少怎么做可靠评测”；BWS 单位时间获得更多评分，AB 更适合两两比较。  
- 对 IndexTTS-2.5：3–6 人、每音色 8–12 句，用 AB 做“哪条更像同一个人在自然说话”，用 BWS 做四语调排序；用 clustered SE 处理同一听者/同一句的相关性。

**2. The limits of the Mean Opinion Score for speech synthesis evaluation**  
Venue: Computer Speech & Language 2024；CCF-C（补充）；2024。URL: https://doi.org/10.1016/j.csl.2023.101577  
- 训练方式：感知实验复现与统计分析，非训练；复现 Blizzard 2013 四组实验，发现 MOS 随测试设计、低质量系统比例、时间漂移而变，存在 range-equalizing bias。  
- 最强点：用实验证据说明“3 个人打 MOS”不可靠，尤其当系统接近人声时。  
- 对 IndexTTS-2.5：课程项目只有 3–6 名组员，继续用 5 分 MOS 会得到不可复现的结论。必须改为 AB/ABX 强制选择或 BWS，并报告置信区间。

**3. TTSDS2: Resources and Benchmark for Evaluating Human-Quality Text to Speech Systems**  
Venue: ICLR 2026；CCF-A；2026。URL: https://proceedings.iclr.cc/paper_files/paper/2026/hash/31888563b194f9bb33ce1aebc7e1551c-Abstract-Conference.html  
- 训练方式：无需训练；比较合成语音分布与真实语音分布的接近程度，覆盖说话人身份、可懂度、韵律三个感知因子；16 个客观指标、14 种语言、20 个系统、1.1 万条主观评分。  
- 最强点：16 个指标中唯一在所有领域/主观分数上 Spearman ρ>0.5（平均 0.67）；能区分接近人声的系统。  
- 对 IndexTTS-2.5：作为可复现的自然度主指标，先筛掉明显退步的版本，再把人力留给四语调 ABX。需确认其 14 语言是否含中文及中文参考分布；不含则只能做相对比较。

**4. SpeechJudge: Towards Human-Level Judgment for Speech Naturalness**  
Venue: ICLR 2026；CCF-A；2026。URL: https://arxiv.org/abs/2511.07931  
- 训练方式：SpeechJudge-Data 含 99K 语音对；SpeechJudge-GRM 基于 Qwen2.5-Omni-7B，两阶段 SFT + GRPO；可作 reward model。  
- 最强点：目前最强开源语音自然度裁判之一，与人类一致率 77.2%（@10 79.4%），高于 Bradley-Terry 的 72.7%；同时诚实指出 AudioLLM 也会错。  
- 对 IndexTTS-2.5：2×5090 可跑 7B reward model（量化/多卡），适合做 pairwise 预排序；只有它认为“明显更好/更差”的样本才进人工，人工仍是最终裁判。

**5. Prosodic ABX: A Language-Agnostic Method for Measuring Prosodic Contrast in Speech Representations**  
Venue: Interspeech 2026；CCF-C；2026。URL: https://arxiv.org/abs/2604.02102  
- 训练方式：ABX 判别实验；跨语言最小对（英语重音、日语 pitch accent、普通话声调）；SSL 层间比较；无需标签、少量样本。  
- 最强点：语言无关、低成本，直接对应普通话声调和日语 pitch accent。  
- 对 IndexTTS-2.5：用 8 个最小对（如妈/麻/马/骂、句末升/降）做 ABX；如果新模型不能更好区分声调，说明韵律建模没学到，而不是“偏好”问题。

**6. Analyzing and Improving Speaker Similarity Assessment for Speech Synthesis**  
Venue: SSW13 - Interspeech 2025 Speech Synthesis Workshop；CCF-C（workshop）；2025。URL: https://arxiv.org/abs/2507.02176  
- 训练方式：表示分析 + 新指标 U3D；分析 ASV embedding 用于 speaker similarity 的偏差：主要捕捉 timbre/pitch range 等静态特征，忽略 rhythm 等动态特征。  
- 最强点：直接挑战“SECS 高就等于像”的假设，给出节奏维度。  
- 对 IndexTTS-2.5：SMOS 之外加 U3D 或语速/停顿时长分布；SECS 高但 U3D 低时，判“音色像但说话方式不像”。小卡 LoRA 合并后尤其要查。

**7. ASR-Roundtrip Evaluation Can Mask Context- and Convention-Dependent Reading Errors in Chinese News TTS**  
Venue: arXiv 2026（预印本，非 CCF）；2026。URL: https://arxiv.org/abs/2608.10606  
- 训练方式：case audit + span-isolation 诊断；110 个高风险 case 中 46 个 masked false negatives；Qwen3-ASR 表面恢复 40/97，Paraformer 仅 2/97。  
- 最强点：直接打中中文多音字/语境读音的评测盲区，给出可操作的 span 诊断。  
- 对 IndexTTS-2.5：30 句里有数字/多音字/英文；只报 CER 会漏报“听起来错但 ASR 对”。对 5 条高风险句做人工逐字听写 + span-isolation（可疑词单独合成再 ASR）；CER 只作辅助。预印本，引用时标注。

**8. Paraformer: Fast and Accurate Parallel Transformer for Non-autoregressive End-to-End Speech Recognition**  
Venue: Interspeech 2022；CCF-C；2022。URL: https://arxiv.org/abs/2206.08317  
- 训练方式：非自回归并行 Transformer ASR；CIF 预测 token 数/隐变量、glancing LM、MWER 训练；中文 AISHELL-1/2 与 20k 小时工业任务上媲美自回归，10× 加速。  
- 最强点：中文 ASR 快且准，适合批量 CER。  
- 对 IndexTTS-2.5：Paraformer 做主 CER，Whisper 做交叉；按字算 CER，另报删除/插入/替换；多音字句单独看。

**同方向补充阅读**：UTMOS（Interspeech 2022）；DDOS（Interspeech 2022）；VoiceMOS 2022/2023/2024；Rethinking MUSHRA（TMLR 2025）；EmergentTTS-Eval（NeurIPS 2025）；Auditory LLM（ICASSP 2025）；Vo-Ve（Interspeech 2025）；Turn-taking Cues（Interspeech 2023）；LREC 2024 五维评测；WenetSpeech4TTS/EMOVIE（中文数据）。

**本方向判断**：现在做 30 句分层 + 5 人 AB/CMOS + 客观指标并行；1–2 周做 TTSDS2/SpeechJudge 校准、Prosodic ABX、SECS+U3D；MUSHRA 只作探索，单人 MOS 不作为主结论。

---

### 3.6 方向六：中文/日文文本前端、发音与多语言

**本方向回答**：多音字、数字/单位、中英混读、标点/停顿、日语 kana 怎么最小改动落地；哪些能注入、哪些不能。

**1. g2pW: A Conditional Weighted Softmax BERT for Polyphone Disambiguation in Mandarin**  
Venue: Interspeech 2022；CCF-C；2022。URL: https://arxiv.org/abs/2203.10430  
- 训练方式：可学习的条件加权 softmax 代替固定候选读音硬掩码；目标多音字和词性一起条件化到 BERT 输出；POS 与 G2P 共享编码器联合训练。  
- 最强点：CPP 上约 99% 准确率；提供 pip 包与 ONNX 离线模型，工程可用性最好。  
- 对 IndexTTS-2.5：IndexTTS 前端本身没有多音字 G2P，g2pW 正好补这一层：输出拼音后按需注入 `<字|PINYIN+声调>`。2×5090 上 CPU/ONNX 推理即可。先用 pypinyin，回归不通过再上 g2pW。

**2. PolyBench: Benchmarking LLM-based TTS Systems for Chinese Polyphone Disambiguation**  
Venue: Interspeech 2026；CCF-C；2026。URL: https://www.isca-archive.org/interspeech_2026/lu26_interspeech.html  
- 训练方式：无训练；构建覆盖 494 个多音字、88 个多音词的多类别测试集，用 Large Audio Language Model 自动打标，系统评测 17 个开源 LLM-TTS。  
- 最强点：最新、最直接地暴露 LLM-TTS 短板：最好系统仅 82.02%，方言/口语/文白异读更差。  
- 对 IndexTTS-2.5：可直接拿来做三音色验收协议；也证明“大模型自己会读对”不成立，外部 G2P/词典仍必需。

**3. CVTE-Poly: A New Benchmark for Chinese Polyphone Disambiguation**  
Venue: Interspeech 2023；CCF-C；2023。URL: https://www.isca-archive.org/interspeech_2023/zhang23h_interspeech.html  
- 训练方式：数据集构建 + 基线监督训练；修正 CPP 与最新官方字典不一致的标注、缓解类别不平衡；845,254 样本，约为 CPP 的 10 倍。  
- 最强点：暴露 CPP 的错标与长尾偏差，规模大、类别更均衡。  
- 对 IndexTTS-2.5：抽取常用字/领域词子集进 60–80 句回归集，按音色分别报准确率；注意数据来源与授权，只做内部评测。

**4. An End-to-End Chinese Text Normalization Model Based on Rule-Guided Flat-Lattice Transformer (FlatTN)**  
Venue: ICASSP 2022；CCF-B；2022。URL: https://ieeexplore.ieee.org/document/9747316  
- 训练方式：以汉字为直接输入，把专家规则注入 Flat-Lattice Transformer 做端到端中文 TN，避免规则与神经网络两级串联的误差传播；发布大规模中文 TN 数据集。  
- 最强点：非标准词分类约 99.1%，代码与数据开源。  
- 对 IndexTTS-2.5：IndexTTS 的 front.py 在 Linux 已用 WeTextProcessing/tn（与 FlatTN 同源），macOS 用 wetext；再做全量 TN 是重复劳动。只补领域数字/单位/缩写规则和白名单，用 FlatTN 数据做回归。

**5. Improving Mandarin Prosodic Structure Prediction with Multi-level Contextual Information**  
Venue: Interspeech 2022；CCF-C；2022。URL: https://www.isca-archive.org/interspeech_2022/chen22b_interspeech.html  
- 训练方式：BERT 分层编码字、句、篇章三级上下文，多任务解码器联合预测韵律词 PW、韵律短语 PPH、语调短语 IPH 边界。  
- 最强点：把篇章级上下文引入中文韵律预测，三级边界联合建模优于单句基线。  
- 对 IndexTTS-2.5：IndexTTS 不接收边界标签；只能把预测边界转成标点/分句，收益不确定且增加一次模型推理。借“句号切段、逗号轻量化”的标点策略，不部署 PSP 模型。

**6. Improving Bilingual TTS Using Language And Phonology Embedding With Embedding Strength Modulator**  
Venue: Interspeech 2023；CCF-C；2023。URL: https://www.isca-archive.org/interspeech_2023/yang23k_interspeech.html  
- 训练方式：用掩码音系嵌入区分英语音系变体，并用强度调制器动态控制语言/音系嵌入的影响，让中文母语说话人合成更标准的英文。  
- 最强点：不换说话人也能明显改善英文发音的标准度。  
- 对 IndexTTS-2.5：普绪喀回复会夹 CBT、PTSD 等英文术语；可借“音系嵌入/发音变体”思想做白名单，但 IndexTTS 不暴露嵌入层。英文词走 CMU 音素 + 缩写白名单；不重训模型。

**7. Polyphone Disambiguation and Accent Prediction Using Pre-Trained Language Models in Japanese TTS Front-End**  
Venue: ICASSP 2022；CCF-B；2022。URL: https://arxiv.org/abs/2201.09427  
- 训练方式：显式形态分析特征 + BERT/Flair 隐式预训练特征融合，联合做日语多音字消歧和重音预测。  
- 最强点：多音字消歧 +5.7 个点、重音预测 +6.0 个点；前端合成 MOS 接近用真值读音/重音的系统。  
- 对 IndexTTS-2.5：日语仅 FGO 内部研究，不能商用；IndexTTS-2.5 只接受 kana 读音，不接受重音核，只能借多音字/读音部分。用其“显式+隐式特征”思路做日语读音白名单；重音预测不落地。

**8. Prompt-to-Correct: Automated Test-Time Pronunciation Correction with Voice Prompts**  
Venue: ICASSP 2025；CCF-B；2025。URL: https://ieeexplore.ieee.org/document/10889824  
- 训练方式：无训练；测试时用一段正确读音的语音提示（任何音色/口音）做语音编辑，把正确读音拼接进合成音频；不需要外部强制对齐器找编辑边界。  
- 最强点：把发音纠正从“改音素序列”变成“给一段正确读音”，对生产 TTS 的难词很实用。  
- 对 IndexTTS-2.5：可作为极难专名的兜底；但要把词级音频无缝拼进 IndexTTS 输出，工程复杂，课程内优先级低于词典+拼音注入。先做词典/pinyin；只有个别专名仍错时，预生成正确读音再拼接。

**同方向补充阅读**：Dict-TTS（NeurIPS 2022，词典先验）；DLM（NAACL 2024，长尾多音字）；G2PL（ICASSP 2023，词典 adapter）；Span-Based Mandarin PSP（ICASSP 2022，免分词韵律树）；ZSTN（TASLP 2024，跨语言 TN）；G2PA（Interspeech 2024，音频辅助 G2P）；Kurihara Japanese G2P（Interspeech 2024，词典约束 + 连浊）；Polyphone BERT（Interspeech 2022）。

**本方向判断**：现在做领域词典/白名单、pypinyin、标点 A/B、英文 CMU；1–2 周做 g2pW 回归、PolyBench/CVTE-Poly 子集评测；日语仅内部 kana 白名单，不做重音核；不重训前端、不做全句拼音标注。

---

## 4. 未核实条目与不能写进最终报告的内容

### 4.1 明确剔除（verified = 待核）

以下 2 条不在本报告正文引用，也不能写进最终报告/答辩材料：

1. **Natural language guidance of high-fidelity text-to-speech with synthetic annotations**（Lyth & King，arXiv 2402.01912，2024）。JSON 标注“常引作 ICML 2024，venue 待核；CCF 待核”。不能写成 ICML 2024 论文，也不能引用其“45K 小时/Parler-TTS”结论作为已发表证据。
2. **InstructTTSEval: Benchmarking Complex Natural-Language Instruction Following in Text-to-Speech Systems**（arXiv 2506.16381，2025）。JSON 标注“arXiv 2025；正式 venue 未确认”。不能写成正式 benchmark 论文。

### 4.2 部分核实/需降级引用

- **PSW-Speech（NeurIPS 2026）**：JSON 只核对了 NeurIPS 2026 展示镜像页，未取得 OpenReview/正式 proceedings 页码；引用时写“NeurIPS 2026 poster，待正式 proceedings 核对”，不要引用其定量数字。
- **Stream-TTS（ICASSP 2025）**：IEEE 页未抓取，RTF 0.0795/MOS 4.09 来自检索摘要；不能当基线。
- **VALL-E（TASLP 2025）**：IEEE 页未抓取；只能作“codec LM 背景”，不能声称其讨论流式/低延迟。
- **JTubeSpeech（ICASSP 2022）**：arXiv 标注“submitted to ICASSP 2022”，正式收录状态未在页面确认；引用时注明。
- **MagpieTTS-LF（Interspeech 2026）**：arXiv 页标注 journal reference，但正式 camera-ready 未核对；方法可用，数字需谨慎。
- **IndexTTS 2.5 Technical Report（arXiv 2601.03888）**：是技术报告，不是 CCF 论文；25 Hz、Zipformer S2M、GRPO 等细节必须先在本地代码核实，再写进最终报告。
- **Faster IndexTTS-2、X2Streaming、Qwen3-TTS、FlashTTS、M5-TTS、CaDiS、VoxAudio、MelFlow 等 2026 arXiv 预印本**：未同行评审；其 97 ms/102 ms/150 ms/3.6×/2.61× 等数字是原文/摘要报告，不是实验室复现值。最终报告只能写“文献报告值”，不能写“我们可达”。
- **Do You Hear What I Mean?、EmoDiff、PromptTTS 等**：JSON 给的是项目页/GitHub 页而非出版社页；venue 可按 JSON 写，但引用格式要补正式出版社页后再定稿。
- **所有 DOI**：本报告只使用 JSON 中出现的 URL；未逐一打开出版社页核对 DOI。最终报告若需 DOI，必须从出版社页补，不能凭记忆填写。

### 4.3 结论层面的“未核实”

- “25 Hz 把 token 数减半”依赖 IndexTTS-2.5 本地实现；若本地仍是 50 Hz 或混合帧率，结论要改。
- “首包 3.4–4.9 s 的主因是等 120 token”目前是假设，不是实测；必须先做 latency 分解。
- “80 ms 段间静音是否足够自然”没有中文听测证据；需要 A/B，不要直接写死。
- “四语调差异不足”目前是主观观察；需要 emotion2vec 混淆矩阵 + 5 人 ABX 才能定性。
- “小卡 LoRA 合并导致遗忘/音色漂移”需要合并前/后同句 ABX；文献只提供方法，不提供 IndexTTS 上的结论。
- “1–5 分钟/人 + 四语调情绪保持”几乎没有公开研究；Rasa 的 30 分钟表达性门槛、YourTTS 的 20 秒适配都不能直接外推到“四语调”。
- “5 人 × 30 句能检出 0.3 MOS”不成立；按 SD≈0.8、ICC≈0.3 估算，最小可检测差异约 0.4–0.6 MOS，只能做 pilot。

---

## 5. 12.08–12.20 执行计划与验收指标

### 5.1 总原则

- **先评测与数据，再推理期优化，最后才考虑微调。** 理由：冻结期短；5 人听测是瓶颈；推理/数据改动可回滚；微调会引入遗忘与归因困难。
- 12-20 前只做“可回滚、可归因、不改变模型权重”的改动；最多保留一个受控微调实验（DCAR MTP heads 或 LoRA+bias），12-14 做 go/no-go；不通过就放弃，不占用冻结前 buffer。
- 所有改动加 feature flag、版本号、随机种子、数据 manifest；每个合成样本记录配置，避免“四个改动一起上，无法归因”。
- 不把“首包”和“全双工/打断”混成一个指标；不把“UTMOS 4.2”对外宣传；不把 MUSHRA 当主结论。

### 5.2 日程

**Phase 0：基线、协议、数据（12-08 至 12-09）**
- 12-08：冻结 baseline tag；写 latency 分解脚本（T2S/S2M/vocoder/网络/播放）；定 30 句测试集 + 60–80 句回归集；招募 5 名听者、知情同意；听测页面骨架。
- 12-09：跑 baseline 客观指标（首包 P50/P95、RTF、停顿分布、SECS、CER、灾难失败率）；建每音色 3–5 条参考音库（10–15 s，授权、SNR/混响/削波检查）；确定四语调五因素模板初稿。

**Phase 1：推理、前端、数据（12-10 至 12-11）**
- 12-10：request pool + 分模块 batching；BigVGANv2 20–40 ms 分块 overlap-add 测试；stateful chunk 原型（前段末尾 token + 文本摘要 prefix）；token-count duration 开关。
- 12-11：领域词典/pypinyin；标点 A/B（删除/换「、」/换「。」）；英文 CMU/缩写白名单；跑客观回归；两人 dry-run 听测页面，修 bug，冻结协议。

**Phase 2：正式听测与统计（12-12 至 12-13）**
- 12-12：合成 180 条波形（30 句 × 3 音色 × 2 系统）；正式听测 block 1–3。
- 12-13：正式听测 block 4–6；开始统计（mixed model、bootstrap CI、ICC）；整理失败样本。

**Phase 3：一个受控微调 + 关键实验（12-14 至 12-17）**
- 12-14：go/no-go。若 baseline 稳定、数据/对齐就绪，启动 DCAR MTP 头（2–4 head，chunk=2/3）或 LoRA+bias；否则只做 stateful chunk/停顿预测。
- 12-15：微调训练/评估；同时跑 stateful chunk 与停顿预测的离线 A/B。
- 12-16：微调 vs baseline 同句 ABX；若 CMOS 无正向或 SECS 掉，直接回滚；若正向，保留候选。
- 12-17：最终回归；失败案例审计（空音频/早停/重复/多音字/段边界）；更新文档。

**Phase 4：冻结与归档（12-18 至 12-20）**
- 12-18：buffer，重跑失败实验；冻结候选配置。
- 12-19：最终验收跑（30 句 + 回归集 + 打断脚本）；归档结果、配置、种子、数据清单。
- 12-20：开发冻结，打 tag，交接。
- 12-21 至 12-28：写报告/做演示，不再做高风险改动；只允许文档、话术、演示脚本。

### 5.3 验收指标表

下表中的“通过线”是项目建议值，不是论文结论；必须先用 baseline 校准，再在 12-11 冻结。

| 维度 | 指标 | 测量方法 | 建议通过线 | 阻断条件 |
|---|---|---|---|---|
| 首包 | P50/P95 首包延迟 | 文本定稿→首个可听 PCM；同时报 T2S/S2M/vocoder/网络/播放分项 | P95 ≤2.5 s（目标），不劣于 baseline；stretch 2.0 s | 任一模块退化导致 P95 超 baseline 10% |
| 首块 | 首块字数/边界 | 10–12 字或首个逗号；记录首块时长 | 首块≤1.2 s 音频；后续块 40–60 字 | 首块过短导致段间断裂不可接受 |
| 打断 | 停止延迟、残留、误打断 | 用户 barge-in→音频停止；cancel residual；false interruption rate | 停止 P95 ≤200 ms；残留 ≤50 ms；误打断 ≤5%；barge-in 成功 ≥90% | 残留 >100 ms 或误打断 >10% |
| 自然度 | CMOS/MOS | 5 人 × 30 句 × 3 音色 × 2 系统；AB/CMOS 为主 | CMOS ≥+0.3 且 95%CI 排除 0；或 MOS ≥+0.3 且 CI 排除 0 | 无正向或 CI 跨 0 |
| 音色一致性 | SMOS、SECS、U3D | 对照参考音；SECS 均值 + 5% 分位；U3D/语速/停顿 | SMOS 下界 >−0.3；SECS 均值不降 >0.02；5% 分位不降 | 出现明显换人/串音 |
| 韵律 | 逗号/句号/段末停顿分布；段边界 F0/能量/语速跳变 | 强制对齐/脚本统计；20 段固定脚本，3 seed | 停顿从固定 0.6–1.0 s 变为上下文相关；段边界跳变不劣于 baseline | 段间 F0/能量跳变显著变大 |
| 情绪 | 情绪贴切度 1–5；emotion2vec 混淆矩阵 | 四语调各 8–12 句；2 名标注者预试 | 贴切度不低于 baseline；混淆矩阵对角线提升 | 情绪“更冲”但不贴切，或音色漂移 |
| 可懂度/鲁棒 | CER、删除/插入/替换、重复 n-gram、空音频/早停 | Paraformer 主 CER，Whisper 交叉；90 条×2 次采样 | CER 不升 >1 pp；灾难失败 0/180；ASR 回译失败 <2/90 | 出现空音频/早停/重复 |
| 回归 | 60–80 句固定集 | 三音色各跑一遍，版本对比 | 无一处退化 >10%；无新增多音字错误 | 回归集明显退化 |
| 合规 | 数据/音色清单 | 每条参考音/训练数据记录授权与用途 | 全部可追溯；FGO 仅内部 | 出现未授权音色/商用 FGO |

### 5.4 统计方案

- 主终点：自然度 CMOS、SMOS 非劣、首包 P95、打断停止延迟。
- 模型：ordinal/linear mixed model（system × voice + type + (1|listener) + (1|sentence)）；报 listener 固定效应敏感性。
- 效应量：Cohen d_z / Cliff delta；按听者 bootstrap 10k 得 95%CI；ICC(2,k)/Krippendorff alpha 报信度；3 个主终点 Holm 校正。
- 5 人 × 30 句是 pilot：只报效应量 + CI，不把 p<0.05 当强证据；最小可检测差异约 0.4–0.6 MOS。
- 客观-主观相关：同一 180 条波形上算 Spearman/Pearson；|r|<0.5 的客观指标不得单独作为验收。
- 三角验证：主观主终点过 + 至少一个客观指标同向 + 无灾难失败，才接受“更好听”；冲突时回到失败样本听审。

---

## 6. 引用与合规红线

1. **不编造论文、DOI、venue、CCF 等级。** 本报告只使用 JSON 中实际出现且 verified 非“待核”的条目；2 条待核已剔除。最终报告若补 DOI，必须从出版社页逐条核对。
2. **区分“同行评审”与“技术报告/预印本”。** arXiv 的 97 ms/102 ms/150 ms/3.6× 不能写成“已复现基线”；IndexTTS-2.5 技术报告不是 CCF 论文。
3. **FGO 日语包只做内部研究。** 不进入商用链路、不进入正式报告/演示、不作为可公开复现的实验材料；需要日语对照时用可公开引用的 JTubeSpeech 只做可懂度/相似度辅助，且注明其正式收录状态待核。
4. **音色/参考音必须授权。** 不克隆未授权真人；公开数据集（SpeechCraft/TextrolSpeech/Parler-TTS/WenetSpeech4TTS/EMOVIE）商用/再分发前逐项核对源语料许可。
5. **小卡 LoRA 合并要留回归集。** 合并前/后同句 ABX；监控 SECS、F0 分布、长句换人、情绪指令敏感度；必要时保留未合并 adapter + alpha。
6. **5 人听测不宣称句子级显著。** 只做 system-level pilot；报告 CI、效应量、个体听者分数、留一法敏感性。
7. **不靠 temperature 提情绪。** 情绪差异来自结构化 prompt、α 强度、参考音、段内轨迹；temperature 只影响多样性，不解决“贴切度”。
8. **不把“全双工”当银弹。** TASTE2 在 2×A6000 + TensorRT 上平均首音频仍 2.701 s；全双工与低首包要分开立指标。

---

## 7. 附：检索覆盖与论文数量

- 六份 JSON 共约 **180 条**（含跨方向重复），本报告精选 **48 条**（每方向 8 条），其余作为“同方向补充阅读”。
- Venue 分布：CCF-A 会议（AAAI/NeurIPS/ICML/ICLR/ACL/ACM MM/IJCAI）约 20 条；CCF-B 会议（ICASSP/EMNLP/NAACL/COLING）约 15 条；CCF-B 期刊（TASLP/TAFFC/JSTSP/Speech Communication）约 8 条；CCF-C（INTERSPEECH/ASRU/SLT/LREC）约 15 条；arXiv 技术报告/预印本约 20 条。
- **A 刊覆盖很薄**：TPAMI/JMLR 等 CCF-A 刊几乎没有专门的 TTS 听感验收论文；TTS 评测方法主要在 A/B 会与 Speech 会议。最终报告应如实说明这一空白，不要硬凑 A 刊引用。
- 检索限制：JSON 明确记录 WebSearch 预算约 200 次后耗尽，2026 年下半年新论文可能仍有遗漏；本报告不声称“穷尽”。
- 本报告主体是“调研合并 + 执行方案”，**不含新训练、新听测结果**；第 8 节记录本次落地的代码改动与单元测试，但仍需在实验室 5090 上做真实听测；所有通过线均为建议值，需在 12-08 至 12-11 用 baseline 校准后冻结。

---

## 8. 本次落地的代码改动（2026-12-08）

本节只记录**已经写进仓库、跑过单元测试**的改动；不把“计划”写成“已完成”。

### 8.1 首块短、后续整句

- `wanghao/voice/stream_plan.py`：新增 `normalize_text()` 与 `split_first_chunk()`。只在标点后切，首块 5–16 字，优先句末标点、其次逗号；没有自然边界就不切。用 NFC 而不是 NFKC，避免把中文全角逗号/冒号改成 ASCII。
- `wanghao/voice/lab.py`：`synthesize()` 默认发两次请求——首块 `max_tokens=24`，剩余原文 `max_tokens=120`；两次共用音色与情感参数。`first_chunk=False` 或 `PSYCHE_TTS_FIRST_CHUNK=0` 一键回退单请求，用于 A/B 与线上回滚。
- `app/media.py`：新增 `PSYCHE_TTS_BACKEND=lab|cloud|auto` 选路；`auto` 先探活 `/health` 且要求 `loaded=true`；放行 22050 Hz PCM；实验室模式下音色 id 直接透传，不再被映射成默认云端音色。
- `deploy/lab-tts/`：把实验室服务端、systemd 单元、依赖和说明纳入仓库；服务端协议不变，按请求里的 `max_tokens` 合成。
- `wanghao/tools/voice/lab_probe.py`：首包/整句耗时测量；`--no-first-chunk` 为同文本对照组，输出中位数、P95 与逐次明细。

### 8.2 为什么先做这一项

- 首包 3.4–4.9 s 的根因之一是“等整句第一段生成完才出声”，不是单纯的模型慢；先切首块是零重训、可回滚、当天可验证的改动。
- 不回到 18 token：那只解决首包，代价是段间静音和“一个词一个词”。本方案只切一次，后续仍是长段。
- 没有自然标点的长句不硬切：宁可首包慢一点，也不把短语劈开。

### 8.3 已验证与未验证

- 已验证（本机，无 GPU）：`tests/voice/test_stream_plan.py`、`tests/voice/test_lab_backend.py` 共 11 条通过；覆盖首块边界、右引号、无标点不切、两次请求的文本与 `max_tokens`、关闭首块、短句单请求、首块后取消、22050 Hz 放行。`tests/voice/test_media_lab.py` 因本机未装 Flask 跳过，需在部署环境跑。
- 未验证：真实 IndexTTS-2.5 上的首包下降幅度、两次请求之间的听感接缝、逗号停顿是否改善、四语调是否更可分。这些必须在 `127.0.0.1:8430` 隧道可用时，用同一批 30 句做 `first_chunk=True/False` 的 AB/CMOS，并记录 P50/P95 首包；没有这些数据，不能对外说“声音已经更好听”。
- 回滚：`PSYCHE_TTS_BACKEND=cloud` 或 `synthesize(..., first_chunk=False)`；服务端无需回滚。