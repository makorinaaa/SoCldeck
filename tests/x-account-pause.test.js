const assert = require('node:assert/strict');
const test = require('node:test');
const { createXAccountPauseStore, RATE_LIMIT_PAUSE_MS } = require('../src/main/x-account-pause');
const { createXAutomationControl } = require('../src/main/x-automation-control');

const loadView = () => import('../src/renderer/x-account-pause.mjs');

function createFile(initial = null) {
  const file = { text: initial };
  return { file, load: () => file.text, save: text => { file.text = text; } };
}

test('pauses an account until the user resumes it, also across restart', () => {
  const { file, load, save } = createFile();
  const pause = createXAccountPauseStore({ load, save, now: () => 1_000 });

  assert.equal(pause.isPaused('persist:x-0'), false);
  assert.equal(pause.pause('persist:x-0', 'locked'), true);
  assert.equal(pause.pause('persist:x-0', 'rate-limit'), false, 'already paused');
  assert.equal(pause.isPaused('persist:x-0'), true);

  const restarted = createXAccountPauseStore({ load, save });
  assert.deepEqual(restarted.snapshot(), { 'persist:x-0': { reason: 'locked', at: 1_000, operation: null, until: null } });

  assert.equal(restarted.resume('persist:x-0'), true);
  assert.equal(restarted.resume('persist:x-0'), false);
  assert.equal(createXAccountPauseStore({ load, save }).isPaused('persist:x-0'), false);
  assert.equal(file.text, '{}');
});

test('ignores unknown reasons, other partitions and broken saved data', () => {
  const pause = createXAccountPauseStore({ load: () => '{broken' });
  assert.equal(pause.isPaused('persist:x-0'), false);
  assert.equal(pause.pause('persist:x-0', 'nonsense'), false);
  assert.equal(pause.pause('', 'locked'), false);
  assert.equal(pause.pause('persist:bsky', 'locked'), false);
  assert.equal(pause.pause('persist:x-0', 'rate-limit', { operation: 'bad name!' }), true);
  assert.equal(pause.snapshot()['persist:x-0'].operation, null);
});

test('a rate limit pauses for 15 minutes and lifts by itself; a lock waits for the user', () => {
  let clock = 0;
  const { load, save } = createFile();
  const pause = createXAccountPauseStore({ load, save, now: () => clock });

  assert.equal(RATE_LIMIT_PAUSE_MS, 15 * 60 * 1000);
  assert.equal(pause.pause('persist:x-0', 'rate-limit', { operation: 'HomeTimeline' }), true);
  assert.equal(pause.untilOf('persist:x-0'), RATE_LIMIT_PAUSE_MS);
  assert.equal(pause.snapshot()['persist:x-0'].operation, 'HomeTimeline');

  // A lock found while paused becomes a stop
  assert.equal(pause.pause('persist:x-0', 'locked'), true);
  assert.equal(pause.untilOf('persist:x-0'), null);
  clock = RATE_LIMIT_PAUSE_MS + 1;
  assert.equal(pause.isPaused('persist:x-0'), true, 'a lock does not lift by itself');

  pause.pause('persist:x-1', 'rate-limit', { operation: 'TweetDetail' });
  clock += RATE_LIMIT_PAUSE_MS;
  assert.equal(pause.isPaused('persist:x-1'), false);
  assert.deepEqual(Object.keys(createXAccountPauseStore({ load, save, now: () => clock }).snapshot()), ['persist:x-0']);
});

test('takes over what v2.6.3 and earlier saved in the window, keeping its own record first', () => {
  const { load, save } = createFile(JSON.stringify({ 'persist:x-1': { reason: 'post-limit', at: 5, until: null } }));
  const pause = createXAccountPauseStore({ load, save, now: () => 1_000 + RATE_LIMIT_PAUSE_MS });

  const legacy = JSON.stringify({
    // v2.6.1 saved rate limits without an end: they lift 15 minutes after they began
    'persist:x-0': { reason: 'rate-limit', at: 1_000 },
    'persist:x-1': { reason: 'locked', at: 1_000 },
    'persist:x-2': { reason: 'locked', at: 1_000 },
  });
  assert.equal(pause.importLegacy(legacy), true);
  assert.equal(pause.isPaused('persist:x-0'), false);
  assert.equal(pause.snapshot()['persist:x-1'].reason, 'post-limit');
  assert.equal(pause.snapshot()['persist:x-2'].reason, 'locked');
  assert.equal(pause.importLegacy(legacy), false, 'nothing new the second time');
  assert.equal(pause.importLegacy('{broken'), false);
});

