const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const context = { window: {}, URL, console };
for (const name of ['x-native-posts.js', 'x-native-page-scripts.js', 'x-native-readers.js']) {
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', name), 'utf8'), context);
}
const { createXNativeReaders } = context.window.SocialDeckXNativeReaders;
const pageScripts = context.window.SocialDeckXNativePageScripts;
const BADGE = pageScripts.createNotificationBadgeScript();
const READ_TAB = pageScripts.createReadTabScript();
const SCROLL = pageScripts.createScrollToEndScript();
const COMPOSER = pageScripts.createWaitForComposerScript();

const plain = value => JSON.parse(JSON.stringify(value));
const settle = () => new Promise(resolve => setImmediate(resolve));
const ALICE = 'persist:x-0';
const BOB = 'persist:x-1';
const MINUTE = 60 * 1000;

// 番号が大きいほど新しい投稿
const post = number => ({ id: String(number), sortIndex: String(number) });
const range = (from, to) => Array.from({ length: from - to + 1 }, (_, index) => post(from - index));

// 時計を手で進められる、画面外のページの管理。ページは開いた順に pages へ入る
function createHarness(options = {}) {
  let clock = 1_000_000;
  let timerId = 0;
  const timers = new Map();
  const pages = [];
  const detached = [];
  const outcomes = [];
  const control = { badge: 0, tab: 'following', busy: false, paused: new Set(), composer: false, onScript: null };
  const documentRef = {
    hidden: false,
    createElement() {
      const listeners = {};
      const page = {
        id: '', url: 'about:blank', loads: [], scripts: [], removed: false, contentsId: 41 + pages.length,
        setAttribute(name, value) { page[name] = value; },
        addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
        removeEventListener(type, listener) { listeners[type] = (listeners[type] || []).filter(item => item !== listener); },
        listenerCount: type => (listeners[type] || []).length,
        emit: (type, event) => Promise.all((listeners[type] || []).map(listener => listener(event))),
        getWebContentsId: () => page.contentsId,
        getURL: () => page.url,
        loadURL(url) { page.loads.push(url); page.url = url; return Promise.resolve(); },
        async executeJavaScript(script) {
          page.scripts.push(script);
          const result = await control.onScript?.(script, page);
          if (result !== undefined) return result;
          if (script === BADGE) return control.badge;
          if (script === READ_TAB) return control.tab;
          if (script === COMPOSER) return control.composer;
          return true;
        },
        remove() { page.removed = true; },
      };
      pages.push(page);
      return page;
    },
  };
  const readers = createXNativeReaders({
    documentRef,
    getReaderHost: () => ({ appendChild() {} }),
    tap: { attach: async () => true, detach: async id => { detached.push(id); } },
    isBusy: () => control.busy,
    pauseErrorOf: partition => (control.paused.has(partition) ? new Error('止めています') : null),
    intents: { onOutcome: outcome => outcomes.push(outcome) },
    now: () => clock,
    setTimeoutFn(callback, ms = 0) {
      timerId += 1;
      timers.set(timerId, { callback, at: clock + ms });
      return timerId;
    },
    clearTimeoutFn: id => timers.delete(id),
    ...options,
  });
  async function advance(ms) {
    const end = clock + ms;
    for (;;) {
      const [next] = [...timers].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at);
      if (!next) break;
      timers.delete(next[0]);
      clock = Math.max(clock, next[1].at);
      next[1].callback();
      await settle();
    }
    clock = end;
    await settle();
  }
  const capture = (page, posts, extra = {}) => {
    readers.handleCapture({ webContentsId: page.contentsId, operation: 'HomeLatestTimeline', timeline: 'following', firstPage: true, posts, ...extra });
    return settle();
  };
  // ページを開いて、最初のタイムラインまで届ける
  async function open(partition, posts = range(30, 11), listId = null) {
    const reader = readers.ensure(partition, { listId });
    const page = pages.at(-1);
    await page.emit('dom-ready');
    await capture(page, posts);
    return { reader, page };
  }
  async function openAsleep(partition, posts, listId) {
    const opened = await open(partition, posts, listId);
    assert.equal(await readers.sleepIdle(), 1);
    return opened;
  }
  const ids = reader => plain(reader.posts.map(item => Number(item.id)));
  return { readers, pages, detached, outcomes, control, documentRef, advance, capture, open, openAsleep, ids };
}

test('an unused Home page closes after 45 seconds and its posts stay on screen', async () => {
  const { readers, detached, advance, open, ids } = createHarness();
  const { reader, page } = await open(ALICE);
  await advance(44_000);
  assert.equal(page.removed, false);
  await advance(1_500);
  assert.equal(page.removed, true);
  assert.deepEqual(detached, [41], 'the capture is detached with the page');
  assert.equal(reader.webview, null);
  assert.equal(reader.status, 'ready');
  assert.equal(ids(reader).length, 20);
  assert.deepEqual([readers.count(), readers.countAsleep(), readers.isAsleep(ALICE)], [0, 1, true]);
});

test('a list page sleeps like a Home page', async () => {
  const { advance, open } = createHarness();
  const { reader, page } = await open(ALICE, range(5, 1), '123');
  await advance(46_000);
  assert.equal(page.removed, true);
  assert.equal(reader.asleep, true);
});

