# Psyche Live v4 — 全场景互动对象层 + 真实业务桥接

> 分支：`feat/live-v4-living-scenes`（基于 `main` = PR65 合并提交 `8007e22`）
> 本分支已本地提交（`356ab44` 及后续待提交改动），**未推送、未开 PR**：按用户要求先发效果图，得到允许后再 push/开 PR。
> 对应任务书：`Claude-背景互动与高清动效升级任务书.md`（含 §14 UI 接入、§15 PR65 基线）。
> **状态声明**：这是"全场景对象层完成 + v4 单一 UI 已接通真实业务与自定义数字人"的增量 PR，不是任务书全部验收完成版；未完成项见 §7。

## 1. 入口

| 场景 | 入口 |
|---|---|
| Flask 主入口 → v4（真实会话模式） | `GET /` → `/user` → `/web/avatar-preview/v4/index.html?live=1&ui=user`；`GET /demo` → `/web/avatar-preview/v4/index.html?live=1`；`GET /v4` 等价直达 |
| 旧页面（仅保留作回滚） | `/web/avatar-preview/index.html?live=1`（v4 内不再跳转到它） |
| 本地原型模式（无后端也可开） | `/web/avatar-preview/v4/index.html?live=0&scene=lake`（或任意静态服务器） |
| 对象摆放调试图（每个场景） | `/web/avatar-preview/v4/index.html?scene=<key>&debug=objects` |
| 性能 HUD / 快照 | 按 `P`；`window.__psychePerf()`；`window.__psyche.hitTest(nx, ny)` |

> 自定义数字人的照片人像模型文件（`web/avatar-preview/forge/models/`）被 `.gitignore` 的 `models/` 忽略、不入库；部署机需运行 `python tools/setup_photo_fit.py`（或复用已有本机缓存）后，照片→动态数字人流程才可用。3D 捏脸与内置预设不依赖该模型目录。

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
  - 角色设置（`角色`菜单）：6 个可选角色卡片（普绪喀/林/小棠 写实头像 + 小禾/知屿/秋棠 插画头像，缩略图+标签+当前标记）；点选后立即切换角色形象、角色名与音色清单并持久化（`psyche.live.settings.v1`），字幕 meta 同步角色名。音色按角色过滤：女角色（普绪喀/小棠）只列 小红/小卡/小优，男角色（林）只列 小奥/小林，插画角色（小禾/知屿/秋棠）与自定义形象使用全部可用音色；真实模式下只列后端 `bootstrap.voices` 中真实存在的音色，选择调用 `session.setVoiceId`，该角色无可用音色时播报按钮禁用并明确提示“不会用其它角色的声音代替”。
- `v4/session-state.mjs`：纯函数把现有 7 个线协议 turn 状态 + transcript / replyProgress / 错误码投影为任务书 §14.2 的 15 态（`IDLE…CANCELLING` + `RECONNECTING/TTS_UNAVAILABLE/ASR_ERROR/MODEL_ERROR`），供 UI 与测试共用。
- `app/__init__.py`：新增 `GET /v4`；并将 Flask 主入口 `/user`、`/demo` 重定向到 v4（`/` 仍先到 `/user`）；`/web/avatar-preview/v4/index.html` 访问时 `ensure_user()`，使直接打开 v4 也能拿到 bootstrap cookie。旧 `/web/avatar-preview/index.html` 仍可访问作回滚，但 v4 内不再跳转到它。

### 2.3 自定义数字人并入 v4（PR65 照片动态形象 + 3D 捏脸 + 内置预设）
- 新增 `v4/avatar.mjs`：在 v4 页面内直接复用主项目 PR65 的 `portraits.mjs`（`bindPortraits`）、`portrait-rig.mjs`、`photo-fit.mjs`、`photo-editor.mjs`、`sculpt.mjs`、`human.mjs`，把 v4 的 `#avatar` 换成 1086×1448 的 `<canvas>`，按 PR65 取景比例（`closeness` 镜头距离）实时绘制。
- `角色`弹层底部改为「自定义数字人」入口（**不再有指向旧界面的链接**）；点击在 v4 内打开 Liquid Glass 风格的自定义对话框，包含：
  - 写实/插画内置预设缩略图（男生/女生/小女孩/小禾/知屿/秋棠），与 v4 角色卡片双向同步；
  - 「照片生成」→ PR65 `#portrait-dialog` → MediaPipe 五官定位/抠图 → WebGL2 `createPortrait` 动态照片人像（眨眼、视线、唇形/表情；仅本页内存保存，刷新即清除，隐私提示与原 PR65 一致）；
  - 「创建角色」→ PR65 3D 捏脸 `#sculpt-dialog`（HumanForge 本地运行时），保存后配方存于本机 `psyche-forge-v1`，刷新自动恢复；
  - 移除本页数字人、镜头距离滑杆、"预览动作"。
