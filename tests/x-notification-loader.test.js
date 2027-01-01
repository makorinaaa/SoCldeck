const assert = require('node:assert/strict');
const test = require('node:test');

const account = { username: '@alice', partition: 'persist:x-0' };

async function harness({ badge = null, hasColumn = false } = {}) {
  const { createXNotificationLoader } = await import('../src/renderer/x-notification-loader.mjs');
  const fetches = [];
  let clock = 1000;
  let fetched = 0;
  const control = { badge, hasColumn, fetches };
  const loader = createXNotificationLoader({
    readBadge: async () => control.badge,
    hasNotificationColumn: () => control.hasColumn,
    fetchNotifications: async request => {
      fetches.push(request);
      fetched++;
      return [`item-${fetched}`];
    },
    maxAgeMs: 100,
    now: () => clock,
  });
  control.advance = ms => { clock += ms; };
  return { loader, control };
}

test('keeps the notification page when the badge cannot be read', async () => {
  const { loader, control } = await harness({ badge: null });
  assert.deepEqual(await loader.load(account, 0), ['item-1']);
  assert.deepEqual(await loader.load(account, 0), ['item-2']);
  assert.deepEqual(control.fetches, [
    { accountId: '@alice', retainReader: true },
    { accountId: '@alice', retainReader: true },
  ]);
});

test('reuses recent notifications while the badge shows nothing new', async () => {
  const { loader, control } = await harness({ badge: 2 });
  assert.deepEqual(await loader.load(account, 0), ['item-1']);
  assert.deepEqual(await loader.load(account, 0), ['item-1']);
  control.badge = 0;
  assert.deepEqual(await loader.load(account, 0), ['item-1']);
  assert.deepEqual(control.fetches, [{ accountId: '@alice', retainReader: false }]);
});

test('fetches again when the badge changes or the copy is old', async () => {
  const { loader, control } = await harness({ badge: 1 });
  await loader.load(account, 0);
  control.badge = 3;
  assert.deepEqual(await loader.load(account, 0), ['item-2']);
  control.advance(150);
  assert.deepEqual(await loader.load(account, 0), ['item-3']);
});

test('a native notification Column keeps the page open', async () => {
  const { loader, control } = await harness({ badge: 1, hasColumn: true });
  await loader.load(account, 0);
  assert.equal(control.fetches[0].retainReader, true);
});

test('shares a running load, while a forced load runs after it', async () => {
  const { loader, control } = await harness({ badge: 1 });
  const first = loader.load(account, 0);
  const shared = loader.load(account, 0);
  const forced = loader.load(account, 0, { force: true });
  assert.equal(first, shared);
  assert.deepEqual(await first, ['item-1']);
  assert.deepEqual(await forced, ['item-2']);
  assert.equal(control.fetches.length, 2);
});

test('uses the position-based partition and forgets cached accounts', async () => {
  const { loader, control } = await harness({ badge: 0 });
  const legacy = { username: '@legacy' };
  await loader.load(legacy, 3);
  await loader.load(legacy, 3);
  assert.equal(control.fetches.length, 1);
  loader.forget('persist:x-3');
  await loader.load(legacy, 3);
  assert.equal(control.fetches.length, 2);
  loader.forget();
  await loader.load(legacy, 3);
  assert.equal(control.fetches.length, 3);
});

// 通知ページを閉じるまでの待ち時間を、手で進める
async function handoffHarness(initial = {}) {
  const { createXNotificationLoader } = await import('../src/renderer/x-notification-loader.mjs');
  const control = { badge: null, hasColumn: false, asleep: false, released: [], requests: [], timers: new Map(), delays: [], clock: 1000, ...initial };
  const loader = createXNotificationLoader({
    readBadge: () => control.badge,
    hasNotificationColumn: () => control.hasColumn,
    isReaderAsleep: () => control.asleep,
    releaseReader: partition => control.released.push(partition),
    schedule: (callback, delay) => { control.delays.push(delay); control.timers.set(control.delays.length, callback); return control.delays.length; },
    cancel: timer => control.timers.delete(timer),
    fetchNotifications: async request => { control.requests.push(request); return [control.requests.length]; },
    maxAgeMs: 100,
    now: () => control.clock,
  });
  control.runTimers = async () => {
    const callbacks = [...control.timers.values()];
    control.timers.clear();
    for (const callback of callbacks) await callback();
  };
  return { loader, control };
}