test('a page closes after 10 seconds while the window is hidden, even if it was already waiting', async () => {
  const { readers, advance, open } = createHarness();
  const { page } = await open(ALICE);
  await advance(5_000);
  readers.setWindowHidden(true);
  await advance(9_000);
  assert.equal(page.removed, false);
  await advance(1_500);
  assert.equal(page.removed, true);
});

test('a page in use is not closed: posting, loading, switching and running scripts', async () => {
  const { readers, control, open } = createHarness();
  const { reader, page } = await open(ALICE);
  const blockers = [
    [() => { control.busy = true; }, () => { control.busy = false; }],
    [() => { reader.loadingMore = true; }, () => { reader.loadingMore = false; }],
    [() => { reader.switching = 'for-you'; }, () => { reader.switching = null; }],
    [() => { reader.sorting = true; }, () => { reader.sorting = false; }],
    [() => { reader.inUse = 1; }, () => { reader.inUse = 0; }],
    [() => { reader.waiters.push(() => {}); }, () => { reader.waiters.length = 0; }],
    [() => { reader.status = 'login'; }, () => { reader.status = 'ready'; }],
  ];
  for (const [block, unblock] of blockers) {
    block();
    assert.equal(await readers.sleepIdle(), 0, String(block));
    assert.equal(page.removed, false);
    unblock();
  }
  assert.equal(await readers.sleepIdle(), 1);
});

test('a page that is busy when its time comes is closed later', async () => {
  const { control, advance, open } = createHarness();
  const { page } = await open(ALICE);
  control.busy = true;
  await advance(60_000);
  assert.equal(page.removed, false);
  control.busy = false;
  await advance(45_000);
  assert.equal(page.removed, true);
});

test('posting that starts while the unread count is read keeps the page open', async () => {
  const { readers, control, open } = createHarness();
  const { page } = await open(ALICE);
  control.onScript = script => { if (script === BADGE) control.busy = true; };
  assert.equal(await readers.sleepIdle(), 0);
  assert.equal(page.removed, false);
});

test('a page that never answers the unread count is still closed', async () => {
  const { readers, control, advance, open } = createHarness();
  const { page } = await open(ALICE);
  control.onScript = script => (script === BADGE ? new Promise(() => {}) : undefined);
  const sleeping = readers.sleepIdle();
  await advance(2_500);
  assert.equal(await sleeping, 1);
  assert.equal(page.removed, true);
});

test('the unread count read just before closing is kept for the notification check', async () => {
  const { readers, control, openAsleep } = createHarness();
  control.badge = 3;
  await openAsleep(ALICE);
  control.badge = 9;
  assert.equal(await readers.readNotificationBadge(ALICE), 3);
});

test('the refresh button opens a closed page at once; the automatic refresh waits three minutes', async () => {
  const { readers, pages, advance, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE);
  await advance(MINUTE);
  assert.deepEqual(plain(await readers.refresh(ALICE)), { status: 'deferred', detail: 'sleeping' });
  assert.equal(pages.length, 1);

  const manual = readers.refresh(ALICE, { force: true });
  assert.equal(pages.length, 2);
  await pages[1].emit('dom-ready');
  assert.deepEqual(pages[1].loads, ['https://x.com/home']);
  assert.equal(reader.status, 'ready', 'the posts stay while the page opens');
  await capture(pages[1], range(32, 13));
  assert.deepEqual(plain(await manual), { status: 'succeeded', detail: 'captured' });
  assert.deepEqual(ids(reader).slice(0, 3), [32, 31, 30]);

  await readers.sleepIdle();
  await advance(3 * MINUTE);
  const automatic = readers.refresh(ALICE);
  assert.equal(pages.length, 3);
  await pages[2].emit('dom-ready');
  await capture(pages[2], range(33, 14));
  assert.equal((await automatic).status, 'succeeded');
  await advance(14_000);
  assert.equal(pages[2].removed, false);
  await advance(1_500);
  assert.equal(pages[2].removed, true, 'a page opened only for the automatic refresh closes after 15 seconds');
});

test('a closed page is not opened for a hidden window', async () => {
  const { readers, pages, documentRef, advance, openAsleep } = createHarness();
  await openAsleep(ALICE);
  await advance(10 * MINUTE);
  documentRef.hidden = true;
  assert.deepEqual(plain(await readers.refresh(ALICE)), { status: 'deferred', detail: 'hidden' });
  assert.equal(pages.length, 1);
});

test('a stopped account never opens its closed page', async () => {
  const { readers, pages, control, outcomes, advance, openAsleep } = createHarness();
  const { reader } = await openAsleep(ALICE);
  control.paused.add(ALICE);
  await advance(10 * MINUTE);
  assert.equal((await readers.refresh(ALICE, { force: true })).detail, 'paused');
  assert.equal(await readers.switchTimeline(ALICE, 'for-you'), false);
  assert.equal(await readers.loadMore(ALICE), false);
  await assert.rejects(readers.openForPosting(ALICE), /止めています/);
  assert.equal(readers.trim(), 0);
  assert.equal(await readers.readNotificationBadge(ALICE), null);
  assert.equal(pages.length, 1);
  assert.equal(reader.asleep, true);
  assert.equal(outcomes.length, 1);
});

