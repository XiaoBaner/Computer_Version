"""实验室后端：首块短、后续整句，且可一键退回单请求。"""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from wanghao.voice import lab


class _Handler(BaseHTTPRequestHandler):
    requests: list[dict] = []

    def do_POST(self):  # noqa: N802 - stdlib naming
        length = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(length).decode("utf-8"))
        type(self).requests.append(body)
        payload = b"\x01\x02\x03\x04"
        self.send_response(200)
        self.send_header("Content-Type", "application/octet-stream")
        self.send_header("X-Sample-Rate", str(lab.SAMPLE_RATE))
        self.send_header("X-Task-ID", f"t{len(type(self).requests)}")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args):  # keep pytest output clean
        pass


@pytest.fixture
def server(monkeypatch):
    _Handler.requests = []
    httpd = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setenv("PSYCHE_TTS_URL", f"http://127.0.0.1:{httpd.server_port}")
    yield _Handler.requests
    httpd.shutdown()
    httpd.server_close()
    thread.join(timeout=2)


def test_long_sentence_is_split_into_short_first_and_full_rest(server):
    text = "我现在有点难过，也不想说话，想一个人待一会儿。"
    pcm = lab.synthesize_text(text, voice="B")

    assert pcm == b"\x01\x02\x03\x04" * 2
    assert [r["text"] for r in server] == [
        "我现在有点难过，",
        "也不想说话，想一个人待一会儿。",
    ]
    assert server[0]["max_tokens"] == lab.FIRST_CHUNK_MAX_TOKENS
    assert server[1]["max_tokens"] == 120
    assert server[0]["voice"] == server[1]["voice"] == "B"
    assert (server[0]["emo"], server[0]["alpha"]) == (server[1]["emo"], server[1]["alpha"])


def test_emotion_is_decided_on_the_whole_sentence(server):
    # 线索在第二块；首块也必须用同一组情绪，不能接缝处跳情绪。
    lab.synthesize_text("嗯，我在。你不用急着说清楚，谢谢你愿意告诉我。")
    assert [r["text"] for r in server] == ["嗯，我在。", "你不用急着说清楚，谢谢你愿意告诉我。"]
    assert (server[0]["emo"], server[0]["alpha"]) == (server[1]["emo"], server[1]["alpha"])
    assert server[0]["emo"] == "happy"


def test_first_chunk_can_be_disabled_for_ab(server):
    text = "我现在有点难过，也不想说话，想一个人待一会儿。"
    pcm = lab.synthesize_text(text, first_chunk=False)

    assert pcm == b"\x01\x02\x03\x04"
    assert [r["text"] for r in server] == [text]
    assert server[0]["max_tokens"] == 120


def test_short_sentence_stays_single_request(server):
    lab.synthesize_text("我在。")
    assert [r["text"] for r in server] == ["我在。"]


def test_env_can_disable_first_chunk(server, monkeypatch):
    monkeypatch.setenv("PSYCHE_TTS_FIRST_CHUNK", "0")
    lab.synthesize_text("我现在有点难过，也不想说话，想一个人待一会儿。")
    assert len(server) == 1
    assert server[0]["max_tokens"] == 120


def test_cancelled_between_chunks_does_not_start_rest(server):
    calls = {"n": 0}

    def cancelled():
        calls["n"] += 1
        return calls["n"] > 3

    chunks = list(lab.synthesize(
        "我现在有点难过，也不想说话，想一个人待一会儿。", cancelled=cancelled))
    assert len(chunks) == 1
    assert len(server) == 1