test('the startup notification page is released 3 seconds later, once Home shows the badge', async () => {
  const { loader, control } = await handoffHarness();
  await loader.load(account, 0);
  assert.deepEqual(control.delays, [3000]);
  assert.deepEqual(control.released, []);
  control.badge = 0;
  await control.runTimers();
  assert.deepEqual(control.released, [account.partition]);
  // 閉じた後も、新着がなければ開き直さない
  assert.deepEqual(await loader.load(account, 0), [1]);
  control.badge = 2;
  assert.deepEqual(await loader.load(account, 0), [2]);
  assert.deepEqual(control.requests.map(request => request.retainReader), [true, false]);
});

test('the notification page stays without a badge, with a native Column, and after the account is forgotten', async () => {
  const { loader, control } = await handoffHarness();
  await loader.load(account, 0);
  await control.runTimers();
  assert.deepEqual(control.released, [], 'no Home page can take over');

  await loader.load(account, 0);
  Object.assign(control, { badge: 0, hasColumn: true });
  await control.runTimers();
  assert.deepEqual(control.released, [], 'a native notification Column uses the page');

  Object.assign(control, { badge: null, hasColumn: false });
  await loader.load(account, 0, { force: true });
  loader.forget(account.partition);
  assert.equal(control.timers.size, 0);
});

test('a sleeping Home page does not keep the notification page open', async () => {
  const { loader, control } = await handoffHarness({ asleep: true });
  await loader.load(account, 0);
  assert.equal(control.requests[0].retainReader, false);
  assert.equal(control.timers.size, 0);
  assert.deepEqual(await loader.load(account, 0), [1], 'reused while it is recent');
  control.clock += 150;
  assert.deepEqual(await loader.load(account, 0), [2], 'fetched again once it is old');

  // ネイティブ通知カラムは、閉じているホームの古い未読数に頼らない
  Object.assign(control, { hasColumn: true, badge: 0 });
  assert.deepEqual(await loader.load(account, 0), [3]);
  assert.equal(control.requests.at(-1).retainReader, true);
});

// 取得が終わる時期を手で決められる読み込み
async function heldHarness(options = {}) {
  const { createXNotificationLoader } = await import('../src/renderer/x-notification-loader.mjs');
  const control = { badge: 0, asleep: false, requests: [], timers: [], released: [], paused: null, ...options };
  const loader = createXNotificationLoader({
    readBadge: async () => { control.onBadge?.(); return control.badge; },
    isReaderAsleep: () => control.asleep,
    releaseReader: partition => control.released.push(partition),
    pauseErrorOf: () => control.paused,
    schedule: callback => control.timers.push(callback),
    cancel: () => {},
    fetchNotifications: request => new Promise(resolve => { control.requests.push({ ...request, finish: resolve }); }),
    maxAgeMs: 100,
    now: () => 1000,
  });
  return { loader, control };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('notifications of a removed account never reach the next account of the same slot', async () => {
  for (const forget of [loader => loader.forget(account.partition), loader => loader.forget()]) {
    for (const finishOldFirst of [true, false]) {
      const { loader, control } = await heldHarness({ badge: null });
      const old = loader.load(account, 0);
      const queued = loader.load(account, 0, { force: true });
      const refused = Promise.all([assert.rejects(old, /通知の取得を中止/), assert.rejects(queued, /通知の取得を中止/)]);
      await settle();
      forget(loader);
      const finishOld = async () => { control.requests[0].finish(['old account']); await refused; };
      if (finishOldFirst) await finishOld();

      Object.assign(control, { badge: null, asleep: true });
      const next = loader.load({ ...account, username: '@bob' }, 0);
      assert.notEqual(next, old);
      await settle();
      assert.equal(control.requests.length, 2, 'the new account fetches its own notifications');
      assert.equal(control.requests[1].accountId, '@bob');
      control.requests[1].finish(['new account']);
      assert.deepEqual(await next, ['new account']);
      if (!finishOldFirst) await finishOld();
      assert.deepEqual(await loader.load(account, 0), ['new account'], 'the cache holds only the new account');
      assert.equal(control.requests.length, 2, 'the forced load of the old account never starts');
      assert.equal(control.timers.length, 0, 'the old load does not schedule a handoff');
    }
  }
});

test('an account stopped while the badge is read does not open the notification page', async () => {
  const { loader, control } = await heldHarness({ badge: null });
  control.onBadge = () => { control.paused = new Error('止めています'); };
  await assert.rejects(loader.load(account, 0), /止めています/);
  assert.equal(control.requests.length, 0);
  assert.deepEqual(control.released, []);

  // 再開した後は、これまでどおり取得する
  Object.assign(control, { paused: null, onBadge: null });
  const resumed = loader.load(account, 0);
  await settle();
  control.requests[0].finish(['item']);
  assert.deepEqual(await resumed, ['item']);
});
