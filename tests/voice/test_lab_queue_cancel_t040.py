"""B006 T040: one model worker, cancel a queued task, the next task runs after A.

The lab TTS HTTP handlers and worker loop are the real product code; the model
is an instrumented double so we can observe exactly which task enters ``infer``
and how many run concurrently.  No audio device or torch model is needed.
"""
import asyncio
import queue
import threading
import time

import pytest

pytest.importorskip("torch", reason="服务端导入需要 torch")
pytest.importorskip("fastapi", reason="服务端导入需要 fastapi")

from tools.voice import lab_tts_server as server


class FakeRequest:
    async def is_disconnected(self):
        return False


class FakeWav:
    def __init__(self, data):
        self.data = data

    def detach(self):
        return self

    def cpu(self):
        return self


class FakeModel:
    def __init__(self):
        self.lock = threading.Lock()
        self.records = []
        self.active = 0
        self.max_active = 0
        self.a_entered = threading.Event()
        self.release_a = threading.Event()

    def infer(self, ref, text, *args, **kwargs):
        with self.lock:
            self.active += 1
            self.max_active = max(self.max_active, self.active)
            self.records.append(("enter", text, time.monotonic()))
        try:
            if text == "A":
                self.a_entered.set()
                assert self.release_a.wait(8), "A gate timed out"
            yield FakeWav(b"\x02\x00" * 16)
        finally:
            with self.lock:
                self.active -= 1
                self.records.append(("exit", text, time.monotonic()))


class QueueState:
    def __init__(self, model):
        self.model = model
        self.tasks = (server.TaskQueue(32) if hasattr(server, "TaskQueue")
                      else queue.Queue(maxsize=32))
        self.pending = {}
        self.active = {"task_id": None, "request_id": None, "started": 0.0}
        self.worker = {"alive": False}
        self.thread = None


@pytest.fixture
def env(monkeypatch):
    model = FakeModel()
    state = QueueState(model)
    monkeypatch.setattr(server, "TASKS", state.tasks)
    monkeypatch.setattr(server, "PENDING", state.pending)
    monkeypatch.setattr(server, "ACTIVE", state.active)
    monkeypatch.setattr(server, "WORKER", state.worker)
    monkeypatch.setattr(server, "models", {"base": model})
    monkeypatch.setattr(server, "_pcm", lambda wav: wav)
    monkeypatch.setattr(server, "FINISH_TIMEOUT_S", 0.3)
    state.thread = threading.Thread(target=server._worker, name="t040-worker", daemon=True)
    state.thread.start()
    assert wait_until(lambda: state.worker["alive"] is True, 2)
    try:
        yield state
    finally:
        model.release_a.set()
        try:
            state.tasks.put_nowait(None)
        except Exception:
            pass
        state.thread.join(timeout=3)


def wait_until(predicate, timeout=5.0, interval=0.005):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if predicate():
            return True
        time.sleep(interval)
    return bool(predicate())


def _open_task(text):
    req = server.Req(text=text, voice="B")
    response = asyncio.run(server.tts(req, FakeRequest(), authorization=None, request_id=""))
    task_id = response.headers["x-task-id"]
    chunks = []

    def consume():
        async def run():
            async for chunk in response.body_iterator:
                chunks.append(chunk)
        asyncio.run(run())
        return chunks

    thread = threading.Thread(target=consume, name=f"t040-{text}", daemon=True)
    thread.start()
    return task_id, thread, chunks


@pytest.mark.parametrize("run", range(30))
def test_t040_cancel_queued_b_runs_c_after_a(run, env):
    # A is executing and blocked inside infer; only one worker slot exists.
    task_a, thread_a, chunks_a = _open_task("A")
    assert env.model.a_entered.wait(5), f"run {run}: A never entered infer"
    assert env.active["task_id"] == task_a
    assert list(env.pending) == [task_a]
    assert env.tasks.qsize() == 0

    # B waits in the queue behind A.
    task_b, thread_b, chunks_b = _open_task("B")
    assert wait_until(lambda: task_b in env.pending and env.tasks.qsize() == 1, 2), \
        f"run {run}: B not queued"
    assert env.active["task_id"] == task_a

    # Cancel queued B: the queue key disappears immediately, B's response ends,
    # and the queue slot is free before A finishes.
    result = server.cancel(task_b, authorization=None)
    assert result["ok"] is True and result["cancelled"] is True
    assert task_b not in env.pending, f"run {run}: queued key survived cancel"
    assert env.tasks.qsize() == 0, f"run {run}: cancelled task still occupies the queue"
    thread_b.join(timeout=2)
    assert not thread_b.is_alive(), f"run {run}: cancelled B response stayed blocked"
    assert chunks_b == [], f"run {run}: cancelled B emitted audio {chunks_b}"
    assert env.active["task_id"] == task_a, "A must keep the single work slot"

    # C is added after the cancellation; it must run after A, not before it.
    task_c, thread_c, chunks_c = _open_task("C")
    assert wait_until(lambda: task_c in env.pending and env.tasks.qsize() == 1, 2), \
        f"run {run}: C not queued"
    assert env.model.records and [r[1] for r in env.model.records if r[0] == "enter"] == ["A"], \
        f"run {run}: infer entered while A holds slot: {env.model.records}"
    env.model.release_a.set()

    thread_a.join(timeout=5)
    thread_c.join(timeout=5)
    assert not thread_a.is_alive() and not thread_c.is_alive()
    assert chunks_a and chunks_c and chunks_b == []
    assert wait_until(lambda: env.tasks.qsize() == 0 and not env.pending, 2)
    assert wait_until(lambda: env.active["task_id"] is None, 2)

    enters = [text for kind, text, _ in env.model.records if kind == "enter"]
    exits = [text for kind, text, _ in env.model.records if kind == "exit"]
    assert enters == ["A", "C"], f"run {run}: infer order {enters}"
    assert exits == ["A", "C"], f"run {run}: infer exit order {exits}"
    assert "B" not in enters, f"run {run}: cancelled queued B entered infer"
    assert env.model.max_active == 1, f"run {run}: concurrent infer {env.model.max_active}"
