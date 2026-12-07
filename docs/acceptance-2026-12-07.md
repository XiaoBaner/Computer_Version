# 对话与语音整改证据（2026-12-07）

对应验收反馈：重复回答、标点处理差、TTS 慢且缺乏感情、声音与字幕内容不一致，
以及“只能文字交互”的错误口径。本文只写已经做出来并能复现的部分；没验证的
单独列在最后，不当作已达标。

## 运行基线

- 代码：`.demo-checkout`，基线 `origin/main` `70664a0`，叠加本轮未提交改动。
- Python：`325 passed, 4 skipped`（`python -m pytest -q`；当晚补充 01+laugh 用例后）。
- 实验室 TTS：服务器队列版 8440，本机经 SSH 隧道 `127.0.0.1:8430 → 8440`。
- 端到端实测：本机 8423，`PSYCHE_TTS_BACKEND=lab`、`VOICE_ASR_BACKEND=off`、
  `--no-creds`（对话走 fixture，TTS 走真实实验室服务）。

## 0. TTS 确实在用实验室服务器

`GET http://127.0.0.1:8430/health`（隧道到服务器 8440）：

```json
{"ok": true, "loaded": true, "sample_rate": 22050,
 "voices": {"B": {"name": "红红", "backend": "base"},
            "01": {"name": "小卡", "backend": "lora01", "duration_factor": 1.2},
            "13": {"name": "小U", "backend": "base"}},
 "models": ["base", "lora01"],
 "queue": {"depth": 0, "active": {"task_id": null}, "worker_alive": true}}
```

服务器日志（`~/psyche/lab_tts_server_8440.log`）每个任务都有：

```
task <id> queued request_id=turn:sentence voice=B chars=...
task <id> first_audio_ms=... request_id=turn:sentence
task <id> done queued_ms=... first_audio_ms=... total_ms=... cancelled=...
```

应用日志同时打印 `tts task=<id> request_id=turn:sentence status=200`，可以用
`request_id` 把浏览器的一次回复、应用的一条字幕、服务器的一次合成对上。

部署材料（别人可以照着重装）：

| 文件 | 用途 |
| --- | --- |
| `deploy/lab-tts/lab_tts_server.py` | 队列版服务，已在服务器 `~/psyche/index-tts/lab_tts_server_queue.py` |
| `deploy/lab-tts/requirements.txt`、`.env.example` | 依赖与路径/令牌配置 |
| `deploy/lab-tts/psyche-lab-tts.service` | systemd 常驻 |
| `deploy/demo/Dockerfile`、`docker-compose.yml`、`psyche-demo.service` | 应用侧部署 |
| `tools/lab_tts_tunnel.py` | 只开 SSH 时的本机隧道（默认远端 8440） |
| `deploy/README.md`、`deploy/lab-tts/README.md` | 从零部署、验证命令 |

密钥、模型权重、参考音都不进仓库；服务器侧用环境变量或 `.env` 注入。

## 1. 会话 / 轮 / 句 / 请求 ID 全链路一致

**根因**：`reply.text` 和 `reply.audio` 各自生成标识，浏览器无法判断某块音频
属于哪一句；历史按句子存，重连后整轮信息拼不回去。

**修改**

- 契约（`contracts/events.v1.json`）：`reply.text` 增加 `request_id`、
  `text_sha256`、`speechable`；`reply.playback` 增加 `queue_ms`、
  `first_sound_ms`、`stopped_ms`、`measured`、`request_id`；`transcript` 增加
  `turn_id`。
- `app/transport.py::publish` 统一生成 `request_id = turn_id:sentence_id`，
  `text_sha256` 取实际朗读文本的 SHA-256 前 16 位；音频流复用同一对值。
- `web/avatar-preview/live-session.mjs` 在收到 `reply.audio` 时校验
  `request_id` 与 `text_sha256`，不匹配就丢弃该音频并按字幕处理，不再“声音和
  字幕各说各的”。
- 历史同时保留 `session_id/turn_id/sentence_id/input_id/request_id/voice_style/
  spoken_text/text_sha256`（`app/transport.py::playback`）。
- 输入去重分两层：`published_inputs`（已发文字，重连只回执）与
  `completed_inputs`（真正交付完），快速重复输入不会生成第二遍。

