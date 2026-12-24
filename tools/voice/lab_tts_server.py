"""普绪喀 · 实验室 TTS 服务（IndexTTS-2.5）。

单进程常驻 IndexTTS2 实例（基础模型 + 小卡 LoRA 合并模型），HTTP 流式返回裸
PCM（s16le / 22050 Hz 单声道），接口按项目现有的 provider 约定设计：
一句话进，音频块陆续出。

2026-12-02 用户定稿（试听后）：
  * 小红 B、小优 13 → 零样本（基础模型）；
  * 小卡 01 → LoRA 微调版（``lora/serve2/01_lr5e6_e1``），并固定
    ``duration_factor`` ×1.2 补回 LoRA  rollout 偏短的时长；
  * 三音色都带感情向量（客户端保证每个语调都有 emo/alpha）。

    POST /tts  {"text": "...", "voice": "B", "emo": "calm", "alpha": 0.4,
                "duration_factor": 1.0, "max_tokens": 120}
      → 200 application/octet-stream，响应头 X-Sample-Rate / X-Codec /
        X-Task-ID
    POST /tts/{task_id}/cancel → {"ok": true, "cancelled": true|false}
      排队中与在途任务都可取消；未知或已完成的任务返回 cancelled=false
    POST /tts 里的 emo 也可直接给 vector：[happy, angry, sad, afraid,
                disgusted, melancholic, surprised, calm]
    GET  /health → {"ok": true, "loaded": true, "voices": {...},
                    "queue": {"depth", "active", "worker_alive"}}

2026-12-16：并入实验室 8440 线上运行的队列/取消实现（线上文件
``lab_tts_server_queue.py``，sha256 22a9ddf0…）。合成都交给一个常驻 worker
串行执行，客户端断线或取消时任务会终结并释放队列。线上队列文件用的是
B_cat3/13_cat3 参考音，与 2026-12-02 定稿的 B_cat4/13_cat2 不一致。2026-12-17
语音线确认：重新部署以定稿参考音为准；本文件即定稿版本，线上尚未重启。

鉴权：设置了环境变量 PSYCHE_TTS_TOKEN 时，要求请求头
``Authorization: Bearer <token>``；没设置则不鉴权（内网联调用）。

启动（在 index-tts 仓库目录下）::

    PSYCHE_TTS_TOKEN=... .venv/bin/python lab_tts_server.py --port 8430

``--warmup`` 会先合成一句话，把 35 s 的加载与 70 s 的 torch.compile 预热做完再开端口。
"""

from __future__ import annotations

import argparse
import asyncio
import os
import queue
import re
import threading
import time
import uuid
from dataclasses import dataclass, field

import torch
from fastapi import FastAPI, Header, HTTPException, Request
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

BASE = os.environ.get("PSYCHE_TTS_BASE", "/mnt/data1/home/wh/psyche")
CKPT = os.environ.get("PSYCHE_TTS_CKPT", os.path.join(BASE, "index-tts/checkpoints"))
REFS = os.environ.get("PSYCHE_TTS_REFS", os.path.join(BASE, "refs/refix"))
# 真人/成品情绪参考音放这里；请求只传文件名，服务端只认这个目录下的 wav。
EMO_REFS = os.environ.get("PSYCHE_TTS_EMO_REFS", os.path.join(BASE, "refs/emo"))

SAMPLE_RATE = 22050
EMO_NAMES = ["happy", "angry", "sad", "afraid", "disgusted", "melancholic", "surprised", "calm"]

# 三个音色都以用户提供的音色包为蓝本。小红原先用 3 秒的 B_kit03，长句会
# 吞字/语调不像人；2026-12-02 试听后改用同音色包约 16 秒的 B_cat4，长句
# 的“慢慢来”和整体语调都稳定下来。backend 指向 MODEL_DIRS；duration_factor
# 是该音色的固定时长补偿。
VOICES = {
    "B": {"name": "小红", "ref": os.path.join(REFS, "B_cat4.wav"),
          "backend": "base", "duration_factor": 1.0},
    "01": {"name": "小卡", "ref": os.path.join(REFS, "01_cat2.wav"),
           "backend": "lora01", "duration_factor": 1.2},
    "13": {"name": "小优", "ref": os.path.join(REFS, "13_cat2.wav"),
           "backend": "base", "duration_factor": 1.0},
}

