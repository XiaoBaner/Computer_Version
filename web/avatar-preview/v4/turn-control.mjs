// 播报控制动作（01.2 第 1 条 / T008）。
//
// “停止回答”只关当前输出：调用 session.interrupt('barge_in', turn)，绝不
// 改变麦克风意图、不开麦也不关麦。自动监听时额外进入一次 forceListen，
// 交给调用方的同步状态更新函数处理；手动模式下完全不动麦克风状态。

export function stopAnswer({ autoListen = false, session = null, onForceListen = null } = {}) {
  if (autoListen && typeof onForceListen === "function") onForceListen();
  if (session && typeof session.interrupt === "function") {
    session.interrupt("barge_in", session.getActiveTurn?.());
  }
  return Boolean(autoListen);
}
