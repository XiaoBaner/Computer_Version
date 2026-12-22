# 音色部署与试听配置（小奥 / 小林 / 小红 / 小卡 / 小优）

> 适用范围：PR67 之后的前端与 `/api/voices/<voice_id>/preview` 试听接口。
> 原则：**界面只列出后端 `bootstrap.voices` 里真实存在的音色**，没有配置的
> 音色不会显示为可选，也不会用其它音色冒充；试听接口失败时返回服务状态，
> 不会伪造“播放成功”。

## 1. 当前分支的真实状态

- `voice/lab.py` 的 `VOICES = {"B": "小红", "01": "小卡", "13": "小优", "ao": "小奥", "lin": "小林"}`：
  前三个女声音色走实验室 IndexTTS-2.5（B/13 零样本，01 LoRA），`ao`/`lin` 为男声零样本，
  由实验室 relay 服务端按 voice id 切换。`voice/tts.py` 的云端 `VOICES` 仍只登记
  B/01/13 三个已复刻音色；需要云端男声时在 `voices.json` 与 `VOICES` 同时补齐。
- 2026-12-21 在本机 8422 实测 `POST /api/voices/<id>/preview`：B、01、13、ao、lin
  五个音色全部返回 `200 audio/wav`（单次 4.0–6.4 s，含完整短句合成；原始记录见
  `docs/evidence/tts-preview-voices-20261221.json`）。这验证的是试听接口与对应音色
  服务端可用，不代表 30 分钟稳定性或听感验收。
- 可用性自检（不打印任何密钥）：
  `python -X utf8 -c "from app.media import Media; import logging; print(Media.from_environment(logging.getLogger()).voices)"`
  或启动 Flask 后查看 `GET /api/session/bootstrap` 的 `voices` 字段。
  若更换到不包含 `ao`/`lin` 的实验室服务端，必须同步从 `voice/lab.py:VOICES` 移除，
  避免 bootstrap 声明超出服务端真实能力的音色。

## 2. 选项 A：云端 CosyVoice（DashScope）

1. 准备控制台导出的凭据，只放在环境变量或本机未入库的 CSV：
   - `DASHSCOPE_API_KEY`、`DASHSCOPE_API_HOST`
   - `PSYCHE_TTS_BACKEND=cloud`（或 `auto`，实验室不可达时回退）
   - `PSYCHE_TTS_VOICE` 可指定默认音色对应的复刻 id
2. 复刻音色清单文件位于 `~/.cache/voice-cloud/voices.json`（`voice/tts.py:STATE`）。
   为每个音色登记其复刻 id，例如：
   ```json
   {"p35B": {"voice": "<小红复刻id>"}, "p351": {"voice": "<小卡复刻id>"},
    "v35p13": {"voice": "<小优复刻id>"},
    "ao": {"voice": "<小奥复刻id>"}, "lin": {"voice": "<小林复刻id>"}}
   ```
3. 在 `voice/tts.py` 的 `VOICES` 表中登记展示名与 json 键（若要新增小奥/小林）：
   `"ao": ("小奥", "ao"), "lin": ("小林", "lin")`。`tts.voices()` 只会返回
   `voices.json` 中能找到的音色；缺少任一项时该音色自动不显示。
4. 重启 Flask 进程。`media.cloud_voice(id)` 会把界面音色 id 映射到 `voices.json`
   里的复刻 id；未映射的音色不会出现在清单中。

## 3. 选项 B：实验室 IndexTTS-2.5（2×5090）

1. 在服务器端部署包含目标音色的 IndexTTS 服务：`B`/`01`/`13` 对应小红/小卡/小优；
   若需要小奥/小林，服务端 `VOICES` 必须同时登记 `ao`、`lin` 及其参考音/LoRA，
   并让 `GET /health` 返回相应 `loaded=true` 与音色清单。
2. 本机建立 SSH 隧道（服务端 8430 只对 SSH 开放）：
   `python tools/lab_tts_tunnel.py`（默认转发到 `127.0.0.1:8430`）。
3. 设置环境变量后重启 Flask：
   - `PSYCHE_TTS_BACKEND=lab`
   - `PSYCHE_TTS_URL=http://127.0.0.1:8430`（默认值）
   - 服务端设置了令牌时再配 `PSYCHE_TTS_TOKEN`
4. 本分支 `voice/lab.py:VOICES` 已登记 `B`/`01`/`13`/`ao`/`lin`；部署到新环境前
   先确认服务端 `/health` 与试听接口确实支持 `ao`/`lin`，并复测
   `/api/session/bootstrap` 与 `POST /api/voices/<id>/preview`。服务端未提供某音色时，
   应从 `VOICES` 移除并重启 Flask，不得让界面显示实际不可用的音色。

## 4. 试听接口

- `POST /api/voices/<voice_id>/preview`（同源、需登录会话）
  - 只接受 `bootstrap.voices` 中存在的 id；未知 id 返回 404 `VOICE_NOT_FOUND`。
  - 后端未配置 TTS（`media.synthesize is None`）返回 503 `TTS_UNAVAILABLE`，
    `message = "当前语音服务暂不可用。"`。
  - 真实调用 `media.synthesize(示例短句, "neutral", ..., voice=media.cloud_voice(id))`，
    成功时返回 `audio/wav`（PCM 16-bit 单声道），失败/格式异常返回 503，不缓存
    失败结果，不伪造成功。
- 前端「声音」弹层为每个真实可用音色显示「试听」按钮；失败时显示服务端返回的
  错误信息，演示/未连接后端时按钮禁用并提示不会伪造播放。

## 5. 验证清单（每次变更音色后）

```powershell
python -X utf8 -m pytest -q tests/integration/test_voice_preview.py
python -X utf8 -m pytest -q tests/conversation tests/integration
```
真实服务联调时另按 `docs/lab-tts-final-guide.md` 检查 `/health`、首包时延和
真实试听；不要在日志、截图或仓库中写入密钥、令牌或凭据 CSV。