test('an account stopped while its page opens goes back to sleep without loading X', async () => {
  const { readers, pages, control, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE);
  const pending = readers.refresh(ALICE, { force: true });
  control.paused.add(ALICE);
  await pages[1].emit('dom-ready');
  assert.equal((await pending).detail, 'paused');
  assert.deepEqual(pages[1].loads, []);
  assert.equal(pages[1].removed, true);
  assert.equal(reader.asleep, true);
  assert.equal(ids(reader).length, 20);
});

test('switching the tab opens the closed page, selects the tab and shows its posts', async () => {
  const { readers, pages, control, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE);
  const selectTab = pageScripts.createSelectTabScript('for-you');
  control.onScript = script => (script === selectTab ? 'clicked' : undefined);
  const switching = readers.switchTimeline(ALICE, 'for-you');
  const [, page] = pages;
  await page.emit('dom-ready');
  await capture(page, range(40, 21));
  assert.equal(ids(reader).includes(40), false, 'the old tab is not drawn while switching');
  await settle();
  assert.ok(page.scripts.includes(selectTab));
  assert.equal(page.loads.length, 2);
  control.tab = 'for-you';
  await capture(page, range(99, 95), { timeline: 'for-you' });
  assert.equal(await switching, true);
  assert.deepEqual(ids(reader), [99, 98, 97, 96, 95]);
  assert.equal(reader.timeline, 'for-you');
});

test('loading more from a closed page scrolls past the shown posts and keeps them', async () => {
  const { readers, pages, control, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE, range(30, 11));
  control.onScript = (script, page) => {
    if (script === SCROLL) setImmediate(() => capture(page, range(12, 5), { firstPage: false }));
  };
  const loading = readers.loadMore(ALICE);
  assert.equal(reader.loadingMore, true);
  await pages[1].emit('dom-ready');
  await capture(pages[1], range(35, 16));
  assert.equal(await loading, true);
  assert.deepEqual(ids(reader), range(35, 5).map(item => Number(item.id)));
  assert.equal(reader.loadingMore, false);
});

test('posting opens the closed page and waits until X is ready', async () => {
  const { readers, pages, control, capture, openAsleep } = createHarness();
  const { reader } = await openAsleep(ALICE);
  control.busy = true;
  let opened = null;
  const pending = readers.openForPosting(ALICE).then(page => { opened = page; });
  await pages[1].emit('dom-ready');
  await settle();
  assert.equal(opened, null, 'an empty page is not given to the composer');
  await capture(pages[1], range(31, 12));
  await pending;
  assert.equal(opened, pages[1]);
  assert.equal(await readers.sleepIdle(), 0, 'the page stays while posting');
  assert.equal(reader.webview, pages[1]);
  assert.equal(await readers.openForPosting(BOB), null, 'an account without a Home Column has no page');
});

test('posting can start when the composer appears before the timeline', async () => {
  const { readers, pages, control, openAsleep } = createHarness();
  await openAsleep(ALICE);
  control.composer = true;
  const pending = readers.openForPosting(ALICE);
  await pages[1].emit('dom-ready');
  await pages[1].emit('dom-ready');
  assert.equal(await pending, pages[1]);
});

test('two pages start at a time and the others follow in order', async () => {
  const { readers, pages, capture } = createHarness();
  ['0', '1', '2', '3'].forEach(number => readers.ensure(`persist:x-${number}`));
  assert.equal(pages.length, 2);
  await pages[0].emit('dom-ready');
  assert.equal(pages.length, 2);
  await capture(pages[0], range(3, 1));
  assert.equal(pages.length, 3);
  await pages[1].emit('did-fail-load', { errorCode: -105 });
  assert.equal(pages.length, 4, 'a failed page also gives up its place');
  assert.deepEqual(pages.map(page => page.partition), ['persist:x-0', 'persist:x-1', 'persist:x-2', 'persist:x-3']);
});

test('closing a Column whose page waits to open removes it from the queue', async () => {
  const { readers, pages, capture } = createHarness();
  ['0', '1', '2', '3'].forEach(number => readers.ensure(`persist:x-${number}`));
  readers.dispose('persist:x-2');
  await pages[0].emit('dom-ready');
  await capture(pages[0], range(3, 1));
  assert.deepEqual(pages.map(page => page.partition), ['persist:x-0', 'persist:x-1', 'persist:x-3']);
});

test('a late event from a closed page does not change the reader', async () => {
  const { openAsleep } = createHarness();
  const { reader, page } = await openAsleep(ALICE);
  await page.emit('did-navigate', { url: 'https://x.com/i/flow/login' });
  await page.emit('did-fail-load', { errorCode: -105 });
  assert.equal(reader.status, 'ready');
  assert.equal(reader.asleep, true);
});

// ── 停止中・タイムアウト後のページ ──

const X = number => `persist:x-${number}`;