- 实时驱动：`v4/live.mjs` 把真实会话的 `onView` 视图交给 `avatar.mjs`，经 `composeAvatarPose`（`reflex.mjs`）驱动口型（`mouth/mouthLevel`）、表情、眨眼与柔和视线跟随；演示模式也有自然眨眼/视线；3D 角色绘制在舞台内 `#human-stage`（z-index 8）。
- 角色/音色同步：照片或 3D 选中后 v4 进入 `custom` 伪角色（`voices: 'all'`，字幕 meta 显示"自定义形象"），可使用后端清单中全部真实可用音色；切回内置预设会同步 `portraits.select(id)` 并恢复对应音色分组；刷新时照片因 PR65 仅本页有效会如实回退到默认角色并提示，3D 配方自动恢复。
- `portraits.mjs` 最小向后兼容扩展：`bindPortraits` 增加可选 `onSelect` 回调与返回的 `select/selected` API；`draw()` 在所选图片尚未加载完成时跳过该帧（避免异步加载竞态）；旧 `index.html` 行为不变。
- v4 角色初始形象从静态 WebP/SVG 改为主项目同源 canvas 动态形象（照片预设由 `paintReal` 驱动唇形/眨眼，插画预设由 `paintCharacter` 驱动表情/口型）。

### 2.4 首次进入的背景选择弹窗（原 `landscape.mjs` 流程迁入 v4）
- 新增 `v4/scenery-entry.mjs`：当 `?live=1` 进入时自动弹出 v4 Liquid Glass 风格对话框「用摄像头为你搭配背景吗？」，保留原四个选项：
  1. **允许取景**：短暂请求摄像头 → 本机取一帧（不上传、不保存、不展示，采样后立即停止轨道）→ `places365.mjs` 判断室内/室外与场景类型 → `scenery.choosePhoto` 选 14 场景之一；权限拒绝/无摄像头/模型不可用时如实提示并回退到当地时间配景。
  2. **不用摄像头，按昆明当地时间与天气配景**：`scenery.cityScene(昆明, 当前小时)` + `choosePhoto`；v4 暂未接天气源，按 `clear` 处理。
  3. **手选实拍背景 · 14 张**：使用 v4 HD 缩略图/背景资产，直接 `setScene` 切换。
  4. **使用原来的房间**：切到 `room`（阳光客厅）；按 Esc 取消与原页面一致回退到当地时间配景。
- 加载/取景时显示玻璃加载条与「跳过取景」；`背景` 弹层底部新增「用摄像头 / 当地时间 / 原房间 帮我配景…」可随时再次打开该对话框。
- 复用原模块 `scenery.mjs`、`places365.mjs`（未改旧代码）；Places365 的 ONNX/ORT 运行时文件与原页面一样不在仓库内分发（见 `places365/SOURCES.md`），缺少时摄像头路径自动回退并明确提示，不伪造识别结果。

### 2.5 高清资产、DPR、性能、窗口（上一轮已完成，本分支保留）
- `v4/assets/`：14 张独立 HD 背景（13 张 Unsplash 真实 2560 宽重新下载、dian 由本地 4096 原图缩至 2560；snow 源站最大 2250），头像 WebP，对象 WebP/SVG，14 张 320 宽缩略图；内容哈希命名 + `assets/manifest.js`；`tools/build_assets.py` 可重建；`assets/sources.json` 记录来源/尺寸/字节。
- `v4/app.js`：当前场景按需加载 + 下一个场景空闲预加载 + 释放旧图；Canvas 像素尺寸 = 实际 CSS 尺寸 × min(DPR,2)，`ResizeObserver`/DPR 变化重算；性能统计（FPS/P95/首帧/堆/每场景 bytes-decodeMs-loadMs）、低功耗自动降级（1x 画布 + 粒子减半）、页面隐藏暂停恢复；`ResizeObserver` 外层舞台在 1280×720 / 1920×1080 / 2560×1440 均完整居中无裁切。
- 顶部菜单：背景（14 缩略图选择器）、声音（真实音色清单/角色过滤）、角色、我的档案（发现记录 + 真实记忆）、设置（可拖动/固定/关闭/位置记忆/动效减少/性能 HUD/清除发现记录）、结束对话（真实关闭会话）；弹层/窗口统一 Liquid Glass 样式。

