from conversation.speech_text import speech_units, spoken_text


def test_em_dash_becomes_one_pause():
    assert spoken_text("我还没说完——你先别急。") == "我还没说完，你先别急。"


def test_ellipsis_becomes_one_pause():
    assert spoken_text("我想想……可能不是这样。") == "我想想，可能不是这样。"


def test_range_dash_keeps_meaning():
    assert spoken_text("大概是3—5分钟。") == "大概是3到5分钟。"


def test_negative_number_is_untouched_and_english_hyphen_becomes_space():
    # 否定号不是破折号；英文连字符不应被念成符号，拆成两个词更自然。
    assert spoken_text("温度是-3度，英文名是well-being。") == "温度是-3度，英文名是well being。"


def test_ascii_dash_range_and_units():
    assert spoken_text("大概是3-5分钟，走了2km，气温30℃。") == "大概是3到5分钟，走了2公里，气温30摄氏度。"
    assert spoken_text("成功率是50%。") == "成功率是百分之50。"


def test_ascii_double_dash_is_a_pause():
    assert spoken_text("先这样 -- 明天再说。") == "先这样，明天再说。"


def test_markdown_and_quotes_are_not_read():
    assert spoken_text("他说**“好”**") == "他说好"


def test_speech_units_cover_display_text():
    text = "我还没说完——你先别急……"
    units = speech_units(text)
    assert sum(unit["display"] for unit in units) == len(text)
    assert "".join(unit["say"] for unit in units) == spoken_text(text)
