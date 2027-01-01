// X がアカウントの制限や本人確認を求めたときに、そのアカウントの X の自動操作を止めておく。
// - 回数制限（429）: 機能ごと・15分ごとの制限なので、15分「一時停止」して自動で再開する
// - ロック・本人確認・投稿の上限: 利用者が X で確認して「再開」を押すまで「停止」する（再起動しても停止のまま）
// 停止状態は Main が持つ。メイン画面とウィジェットのどちらで見つけても・再開しても、すべてのウィンドウと
// X のページに同じ状態を知らせるため（画面ごとに持つと、片方の保存がもう片方の記録を消すことがある）
const RATE_LIMIT_PAUSE_MS = 15 * 60 * 1000;
const REASONS = new Set(['locked', 'rate-limit', 'post-limit']);
const PARTITION = /^persist:x(?:-\d+)?$/;
const OPERATION = /^[A-Za-z]{1,64}$/;

function normalizeEntries(saved) {
  const entries = {};
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return entries;
  Object.entries(saved).forEach(([partition, entry]) => {
    if (!PARTITION.test(partition) || !entry || !REASONS.has(entry.reason)) return;
    const at = Number(entry.at) || 0;
    entries[partition] = {
      reason: entry.reason,
      at,
      operation: OPERATION.test(entry.operation || '') ? entry.operation : null,
      // v2.6.1 は回数制限でも期限なしで止めていた。その記録は止めた時刻から15分の一時停止として扱う
      until: Number.isFinite(entry.until) ? entry.until
        : entry.reason === 'rate-limit' ? at + RATE_LIMIT_PAUSE_MS : null,
    };
  });
  return entries;
}

function parseEntries(text) {
  try {
    return normalizeEntries(JSON.parse(text || '{}'));
  } catch {
    return {};
  }
}

// load(): 保存した JSON の文字列（無ければ null）、save(text): 保存する
function createXAccountPauseStore({ load = () => null, save = () => {}, now = Date.now } = {}) {
  let entries = {};
  try { entries = parseEntries(load()); } catch { /* 読めなければ止めていない状態から始める */ }

  function persist() {
    try { save(JSON.stringify(entries)); } catch { /* 保存できなくても、この起動中は止める */ }
  }

  // 一時停止の期限が過ぎたものは外す
  function active(partition) {
    const entry = entries[partition];
    if (!entry) return null;
    if (entry.until !== null && now() >= entry.until) {
      delete entries[partition];
      persist();
      return null;
    }
    return entry;
  }

  function snapshot() {
    return Object.fromEntries(Object.keys(entries)
      .map(partition => [partition, active(partition)])
      .filter(([, entry]) => entry)
      .map(([partition, entry]) => [partition, { ...entry }]));
  }

  return {
    isPaused: partition => Boolean(active(partition)),
    untilOf: partition => active(partition)?.until ?? null,
    snapshot,
    // 新しく止めたとき、または一時停止を停止に強めたときだけ true
    pause(partition, reason, { operation = null } = {}) {
      if (!PARTITION.test(partition || '') || !REASONS.has(reason)) return false;
      const current = active(partition);
      const temporary = reason === 'rate-limit';
      if (current && (temporary || current.until === null)) return false;
      const at = now();
      entries[partition] = {
        reason,
        at,
        operation: OPERATION.test(operation || '') ? operation : null,
        until: temporary ? at + RATE_LIMIT_PAUSE_MS : null,
      };
      persist();
      return true;
    },
    resume(partition) {
      if (!entries[partition]) return false;
      delete entries[partition];
      persist();
      return true;
    },
    // v2.6.3 までは画面の localStorage に保存していた。その記録を引き継ぐ（同じアカウントは Main の記録を優先する）
    importLegacy(text) {
      const legacy = parseEntries(text);
      const added = Object.keys(legacy).filter(partition => !entries[partition]
        && (legacy[partition].until === null || now() < legacy[partition].until));
      added.forEach(partition => { entries[partition] = legacy[partition]; });
      if (added.length) persist();
      return added.length > 0;
    },
  };
}

module.exports = { RATE_LIMIT_PAUSE_MS, createXAccountPauseStore, normalizeEntries };
