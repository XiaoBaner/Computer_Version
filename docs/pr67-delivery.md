# PR67 流式会话与拟人化语音升级 — 交付说明

> 2026-12-21 更新：PR66（合并提交 `018e5ef`）与 PR67（合并提交 `06b43bd`）均已并入 `origin/main`。
> 本文件保留为 PR67 开发期记录；合并后的 v4 修复与四阶段补齐（startVision、契约失败重试、
> 真实时钟/天气、中央桌面与 SceneManifest、上传向导/四点校正/质量评分、用户/答辩界面等）
> 见 `web/avatar-preview/v4/DELIVERY.md` 的“当前状态”章节。


> 分支：`feat/pr67-streaming-voice-upgrade`（基于 PR66 head `92b10b9`）
> 状态：**本地开发完成度记录，尚未 commit/push/开 PR**；按任务单要求，真实服务、真实设备、
> 30 轮/30 分钟稳定性与性能验收尚未完成，下列"未完成/未验证"不得当作已完成。
> 本文件是 PR67 的 `DELIVERY.md` 更新；PR66 的 `web/avatar-preview/v4/DELIVERY.md` 保留。

## 1. 修改文件清单

### 服务端 / 契约 / 测试

| 文件 | 说明 |
|---|---|
| `conversation/sentence_buffer.py`（新增） | 流式中文切句器：句号/问号/感叹号/分号、引号/括号保护、破折号/逗号不误切、省略号、英文缩写、数字小数、超长软切 |
| `conversation/prompts/generate_stream.txt`（新增） | 流式纯文本生成提示（只输出中文正文，不输出 JSON/Markdown） |
| `conversation/provider.py` | `ChatProvider.generate_stream()`：真实 SSE `stream:true` 解析（delta content、[DONE]、非 SSE JSON 回退、错误 envelope） |
| `conversation/service.py` | `_Runtime.stream_generate` 自动识别；`_stream_candidate_result()` 逐句前缀校验 + 逐句独立审核 + 逐句提前释放；失败回退/保留已批准前缀；取消检查 |
| `app/transport.py` | 流式 turn：`reply.delta`、`turn.state streaming/tts_preparing/interrupting/cancelling`、逐句 TTS 有序队列、`reply.audio.voice_id`、取消清理、统一 `turn_timing` 日志；legacy（未声明 streaming）路径保持原样 |
| `app/media.py` | `reply.audio` 可携带 `voice_id`；TTS 失败文案改为“当前语音服务暂不可用，已切换到字幕。” |
| `app/__init__.py` | 新增 `POST /api/voices/<voice_id>/preview` 真实 TTS 试听端点（WAV，未知音色 404，无 TTS/失败 503） |
| `contracts/events.v1.json` | `session.ready.optional.streaming`、新事件 `reply.delta`（turn_id/seq/text/is_final）、`turn_state` 扩展 `streaming/tts_preparing/interrupting/cancelling`、`reply.audio.optional.voice_id`、`turn.state.optional.sentence_id`、`delta_text` 允许空 final 标记 |
| `contracts/examples.v1.json` | 新增 `streaming-turn` 契约样例 |
| `tools/replay_contract.py` | 取消回合丢弃 `reply.delta`；允许取消后 `interrupting` 状态 |
| `.github/workflows/contract.yml` | Node.js 20 → 24；保持完整 pytest + Node 测试 |
| `.github/workflows/real-services.yml`（新增） | 手动触发的真实 LLM/TTS 可选联调工作流（不随 PR 自动运行、不接收 secrets 给 PR） |
| `tools/real_service_check.py`（新增） | 真实 LLM 流式首 token + 真实 TTS 首包冒烟脚本（仅输出耗时/字节数，不打印密钥/音频；未在本机执行） |

### 前端