**证据**

- `tests/integration/test_app.py`（`reply.text` 的 `request_id/text_sha256/
  speechable` 断言、`transcript.turn_id`、重连去重）、
  `tests/conversation/test_media_stream.py`（文字与音频共用 request_id）。
- 本轮 8423 实测 8 轮、17 句：每句 `request_id` 都等于
  `turn_id:sentence_id`，每句都有 `text_sha256`，17/17 音频收到 `is_last=True`；
  重复发送同一个 `input_id`：第一次 2 句，第二次 0 句新回复。

## 2. 重复回答从根因上修

**根因**：失败/兜底话术在多条路径上复用同一批模板，且只看“上一句”，
整轮重复、近似重复、答非所问、忽略用户纠正都没有判定。

**修改**（`conversation/service.py`）

- 明确失败原因：`review_rejected`、`review_unavailable`、`invalid_structure`、
  `hard_boundary`、`generic_repeat`、`irrelevant`、`ignored_correction`、
  `diagnosis`、`medication`、`visual_inference`、`memory_fabrication`、
  `overclaim`、`capability`、`provider_failure`、`model_budget`、`gate_fallback`。
  是否失败统一走 `is_failure_reason()`，传输层据此发可见、可重试的失败。
- `_repeat_offense` 按 `turn_id` 聚合成整轮再比：通用兜底句集合（从实际
  fallback 文案提取）、整轮原样重复、最近三轮、逐句覆盖、bigram Jaccard
  ≥0.72 的近重复。
- `_irrelevant`：回答必须命中输入里的锚点，或者对“我/今天/最近/刚才”这类
  个人叙述做出共情反射；不再用无关天气模板糊过去。
- `_ignores_correction`：从“不是…是…/我说的是…”提取纠正对，用户纠正过的
  事实不能被旧说法覆盖。
- “你刚才说过了/别重复”识别为 `repeat_complaint`，不会当成“再讲一遍”的请求。
- 不用轮换模板假装多样；`_requested_echo` 只在用户明确要求复述时放行原句。

**证据**

- `tests/conversation/test_dialogue.py`：
  `test_repeat_guard_blocks_boilerplate_but_allows_requested_echo`、
  `test_repeat_complaint_is_caught_not_treated_as_repeat_request`、
  `test_near_duplicate_template_is_caught_across_transport_sentences`、
  `test_unrelated_weather_reply_is_rejected_even_if_reviewer_allows`、
  `test_known_correction_cannot_be_overwritten`、
  `test_missing_reviewer_is_a_visible_failure_not_a_listening_fallback`。
- 失败可见：`test_G01_generator_timeout_returns_visible_failure_text`、
  `tests/integration/test_app.py::test_local_text_reply_without_camera_or_provider`。

## 3. TTS 时延链路

**根因（服务器）**：旧版在生成器 `yield` 之间一直持有全局
`threading.Lock`；客户端断开后生成器停在“已 yield、未 resume”，锁不释放，
后续请求拿到 200 响应头却没有音频。队列版改为单 worker + `queue.Queue(32)`，
任何路径都不跨 yield 持锁。

**根因（客户端）**：首包等待、块间等待、浏览器播放器各自一套超时；
`HTTPResponse.close()` 会尝试读完 chunked 流，把 8 秒超时拖成 30 秒；
取消只是不再读，实验室仍把整句合成完。

**修改**

- 统一预算（`conversation/deadline.py`）：回合 12 s、首包 10 s、音频排队 3 s、
  应用首声 16 s、块间 35 s；浏览器 20 s / 40 s（`live-session.mjs`）。
- 模型与 TTS 分两个执行器（4 + 2 线程），计时日志按阶段记录
  `queue_ms`/`run_ms`，不再把排队算成合成。
- `wanghao/voice/lab.py` 改用 `http.client`，发请求前就拿到连接对象；
  取消/超时时先 `shutdown(socket)` 再关闭，立即释放实验室连接。
- 首段预算从“整句”改为按长度压缩：≤12 字 26 token，>12 字 18 token。
  实测 17 字句首块从 2.7 s 降到 1.7–1.9 s，29 字句从 2.8 s 降到 2.35 s。