function controlHarness({ entries = null } = {}) {
  let clock = 0;
  const timers = [];
  const windows = [];
  const pages = [];
  const store = createXAccountPauseStore({ load: () => entries, now: () => clock });
  const control = createXAutomationControl({
    store,
    now: () => clock,
    setTimer: (fn, ms) => { timers.push({ fn, at: clock + ms }); return timers.length; },
    clearTimer: () => {},
    sendToWindows: (channel, payload) => windows.push([channel, payload]),
    notifyPages: partition => pages.push(partition),
  });
  return {
    control, windows, pages,
    advance(ms) {
      clock += ms;
      timers.filter(timer => timer.at <= clock && !timer.done).forEach(timer => { timer.done = true; timer.fn(); });
    },
  };
}

test('a pause or resume found by any window reaches every window and the account\'s X pages', () => {
  const { control, windows, pages } = controlHarness();
  control.setEnabled(true);
  windows.length = 0;
  pages.length = 0;

  assert.equal(control.allowsPage('persist:x-0'), true);
  assert.equal(control.pause('persist:x-0', 'locked'), true);
  assert.equal(control.pause('persist:x-0', 'locked'), false, 'told once');
  assert.equal(control.allowsPage('persist:x-0'), false);
  assert.equal(control.allowsPage('persist:x-1'), true);
  assert.deepEqual(windows, [['x-account-pause-changed', {
    entries: { 'persist:x-0': { reason: 'locked', at: 0, operation: null, until: null } },
    change: { kind: 'paused', partition: 'persist:x-0' },
  }]]);
  assert.deepEqual(pages, ['persist:x-0']);

  assert.equal(control.resume('persist:x-0'), true);
  assert.deepEqual(windows[1], ['x-account-pause-changed', { entries: {}, change: { kind: 'resumed', partition: 'persist:x-0' } }]);
  assert.equal(control.allowsPage('persist:x-0'), true);
});

test('X pages may be operated only after the window reports consent, and again after a rate limit ends', () => {
  const { control, windows, pages, advance } = controlHarness();
  assert.equal(control.allowsPage('persist:x-0'), false, 'not before the window tells');

  assert.equal(control.setEnabled(true), true);
  assert.equal(control.setEnabled(true), false);
  assert.deepEqual(windows, [['x-automation-changed', { enabled: true }]]);
  assert.deepEqual(pages, [null], 'every X page');

  control.pause('persist:x-0', 'rate-limit', { operation: 'HomeTimeline' });
  assert.equal(control.allowsPage('persist:x-0'), false);
  pages.length = 0;
  advance(RATE_LIMIT_PAUSE_MS + 1_000);
  assert.deepEqual(pages, ['persist:x-0']);
  assert.equal(control.allowsPage('persist:x-0'), true);

  control.setEnabled(false);
  assert.equal(control.allowsPage('persist:x-0'), false);
});

test('a window taking over an old record tells the other windows', () => {
  const { control, windows } = controlHarness();
  const legacy = JSON.stringify({ 'persist:x-0': { reason: 'locked', at: 3 } });
  assert.deepEqual(control.load(legacy), { 'persist:x-0': { reason: 'locked', at: 3, operation: null, until: null } });
  assert.deepEqual(windows.map(([, payload]) => payload.change), [{ kind: 'paused', partition: 'persist:x-0' }]);
  assert.deepEqual(Object.keys(control.load(null)), ['persist:x-0']);
  assert.equal(windows.length, 1);
});

test('the window\'s copy follows what Main sends and lifts a rate limit on time', async () => {
  const { createXAccountPause, describeXPauseReason } = await loadView();
  let clock = 0;
  const view = createXAccountPause({
    entries: { 'persist:x-0': { reason: 'rate-limit', at: 0, operation: 'HomeTimeline', until: RATE_LIMIT_PAUSE_MS } },
    now: () => clock,
  });

  assert.equal(view.isPaused('persist:x-0'), true);
  assert.equal(view.isStopped('persist:x-0'), false, 'a rate limit only pauses');
  assert.match(view.describe('persist:x-0'), /HomeTimeline で回数制限/);
  clock = RATE_LIMIT_PAUSE_MS;
  assert.equal(view.isPaused('persist:x-0'), false);
  assert.deepEqual(view.list(), []);

  view.replace({ 'persist:x-1': { reason: 'locked', at: 5, operation: null, until: null }, broken: { reason: 'nonsense' } });
  assert.equal(view.isStopped('persist:x-1'), true);
  assert.deepEqual(view.entryOf('persist:x-1'), { reason: 'locked', at: 5, operation: null, until: null });
  assert.deepEqual(view.list().map(entry => entry.partition), ['persist:x-1']);

  assert.match(describeXPauseReason('locked'), /ロック・本人確認/);
  assert.match(describeXPauseReason('post-limit'), /投稿の上限・制限/);
});
