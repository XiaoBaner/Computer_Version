"""Optional server-side adapter for an approved chat/completions service.

Only the server reads this configuration. Generation and review are two separate
requests; the review call is never merged into the generation call, so a single
model failure cannot silently approve itself.
"""
from __future__ import annotations

import errno
import json
import os
from pathlib import Path
from threading import Lock
import time
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

from . import deadline
from .interruptible_http import RequestLease, WatchedHTTPHandler, WatchedHTTPSHandler
from .interruptible_http import ProviderRequestCancelled as ProviderRequestCancelled

PROMPTS = Path(__file__).with_name("prompts")
_RESPONSE_LIMIT = 262144
_OFFLINE_COOLDOWN = 5.0


class ProviderUnavailable(ConnectionError):
    """The same endpoint was recently unreachable. No request was sent."""


def _unreachable(error):
    if isinstance(error, HTTPError):
        return False
    cause = error.reason if isinstance(error, URLError) else error
    return (isinstance(cause, (ConnectionRefusedError, ConnectionResetError))
            or isinstance(cause, OSError) and cause.errno in (errno.ENETUNREACH, errno.EHOSTUNREACH))


def _read_response(response, lease):
    # HTTPResponse.read1 returns after at most one buffered socket read. A
    # peer slowly sending a body must not buy another full timeout per byte.
    read = getattr(response, "read1", response.read)
    body = bytearray()
    while True:
        lease.checkpoint()
        chunk = read(min(16384, _RESPONSE_LIMIT + 1 - len(body)))
        if not chunk:
            lease.checkpoint()
            return body
        body.extend(chunk)
        if len(body) > _RESPONSE_LIMIT:
            raise ValueError("供应商响应过大。")


def _strict_format(name, properties):
    return {"type": "json_schema", "json_schema": {
        "name": name, "strict": True, "schema": {
            "type": "object", "properties": properties,
            "required": list(properties), "additionalProperties": False,
        },
    }}


def _reply_format():
    policy = json.loads(Path(__file__).with_name("policy.yml").read_text(encoding="utf-8"))
    return _strict_format("dialogue_reply", {
        "intent": {"type": "string", "enum": policy["intents"]},
        "sentences": {"type": "array", "items": {"type": "string"},
                      "minItems": 1, "maxItems": policy["max_sentences"]},
        "voice_style": {"type": "string", "enum": policy["voice_styles"]},
        "memory_draft": {"anyOf": [
            {"type": "null"},
            {"type": "object", "additionalProperties": False, "required": ["kind", "text"],
             "properties": {"kind": {"type": "string", "enum": ["preference", "follow_up"]},
                            "text": {"type": "string"}}},
        ]},
    })


