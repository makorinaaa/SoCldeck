const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function load() {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'x-notification-capture.js'), 'utf8'), context);
  return context.window.SocialDeckXNotificationCapture;
}

function createStorage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)) };
}

function setup({ storage = createStorage(), attach = async () => true } = {}) {
  let clock = 1000;
  let captured = null;
  const timers = [];
  const sourceChanges = [];
  const detached = [];
  const received = [];
  const capture = load().createXNotificationCapture({
    tap: { attach, detach: async id => { detached.push(id); }, onCaptured: fn => { captured = fn; } },
    now: () => clock,
    storage,
    setTimeoutFn: fn => { timers.push(fn); return timers.length; },
    clearTimeoutFn: () => {},
    onSourceChange: partition => sourceChanges.push(partition),
    onItems: partition => received.push(partition),
  });
  return {
    capture, storage, timers, sourceChanges, detached, received,
    tick: ms => { clock += ms; },
    emit: payload => captured({ operation: 'Notifications', requestCursor: '', ...payload }),
  };
}

const item = { id: 'n1', reason: 'like', text: 'liked', postText: 'post', targetId: '9', targetUrl: 'https://x.com/me/status/9', actorHandle: 'shun' };

test('returns notifications captured after the request started', async () => {
  const { capture, emit, tick } = setup();
  await capture.attach(7, 'persist:x-0');
  const waiting = capture.wait('persist:x-0', 1000);
  tick(10);
  emit({ webContentsId: 7, notifications: [item] });
  const [raw] = await waiting;
  assert.equal(raw.captured, true);
  assert.equal(raw.reason, 'like');
  assert.equal(raw.targetId, '9');
  assert.equal(capture.mode('persist:x-0'), 'captured');
});

test('a response older than the request does not count', async () => {
  const { capture, emit, timers } = setup();
  await capture.attach(7, 'persist:x-0');
  emit({ webContentsId: 7, notifications: [item] });
  const waiting = capture.wait('persist:x-0', 5000);
  timers.at(-1)();
  assert.equal(await waiting, null);
});

test('an account switches to the page after X twice sends nothing recognizable', async () => {
  const { capture, timers } = setup();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.equal(capture.mode('persist:x-1'), 'unknown');
    const waiting = capture.wait('persist:x-1', 0);
    timers.at(-1)();
    assert.equal(await waiting, null);
  }
  assert.equal(capture.mode('persist:x-1'), 'page');
});

test('the first capture is remembered across restarts and re-baselines once', async () => {
  const storage = createStorage();
  const first = setup({ storage });
  await first.capture.attach(7, 'persist:x-0');
  first.emit({ webContentsId: 7, notifications: [item] });
  first.emit({ webContentsId: 7, notifications: [item] });
  assert.deepEqual(first.sourceChanges, ['persist:x-0']);
  const restarted = setup({ storage });
  assert.equal(restarted.capture.mode('persist:x-0'), 'captured');
  assert.deepEqual(restarted.sourceChanges, []);
  restarted.capture.forget('persist:x-0');
  assert.equal(restarted.capture.mode('persist:x-0'), 'unknown');
});

test('captures from other WebViews, and continued pages before a first page, are ignored', async () => {
  const { capture, emit } = setup();
  await capture.attach(7, 'persist:x-0');
  emit({ webContentsId: 8, notifications: [item] });
  emit({ webContentsId: 7, notifications: [item], requestCursor: 'OLDER' });
  assert.equal(capture.last('persist:x-0'), null);
});

test('a continued page merges newer notifications into the newest list', async () => {
  const { capture, emit, tick } = setup();
  await capture.attach(7, 'persist:x-0');
  const older = { ...item, id: 'n1', indexedAt: '2026-10-06T10:00:00.000Z' };
  emit({ webContentsId: 7, notifications: [older] });
  tick(10);
  const waiting = capture.wait('persist:x-0', 1005);
  const newer = { ...item, id: 'n2', indexedAt: '2026-10-06T11:00:00.000Z' };
  const updated = { ...older, text: 'liked by 2' };
  emit({ webContentsId: 7, notifications: [newer, updated], requestCursor: 'TOP' });
  const raw = await waiting;
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(raw.map(entry => entry.text)), ['liked', 'liked by 2']);
  assert.deepEqual(plain(capture.last('persist:x-0').map(entry => entry.indexedAt)), [newer.indexedAt, older.indexedAt]);
});

