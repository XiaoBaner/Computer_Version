"""Capture raw websocket frames + audio from a real provider + real TTS turn."""
from __future__ import annotations

import argparse
import base64
import hashlib
import http.cookiejar
import json
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from simple_websocket import Client
from tools.replay_contract import CONTRACTS, validate_message
from tools.audit.identity import build_matches, local_identity


class LocalWebSocket(Client):
    def handshake(self):
        self.host = f"{self.host}:{self.port}"
        super().handshake()


def write_wav(path: Path, pcm: bytes, rate: int) -> None:
    data_len = len(pcm)
    header = b"RIFF" + struct.pack("<I", 36 + data_len) + b"WAVEfmt " + struct.pack(
        "<IHHIIHH", 16, 1, 1, rate, rate * 2, 2, 16) + b"data" + struct.pack("<I", data_len)
    path.write_bytes(header + pcm)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", required=True)
    parser.add_argument("--output-dir", required=True)
    parser.add_argument("--prompt", default="你能说话吗？为什么有时候只显示文字？")
    parser.add_argument("--label", default="stream-turn")
    args = parser.parse_args()
    parsed = urllib.parse.urlsplit(args.url)
    if parsed.hostname not in {"127.0.0.1", "localhost", "::1"}:
        raise SystemExit("loopback URL required")
    origin = f"{parsed.scheme}://{parsed.netloc}"
    outdir = Path(args.output_dir)
    outdir.mkdir(parents=True, exist_ok=True)
    catalog = json.loads((CONTRACTS / "events.v1.json").read_text(encoding="utf-8"))
    jar = http.cookiejar.CookieJar()
    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    opener.open(origin + "/", timeout=10).read()
    cookie = next((c.value for c in jar if c.name == "session"), None)
    if not cookie:
        raise SystemExit("no session cookie")
    bootstrap = json.loads(opener.open(urllib.request.Request(
        origin + "/api/session/bootstrap", headers={"X-Page-ID": "audit-stream-1"}), timeout=10).read())
    try:
        ready = json.loads(urllib.request.urlopen(origin + "/ready", timeout=10).read())
    except urllib.error.HTTPError as error:
        ready = (json.loads(error.read())
                 if error.headers.get_content_type() == "application/json" else {"error": error.code})
    tts_component = (ready.get("components", {}).get("tts") if isinstance(ready, dict) else None)
    tts_ready_ok = bool(isinstance(tts_component, dict)
                        and tts_component.get("ready") is True
                        and tts_component.get("verified") is True
                        and tts_component.get("configured") is True
                        and tts_component.get("backend") in ("lab", "cloud"))
    sid = bootstrap["session_id"]
    voice = bootstrap.get("voice") or (bootstrap.get("voices") or [{}])[0].get("id")
    ws_url = origin.replace("http:", "ws:") + bootstrap["ws_path"]
    ws = LocalWebSocket.connect(ws_url, headers={"Origin": origin, "Cookie": "session=" + cookie})
    frames = []

    def recv(timeout=30):
        raw = ws.receive(timeout=timeout)
        if raw is None:
            raise TimeoutError("websocket receive timed out")
        message = json.loads(raw)
        validate_message("server", message, catalog)
        frames.append(message)
        return message

    def send(kind, **fields):
        message = {"v": 1, "type": kind, "session_id": sid, **fields}
        validate_message("client", message, catalog)
        ws.send(json.dumps(message, ensure_ascii=False))

    def finish_greeting():
        send("session.ready", audio_output=True, streaming=True, voice=voice, role="psyche")
        pending_text = set()
        done = set()
        deadline = time.monotonic() + 40
        while time.monotonic() < deadline:
            m = recv()
            if m["type"] == "reply.text":
                pending_text.add((m["turn_id"], m["sentence_id"]))
                send("reply.playback", turn_id=m["turn_id"], sentence_id=m["sentence_id"], state="shown", t_ms=1)
            elif m["type"] == "reply.audio" and m.get("is_last"):
                send("reply.playback", turn_id=m["turn_id"], sentence_id=m["sentence_id"], state="ended", t_ms=2)
                done.add((m["turn_id"], m["sentence_id"]))
            elif m["type"] == "session.error" and m.get("sentence_id"):
                send("reply.playback", turn_id=m.get("turn_id", ""), sentence_id=m["sentence_id"], state="shown", t_ms=1)
            elif m["type"] == "turn.state" and m.get("state") == "ready":
                return
        raise TimeoutError("greeting did not complete")

    try:
        finish_greeting()
        frames.clear()
        send("input.text", input_id="audit-stream-input-1", text=args.prompt)
        target_turn = None
        texts = []
        deltas_by_turn = {}
        audio_by_sentence = {}
        audio_order = []
        audio_rate = None
        audio_rate_samples = []
        got_audio_last = set()
        text_ids = set()
        shown = set()
        deadline = time.monotonic() + 90
        while time.monotonic() < deadline:
            m = recv(timeout=30)
            if target_turn is None and m["type"] == "reply.text":
                target_turn = m["turn_id"]
            if m["type"] == "reply.text" and m.get("turn_id") == target_turn:
                texts.append({"sentence_id": m["sentence_id"], "text": m["text"],
                              "voice_style": m.get("voice_style")})
                text_ids.add(m["sentence_id"])
            elif m["type"] == "reply.delta" and m.get("text"):
                deltas_by_turn.setdefault(m.get("turn_id"), []).append(
                    {"seq": m.get("seq"), "text": m["text"]})
            elif m["type"] == "reply.audio" and m.get("turn_id") == target_turn:
                audio_rate = m["sample_rate"]
                audio_rate_samples.append(m["sample_rate"])
                sid_text = m["sentence_id"]
                if sid_text not in audio_by_sentence:
                    audio_by_sentence[sid_text] = []
                    audio_order.append(sid_text)
                audio_by_sentence[sid_text].append(base64.b64decode(m["data"]))
                if m.get("is_last"):
                    got_audio_last.add(sid_text)
                    send("reply.playback", turn_id=target_turn, sentence_id=sid_text, state="ended",
                         t_ms=int((time.monotonic() - deadline + 90) * 1000))
            elif m["type"] == "session.error" and m.get("turn_id") == target_turn:
                if m.get("sentence_id"):
                    send("reply.playback", turn_id=target_turn, sentence_id=m["sentence_id"], state="shown", t_ms=1)
            elif m["type"] == "turn.state" and target_turn and m.get("turn_id") == target_turn and m.get("state") == "ready":
                break
        # acknowledge any caption-only sentences after turn completion is harmless
        if target_turn is None:
            raise RuntimeError("no reply.text observed")
        deltas = deltas_by_turn.get(target_turn, [])
        delta_text = "".join(item["text"] for item in deltas)
        caption_text = "".join(item["text"] for item in texts)
        sentence_texts = {item["sentence_id"]: item["text"] for item in texts}
        audio_results = []
        all_pcm = bytearray()
        for sentence_id in audio_order:
            pcm = b"".join(audio_by_sentence[sentence_id])
            all_pcm.extend(pcm)
            audio_results.append({
                "sentence_id": sentence_id,
                "text": sentence_texts.get(sentence_id),
                "pcm_bytes": len(pcm),
                "sha256": hashlib.sha256(pcm).hexdigest(),
                "frames": len(audio_by_sentence[sentence_id]),
                "is_last_seen": sentence_id in got_audio_last,
                "sample_rate": audio_rate,
                "duration_s": round(len(pcm) / max(1, (audio_rate or 0) * 2), 3),
            })
        wav_path = outdir / f"{args.label}.wav"
        if audio_rate and all_pcm:
            write_wav(wav_path, bytes(all_pcm), audio_rate)
        identity = local_identity()
        server_build = bootstrap.get("build")
        identity_ok, identity_error = build_matches(identity, server_build)
        audio_rates = sorted(set(audio_rate_samples))
        valid_rates = all(rate in (16000, 22050, 24000) for rate in audio_rates)
        audio_frames_well_formed = all(
            chunk and len(chunk) % 2 == 0
            for chunks in audio_by_sentence.values() for chunk in chunks)
        output = {
            "date": datetime.now(timezone.utc).isoformat(),
            "url": args.url,
            "prompt": args.prompt,
            "session_id": sid,
            "identity": identity,
            "buildBinding": {"matched": identity_ok, "error": identity_error,
                             "server_build": server_build},
            "bootstrap": {k: bootstrap.get(k) for k in ("voice", "voices", "voice_catalog", "build", "features")},
            "readiness": {k: ready.get(k) for k in ("ready", "status", "warnings", "components", "build")} if isinstance(ready, dict) else ready,
            "tts_component": tts_component,
            "turn_id": target_turn,
            "deltas": deltas,
            "texts": texts,
            "delta_text": delta_text,
            "caption_text": caption_text,
            "audio": audio_results,
            "audio_sample_rates": audio_rates,
            "audio_wav": wav_path.name if wav_path.exists() else None,
            "checks": {
                "build_identity_matched": identity_ok,
                "tts_backend_ready_and_verified": tts_ready_ok,
                "bootstrap_tts_feature_enabled": bool((bootstrap.get("features") or {}).get("tts") is True),
                "delta_matches_caption_snapshot": delta_text == caption_text,
                "all_text_has_unique_ids": len(text_ids) == len(texts),
                "every_caption_has_audio": set(sentence_texts) <= got_audio_last
                    if audio_results else not texts,
                "all_audio_has_caption": set(audio_order) <= text_ids,
                "nonempty_audio": bool(all_pcm),
                "audio_frames_well_formed": audio_frames_well_formed,
                "valid_audio_sample_rates": bool(audio_rate_samples) and valid_rates,
                "consistent_audio_sample_rate": bool(audio_rate_samples) and len(audio_rates) == 1,
            },
            "scope": ("Server WebSocket protocol/approved-delta/PCM mapping captured by a Python client; "
                      "does not prove real browser decode/queue playback, speaker output or audio-vs-caption "
                      "subjective alignment."),
            "raw_frames": frames,
        }
        output["passed"] = all(output["checks"].values())
        path = outdir / f"{args.label}.json"
        path.write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
        print(json.dumps({"passed": output["passed"], "checks": output["checks"],
                          "captions": len(texts), "audio_sentences": len(audio_results),
                          "audio_bytes": len(all_pcm), "output": str(path)}, ensure_ascii=False))
        return 0 if output["passed"] else 1
    finally:
        try:
            ws.close()
        except Exception:
            pass


if __name__ == "__main__":
    raise SystemExit(main())