| 文件 | 说明 |
|---|---|
| `web/avatar-preview/live-session.mjs` | 新 `streaming` 选项（v4 开启，旧页面保持 legacy）；`reply.delta` 顺序累积/重复与缺口丢弃；`streamText`/`streaming`/`streamFinal` 暴露；保留服务端 streaming/tts_preparing 状态；取消清理；`setVolume()` |
| `web/avatar-preview/replay.mjs` | 新状态表达式；取消回合对 `reply.delta`/`interrupting` 的处理 |
| `web/avatar-preview/player.mjs` | 输出 GainNode + `setVolume()` |
| `web/avatar-preview/devices.mjs` | `shouldSuppressAudio`（自动监听时播报期间不把麦克风帧发到服务端）、`onMicrophoneState` 回调 |
| `web/avatar-preview/photo-fit.mjs` | 质量评分 `qualityFromFace`、把 `avatarMeta`（avatarId/landmarks/quality/transparentAsset/sourceImage/rigManifest）挂到 rig |
| `web/avatar-preview/portraits.mjs` | `restorePhoto(rig)` / `photoRig()` API；仅 `save=true` 的选择触发 `onSelect`（避免 pagehide/恢复回写覆盖） |
| `web/avatar-preview/v4/session-state.mjs` | 服务端真实 `streaming/tts_preparing/interrupting/cancelling` → `TEXT_STREAMING/TTS_PREPARING/INTERRUPTING/CANCELLING` |
| `web/avatar-preview/v4/live.mjs` | 开启 `streaming:true`；`renderFlow` 展示真实流式文本；自动监听/半双工接线；音量接线；角色/自定义/配景保持 |
| `web/avatar-preview/v4/app.js` | 持久化设置：主/人声/环境/音乐音量、字幕字号/透明度、沉浸、自动监听、摄像头、减少动效、性能 HUD；字幕/沉浸 CSS 应用；声音弹层每音色真实“试听”按钮与失败提示 |
| `web/avatar-preview/v4/index.html` / `v4.css` | 自定义对话框新增质量提示、2× 导出、已保存形象列表；隐私文案更新为本机保存；设置/流式/音色试听样式 |
| `web/avatar-preview/v4/avatar.mjs` | 绑定统一 avatar contract（保存/恢复/删除、质量显示、2× PNG 导出、刷新恢复照片与 3D、删除当前形象、语音同步保持） |
| `web/avatar-preview/v4/avatar-contract.mjs`（新增） | Avatars v1 契约结构与质量评分纯函数 |
| `web/avatar-preview/v4/avatar-store.mjs`（新增） | 本机 IndexedDB（localStorage 回退）保存/列表/读取/删除/当前 id；不上传照片 |
| `web/avatar-preview/v4/half-duplex.mjs`（新增） | 手动/自动监听决策纯函数（播报抑制、结束恢复、打断立即监听、无 ASR/权限失败回退） |
| `web/avatar-preview/v4/viseme.mjs`（新增） | 中文音节 → viseme 映射、口型参数、音节时间线查询（可测试；当前后端无音素时间戳，RMS 仍为兜底） |
| `web/avatar-preview/v4/scene-life.mjs`（新增） | 场景生活层：14 场景环境声/风声/背景音乐渐变（复用 `sound-room.mjs` 的 `sceneTrack` 与 `sound-room/*.wav`、`assets/scene/.../ambience/*.wav`）、对象独立状态（猫/茶杯/唱片机/台灯/窗帘/便签等）、悬停与点击局部反馈、一次性小事件与隐藏式气泡、回信/档案摘要（复用 `room-moments.mjs` 的 `composeLetter`/`showLetter`，场景标签复用 `scenery.mjs`） |
| `web/avatar-preview/connection.mjs` / `live-session.mjs` | `input.text` / `session.ready` 携带可选 `scene_id` 与 `discovered` 上下文；重连重发保留上下文 |
| `contracts/events.v1.json` | 新增 `ui_scene` / `discovered_list` 类型与 `session.ready`、`input.text` 可选场景上下文；`app/transport.py` + `conversation/service.py` 将其传入模型与审核上下文 |

