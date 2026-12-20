# Psyche Live v4 — 全场景互动对象层 + 真实业务桥接

> 分支：`feat/live-v4-living-scenes`（基于 `main` = PR65 合并提交 `8007e22`）
> 本分支未提交/未推送，等待确认后 commit、push 并开 PR（PR 描述草稿见 `docs/pr-v4-living-scenes.md`）。
> 对应任务书：`Claude-背景互动与高清动效升级任务书.md`（含 §14 UI 接入、§15 PR65 基线）。
> **状态声明**：这是"全场景对象层完成 + v4 单一 UI 已接通部分真实业务"的增量 PR，不是任务书全部验收完成版；未完成项见 §7。

## 1. 入口

| 场景 | 入口 |
|---|---|
| 真实会话模式（Flask 提供，同一份 v4 UI） | `http://127.0.0.1:<port>/v4` → 跳转 `/web/avatar-preview/v4/index.html?live=1` |
| 本地原型模式（无后端也可开） | `/web/avatar-preview/v4/index.html?live=0&scene=lake`（或任意静态服务器） |
| 对象摆放调试图（每个场景） | `/web/avatar-preview/v4/index.html?scene=<key>&debug=objects` |
| 性能 HUD / 快照 | 按 `P`；`window.__psychePerf()`；`window.__psyche.hitTest(nx, ny)` |

14 个场景 key：`lake room rainy urban dian forest hills fog dawn sunset night city rain snow`（与 `scenery.mjs` 的 14 个实拍底图一致，名称沿用 `scenery.names`）。

## 2. 本轮完成内容

### 2.1 全部 14 个场景的对象层（单一 manifest + 统一 hit-test）
- `web/avatar-preview/v4/objects-manifest.js`：`SCENE_SURFACES`（每场景 2–7 个承托面）+ `SCENE_OBJECTS`（**42 个对象，其中 40 个可交互**，另有 2 个室内承托道具）。原有 Canvas 热点全部迁入 DOM 对象（`SCENE_HOTSPOTS = {}`），`window.__psyche.hitTest()` 统一按 zIndex 命中。
- 每个对象带 `anchor / anchorMode / size / depth / surfaceId / restY / zIndex / occludes / hitArea / parallax / idle / hover / click / discoveryKey / toast`。
- 对象实现：
  - 真实照片抠图/道具：猫（`kitten.png` WebP + WebGL 呼吸/耳/尾变形）、木桌/茶壶（`room-decor.png` 拆分）、街角出租车（由 3840px 原图重新抠图）。
  - 矢量对象（SVG，任意分辨率）：窗帘、便签、茶杯、唱片机、小船、芦苇（绿/剪影）、蕨类、山脊流云。
  - 透明热点对象（覆盖照片真实物件）：台灯、窗灯、游船、太阳/晚霞、雾中亮口、飞鸟树梢、高楼、橱窗、标志牌、霓虹、车辆尾灯、雨伞、积水、霜花、玻璃等。
- 新增场景级 Canvas 反馈（v4 原型内）：小船点击尾波、海鸥惊飞、落叶旋涡、露珠、树梢惊鸟、萤火虫增亮、写字楼窗灯、山间公路车灯、出租车提前进站、玻璃水痕、霓虹呼吸、雨伞/积水涟漪、玻璃哈气雾、霜花爆闪。
- 点击反馈、发现 Toast（3.2s、仅首次）与 `localStorage: psyche.live.discovered.v1` 全场景通用；全部对象为原生 `<button>`，支持 Tab / Enter / Space。

