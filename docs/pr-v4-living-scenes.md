# PR: v4 Liquid Glass 全场景生活对象层 + 单一 UI 接入真实会话/记忆/结束会话

- **Base**: `main`（当前 `8007e22`，已包含 PR #65）
- **Head**: `feat/live-v4-living-scenes`
- **类型**: 增量升级（新页面 + 新资源目录 + `/v4` 路由；不修改既有 `index.html`/`preview.mjs`/会话协议）
- **状态**: 增量升级，**非任务书全量完成版**；未完成项见文末。

## 改动概览

1. **一份新 UI，而不是第二套页面**：`web/avatar-preview/v4/` 是任务书开头提到的 Liquid Glass UI 的工程化版本（14 场景、写实照片背景、写实数字人、玻璃顶栏/字幕流/底座/弹窗/可拖动窗口、对象层）。在 Flask 增加 `GET /v4`（含 `ensure_user`）→ 重定向 `/web/avatar-preview/v4/index.html?live=1`；静态打开（`?live=0`）保持明确标注的本地原型模式。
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
  - 角色设置：`角色`菜单提供 6 个可选角色卡片（普绪喀/林/小棠 写实头像 + 小禾/知屿/秋棠 插画头像），切换后同步头像、角色名、字幕 meta 与音色清单并持久化；真实模式只列后端真实可用音色并按角色过滤（女：小红/小卡/小优；男：小奥/小林；插画角色：全部），选中调用 `session.setVoiceId`；该角色无可用音色时禁用播报并明确提示，不借用其它角色的声音；自定义形象（照片/3D）保留主应用 `index.html?live=1` 入口。
5. **高清资产 / DPR / 性能**（沿用并保留在本分支）：14 张独立 HD 背景（13 张 Unsplash 真实 2560 宽重新下载、dian 本地 4096 原图缩至 2560；snow 源站上限 2250），对象 WebP/SVG，内容哈希命名 + `assets/manifest.js`；按需加载/空闲预加载下一个/释放旧图；Canvas 实际 CSS 尺寸 × min(DPR,2)；性能 HUD/快照/自动降级/隐藏暂停；1280×720、1920×1080、2560×1440 居中适配。
6. **测试**：`app/__init__.py` 仅新增 `/v4` 路由与 v4 页 `ensure_user`；`pytest -q tests/integration/test_page_routes.py tests/integration/test_app.py` → 41 passed。

## 菜单 → 业务模块映射（§14.1）

| 菜单 | 接入 | 状态 |
|---|---|---|
| 声音 | v4 弹层：真实 `bootstrap.voices` + 角色过滤 + `session.setVoiceId`；播报开关 `session.setVoice` | 部分（未挂载 `sound-room.mjs` 环境声面板；无真实 TTS 试听端点） |
| 背景 | v4 的 14 个实拍场景（key/名称/照片与 `scenery.mjs` 一致，HD 版）+ 缩略图选择器 | 部分（未同步 `landscape/room-moments` 与背景音乐） |
| 角色 | 6 个内置角色卡片可选（头像/角色名/音色清单/字幕名/持久化）；真实模式按角色过滤真实音色并调用 `session.setVoiceId`；无可用音色时禁用播报并提示不借用其它声音；自定义形象跳转主应用 `index.html?live=1` | ✅ 内置角色可选；自定义上传/3D 窗口未并入 v4 |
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
- `pytest -q tests/integration/test_page_routes.py tests/integration/test_app.py` → 41 passed。

## 未完成项（如实列示，不在本 PR 中声称完成）

- **§14.2 协议层**：服务端 7 态未扩为 15 态；`TEXT_STREAMING/ASR_PARTIAL/...` 仅客户端投影。
- **§14.3 流式对话**：模型 `stream:false`；无 DeepSeek token 流、流式切句（`——`/引号/括号）、边到边 TTS；仍是整轮审批后一次性发 `reply.text`。
- **§14.4 TTS**：无真实 TTS 试听端点；本 worktree 后端音色仅 B/01/13；`ao/lin` 仅为另一检出未提交改动且实验室服务端未更新，UI 不显示为可用。
- **§14.5–14.6**：服务端无 `CANCELLING` 阶段；无半双工 VAD 门控与自动监听；麦克风仍为手动开关。
- **§14.10 统一日志**：`asrFinalAt/modelFirstTokenAt/ttsRequestAt/firstAudioAt/captionShownAt/cancelAt/audioEndAt/voiceId/sceneId/errorCode` 未写入后端日志。
- **v4 未并入**：`sound-room` 环境声/混音、`landscape` 拍照换景、`room-moments` 便签/茶/唱片/回信、背景音乐同步、摄像头视觉、字幕字号/音量/沉浸设置、回信生成；内置 6 个角色可切换，但自定义照片/3D 窗口与实时驱动仍在主应用 `index.html`；**数字人仍是静图/矢量图**，未与 TTS 口型/眨眼/视线同步（真实口型驱动只在主应用 `index.html` 的 PR65 canvas 上）。
- **§15 PR65 自定义头像**：未修改其代码；仍为内存态，无 `avatarId/version/sourceImage/previewImage/transparentAsset/landmarks/rig manifest/quality` 契约、无质量评分与高级校正、无版本恢复/持久化、无 ≥2× 导出、无音素/viseme 对齐。
- **测试/验收**：本机无 node，未运行或新增 `node --test` JS 单测；未跑后端全量 pytest、真实 DeepSeek/TTS/ASR/vision 联调、30 轮/取消回归/30 分钟长稳、全场景 30s 录屏、5090 性能验收；上一轮室内 30s 动画 WebP 与性能数据见 `output/design-20261220/v4/`（不随仓库提交）。
- **HD**：`snow` 背景宽 2250px（源站上限）。
