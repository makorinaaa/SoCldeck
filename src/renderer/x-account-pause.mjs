// X がアカウントの制限や本人確認を求めたときの停止状態を、この画面で参照するための写し。
// - 回数制限（429）: 機能ごと・15分ごとの制限なので、15分「一時停止」して自動で再開する
// - ロック・本人確認・投稿の上限: 利用者が X で確認して「再開」を押すまで「停止」する（再起動しても停止のまま）
// 停止状態は Main が持ち（src/main/x-account-pause.js）、止めたり再開したりすると全ウィンドウに知らせる。
// この写しは、Main から受け取った状態を replace で入れ替えるだけで、自分では保存しない。
const LEGACY_STORAGE_KEY = 'socialdeck_x_paused';
const RATE_LIMIT_PAUSE_MS = 15 * 60 * 1000;
const REASONS = new Set(['locked', 'rate-limit', 'post-limit']);

function describeXPauseReason(reason, { operation = null } = {}) {
  if (reason === 'locked') return 'X でアカウントのロック・本人確認が表示されました';
  if (reason === 'rate-limit') return `X の${operation ? ` ${operation} で` : ''}回数制限（429）が返されました`;
  if (reason === 'post-limit') return 'X で投稿の上限・制限が表示されました';
  return 'X で制限が表示されました';
}

function createXAccountPause({ entries = {}, now = Date.now } = {}) {
  let current = {};

  function replace(next) {
    current = {};
    if (!next || typeof next !== 'object' || Array.isArray(next)) return;
    Object.entries(next).forEach(([partition, entry]) => {
      if (!partition || !REASONS.has(entry?.reason)) return;
      current[partition] = {
        reason: entry.reason,
        at: Number(entry.at) || 0,
        operation: entry.operation || null,
        until: Number.isFinite(entry.until) ? entry.until : null,
      };
    });
  }

  // 一時停止の期限が過ぎたものは止めていないものとして扱う（Main も同じ時刻に外す）
  function active(partition) {
    const entry = current[partition];
    if (!entry || (entry.until !== null && now() >= entry.until)) return null;
    return entry;
  }

  replace(entries);
  return {
    replace,
    entryOf: partition => (active(partition) ? { ...active(partition) } : null),
    isPaused: partition => Boolean(active(partition)),
    // 利用者が再開するまで止める（自動では再開しない）
    isStopped: partition => active(partition)?.until === null,
    reasonOf: partition => active(partition)?.reason || null,
    untilOf: partition => active(partition)?.until ?? null,
    describe: partition => {
      const entry = active(partition);
      return entry ? describeXPauseReason(entry.reason, entry) : '';
    },
    list: () => Object.keys(current).map(partition => {
      const entry = active(partition);
      return entry ? { partition, ...entry } : null;
    }).filter(Boolean),
  };
}

export { LEGACY_STORAGE_KEY, RATE_LIMIT_PAUSE_MS, createXAccountPause, describeXPauseReason };