### 2.2 一份 UI 接入真实业务（`v4/live.mjs` + `v4/session-state.mjs`）
- `v4/live.mjs`（ES module，随 v4 页面加载）：
  - 当 `/contracts/events.v1.json` 可用（Flask 提供）时自动进入**真实会话模式**：`connection.mjs`（bootstrap + WS + 重连）→ `live-session.mjs`（真实 turn/sentence 队列 + `player.mjs` WebAudio 播放）→ `devices.mjs`（真实麦克风采集开关）；静态托管/`?live=0` 时回退到明确标注的本地原型模式。
  - 底部玻璃输入框成为真实输入：提交走 `connection.submit(text)`，`Enter` 发送；真实 `reply.text / reply.playback / transcript / turn.state / session.error` 驱动玻璃字幕卡（当前句子逐字点亮=正在播放句、上一句幽灵、下一句隐藏；无 TTS 时如实显示"仅字幕"与整段显示）、状态芯片（经 `session-state.mjs` 投影为 15 态词表）、品牌连接状态。
  - 停止/打断按钮 → 真实 `session.interrupt('barge_in')`；麦克风开关 → 真实 `#microphone` → `devices.mjs` → `/web/audio/index.js` 采集；播报开关 → 真实 `session.setVoice(bool)`（后端 `features.tts=false` 时显示"语音不可用"并禁用）。
  - 声音弹层读取真实 `bootstrap.voices`，按角色规则过滤：普绪喀（女）只显示后端清单里真实存在的 小红/小卡/小优；林（男）只显示真实存在的 小奥/小林；清单为空时明确显示"后端尚未提供该角色的音色，暂不可选"（当前 worktree 后端只有 B/01/13，所以小林/小奥不会假装可用）。选择后调用 `session.setVoiceId(id)`。
  - 我的档案：玻璃窗口保留已发现物件清单，并挂载真实 `memories.js`（`GET/PATCH/DELETE /api/memories`、草稿确认/丢弃；`memory.propose` 会提示并刷新）。
  - 结束对话：真实流程 `closeRemoteSession()` → `DELETE /api/session/<id>` + 归档授权/关闭；结束后禁用输入/发送/播报并显示服务端返回状态与"重新开始"。
  - 角色设置（`角色`菜单）：6 个可选角色卡片（普绪喀/林/小棠 写实头像 + 小禾/知屿/秋棠 插画头像，缩略图+标签+当前标记）；点选后立即切换头像、角色名与音色清单并持久化（`psyche.live.settings.v1`），字幕 meta 同步角色名。音色按角色过滤：女角色（普绪喀/小棠）只列 小红/小卡/小优，男角色（林）只列 小奥/小林，插画角色（小禾/知屿/秋棠）使用全部可用音色；真实模式下只列后端 `bootstrap.voices` 中真实存在的音色，选择调用 `session.setVoiceId`，该角色无可用音色时播报按钮禁用并明确提示“不会用其它角色的声音代替”。自定义形象（照片生成/3D 捏脸）保留主应用 `index.html?live=1` 入口（未并入 v4）。
- `v4/session-state.mjs`：纯函数把现有 7 个线协议 turn 状态 + transcript / replyProgress / 错误码投影为任务书 §14.2 的 15 态（`IDLE…CANCELLING` + `RECONNECTING/TTS_UNAVAILABLE/ASR_ERROR/MODEL_ERROR`），供 UI 与测试共用。
- `app/__init__.py`：新增 `GET /v4`（`ensure_user` + 重定向到 v4 页面）；`/web/avatar-preview/v4/index.html` 访问时也 `ensure_user()`，使直接打开 v4 也能拿到 bootstrap cookie。其余路由/行为不变。

### 2.3 高清资产、DPR、性能、窗口（上一轮已完成，本分支保留）
- `v4/assets/`：14 张独立 HD 背景（13 张 Unsplash 真实 2560 宽重新下载、dian 由本地 4096 原图缩至 2560；snow 源站最大 2250），头像 WebP，对象 WebP/SVG，14 张 320 宽缩略图；内容哈希命名 + `assets/manifest.js`；`tools/build_assets.py` 可重建；`assets/sources.json` 记录来源/尺寸/字节。
- `v4/app.js`：当前场景按需加载 + 下一个场景空闲预加载 + 释放旧图；Canvas 像素尺寸 = 实际 CSS 尺寸 × min(DPR,2)，`ResizeObserver`/DPR 变化重算；性能统计（FPS/P95/首帧/堆/每场景 bytes-decodeMs-loadMs）、低功耗自动降级（1x 画布 + 粒子减半）、页面隐藏暂停恢复；`ResizeObserver` 外层舞台在 1280×720 / 1920×1080 / 2560×1440 均完整居中无裁切。
- 顶部菜单：背景（14 缩略图选择器）、声音（真实音色清单/角色过滤）、角色、我的档案（发现记录 + 真实记忆）、设置（可拖动/固定/关闭/位置记忆/动效减少/性能 HUD/清除发现记录）、结束对话（真实关闭会话）；弹层/窗口统一 Liquid Glass 样式。

## 3. 本轮验证记录（2026-12-20）

环境：Chrome 159 headless（SwiftShader 软件渲染）；Flask 测试实例 `python -X utf8 -m app --port 8441`（worktree，无 LLM 凭据 → fixture provider，TTS 未启用）；静态服务器 `python -m http.server 8770`。

