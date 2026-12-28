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

// The voice list can change while the page remains connected. Prefer the
// voice actually used by the current role; retain its identity through an
// outage even when it was the unsaved default. Recovery never opts into audio.
export function resolveRefreshedVoice({
  data, roleId, group, currentVoice, savedVoice, staleVoice, speechOn, rejected,
}) {
  const ready = data.features?.tts === true;
  const resolved = resolveBootstrapVoice({
    roleId, group, voices: ready ? data.voices : [], roleVoices: data.role_voices,
    savedVoice: currentVoice || savedVoice || staleVoice, serverDefault: data.voice,
  });
  if (rejected && !currentVoice) return { voiceId: null, staleVoice: null, speechOn: false };
  return {
    voiceId: resolved.voiceId, staleVoice: resolved.staleVoice,
    speechOn: Boolean(speechOn && currentVoice && currentVoice === resolved.voiceId),
  };
}

// Only return local messages. Provider details never belong in the UI.
export function voiceServiceIssue(status) {
  if (!status || status.ready === true) return "";
  if (status.reason === "cloud_billing_restricted") return "云端语音因计费限制暂停。请检查云服务账户的账单和余额，恢复后重新检查。";
  if (status.reason === "cloud_voice_unavailable") return "当前云端音色在这个语音空间不可用。请核对音色配置后重新检查。";
  if (status.reason === "cloud_probe_failed") return "云端语音合成测试未通过。请稍后重新检查。";
  if (status.reason === "cloud_not_configured") return "云端语音尚未配置，请检查语音服务设置。";
  if (status.reason === "no_voices") return "语音服务没有可用的音色配置。";
  return "";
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
