# 数字人形象与镜头设置

从项目根目录安装 requirements-live.txt，使用现有的 start-psyche.py 启动。联调页右上角选择「设置」，或在联调页地址末尾加上 #looks。#create 直达 3D 创建页。点击「开发参数」可打开舞台右栏，收起后恢复全宽。小于 820 像素时面板在对话区下方。

## 操作

- 默认使用原版普绪喀的女生形象和表情图层。三张写实形象均采用头肩近景，镜头初值 72。设置中的镜头距离从远到近连续可调。写实形象共享这项偏好。
- 男生、小女孩预设使用正面二维肖像、眨眼和基于播报开合度的嘴部动画。原角色的开发锚点和参考图仍以原版素材为准。形象与音色、人格及会话分开设置。
- 点击「创建角色」进入独立的 HumanForge 3D 编辑器。需支持 WebGL 2 的浏览器。可选男女、19 种发型以及无发、11 种发色、13 种肤色、9 种瞳色、12 种眉形、33 套服装和 6 双鞋，也可以调整脸型、眼鼻、耳朵、嘴唇、年龄和体型。服装优先展示匹配的版型，部分服装支持换色。少数头饰会隐藏头发。切换发型时会移除遮挡头发的头饰。
- 拖动模型或用方向键左右旋转。服装和体型自动切到全身，点击「查看近景」可返回。双击回正，支持撤销最近 30 步操作。随机、重置和男女切换只修改草稿。保存后主画面显示 3D 角色并根据会话状态驱动眼睑、表情和嘴部。此浏览器的当前站点只保存一个角色的参数，下一次保存会覆盖上一个。退出编辑器不会自动保存未确认的修改。3D 资产在首次创建或恢复已保存角色时加载。
- 首次部署需运行 `python tools/setup_photo_fit.py` 安装浏览器版 MediaPipe、Face Landmarker 和 Selfie Segmenter。脚本检查 SHA-256，依赖文件留在本地忽略目录。已有文件时可用 `--cache 目录`。手动捏脸独立可用。来源、版本、哈希与许可见下文「本地照片模型依赖」。
- 设置 → 照片生成 → 选择照片并生成。使用本人或获授权的单人正面半身照，双眼睁开、嘴唇自然合拢、光线均匀。浏览器本地分割背景，生成带深度的面部网格，连接眼睑、眉毛、视线、嘴唇和下颌。角色自动进入会话，无需选性别或手动编辑。支持预览动作。真实口型开合由会话播放音量驱动，纯文字环境不自动模拟语音。
- 图片、关键点和渲染材质在浏览器本地处理，不上传；点击“确认使用”后会保存到当前浏览器的 IndexedDB（小记录回退 localStorage），刷新可恢复；在自定义面板点击“删除”或“移除本页数字人”会删除对应记录，删除后刷新不会恢复。更换失败保留旧角色。该方案使用正面照片的外观和有限角度的头部运动，侧面、遮挡或复杂背景会影响效果。需要 WebGL 2。
- 在 /user 打开「角色 → 自定义数字人 → 动态立绘」。支持 PNG、JPG、WebP，最大 8 MiB，长边最多 1600 像素。优先保留原透明通道或去除相连的纯色背景，复杂背景在本机分割模型就绪时尝试分割，失败时保留背景。可取消智能去背。
- 立绘使用脸部色块、眼睛对比度、唇色与空间几何进行定位，适合眼睛清晰的近正面单人图。结果不确定时，请依次点选画面左眼、右眼和嘴，不能用分辨率代替五官检测。位置正确后可查看对话半身和面部特写。确认后仅保存裁出的上半身和换算后的锚点，沿用本机 `source=live2d`。旧版本记录在恢复时重估位置，保留原档案。校准画面可以显示原图。
- 「本机 Live2D 模型」只读取另行安装的本机 Cubism 资源，加载前先检查依赖和首帧。切换、缩放、表情和语音共用当前角色面板，本页关闭后不会保存模型副本。安装、研究依据与验收步骤见[眨眼、口型与对话反馈](avatar-performance.md)。
- 插画形象在折叠区。眨眼、口型和视线使用浏览器绘图。若本机阻止站点存储，预设和参数仅当次使用。