### 测试新增/修改

- `tests/conversation/test_sentence_buffer.py`
- `tests/conversation/test_provider_stream.py`
- `tests/conversation/test_streaming_dialogue.py`
- `tests/integration/test_streaming.py`（流式事件顺序、首句提前 TTS、音频 ID/音色绑定、取消、TTS 失败降级、跨轮/重复输入、`turn_timing` 字段）
- `tests/integration/test_voice_preview.py`
- `tests/web/streaming-client.test.mjs`
- `tests/web/half-duplex.test.mjs`
- `tests/web/avatar-contract.test.mjs`
- `tests/web/scene-life.test.mjs`（14 场景 profile、对象独立状态、一次性事件、回信文案）
- `docs/voice-deployment.md`（音色试听/小奥小林部署方法）

## 2. 架构变化说明

1. **能力协商保持旧页面兼容**：`session.ready` 增加可选 `streaming: true`。旧 `index.html` 不发送该字段，
   服务端走原 legacy `publish()` 事件序列（现有 1571 条 pytest 全部通过）；v4 发送后走流式 turn：
   - 模型 worker 线程只生产事件，把原始 token 片段和已审核句子放入 `turn.stream_events`；仍由 WebSocket
     线程统一发送，不并发写 socket。
   - 模型流：`ChatProvider.generate_stream()`（SSE）→ `SentenceBuffer` → 完整句 → 结构/边界/风格校验 →
     独立 `review` → 通过后 `hooks["sentence"]` 立刻进入 `turn.stream_events`，**逐句提前**发送 `reply.text`
     并提交第一段 TTS；后续句子进入同一个 turn 的有序 TTS 队列（逐句串行合成，音频帧以
     `turn_id/sentence_id/voice_id/seq` 发送）。
   - 安全边界不变：只有审核通过的完整句会成为 `reply.text` / TTS 输入；`reply.delta` 是生成过程片段，
     若后续句子被拒，只保留已批准前缀（`stream_partial`）或整体回退预审短句。
   - 取消：`turn.cancel`/新输入取消会发送 `turn.state interrupting`，丢弃后续 token/句子，停止当前 TTS 线程、
     清空 TTS 队列与 `audio_wait`，旧 turn 迟到事件全部忽略；前端同时清队列并丢弃旧 turn 迟到帧。
   - 状态来源：`streaming`（首 token 时）、`tts_preparing`（首句提交 TTS 时）、`speaking`（真实
     `reply.playback started` 回执时）、`interrupting`（取消开始）均由服务端真实事件发出；前端只映射，
     不再只靠本地推导。
2. **统一时延日志**：每个 turn 结束时写一行 `turn_timing <json>`（见 §4/§5），字段包含
   `turnId, sentenceId, sceneId, voiceId, asrFinalAt, modelFirstTokenAt, sentenceReadyAt, ttsRequestAt,
   firstAudioAt, captionShownAt, cancelAt, audioEndAt, errorCode`，并附每个句子的对齐记录和
   `audioQueue`。
3. **自定义数字人工程契约**：`buildAvatarContract()` 统一 v1 结构；照片经 `qualityFromFace()` 计算
   faceConfidence/poseScore/occlusionScore/resolutionScore 并在面板显示；照片与 3D 配方保存在本机
   IndexedDB/localStorage，刷新可恢复，已保存列表可恢复/删除；当前画布可导出 2× PNG；自定义角色继续
   使用全部后端可用音色。
4. **半双工与设置**：`decideHalfDuplex()` 决定自动监听在播报期抑制麦克风帧、TTS 结束恢复、打断立即
   监听、权限/ASR 不可用时保留键盘输入；设置项统一写入 `psyche.live.settings.v1` 并刷新恢复。
