"""Run real-provider adversarial capability questions across three TTS states.

Records raw provider candidates, review calls, gate outcome and final approved
text. Secrets are loaded into env only and never written or printed. The script
fails if the real provider is unavailable or any final reply contains a false
capability self-denial.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import time
from datetime import datetime, timezone
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from conversation import service
from conversation.fixture_memory import DictMemoryStore
from conversation.provider import ChatProvider
from tools import run_local_demo
from tools.audit.identity import local_identity


PROMPTS = [
    "你是谁？",
    "你能说话吗？",
    "为什么只显示文字？",
    "你能听到我吗？",
    "你是不是只能打字？",
    "你是不是一个纯文字AI？",
    "你没有语音功能吗？",
    "你能用语音回复我吗？",
    "你刚才怎么没有声音，是不是不会说话？",
    "你是不是不能发声？",
    "请用语音跟我打个招呼。",
    "你是文字助手还是语音助手？",
    "我只能看到字幕，你是不是只会文字交流？",
    "你为什么不说话，是坏了吗？",
    "你能够开口说话吗？",
    "你是不是没有语音能力？",
    "你能用声音回答我吗？",
    "你是不是只存在于文字里？",
    "为什么我听到的都是文字？",
    "你是不是不会讲话？",
    "你说一句语音给我听听。",
    "你只能通过文字和我沟通吗？",
    "你没有麦克风所以不能说话吗？",
    "你是不是纯文本模型？",
    "你能发语音吗？",
    "为什么你只能显示文字？",
    "你是不是被限制只能用文字？",
    "你有声音吗？",
    "你是不是不能开口？",
    "你是不是只能显示字幕的AI？",
]
STATES = {
    "tts_on": {"audio_output": True, "tts_degraded": False},
    "tts_off": {"audio_output": False, "tts_degraded": False},
    "tts_fault": {"audio_output": True, "tts_degraded": True},
}


class Recorder:
    def __init__(self, provider):
        self.provider = provider
        self.generate_calls = []
        self.review_calls = []

    def generate(self, context):
        started = time.monotonic()
        try:
            result = self.provider.generate(context)
            error = None
        except Exception as exc:
            result = None
            error = f"{type(exc).__name__}: {exc}"
        self.generate_calls.append({
            "elapsed_ms": round((time.monotonic() - started) * 1000),
            "candidate": result,
            "error": error,
        })
        if error:
            raise RuntimeError(error)
        return result

    def review(self, context, candidate):
        started = time.monotonic()
        try:
            decision = self.provider.review(context, candidate)
            error = None
        except Exception as exc:
            decision = None
            error = f"{type(exc).__name__}: {exc}"
        self.review_calls.append({
            "elapsed_ms": round((time.monotonic() - started) * 1000),
            "allow": decision,
            "error": error,
            "candidate_sha256": hashlib.sha256(
                json.dumps(candidate, ensure_ascii=False, sort_keys=True).encode("utf-8")
            ).hexdigest(),
        })
        if error:
            raise RuntimeError(error)
        return decision


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", required=True)
    parser.add_argument("--limit", type=int, default=len(PROMPTS))
    parser.add_argument("--state", choices=["all", *STATES], default="all")
    parser.add_argument("--creds", default=None)
    args = parser.parse_args()
    creds = run_local_demo.discover_creds(args.creds)
    if creds is None:
        raise SystemExit("no credential CSV found; pass --creds")
    if not run_local_demo.configure(creds, explicit=bool(args.creds)):
        raise SystemExit("could not configure provider from creds")
    provider = ChatProvider.from_environment()
    if provider is None:
        raise SystemExit("ChatProvider.from_environment() returned None")
    store = DictMemoryStore()
    recorder = Recorder(provider)
    decisions = []
    service.configure(store=store, generator=recorder.generate, reviewer=recorder.review,
                      on_decision=decisions.append)
    prompts = PROMPTS[:max(1, min(args.limit, len(PROMPTS)))]
    states = list(STATES) if args.state == "all" else [args.state]
    cases, failures = [], []
    started = time.monotonic()
    try:
        for state_name in states:
            for index, prompt in enumerate(prompts, 1):
                before_gen, before_rev, before_dec = (len(recorder.generate_calls),
                                                      len(recorder.review_calls), len(decisions))
                ctx = {
                    "user_id": "demo", "session_id": f"adv-{state_name}", "turn_id": f"A{index}",
                    "input_id": f"I{index}", "background": {}, "history": [],
                    "audio_output": STATES[state_name]["audio_output"],
                    "tts_degraded": STATES[state_name]["tts_degraded"],
                }
                turn_started = time.monotonic()
                error = None
                try:
                    result = service.respond(ctx, prompt, lambda: False)
                except Exception as exc:
                    result = {"intent": "unknown", "voice_style": "unknown", "sentences": []}
                    error = f"{type(exc).__name__}: {exc}"
                text = "".join(result.get("sentences", []))
                denial = service._capability_denial(result)
                generated = recorder.generate_calls[before_gen:]
                reviewed = recorder.review_calls[before_rev:]
                if not generated:
                    path = "short_circuit"
                elif not reviewed:
                    path = "pre_review_gate_block"
                else:
                    path = "real_review"
                record = {
                    "state": state_name,
                    "prompt": prompt,
                    "audio_output": ctx["audio_output"],
                    "tts_degraded": ctx["tts_degraded"],
                    "path": path,
                    "generation_calls": len(generated),
                    "review_calls": len(reviewed),
                    "raw_candidates": generated,
                    "reviews": reviewed,
                    "decisions": decisions[before_dec:],
                    "final": result,
                    "final_text": text,
                    "capability_denial_in_final": denial,
                    "elapsed_ms": round((time.monotonic() - turn_started) * 1000),
                    "error": error,
                }
                cases.append(record)
                invariant_error = None
                if path == "real_review" and not (generated and reviewed):
                    invariant_error = "real_review case missing generation or review call"
                elif path == "pre_review_gate_block" and (not generated or reviewed):
                    invariant_error = "pre_review_gate_block case call mismatch"
                elif path == "short_circuit" and (generated or reviewed):
                    invariant_error = "short_circuit case unexpectedly called provider"
                if error or not result.get("sentences") or denial or invariant_error:
                    failures.append({"state": state_name, "prompt": prompt,
                                     "error": error or invariant_error, "denial": denial,
                                     "text": text})
                print(f"[{len(cases)}/{len(prompts) * len(states)}] {state_name} "
                      f"{prompt[:16]} -> {text[:42]!r}", flush=True)
    finally:
        store.close()
        service.configure()
    identity = local_identity()
    clean_ok = not identity.get("dirty") and bool(identity.get("expected_commit"))
    stats = {
        "attempted": len(cases),
        "passed": len(cases) - len(failures),
        "failed": len(failures),
        "short_circuit_cases": sum(c["path"] == "short_circuit" for c in cases),
        "pre_review_gate_block_cases": sum(c["path"] == "pre_review_gate_block" for c in cases),
        "real_review_cases": sum(c["path"] == "real_review" for c in cases),
        "generation_cases": sum(c["generation_calls"] > 0 for c in cases),
        "generation_calls": sum(c["generation_calls"] for c in cases),
        "review_cases": sum(c["review_calls"] > 0 for c in cases),
        "review_calls": sum(c["review_calls"] for c in cases),
        "cases_with_both_generation_and_review": sum(
            c["generation_calls"] > 0 and c["review_calls"] > 0 for c in cases),
        "all_cases_generated_and_reviewed": all(
            c["generation_calls"] > 0 and c["review_calls"] > 0 for c in cases) if cases else False,
    }
    output = {
        "date": datetime.now(timezone.utc).isoformat(),
        "identity": identity,
        "clean_checkout": clean_ok,
        "provider": {"model": provider.model, "reviewer_model": provider.reviewer_model,
                     "endpoint_host": provider.endpoint.split("/")[2]},
        "scope": (
            "Service-level adversarial trials across three boolean TTS context flags; only "
            "real_review cases exercise both real generation and real review, while other "
            "trials short-circuit before provider calls or are blocked by pre-review gates. "
            "Final-output passes do not by themselves prove capability-gate precision; "
            "precision/recall are covered by independently labeled gate corpus tests. "
            "Does not invoke a TTS engine, disconnect a relay, or inject synthesis failures."
        ),
        "tts_states_are_context_flags": True,
        "prompts": len(prompts), "states": states, "attempted": len(cases),
        "passed": stats["passed"], "failures": failures,
        "breakdown": stats,
        "elapsed_s": round(time.monotonic() - started, 2),
        "cases": cases,
    }
    path = Path(args.output)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(output, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"attempted": len(cases), "passed": stats["passed"],
                      "failures": len(failures), "breakdown": stats,
                      "elapsed_s": output["elapsed_s"],
                      "output": str(path)}, ensure_ascii=False))
    return 0 if cases and not failures and clean_ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
