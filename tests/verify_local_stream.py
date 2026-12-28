"""Explicit, one-shot WS probe for a fresh session on the local demo server.

Only --run sends requests. Playback acknowledgments simulate a draining client;
the metrics describe wire order and PCM, not audible playback or lip sync.
"""
import argparse
import base64
import http.client
import json
import sys
from http.cookies import SimpleCookie
from time import monotonic
from uuid import uuid4

DEFAULT_PORT = 8423
PROMPTS = ("这次聊天叫我小舟。", "刚才我请你怎么称呼我？", "今天要做汇报，有点紧张。请用两句短话给我一个具体建议。")


class ProbeError(Exception):
    pass


def check(ok, reason):
    if not ok:
        raise ProbeError(reason)


def output(**metrics):
    print(json.dumps(metrics, ensure_ascii=False), flush=True)


class Turn:
    def __init__(self):
        self.text = {}
        self.delta = []
        self.final = False
        self.ms = {}
        self.lengths = {}
        self.finished = []
        self.seqs = {}
        self.nonzero = set()
        self.rate = None
        self.frames = self.acked = 0

    def record(self, msg, ms):
        kind = msg["type"]
        self.ms.setdefault(kind, ms)
        if kind == "reply.delta":
            check(not self.final and msg["seq"] == len(self.delta), "delta_sequence")
            self.delta.append(msg["text"])
            self.final = msg["is_final"]
        elif kind == "reply.text":
            sid = msg["sentence_id"]
            check(sid not in self.text and msg["text"].strip(), "caption_duplicate_or_empty")
            self.text[sid] = msg["text"]
        elif kind == "reply.audio":
            sid = msg["sentence_id"]
            check(sid in self.text, "pcm_before_caption")
            check(sid not in self.finished and msg["seq"] == self.seqs.get(sid, 0), "pcm_frame_order")
            hz = msg["sample_rate"]
            check(hz in (16000, 22050, 24000) and self.rate in (None, hz), "sample_rate")
            self.rate = hz
            pcm = base64.b64decode(msg["data"], validate=True)
            check(msg["codec"] == "pcm_s16le" and pcm and not len(pcm) % 2, "pcm_format")
            if any(pcm):
                self.nonzero.add(sid)
            self.lengths[sid] = self.lengths.get(sid, 0) + len(pcm)
            self.frames += 1
            self.seqs[sid] = msg["seq"] + 1
            if msg["is_last"]:
                check(sid in self.nonzero, "all_zero_pcm")
                self.finished.append(sid)

    def receipts(self):
        # Different sentences may overlap on the wire. Drain in caption order.
        for sid in list(self.text)[self.acked:]:
            if sid not in self.finished:
                break
            self.acked += 1
            yield sid

    def report(self):
        check(self.text and set(self.finished) == set(self.text),
              "missing_or_unfinished_pcm")
        check(not self.delta or self.final, "missing_final_delta")
        delta, text = "".join(self.delta), "".join(self.text.values())
        return dict(answer=text, delta_frames=len(self.delta), delta_chars=len(delta),
                    delta_equals_text=delta == text if self.delta else None,
                    first_ms=self.ms, pcm_bytes_by_sentence=[self.lengths[s] for s in self.text],
                    hz=self.rate, pcm_frames=self.frames, pcm_ms=round(sum(self.lengths.values()) * 500 / self.rate),
                    first_pcm_order=[list(self.text).index(s)+1 for s in self.lengths],
                    last_pcm_order=[list(self.text).index(s)+1 for s in self.finished],
                    pcm_order_ok=list(self.lengths) == list(self.text))


