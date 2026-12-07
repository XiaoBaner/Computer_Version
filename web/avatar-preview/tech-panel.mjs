// 答辩版的“技术解读”：把链路、当前观测和这一轮的决策放在一屏里。
//
// 数据只来自已有的协议事件与视觉过程量，不新增协议字段，也不做推断：
//   - turn.state.reason / reply.text.voice_style / scene.set.scene_id 是后端已经做出的决定
//   - affect_state.affect 是 52 维动作直算的效价/唤醒与置信度
// 页面上“看到”只复述这些值；“用途/不做什么”是项目当前实现的说明，不是模型自述。

const STATE = {
  ready: "准备", listening: "倾听", waiting: "留白", preparing: "准备回应",
  speaking: "回应", interrupted: "被打断", closing: "收尾",
};
const REASON = {
  opening: "首次问候", greeting: "首次问候", reconnected: "已恢复连接",
  final_input: "输入已完成", input: "文字输入", input_text: "收到新文字",
  user_input: "收到新输入", new_input: "收到新输入", voice_input: "语音转写完成",
  barge_in: "用户打断", playback_started: "开始播报", reply_failed: "回复失败",
  practice: "进入练习", practice_requested: "请求练习", ended: "播报结束",
  shown: "字幕已显示", listen: "回到默认",
};
const STYLE = { neutral: "自然", gentle: "柔和", practice: "练习", check_in: "回访" };
const SCENE = { default: "默认", quiet: "安静", practice: "练习" };
const EXPRESSION = {
  neutral: "自然", attentive: "专注", concern: "克制关切", thoughtful: "思考",
  clarify: "澄清", relief: "轻微舒展", interrupted: "收住",
};
const ACTION = {
  mouth_motion: "嘴部动作", mouth_pause: "嘴部停顿", head_turn: "转头",
  brow_flash: "抬眉", smile_onset: "微笑开始", lip_press: "抿唇",
  gaze_aversion: "移开视线", nod: "点头", blink: "眨眼",
};
const AFFECT_MIN_CONFIDENCE = 0.2;
const ACTION_TTL_MS = 2000;

const percent = (value) => `${Math.round(Math.max(0, Math.min(1, value)) * 100)}%`;
const signed = (value) => `${value > 0 ? "+" : ""}${value.toFixed(2)}`;
const short = (text, limit = 42) => {
  const value = String(text ?? "").trim();
  return value.length > limit ? value.slice(0, limit) + "…" : value;
};

