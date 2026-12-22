# PR: v4 Liquid Glass 全场景生活对象层 + 单一 UI 接入真实会话/记忆/结束会话

- **Base**: `main`（当前 `8007e22`，已包含 PR #65）
- **Head**: `feat/live-v4-living-scenes`
- **类型**: 增量升级（新页面 + 新资源目录 + `/user` `/demo` `/v4` 主入口指向 v4；不修改既有 `index.html`/`preview.mjs`/会话协议；`portraits.mjs` 仅做向后兼容的 API 扩展）
- **状态**: 增量升级，**非任务书全量完成版**；未完成项见文末。

## 改动概览

1. **一份新 UI 接入 Flask 主项目**：`web/avatar-preview/v4/` 是 Liquid Glass UI 的工程化版本（14 场景、写实照片背景、动态数字人、玻璃顶栏/字幕流/底座/弹窗/可拖动窗口、对象层）。Flask 主入口 `/user`、`/demo`（以及 `/` → `/user`、`/v4`）现在都指向 v4（`?live=1`）；旧 `web/avatar-preview/index.html` 保留作回滚但 v4 内不再跳转过去；静态打开（`?live=0`）保持明确标注的本地原型模式。
2. **14 个场景全部设计并实现生活对象层**（42 个对象 / 40 可交互，见 `web/avatar-preview/v4/objects-manifest.md`）：
   - 室内：猫（WebGL 呼吸/耳/尾）、台灯、窗帘、茶杯蒸汽、唱片机、便签 + 承托边桌/茶壶；
   - 湖畔/滇池：芦苇、小船浮沉与尾波、窗灯/游船倒影、海鸥惊飞；
   - 森林/山谷/雾林/晨光/落日：蕨类、落叶旋涡、露水、树梢惊鸟、山脊流云、盘山公路车灯、太阳/晚霞/亮雾光晕；
   - 夜空/城市/街角/雨夜/雨中/霜雪：萤火虫、流星、写字楼窗灯、高楼信标、人行标志牌琥珀灯、真实出租车循环（可点按提前进站）、霓虹呼吸、玻璃水痕与 hover 反射、雨伞/积水涟漪、霜花爆闪、玻璃哈气雾。
   - 原有 Canvas 热点全部并入同一 manifest 与 `window.__psyche.hitTest()`；每个场景都有 `SCENE_SURFACES` 承托面与调试图（`?debug=objects`）。
3. **单一 manifest + 持久化**：发现 Toast 3.2s 仅首次，`localStorage: psyche.live.discovered.v1` 刷新保留。
4. **真实业务桥接** `web/avatar-preview/v4/live.mjs`：
   - 复用真实 `connection.mjs` / `live-session.mjs` / `player.mjs` / `devices.mjs`：bootstrap → WS → 真实开场问候、文字输入、句级字幕、打断、重连、麦克风开关、TTS 播报开关（后端无 TTS 时禁用并显示"语音不可用"）。
   - 声音弹层只列 `bootstrap.voices` 中真实存在的音色，并按角色过滤（女：小红/小卡/小优；男：小奥/小林；清单缺失时不显示为可用）；选择调用 `session.setVoiceId`。
   - 我的档案：玻璃窗口挂载真实 `memories.js`（`/api/memories`、草稿确认/丢弃）。
   - 结束对话：真实 `closeRemoteSession`（`DELETE /api/session/<id>` + 归档同意/关闭），结束后禁用输入/播报并显示服务端状态。
   - `session-state.mjs`：把现有 7 态线协议投影为任务书 §14.2 的 15 态词表（客户端投影，非协议迁移）。
  - 角色设置：`角色`菜单提供 6 个内置角色卡片（普绪喀/林/小棠 + 小禾/知屿/秋棠）+「自定义数字人」入口，全部在 v4 内完成；切换同步角色名、字幕 meta、音色清单并持久化；真实模式只列后端真实可用音色并按角色过滤（女：小红/小卡/小优；男：小奥/小林；插画角色与自定义：全部），选中调用 `session.setVoiceId`；无可用音色时禁用播报并明确提示不借用其它角色声音。