def probe(port=DEFAULT_PORT):
    from simple_websocket import Client

    class LocalWebSocket(Client):
        def handshake(self):
            self.host = f"{self.host}:{self.port}"
            self.sock.settimeout(8)
            try:
                super().handshake()
            finally:
                self.sock.settimeout(None)

    deadline = monotonic() + 105
    http_conn = http.client.HTTPConnection("127.0.0.1", port, timeout=15)
    ws = None
    cookie = SimpleCookie()
    try:
        http_conn.request("GET", "/user")
        res = http_conn.getresponse()
        check(res.status == 302 and "v4/index.html?live=1&ui=user" in res.getheader("Location", ""),
              "unexpected_user_route")
        cookie.load(res.getheader("Set-Cookie", ""))
        res.read()
        headers = {"Cookie": "session=" + cookie["session"].value, "Origin": f"http://127.0.0.1:{port}"}
        http_conn.request("GET", "/api/session/bootstrap", headers={**headers, "X-Page-ID": uuid4().hex})
        res = http_conn.getresponse()
        check(res.status == 200, "bootstrap_status")
        boot = json.loads(res.read())
        parts = boot["readiness"]["components"]
        check(parts["dialogue"]["ready"] and parts["tts"]["ready"]
              and parts["tts"]["backend"] == "cloud", "cloud_or_dialogue_not_ready")
        check(boot["ws_path"] == "/ws/session", "unexpected_ws_route")
        ws = LocalWebSocket.connect(f"ws://127.0.0.1:{port}/ws/session", headers=headers,
                                    max_message_size=131072)

        def send(kind, **data):
            ws.send(json.dumps(dict(v=1, type=kind, session_id=boot["session_id"], **data),
                               ensure_ascii=False))

        def receive(end):
            remaining = min(end, deadline) - monotonic()
            if remaining <= 0:
                raise TimeoutError
            raw = ws.receive(timeout=remaining)
            if raw is None:
                raise TimeoutError
            msg = json.loads(raw)
            check(msg["session_id"] == boot["session_id"], "other_session")
            check(msg["type"] != "session.error", "session_error")
            return msg

        # Use the automatic greeting for cancellation to avoid a fourth model turn.
        send("session.ready", audio_output=True, streaming=True, voice=boot["voice"], role="psyche")
        greeting, cancelled, ack = Turn(), None, False
        end = monotonic() + 20
        while True:
            msg = receive(end)
            kind = msg["type"]
            if kind.startswith("reply."):
                check(not ack, "reply_after_cancel_ack")
                greeting.record(msg, 0)
                if kind == "reply.audio" and cancelled is None:
                    cancelled = msg["turn_id"]
                    cancel_time = monotonic()
                    send("turn.cancel", turn_id=cancelled, reason="user_interrupt")
            if cancelled and msg.get("turn_id") == cancelled:
                if kind == "turn.cancel":
                    ack = True
                if kind == "turn.state" and msg["state"] == "interrupted":
                    check(ack, "missing_cancel_ack")
                    output(cancel_ack=True, interrupted_ms=round((monotonic()-cancel_time)*1000),
                           greeting_pcm_frames=greeting.frames)
                    break

        passed = True
        for index, prompt in enumerate(PROMPTS):
            started = monotonic()
            iid, tid, turn = uuid4().hex, None, Turn()
            send("input.text", input_id=iid, text=prompt)
            while True:
                msg = receive(started + 30)
                ms = round((monotonic() - started) * 1000)
                kind = msg["type"]
                if kind == "turn.state" and msg.get("input_id") == iid:
                    tid = msg["turn_id"]
                if kind.startswith("reply."):
                    check(msg["turn_id"] != cancelled, "reply_after_cancel_ack")
                    check(tid and msg["turn_id"] == tid, "cross_turn_reply")
                    turn.record(msg, ms)
                    if kind == "reply.audio" and msg["is_last"]:
                        for sid in turn.receipts():
                            send("reply.playback", turn_id=tid, sentence_id=sid, state="ended", t_ms=ms)
                if tid and msg.get("turn_id") == tid and kind == "turn.state" and msg["state"] == "ready":
                    break
            stats = turn.report()
            passed &= stats["pcm_order_ok"] and stats["delta_equals_text"] is not False
            if index == 1:
                stats["address_recalled"] = "小舟" in stats["answer"]
                passed &= stats["address_recalled"]
            if index == 2:
                passed &= bool(stats["delta_chars"])
            output(question=prompt, total_ms=ms, **stats)
        output(completed_turns=3, late_cancelled_replies=0, passed=passed)
        return 0 if passed else 1
    finally:
        http_conn.close()
        if ws is not None:
            ws.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", action="store_true", help="Send three fixed synthetic prompts, no retries")
    parser.add_argument("--port", type=int, choices=(8423, 8424), default=DEFAULT_PORT)
    options = parser.parse_args()
    if not options.run:
        parser.print_help()
        sys.exit(0)
    try:
        sys.exit(probe(options.port))
    except Exception as exc:
        # Never print arbitrary response bodies, headers or exception strings.
        code = str(exc) if isinstance(exc, ProbeError) else type(exc).__name__
        output(passed=False, error=code)
        sys.exit(1)