- 取消链路：
  - 客户端断开 → 服务端异步生成器每 50 ms 检查 `request.is_disconnected()`
    并 `cancel.set()`；
  - 客户端主动取消 → `POST /tts/{task_id}/cancel`（`_cancel_remote`，
    fire-and-forget，不阻塞停声）；
  - worker 在块边界检查 cancel，已开始的那一段会合成完才停。
- 计时证据：`app/timing.py` 写 `instance/timing.jsonl`（可用
  `PSYCHE_TIMING_LOG` 改路径），只存 ID/长度/毫秒；`tools/tts_report.py`
  汇总 P50/P95、样本数、失败数，浏览器 `measured=false` 不混进实测分位。

**证据（本轮 8423，18 token 规则）**

```
服务端每轮首块（text→send）: n=10  P50=1529ms  P95=2139ms  max=2396ms
浏览器排队（text→开口）: 0 个样本
浏览器首声（text→first signal）: 0 个样本
打断停声（request→silence）: 0 个样本
失败/超时: 0
```

取消释放队列（`lab_cancel_probe.py`，直接打 8440）：

| 阶段 | 修复前 | 修复后 |
| --- | --- | --- |
| 关闭 69 字长句后，下一句首块 | 11.1 s（上一句跑满 12.3 s，`cancelled=False`） | 3.7 s；服务器 `total_ms=5278 cancelled=True`，下一句排队 2.3 s |
| 已开始的那一段 | 不检查取消 | 合成完当前段即停（约 2.4 s） |

`tests/voice/test_lab.py` 覆盖四语调强度、显式情绪优先、整句分段与语速。

**仍未达标**：浏览器真实首声、打断停声没有可用测量（见文末），不能据此
宣称 `P95 ≤3 s` / `≤500 ms`；能说的是服务端“文字→首块”P95 已到 2.1 s
（18 token 规则）。

### 3.1 2026-12-07 晚：自然度优先的改版（与上面的时延数据不可直接比较）

用户反馈“仍然一个字一个字、语速偏慢”。定位到 18 token 切分与每段 200 ms
固定静音是主要原因，改为：

- `max_tokens` 18 → **120**（整句合成），`interval_silence` 200 → **80 ms**；
- `BASE_SPEECH_RATE` 1.05 → **1.15**，`STYLE_RATE` 压缩到 ±3%；
- 01 音色客户端先除回服务端 ×1.2 的时长补偿。

同一句 37 字：总时长 11.08 s → **6.85 s**，停顿合计 3.90 s → **1.80 s**，
5 次接近等距的停顿变成“逗号处长停 + 句内短停”。

**代价（实测，8440 直连）**：首块 5 字 1.39 s、24 字 **3.49 s**、37 字
**4.66 s**，比 18 token 规则的 P50 1.53 s 明显变慢；整句一段也让打断只能
在句末释放。下一版用“首段短、后续整句 + 按逗号切段检查取消”补回。

完整对比与后续路线见 `docs/voice-naturalness-report-2026-12-07.md`，
试听页 `listening-2026-12-07/index.html`（T1-A 旧 / T1-D 新）。

## 4. 逐句情绪

**根因**：四个合同语调在 `STYLE_EMO` 里都落到 calm，只差很小的 alpha，
听感上是同一个声音；笑声参考音还会覆盖调用方显式指定的情绪。

**修改**（`wanghao/voice/lab.py`）

- `neutral` calm 0.15、`gentle` calm 0.30、`practice` happy 0.16、
  `check_in` calm 0.40；语速也分开（gentle 0.95、practice 0.98、
  check_in 0.90）。
- 逐句文本线索优先：安慰/道歉 → calm，惊讶 → surprised，玩笑/被夸 →
  happy，提问 → calm；安慰句如果基线也是 calm，沿用整轮 alpha，避免把
  三种语调抹平。
- 显式 `emotion=`/`alpha=` 优先于字面笑声参考音；只有调用方没指定情绪时，
  “哈哈/嘿嘿/呵呵”才切到 `happy_s11.wav`。
- 首段 token 按句长压缩（见第 3 项），减少长句尾音被拖慢。

**证据**

