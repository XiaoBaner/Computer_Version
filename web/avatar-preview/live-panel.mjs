import { createTeacherTimeline } from "./teacher-timeline.mjs";

export function createLivePanel({ submit, interrupt, reconnect, setVoice, setVoiceId, setSceneLock, labels }) {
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
  const history = document.querySelector("#conversation-history");
  const replies = document.querySelector("#conversation-replies");
  const timeline = createTeacherTimeline(labels);
  let tts = false;
  let online = false;
  let voiceRequest = 0;
  let changingVoice = false;

  function syncControls() {
    send.disabled = !online || changingVoice;
    speech.disabled = !online || !tts || changingVoice;
    voice.disabled = speech.disabled;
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

  document.querySelector("#conversation-form").addEventListener("submit", (event) => {
    event.preventDefault();
    if (changingVoice) return;
    const value = input.value;
    if (submit(value) && input.value === value) input.value = "";
  });
  stop.addEventListener("click", interrupt);
  retry.addEventListener("click", reconnect);
  memoryToggle?.addEventListener("click", () => {
    if (!memory) return;
    memory.hidden = !memory.hidden;
    memoryToggle.setAttribute("aria-expanded", String(!memory.hidden));
  });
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
    setup(bootstrap, ambientEnabled) {
      tts = Boolean(bootstrap.features.tts);
      voice.replaceChildren(...(bootstrap.voices ?? []).map(({ id, name }) => new Option(name, id)));
      if (bootstrap.voice) voice.value = bootstrap.voice;
      voiceOption.hidden = !tts || voice.options.length === 0;
      speech.checked = false;
      lock.checked = false;
      if (memoryToggle) memoryToggle.hidden = !bootstrap.features.memory;
      memoryToggle?.setAttribute("aria-expanded", "false");
      if (memory) memory.hidden = true;
      history.hidden = true;
      replies.replaceChildren();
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
      retry.hidden = state !== "offline";
      syncControls();
    },
    view(view, activeTurn) {
      const text = view.transcript ? "你的输入 · " + view.transcript : "";
      if (transcript.textContent !== text) transcript.textContent = text;
      transcript.hidden = !view.transcript;
      stop.disabled = !view.connected || !activeTurn;
      timeline.avatar(view);
    },
    reply(text) {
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