5. **自定义数字人并入 v4（PR65 照片动态形象 + 3D 捏脸 + 预设）**：
   - 新增 `v4/avatar.mjs`，直接复用主项目 `portraits.mjs` / `portrait-rig.mjs` / `photo-fit.mjs` / `photo-editor.mjs` / `sculpt.mjs` / `human.mjs`，把 v4 的 `#avatar` 改为 1086×1448 canvas，按 PR65 取景实时绘制。
   - `角色` →「自定义数字人」在 v4 内打开 Liquid Glass 对话框（**不再跳旧界面**）：内置预设缩略图、照片生成（本机 MediaPipe 定位/抠图 + WebGL2 动态照片人像；历史描述为仅本页内存，当前已改为本机 IndexedDB 保存/恢复/删除，见 docs/security-privacy.md）、3D 捏脸（HumanForge 本地运行时，配方存本机 `localStorage: psyche-forge-v1`，刷新自动恢复）、移除本页数字人、镜头距离滑杆、预览动作。
   - 实时驱动：真实会话 `onView` → `composeAvatarPose`（`reflex.mjs`）→ `portraits.draw` 驱动口型/表情/眨眼/视线跟随；演示模式同样有眨眼/视线；3D 角色绘制到舞台内 `#human-stage`（z-index 8）。
   - 角色/音色同步：照片或 3D 选中后进入 `custom` 角色（`voices: 'all'`），可用后端全部真实音色；切回内置角色会同步 `portraits.select(id)` 并恢复音色分组；照片刷新后如实回退并提示，3D 自动恢复。
   - `portraits.mjs` 最小向后兼容扩展：`onSelect` 回调、返回 `select/selected`、图片未加载完成时 `draw` 跳过当帧；旧页面不受影响。
   - 部署提示：照片人像模型目录 `web/avatar-preview/forge/models/` 被 `.gitignore` 忽略不入库，需运行 `python tools/setup_photo_fit.py`；3D 与内置预设无需该目录。
6. **首次进入配景弹窗迁入 v4**（原 `landscape.mjs` 流程，v4 Liquid Glass 样式）：
   - 新增 `v4/scenery-entry.mjs`：`?live=1` 进入自动弹出「用摄像头为你搭配背景吗？」，保留四个选项：允许取景（本机取一帧 → Places365 判断室内/室外/场景 → `choosePhoto` 选场景，采样后立即停轨、画面不展示不上传不保存）、不用摄像头按昆明当地时间与天气配景（v4 未接天气源，按 clear）、手选实拍背景 14 张（v4 HD 缩略图/背景）、使用原来的房间（`room`）；Esc 取消回退当地时间配景；加载时有玻璃加载条与「跳过取景」。
   - `背景` 弹层底部新增「用摄像头 / 当地时间 / 原房间 帮我配景…」可随时再次打开。
   - 复用旧 `scenery.mjs` / `places365.mjs` 未改动；Places365 ONNX/ORT 运行时与原页面一样不在仓库分发（缺文件/摄像头不可用时如实提示并回退当地时间配景）。
7. **高清资产 / DPR / 性能**（沿用并保留在本分支）：14 张独立 HD 背景（13 张 Unsplash 真实 2560 宽重新下载、dian 本地 4096 原图缩至 2560；snow 源站上限 2250），对象 WebP/SVG，内容哈希命名 + `assets/manifest.js`；按需加载/空闲预加载下一个/释放旧图；Canvas 实际 CSS 尺寸 × min(DPR,2)；性能 HUD/快照/自动降级/隐藏暂停；1280×720、1920×1080、2560×1440 居中适配。
8. **测试**：Flask `/user` `/demo` 指向 v4、`/v4` 保留、v4 页 `ensure_user`；`pytest -q tests/integration/test_page_routes.py tests/integration/test_app.py` → 41 passed；`node --test tests/web/*.test.mjs` → 83 passed。

## 菜单 → 业务模块映射（§14.1）

| 菜单 | 接入 | 状态 |
|---|---|---|
| 声音 | v4 弹层：真实 `bootstrap.voices` + 角色过滤 + `session.setVoiceId`；播报开关 `session.setVoice` | 部分（未挂载 `sound-room.mjs` 环境声面板；无真实 TTS 试听端点） |
| 背景 | v4 的 14 个实拍场景（HD 版）+ 缩略图选择器；首次进入配景弹窗（摄像头取景 / 当地时间 / 手选 14 张 / 原房间）与背景弹层「帮我配景…」入口 | 部分（城市输入/Open-Meteo 天气源未迁入，当地时间回退按 clear；Places365 模型文件需本地部署；背景音乐未同步） |
| 角色 | 6 个内置角色 + v4 内「自定义数字人」：照片动态形象 / 3D 捏脸 / 预设；canvas 实时驱动口型、表情、眨眼、视线；角色名/字幕/音色分组/持久化同步；无可用音色禁用播报不借用其它声音；自定义角色使用全部可用音色 | ✅ 已并入 v4（§15 版本化/质量评分/viseme 仍未做） |
| 我的档案 | 已发现物件 + 真实 `/api/memories`（`memories.js`） | ✅ |
| 设置 | 减少动效、性能 HUD、窗口拖动/固定/关闭/位置记忆、清除发现记录；麦克风真实走 `devices.mjs` | 部分（摄像头/音量/字号/沉浸未并入） |
| 结束对话 | 真实 `closeRemoteSession`（DELETE 会话 + 归档授权/关闭）+ 结束态 UI | ✅ |