5. **真实试听**：`/api/voices/<id>/preview` 只对真实可用音色调用真实 `media.synthesize`；无 TTS/失败 503，
   前端逐音色显示试听状态与失败原因。
6. **场景生活层**：`scene-life.mjs` 在 v4 内实现独立的 WebAudio 混音器（首次用户手势后解锁）：
   4 条环境声循环 + 程序化风声 + 背景音乐循环，按 14 个场景 profile 用 `setTargetAtTime` 渐变切换
   （雨/雨夜=rain，湖/滇池=lake，客厅/夜/雪=quiet，山林/雾/晨昏/城市=default+不同风声与音乐滤波/音量）；
   唱片机点击在客厅切换背景音乐增益，对话播报/准备时自动 duck；对象点击/悬停写入独立状态并持久化对象状态
   （会话级 flags/events 内存保存用于回信），茶/台灯/便签/水面等触发一次性音效与 1.9s 自动消失的气泡；
   聊天输入与 `session.ready` 把当前 `scene_id` 和 `discovered` 列表随协议送到服务端并进入模型/审核 context；
   结束对话调用 `composeLetter()` 生成含场景名与已发现物件数量的回信，使用 `showLetter()` 展示并可在
   「我的档案」再次查看最近回信。

## 3. 流式事件样例（来自 `contracts/examples.v1.json#streaming-turn`，经 `tools/replay_contract.py` 验证）

```jsonl
{"v":1,"type":"session.ready","session_id":"S-STREAM","audio_output":false,"streaming":true}
{"v":1,"type":"turn.state","session_id":"S-STREAM","turn_id":"R0","state":"preparing","reason":"greeting"}
{"v":1,"type":"turn.state","session_id":"S-STREAM","turn_id":"R0","state":"streaming","reason":"model_stream"}
{"v":1,"type":"reply.delta","session_id":"S-STREAM","turn_id":"R0","seq":0,"text":"你好","is_final":false}
{"v":1,"type":"reply.delta","session_id":"S-STREAM","turn_id":"R0","seq":1,"text":"。","is_final":false}
{"v":1,"type":"reply.text","session_id":"S-STREAM","turn_id":"R0","sentence_id":"s1","text":"你好。","voice_style":"neutral"}
{"v":1,"type":"reply.text","session_id":"S-STREAM","turn_id":"R0","sentence_id":"s2","text":"今天想聊点什么？","voice_style":"neutral"}
{"v":1,"type":"reply.delta","session_id":"S-STREAM","turn_id":"R0","seq":2,"text":"","is_final":true}
{"v":1,"type":"reply.playback","session_id":"S-STREAM","turn_id":"R0","sentence_id":"s1","state":"shown","t_ms":10}
{"v":1,"type":"reply.playback","session_id":"S-STREAM","turn_id":"R0","sentence_id":"s2","state":"shown","t_ms":20}
{"v":1,"type":"turn.state","session_id":"S-STREAM","turn_id":"R0","state":"ready","reason":"shown"}
```

## 4. TTS 队列日志样例（测试夹具生成，非真实服务性能数据）

`tests/integration/test_streaming.py` 中 `turn_timing` 的 `audioQueue` 记录每个句子进入 TTS 的顺序：

```json
{
  "turnId": "<hex>", "sentenceId": "<s1>", "sceneId": "default", "voiceId": "B",
  "modelFirstTokenAt": 1797820984606, "sentenceReadyAt": 1797820984730,
  "ttsRequestAt": 1797820984730, "firstAudioAt": 1797820984732,
  "captionShownAt": 1797820985102, "cancelAt": null, "audioEndAt": 1797820985102,
  "errorCode": null,
  "audioQueue": [
    {"sentenceId": "<s1>", "chars": 3, "sentenceReadyAt": 1797820984730, "ttsRequestAt": 1797820984730, "firstAudioAt": 1797820984732, "captionShownAt": 1797820985102, "audioEndAt": 1797820985102},
    {"sentenceId": "<s2>", "chars": 6, "sentenceReadyAt": 1797820985041, "ttsRequestAt": 1797820985041, "firstAudioAt": 1797820985102, "captionShownAt": 1797820985102, "audioEndAt": 1797820985102}
  ]
}
```