test('an account stopped while it waits in the queue never loads X, and the next account takes its place', async () => {
  const { readers, pages, control, capture } = createHarness();
  const [, , stopped] = [0, 1, 2, 3].map(number => readers.ensure(X(number)));
  assert.equal(pages.length, 2);
  control.paused.add(X(2));
  await pages[0].emit('dom-ready');
  await capture(pages[0], range(3, 1));
  assert.deepEqual(pages.map(page => page.partition), [X(0), X(1), X(3)], 'the stopped account gives up its turn');
  assert.deepEqual([stopped.status, stopped.message, stopped.webview], ['error', '止めています', null]);

  // 再開した後の更新で、新しく開いて読み込む
  control.paused.clear();
  await pages[1].emit('dom-ready');
  await capture(pages[1], range(3, 1));
  const pending = readers.refresh(X(2));
  assert.equal(pages.at(-1).partition, X(2));
  await pages.at(-1).emit('dom-ready');
  await capture(pages.at(-1), range(3, 1));
  assert.equal((await pending).status, 'succeeded');
  assert.equal(stopped.status, 'ready');
});

test('an account stopped during its first start closes its page without loading X', async () => {
  const { readers, pages, control } = createHarness();
  const [first] = [0, 1, 2].map(number => readers.ensure(X(number)));
  control.paused.add(X(0));
  await pages[0].emit('dom-ready');
  assert.deepEqual(pages[0].loads, []);
  assert.equal(pages[0].removed, true);
  assert.equal(first.status, 'error');
  assert.equal(pages.length, 3, 'its place goes to the next account');
  assert.equal(readers.ensure(X(0)), first);
  assert.equal(pages.length, 3);
});

test('an account already stopped when its Column is mounted opens no page', () => {
  const { readers, pages, control } = createHarness();
  control.paused.add(ALICE);
  assert.equal(readers.ensure(ALICE).status, 'error');
  assert.equal(pages.length, 0);
});

test('a page that answers only after the start timed out loads nothing, stopped or not', async () => {
  for (const stop of [true, false]) {
    const { readers, pages, control, advance, openAsleep, ids } = createHarness();
    const { reader } = await openAsleep(ALICE);
    readers.refresh(ALICE, { force: true });
    if (stop) control.paused.add(ALICE);
    await advance(31_000);
    assert.equal(reader.waking, false);
    await pages[1].emit('dom-ready');
    assert.deepEqual(pages[1].loads, []);
    assert.equal(pages[1].removed, true);
    assert.deepEqual([reader.status, reader.asleep, ids(reader).length], ['ready', true, 20]);
  }
});

test('a start that ends while the capture is being attached loads nothing', async () => {
  let attach = null;
  const { readers, pages, advance } = createHarness({
    tap: { attach: () => new Promise(resolve => { attach = resolve; }), detach: async () => {} },
  });
  const reader = readers.ensure(ALICE);
  const ready = pages[0].emit('dom-ready');
  await advance(31_000);
  readers.refresh(ALICE, { force: true });
  assert.equal(pages.length, 2);
  attach(true);
  await ready;
  assert.deepEqual(pages.map(page => page.loads), [[], []]);
  assert.equal(reader.webview, pages[1]);
});

test('a page that never becomes ready is closed and opened anew by the next refresh', async () => {
  const { readers, pages, advance, capture } = createHarness();
  const [reader] = [0, 1, 2].map(number => readers.ensure(X(number)));
  await advance(30_500);
  assert.equal(pages[0].removed, true);
  assert.equal(reader.webview, null);
  assert.equal(reader.status, 'error');
  assert.match(reader.message, /更新ボタンで再試行/);
  assert.equal(reader.sleepScheduled, false, 'no timer keeps running for a closed page');
  assert.equal(pages.length, 3, 'its place goes to the next account');
  await pages[2].emit('dom-ready');
  await capture(pages[2], range(3, 1));
  const pending = readers.refresh(X(0), { force: true });
  assert.equal(pages.length, 4);
  await pages[3].emit('dom-ready');
  await capture(pages[3], range(3, 1));
  assert.equal((await pending).status, 'succeeded');
  assert.equal(reader.status, 'ready');
});

// ── 投稿とタブの切り替え ──

test('posting that starts while a closed page opens cancels the tab switch', async () => {
  const { readers, pages, control, outcomes, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE);
  const selectTab = pageScripts.createSelectTabScript('for-you');
  control.onScript = script => (script === selectTab ? 'clicked' : undefined);
  const switching = readers.switchTimeline(ALICE, 'for-you');
  const [, page] = pages;
  await page.emit('dom-ready');
  control.busy = true;
  const posting = readers.openForPosting(ALICE);
  await capture(page, range(31, 12));
  assert.equal(await posting, page);
  assert.equal(await switching, false);
  assert.equal(page.scripts.includes(selectTab), false);
  assert.deepEqual(page.loads, ['https://x.com/home'], 'the page with the composer is not reloaded');
  assert.equal(reader.switching, null);
  assert.equal(reader.timeline, 'following');
  assert.equal(ids(reader).length, 20);
  assert.match(outcomes.at(-1).error.message, /投稿中/);
});