## 旧版二维裁剪接口（当前前端不再调用，仅保留接口与集成测试）

同源浏览器先打开首页建立会话，再 POST /api/avatars/generate。请求使用当前会话 Cookie 和同源 Origin。请求体直接使用 JPEG、PNG 或 WebP 的二进制数据，Content-Type 与实际格式匹配。接口不接受路径、URL 或 multipart。上限 5 MiB、1600 万像素，短边至少 128 px，仅支持静态图片。新版照片生成对话框允许 8 MiB、2400 万像素以内的本地图片，长边缩至最多 1600 像素用于本地推理。旧版二维裁剪弹窗已由浏览器本地的照片生成流程取代，当前前端不再调用此接口；接口与集成测试保留用于兼容。

响应为 768 × 960 的透明 PNG，使用 no-store。Flask 在内存中处理，应用不写入文件、对话或记忆库。部署在其他服务上时，需同时检查代理缓存和请求日志。未登录返回 401，非同源返回 403，超限返回 413，格式不支持返回 415，解码失败或尺寸不足返回 422。

## 本地照片模型依赖

- 照片生成使用 [MediaPipe Tasks Vision](https://www.npmjs.com/package/@mediapipe/tasks-vision) `0.10.22-rc.20250304`（npm 包 `mediapipe-tasks-vision-0.10.22-rc.20250304.tgz`，SHA-256 `22394f64b4ad92d1e97a586ea08002d73735a390b726af40beac9bb3b0cc6563`，许可证 Apache-2.0；tarball 仅在 `package.json` 标注 license，未附 LICENSE 文件）。`tools/setup_photo_fit.py` 从中只提取 `vision_bundle.mjs` 与 `wasm/vision_wasm{,_nosimd}_internal.{js,wasm}`。
- Face Landmarker：`face_landmarker.task`（float16/1，[下载地址](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task)，SHA-256 `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`），许可证 Apache-2.0。[模型卡](https://huggingface.co/litert-community/MediaPipe-FaceLandmarker)（由 [Google AI Edge 文档](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) 链接）声明监控与身份识别不在允许用途内。
- Selfie Segmenter：`selfie_segmenter.tflite`（float16/1，[下载地址](https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite)，SHA-256 `191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b`），许可证 Apache-2.0。[模型卡](https://huggingface.co/litert-community/MediaPipe-ImageSegmenter-Selfie-Square)（由 [Google AI Edge 文档](https://ai.google.dev/edge/mediapipe/solutions/vision/image_segmenter) 链接）同样限定非监控/非身份识别用途。
- 以上 7 个安装产物约 19.5 MB，由 `python tools/setup_photo_fit.py` 从公开固定 URL 下载并校验 tarball、模型与每个提取文件的 SHA-256 后写入被 `.gitignore` 忽略的 `web/avatar-preview/forge/models/`，不进入仓库；`--check` 只校验现有文件，不通过则非零退出。照片只在浏览器内处理，不上传服务器。
- 实时视觉运行时另有 `python tools/setup_vision_runtime.py`（`--check` 只校验）：从同一公开 MediaPipe tasks-vision 包与 Face Landmarker 固定 URL 安装 8 个文件到被忽略的 `vision/runtime/models/`，逐一校验 SHA-256（含由固定 CJS 生成的 classic Worker 包装文件），不执行下载的 JS、不回退 CDN；缺失时 `/ready` 报 `vision` 不可用且 UI 禁用摄像头入口。

## 本地 3D 依赖

- 使用 [HumanForge](https://github.com/abdulrehman043/humanforge) 0.9.0 的运行时和编辑器选项，Three.js 0.180.0 渲染。中文控件和会话接入见 web/avatar-preview/ 下的 sculpt.mjs、human.mjs 及 portraits.mjs。未使用自拍分析模块。发型和服装跨版型组合时可能相互穿插。
- MakeHuman / MPFB2 角色数据来源为 HumanForge 下的 assets/human，复制至 web/avatar-preview/forge/human。只分发当前渲染路径用到的 1K 皮肤贴图，不打包 2K 皮肤及法线贴图。[资产清单与许可](../web/avatar-preview/forge/LICENSE.ASSETS.md) 标注 CC0，运行时代码许可随包附带。原始 GitHub main 压缩包 SHA-256 为 1d631eca25a863a79038a0098dc7553f34e689d17ede6e6975bff90c2dfae5af。
- 站点使用本地构建产物，不需要安装 npm 依赖即可启动。重建时，将 web/avatar-preview/forge/entry.js 复制到独立的空目录，运行以下命令，移除生成文件行尾空格和制表符后，把 runtime.mjs 放回 forge 目录。更新时同步检查第三方许可和素材清单。

```sh
npm install --legacy-peer-deps --ignore-scripts humanforge@0.9.0 three@0.180.0 fflate@0.8.4 esbuild@0.25.12
npx --no-install esbuild entry.js --bundle --format=esm --minify --outfile=runtime.mjs
```

## 素材来源

- 女生沿用仓库 assets/avatar/psyche-v1。男生和小女孩使用内置 ImageGen 文生图生成原创虚构人物，PNG 透明底，1086 × 1448。两张图置于 web/avatar-preview/characters。具体提示词见下文。
- 插画使用 [DiceBear Avataaars](https://www.dicebear.com/styles/avataaars/) 的 Pablo Stanley 作品，由 [DiceBear](https://github.com/dicebear/dicebear) 9.2.4 离线生成。SVG 移除了静态眼、眉和嘴部，运行时由播放器绘制。设计与代码许可见 [AVATAAARS-LICENSE.txt](../web/avatar-preview/characters/AVATAAARS-LICENSE.txt)。

### lin.png

Production-ready single portrait asset for a digital human. True photorealistic, original fictional East Asian person. Vertical 3:4 portrait with genuinely transparent background, PNG with alpha, no backdrop, no shadow. Eye-level camera, exactly straight ahead and centered, looking into camera, level head and shoulders, upright posture. Soft friendly listening expression, eyes open, mouth fully closed in very slight reassuring smile, no teeth. Full head with hair visible and a small space above, both shoulders and complete arms within frame, framed from top of head to waist with torso continuing to bottom edge. No hands or props. Fine individual hair, soft neutral warm daylight from front, realistic skin detail, sharp on eyes and face. No text or logos, no border or circle. One 25-year-old Chinese young adult man, approachable and thoughtful, natural soft short side-parted black hair with forehead visible, no beard, no glasses. Wearing a casual muted slate blue linen overshirt over a plain ivory crew neck cotton T-shirt.

### tang.png

Production-ready single portrait asset for a digital human. True photorealistic, original fictional East Asian person. Vertical 3:4 portrait with genuinely transparent background, PNG with alpha, no backdrop, no shadow. Eye-level camera, exactly straight ahead and centered, looking into camera, level head and shoulders, upright posture. Soft friendly listening expression, eyes open, mouth fully closed in very slight reassuring smile, no teeth. Full head with hair visible and a small space above, both shoulders and complete arms within frame, framed from top of head to waist with torso continuing to bottom edge. No hands or props. Fine individual hair, soft neutral warm daylight from front, realistic skin detail, sharp on eyes and face. No text or logos, no border or circle. One fictional 9-year-old Chinese schoolgirl in a wholesome school photo, age-appropriate, small cheerful closed-lip smile, dark brown eyes, straight black hair with wispy bangs and two low braided pigtails with peach bows, wearing a long-sleeved modest pastel apricot knitted sweater with small embroidered daisies and a white Peter Pan collar, fully clothed. No makeup. Family-friendly educational character.
