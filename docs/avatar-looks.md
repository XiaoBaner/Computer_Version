# 数字人形象与镜头设置

从项目根目录安装 requirements-live.txt，使用 start-psyche.py 启动。V4 用户页入口为 /user，演示页为 /demo。从角色菜单打开「自定义数字人」，可以选择预设、生成照片角色、捏脸或恢复已保存的形象。

## 操作

- V4 三个写实预设（普绪喀、林、小棠）和照片形象共用面部网格与会话状态。眨眼先合后开，眉眼、嘴角、视线和轻微点头随倾听、准备回复、播报和打断变化。点击「预览动作」可在没有语音服务时检查。
- 三个预设各使用 468 个坐标点。preset-points.mjs 的数据由下文列明的本地 Face Landmarker 对仓库的 neutral.png、lin.png 和 tang.png 提取，依次取前 468 点，按原图宽、高、负宽缩放 x、y、z 并保留两位小数。没有用户照片或用户关键点。缺少本地 MediaPipe 运行时或 WebGL 2 时，预设回退到基础绘图动画。
- 点击「创建角色」进入独立的 HumanForge 3D 编辑器。需支持 WebGL 2 的浏览器。可选男女、19 种发型以及无发、11 种发色、13 种肤色、9 种瞳色、12 种眉形、33 套服装和 6 双鞋，也可以调整脸型、眼鼻、耳朵、嘴唇、年龄和体型。服装优先展示匹配的版型，部分服装支持换色。少数头饰会隐藏头发。切换发型时会移除遮挡头发的头饰。
- 拖动模型或用方向键左右旋转。服装和体型自动切到全身，点击「查看近景」可返回。双击回正，支持撤销最近 30 步操作。随机、重置和男女切换只修改草稿。保存后主画面显示 3D 角色并根据会话状态驱动眼睑、表情和嘴部。此浏览器的当前站点只保存一个角色的参数，下一次保存会覆盖上一个。退出编辑器不会自动保存未确认的修改。3D 资产在首次创建或恢复已保存角色时加载。
- 首次部署需运行 `python tools/setup_photo_fit.py` 安装浏览器版 MediaPipe、Face Landmarker 和 Selfie Segmenter。脚本检查 SHA-256，依赖文件留在本地忽略目录。已有文件时可用 `--cache 目录`。手动捏脸独立可用。来源、版本、哈希与许可见下文「本地照片模型依赖」。
- 设置 → 照片生成 → 选择照片并生成。使用本人或获授权的单人正面半身照，双眼睁开、嘴唇自然合拢、光线均匀。浏览器本地分割背景，生成带深度的面部网格，连接眼睑、眉毛、视线、嘴唇和下颌。角色自动进入会话，无需选性别或手动编辑。支持预览动作。真实口型开合由会话播放音量驱动，纯文字环境不自动模拟语音。
- V4 在本浏览器当前站点保存处理后的透明人像、缩略图和关键点，优先使用 IndexedDB。刷新可恢复。「移除本页数字人」只切回预设，要清除本机记录请在已保存列表点击「删除」。浏览器存储不可用时仅本页可用。旧档在恢复时从透明图重新清边，不覆盖原档。
- 识别副本长边最多 1600 像素。显示纹理从原图独立采样，预处理前限制在 400 万像素、长边 3072 像素以内。头发和耳侧按局部前景、背景颜色估算边界，抑制蓝边。若肩部被画幅截断，尝试用邻近衣料延伸轮廓。高分辨率照片在面部采样足够时启用 1629 × 2172 画布，切回预设恢复 1086 × 1448。
- 单图仅支持小角度头动。复杂发丝、与背景同色的衣服、花纹和近距离裁切仍可能出现残色或拉伸。旧档没有被缩掉的细节，需要用较清晰的原图重新生成。
- 插画形象在折叠区。眨眼、口型和视线使用浏览器绘图。若本机阻止站点存储，预设和参数仅当次使用。

## 旧版二维裁剪接口（当前前端不再调用，仅保留接口与集成测试）

同源浏览器先打开首页建立会话，再 POST /api/avatars/generate。请求使用当前会话 Cookie 和同源 Origin。请求体直接使用 JPEG、PNG 或 WebP 的二进制数据，Content-Type 与实际格式匹配。接口不接受路径、URL 或 multipart。上限 5 MiB、1600 万像素，短边至少 128 px，仅支持静态图片。新版照片生成对话框允许 8 MiB、2400 万像素以内的本地图片，长边缩至最多 1600 像素用于本地推理。旧版二维裁剪弹窗已由浏览器本地的照片生成流程取代，当前前端不再调用此接口；接口与集成测试保留用于兼容。

响应为 768 × 960 的透明 PNG，使用 no-store。Flask 在内存中处理，应用不写入文件、对话或记忆库。部署在其他服务上时，需同时检查代理缓存和请求日志。未登录返回 401，非同源返回 403，超限返回 413，格式不支持返回 415，解码失败或尺寸不足返回 422。

## 本地照片模型依赖

- 照片生成使用 [MediaPipe Tasks Vision](https://www.npmjs.com/package/@mediapipe/tasks-vision) `0.10.22-rc.20250304`（npm 包 `mediapipe-tasks-vision-0.10.22-rc.20250304.tgz`，SHA-256 `22394f64b4ad92d1e97a586ea08002d73735a390b726af40beac9bb3b0cc6563`，许可证 Apache-2.0；tarball 仅在 `package.json` 标注 license，未附 LICENSE 文件）。`tools/setup_photo_fit.py` 从中只提取 `vision_bundle.mjs` 与 `wasm/vision_wasm{,_nosimd}_internal.{js,wasm}`。
- Face Landmarker：`face_landmarker.task`（float16/1，[下载地址](https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task)，SHA-256 `64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff`），许可证 Apache-2.0。[模型卡](https://huggingface.co/litert-community/MediaPipe-FaceLandmarker)（由 [Google AI Edge 文档](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) 链接）声明监控与身份识别不在允许用途内。
- Selfie Segmenter：`selfie_segmenter.tflite`（float16/1，[下载地址](https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/1/selfie_segmenter.tflite)，SHA-256 `191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b`），许可证 Apache-2.0。[模型卡](https://huggingface.co/litert-community/MediaPipe-ImageSegmenter-Selfie-Square)（由 [Google AI Edge 文档](https://ai.google.dev/edge/mediapipe/solutions/vision/image_segmenter) 链接）同样限定非监控/非身份识别用途。
- 以上文件约 19.5 MB，由 `python tools/setup_photo_fit.py` 下载并校验 SHA-256 后写入被 `.gitignore` 忽略的 `web/avatar-preview/forge/models/`，不进入仓库；照片只在浏览器内处理，不上传服务器。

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