test('a merged notification without a time keeps the place X gave it', async () => {
  const { capture, emit, tick } = setup();
  await capture.attach(7, 'persist:x-0');
  const older = { ...item, id: 'n1', indexedAt: '2026-10-06T10:00:00.000Z' };
  emit({ webContentsId: 7, notifications: [older] });
  tick(10);
  const undated = { ...item, id: 'n2', indexedAt: '', sortAt: '2026-10-06T11:00:00.000Z' };
  emit({ webContentsId: 7, notifications: [undated], requestCursor: 'TOP' });
  const plain = value => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(capture.last('persist:x-0').map(entry => [entry.indexedAt, entry.sortAt])), [
    ['', undated.sortAt],
    [older.indexedAt, ''],
  ]);
});

test('an account whose X data stops arriving reads the page after two misses', async () => {
  const storage = createStorage();
  const { capture, emit, sourceChanges } = setup({ storage });
  await capture.attach(7, 'persist:x-1');
  emit({ webContentsId: 7, notifications: [item] });

  assert.equal(capture.missed('persist:x-1'), 'captured');
  assert.equal(capture.mode('persist:x-1'), 'captured');
  assert.equal(capture.missed('persist:x-1'), 'page');
  assert.equal(capture.mode('persist:x-1'), 'page');
  assert.equal(capture.last('persist:x-1'), null, 'old X data is not shown as new');
  assert.deepEqual(sourceChanges, ['persist:x-1', 'persist:x-1'], 'switching sources re-baselines');
  assert.equal(setup({ storage }).capture.mode('persist:x-1'), 'unknown', 'the switch is not remembered as captured');

  emit({ webContentsId: 7, notifications: [item] });
  assert.equal(capture.mode('persist:x-1'), 'captured', 'data arriving again switches back');
  assert.deepEqual(sourceChanges, ['persist:x-1', 'persist:x-1', 'persist:x-1']);
});

test('X data arriving between misses keeps the account on X data', async () => {
  const { capture, emit } = setup();
  await capture.attach(7, 'persist:x-1');
  emit({ webContentsId: 7, notifications: [item] });
  capture.missed('persist:x-1');
  emit({ webContentsId: 7, notifications: [item] });
  assert.equal(capture.missed('persist:x-1'), 'captured');
  assert.equal(capture.mode('persist:x-1'), 'captured');
});

// ── アカウントを消した後 ──

const ALICE = 'persist:x-0';
const BOB = 'persist:x-1';

test('a removed account gets nothing from the notification page it left open', async () => {
  for (const [target, bobIsForgotten] of [[ALICE, false], [undefined, true]]) {
    const { capture, emit, received, detached, sourceChanges } = setup();
    await capture.attach(7, ALICE);
    await capture.attach(8, BOB);
    emit({ webContentsId: 7, notifications: [item] });
    received.length = 0;
    sourceChanges.length = 0;
    capture.forget(target);
    assert.deepEqual(detached, bobIsForgotten ? [7, 8] : [7]);

    emit({ webContentsId: 7, notifications: [item] });
    assert.deepEqual([received, sourceChanges], [[], []]);
    assert.equal(capture.items(ALICE), null);
    assert.equal(capture.mode(ALICE), 'unknown');

    // 同じ partition を使う次のアカウントの通知は、新しく開いたページから受け取る
    await capture.attach(9, ALICE);
    emit({ webContentsId: 7, notifications: [item] });
    assert.equal(capture.items(ALICE), null);
    emit({ webContentsId: 9, notifications: [{ ...item, id: 'n9' }] });
    assert.deepEqual([...capture.items(ALICE)].map(entry => entry.id), ['n9']);

    emit({ webContentsId: 8, notifications: [item] });
    assert.equal(capture.items(BOB) === null, bobIsForgotten);
  }
});

test('a notification page still being attached when its account is removed is not registered', async () => {
  for (const target of [ALICE, undefined]) {
    const attaching = [];
    const { capture, emit, received, detached } = setup({ attach: () => new Promise(resolve => attaching.push(resolve)) });
    const old = capture.attach(7, ALICE);
    capture.forget(target);
    attaching[0](true);
    assert.equal(await old, false);
    assert.deepEqual(detached, [7]);
    emit({ webContentsId: 7, notifications: [item] });
    assert.deepEqual(received, []);
    assert.equal(capture.items(ALICE), null);
    const next = capture.attach(9, ALICE);
    attaching[1](true);
    assert.equal(await next, true);
    emit({ webContentsId: 9, notifications: [item] });
    assert.deepEqual(received, [ALICE]);
  }
});

test('removing an account ends the waits for its notifications at once', async () => {
  for (const target of [ALICE, undefined]) {
    const { capture, emit } = setup();
    await capture.attach(7, ALICE);
    const waiting = capture.wait(ALICE, 1000);
    capture.forget(target);
    assert.equal(await waiting, null);
    emit({ webContentsId: 7, notifications: [item] });
    assert.equal(capture.last(ALICE), null);
  }
});
