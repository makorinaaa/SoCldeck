import { xPartitionOf } from './x-accounts.mjs';

const MAX_AGE_MS = 5 * 60 * 1000;
// 起動直後は、ホームのページより先に通知ページの読み取りが終わる。少し待ってから未読数を読み直し、
// ホームのページで新着が分かるようになっていれば、通知ページを閉じる
const HANDOFF_MS = 3000;

// Every reader of an account's X notifications (the notification center, its 30-second
// background check, native notification Columns) shares one hidden notification page.
// With a native Home Column, X's own notification badge on its hidden page says when
// something new arrived; the notification page is then loaded only for that, and closed
// right after. Without a badge, or while a native notification Column shows the account,
// the page is kept and refreshed in place, instead of being created for every check.
// Notifications are reused while the badge shows nothing new, but fetched again at least
// every `maxAgeMs` in case the badge cannot be read.
//
// ホームのページは使っていない間は閉じている（isReaderAsleep）。その間は閉じる直前の未読数を使い、
// 未読数が分からなくても、通知ページを開いたままにはしない（`maxAgeMs` ごとに開いて閉じる）。
//
// forget はアカウントの世代を進める。partition は次のアカウントが使い回すので、前の世代の取得が後から
// 終わっても、結果は誰にも渡さず、キャッシュにも残さない。
function createXNotificationLoader({
  readBadge = () => null,
  hasNotificationColumn = () => false,
  isReaderAsleep = () => false,
  releaseReader = () => {},
  // 止めているアカウントなら、その理由の Error。止めていなければ null
  pauseErrorOf = () => null,
  handoffMs = HANDOFF_MS,
  schedule = (...args) => setTimeout(...args),
  cancel = timer => clearTimeout(timer),
  fetchNotifications,
  maxAgeMs = MAX_AGE_MS,
  now = Date.now,
}) {
  const cache = new Map();
  const loads = new Map();
  const handoffs = new Map();
  // forget した回数（アカウントごと・全体）
  const forgotten = new Map();
  let allForgotten = 0;
  const generationOf = partition => `${allForgotten}:${forgotten.get(partition) || 0}`;

  function cancelHandoff(partition) {
    if (handoffs.has(partition)) cancel(handoffs.get(partition));
    handoffs.delete(partition);
  }

  // 通知ページを開いたままにした取得の後で、ホームのページに新着の確認を引き継げるか確かめる
  function scheduleHandoff(partition, entry) {
    const isCurrent = () => cache.get(partition) === entry && !loads.has(partition) && !hasNotificationColumn(partition);
    cancelHandoff(partition);
    handoffs.set(partition, schedule(async () => {
      handoffs.delete(partition);
      if (!isCurrent()) return;
      const badge = await Promise.resolve().then(() => readBadge(partition)).catch(() => null);
      if (isCurrent() && ((badge ?? null) !== null || isReaderAsleep(partition))) releaseReader(partition);
    }, handoffMs));
  }

  function load(account, accountIndex, { force = false } = {}) {
    const partition = xPartitionOf(account, accountIndex);
    const running = loads.get(partition);
    if (running && !force) return running;
    const generation = generationOf(partition);
    const assertCurrent = () => {
      if (generationOf(partition) !== generation) throw new Error('アカウントの状態が変わったため、X の通知の取得を中止しました');
    };
    const current = (async () => {
      // A forced load must not reuse one that started earlier: it runs after it instead.
      if (running) await running.catch(() => {});
      assertCurrent();
      cancelHandoff(partition);
      const cached = cache.get(partition);
      const badge = (await readBadge(partition)) ?? null;
      assertCurrent();
      // 待っている間に止められたら、通知ページを開かない
      const paused = pauseErrorOf(partition);
      if (paused) throw paused;
      const asleep = isReaderAsleep(partition) === true;
      const hasColumn = hasNotificationColumn(partition) === true;
      const recent = cached && now() - cached.at < maxAgeMs;
      const unchanged = badge === null ? asleep : badge === 0 || badge === cached?.badge;
      // ネイティブ通知カラムは、閉じているホームの古い未読数に頼らず、自分の通知ページをその場で更新する
      if (!force && recent && unchanged && !(asleep && hasColumn)) {
        if (!hasColumn) releaseReader(partition);
        return cached.items;
      }
      const retainReader = hasColumn || (badge === null && !asleep);
      const items = await fetchNotifications({ accountId: account.username || partition, retainReader });
      assertCurrent();
      const entry = { items, badge, at: now() };
      cache.set(partition, entry);
      if (retainReader && !hasColumn) scheduleHandoff(partition, entry);
      return items;
    })();
    loads.set(partition, current);
    current.finally(() => {
      if (loads.get(partition) === current) loads.delete(partition);
    }).catch(() => {});
    return current;
  }

  // Without a partition, every account is forgotten.
  function forget(partition = null) {
    if (partition) {
      forgotten.set(partition, (forgotten.get(partition) || 0) + 1);
      cancelHandoff(partition);
      cache.delete(partition);
      loads.delete(partition);
      return;
    }
    allForgotten += 1;
    [...handoffs.keys()].forEach(cancelHandoff);
    cache.clear();
    loads.clear();
  }

  return { forget, load };
}

export { createXNotificationLoader };