test('posting that starts while the tab is clicked prevents the reload and does not mix the tabs', async () => {
  const { readers, control, capture, open, ids } = createHarness();
  const { reader, page } = await open(ALICE);
  const selectTab = pageScripts.createSelectTabScript('for-you');
  control.onScript = script => {
    if (script !== selectTab) return undefined;
    control.busy = true;
    return 'clicked';
  };
  assert.equal(await readers.switchTimeline(ALICE, 'for-you'), false);
  assert.equal(page.loads.length, 1);
  assert.equal(reader.switching, null);
  // X のタブは切り替わっているので、次に届いた「おすすめ」を「フォロー中」の一覧に足さない
  control.tab = 'for-you';
  await capture(page, [], { timeline: 'for-you', firstPage: false });
  assert.equal(ids(reader).length, 20, 'a response without posts does not empty the list');
  await capture(page, range(99, 95), { timeline: 'for-you' });
  assert.deepEqual(ids(reader), [99, 98, 97, 96, 95]);
  assert.equal(reader.timeline, 'for-you');
});

test('posting that starts while Home is clicked prevents the refresh from reloading the page', async () => {
  const { readers, control, open } = createHarness({ createRefreshScript: () => 'REFRESH' });
  const { page } = await open(ALICE);
  control.onScript = script => {
    if (!script.includes('REFRESH')) return undefined;
    control.busy = true;
    return 'failed';
  };
  assert.equal((await readers.refresh(ALICE, { force: true })).detail, 'posting');
  assert.equal(page.loads.length, 1);
});

test('posting from an account waiting in the queue goes next, within the limit, and gets a loaded page', async () => {
  const { readers, pages, control, capture } = createHarness();
  const all = [0, 1, 2, 3].map(number => readers.ensure(X(number)));
  const starting = () => all.filter(reader => reader.starting).length;
  control.busy = true;
  let opened = null;
  const pending = readers.openForPosting(X(3)).then(page => { opened = page; });
  await settle();
  assert.deepEqual([pages.length, starting(), opened], [2, 2, null]);

  await pages[0].emit('dom-ready');
  await capture(pages[0], range(3, 1));
  assert.deepEqual([pages.length, starting()], [3, 2]);
  assert.equal(pages[2].partition, X(3), 'posting goes before the accounts that only wait');
  assert.equal(opened, null, 'an empty page is not given to the composer');
  await pages[2].emit('dom-ready');
  await settle();
  assert.equal(opened, null);
  await capture(pages[2], range(3, 1));
  await pending;
  assert.equal(opened, pages[2]);
  assert.deepEqual(pages[2].loads, ['https://x.com/home']);
  assert.equal(starting(), 2);
});

test('posting waits for a page that is already starting, and fails clearly when it cannot open', async () => {
  const { readers, pages, control, advance, capture } = createHarness();
  readers.ensure(ALICE);
  control.busy = true;
  let opened = null;
  const pending = readers.openForPosting(ALICE).then(page => { opened = page; });
  await settle();
  assert.equal(opened, null);
  await pages[0].emit('dom-ready');
  await capture(pages[0], range(3, 1));
  await pending;
  assert.equal(opened, pages[0]);

  readers.ensure(BOB);
  const failing = assert.rejects(readers.openForPosting(BOB), /X のホームを開けませんでした/);
  await advance(31_000);
  await failing;
});

test('posting from a queued account that is stopped meanwhile is refused', async () => {
  const { readers, pages, control, capture } = createHarness();
  [0, 1, 2].forEach(number => readers.ensure(X(number)));
  const refused = assert.rejects(readers.openForPosting(X(2)), /止めています/);
  control.paused.add(X(2));
  await pages[0].emit('dom-ready');
  await capture(pages[0], range(3, 1));
  await refused;
  assert.equal(pages.length, 2);
});

test('waiting for the composer leaves no listener behind, however the wait ends', async () => {
  const ends = {
    timeline: ({ capture, pages }) => capture(pages[1], range(31, 12)),
    composer: async ({ control, pages }) => { control.composer = true; await pages[1].emit('dom-ready'); },
    timeout: ({ advance }) => advance(31_000),
    disposed: ({ readers }) => readers.dispose(ALICE),
  };
  for (const [name, end] of Object.entries(ends)) {
    const harness = createHarness();
    await harness.openAsleep(ALICE);
    const own = harness.pages[0].listenerCount('dom-ready');
    const pending = harness.readers.openForPosting(ALICE).catch(() => null);
    assert.equal(harness.pages[1].listenerCount('dom-ready'), own + 1, name);
    if (name !== 'timeout') await harness.pages[1].emit('dom-ready');
    await end(harness);
    await pending;
    assert.equal(harness.pages[1].listenerCount('dom-ready'), own, name);
  }
});

// ── 開き直したページのタブ ──

test('an opened page whose tab cannot be read shows what X sent, without mixing it into the old tab', async () => {
  const { readers, pages, control, advance, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE, range(30, 11));
  const pending = readers.refresh(ALICE, { force: true });
  await pages[1].emit('dom-ready');
  control.tab = null;
  await capture(pages[1], range(99, 94), { operation: 'HomeTimeline', timeline: 'for-you' });
  await advance(2_000);
  assert.equal((await pending).status, 'succeeded');
  assert.equal(reader.timeline, 'for-you');
  assert.deepEqual(ids(reader), [99, 98, 97, 96, 95, 94]);
});

