// 麦克风意图模式（01.2 第 1 条 / T001–T002）。
//
// live.mjs 用它维护"用户意图"这一层状态：
//   * 用户点关麦：同步锁定 manualOff、取消自动监听（autoSuspended），
//     只有新的显式开启（再点开麦，或把设置里的自动监听重新打开）才能解除；
//   * 设置再次下发同一个 autoListen=true（例如改音量）不会重新打开麦克风；
//   * 权限被拒不算用户主动关麦，但自动监听不会再自动申请（不自动重试）；
//   * 渲染函数只读取快照，不在这里申请权限或派发 change。
export function createMicMode({ autoPref = false } = {}) {
  let pref = autoPref === true;
  let suspended = false;
  let manualOff = false;
  let permission = "unknown";
  let forceListen = false;

  function snapshot() {
    return {
      autoPref: pref,
      autoSuspended: suspended,
      autoListen: pref && !suspended,
      manualOff,
      permission,
      forceListen,
    };
  }

  /** 设置面板下发 autoListen；与上次值不同才算显式开关。 */
  function applySetting(value) {
    const incoming = value === true;
    const explicit = incoming !== pref;
    pref = incoming;
    if (explicit) {
      suspended = false;
      if (incoming) {
        permission = "unknown";
        manualOff = false;
        forceListen = false;
      }
    }
    return snapshot();
  }

  /** 用户点击麦克风（开/关）。关闭时取消自动监听；开启时解除锁定。 */
  function userIntent(on) {
    if (on) {
      manualOff = false;
      suspended = false;
    } else {
      manualOff = true;
      suspended = true;
      forceListen = false;
    }
    return snapshot();
  }

  function permissionOk() {
    permission = "granted";
    manualOff = false;
    return snapshot();
  }

  function permissionDenied() {
    permission = "denied";
    return snapshot();
  }

  function setForceListen(value) {
    forceListen = value === true;
    return snapshot();
  }

  /** 渲染/同步层判断：现在是否应该自动打开麦克风。 */
  function shouldAutoEnable({ asrAvailable = false, connected = false, wantMic = false, micOn = false } = {}) {
    return Boolean(
      pref && !suspended && asrAvailable && connected && wantMic
      && !manualOff && permission !== "denied" && !micOn,
    );
  }

  return {
    snapshot,
    applySetting,
    userIntent,
    permissionOk,
    permissionDenied,
    setForceListen,
    shouldAutoEnable,
    get autoListen() { return pref && !suspended; },
  };
}