## 统一状态机（客户端投影，§14.2）

```
IDLE → GREETING → LISTENING → ASR_PARTIAL → ASR_FINAL → THINKING → TEXT_STREAMING
     → TTS_PREPARING → SPEAKING → INTERRUPTING → CANCELLING → IDLE
异常分支：RECONNECTING / TTS_UNAVAILABLE / ASR_ERROR / MODEL_ERROR
```
`web/avatar-preview/v4/session-state.mjs` 的 `deriveUnifiedState(view, opts)` 把真实 `live-session` 的 `state / transcriptDraft / replyProgress.lines / connected` 与 `session.error` 错误码投影到上表；`stateLabel` 输出状态芯片文案。**服务端协议仍是 7 态**，未做协议层迁移。

## `turnId` / `sentenceId` 与音频队列
沿用现有真实链路（未改）：`turn_id`/`sentence_id` 为服务端 `uuid4().hex`；`live-session.mjs` 以 `(turn, sentence_id)` 为键缓存 PCM 帧、顺序交给 `player.mjs`；`reply.playback started/shown/ended/cancelled` 回执带真实播放时钟；字幕只显示真实 `reply.text` 行与当前 `started` 句（无 TTS 时整段"仅字幕"显示）。v4 只读取该链路，不另建队列，不伪造联网/播报状态。

## 验证记录

- 静态 v4（14 场景，headless Chrome 159）：42 对象挂载、40 个可交互对象逐一点击全部命中 + 发现 Toast + 无 JS 错误；14 张 `?debug=objects` 调试图正常。
- Flask 真实模式（`python -X utf8 -m app --port 8441`，无 LLM 凭据 → fixture provider、无 TTS）：
  - `/v4` 302 → bootstrap 200 → WS 连接成功，品牌"会话已连接"，真实开场问候两行到达（"仅字幕"），发送文本得到 fixture 回复，字幕卡/状态芯片更新、输入清空；无 JS 错误。
  - 声音弹层：`voices=[]` 时如实提示不可选。
  - 我的档案：`/api/memories` 200，"暂无已保存的记忆"。
  - 结束对话：`DELETE /api/session/<id>` 204 + `GET /api/archives/consent` 200；UI 进入"已结束"，输入/发送/播报禁用。
  - 角色：演示模式切 林→音色 小奥/小林，切 小禾→全部 5 个音色，刷新保持；真实模式切 林→头像/角色名同步、因后端无男声音色播报按钮禁用并提示不借用其它声音，切回普绪喀正常；无错误。
  - `?live=0` 回退：提交输入弹出"本地原型 · 未连接会话"；无错误。
- `session-state.mjs` 浏览器内 import 验证：IDLE/THINKING/TTS_PREPARING/ASR_PARTIAL/SPEAKING/MODEL_ERROR 与中文标签正确。
- **自定义数字人（2026-12-21，Chrome 159 headless 干净 profile，Flask 8451）**：
  - 角色弹层「自定义数字人」在 v4 页内打开（URL 不变，旧界面链接数 0）；7 个预设缩略图可选；选 林→角色/字幕 meta/音色分组 `male` 同步；内置角色与预设双向同步。
  - 照片生成：选择 `neutral.png` → 本机 MediaPipe 定位/抠图 → WebGL2 `createPortrait` → 状态"照片 · 仅本页"、角色 `custom`、音色分组 `all`、字幕 meta "自定义形象"；移除本页数字人回到普绪喀；刷新如实回退并提示照片仅本页有效。
  - 3D 捏脸：载入 13 个编辑分类，保存并使用 → `#human-stage` 显示（1060×600 画布，CSS 1590×900，z-index 8）、头像 canvas 隐藏、角色 `custom`；刷新后从本机 `psyche-forge-v1` 自动恢复。
  - 实时驱动：注入 `{state:'speaking', expression:'relief', mouth:'wide', mouthLevel:.9}` 后 canvas 像素改变（口型张开）；演示模式自然眨眼/视线跟随。
  - 自定义音色：演示模式（`?live=0`）显示全部 5 个音色；真实 fixture 后端 `voices=[]` 时如实提示暂无可用音色且播报禁用。
  - 无 JS 报错（仅 MediaPipe 内部 stderr 警告）。截图见 `output/design-20261220/v4/screenshots-custom/`（不随仓库提交）。