export function createTechPanel() {
  const panel = document.querySelector("#tech-panel");
  const mode = document.querySelector("#tech-mode");
  const cameraStep = document.querySelector("#tech-camera");
  const featuresStep = document.querySelector("#tech-features");
  const replyStep = document.querySelector("#tech-reply");
  const seen = document.querySelector("#tech-seen");
  const heard = document.querySelector("#tech-heard");
  const turn = document.querySelector("#tech-turn");
  const style = document.querySelector("#tech-style");
  const note = document.querySelector("#tech-note");

  let cameraOn = false;
  let labelText = "";
  let affectText = "";
  let actionText = "";
  let actionAt = 0;
  let actionTimer;
  let styleText = "";
  let sceneText = "";

  function renderSeen() {
    const parts = [];
    if (labelText) parts.push(labelText);
    if (affectText) parts.push(affectText);
    if (actionText && performance.now() - actionAt < ACTION_TTL_MS) parts.push("动作 " + actionText);
    seen.textContent = parts.length ? parts.join(" · ")
      : cameraOn ? "等待面部动作" : "摄像头未开启";
  }

  function setAction(text) {
    actionText = text;
    actionAt = performance.now();
    clearTimeout(actionTimer);
    actionTimer = setTimeout(renderSeen, ACTION_TTL_MS + 20);
    renderSeen();
  }

  function renderStyle() {
    style.textContent = [...(styleText ? [styleText] : []), ...(sceneText ? ["场景 " + sceneText] : [])]
      .join(" · ") || "—";
  }

  return {
    setup(bootstrap) {
      const features = bootstrap.features ?? {};
      mode.textContent = features.vision
        ? features.asr ? "本机视觉 · 本机识别" : "本机视觉"
        : "视觉未启用";
      mode.title = [
        features.vision && "摄像头推理在本机浏览器完成",
        features.asr && "语音识别在本机 FunASR",
        features.tts && "语音合成走实验室 TTS",
      ].filter(Boolean).join("；");
      replyStep.textContent = features.tts ? "文字 + 语音" : "文字 + 字幕";
      cameraStep.textContent = "未开启";
      featuresStep.textContent = "等待画面";
      seen.textContent = "—";
      heard.textContent = "—";
      turn.textContent = "等待第一轮";
      style.textContent = "—";
      note.textContent = "画面只在本机推理；证据不足时显示“未判定”，不硬猜。";
      cameraOn = false;
      labelText = affectText = actionText = styleText = sceneText = "";
      featuresStep.parentElement.dataset.state = "";
      cameraStep.parentElement.dataset.state = "";
    },

    camera(state, message = "") {
      cameraOn = state === "on";
      cameraStep.textContent = state === "on" ? "已开启"
        : state === "starting" ? "打开中" : message || "未开启";
      cameraStep.parentElement.dataset.state = cameraOn ? "on" : "";
      if (!cameraOn) {
        labelText = affectText = actionText = "";
        featuresStep.textContent = "等待画面";
        featuresStep.parentElement.dataset.state = "";
        renderSeen();
      }
    },

    observation(entry) {
      if (!cameraOn || !entry) return;
      if (entry.event === "affect_state" && entry.affect) {
        const affect = entry.affect;
        if (!Number.isFinite(affect.valence) || !Number.isFinite(affect.arousal) ||
            !Number.isFinite(affect.confidence)) return;
        const weak = affect.confidence < AFFECT_MIN_CONFIDENCE;
        affectText = `效价 ${signed(affect.valence)} · 唤醒 ${percent(affect.arousal)} · 置信 ${
          percent(affect.confidence)}`;
        featuresStep.textContent = `52 维 · ${entry.quality === "good" ? "质量好" : "质量偏低"}`;
        featuresStep.parentElement.dataset.state = "on";
        note.textContent = weak
          ? "当前证据不足（置信度低于 20%），只展示，不参与回应。"
          : "画面只在本机推理；动作决定语气，语音/文字决定内容。";
        renderSeen();
        return;
      }
      if (entry.event === "model_result" && Array.isArray(entry.labels) && entry.labels.length) {
        const top = entry.labels[0];
        labelText = `表情 ${top.label_id} ${percent(top.score)}`;
      }
      const kinds = [];
      if (ACTION[entry.event]) kinds.push(entry.event);
      if (Array.isArray(entry.events)) {
        for (const event of entry.events) {
          const kind = typeof event === "string" ? event : event?.kind ?? event?.type;
          if (ACTION[kind] && !kinds.includes(kind)) kinds.push(kind);
        }
      }
      if (kinds.length) setAction(kinds.map((kind) => ACTION[kind]).join("、"));
      else renderSeen();
    },

    event(frame, result) {
      if (result !== "handle" || !frame) return;
      switch (frame.type) {
        case "transcript":
          if (frame.is_final === false) return;
          heard.textContent = "语音/文字：" + short(frame.text, 56);
          break;
        case "turn.state": {
          const state = STATE[frame.state] ?? frame.state;
          const why = frame.reason ? " · " + (REASON[frame.reason] ?? frame.reason) : "";
          const expression = frame.expression && EXPRESSION[frame.expression]
            ? ` · 表情 ${EXPRESSION[frame.expression]}` : "";
          turn.textContent = state + why + expression;
          break;
        }
        case "reply.text":
          styleText = STYLE[frame.voice_style] ?? frame.voice_style ?? "";
          renderStyle();
          break;
        case "scene.set":
          sceneText = SCENE[frame.scene_id] ?? frame.scene_id ?? "";
          renderStyle();
          break;
        default:
          break;
      }
    },

    show(visible = true) {
      panel.hidden = !visible;
    },
  };
}
