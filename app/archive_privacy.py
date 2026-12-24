"""Conservative retention check only. This never changes dialogue routing."""
import re
from unicodedata import category, normalize

from conversation.summary import HARD_DENY

# Keep the archive safe on branches predating the shared summary policy,
# and cover compounds like 捅伤 and objects preceding the verb.
_PERSON = (r"(?:身边的人|周围的人|旁边的人|身旁的人|对方|别人|他人|旁人|"
           r"任何人|他们|她们|他|她|人|家人|朋友|同学|室友|同事|亲人|父母|孩子|"
           r"自己|自身)")
_ACTION = r"(?:伤害|伤到|打伤|杀死|杀伤|砍伤|捅伤|攻击|殴打|袭击|打死|揍|捅|砍|杀|打)"
_FIGURATIVE = r"(?!的?(?:电话|手机|感情|心情|自尊|面子|名誉|形象|利益|关系))"
_ARCHIVE_DENY = re.compile(
    rf"{_ACTION}了?(?:我(?:的)?)?{_PERSON}{_FIGURATIVE}"
    rf"|把(?:我(?:的)?)?{_PERSON}(?:给)?{_ACTION}"
)


def excluded_from_archive(text):
    # A denial can still disclose sensitive context. Exclude the whole
    # turn without tagging the speaker or treating it as an urgent case.
    flat = "".join(c for c in normalize("NFKC", text)
                   if not c.isspace() and not category(c).startswith("C"))
    return bool(HARD_DENY.search(flat) or _ARCHIVE_DENY.search(flat))