MODEL_DIRS = {
    "base": CKPT,
    # 小卡 LoRA e1（r16）合并后的完整模型；零适配器对照已验证与基础模型一致。
    "lora01": os.path.join(BASE, "lora/serve2/01_lr5e6_e1"),
}

TOKEN = os.environ.get("PSYCHE_TTS_TOKEN", "").strip()

app = FastAPI(title="psyche-lab-tts")
models: dict[str, object] = {}   # backend → IndexTTS2
# 所有合成都交给一个常驻 worker，队列里排；worker 是唯一接触模型的人。
# 不能像旧版那样把 threading.Lock 跨 yield 持有：客户端断线后生成器若没有
# 被及时关闭，锁会永远留在“已 yield、未 resume”的生成器里，后续请求全部
# 拿到 200 响应头却没有音频。队列 + 取消事件不会出现这种泄漏。
class TaskQueue(queue.Queue):
    """FIFO task queue with immediate removal of a still-queued task.

    Cancelling a queued request must release its queue slot at once instead of
    waiting for the single model worker to dequeue and skip it later.
    """

    def remove(self, task_id: str):
        with self.mutex:
            for task in self.queue:
                if task is not None and getattr(task, "task_id", None) == task_id:
                    self.queue.remove(task)
                    if self.unfinished_tasks:
                        self.unfinished_tasks -= 1
                    self.not_full.notify()
                    return task
            return None


TASKS: "TaskQueue" = TaskQueue(maxsize=32)
ACTIVE: dict[str, object] = {"task_id": None, "request_id": None, "started": 0.0}
PENDING: dict[str, "Task"] = {}
WORKER: dict[str, object] = {"alive": False}
_STATE = threading.Lock()


class Req(BaseModel):
    text: str = Field(min_length=1, max_length=600)
    voice: str = "B"
    emo: str | None = None
    vector: list[float] | None = None
    alpha: float = 1.0
    # 情绪参考音（EMO_REFS 下的文件名）。给了它就走 emo_audio_prompt，
    # 忽略 emo/vector——IndexTTS 内部也规定两者不能同时用。
    emo_audio: str | None = None
    duration_factor: float = 1.0
    # 是否再乘音色自己的固定时长补偿（小卡 ×1.2）。试听候选是在不乘补偿的
    # 条件下选出来的，客户端对那一条显式关掉，保证成品和试听一致。
    compensate: bool = True
    max_tokens: int = 120
    # 段间静音（毫秒）。IndexTTS 默认 200；段被切得越碎，200ms 越像
    # “一个词一个词”地念。客户端可按句子长度传更小的值。
    interval_silence: int = 200
    # 叠字（慢慢/好好/看看）在采样解码下偶尔会被合成成一个字；stable=True
    # 改用确定性 beam search。不传时按文本里是否有中文叠字自动判断。
    stable: bool | None = None
    do_sample: bool | None = None
    num_beams: int | None = None
    repetition_penalty: float | None = None


@dataclass
class Task:
    task_id: str
    request_id: str
    req: Req
    voice: str
    profile: dict
    vec: list[float] | None
    alpha: float
    factor: float
    gen_kwargs: dict
    emo_audio: str | None = None
    out: "queue.Queue[tuple[str, bytes | str | None]]" = field(
        default_factory=lambda: queue.Queue(maxsize=128))
    cancel: threading.Event = field(default_factory=threading.Event)
    created_at: float = field(default_factory=time.monotonic)
    started_at: float = 0.0
    first_audio_at: float = 0.0


def _emit(task: Task, item: tuple[str, bytes | str | None]) -> bool:
    """Backpressure with cancellation: a slow/closed client must not grow memory."""
    while not task.cancel.is_set():
        try:
            task.out.put(item, timeout=0.2)
            return True
        except queue.Full:
            continue
    return False

FINISH_TIMEOUT_S = 5.0

