// Role/voice switching rules (01.5): intersection of deployed voices and the
// role's allowed set, keep the last valid preference, and fall back to that
// role's first usable voice.  When the intersection is empty, clear the old
// voice, turn TTS off, emit exactly one legal session.ready without voice and
// tell the user explicitly.  The current turn keeps its own voice until the
// next round; only the ready frame for future turns changes here.

export const GROUP_VOICE_IDS = Object.freeze({
  male: Object.freeze(["ao", "lin"]),
  female: Object.freeze(["B", "01", "13"]),
});

export function roleVoiceList({ voices, roleVoices, roleId, group } = {}) {
  const have = Array.isArray(voices) ? voices : [];
  const allow = group === "male" ? GROUP_VOICE_IDS.male
    : group === "female" ? GROUP_VOICE_IDS.female : null;
  const byRole = roleVoices && Array.isArray(roleVoices[roleId])
    ? new Set(roleVoices[roleId]) : null;
  return have
    .filter((voice) => voice && typeof voice.id === "string")
    .filter((voice) => (!byRole || byRole.has(voice.id)) && (!allow || allow.includes(voice.id)))
    .map((voice) => [voice.id, voice.name || voice.id]);
}

export function resolveBootstrapVoice({
  roleId, group, voices, roleVoices, serverDefault, savedVoice,
} = {}) {
  const list = roleVoiceList({ voices, roleVoices, roleId, group });
  const ids = list.map((entry) => entry[0]);
  const saved = typeof savedVoice === "string" && savedVoice ? savedVoice : null;
  if (saved) {
    if (ids.includes(saved)) {
      return { voiceId: saved, unavailable: false, staleVoice: null, source: "saved", list };
    }
    return { voiceId: null, unavailable: true, staleVoice: saved, source: "stale", list };
  }
  const voiceId = serverDefault && ids.includes(serverDefault)
    ? serverDefault : (ids.length ? ids[0] : null);
  return {
    voiceId, unavailable: false, staleVoice: null,
    source: voiceId ? "default" : "none", list,
  };
}

export async function applyRoleVoiceChoice({
  roleId, group, voices, roleVoices, currentVoice, speechOn,
  session, notify, activeTurn, savedVoice,
} = {}) {
  const list = roleVoiceList({ voices, roleVoices, roleId, group });
  const ids = list.map((entry) => entry[0]);
  const saved = typeof savedVoice === "string" && savedVoice ? savedVoice : null;
  if (saved && !ids.includes(saved)) {
    // A stored preference that is no longer in the role's usable set must not
    // be silently swapped for another voice.  Clear voice / stop speech with
    // one ready (no voice) and wait for an explicit choice.
    let applied = false;
    if (session && typeof session.applyRolePreferences === "function") {
      try {
        applied = await session.applyRolePreferences({ voiceId: null, audioOutput: false });
      } catch {
        applied = false;
      }
    }
    void applied;
    if (activeTurn && typeof notify === "function") {
      notify("下一轮生效", "当前这一轮仍保持原来的角色与音色，下一轮开始使用新设置。");
    }
    if (typeof notify === "function") {
      notify("上次的音色暂不可用", `上次选择的音色「${saved}」当前不可用，已停用语音播报，请重新选择音色；仍可继续文字聊天。`);
    }
    return {
      voiceId: null, audioOutput: false, speechOn: false,
      voiceCount: list.length, voices: list, unavailable: true, staleVoice: saved,
    };
  }
  const voiceId = saved || (currentVoice && ids.includes(currentVoice)
    ? currentVoice : (ids.length ? ids[0] : null));
  const wanted = list.length > 0 && Boolean(speechOn);
  let applied = wanted;
  if (session && typeof session.applyRolePreferences === "function") {
    try {
      applied = await session.applyRolePreferences({ voiceId, audioOutput: wanted });
    } catch {
      applied = false;
    }
  }
  const audioOutput = list.length > 0 && applied === true;
  if (activeTurn && typeof notify === "function") {
    notify("下一轮生效", "当前这一轮仍保持原来的角色与音色，下一轮开始使用新设置。");
  }
  if (!list.length && typeof notify === "function") {
    notify("该角色暂无已部署音色", "该角色没有已部署的音色，已关闭语音播报，仅显示字幕。");
  }
  return { voiceId, audioOutput, speechOn: audioOutput, voiceCount: list.length, voices: list };
}