- `tests/voice/test_lab.py::test_four_contract_styles_do_not_collapse_to_one_calm_intensity`
  断言四种语调至少产生 3 组不同（情绪，强度），且 neutral < gentle < check_in。
- `test_explicit_emotion_wins_over_laugh_reference`。

**仍未完成**：只验证了参数和请求构造不同，**没有盲听**。四语调在听感上
是否真的分得开、是否自然，必须在实验室后端上盲听确认；参数非零不算证据。

## 5. 标点与字幕

**根因**：显示文本直接送 TTS，破折号/省略号被读成“破折号”，引号和
Markdown 符号被念出来，英文连字符把词切断；字幕按字数平均分配时间，标点
占权重，句末会提前跳走。

**修改**

- `conversation/speech_text.py`：范围破折号（`3-5`）→“到”；停顿破折号/
  省略号 →“，”；引号、括号、书名号、Markdown 标记删除；`%` →“百分之”；
  `℃/km/kg/cm/mm/ml` →中文单位；英文词内连字符 →空格；`--` →停顿。
  `spoken_text("——") == ""`，传输层据此 `speechable=False`，不出声。
- `caption-timing.mjs`：引号/括号/Markdown 为零权重；`——/……/--/...` 作为
  一组停顿；数字范围 `3-5` 整体计权；字幕由实际播放音频推进，TTS 欠载不
  计时，声音停字幕停。
- 新轮、取消、重连清理旧字幕；句末留余量，不跳到下一句。

**证据**

- `tests/conversation/test_speech_text.py`：破折号、省略号、范围、负数与
  英文连字符、ASCII 范围/单位/百分号、`--`、引号/Markdown、显示文本覆盖。
- `tests/integration/test_app.py` 断言 `reply.text.speechable` 与实际
  `spoken_text` 一致；8423 实测每句 `spoken_text` 都是规范化后的朗读文本。

## 6. 不再说“只能文字交互”

**根因**：能力回答是固定话术，没有读本轮真实的麦克风、ASR、TTS、摄像头
状态；模型失败时还会退回“我在听”这类假装听见的回复。

**修改**（`conversation/service.py`）

- 能力问句（“你听得见我吗/你看得到我吗/你能看见吗”等）走专用回答，逐项读
  `speech.tts_available`、`speech.audio_output`、`asr.available/failed`、
  摄像头新鲜度，只说本轮真实可用的通道。
- 摄像头未开/画面过期不说“看到”；ASR 未接通不说“听到”；不再笼统说
  “只能文字”。TTS 可用时明确补一句“我也可以把回复朗读出来”。
- 模型失败时，能力问句仍由本地能力回答兜底，不会被“我在听”覆盖。

**证据**

- `test_capability_without_camera_never_claims_to_see`、
  `test_capability_answer_states_exactly_what_is_available`、
  `test_capability_answer_survives_model_failure_and_gate`、
  `test_capability_question_ignores_ordinary_talk_about_speaking`。
- 本轮 8423 实测回复：
  - “当前麦克风没有接通，你可以先打字，我也可以把回复朗读出来。”
  - “摄像头现在没有开启，我看不到画面。”

## 仍未完成 / 不能宣称的部分

1. **浏览器真实首声与打断停声**：没有可用的浏览器音频输出测量，
   `timing.jsonl` 里 `queue_ms/first_sound_ms/stopped_ms` 均为 0 样本。
   `P95 ≤3 s`（首声）、`≤500 ms`（停声）不能宣称达标；服务端首块 P95 2.1 s
   只是链路中的一段。
2. **逐句情绪盲听**：没有做；四语调是否真的分得开、是否自然仍未确认。
3. **真实摄像头/麦克风**：本机无设备，能力口径只验证了状态分支和文案。
4. **Windows**：启动脚本只做静态检查，未在真 Windows 上运行。
5. **云端 CosyVoice**：本机直测仍报 `CosyVoice 合成失败`，需要确认音色/账号。
6. **旧服务进程**：服务器上旧 8430/8431 全局锁版仍在；演示链路已走 8440，
   是否停掉由管理员决定。
7. **未提交**：所有改动仍在 `.demo-checkout` 工作区，没有 commit/push。