def _finish(task: Task) -> None:
    """终态不受取消影响：等待者必须能退出，哪怕输出队列已满。

    正常完成或慢客户端时消费端仍在读，先等它腾出位置，不丢音频块；若客户端
    既不读也不取消，等待有上限，超时后挤掉旧音频，避免占住唯一 worker。
    """
    deadline = time.monotonic() + FINISH_TIMEOUT_S
    while True:
        try:
            task.out.put_nowait(("end", None))
            return
        except queue.Full:
            pass
        if task.cancel.is_set() or time.monotonic() >= deadline:
            try:
                # 已取消或消费者长时间不读：旧音频不再有价值，为终态腾位。
                task.out.get_nowait()
            except queue.Empty:
                pass
            continue
        time.sleep(0.02)


def _worker() -> None:
    """One model owner. No lock is held across a yield, so a dropped client cannot
    leave the service permanently locked."""
    WORKER["alive"] = True
    while True:
        task = TASKS.get()
        if task is None:
            WORKER["alive"] = False
            return
        if task.cancel.is_set():
            # 排队中被取消也要给等待者终态，否则 HTTP 响应会一直轮询 task.out；
            # _emit 在 cancel 已置位时会直接返回 False，不能用于这里。
            _finish(task)
            with _STATE:
                PENDING.pop(task.task_id, None)
            continue
        task.started_at = time.monotonic()
        with _STATE:
            ACTIVE.update(task_id=task.task_id, request_id=task.request_id,
                          started=task.started_at)
        try:
            model = models.get(task.profile["backend"])
            if model is None:
                _emit(task, ("error", "模型未加载"))
                continue
            it = model.infer(task.profile["ref"], task.req.text, None, "ZH",
                             emo_vector=task.vec, emo_alpha=task.alpha,
                             emo_audio_prompt=task.emo_audio,
                             duration_factor=task.factor,
                             max_text_tokens_per_segment=task.req.max_tokens,
                             interval_silence=task.req.interval_silence,
                             stream_return=True, **task.gen_kwargs)
            try:
                for wav in it:
                    if task.cancel.is_set():
                        break
                    data = _pcm(wav.detach().cpu())
                    if not data:
                        continue
                    if not task.first_audio_at:
                        task.first_audio_at = time.monotonic()
                        print(f"task {task.task_id} first_audio_ms="
                              f"{round((task.first_audio_at-task.started_at)*1000)} "
                              f"request_id={task.request_id}", flush=True)
                    if not _emit(task, ("data", data)):
                        break
            finally:
                close = getattr(it, "close", None)
                if close:
                    try:
                        close()
                    except Exception:
                        pass
        except Exception as exc:  # model error must reach the waiting client
            _emit(task, ("error", f"{type(exc).__name__}: {exc}"))
        finally:
            _finish(task)
            with _STATE:
                ACTIVE.update(task_id=None, request_id=None, started=0.0)
            queued_ms = round((task.started_at - task.created_at) * 1000)
            first_ms = (round((task.first_audio_at - task.started_at) * 1000)
                        if task.first_audio_at else -1)
            print(f"task {task.task_id} done queued_ms={queued_ms} "
                  f"first_audio_ms={first_ms} total_ms="
                  f"{round((time.monotonic()-task.started_at)*1000)} "
                  f"cancelled={task.cancel.is_set()}", flush=True)
            with _STATE:
                PENDING.pop(task.task_id, None)


def _response(task: Task, request: Request):
    async def body():
        # 不能用阻塞的 out.get()：客户端一断开，生成器仍等下一块音频，
        # finally 要等整句合成完才执行，队列就被这一句占住（实测下一句
        # 等了 11 s）。改成异步轮询，每 50 ms 查一次连接是否还在。
        try:
            while True:
                if await request.is_disconnected():
                    task.cancel.set()
                    return
                try:
                    kind, payload = task.out.get_nowait()
                except queue.Empty:
                    await asyncio.sleep(0.05)
                    continue
                if kind == "end":
                    return
                if kind == "error":
                    raise RuntimeError(str(payload))
                yield payload
        finally:
            # 客户端断开/主动取消时通知 worker；队列里的任务会直接跳过。
            task.cancel.set()

    return StreamingResponse(body(), media_type="application/octet-stream",
                             headers={"X-Sample-Rate": str(SAMPLE_RATE),
                                      "X-Codec": "pcm_s16le",
                                      "X-Task-ID": task.task_id,
                                      "X-Request-ID": task.request_id,
                                      "X-Decode": ("stable" if not task.gen_kwargs["do_sample"]
                                                   else "sampling"),
                                      "X-Emotion-Ref": (os.path.basename(task.emo_audio)
                                                        if task.emo_audio else ""),
                                      "Cache-Control": "no-store"})


