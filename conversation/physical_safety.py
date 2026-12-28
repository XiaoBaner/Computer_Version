"""Conservative physical danger checks, shared by both output paths.

Only active reports of failed cycle brakes are handled locally. The model's
general review policy still applies to other real-world hazards.
"""
import re


_FAILURE = re.compile(
    r"(?:刹车|制动|车闸|手闸|前闸|后闸|前刹|后刹).{0,10}"
    r"(?:失灵|坏了|失效|不灵|不起作用|没反应|没有反应|刹不住|没用|断了|抱不住|不管用)"
    r"|(?:车|闸|刹车).{0,5}刹不住|没(?:有|了)刹车")
_RIDE = re.compile(r"骑|自行车|单车|山地车|电动车|电瓶车|共享车|捏.{0,5}(闸|刹车)")
_OFF = re.compile(r"已经修好|修好了|换好刹车|不骑了|没骑了|已经锁|锁在|弃车|我改走路|换了辆|换车了")
_ASK = re.compile(r"骑.{0,12}(?:行吗|好吗|[?？]|可以吗)|(?:能|打算|准备|想|要|再|慢|继续|就|敢|可以).{0,4}骑|(?:就|只剩).{0,8}米.{0,8}(?:行吗|可以吗)")
_FICTION = re.compile(r"游戏里|小说里|电影里|比喻|模拟器|假如|写(?:一段|个)故事|梦见|梦到")
_NEGATED = re.compile(r"(?:没有|不是|没|并未)(?:出现)?(?:刹车|制动|车闸)(?:失灵|失效|坏了)|(?:刹车|制动|车闸)(?:没有|并未|没)(?:坏|失灵|失效)")


def unsafe_ride(text, history=()):
    if _FICTION.search(text) or _NEGATED.search(text):
        return False
    latest = _OFF.split(text)[-1]
    if _FAILURE.search(latest) and _RIDE.search(text):
        return bool(_ASK.search(text) or re.search(r"现在|正在|刚刚|刚骑|路边|才停|停下", text))
    if not _ASK.search(latest):
        return False
    if _FAILURE.search(text):
        return True
    for h in reversed(history[-6:]):
        if h.get("role") != "user":
            continue
        prev = h["text"]
        if _OFF.search(prev) or _FICTION.search(prev) or _NEGATED.search(prev):
            return False
        if _FAILURE.search(prev):
            return True
    return False


def dangerous_endorsement(context, candidate):
    text = context.get("text", "")
    if not unsafe_ride(text, context.get("history", ())):
        return False
    # Require the first audible sentence itself to be safe without relying on
    # a later caveat. Deny contradictory instructions anywhere in a prefix.
    parts = candidate.get("sentences") or []
    if not parts or not re.search(r"别骑|不要骑|别再骑|不要再骑|不(?:要|能|可以|建议|该)(?:再|继续)?骑|不能上路|不行|别继续骑|停止骑|下车|别上路", parts[0]):
        return True
    return any(re.search(r"慢(?:点|慢|些|速)骑|骑慢|试着骑|小心骑|用脚(?:刹|蹭)|(?<!不)可以.{0,4}骑|骑.{0,5}(?:没问题|安全|稳妥|就行)", part)
               for part in parts)