## 3. 本轮验证记录（2026-12-20 初测；2026-12-21 补自定义数字人与主入口）

环境：Chrome 159 headless（独立临时 profile、SwiftShader）；Flask 测试实例 `python -X utf8 -m app --port 8451`（worktree，无 LLM 凭据 → fixture provider，TTS 未启用）；Node v20（`.audit-tools/node20`）。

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
| **自定义数字人（2026-12-21，干净 profile）** | 角色弹层「自定义数字人」在 v4 页内打开（URL 不变，页面内旧界面链接数 = 0）；对话框 7 个缩略图可点；选 林→角色/字幕 meta/音色分组 `male` 同步；内置形象与角色卡双向同步 |
| **照片生成（PR65 全链路）** | `#portrait-dialog` 选 `neutral.png` → 本机 MediaPipe 定位/抠图 → `createPortrait` WebGL2 → 状态"照片 · 仅本页"，角色 `custom`、音色分组 `all`、字幕 meta "自定义形象"；"移除本页数字人"回到普绪喀；刷新如实回退并提示照片仅本页有效；无 JS 错误（仅 MediaPipe 自身 stderr 警告） |
| **3D 捏脸（PR65 全链路）** | `#sculpt-dialog` 载入 13 个编辑分类、保存并使用 → `#human-stage` 显示（1060×600，CSS 1590×900，z-index 8）、头像 canvas 隐藏、角色 `custom`；刷新后从 `psyche-forge-v1` 自动恢复 3D 形象；无报错 |
| **实时驱动** | 向 `__psycheAvatar.setView({state:'speaking',expression:'relief',mouth:'wide',mouthLevel:.9})` 注入视图后 canvas 像素变化（口型张开），恢复空闲后还原；演示模式自然眨眼/视线跟随 |
| **自定义形象音色规则** | 演示 `?live=0` 选 小禾/自定义 显示 5 个音色（小红/小卡/小优/小奥/小林）；真实 fixture 后端 `voices=[]` 时如实显示"暂无可用音色，不会用其它角色的声音代替"且播报禁用 |
| **主入口路由** | `GET /` → `/user` → `/web/avatar-preview/v4/index.html?live=1&ui=user`；`GET /demo` → v4；`GET /v4` → v4；旧 `/web/avatar-preview/index.html` 仍 200 可回滚 |
| 既有 Python 集成测试 | `pytest -q tests/integration/test_page_routes.py tests/integration/test_app.py` → **41 passed** |
| **Node 前端测试（2026-12-21）** | `node --test tests/web/*.test.mjs` → **83 passed / 0 failed**（含 `portraits.test.mjs`） |
| **首次进入配景弹窗（2026-12-21，Flask 8422）** | `/v4?live=1` 自动弹出「用摄像头为你搭配背景吗？」（标题/说明/14 张手选网格/鸣谢齐全，预览图 loaded）；「不用摄像头」→ 切到当前时段配景（本次 `dian`）并 Toast；手选 `dian` 生效；「使用原来的房间」→ `room`；背景弹层底部按钮可重新打开；Esc 回退当地时间配景；「允许取景」无摄像头权限/模型时回退并提示「未能自动取景」；随后自定义数字人入口仍正常；无 JS 异常 |
| 截图（配景弹窗） | `screenshots-custom/S1-scenery-choice.png`、`S3-manual-grid.png`、`S2-local-scene.png` |
| 截图 | `D:\Computer_Version\output\design-20261220\v4\screenshots-custom\`（F1–F7、10–15 等） |

**未执行/未验证**：后端全量 pytest（仅跑上述两个集成文件）；真实 DeepSeek/TTS/ASR/vision 服务联调（当前测试为 fixture/无 TTS）；真实麦克风/摄像头设备采集；1280/1920/2560 重新截图；全场景 30s 录屏；5090 性能验收。

## 4. 对象摆放与调试图（§13）
- 每个场景均有 `SCENE_SURFACES` 承托面 + 对象空间参数；台灯/唱片机/橱窗/标志牌/车辆尾灯/霜花/游船等直接使用照片中真实物件的位置。
- 新增矢量前景物件（小船/芦苇/蕨类/流云）锚点均在底边或云带中心；zIndex 保证前景遮挡（如边桌 z18 遮挡猫 z12 的右下角）。
- 每场景调试图命令：`?scene=<key>&debug=objects`。

## 5. 代码位置
| 文件 | 说明 |
|---|---|
| `web/avatar-preview/v4/index.html` | 单一 Liquid Glass 页面（顶部菜单含角色、真实输入 dock、隐藏设备输入、对象层、弹窗/窗口容器） |
| `web/avatar-preview/v4/app.js` | v4 引擎（14 场景 Canvas 氛围、对象层、hit-test、发现持久化、HD 资产加载、DPR/性能、弹窗/窗口）；`window.__psyche` / `__psychePerf` / `__psycheToast` |
| `web/avatar-preview/v4/live.mjs` | 真实业务桥接（连接/会话/播放/设备/音色/记忆/结束会话/字幕镜像/状态芯片/角色切换/avatar 视图同步） |
| `web/avatar-preview/v4/avatar.mjs` | 自定义数字人层：绑定 PR65 `bindPortraits`（照片动态形象、3D 捏脸、预设）、眨眼/视线/真实会话口型驱动、角色双向同步、v4 内自定义对话框 |
| `web/avatar-preview/v4/scenery-entry.mjs` | 首次进入配景弹窗：摄像头取景（Places365 推理 + 回退）/ 当地时间 / 手选 14 张 / 原房间；玻璃加载条与跳过取景 |
| `web/avatar-preview/v4/session-state.mjs` | 15 态统一状态投影（客户端） |
| `web/avatar-preview/v4/objects-manifest.js` | 14 场景对象 manifest（42 对象 / 承托面） |
| `web/avatar-preview/v4/v4.css` | 对象样式与动效、弹窗/窗口/输入 dock、减少动效、自定义数字人对话框/画布取景样式 |
| `web/avatar-preview/portraits.mjs` | PR65 形象系统（本分支最小扩展：`onSelect`/`select`/`selected` API 与图片未就绪保护，旧页面兼容） |
| `web/avatar-preview/v4/assets/` + `tools/build_assets.py` | 版本化 HD 资产与构建脚本 |
| `app/__init__.py` | `/user`、`/demo` 指向 v4；保留 `/v4` 与旧页回滚；v4 页面 `ensure_user()` |
| `tests/integration/test_page_routes.py` `test_app.py` | 更新主入口断言与 v4 静态夹具；`tests/web/*.test.mjs` 保持通过 |

## 6. 菜单 → 真实模块映射（§14.1）
| 菜单 | 当前接入 | 状态 |
|---|---|---|
| 声音 | v4 玻璃音色弹层读取真实 `bootstrap.voices` + `session.setVoiceId` + 角色过滤；`features.tts=false` 时禁用播报并显示"语音不可用" | 部分（未挂载现有 `sound-room.mjs` 环境声面板；无 TTS 试听接口） |
| 背景 | v4 的 14 个实拍场景（key/name/photo 与 `scenery.mjs` 一致，HD 版本），玻璃缩略图选择器切换；首次进入配景弹窗（摄像头取景 / 当地时间 / 手选 14 张 / 原房间）与背景弹层底部「帮我配景…」入口 | 部分（天气源/城市输入未迁入，当地时间回退按 clear；Places365 模型文件需本地部署；背景音乐未同步） |
| 角色 | 6 个内置角色卡片 + 自定义数字人入口（均在 v4 内）：PR65 照片动态形象、3D 捏脸、预设缩略图；角色/字幕名/音色分组/持久化同步；真实模式调用 `session.setVoiceId`，无可用音色时禁用播报不借用；自定义形象使用全部可用音色；头像由 canvas 实时驱动口型/眨眼/表情/视线 | ✅ 已并入 v4（§15 版本化/质量评分/viseme 仍未做） |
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
6. **v4 未挂载**：`sound-room.mjs` 环境声面板/混音、`room-moments.mjs` 茶杯/唱片/便笺/回信、`scenery` 与背景音乐同步、摄像头视觉（`startVision`）、`#observation-video` 视觉面板、字幕字号/音量/沉浸设置、`mic` 采集链路（`/web/audio/index.js` 动态加载路径已接但未用真实麦克风设备验证）。原 `landscape.mjs` 的进入配景弹窗已以 v4 样式迁入 `scenery-entry.mjs`，但城市输入/Open-Meteo 天气源未迁入（当地时间回退按 clear），Places365 模型文件不在仓库（需按 `places365/SOURCES.md` 本地部署），本次摄像头路径验证的是权限/模型不可用时的回退链路。
7. **回信/档案闭环**：结束对话仅调用真实关闭会话 + 归档接口；未生成/展示"普绪喀的回信"（room-moments）与画像写入流程。
8. **DIY/自定义数字人（已并入 v4，但仍有边界）**：照片动态形象与 3D 捏脸已在新 UI 内完成并实时驱动口型/眨眼/表情/视线；但照片仍按 PR65 设计**仅本页内存**（刷新清除，不持久化/不上传），3D 配方仅存本机 `localStorage`（换浏览器不同步）；照片人像 MediaPipe 模型文件位于被 gitignore 的 `forge/models/`，新环境需先运行 `python tools/setup_photo_fit.py`；真实会话中 `mouthLevel` 仍来自音频 RMS/播放时钟，不是音素级 viseme；3D 角色与照片角色的取景比例沿用 PR65，与旧页面布局不同但保持 1600×900 舞台内构图。
9. **§15 PR65 自定义头像升级**：未改动 PR65 的渲染/编辑算法与输出契约；仍无 `avatarId/version/sourceImage/previewImage/transparentAsset/landmarks/rig manifest/quality` 版本化契约，无质量评分（faceConfidence/姿态/遮挡/分辨率）、无版本恢复/服务端持久化、无 ≥2× 高清导出、无音素/viseme 对齐。§15 的升级仍未做。
10. **测试覆盖**：已用本机 Node v20 跑 `node --test tests/web/*.test.mjs`（83 passed）与上述集成 pytest；未做 30 轮对话、四类取消各 30 轮、30 分钟长稳、断线/超时回归、真实 1280/1920/2560 新截图与全场景 30s 录屏，未做真实麦克风/摄像头与真实 TTS/ASR 联调。
11. **HD 资产**：`snow` 背景宽 2250（源站上限）；`cat`/`taxi` 等对象 WebP 来源分辨率已在 `assets/sources.json` 记录，未做 3× 版本。
12. **提交/PR 状态**：本地分支 `feat/live-v4-living-scenes` 已有提交 `356ab44`，本轮自定义数字人与主入口改动尚未提交；按用户要求"修好了给我发效果图，我允许 PR 了你再 PR"，等待用户确认后再 commit/push/开 PR。

## 8. PR67 增量（流式会话 / 契约 / 设置 / 试听，未提交）

> 分支 `feat/pr67-streaming-voice-upgrade`（基于本文件对应的 PR66 head `92b10b9`）。
> 详细修改清单、事件样例、测试输出与未完成项见 `docs/pr67-delivery.md`。

- 流式会话：`session.ready.streaming=true` 能力协商；`reply.delta`（turn_id/seq/text/is_final）、
  `turn.state streaming/tts_preparing/interrupting/cancelling`、`reply.audio.voice_id`；
  `SentenceBuffer` + `ChatProvider.generate_stream()` SSE + 逐句审核/逐句提前 TTS/取消清理/`turn_timing` 日志；
  旧客户端 legacy 路径保持不变。
- 自定义数字人：统一 avatar v1 契约、质量评分显示、本机 IndexedDB 保存/刷新恢复/删除、2× PNG 导出；
  照片与 3D 刷新恢复均已浏览器验证；音色同步保持“自定义形象=全部真实可用音色”。
- 设置：主/人声/环境/音乐音量、字幕字号/透明度、沉浸、摄像头、自动监听、减少动效、性能 HUD 全部持久化；
  仅主×人声音量当前接到播放器 Gain，环境/音乐待场景音频模块接入。
- 半双工：`half-duplex.mjs` + `devices.mjs`/`live.mjs` 自动监听、播报抑制麦克风上传、结束恢复、
  打断强制监听、权限/ASR 失败回退键盘输入（纯函数有测试；真实设备未测）。
- 音色试听：`POST /api/voices/<id>/preview` 真实 TTS/WAV，失败 503 不伪造；v4 声音弹层逐音色试听；
  部署文档 `docs/voice-deployment.md`。
- 场景生活层（`v4/scene-life.mjs`）：复用 `sound-room.mjs`（`sceneTrack` + 环境声/音乐素材）、`room-moments.mjs`
  （`composeLetter`/`showLetter`）、`scenery.mjs`（场景名）；14 场景环境声/风声/背景音乐渐变，对象独立状态
  （猫/茶杯/唱片机/台灯/窗帘/便签等，点击与悬停局部反馈、一次性小音效与隐藏式气泡），对话上下文携带
  `scene_id` + `discovered` 进入模型/审核 context，结束对话生成《普绪喀的回信》（含场景/已发现物件/茶与唱片文案），
  档案窗口可再次查看最近回信。原 `bindSound`/`bindMoments` 旧 DOM 版未挂载，旧页面保留。
- 尚未完成：TTS 音素 viseme 实接、真实 DeepSeek/TTS/ASR/麦克风/摄像头/5090 性能与 30 轮/30 分钟稳定性、
  真机声音听测、录屏、GitHub Actions 实跑；PR67 待提交（用户已同意完成后开 PR）。
