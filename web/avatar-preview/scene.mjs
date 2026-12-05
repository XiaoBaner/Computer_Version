function mountRain(room, windowImage) {
  const rain = document.createElement("div");
  rain.className = "stage-rain";
  rain.setAttribute("aria-hidden", "true");
  // Reuse the transparency of the window artwork to keep rain off the walls.
  rain.style.maskImage = windowImage;
  const dropCount = 24;
  for (let index = 0; index < dropCount; index += 1) {
    const drop = document.createElement("span");
    drop.className = "stage-rain-drop";
    const duration = 1.15 + Math.random() * 1.1;
    drop.style.left = `${-1 + Math.random() * 19}%`;
    drop.style.setProperty("--rain-length", `${6 + Math.random() * 8}px`);
    drop.style.setProperty("--rain-opacity", 0.48 + Math.random() * 0.29);
    drop.style.setProperty("--rain-duration", `${duration}s`);
    drop.style.setProperty("--rain-delay", `${-duration * index / dropCount}s`);
    rain.append(drop);
  }
  room.append(rain);
}

export function mountScene({
  room, toggle, ambientPreset, ambientVolume, status, config, manifestUrl, onAmbientChange = () => {},
}) {
  const url = (path) => new URL(path, manifestUrl).href;
  const windowImage = "url(" + url(config.window) + ")";
  room.style.backgroundImage = windowImage + ", url(" + url(config.room) + ")";
  for (const [name, preset] of Object.entries(config.presets)) {
    const overlay = document.createElement("div");
    overlay.className = "stage-light";
    overlay.dataset.light = name;
    overlay.style.backgroundImage = "url(" + url(preset.lighting) + ")";
    room.append(overlay);
  }
  mountRain(room, windowImage);

  const presets = new Map(Object.entries(config.presets));
  if (config.rainAmbience) presets.set("rain", config.rainAmbience);
  for (const [name, preset] of presets) ambientPreset.add(new Option(preset.ambientLabel, name));

  const tracks = new Map();
  let context;
  let scene = "default";
  let weather = "clear";
  let selectedTrack = scene;
  let playing = false;
  let pauseTimer;
  let soundRequest = 0;

  function showPlayingTrack() {
    const text = "正在播放 · " + presets.get(selectedTrack).ambientLabel;
    status.textContent = text;
    status.hidden = false;
    onAmbientChange(true, text);
  }

  function chooseTrack(duration) {
    const automatic = weather === "rain" && presets.has("rain") ? "rain" : scene;
    const next = presets.has(ambientPreset.value) ? ambientPreset.value : automatic;
    if (next === selectedTrack) return;
    selectedTrack = next;
    fade(duration);
    if (playing) showPlayingTrack();
  }

  function fade(duration) {
    if (!context) return;
    const now = context.currentTime;
    const volume = ambientVolume.valueAsNumber / 100;
    for (const [name, { gain }] of tracks) {
      const target = playing && name === selectedTrack ? presets.get(name).gain * volume : 0;
      const current = gain.gain.value;
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(current, now);
      gain.gain.linearRampToValueAtTime(target, now + Math.max(duration, 20) / 1000);
    }
  }

  async function start() {
    if (!context) {
      context = new AudioContext();
      for (const [name, preset] of presets) {
        const audio = new Audio(url(preset.ambient));
        audio.loop = true;
        const gain = context.createGain();
        gain.gain.value = 0;
        context.createMediaElementSource(audio).connect(gain).connect(context.destination);
        tracks.set(name, { audio, gain });
      }
    }
    await Promise.all([context.resume(), ...[...tracks.values()].map(({ audio }) => audio.play())]);
  }

  toggle.addEventListener("change", async () => {
    const request = ++soundRequest;
    clearTimeout(pauseTimer);
    status.hidden = true;
    if (!toggle.checked) {
      playing = false;
      fade(160);
      pauseTimer = setTimeout(() => {
        for (const { audio } of tracks.values()) audio.pause();
      }, 185);
      onAmbientChange(false, "环境声已关闭");
      return;
    }
    try {
      await start();
      if (request !== soundRequest) return;
      playing = true;
      fade(240);
      showPlayingTrack();
    } catch {
      if (request !== soundRequest) return;
      playing = false;
      toggle.checked = false;
      fade(20);
      for (const { audio } of tracks.values()) audio.pause();
      status.textContent = "环境声暂时无法播放";
      status.hidden = false;
      onAmbientChange(false, status.textContent);
    }
  });
  ambientPreset.addEventListener("change", () => chooseTrack(260));
  ambientVolume.addEventListener("input", () => fade(90));
  toggle.disabled = ambientPreset.disabled = ambientVolume.disabled = false;

  return {
    update(nextScene, duration) {
      scene = nextScene;
      chooseTrack(duration);
    },
    setWeather(nextWeather) {
      weather = nextWeather;
      chooseTrack(360);
    },
  };
}
