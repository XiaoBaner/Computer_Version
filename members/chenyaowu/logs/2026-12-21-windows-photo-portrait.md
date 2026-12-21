# 照片边缘、清晰度及写实数字人表情验收

## 1. 环境

| 项目 | 值 |
| --- | --- |
| 成员、日期 | 陈尧武，2026-12-21 |
| 系统、CPU、内存 | Windows 11 10.0.26300，Ryzen 9 6900HX，可用总量约 15 GiB |
| 浏览器、图形 | Edge 159 临时配置，SwiftShader 软件渲染 |
| Python、Node | 3.11.9、24.16.0 |
| 分支、基线 | feat/portrait-matte-hd，06b43bd5bdb1469a6f67ac2e1b403ab2069d577b 加本次修改 |

## 2. 安装

主线压缩包解到独立目录，复用已有的隔离 Python 环境。未计安装耗时，未重装全套依赖。以下命令均从项目根目录执行。

```powershell
python tools/setup_photo_fit.py --cache ../.avatar-tools
python -m pip check
```

使用已下载的 MediaPipe 依赖缓存，哈希校验和依赖一致性检查通过。首次部署按项目说明安装依赖，运行 `python tools/setup_photo_fit.py` 即可联网下载。

## 3. 启动

```powershell
python -X utf8 start-psyche.py --offline --no-open --port 8497
```

服务启动成功。临时 Edge 打开 http://127.0.0.1:8497/user 进入 V4 页面，使用内存数据库，不启用外部对话服务。

## 4. 真实操作

| 操作 | 预期及结果 |
| --- | --- |
| 选择照片 | 用仓库内虚构人物 lin.png 生成蓝底、肩部裁切的 1550 × 2100 JPEG，经文件控件生成并保存。预处理后透明图 2308 × 2100，包含延展区域，画布 1629 × 2172 |
| 检查边缘 | 在浅色及深色底检查头发、耳侧和双肩。该测试图未见之前的连续亮蓝轮廓，肩部外缘变圆 |
| 刷新恢复 | 在临时浏览器中将测试记录的版本标记改为旧格式，再刷新。恢复为 photo，画布宽 1629。此项检查旧格式路径，未用用户档案 |
| 切换角色 | 按女生、男生、小女孩、照片的顺序切换，检查画布尺寸及面部采样点透明度，四次均正常 |

## 5. 测试与契约

- `python tools/replay_contract.py` 六组通过。
- `python -m pytest -q -rs` 1491 通过，6 跳过（缺少可选 torch、numpy）。
- `node --test --test-concurrency=2` 指定 tests 和 vision 下全部 *.test.mjs，457 通过。
- `node vision/tools/build_worker.mjs --check` 与源文件一致。

## 6. 日志与证据

本机测试输出 py67.log、node67.log、edge67.log 摘录如下。省略绝对路径、临时会话、控制台第三方库日志。截图仅本地审阅，未提交照片、模型或浏览器档案。

```text
1491 passed, 6 skipped in 62.23s (0:01:02)
ℹ pass 457
ℹ fail 0
After refresh photo []
switch [
  [ 'psyche', 1086, 1448, true ],
  [ 'lin', 1086, 1448, true ],
  [ 'tang', 1086, 1448, true ],
  [ 'photo', 1629, 2172, true ]
]
```

## 7. 已知问题

极短裁切、复杂衣料和与背景同色的头发可能有拉伸或残边。旧档缺少原始像素，高清重建需要原图。未测真实语音、实体手机帧率和全新机器联网安装。

## 8. 结论

- [x] 独立副本启动，照片生成、旧格式恢复和切换通过。
- [x] 日志已脱敏，未提交密钥、个人照片、数据集、模型权重、运行目录或虚拟环境。
- [ ] 全新机器与真实语音环境待验收。