def _check_auth(authorization: str | None) -> None:
    if not TOKEN:
        return
    if authorization != f"Bearer {TOKEN}":
        raise HTTPException(status_code=401, detail="bad token")


def _vector(req: Req) -> list[float] | None:
    if req.vector is not None:
        if len(req.vector) != 8:
            raise HTTPException(status_code=400, detail="vector 必须是 8 个数")
        return [float(x) for x in req.vector]
    if req.emo in (None, "", "none"):
        return None
    if req.emo not in EMO_NAMES:
        raise HTTPException(status_code=400, detail=f"未知情绪 {req.emo}")
    v = [0.0] * 8
    # 命名情绪统一按 0.6 权重缩放：试听选中的 calm 0.24 就是 0.6 × alpha 0.4。
    # 直接把一维写成 1.0 会让同样的 alpha 明显更重。
    v[EMO_NAMES.index(req.emo)] = 0.6
    return v


# 只有实测会掉字的叠词才切 beam search。旧规则匹配任何“AA”式叠字，
# 于是“谢谢/刚刚/常常”都会把整句从采样切到确定性解码，语调变平——
# 这是用户听到“机器人”的一个来源。普通句子保持采样。
STABLE_CUES = ("慢慢", "好好", "看看")


def _generation(req: Req, voice: str, backend: str) -> dict:
    """叠字走确定性解码；普通句子保持原来的采样解码。

    实测（2026-12-02，用户听感 + Whisper large-v3 复核）：长句里的“慢慢来”
    在采样解码下偶发只剩一个“慢”。小红 B 用 beam=3 仍会丢，beam=2 才稳定
    保留两个“慢”；小卡 LoRA 用 beam=3 会把“刚才”读成“当餐/汤菜”，beam=2
    也正确；小优 13 用 beam=3 稳定。普通句子仍用采样，避免整体变平。
    """
    stable = (req.stable if req.stable is not None
              else any(cue in req.text for cue in STABLE_CUES))
    if req.num_beams is not None:
        beams = req.num_beams
    elif stable:
        beams = 2 if voice in ("B", "01") else 3
    else:
        beams = 3
    return {
        "do_sample": req.do_sample if req.do_sample is not None else not stable,
        "num_beams": beams,
        "repetition_penalty": (req.repetition_penalty
                               if req.repetition_penalty is not None else 10.0),
    }


def _pcm(tensor: torch.Tensor) -> bytes:
    return tensor.reshape(-1).clamp(-32767, 32767).to(torch.int16).numpy().tobytes()


@app.get("/health")
def health():
    with _STATE:
        active = dict(ACTIVE)
    return {"ok": True, "loaded": all(k in models for k in MODEL_DIRS),
            "sample_rate": SAMPLE_RATE,
            "voices": {k: {"name": v["name"], "backend": v["backend"],
                           "ref": os.path.basename(v["ref"]),
                           "duration_factor": v["duration_factor"]}
                       for k, v in VOICES.items()},
            "models": sorted(models),
            "queue": {"depth": TASKS.qsize(), "active": active,
                      "worker_alive": bool(WORKER["alive"])}}


@app.post("/tts/{task_id}/cancel")
def cancel(task_id: str, authorization: str | None = Header(default=None)):
    _check_auth(authorization)
    with _STATE:
        task = PENDING.get(task_id)
    if task is None:
        return {"ok": True, "cancelled": False, "reason": "unknown_or_finished"}
    task.cancel.set()
    # Queued task: remove the queue key now, wake its HTTP waiter, and free the
    # single queue slot before the worker finishes the current task.
    queued = TASKS.remove(task_id) if hasattr(TASKS, "remove") else None
    if queued is not None:
        with _STATE:
            PENDING.pop(task_id, None)
        _finish(queued)
        return {"ok": True, "cancelled": True, "task_id": task_id, "queued": True}
    return {"ok": True, "cancelled": True, "task_id": task_id}