test('the tab of an opened page is read again until X draws it, and later responses wait for it', async () => {
  const { readers, pages, control, advance, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE, range(30, 11));
  readers.refresh(ALICE, { force: true });
  await pages[1].emit('dom-ready');
  control.tab = null;
  // X の操作名は「おすすめ」でも、選ばれているタブは「フォロー中」
  await capture(pages[1], range(31, 12), { operation: 'HomeTimeline', timeline: 'for-you' });
  await capture(pages[1], range(33, 32), { operation: 'HomeTimeline', timeline: 'for-you', firstPage: false });
  assert.equal(ids(reader).length, 20, 'nothing is drawn before the tab is known');
  assert.equal(await readers.sleepIdle(), 0, 'the page stays open meanwhile');
  control.tab = 'following';
  await advance(500);
  assert.equal(reader.timeline, 'following');
  assert.deepEqual(ids(reader), range(33, 11).map(item => Number(item.id)));
});

test('a timeline that arrives after the opening timed out is not mixed into the old tab either', async () => {
  const { readers, pages, control, advance, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE, range(30, 11));
  readers.refresh(ALICE, { force: true });
  await pages[1].emit('dom-ready');
  await advance(31_000);
  assert.equal(reader.waking, false);
  assert.equal(pages[1].removed, false, 'X was loading, so the page stays');
  control.tab = 'for-you';
  await capture(pages[1], range(99, 94), { operation: 'HomeTimeline', timeline: 'for-you' });
  assert.deepEqual(ids(reader), [99, 98, 97, 96, 95, 94]);
});

// ── 未読数の読み取り ──

test('an account stopped while its unread count is read is not read any further', async () => {
  const { readers, pages, control, open } = createHarness();
  await open(ALICE);
  await open(ALICE, range(5, 1), '123');
  control.onScript = script => {
    if (script !== BADGE) return undefined;
    control.paused.add(ALICE);
    return null;
  };
  assert.equal(await readers.readNotificationBadge(ALICE), null);
  assert.deepEqual(pages.map(page => page.scripts.filter(script => script === BADGE).length), [1, 0]);
  // 読めた場合も、止めた後の値は使わない
  control.paused.clear();
  control.onScript = script => {
    if (script !== BADGE) return undefined;
    control.paused.add(ALICE);
    return 4;
  };
  assert.equal(await readers.readNotificationBadge(ALICE), null);
});

// ── 読み込みに失敗したページと投稿 ──

test('posting never gets a page whose first load failed: it is loaded again', async () => {
  const { readers, pages, control, capture } = createHarness();
  const reader = readers.ensure(ALICE);
  const [page] = pages;
  await page.emit('dom-ready');
  await page.emit('did-fail-load', { errorCode: -105 });
  assert.equal(reader.status, 'error');
  // 失敗したページに残っている内容で、準備ができたと判断しない
  control.busy = true;
  control.composer = true;
  let opened = null;
  const pending = readers.openForPosting(ALICE).then(result => { opened = result; });
  await settle();
  assert.equal(opened, null, 'the failed page is not given to the composer');
  assert.equal(page.loads.length, 2);
  control.composer = false;
  await page.emit('dom-ready');
  await settle();
  assert.equal(opened, null, 'the reloaded page is not given before X is ready');
  await capture(page, range(3, 1));
  await pending;
  assert.equal(opened, page);
  assert.equal(reader.status, 'ready');
});

test('posting fails clearly when the page cannot be loaded again either', async () => {
  const { readers, pages } = createHarness();
  readers.ensure(ALICE);
  await pages[0].emit('dom-ready');
  await pages[0].emit('did-fail-load', { errorCode: -105 });
  const refused = assert.rejects(readers.openForPosting(ALICE), /X のホームを開けませんでした/);
  await pages[0].emit('did-fail-load', { errorCode: -105 });
  await refused;
});

test('posting never gets a page whose load timed out, on its first start or after sleeping', async () => {
  for (const start of ['first', 'woken']) {
    const { readers, pages, advance, capture, openAsleep } = createHarness();
    let reader;
    if (start === 'first') {
      reader = readers.ensure(ALICE);
    } else {
      ({ reader } = await openAsleep(ALICE));
      readers.refresh(ALICE, { force: true });
    }
    const page = pages.at(-1);
    await page.emit('dom-ready');
    await advance(31_000);
    assert.equal(reader.status, start === 'first' ? 'error' : 'ready', 'the posts already shown stay');
    assert.equal(reader.webview, page);

    let opened = null;
    const pending = readers.openForPosting(ALICE).then(result => { opened = result; });
    await settle();
    assert.equal(opened, null, start);
    assert.equal(page.loads.length, 2, start);
    await page.emit('dom-ready');
    await capture(page, range(31, 12));
    await pending;
    assert.equal(opened, page, start);

    // もう一度時間切れになれば、ページを渡さずに断る
    await page.emit('did-fail-load', { errorCode: -105 });
    const refused = assert.rejects(readers.openForPosting(ALICE), /X のホームを開けませんでした/);
    await advance(31_000);
    await refused;
  }
});