| 测试 | 结果 |
|---|---|
| 14 场景逐一加载 v4（静态 8770） | 42 个对象全部挂载（40 可交互），无 JS 报错 |
| 40 个可交互对象逐一点击（真实鼠标事件） | 40/40 命中正确（`__psyche.hitTest` 与 DOM 点击一致）、40/40 出现对应发现 Toast、无 JS 报错 |
| 每场景调试图 `?debug=objects` | 14/14 正常绘制 surface 十字 / anchor 圆点 / hitArea 虚线 / id-zIndex-surface 标签 |
| v4 真实模式（Flask 8441，`?live=1`） | `/v4` 302 → bootstrap 200 → WS 连接成功，品牌"会话已连接"；真实开场问候以两行字幕到达（无 TTS 显示"仅字幕"）；发送文本后 fixture 回复到达、字幕卡与状态芯片更新、输入清空；无 JS 报错 |
| 声音弹层（真实后端） | 后端 `voices=[]` 时明确显示"后端尚未提供该角色的音色，暂不可选"，不伪造音色 |
| 我的档案 | 玻璃窗口挂载真实 `/api/memories`（200，"暂无已保存的记忆"） |
| 结束对话 | 确认后 `DELETE /api/session/<id>` → 204、`GET /api/archives/consent` → 200；UI 品牌"会话已结束"、状态"已结束"、输入/发送/播报禁用、显示服务端状态与"重新开始" |
| `session-state.mjs` 投影 | 浏览器内动态 import 验证：IDLE/THINKING/TTS_PREPARING/ASR_PARTIAL/SPEAKING/MODEL_ERROR 映射正确 |
| 角色选择（演示 `?live=0`） | 角色弹层列出 6 个角色；切换 林→小奥/小林、小禾→全部 5 个音色；头像/角色名/字幕 meta 同步；刷新后保持所选角色；无报错 |
| 角色选择（真实模式 `?live=1`） | 6 卡片 + 自定义入口；切到 林 后头像/角色名同步，因后端无男声音色：播报禁用并提示“该角色暂无可用音色/不会用其它声音代替”，切回普绪喀正常；无报错 |
| 本地原型回退（Flask `?live=0`） | 不进入 live；提交输入弹出"本地原型 · 未连接会话"提示；3 个 lake 对象正常；无报错 |
| 既有 Python 集成测试 | `pytest -q tests/integration/test_page_routes.py tests/integration/test_app.py` → **41 passed** |

**未执行/未验证**：Node 前端测试（本机无 node 可执行文件，`node --test` 未跑）；后端全量 pytest；真实 DeepSeek/TTS/ASR/vision 服务联调（当前测试为 fixture/无 TTS）；1280/1920/2560 重新截图（上一轮数据仍适用，代码未改布局）；30s 录屏（上一轮 `room-demo-30s.webp` 仅覆盖室内，新的全场景演示未录）；5090 性能验收。

## 4. 对象摆放与调试图（§13）
- 每个场景均有 `SCENE_SURFACES` 承托面 + 对象空间参数；台灯/唱片机/橱窗/标志牌/车辆尾灯/霜花/游船等直接使用照片中真实物件的位置。
- 新增矢量前景物件（小船/芦苇/蕨类/流云）锚点均在底边或云带中心；zIndex 保证前景遮挡（如边桌 z18 遮挡猫 z12 的右下角）。
- 每场景调试图命令：`?scene=<key>&debug=objects`。

## 5. 代码位置
| 文件 | 说明 |
|---|---|
| `web/avatar-preview/v4/index.html` | 单一 Liquid Glass 页面（顶部菜单含角色、真实输入 dock、隐藏设备输入、对象层、弹窗/窗口容器） |
| `web/avatar-preview/v4/app.js` | v4 引擎（14 场景 Canvas 氛围、对象层、hit-test、发现持久化、HD 资产加载、DPR/性能、弹窗/窗口）；`window.__psyche` / `__psychePerf` / `__psycheToast` |
| `web/avatar-preview/v4/live.mjs` | 真实业务桥接（连接/会话/播放/设备/音色/记忆/结束会话/字幕镜像/状态芯片） |
| `web/avatar-preview/v4/session-state.mjs` | 15 态统一状态投影（客户端） |
| `web/avatar-preview/v4/objects-manifest.js` | 14 场景对象 manifest（42 对象 / 承托面） |
| `web/avatar-preview/v4/v4.css` | 对象样式与动效、弹窗/窗口/输入 dock、减少动效 |
| `web/avatar-preview/v4/assets/` + `tools/build_assets.py` | 版本化 HD 资产与构建脚本 |
| `app/__init__.py` | 新增 `/v4` 路由与 v4 页面 `ensure_user()` |

