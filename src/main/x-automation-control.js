// X の自動化機能への同意（ADR 0013）と、アカウントの停止状態（ADR 0014）を Main でまとめて持ち、
// 変わったらすべてのウィンドウ（メイン画面・ウィジェット）と X のページ（WebView）に知らせる。
// X のページの preload は、ここが「操作してよい」と知らせるまで、新着ボタンなどを押さない。
function createXAutomationControl({
  store,
  sendToWindows = () => {},
  // partition: そのアカウントの X のページだけに知らせる。null ならすべての X のページ
  notifyPages = () => {},
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  // 画面が同意の有無を知らせるまでは、X のページの操作を許さない
  let enabled = false;
  const expiryTimers = new Map();

  function broadcastPause(change) {
    sendToWindows('x-account-pause-changed', { entries: store.snapshot(), change });
  }

  // 一時停止が終わったら、そのアカウントの X のページにも知らせる（画面はそれぞれの時計で再開する）
  function scheduleExpiry(partition) {
    clearTimer(expiryTimers.get(partition));
    expiryTimers.delete(partition);
    const until = store.untilOf(partition);
    if (until === null) return;
    expiryTimers.set(partition, setTimer(() => {
      expiryTimers.delete(partition);
      notifyPages(partition);
    }, Math.max(0, until - now()) + 1000));
  }

  return {
    isEnabled: () => enabled,
    allowsPage: partition => enabled && !store.isPaused(partition),
    setEnabled(value) {
      const next = value === true;
      if (next === enabled) return false;
      enabled = next;
      sendToWindows('x-automation-changed', { enabled });
      notifyPages(null);
      return true;
    },
    // 画面の起動時: v2.6.3 までの画面の記録を引き継ぎ、今の停止状態を返す
    load(legacy = null) {
      const before = store.snapshot();
      if (legacy !== null && store.importLegacy(legacy)) {
        Object.keys(store.snapshot()).filter(partition => !before[partition]).forEach(partition => {
          scheduleExpiry(partition);
          broadcastPause({ kind: 'paused', partition });
          notifyPages(partition);
        });
      }
      return store.snapshot();
    },
    pause(partition, reason, { operation = null } = {}) {
      if (!store.pause(partition, reason, { operation })) return false;
      scheduleExpiry(partition);
      broadcastPause({ kind: 'paused', partition });
      notifyPages(partition);
      return true;
    },
    resume(partition) {
      if (!store.resume(partition)) return false;
      scheduleExpiry(partition);
      broadcastPause({ kind: 'resumed', partition });
      notifyPages(partition);
      return true;
    },
    // 前回の起動中に始まった一時停止の終わりを予約する
    start() {
      Object.keys(store.snapshot()).forEach(scheduleExpiry);
    },
  };
}

module.exports = { createXAutomationControl };