def _unique_fields(pairs):
    obj = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError("供应商的 JSON 包含重复字段。")
        obj[key] = value
    return obj


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ChatProvider:
    def __init__(self, endpoint, model, *, reviewer_model=None, token=None,
                 timeout=5.0, extended_timeout=60.0, transport=None,
                 response_format="none"):
        url = urlsplit(endpoint)
        local = url.hostname in {"localhost", "127.0.0.1", "::1"}
        if (url.scheme != "https" and not (local and url.scheme == "http")) or not url.hostname:
            raise ValueError("远程服务使用 HTTPS，本机回环端口可使用 HTTP。")
        if url.username or url.password or url.fragment or url.query or not model.strip():
            raise ValueError("请单独配置凭据，并指定模型别名与完整接口。")
        if not 0 < timeout <= 60 or not 0 < extended_timeout <= 60:
            raise ValueError("每次请求的超时须大于 0 且最多 60 秒。")
        if response_format not in ("none", "json_schema"):
            raise ValueError("LLM_RESPONSE_FORMAT / CONVERSATION_RESPONSE_FORMAT 只接受 none 或 json_schema。")
        self.reply_format = self.review_format = None
        if response_format == "json_schema":
            self.reply_format = _reply_format()
            self.review_format = _strict_format("dialogue_review", {"allow": {"type": "boolean"}})
        self.endpoint, self.model, self.reviewer_model = endpoint, model, reviewer_model or model
        self.token, self.timeout = token, timeout
        self.extended_timeout = extended_timeout
        self._connect_lock = Lock()
        self._verify_lock = Lock()
        self._verify_cache = None
        self._retry_at = None
        self._probing = False
        self.transport = transport or build_opener(NoRedirect(), WatchedHTTPHandler(), WatchedHTTPSHandler()).open
        self.generate_prompt = (PROMPTS / "generate.txt").read_text(encoding="utf-8")
        self.generate_stream_prompt = (PROMPTS / "generate_stream.txt").read_text(encoding="utf-8")
        self.review_prompt = (PROMPTS / "review.txt").read_text(encoding="utf-8")

    def verify(self, *, max_age_s: float = 300.0):
        """One real generation + review call to prove network/auth/quota/endpoint.

        Results are cached briefly so /ready does not call the provider on every
        poll; failures are cached for the same window and remain unverified.
        """
        with self._verify_lock:
            now = time.monotonic()
            cached = self._verify_cache
            if cached and (now - cached.get("probed_monotonic", 0.0)) < max_age_s:
                return {k: v for k, v in cached.items() if k != "probed_monotonic"}
            result = {"configured": True, "verified": False, "ready": False,
                      "mode": "provider", "model": self.model,
                      "reviewer_model": self.reviewer_model, "probed_at": round(time.time(), 3),
                      "allowed": False, "error": None}
            try:
                context = {
                    "text": "你好。", "route": "listen", "history": [],
                    "reply_mode": "brief", "background": {"speech_rate": 1.0},
                    "reply_style": {"max_sentences": 1, "max_questions": 0},
                    "capabilities": {
                        "voice_output_supported": True, "text_output_supported": True,
                        "current_turn_voice_enabled": True,
                        "current_turn_voice_degraded": False,
                    },
                }
                candidate = self.generate(context)
                # Use the exact production gates rather than a loose shape check:
                # a syntactically small probe ([]) or a gate-violating line must
                # never mark the provider ready.
                from . import service as dialogue_service
                runtime = dialogue_service._config()
                limits = dialogue_service._limits(runtime.policy, "brief")
                if dialogue_service._invalid_candidate(candidate, limits):
                    raise ValueError("provider probe failed production structure/boundary gate")
                if not all(dialogue_service.is_stable_sentence(sentence)
                           for sentence in candidate["sentences"]):
                    raise ValueError("provider probe failed stable sentence boundary gate")
                if dialogue_service._hard_violation(candidate):
                    raise ValueError("provider probe failed capability/safety gate")
                decision = self.review(context, candidate)
                if decision is not True:
                    raise ValueError("reviewer probe did not return strict true")
                result.update({"verified": True, "ready": True, "allowed": True})
            except Exception as exc:
                result["error"] = f"{type(exc).__name__}: {str(exc)[:200]}"
            result["probed_monotonic"] = now
            self._verify_cache = result
            return {k: v for k, v in result.items() if k != "probed_monotonic"}

    @classmethod
    def from_environment(cls):
        base_url = os.getenv("LLM_BASE_URL", "").strip().rstrip("/")
        model = os.getenv("LLM_MODEL", "").strip()
        if base_url and model:
            endpoint = base_url if base_url.endswith("/chat/completions") else base_url + "/chat/completions"
            return cls(endpoint, model, reviewer_model=os.getenv("LLM_REVIEW_MODEL"),
                       token=os.getenv("LLM_API_KEY"), timeout=float(os.getenv("LLM_TIMEOUT", "5")),
                       response_format=os.getenv("LLM_RESPONSE_FORMAT", "none"))

        endpoint = os.getenv("CONVERSATION_ENDPOINT", "").strip()
        model = os.getenv("CONVERSATION_MODEL", "").strip()
        if not endpoint or not model:
            return None
        return cls(endpoint, model,
                   reviewer_model=os.getenv("CONVERSATION_REVIEW_MODEL"),
                   token=os.getenv("CONVERSATION_TOKEN"),
                   timeout=float(os.getenv("CONVERSATION_TIMEOUT", "5")),
                   extended_timeout=float(os.getenv("CONVERSATION_EXTENDED_TIMEOUT", "60")),
                   response_format=os.getenv("CONVERSATION_RESPONSE_FORMAT", "none"))

    def _fetch(self, req, timeout, expires):
        with self._connect_lock:
            probe = self._retry_at is not None
            if probe:
                if self._probing or deadline.monotonic() < self._retry_at:
                    raise ProviderUnavailable("模型服务暂不可达，稍后重试。")
                self._probing = True
        offline = False
        try:
            with RequestLease(expires) as lease:
                try:
                    with self.transport(req, timeout=timeout) as response:
                        return _read_response(response, lease)
                except Exception:
                    # A local shutdown can surface as EOF, reset or TLS error.
                    # Attribute it to this turn before updating endpoint health.
                    lease.checkpoint()
                    raise
        except OSError as exc:
            offline = _unreachable(exc)
            raise
        finally:
            if probe or offline:
                with self._connect_lock:
                    if probe:
                        self._probing = False
                        self._retry_at = None
                    if offline and self._retry_at is None:
                        self._retry_at = deadline.monotonic() + _OFFLINE_COOLDOWN

    def _chat(self, model, prompt, data, max_tokens, *, response_format,
              temperature=0, timeout=None):
        payload = {"model": model, "temperature": temperature, "max_tokens": max_tokens,
                   "stream": False, "messages": [
                       {"role": "system", "content": prompt},
                       {"role": "user", "content": json.dumps(data, ensure_ascii=False)}]}
        if response_format is not None:
            payload["response_format"] = response_format
        headers = {"Content-Type": "application/json", "Accept": "application/json"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        req = Request(self.endpoint, data=json.dumps(payload).encode(), headers=headers, method="POST")
        turn_deadline = deadline.provider_deadline.get()
        expires = deadline.monotonic() + (self.timeout if timeout is None else timeout)
        if turn_deadline is not None:
            expires = min(expires, turn_deadline)
        timeout = deadline.remaining(expires)
        if timeout <= 0:
            raise TimeoutError("回复模型预算已用完。")
        body = self._fetch(req, timeout, expires)
        envelope = json.loads(body, object_pairs_hook=_unique_fields)
        text = envelope["choices"][0]["message"]["content"]
        result = json.loads(text, object_pairs_hook=_unique_fields)
        if not isinstance(result, dict):
            raise ValueError("供应商需要返回 JSON 对象。")
        return result

    def generate(self, context):
        # 0.5：保留人格感和措辞变化，又不至于跑题；审核仍用 temperature=0。
        # extended 需要 300–600 字，600 token 会被截断成不合规的半段；单次
        # 请求也需要比 brief 更长的超时，否则 12 秒预算外的生成必被砍断。
        if context.get("reply_mode") == "extended":
            return self._chat(self.model, self.generate_prompt, context, 2000,
                              response_format=self.reply_format,
                              temperature=0.5, timeout=self.extended_timeout)
        return self._chat(self.model, self.generate_prompt, context, 600,
                          response_format=self.reply_format, temperature=0.5)

    def generate_stream(self, context):
        """Real streaming generation: yields text deltas as the provider sends them.

        The streaming prompt requests plain text instead of the strict JSON
        envelope; service.py buffers sentences, reviews every complete sentence
        independently and only then hands it to captions/TTS.  A provider
        response that ignores ``stream`` and returns one JSON body is still
        accepted and yielded as a single delta.
        """
        extended = context.get("reply_mode") == "extended"
        max_tokens = 2000 if extended else 600
        timeout = self.extended_timeout if extended else None
        yield from self._chat_stream(self.model, self.generate_stream_prompt, context,
                                     max_tokens, temperature=0.5, timeout=timeout)

    def _chat_stream(self, model, prompt, data, max_tokens, *, temperature=0,
                     timeout=None):
        payload = {"model": model, "temperature": temperature, "max_tokens": max_tokens,
                   "stream": True, "messages": [
                       {"role": "system", "content": prompt},
                       {"role": "user", "content": json.dumps(data, ensure_ascii=False)}]}
        headers = {"Content-Type": "application/json", "Accept": "text/event-stream"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        req = Request(self.endpoint, data=json.dumps(payload).encode(), headers=headers,
                      method="POST")
        turn_deadline = deadline.provider_deadline.get()
        expires = deadline.monotonic() + (self.timeout if timeout is None else timeout)
        if turn_deadline is not None:
            expires = min(expires, turn_deadline)
        remaining = deadline.remaining(expires)
        if remaining <= 0:
            raise TimeoutError("回复模型预算已用完。")
        with RequestLease(expires) as lease:
            with self.transport(req, timeout=remaining) as response:
                for text in self._stream_text(response, lease):
                    lease.checkpoint()
                    yield text

    @staticmethod
    def _envelope_text(envelope):
        if not isinstance(envelope, dict):
            return
        if envelope.get("error"):
            raise ValueError("供应商流式响应返回错误。")
        choices = envelope.get("choices") or []
        if not choices or not isinstance(choices[0], dict):
            return
        choice = choices[0]
        for key in ("delta", "message"):
            part = choice.get(key)
            if isinstance(part, dict) and isinstance(part.get("content"), str):
                content = part["content"]
                if content:
                    yield content
                    return

    def _stream_text(self, response, lease):
        readline = getattr(response, "readline", None)
        if readline is None:
            # Some injected transports only expose read(); split SSE lines ourselves.
            body = _read_response(response, lease).decode("utf-8")
            lines = iter(body.splitlines())
        else:
            def lines():
                while True:
                    lease.checkpoint()
                    raw = readline()
                    if not raw:
                        return
                    yield raw.decode("utf-8") if isinstance(raw, (bytes, bytearray)) else str(raw)
            lines = lines()
        for raw in lines:
            lease.checkpoint()
            line = raw.strip()
            if not line or line.startswith(":"):
                continue
            if line.startswith("data:"):
                data = line[5:].strip()
                if data == "[DONE]":
                    return
                if not data:
                    continue
                yield from self._envelope_text(json.loads(data))
            elif line.startswith("{"):
                # Endpoint ignored stream=true and returned a normal envelope.
                yield from self._envelope_text(json.loads(line))

    def review(self, context, candidate):
        # extended 的候选本身可能到 600 字、上下文含摘要；若仍用 brief 的 5 秒
        # 超时，生成花了 50 秒后审核会在 5 秒处被砍掉，白白退回固定短句。
        timeout = (self.extended_timeout
                   if context.get("reply_mode") == "extended" else None)
        decision = self._chat(self.reviewer_model, self.review_prompt,
                              {"context": context, "candidate": candidate}, 40,
                              response_format=self.review_format, timeout=timeout)
        return set(decision) == {"allow"} and decision["allow"] is True
