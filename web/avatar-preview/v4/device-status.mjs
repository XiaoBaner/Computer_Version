// Shared capability matrix for the main dock and the settings window.
// A single source of truth keeps the visible label, concise reason and
// recovery entry identical on both surfaces.
const labelCam = (state) => (
  state === 'requesting' ? '正在打开'
    : state === 'ready' ? '摄像头就绪'
      : state === 'on' ? '摄像头开'
        : state === 'stopping' ? '正在关闭'
          : state === 'denied' ? '权限被拒'
            : state === 'no-device' ? '无摄像头'
              : state === 'unsupported' ? '不支持'
                : state === 'insecure-context' ? '需 HTTPS'
                  : state === 'disconnected' ? '已断开'
                    : state === 'error' ? '打不开' : '摄像头关'
);

export function buildDeviceMatrix(facts = {}) {
  const {
    connected = false,
    ended = false,
    features = {},
    micOptionHidden = false,
    camOptionHidden = false,
    insecureContext = false,
    hasMediaDevices = true,
    micOn = false,
    camOn = false,
    autoListen = false,
    halfLabel = '',
    cameraState = 'off',
    speechOn = false,
    ttsOn = false,
    roleName = '当前角色',
    roleVoicesCount = 0,
  } = facts;
  const feats = features || {};

  const micAvailable = !!(connected && !ended && feats.asr && !micOptionHidden);
  let micLabel;
  let micReason = '';
  if (micAvailable) {
    micLabel = autoListen && halfLabel ? halfLabel : (micOn ? '麦克风开' : '麦克风关');
  } else {
    micLabel = '麦克风不可用';
    if (ended) micReason = '会话已结束，请开始新对话。';
    else if (!connected) micReason = '尚未连接会话，连接恢复后可再试。';
    else if (!feats.asr) micReason = '当前会话未开启语音识别，仍可继续文字输入。';
    else if (insecureContext) micReason = '当前页面不是安全连接，浏览器不允许使用麦克风。';
    else if (micOptionHidden) micReason = '当前浏览器不支持麦克风采集，仍可继续文字输入。';
    else micReason = '麦克风当前不可用，仍可继续文字输入。';
  }

  const camAvailable = !!(connected && !ended && feats.vision !== false && !camOptionHidden);
  let camLabel;
  let camReason = '';
  if (camAvailable) {
    camLabel = labelCam(cameraState);
  } else {
    camLabel = '摄像头不可用';
    if (ended) camReason = '会话已结束，请开始新对话。';
    else if (!connected) camReason = '尚未连接会话，连接恢复后可再试。';
    else if (feats.vision === false) camReason = '当前会话未开启摄像头视觉，仍可继续文字输入。';
    else if (insecureContext) camReason = '当前页面不是安全连接，浏览器不允许使用摄像头。';
    else if (!hasMediaDevices || camOptionHidden) camReason = '当前浏览器不支持摄像头，或未检测到可用摄像头。';
    else camReason = '摄像头当前不可用，仍可继续文字输入。';
  }

  const speakAvailable = !!(connected && !ended && ttsOn && roleVoicesCount > 0);
  let speakLabel;
  let speakReason = '';
  if (!ttsOn) speakLabel = '语音不可用';
  else if (roleVoicesCount === 0) speakLabel = roleName + '暂时只能用文字回复';
  else speakLabel = speechOn ? '播报开' : '播报关';
  if (!speakAvailable) {
    if (ended) speakReason = '会话已结束，请开始新对话。';
    else if (!connected) speakReason = '尚未连接会话，连接恢复后可再试。';
    else if (!ttsOn) speakReason = '当前会话未开启语音播报，仍可继续文字对话。';
    else if (roleVoicesCount === 0) speakReason = '当前角色没有已部署的音色，不会用其它角色的声音代替，仍可继续文字对话。';
    else speakReason = '语音当前不可用，仍可继续文字对话。';
  }

  const entry = (kind, title, available, label, reason) => ({
    kind, title, available: !!available, label, reason: reason || '',
    recovery: available ? '' : '重新检查',
  });
  return {
    mic: entry('mic', '麦克风', micAvailable, micLabel, micReason),
    cam: entry('cam', '摄像头', camAvailable, camLabel, camReason),
    speak: entry('speak', '语音播报', speakAvailable, speakLabel, speakReason),
  };
}