## 6. 菜单 → 真实模块映射（§14.1）
| 菜单 | 当前接入 | 状态 |
|---|---|---|
| 声音 | v4 玻璃音色弹层读取真实 `bootstrap.voices` + `session.setVoiceId` + 角色过滤；`features.tts=false` 时禁用播报并显示"语音不可用" | 部分（未挂载现有 `sound-room.mjs` 环境声面板；无 TTS 试听接口） |
| 背景 | v4 的 14 个实拍场景（key/name/photo 与 `scenery.mjs` 一致，HD 版本），玻璃缩略图选择器切换 | 部分（未同步 `landscape/room-moments` 状态与背景音乐混音） |
| 角色 | 6 个角色卡片可点选：头像、角色名、音色清单、字幕角色名、持久化；真实模式同步 `session.setVoiceId`，无可用音色时禁用播报且不借用其它声音；自定义形象入口指向主应用 `index.html?live=1` | ✅ 内置角色可选；自定义上传/3D 窗口未并入 v4 |
| 我的档案 | 真实 `/api/memories`（`memories.js` 绑定在玻璃窗口内），`memory.propose` 提示 | ✅ 已接入 |
| 设置 | 动效减少（真实作用于 CSS/引擎）、性能 HUD、窗口拖动/固定/关闭/位置记忆、清除发现记录；麦克风开关在 dock 接入真实 `devices.mjs` | 部分（摄像头/音量/字幕字号/沉浸模式未并入） |
| 结束对话 | 真实 `closeRemoteSession`（DELETE 会话 + 归档同意/关闭），结束后禁用相关控件并显示状态 | ✅ 已接入 |

## 7. 未完成 / 与任务书 §14、§15 的差距（必须如实告知）

**§14 真实业务接入**
1. **服务端仍是 7 态协议**：`turn.state` 只有 ready/listening/waiting/preparing/speaking/interrupted/closing；15 态仅由 `session-state.mjs` 在客户端投影，未迁移协议与 transport。
2. **模型非流式**：provider `stream:false`，整轮 JSON 审批后一次性发送全部 `reply.text`；没有 DeepSeek token 流、流式切句（`——`/引号/括号）、边流边 TTS。TTS 仍为整轮批准后按句合成（单句 PCM 流式）。
3. **TTS 试听**：无真实 TTS 预览端点（原 `#sound-demo` 是固定样音；本 worktree 无 `ao/lin` 男声音色，云/实验室 TTS 均只有 B/01/13）；v4 只展示后端真实可用音色。`ao/lin` 的实验室 LoRA 在主检出未提交的 `wanghao/voice/lab.py`，实验室服务端脚本未更新，不能宣称可用。
4. **统一日志字段**（`asrFinalAt/modelFirstTokenAt/ttsRequestAt/firstAudioAt/captionShownAt/cancelAt/audioEndAt/voiceId/sceneId/errorCode`）未加入后端；仅有原审计行。
5. **半双工/自动监听**：麦克风仍为手动开关；无自动监听、无播报时 VAD 门控；依赖服务端回声过滤。
6. **v4 未挂载**：`sound-room.mjs` 环境声面板/混音、`landscape.mjs` 拍照换景、`room-moments.mjs` 茶杯/唱片/便笺/回信、`scenery` 与背景音乐同步、摄像头视觉（`startVision`）、`#observation-video` 视觉面板、字幕字号/音量/沉浸设置、`mic` 采集链路（`/web/audio/index.js` 动态加载路径已接但未用真实麦克风设备验证）。
7. **回信/档案闭环**：结束对话仅调用真实关闭会话 + 归档接口；未生成/展示"普绪喀的回信"（room-moments）与画像写入流程。
8. **DIY/自定义角色**：内置 6 个角色（普绪喀/林/小棠/小禾/知屿/秋棠）已可在 v4 的「角色」中选择并联动音色；但 PR65 的照片生成与 3D 捏脸窗口仍在 `index.html`（主应用），v4 仅保留跳转入口，未并入其实时驱动；v4 头像仍是静图/矢量图，没有真实口型/眨眼/视线驱动（真实模式下只有真实字幕/状态/音频）。
9. **§15 PR65 自定义头像**：未改动 PR65 代码；其输出仍为纯内存对象，无 `avatarId/version/sourceImage/previewImage/transparentAsset/landmarks/rig manifest/quality` 版本化契约，无质量评分（faceConfidence/姿态/遮挡/分辨率）、无恢复/删除持久化、无 ≥2× 高清导出、无音素/viseme 对齐（仅音频 RMS 驱动）。§15 的升级全部未做。
10. **测试覆盖**：无 node 未能跑/新增 JS 单测；未做 30 轮对话、四类取消各 30 轮、30 分钟长稳、断线/超时回归、真实 1280/1920/2560 新截图与全场景 30s 录屏。
11. **HD 资产**：`snow` 背景宽 2250（源站上限）；`cat`/`taxi` 等对象 WebP 来源分辨率已在 `assets/sources.json` 记录，未做 3× 版本。
12. **未提交**：改动全部在工作区（`app/__init__.py` 修改 + `web/avatar-preview/v4/` 新增 + `docs/pr-v4-living-scenes.md` 新增），等待确认后再 commit/push/开 PR。
