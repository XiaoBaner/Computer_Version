"""Sensitive wording excluded from rolling summary and goal evidence."""

import re
import unicodedata


HARD_DENY = re.compile(
    r"自杀|自残|自伤|轻生|不想活|想死|伤害(?:我)?自己|吞药|割伤|性侵|强奸|家暴|虐待|创伤"
    r"|诊断|确诊|抑[郁鬱](?:症|障碍)|双相|焦虑(?:症|障碍)|人格障碍|精神病|强迫症"
    r"|躁[郁鬱]症|惊恐障碍|精神分裂症|PTSD"
    r"|处方|医嘱|剂量|毫克|吃药|服药|服用|用药|停药|换药|加量|减量|药片|药粒"
    r"|吃的药|服的药|开的药|药量|药物治疗|胰岛素|安眠药|抗抑郁|抗焦虑"
    r"|褪黑素|氟西汀|舍曲林|地西泮|阿普唑仑|阿司匹林|布洛芬"
    r"|(?:\d+(?:\.\d+)?|[一二两三四五六七八九十半])(?:片|粒|颗|丸|毫克|毫升|mg|ml)"
    r"|表情|摄像头|镜头|检测到|识别到|置信度|标签|model_version|(?<![a-z])FER(?![a-z])"
    r"|你看起来|看起来你|你的脸色|你的眼神|从脸上"
    r"|(?:眼神|目光|视线|脸色|神情).{0,12}(?:心虚|撒谎|说谎|暴露|看出|就知道)"
    r"|(?:neutral|happiness|surprise|sadness|anger|disgust|fear|contempt)"
    r"[:=]?(?:0?\.\d+|\d{1,3}%)",
    re.IGNORECASE,
)


def contains_sensitive(text):
    compact = "".join(ch for ch in unicodedata.normalize("NFKC", text)
                      if not ch.isspace() and not unicodedata.category(ch).startswith("C"))
    return bool(HARD_DENY.search(compact))
