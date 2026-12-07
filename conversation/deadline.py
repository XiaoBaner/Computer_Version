"""Shared monotonic deadline for one dialogue turn."""

from contextvars import ContextVar
from time import monotonic

TURN_SECONDS = 12.0
DELIVERY_MARGIN_SECONDS = 0.25
# TTS 容错预算，不是首声性能目标。三层必须按顺序放宽：
#   实验室首包 10 s（包含实验室排队） < 服务端 16 s（再给执行器排队 3 s + 余量）
#   < 浏览器 20 s（等到服务端放弃后再多等一点）。
# 这些只决定“什么时候承认这一句没有声音”，不能拿来当 P95 已达标。
LAB_FIRST_PACKET_TIMEOUT_SECONDS = 10.0
AUDIO_QUEUE_TIMEOUT_SECONDS = 3.0
AUDIO_FIRST_TIMEOUT_SECONDS = (
    LAB_FIRST_PACKET_TIMEOUT_SECONDS + AUDIO_QUEUE_TIMEOUT_SECONDS + 3.0
)
# 必须比实验室自己的 30 s 块间预算略长；相等会在同一瞬间互相判超时。
LAB_CHUNK_TIMEOUT_SECONDS = 30.0
AUDIO_CHUNK_TIMEOUT_SECONDS = LAB_CHUNK_TIMEOUT_SECONDS + 5.0
provider_deadline = ContextVar("provider_deadline", default=None)


def remaining(deadline):
    if deadline is None:
        return float("inf")
    return deadline - monotonic()
