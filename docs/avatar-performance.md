# 眨眼、口型与对话反馈

## 设计依据和实现范围

- [Doane 的自然眨眼高速摄影](https://pubmed.ncbi.nlm.nih.gov/7369314/)观察到上睑掠过视轴时速度最快，下睑主要向鼻侧移动。写实预设按左右眼各自的内外眼角拟合弧线。上眼睑经过瞳孔时遮住虹膜，睫毛随睑缘下移。下眼睑只作小幅抬起和鼻侧位移。
- [Disney Research 的眨眼感知实验](https://la.disneyresearch.com/publication/modeling-and-animating-eye-blinks/)比较了多种开合曲线。依据其快速下行、较慢恢复与完整闭合的观察，应用按毫秒计算开度。一次标准眨眼暂设合拢 88 ms、接触 36 ms、回开 181 ms，回开的末段减速。这些是本项目的调校值，尚未做用户偏好实验。相机事件和自主眨眼共用时钟，近期已有眨眼时跳过自主触发。
- [Disney Research 的眼睑重建研究](https://studios.disneyresearch.com/2015/07/27/detailed-spatio-temporal-reconstruction-of-eyelids/)讨论了眼睑自身的遮挡与皮肤折叠。这里用轻量近似。三套内置写实形象复用项目现有的闭眼图层，按脸型调整位置、肤色、眼角和睫毛。上传照片用自身网格和纹理，动态立绘在旋转后的眼线坐标中遮住虹膜。三类素材的效果需分别检查。
- [Cubism Web 的眼睑控制源码](https://github.com/Live2D/CubismWebFramework/blob/develop/src/effect/cubismeyeblink.ts)区分闭合、闭合保持和睁开，并由参数组控制眼睛。可选适配器按 [pixi-live2d-display 的更新顺序](https://github.com/guansss/pixi-live2d-display/blob/v0.4.0/src/cubism4/Cubism4InternalModel.ts)在模型计算前写入会话参数，避免默认眨眼和口型覆盖当前帧。

## 声音与表情

- 以播放器开始回调锁定当前句。优先使用有时序且与当前音频对应的口型信息，缺失时走播放能量和音色特征，后者无法精确还原每个音素。压唇、静音、断流和取消要求闭合。字幕增量、排队状态和背景音均不得独立驱动开口。
- 眉头、嘴角、左右眉高度差跟随当句表情，音量上升沿只叠加小幅眉动。手动「预览动作」和立绘向导可使用模拟节奏，主会话来了立即让出控制权。
- 句间停顿沿用当前字幕状态，音量帧只更新形象和播报指示。文字模式、播报失败和已播完应能区分。系统减弱动态效果时检查闪动及位移。

## 原生模型（选装）

项目没有内置 Cubism Core 或角色包。请按[官方 Web SDK](https://www.live2d.com/en/sdk/download/web/)及所用模型的许可准备资源。适配层使用 [pixi-live2d-display](https://github.com/guansss/pixi-live2d-display) 0.4.0 的 Cubism 4 构建和 PixiJS 6.x。以下目录仅放经审核、允许向该服务使用者分发的本机组件，不接收用户脚本。单张立绘无需安装这套组件。

```text
web/avatar-preview/v4/cubism-local/
  live2dcubismcore.min.js
  pixi.min.js
  cubism4.min.js
  model/model.model3.json
  model/…  模型清单中相对引用的 moc3、贴图和可选物理文件
```

模型应提供 EyeBlink 和 LipSync 参数组或常规同名参数。眉毛、嘴型、下颌和笑眼通道取决于模型绑定。先在离屏画布估计半身镜头，定位失败时取模型高度的 54% 作为初值。特殊构图可在本地模型清单顶层加 `"PsycheCamera": {"centerX":0.5,"top":0.0,"visibleHeight":0.54}`，三个数依次为水平中心、顶部起点、可见高度的归一化比例。模型自带音频与动作不加载。

## 云端语音部署

1. 在启动服务的终端设置 `PSYCHE_TTS_BACKEND=cloud`。对话和审核继续使用原有模型配置。
2. 语音使用独立业务空间时，将 `PSYCHE_TTS_CREDS` 设为该空间控制台导出的 CSV 绝对路径。文件需要包含 `apiKey` 和 `apiHost` 两行。若显式指定的文件无效，修复路径或文件后再启动。程序不会静默切换到对话凭据。
3. 将 `PSYCHE_TTS_VOICES_STATE` 设为同一空间音色映射文件的绝对路径。未设置时读取 `~/.cache/voice-cloud/voices.json`。JSON 顶层键依次为 `B`、`01`、`13`、`ao` 和 `lin`，每个条目使用 `voice` 字段保存该空间有权访问的音色 ID。两份文件都应存放在仓库外。
4. 启动服务后，在 `/ready` 核对 `components.tts.backend`、`ready` 和 `available_voices`，再到 `/user` 逐个试听。验证男角色可选小奥、小林，女角色可选小红、小卡、小优，自定义角色可选全部可用音色。确认授权和费用后再使用云端合成。

## 演示机检查

1. 用 /user 依次选择三个写实预设，检查正常速度及逐帧的眼角、睫毛、眼皮纹理和虹膜。闭合帧不得出现瞳孔、竖向拉丝或整块色差。开合过程不能打断当前说话。
2. 分别检查本人授权照片、全身立绘、已有半身立绘，覆盖刷新、镜头距离和校准误拖。低置信度应进入人工校准。舞台不能露出全身，竖屏和答辩大屏都要检查刘海与字幕遮挡。
3. 用真实云端语音测试两句以上回复、首包前取消、播到一半打断、关闭语音以及恢复。检查开始回调前嘴巴不动，断流或取消后不跟随旧句。以浏览器录屏和实际声音验收。自动测试、动图和服务器 PCM 记录不能代替听测。
4. 单独检查 /demo、WebGL 照片、已安装的 Cubism 角色和麦克风 ASR。依赖缺失时逐项记录未验证，不把仅字幕或模拟成功记为完整通过。
