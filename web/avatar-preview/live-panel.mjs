import { createTeacherTimeline } from "./teacher-timeline.mjs";

export function createLivePanel({ submit, interrupt, reconnect, setVoice, setVoiceId, setSceneLock, labels, userMode = false }) {
  const input = document.querySelector("#conversation-input");
  const send = document.querySelector("#send-text");
  const stop = document.querySelector("#interrupt");
  const retry = document.querySelector("#reconnect");
  const memoryToggle = document.querySelector("#memory-toggle");
  const memory = document.querySelector("#memory-manager");
  const speech = document.querySelector("#speech-output");
  const voiceOption = document.querySelector("#voice-option");
  const voice = document.querySelector("#voice-select");
  const lock = document.querySelector("#scene-lock");
  const status = document.querySelector("#connection-status");
  const transcript = document.querySelector("#transcript");
  const transcriptRow = document.querySelector("#transcript-row");
  const transcriptStatus = document.querySelector("#transcript-status");
  const replyProgress = document.querySelector("#reply-progress");
  const explanation = document.querySelector("#reply-explanation");
  const history = document.querySelector("#conversation-history");
  const end = document.querySelector("#end-session");
  const replies = document.querySelector("#conversation-replies");
  const transportStatus = document.querySelector("#transport-status");
  const transportVersion = document.querySelector("#transport-version");
  const transportVision = document.querySelector("#transport-vision");
  const voiceAsr = document.querySelector("#voice-asr");
  const voiceTts = document.querySelector("#voice-tts");
  const voicePlayback = document.querySelector("#voice-playback");
  const timeline = createTeacherTimeline(labels);
  let tts = false;
  let online = false;
  let voiceRequest = 0;
  let changingVoice = false;
  let explainedTurn;

  function syncControls() {
    send.disabled = !online || changingVoice;
    speech.disabled = !online || !tts || changingVoice;
    voice.disabled = speech.disabled;
    const playbackMode = speech.checked ? "语音与字幕" : "仅字幕";
    if (voicePlayback.textContent !== playbackMode) voicePlayback.textContent = playbackMode;
  }

  async function changeVoice(value) {
    const request = ++voiceRequest;
    changingVoice = true;
    syncControls();
    try {
      const enabled = await setVoice(value);
      if (request === voiceRequest) speech.checked = Boolean(enabled);
    } finally {
      if (request === voiceRequest) {
        changingVoice = false;
        syncControls();
      }
    }
  }

  function setMemoryOpen(open) {
    memory.hidden = !open;
    memoryToggle.setAttribute("aria-expanded", String(open));
  }

  document.querySelector("#conversation-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (changingVoice) return;
    const value = input.value;
    if (submit(value) && input.value === value) input.value = "";
  });
  stop.addEventListener("click", interrupt);
  retry.addEventListener("click", reconnect);
  memoryToggle.addEventListener("click", () => setMemoryOpen(memory.hidden));
  speech.addEventListener("change", async () => {
    await changeVoice(speech.checked);
  });
  voice.addEventListener("change", () => setVoiceId(voice.value));
  lock.addEventListener("change", () => {
    setSceneLock(lock.checked);
    timeline.config("scene.lock", lock.checked ? "场景已锁定" : "场景已解锁");
  });

  return {
    timeline,
    openMemory: () => setMemoryOpen(true),
    setup(bootstrap, ambientEnabled) {
      tts = Boolean(bootstrap.features.tts);
      voice.replaceChildren(...(bootstrap.voices ?? []).map(({ id, name }) => new Option(name, id)));
      if (bootstrap.voice) voice.value = bootstrap.voice;
      voiceOption.hidden = !tts || voice.options.length === 0;
      speech.checked = false;
      lock.checked = false;
      memoryToggle.hidden = !bootstrap.features.memory;
      setMemoryOpen(false);
      history.hidden = true;
      replies.replaceChildren();
      transcript.textContent = "";
      transcriptRow.hidden = true;
      transcriptStatus.hidden = true;
      replyProgress.hidden = true;
      replyProgress.textContent = "";
      explanation.hidden = true;
      explanation.open = false;
      explainedTurn = undefined;
      transportVersion.textContent = bootstrap.v === undefined ? "—" : `v${bootstrap.v}`;
      transportVision.textContent = bootstrap.features.vision_revision ?? "—";
      voiceAsr.textContent = bootstrap.features.asr ? "可用" : "未启用";
      voiceTts.textContent = tts ? "可用" : "未启用";
      voiceRequest += 1;
      changingVoice = false;
      syncControls();
      timeline.setup(bootstrap, ambientEnabled);
    },
    connection(state, message) {
      online = state === "online";
      status.dataset.state = state;
      const text = message ?? (online ? "会话已连接" : "正在连接会话");
      if (status.textContent !== text) status.textContent = text;
      const transport = online ? `${location.protocol === "https:" ? "WSS" : "WS"} · ${text}` : text;
      if (transportStatus.textContent !== transport) transportStatus.textContent = transport;
      retry.hidden = state !== "offline";
      if (userMode) end.disabled = state === "ended";
      if (state === "ended") {
        input.value = "";
        transcript.textContent = "";
        transcriptRow.hidden = true;
        replyProgress.hidden = true;
        explanation.hidden = true;
        setMemoryOpen(false);
      }
      syncControls();
    },
    view(view, activeTurn) {
      const text = view.transcript || "";
      const changed = transcript.textContent !== text;
      const follow = transcriptRow.hidden || transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 16;
      if (changed) transcript.textContent = text;
      transcriptRow.hidden = !text;
      if (changed && follow) transcript.scrollTop = transcript.scrollHeight;
      transcriptStatus.hidden = !view.transcriptDraft;
      const progress = view.replyProgress;
      const sentence = progress?.current ? `第 ${progress.current} 句 · 已收到 ${progress.received} 句` : "";
      const visible = progress?.received > 1 && (progress.current > 0 || progress.interrupted);
      const progressText = visible ? (progress.interrupted ? ["已打断", sentence].filter(Boolean).join(" · ") : sentence) : "";
      if (replyProgress.textContent !== progressText) replyProgress.textContent = progressText;
      replyProgress.hidden = !progressText;
      if (userMode) {
        const turn = progress?.current ? progress.turn : undefined;
        if (turn !== explainedTurn) explanation.open = false;
        explanation.hidden = !turn;
        explainedTurn = turn;
      }
      stop.disabled = !view.connected || !activeTurn;
      timeline.avatar(view);
    },
    reply(text) {
      if (userMode) return;
      const line = document.createElement("li");
      line.textContent = text;
      replies.append(line);
      history.hidden = false;
      if (replies.children.length > 180) replies.firstElementChild.remove();
    },
    recoverDraft(texts) {
      if (texts.length) input.value = [...texts, input.value].filter(Boolean).join(" ").slice(0, input.maxLength);
    },
  };
}