test('posting during a reload waits for the new page instead of using the old one', async () => {
  const { readers, control, open } = createHarness();
  const { page } = await open(ALICE);
  readers.refresh(ALICE, { force: true });
  assert.equal(page.loads.length, 2);
  control.composer = true;
  let opened = null;
  const pending = readers.openForPosting(ALICE).then(result => { opened = result; });
  await settle();
  assert.equal(opened, null, 'the composer of the page being replaced does not count');
  await page.emit('dom-ready');
  await pending;
  assert.equal(opened, page);
});

test('a failed page waiting for its turn to load again is not given to the composer', async () => {
  const { readers, pages, control, capture } = createHarness();
  readers.ensure(X(0));
  await pages[0].emit('dom-ready');
  await pages[0].emit('did-fail-load', { errorCode: -105 });
  [1, 2].forEach(number => readers.ensure(X(number)));
  control.composer = true;
  let opened = null;
  const pending = readers.openForPosting(X(0)).then(result => { opened = result; });
  await pages[0].emit('dom-ready');
  await capture(pages[0], range(3, 1));
  assert.deepEqual([opened, pages[0].loads.length], [null, 1], 'two other pages are starting');
  await pages[1].emit('dom-ready');
  await capture(pages[1], range(3, 1));
  assert.equal(pages[0].loads.length, 2);
  await pages[0].emit('dom-ready');
  await pending;
  assert.equal(opened, pages[0]);
});

// ── ログインした後の読み込み直し ──

test('signing in starts at most two pages at a time', async () => {
  let signedIn = false;
  const { readers, pages, control, capture, advance } = createHarness({ isAuthenticated: async () => signedIn });
  const all = [null, '1', '2', '3', '4'].map(listId => readers.ensure(ALICE, { listId }));
  for (let index = 0; index < 5; index += 1) await pages[index].emit('dom-ready');
  assert.deepEqual(all.map(reader => reader.status), Array(5).fill('login'));
  const loaded = () => pages.map(page => page.loads.length);
  assert.deepEqual(loaded(), [0, 0, 0, 0, 0]);

  signedIn = true;
  readers.restart(ALICE);
  await settle();
  assert.deepEqual(all.map(reader => reader.status), Array(5).fill('loading'));
  assert.deepEqual(loaded(), [1, 1, 0, 0, 0]);
  await capture(pages[0], range(3, 1));
  assert.deepEqual(loaded(), [1, 1, 1, 0, 0], 'a timeline gives up its place');
  await pages[1].emit('did-fail-load', { errorCode: -105 });
  assert.deepEqual(loaded(), [1, 1, 1, 1, 0], 'so does a failure');
  assert.equal(all.filter(reader => reader.starting).length, 2);
  await advance(31_000);
  assert.deepEqual(loaded(), [1, 1, 1, 1, 1], 'and a timeout');
  assert.equal(pages.length, 5, 'the open pages are reused');

  // 止めているアカウントでは読み込まず、理由を表示する
  control.paused.add(ALICE);
  const before = loaded();
  readers.restart(ALICE);
  await settle();
  assert.deepEqual(loaded(), before);
  assert.deepEqual(all.map(reader => [reader.status, reader.message]), Array(5).fill(['error', '止めています']));
});

test('signing in while a page is still being prepared starts that page over within the limit', async () => {
  const answers = [];
  const { readers, pages, capture } = createHarness({ isAuthenticated: () => new Promise(resolve => answers.push(resolve)) });
  const reader = readers.ensure(ALICE);
  const preparing = pages[0].emit('dom-ready');
  await settle();
  readers.restart(ALICE);
  // ログインする前に確かめた結果が、後から届く
  answers[0](false);
  await preparing;
  assert.equal(reader.status, 'loading');
  assert.equal(pages.length, 2);
  const ready = pages[1].emit('dom-ready');
  await settle();
  answers[1](true);
  await ready;
  await capture(pages[1], range(3, 1));
  assert.equal(reader.status, 'ready');
  assert.deepEqual(pages.map(page => page.loads.length), [0, 1]);
});

test('the refresh button moves a page waiting to load again to the front, without loading it twice', async () => {
  const { readers, pages, capture } = createHarness();
  const lists = ['1', '2', '3', '4'];
  for (const listId of lists) {
    readers.ensure(ALICE, { listId });
    await pages.at(-1).emit('dom-ready');
    await capture(pages.at(-1), range(3, 1));
  }
  readers.restart(ALICE);
  assert.deepEqual(pages.map(page => page.loads.length), [2, 2, 1, 1]);
  assert.equal((await readers.refresh(`${ALICE}#list:3`)).status, 'deferred');
  const pending = readers.refresh(`${ALICE}#list:4`, { force: true });
  assert.deepEqual(pages.map(page => page.loads.length), [2, 2, 1, 1]);
  await capture(pages[0], range(4, 1));
  assert.deepEqual(pages.map(page => page.loads.length), [2, 2, 1, 2]);
  await capture(pages[3], range(4, 1));
  assert.equal((await pending).status, 'succeeded');
  assert.deepEqual(pages.map(page => page.loads.length), [2, 2, 2, 2]);
});

// ── 2つのタブの応答を混ぜない ──

const FOR_YOU = { operation: 'HomeTimeline', timeline: 'for-you' };

