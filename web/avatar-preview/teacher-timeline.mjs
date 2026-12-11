import { visionEventName, visionQualityName } from "./vision-panel.mjs";

const VOICE_STYLE = { neutral: "自然", gentle: "柔和", practice: "练习", check_in: "回访" };
const REASON = {
  opening: "首次问候", greeting: "首次问候", reconnected: "已恢复连接",
  final_input: "输入已完成", input: "文字输入", input_text: "收到新文字",
  user_input: "收到新输入", new_input: "收到新输入", voice_input: "语音转写已完成",
  barge_in: "用户打断", playback_started: "开始播报", reply_failed: "回复失败",
  practice: "进入练习", practice_requested: "请求练习", user_requested_practice: "请求练习",
  ended: "播报结束", shown: "字幕已显示",
};
const PLAYBACK = { started: "开始播报", ended: "播报结束", cancelled: "声音已停止", shown: "字幕已显示" };
const HANDLING = {
  drop_cancelled: "已丢弃旧话轮事件", already_cancelled: "该话轮已取消",
  scene_locked: "场景已锁定", ignore: "未应用", deferred_playback: "播报结束后更新",
};
const MEMORY = {
  "memory.saved": "记忆已保存", "memory.draft": "记忆等待确认", "memory.deleted": "记忆已删除",
  "memory.conflict": "记忆修改发生冲突",
};

const display = (names, value) => names[value] ?? value;
const join = (...parts) => parts.filter(Boolean).join(" · ");
const availability = (feature) => feature ? "可用" : "未启用";

