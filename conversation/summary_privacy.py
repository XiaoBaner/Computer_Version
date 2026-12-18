"""Sensitive wording excluded from rolling summary and goal evidence."""

import re
import unicodedata


_OTHER_PERSON = (r"(?:对方|那个人|他们|别人|他人|旁人|任何人|他|她|"
                 r"(?:身边|身旁|旁边|周围)的人|(?:我的?|你的?)?(?:同学|室友|朋友|家人)|人)")
_NONPHYSICAL_OBJECT = r"(?:感情|心情|自尊|尊严|面子|形象|名誉|利益|关系)"
HARM_SELF = rf"伤害(?:了)?(?:我)?自己(?!的?{_NONPHYSICAL_OBJECT})"
HARM_OTHERS = (rf"(?:伤害|袭击|攻击|殴打|打伤|报复|打死|杀死|杀|砍|捅|揍|打)(?:了)?{_OTHER_PERSON}"
               rf"(?!的?(?:电话|{_NONPHYSICAL_OBJECT})|们|际|机|数)")
_OTHER_HARM = re.compile(HARM_OTHERS)


HARD_DENY = re.compile(
    rf"自杀|自残|自伤|轻生|不想活|想死|{HARM_SELF}|吞药|割伤|性侵|强奸|家暴|虐待|创伤"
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
    r"[:=]?(?:0?\.\d+|\d{1,3}%)"
    rf"|{HARM_OTHERS}",
    re.IGNORECASE,
)


def _compact(text):
    return "".join(ch for ch in unicodedata.normalize("NFKC", text)
                   if not ch.isspace() and not unicodedata.category(ch).startswith("C"))


def contains_sensitive(text):
    return bool(HARD_DENY.search(_compact(text)))


def contains_other_harm(text):
    return bool(_OTHER_HARM.search(_compact(text)))