test('responses of both tabs are never mixed while the tab cannot be read', async () => {
  const { readers, pages, control, advance, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE, range(30, 11));
  const pending = readers.refresh(ALICE, { force: true });
  await pages[1].emit('dom-ready');
  control.tab = null;
  await capture(pages[1], range(99, 95), FOR_YOU);
  // タブを確かめている間（保留）と、確かめ終わった後のどちらでも
  await capture(pages[1], range(32, 31), { firstPage: false });
  await advance(2_000);
  assert.equal((await pending).status, 'succeeded');
  assert.equal(reader.pageTab, null);
  assert.deepEqual([reader.timeline, ids(reader)], ['for-you', [99, 98, 97, 96, 95]]);
  await capture(pages[1], range(34, 33), { firstPage: false });
  assert.deepEqual([reader.timeline, ids(reader)], ['for-you', [99, 98, 97, 96, 95]]);
  await capture(pages[1], [post(94)], { ...FOR_YOU, firstPage: false });
  assert.deepEqual(ids(reader), [99, 98, 97, 96, 95, 94], 'the shown tab still grows');
  await capture(pages[1], []);
  assert.equal(ids(reader).length, 6, 'a response without posts does not empty the list');
  // もう一方のタブの1ページ目が届いたら、混ぜずに入れ替える
  await capture(pages[1], range(36, 34));
  assert.deepEqual([reader.timeline, ids(reader)], ['following', [36, 35, 34]]);
});

test('a partial response of the other tab never replaces the shown posts while the tab cannot be read', async () => {
  const { readers, pages, control, advance, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE, range(30, 11));
  readers.refresh(ALICE, { force: true });
  await pages[1].emit('dom-ready');
  control.tab = null;
  await capture(pages[1], range(99, 98), { ...FOR_YOU, firstPage: false });
  await advance(2_000);
  assert.deepEqual([reader.timeline, ids(reader).length], ['following', 20]);
  await capture(pages[1], range(99, 95), FOR_YOU);
  await advance(2_000);
  assert.deepEqual([reader.timeline, ids(reader)], ['for-you', [99, 98, 97, 96, 95]]);
});

test('responses held while the tab is read are not used for a tab switch that starts meanwhile', async () => {
  const { readers, pages, control, advance, capture, openAsleep, ids } = createHarness();
  const { reader } = await openAsleep(ALICE, range(30, 11));
  const selectTab = pageScripts.createSelectTabScript('for-you');
  let click = null;
  control.onScript = script => (script === selectTab ? new Promise(resolve => { click = resolve; }) : undefined);
  readers.refresh(ALICE, { force: true });
  const [, page] = pages;
  await page.emit('dom-ready');
  control.tab = null;
  await capture(page, range(31, 12));
  await capture(page, range(33, 14));
  await capture(page, range(35, 16));
  assert.equal(reader.heldCaptures.length, 2);

  let switched = null;
  const switching = readers.switchTimeline(ALICE, 'for-you').then(result => { switched = result; });
  assert.equal(reader.heldCaptures, null, 'the responses of the old tab are dropped');
  // タブを押した直後に、押す前に送られていた「フォロー中」の応答が届く
  control.tab = 'for-you';
  await capture(page, range(37, 18));
  await advance(1_000);
  assert.deepEqual([switched, reader.switching, page.loads.length], [null, 'for-you', 1]);
  click('clicked');
  await settle();
  assert.equal(page.loads.length, 2);
  await advance(1_000);
  assert.equal(switched, null, 'only the reloaded page can finish the switch');
  await capture(page, range(99, 95), FOR_YOU);
  await switching;
  assert.equal(switched, true);
  assert.deepEqual([reader.timeline, ids(reader)], ['for-you', [99, 98, 97, 96, 95]]);
});

test('a response checked for a cancelled switch does not finish the next one', async () => {
  const { readers, control, advance, capture, open } = createHarness();
  const { reader, page } = await open(ALICE);
  const selectTab = pageScripts.createSelectTabScript('for-you');
  const reads = [];
  control.onScript = script => {
    if (script === selectTab) return 'clicked';
    if (script === READ_TAB) return new Promise(resolve => reads.push(resolve));
    return undefined;
  };
  const first = readers.switchTimeline(ALICE, 'for-you');
  await settle();
  await capture(page, range(40, 21));
  await advance(21_000);
  assert.equal(await first, false);
  const second = readers.switchTimeline(ALICE, 'for-you');
  await settle();
  reads[0]('for-you');
  await settle();
  assert.equal(reader.switching, 'for-you', 'the late answer belongs to the first switch');
  await capture(page, range(99, 95), FOR_YOU);
  reads[1]('for-you');
  assert.equal(await second, true);
  assert.equal(reader.posts.length, 5);
});

test('an account stopped between two reads of the tab is not read again', async () => {
  const { readers, pages, control, advance, capture, openAsleep } = createHarness();
  await openAsleep(ALICE);
  readers.refresh(ALICE, { force: true });
  await pages[1].emit('dom-ready');
  control.tab = null;
  const reads = () => pages[1].scripts.filter(script => script === READ_TAB).length;
  await capture(pages[1], range(31, 12));
  await capture(pages[1], range(32, 13));
  assert.equal(reads(), 1);
  await advance(100);
  control.paused.add(ALICE);
  await advance(3_000);
  assert.equal(reads(), 1);
});