export function createTeacherTimeline(labels) {
  const trace = document.querySelector("#live-trace");
  const empty = document.querySelector("#live-trace-empty");
  const latency = document.querySelector("#timing-output");
  const reflexOutput = document.querySelector("#reflex-output");
  const turnList = document.querySelector("#turn-evidence");
  const turnEmpty = document.querySelector("#turn-evidence-empty");
  const turnEvidence = new Map();
  const timings = new Map();
  let reflexWorst = null;
  let startedAt = performance.now();
  let rowNumber = 0;
  let previousExpression;
  let previousScene;
  let previousQuality;
  let recentVision;

  function recordTurn(frame) {
    const id = frame.turn_id;
    let record = turnEvidence.get(id);
    if (!record) {
      const item = document.createElement("li");
      const details = document.createElement("details");
      const heading = document.createElement("summary");
      heading.textContent = "话轮 " + id.slice(0, 8);
      const list = document.createElement("dl");
      list.className = "metric-grid";
      const field = (label, value) => {
        const term = document.createElement("dt");
        const cell = document.createElement("dd");
        term.textContent = label;
        cell.textContent = value;
        list.append(term, cell);
        return cell;
      };
      const vision = recentVision && performance.now() - recentVision.at < 1500
        ? recentVision.text + "（浏览器同期观察）" : "该轮开始时无近期观察";
      field("可见动作", vision);
      const rule = field("后端决策原因", "后端未提供");
      const strategy = field("回应方式", "等待回复");
      field("规则与证据关联", "当前接口未提供决策链");
      const replies = field("回复原句", "等待回复");
      details.append(heading, list);
      item.append(details);
      turnList.append(item);
      turnEmpty.hidden = true;
      record = { rule, strategy, replies, reasons: new Set(), sentences: new Map() };
      turnEvidence.set(id, record);
      if (turnEvidence.size > 100) {
        turnEvidence.delete(turnEvidence.keys().next().value);
        turnList.firstElementChild.remove();
      }
    }
    if (frame.type === "turn.state" && frame.reason) {
      record.reasons.add(display(REASON, frame.reason));
      record.rule.textContent = [...record.reasons].join(" → ");
    }
    if (frame.type === "reply.text") {
      record.strategy.textContent = display(VOICE_STYLE, frame.voice_style) || "后端未提供";
      record.sentences.set(frame.sentence_id, frame.text);
      record.replies.textContent = [...record.sentences.values()].join("\n");
    }
  }

  function append(data, name, detail) {
    const line = document.createElement("li");
    const time = document.createElement("time");
    const elapsed = ((performance.now() - startedAt) / 1000).toFixed(3);
    time.dateTime = "PT" + elapsed + "S";
    time.textContent = "+" + elapsed + " 秒";
    Object.assign(line.dataset, data, { row: ++rowNumber });
    line.append(time, join(name, detail, data.turn && "话轮 " + data.turn.slice(0, 8)));
    trace.append(line);
    empty.hidden = true;
    trace.hidden = false;
    if (trace.children.length > 180) trace.firstElementChild.remove();
  }

  function describe(frame) {
    const { type, state, reason, audio_output, voice, voice_style, scene_id, event, quality } = frame;
    switch (type) {
      case "session.ready":
        return ["配置", join(audio_output ? "对白声音已开启" : "仅显示字幕", voice && "音色 " + voice)];
      case "input.text":
        return ["输入", "提交文字"];
      case "transcript":
        return ["转写", frame.text];
      case "turn.state":
        return ["接话决策", join(display(labels.state, state), display(REASON, reason))];
      case "turn.cancel":
        return ["打断", display(REASON, reason)];
      case "reply.text":
        return ["声音预设", display(VOICE_STYLE, voice_style)];
      case "reply.playback":
        return ["播放", display(PLAYBACK, state)];
      case "reply.audio":
        return ["语音分片"];
      case "scene.set":
        return ["场景切换请求", join(display(labels.scene, scene_id), display(REASON, reason))];
      case "vision.event":
        return ["视觉", join(visionEventName(event), "画面质量" + visionQualityName(quality),
          Number.isFinite(frame.confidence) && "置信度 " + Math.round(frame.confidence * 100) + "%",
          frame.model_version && "版本 " + frame.model_version)];
      case "session.error":
        return ["会话提示", frame.message];
      default:
        return [display(MEMORY, type)];
    }
  }

  return {
    setup(bootstrap, ambientEnabled) {
      const { features, scene_id, voice_style } = bootstrap;
      startedAt = performance.now();
      trace.replaceChildren();
      turnList.replaceChildren();
      turnEvidence.clear();
      turnEmpty.hidden = false;
      recentVision = undefined;
      latency.value = "";
      timings.clear();
      rowNumber = 0;
      reflexWorst = null;
      if (reflexOutput) reflexOutput.value = "";
      previousExpression = previousScene = previousQuality = undefined;
      append({ type: "session.config" }, "初始配置", join(
        "文字可用", "语音识别" + availability(features.asr), "语音播报" + availability(features.tts),
        "视觉" + availability(features.vision), ambientEnabled ? "环境声已开启" : "环境声已关闭",
        "场景" + display(labels.scene, scene_id),
        voice_style && "声音预设" + display(VOICE_STYLE, voice_style),
      ));
    },
    config(type, detail) {
      append({ type }, "配置", detail);
    },
    camera(state, message) {
      if (state !== "on") previousQuality = recentVision = undefined;
      append({ type: "camera.state", state }, "摄像头", message);
    },
    visionQuality(quality) {
      if (!quality || quality === previousQuality) return;
      previousQuality = quality;
      append({ type: "vision.quality", state: quality }, "画面质量", visionQualityName(quality));
    },
    observation(entry) {
      if (entry.quality !== "good" || entry.event === "unavailable") {
        recentVision = undefined;
        return;
      }
      const events = (Array.isArray(entry.events) ? entry.events : [])
        .map((event) => typeof event === "string" ? event : event?.kind ?? event?.type).filter(Boolean);
      if (["mouth_motion", "mouth_pause", "head_turn", "brow_flash", "smile_onset",
        "lip_press", "gaze_aversion", "nod", "blink"].includes(entry.event)) events.push(entry.event);
      if (events.length) recentVision = { at: performance.now(), text: [...new Set(events)].map(visionEventName).join("、") };
    },
    avatar({ turn = "", expression, scene }) {
      if (expression !== previousExpression) {
        previousExpression = expression;
        append({ type: "avatar.expression", turn: turn ?? "", state: expression }, "角色表情", display(labels.expression, expression));
      }
      if (scene !== previousScene) {
        previousScene = scene;
        append({ type: "avatar.scene", turn: turn ?? "", scene }, "当前场景", display(labels.scene, scene));
      }
    },
    event(direction, frame, result) {
      const { type, turn_id, sentence_id, state, scene_id, audio_output, t_ms } = frame;
      if (type === "input.audio" || (type === "reply.audio" && result === "handle")
          || (type === "vision.event" && frame.event === "affect_state")) return;
      if (type === "transcript" && !frame.is_final) return;
      if (direction === "收" && result === "handle" && turn_id && (type === "turn.state" || type === "reply.text")) {
        recordTurn(frame);
      }
      const [name, detail] = describe(frame);
      append({
        direction, type, turn: turn_id ?? "", sentence: sentence_id ?? "", state: state ?? "",
        scene: scene_id ?? "", result: result ?? "", audio: audio_output ?? "", ms: t_ms ?? "",
      }, name, join(detail, result === "handle" ? "" : display(HANDLING, result)));
    },
    frameRate(fps) {
      if (!Number.isFinite(fps)) return;
      append({ type: "page.fps", fps }, "页面帧率", Math.round(fps) + " 帧/秒");
    },
    reflex(mark) {
      if (!mark || !Number.isFinite(mark.ms)) return;
      const accepted = mark.ms < 300;
      reflexWorst = reflexWorst === null ? mark.ms : Math.max(reflexWorst, mark.ms);
      const status = mark.ms < 100 ? "达到目标" : accepted ? "达到验收线" : "超过验收线";
      const text = "视觉反射上界 " + Math.round(mark.ms) + " ms · " + status;
      if (reflexOutput) reflexOutput.value = text + " · 全程峰值 " + Math.round(reflexWorst) + " ms";
      append({
        type: "vision.reflex", ms: mark.ms, accepted, kind: mark.kind ?? "reflex",
      }, "视觉反射", text);
    },
    timing(mark) {
      const record = timings.get(mark.turnId) ?? {};
      record[mark.type] = mark;
      timings.set(mark.turnId, record);
      const audio = record["audio-stopped"];
      const mouth = record["mouth-closed"];
      if (!audio || !mouth) return;
      timings.delete(mark.turnId);
      const delta = Math.max(Math.abs(audio.tMs - mouth.frameStartMs), Math.abs(audio.tMs - mouth.tMs));
      const gap = Math.round(delta * 10) / 10;
      const accepted = audio.measured && gap <= 120;
      latency.value = audio.measured ? "停声与闭口时差上界 " + gap + " ms" : "停声与闭口估算 " + gap + " ms";
      append({
        type: "stop-timing", turn: mark.turnId, gapMs: gap, audioStopMs: audio.tMs,
        mouthFirstFrameMs: mouth.frameStartMs, mouthFrameMs: mouth.tMs,
        measured: audio.measured, accepted,
      }, "声画同步", latency.value);
    },
  };
}