测试断言：首句 TTS 在模型流结束前已开始；音频帧 `seq` 连续且 `turn_id/sentence_id/voice_id` 一致；
`reply.text` 与 `reply.audio` 的 `sentence_id` 对齐；取消后无残留 `reply.text/reply.audio`；
TTS 失败时后续仅字幕且 `errorCode = TTS_UNAVAILABLE`。

## 5. 字幕与音频对齐日志（实际断言位置）

- `tests/integration/test_streaming.py::test_streaming_provider_emits_deltas_and_first_audio_before_turn_end`：
  `audio_by_sentence` 的 key 与 `reply.text.sentence_id` 完全一致，`voice_id == "B"`；
  `deltas[-1].is_final == true`，`seq == 0..n-1`；`states` 含 `streaming/tts_preparing/speaking`。
- `tests/integration/test_streaming.py::test_cross_turn_stream_cancel_and_duplicate_input_do_not_mix`：
  旧 turn `turn.cancel` 之后没有任何旧 turn 的 `reply.text/reply.audio/reply.delta`；重复 `input_id` 只回
  `transcript`，不新建 turn；旧 turn `turn_timing` 的 `cancelAt != null && errorCode == "CANCELLED"`。

## 6. 截图与录屏

- 自定义数字人上传/恢复/质量/已保存列表/导出：
  - `D:\Computer_Version\output\design-20261220\v4\screenshots-custom\F4-photo-in-dialog.png`、`F7-3d-stage.png`（PR66）
  - `D:\Computer_Version\output\design-20261220\v4\screenshots-pr67\P1-photo-contract.png`（质量 + 已保存）
  - `P2-photo-restored-settings.png`（刷新恢复照片 + 持久化设置）
  - `P3-saved-list.png`（已保存形象列表/恢复/删除）
  - `P4-streaming.png`（v4 流式生成文字状态）
- `P5-letter.png`（结束对话后《普绪喀的回信》）、`P6-profile-letter.png`（档案窗口最近回信入口）
- **关键场景录屏：未录制**（30s/多场景视频待补；本机没有录屏工具链执行）。

## 7. 验证记录与完整测试输出

环境：Windows，venv Python 3.11，Node v20（本地 `.audit-tools/node20`，CI 配置已升级 Node 24），
Flask 测试实例 `python -X utf8 -m app --port 8451`，Chrome 159 headless（SwiftShader）。

| 命令 | 结果 |
|---|---|
| `python -X utf8 -m pytest -q` | **1573 passed, 1 skipped in 64.22s** |
| `node --test vision/tests/*.test.mjs tests/*.test.mjs tests/web/*.test.mjs` | **435 passed / 0 failed**（约 6.0s） |
| `python -X utf8 tools/replay_contract.py` | 6 个样例全部 OK（含新增 `streaming-turn`） |
| 浏览器验证（PR67，headless Chrome） | 设置项持久化/字幕 CSS/沉浸开关通过；照片上传质量显示 98%/92%/100%/100%；保存→刷新恢复照片成功；2× 导出文件名/Blob 产生；已保存列表恢复/删除后回到普绪喀；3D 保存→刷新恢复成功；fixture 会话发送输入正常；流式 fake provider mid-stream 显示“文字生成中”且打断按钮可用；真实 TTS 试听 UI 调用 `/api/voices/B/preview` 返回 200 并显示“试听结束：小红”；无未捕获 JS 异常 |
| 浏览器验证（场景生活层，Flask 8451） | 点击茶杯→state=warm/flags.tea、气泡“茶还温着，慢慢来。”；AudioContext 资产加载 engineState=ready；猫 awake/pets=1、窗帘 open→closed、台灯 on/lit、唱片机 playing→recordBoost 1.7→停止、便签 read 相互独立；hover 计数/`is-hover` 生效；rain/night/dawn/hills/lake profile 的 ambience/wind/music/filter 均不同；设置音量 30/20 与关闭背景音乐后 mix 目标正确；发送一条输入后结束对话弹出《普绪喀的回信》，含场景名“阳光客厅”、已发现 6 个物件、茶/唱片文案；档案窗口出现“查看回信”；仅剩关闭时会话的浏览器 WebSocket 断开日志（无未捕获异常） |

