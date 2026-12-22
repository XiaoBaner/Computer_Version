# Places365 本地预览

- [CSAILVision Places365](https://github.com/CSAILVision/places365) 的 [ResNet18 权重](http://places2.csail.mit.edu/models_places365/resnet18_places365.pth.tar)，使用 torch.load(weights_only=True) 加载，严格匹配参数并导出 ONNX opset 17。原始 SHA-256 为 2f4759217d470da2b803f8f66cd4488a066406b555a5fb95ee9a4663f9f05588，转换后为 dd6f890711d42c5c60fc9737277d6c6c325a605ee030980cf8de910b15837c94。摘要用于记录本次文件版本。
- [室内外映射](https://github.com/CSAILVision/places365/blob/master/IO_places365.txt)。本地预览采用全部类别的 softmax 室内概率之和，≥0.65 判室内，≤0.35 判室外，其他情况回退。该阈值是本项目的启发式选择，未在独立测试集上校准。
- [ONNX Runtime Web 1.22.0](https://www.npmjs.com/package/onnxruntime-web/v/1.22.0)，Microsoft，MIT License。使用单线程 WebAssembly。固定 SHA-256：`ort.wasm.min.mjs` `6ef726f355b791129f7ddf3f62e7877a16b9b777abe87004b8ab306e6b9cf265`，`ort-wasm-simd-threaded.wasm` `71aef04959c5c1b6de461b6538e2058e306610034a85aad2742d0c7fd4533fe4`；`labels.json` 为仓库文件，SHA-256 `8bf347117af8546f1dfec1b2c4de02d122f110e21a2599e0576c4adf26bee45d`。
- 取景画面只在浏览器内推理，模型不分析用户心理。背景照片单独标注来源。此目录仅用于本地预览。

## 新环境接入

仓库不分发模型权重和 ONNX Runtime 二进制。使用已有本地部署时，将原部署 web/avatar-preview/places365/ 内的以下四个文件复制到本目录。新环境请向模型维护者获取上述版本的转换产物，校验 SHA-256，并从 onnxruntime-web@1.22.0 的 dist 目录提取下列三个运行时文件。

- places365.onnx
- ort.wasm.min.mjs
- ort-wasm-simd-threaded.mjs
- ort-wasm-simd-threaded.wasm

刷新页面后主动选择取景并允许摄像头。加载失败、未授权或判断不明确时，页面回退到城市和时段配景。自动化测试不代表真机识别验收通过。