- 主入口：`GET /` → `/user` → `/web/avatar-preview/v4/index.html?live=1&ui=user`；`/demo`、`/v4` 指向 v4；旧 `index.html` 仍 200 可回滚。
- **首次进入配景弹窗（2026-12-21，Flask 8422，Chrome 159 headless）**：`/v4?live=1` 自动弹出 v4 Liquid Glass 版「用摄像头为你搭配背景吗？」（预览图加载成功、14 张手选网格、四选项/鸣谢齐全）；「不用摄像头」切到当前时段配景并 Toast；手选 `dian` 生效；「使用原来的房间」→ `room`；背景弹层底部「帮我配景…」可重新打开；Esc 回退当地时间配景；「允许取景」在无摄像头权限/模型缺文件时回退并提示「未能自动取景」；随后自定义数字人入口仍正常；无 JS 异常（仅 Places365 采样画布的 Canvas2D 性能提示）。截图：`output/design-20261220/v4/screenshots-custom/S1-scenery-choice.png`、`S3-manual-grid.png`、`S2-local-scene.png`。
- `pytest -q tests/integration/test_page_routes.py tests/integration/test_app.py` → 41 passed；`node --test tests/web/*.test.mjs` → 83 passed / 0 failed。

## 未完成项（如实列示，不在本 PR 中声称完成）

- **§14.2 协议层**：服务端 7 态未扩为 15 态；`TEXT_STREAMING/ASR_PARTIAL/...` 仅客户端投影。
- **§14.3 流式对话**：模型 `stream:false`；无 DeepSeek token 流、流式切句（`——`/引号/括号）、边到边 TTS；仍是整轮审批后一次性发 `reply.text`。
- **§14.4 TTS**：无真实 TTS 试听端点；本 worktree 后端音色仅 B/01/13；`ao/lin` 仅为另一检出未提交改动且实验室服务端未更新，UI 不显示为可用。
- **§14.5–14.6**：服务端无 `CANCELLING` 阶段；无半双工 VAD 门控与自动监听；麦克风仍为手动开关。
- **§14.10 统一日志**：`asrFinalAt/modelFirstTokenAt/ttsRequestAt/firstAudioAt/captionShownAt/cancelAt/audioEndAt/voiceId/sceneId/errorCode` 未写入后端日志。
- **v4 未并入**：`sound-room` 环境声/混音、`room-moments` 便签/茶/唱片/回信、背景音乐同步、摄像头视觉、字幕字号/音量/沉浸设置、回信生成；进入配景弹窗已迁入，但城市输入/Open-Meteo 天气源未迁入（当地时间回退固定昆明 + clear），Places365 的 ONNX/ORT 模型文件与原页面一样不在仓库分发，需按 `places365/SOURCES.md` 本地部署（本次仅验证了缺模型/无摄像头时的回退链路）。（自定义照片/3D 与实时驱动已并入 v4，见上。）
- **自定义数字人的边界**：历史记录：照片动态形象原为仅本页内存；当前实现为浏览器本机 IndexedDB 保存并可删除（不上传，详见 docs/security-privacy.md），3D 配方存本机 `localStorage`；照片人像 MediaPipe 模型目录被 gitignore，部署需 `python tools/setup_photo_fit.py`；真实会话口型仍由音频 RMS/播放时钟驱动，未做音素级 viseme；取景比例沿用 PR65。
- **§15 PR65 自定义头像**：未改动其渲染/编辑算法与输出契约；仍为内存态，无 `avatarId/version/sourceImage/previewImage/transparentAsset/landmarks/rig manifest/quality` 契约、无质量评分与高级校正、无版本恢复/服务端持久化、无 ≥2× 导出、无音素/viseme 对齐。
- **测试/验收**：已跑 `node --test tests/web/*.test.mjs`（83 passed）与两个集成 pytest 文件；未跑后端全量 pytest、真实 DeepSeek/TTS/ASR/vision 联调、真实麦克风/摄像头、30 轮/取消回归/30 分钟长稳、全场景 30s 录屏、5090 性能验收；上一轮室内 30s 动画 WebP 与性能数据见 `output/design-20261220/v4/`（不随仓库提交）。
- **HD**：`snow` 背景宽 2250px（源站上限）。