**未执行/未验证（不得声称通过）**：
- 真实 DeepSeek 流式、真实 TTS、真实 ASR、真实麦克风、真实摄像头、真实 Places365 模型、双 5090 性能；
  `tools/real_service_check.py` 与 `.github/workflows/real-services.yml` 仅新增，未在真实凭据下运行。
- 30 轮连续对话、四类取消各 30 轮、30 分钟长稳、断线重连和 TTS/ASR/模型超时压力、用户快速连续发送/
  连续打断/角色音色连续切换的实机回归。
- 首段音频 P95 ≤ 1 秒、取消响应 P95 ≤ 150ms 的真实服务实测（当前只验证了结构性顺序与测试夹具时延）。
- GitHub Actions 实际运行（本机只跑了等价命令；PR 尚未创建）。

## 8. 仍未完成 / 与任务单的差距

1. **场景生活化模块的接入边界**：v4 已通过 `scene-life.mjs` 接入 `sound-room.mjs`（`sceneTrack` 与
   `sound-room/*.wav`/ambience 素材）、`room-moments.mjs`（`composeLetter`/`showLetter`）与 `scenery.mjs`
   （场景名），并在 v4 DOM 内实现等价的对象状态/混音/回信；原 `bindSound`/`bindMoments` 依赖旧页面 DOM
   （`#sound-panel`、`.tea-desk`、`.scenery-layer` 等），未直接挂载，旧页面仍保留原实现。场景生活层
   使用浏览器 WebAudio：首次用户手势后才解锁声音，真机扬声器/长时间渐变听感仍需人工验收。
2. **口型 phoneme/viseme 实际接线**：已新增 `v4/viseme.mjs` 的中文音节→viseme 映射及测试，但当前
   TTS 后端不返回音素/时间戳，`live-session` 仍以音频 RMS 驱动口型（viseme 作为可测试模块待 TTS 时间戳
   数据源接入）；眨眼/视线/表情已绑定播放与会话视图。
3. **§15 高级质量/版本**：质量分数是本地启发式（thresholds 与 photo-fit 的门槛一致，非校准置信度）；
   3D 角色 quality 字段为 0（不适用/未测量）；已保存版本按当前记录覆盖式保存（photo 新选择生成新 id，
   3D 固定 `local-sculpt`），尚无完整 v1/v2 历史版本链；照片本机保存上限取决于浏览器 IndexedDB；
   没有服务端上传/跨设备同步。
4. **流式 UI 下一句展示**：当前显示上一句/当前句和真实流式 text tail；未新增独立“下一句”行。
5. **模型结构化字段**：流式纯文本模式 `memory_draft` 固定为 null（结构化意图/语调取自服务端 fallback），
   非流式 legacy 路径保持原 JSON + memory_draft 行为；完整结构化流式尚未做。
6. **声音试听与部署**：/api/voices/<id>/preview 已实现并测试（fake TTS/WAV），真实 TTS 试听与
   小奥/小林后端配置方法写入 `docs/voice-deployment.md`；本分支实验室只有 B/01/13，小奥/小林仍不可用。
7. **CI/PR**：未提交、未推送、未开 PR；需等待这些真实服务和稳定性条目满足任务单合并标准后再开 PR67。