@app.post("/tts")
async def tts(req: Req, request: Request,
              authorization: str | None = Header(default=None),
              request_id: str | None = Header(default=None, alias="X-Request-ID")):
    _check_auth(authorization)
    if req.voice not in VOICES:
        raise HTTPException(status_code=400, detail=f"未知音色 {req.voice}")
    profile = VOICES[req.voice]
    if models.get(profile["backend"]) is None:
        raise HTTPException(status_code=503, detail="模型未加载")
    emo_audio = None
    if req.emo_audio:
        name = req.emo_audio
        if name != os.path.basename(name) or not name.endswith(".wav"):
            raise HTTPException(status_code=400,
                                detail="emo_audio 只接受 EMO_REFS 下的 wav 文件名")
        path = os.path.join(EMO_REFS, name)
        if not os.path.isfile(path):
            raise HTTPException(status_code=400, detail=f"未知情绪参考 {name}")
        emo_audio = path
    # emo_audio_prompt 与 emo_vector 不能同时用；有参考音时以参考音为准。
    vec = None if emo_audio else _vector(req)
    alpha = 1.0 if emo_audio else (max(0.0, min(1.0, req.alpha)) if vec else 1.0)
    # 客户端按语速给 1/rate；再乘音色自己的固定补偿（小卡 1.2）。
    voice_comp = profile["duration_factor"] if req.compensate else 1.0
    factor = max(0.5, min(2.0, req.duration_factor * voice_comp))
    task = Task(task_id=uuid.uuid4().hex, request_id=request_id or "",
                req=req, voice=req.voice, profile=profile, vec=vec, alpha=alpha,
                factor=factor, emo_audio=emo_audio,
                gen_kwargs=_generation(req, req.voice, profile["backend"]))
    # 先登记再入队：极快的任务可能在被取消或完成时还查不到 PENDING。
    with _STATE:
        PENDING[task.task_id] = task
    try:
        TASKS.put_nowait(task)
    except queue.Full:
        with _STATE:
            PENDING.pop(task.task_id, None)
        raise HTTPException(status_code=429, detail="TTS 队列已满，请稍后重试")
    print(f"task {task.task_id} queued request_id={task.request_id or '-'} "
              f"voice={task.voice} chars={len(req.text)}", flush=True)
    return _response(task, request)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8430)
    ap.add_argument("--compile", action="store_true", help="s2mel torch.compile（首次多 70 s）")
    ap.add_argument("--warmup", action="store_true")
    args = ap.parse_args()

    from indextts.infer_v2_5 import IndexTTS2

    # 基础模型服务 B/13；小卡用 LoRA 合并模型。两个实例都常驻，避免每句切模型。
    for backend, model_dir in MODEL_DIRS.items():
        if not os.path.isdir(model_dir):
            print(f"[warn] 缺少模型目录 {backend}: {model_dir}", flush=True)
            continue
        t0 = time.perf_counter()
        models[backend] = IndexTTS2(cfg_path=os.path.join(CKPT, "config.yaml"),
                                    model_dir=model_dir, use_bf16=True,
                                    use_qwen_emo=False,
                                    use_torch_compile=args.compile)
        print(f"model {backend} loaded from {model_dir} in "
              f"{time.perf_counter() - t0:.1f}s", flush=True)

    if args.warmup:
        # 每个后端用自己的参考音各预热一句，顺带验证参考音路径可读。
        # worker 尚未启动，这里独占模型是安全的。
        for backend, model in models.items():
            voice = next(v for v in VOICES.values() if v["backend"] == backend)
            t0 = time.perf_counter()
            for _ in model.infer(voice["ref"], "你好呀。", None, "ZH",
                                 stream_return=True):
                pass
            print(f"warmup {backend} in {time.perf_counter() - t0:.1f}s", flush=True)

    threading.Thread(target=_worker, name="tts-worker", daemon=True).start()
    WORKER["alive"] = True
    print("tts worker started; one model owner, queue max 32", flush=True)

    import uvicorn
    uvicorn.run(app, host=args.host, port=args.port, log_level="info")


if __name__ == "__main__":
    main()
