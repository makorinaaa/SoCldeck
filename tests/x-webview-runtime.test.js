const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function createWebView({ id = '', partition = '', src = '' } = {}) {
  const listeners = new Map();
  return {
    id,
    partition,
    src,
    style: { display: 'flex', opacity: '' },
    dataset: { ready: 'true' },
    classList: { toggle() {} },
    scripts: [],
    loads: [],
    setAttribute(name, value) {
      this[name] = value;
    },
    addEventListener(name, listener) {
      listeners.set(name, listener);
    },
    removeEventListener(name) {
      listeners.delete(name);
    },
    emit(name, event = {}) {
      listeners.get(name)?.(event);
    },
    executeJavaScript(script) {
      this.scripts.push(script);
      return Promise.resolve('home-clicked');
    },
    loadURL(url) {
      this.loads.push(url);
      this.src = url;
      return Promise.resolve();
    },
    reload() {
      this.reloadCount = (this.reloadCount || 0) + 1;
    },
    getURL() { return this.src; },
    canGoBack() { return false; },
    insertCSS() { return Promise.resolve(); },
    openDevTools() { this.devToolsOpened = (this.devToolsOpened || 0) + 1; },
    remove() { this.removed = true; },
  };
}

function createHarness({ loginPending = false, loginGate = null, allowDevTools = false, realTimers = false, deferTimers = false, notificationCapture = null, getFontSize, isPaused, openHomePageForPosting } = {}) {
  const elements = new Map();
  const webviews = [];
  const columns = [];
  const documentRef = {
    createElement(name) {
      assert.equal(name, 'webview');
      const webview = createWebView();
      webviews.push(webview);
      return webview;
    },
    getElementById(id) { return elements.get(id) || null; },
    querySelector() { return null; },
    querySelectorAll(selector) {
      if (selector === 'webview') return webviews;
      if (selector === '.col') return columns;
      return [];
    },
  };
  const context = {
    URL,
    window: {
      URL,
      document: documentRef,
      localStorage: { getItem: () => null },
      setTimeout,
      clearTimeout,
    },
  };
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'x-webview-runtime.js'),
    'utf8',
  );
  vm.runInNewContext(source, context);
  const runtime = context.window.SocialDeckXWebViewRuntime.createXWebViewRuntime({
    documentRef,
    getFontSize,
    loginGate: loginGate || {
      register: () => loginPending,
      isActive: () => false,
      observe: () => [],
      unregister: () => [],
    },
    isLoginPending: () => loginPending,
    createRefreshScript: destination => `refresh:${destination}`,
    getCanonicalUrl: id => id.includes('notif') ? 'https://x.com/notifications' : null,
    getPreloadPath: () => 'file:///preload.js',
    allowDevTools,
    setTimeoutFn: deferTimers ? () => 1 : realTimers ? setTimeout : fn => { fn(); return 1; },
    clearTimeoutFn: realTimers ? clearTimeout : () => {},
    notificationCapture,
    ...(isPaused ? { isPaused } : {}),
    ...(openHomePageForPosting ? { openHomePageForPosting } : {}),
  });
  return { runtime, elements, webviews, columns };
}

test('ready post content is not covered while slow subresources keep navigation loading', async () => {
  const { runtime, elements } = createHarness({ deferTimers: true });
  const overlay = { style: { display: 'none' } };
  elements.set('wvov-x-home', overlay);
  const webview = runtime.mountColumn({ id: 'x-home', networkId: 'x', partition: 'persist:x-0', targetUrl: 'https://x.com/home',
    host: { insertBefore() {} } });
  elements.set('wv-x-home', webview);
  webview.emit('dom-ready');
  await runtime.reload('x-home');
  assert.equal(webview.style.opacity, '0');
  webview.src = 'https://x.com/alice/status/123';
  webview.emit('dom-ready');
  assert.notEqual(webview.style.opacity, '0', 'ready post remains hidden until every resource finishes');
  assert.equal(overlay.style.display, 'none');
});

test('applies the saved column font size to the X page after it loads', () => {
  const { runtime } = createHarness({ getFontSize: id => (id === 'x-home' ? 15 : null) });
  const webview = runtime.mountColumn({ id: 'x-home', networkId: 'x', partition: 'persist:x-0', targetUrl: 'https://x.com/home',
    host: { insertBefore() {} } });
  const css = [];
  webview.insertCSS = text => { css.push(text); return Promise.resolve(); };
  webview.emit('did-finish-load');
  assert.deepEqual(css, ['* { font-size: 15px !important; }']);
});

test('opens X WebView DevTools only when the host explicitly allows development tools', () => {
  const blocked = createHarness();
  const blockedView = createWebView({ src: 'https://x.com/home' });
  blocked.webviews.push(blockedView);
  assert.equal(blocked.runtime.openDevTools(), false);
  assert.equal(blockedView.devToolsOpened, undefined);

  const allowed = createHarness({ allowDevTools: true });
  const allowedView = createWebView({ src: 'https://x.com/home' });
  allowed.webviews.push(allowedView);
  assert.equal(allowed.runtime.openDevTools(), true);
  assert.equal(allowedView.devToolsOpened, 1);
});

test('mounts an X Column behind the login gate and activates it when ready', () => {
  const { runtime, elements } = createHarness();
  const host = {
    insertBefore(webview) { elements.set(webview.id, webview); },
  };
  const loading = { style: {}, innerHTML: '', querySelector: () => null };
  elements.set('wvload-x-home', loading);

  const webview = runtime.mountColumn({
    id: 'x-home',
    networkId: 'x',
    partition: 'persist:x-0',
    targetUrl: 'https://x.com/home',
    host,
    preloadPath: 'file:///preload.js',
  });
  webview.emit('dom-ready');

  assert.equal(webview.partition, 'persist:x-0');
  assert.equal(webview.preload, 'file:///preload.js');
  assert.equal(webview.dataset.ready, 'true');
  assert.equal(webview.style.display, 'flex');
  assert.equal(loading.style.display, 'none');
});

test('awaits canonical notification navigation when going back', async () => {
  const { runtime, elements } = createHarness();
  const notification = createWebView({
    id: 'wv-x-notif',
    src: 'https://x.com/socialdeck/status/123',
  });
  elements.set(notification.id, notification);

  assert.equal(await runtime.back('x-notif'), true);
  assert.deepEqual(notification.loads, ['https://x.com/notifications']);
  assert.equal(notification.src, 'https://x.com/notifications');
});

test('executes Compose through the account Home Column and flushes queued refresh', async () => {
  const { runtime, webviews, elements } = createHarness();
  const home = createWebView({
    id: 'wv-x-home',
    partition: 'persist:x-0',
    src: 'https://x.com/home',
  });
  webviews.push(home);
  elements.set(home.id, home);
  elements.set('col-x-home', { dataset: { definitionId: 'x-home-new' } });
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);

  let release;
  const delivery = runtime.executeCompose(
    { accountId: '@alice' },
    { videoPath: null },
    async (request, context) => {
      assert.equal(context.webview, home);
      await new Promise(resolve => { release = resolve; });
      return request.accountId;
    },
  );
  await Promise.resolve();
  assert.equal(await runtime.refreshNavigation('x-home'), 'queued');
  release();
  assert.equal(await delivery, '@alice');
  assert.deepEqual(home.scripts, ['refresh:home']);
});

test('does not create a hidden notification reader while login is pending', async () => {
  const { runtime, webviews } = createHarness({ loginPending: true });
  runtime.syncAccounts([{
    username: '@alice',
    partition: 'persist:x-0',
    loginPending: true,
  }]);

  const items = await runtime.listNotifications({
    accountId: '@alice',
    host: { appendChild() { throw new Error('must not mount'); } },
    script: 'extract',
  });

  assert.deepEqual(JSON.parse(JSON.stringify(items)), []);
  assert.equal(webviews.length, 0);
});

test('removes hidden readers that no longer match a Network Account', () => {
  const { runtime, webviews } = createHarness();
  const active = createWebView({
    id: 'x-notif-reader-0', partition: 'persist:x-0', src: 'https://x.com/notifications',
  });
  const stale = createWebView({
    id: 'x-notif-reader-1', partition: 'persist:x-1', src: 'https://x.com/notifications',
  });
  webviews.push(active, stale);

  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);

  assert.equal(active.removed, undefined);
  assert.equal(stale.removed, true);
});

test('reuses a visible notification Column for extraction', async () => {
  const { runtime, columns, elements } = createHarness();
  const notificationWebView = createWebView({
    partition: 'persist:x-0',
    src: 'https://x.com/notifications',
  });
  notificationWebView.executeJavaScript = async script => [{ script }];
  const hiddenReader = createWebView({
    id: 'x-notif-reader-0',
    partition: 'persist:x-0',
    src: 'https://x.com/notifications',
  });
  elements.set(hiddenReader.id, hiddenReader);
  columns.push({
    dataset: { definitionId: 'x-notif-new' },
    querySelector: () => notificationWebView,
  });
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);

  const items = await runtime.listNotifications({
    accountId: '@alice',
    host: null,
    script: 'extract',
  });

  assert.deepEqual(JSON.parse(JSON.stringify(items)), [{ script: 'extract' }]);
  assert.equal(hiddenReader.removed, true);
});

test('uses a hidden reader when the visible notification Column shows a post', async () => {
  const { runtime, columns, webviews } = createHarness();
  const detailWebView = createWebView({
    partition: 'persist:x-0',
    src: 'https://x.com/alice/status/123',
  });
  columns.push({
    dataset: { definitionId: 'x-notif-new' },
    querySelector: () => detailWebView,
  });
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const host = {
    appendChild(webview) {
      webview.executeJavaScript = async script => [{ script }];
    },
  };

  const items = await runtime.listNotifications({
    accountId: '@alice',
    host,
    script: 'extract-hidden',
    retainReader: true,
  });

  assert.equal(webviews.length, 1);
  assert.equal(webviews[0].id, 'x-notif-reader-0');
  assert.equal(webviews[0].preload, 'file:///preload.js');
  assert.equal(webviews[0].webpreferences, 'backgroundThrottling=false');
  assert.equal(webviews[0].removed, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(items)), [{ script: 'extract-hidden' }]);
});

test('disposes a transient hidden notification reader after extraction', async () => {
  const { runtime, columns, webviews } = createHarness();
  columns.push({
    dataset: { definitionId: 'x-notif-new' },
    querySelector: () => createWebView({
      partition: 'persist:x-0',
      src: 'https://x.com/alice/status/123',
    }),
  });
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);

  const items = await runtime.listNotifications({
    accountId: '@alice',
    host: {
      appendChild(webview) {
        webview.executeJavaScript = async script => [{ script }];
      },
    },
    script: 'extract-once',
    retainReader: false,
  });

  assert.deepEqual(JSON.parse(JSON.stringify(items)), [{ script: 'extract-once' }]);
  assert.equal(webviews[0].removed, true);
});

test('background notification reads work without a Column and ignore a visible Column', async () => {
  const { runtime, columns, webviews } = createHarness();
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const options = {
    accountId: '@alice', forceHidden: true, refreshReader: true, script: 'extract-background',
    host: { appendChild(webview) { webview.executeJavaScript = async () => ['fresh']; } },
  };
  assert.deepEqual(JSON.parse(JSON.stringify(await runtime.listNotifications(options))), ['fresh']);
  assert.equal(columns.length, 0);
  assert.equal(webviews[0].removed, true);
  const visible = createWebView({ partition: 'persist:x-0', src: 'https://x.com/notifications' });
  visible.executeJavaScript = () => { throw new Error('Visible Column must not be used'); };
  columns.push({ dataset: { definitionId: 'x-notif-new' }, querySelector: () => visible });
  assert.deepEqual(JSON.parse(JSON.stringify(await runtime.listNotifications(options))), ['fresh']);
  assert.equal(visible.removed, undefined);
});

test('fresh notification extraction does not abort its initial navigation with a second loadURL', async () => {
  const { runtime } = createHarness();
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const result = await runtime.listNotifications({
    accountId: '@alice', forceHidden: true, refreshReader: true,
    script: 'extract', host: { appendChild(webview) {
      webview.loadURL = async () => { throw Object.assign(new Error("(-3) loading 'https://x.com/notifications'"), { errno: -3 }); };
      webview.executeJavaScript = async () => [{ text: 'Alice replied' }];
    } },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [{ text: 'Alice replied' }]);
});

test('retained readers wait for redirected refresh readiness before extracting again', async () => {
  const { runtime, elements, webviews } = createHarness({ realTimers: true });
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  let ready = true;
  let reads = 0;
  const options = {
    accountId: '@alice', forceHidden: true, refreshReader: true, retainReader: true, script: 'extract',
    host: { appendChild(webview) {
      elements.set(webview.id, webview);
      webview.loadURL = async () => { throw new Error('Must not start a competing navigation'); };
      webview.reload = () => {
        ready = false;
        webview.emit('did-start-loading');
        webview.emit('did-fail-load', { errorCode: -3 });
        setTimeout(() => {
          ready = true;
          webview.dataset.ready = 'true';
          webview.emit('dom-ready');
        }, 5);
      };
      webview.executeJavaScript = async () => {
        assert.equal(ready, true);
        return [{ text: `reply-${++reads}` }];
      };
    } },
  };
  await runtime.listNotifications(options);
  const result = await runtime.listNotifications(options);
  assert.equal(webviews.length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), [{ text: 'reply-2' }]);
});

test('memory cleanup cannot remove a reader while notification extraction is in flight', async () => {
  const { runtime, webviews } = createHarness();
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  let release;
  const pending = runtime.listNotifications({
    accountId: '@alice', forceHidden: true, refreshReader: true, script: 'extract',
    host: { appendChild(webview) {
      webview.executeJavaScript = () => new Promise(resolve => { release = resolve; });
    } },
  });
  await Promise.resolve();
  assert.equal(runtime.disposeNotificationReaders(), 0);
  assert.equal(webviews[0].removed, undefined);
  release([{ text: 'reply' }]);
  await pending;
  assert.equal(webviews[0].removed, true);
});

test('disposes every hidden notification reader without removing X Columns', () => {
  const { runtime, webviews } = createHarness();
  const column = createWebView({ id: 'wv-x-home', src: 'https://x.com/home' });
  const firstReader = createWebView({ id: 'x-notif-reader-0', src: 'https://x.com/notifications' });
  const secondReader = createWebView({ id: 'x-notif-reader-1', src: 'https://x.com/notifications' });
  webviews.push(column, firstReader, secondReader);

  assert.equal(runtime.disposeNotificationReaders(), 2);
  assert.equal(column.removed, undefined);
  assert.equal(firstReader.removed, true);
  assert.equal(secondReader.removed, true);
});

test('reports X Column and hidden notification reader counts', () => {
  const { runtime, webviews } = createHarness();
  webviews.push(
    createWebView({ id: 'wv-x-home', src: 'https://x.com/home' }),
    createWebView({ id: 'wv-x-notif', src: 'https://x.com/notifications' }),
    createWebView({ id: 'x-notif-reader-0', src: 'https://x.com/notifications' }),
    createWebView({ id: 'wv-b-profile', src: 'https://bsky.app/profile/alice.test' }),
  );

  assert.deepEqual(JSON.parse(JSON.stringify(runtime.getMemoryStats())), {
    columnWebViewCount: 2,
    notificationReaderCount: 1,
  });
});

test('uses a lightweight overlay instead of a captured page during silent reload', async () => {
  const { runtime, elements } = createHarness({ deferTimers: true });
  const webview = createWebView({ id: 'wv-x-home', src: 'https://x.com/home' });
  let captures = 0;
  webview.capturePage = async () => {
    captures += 1;
    return { toDataURL: () => 'data:image/png;base64,large' };
  };
  const overlay = { style: {} };
  elements.set(webview.id, webview);
  elements.set('wvov-x-home', overlay);

  await runtime.reload('x-home');

  assert.equal(captures, 0);
  assert.equal(overlay.style.display, 'block');
  assert.equal(overlay.style.backgroundImage, '');
  assert.equal(overlay.style.backgroundColor, '#000');
});

test('opens a notification subject inside the reusable notification Column', async () => {
  const { runtime, elements } = createHarness();
  const webview = createWebView({
    id: 'wv-x-notif',
    src: 'https://x.com/notifications',
  });
  webview.executeJavaScript = async script => script === 'activate';
  elements.set(webview.id, webview);

  const result = await runtime.openNotificationTarget({
    columnId: 'x-notif',
    item: { reason: 'like', targetUrl: 'https://x.com/notifications' },
    notificationUrl: 'https://x.com/notifications',
    activationScript: 'activate',
  });

  assert.equal(result.status, 'opened');
});

test('promotes the next parked Column when the login owner is disposed', () => {
  const registerCalls = [];
  const gate = {
    register: (partition, id) => {
      registerCalls.push([partition, id]);
      return registerCalls.length > 1;
    },
    isActive: () => true,
    observe: () => [],
    unregister: () => ['notifications', 'search'],
  };
  const { runtime, elements } = createHarness({ loginGate: gate });
  const owner = createWebView({
    id: 'wv-home', partition: 'persist:x-0', src: 'https://x.com/i/flow/login',
  });
  const notifications = createWebView({
    id: 'wv-notifications', partition: 'persist:x-0', src: 'about:blank',
  });
  notifications.dataset.sdLoginParked = 'true';
  notifications.dataset.sdLoginTarget = 'https://x.com/notifications';
  elements.set(owner.id, owner);
  elements.set(notifications.id, notifications);

  runtime.disposeColumn('home');

  assert.deepEqual(registerCalls, [
    ['persist:x-0', 'notifications'],
  ]);
  assert.equal(notifications.dataset.sdLoginParked, 'false');
  assert.equal(notifications.src, 'https://x.com/notifications');
});

test('Compose prefers visible X Columns, falls back to the Home reader, and never uses a status page', async () => {
  const { runtime, webviews } = createHarness();
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const status = createWebView({ id: 'x-status-reader-persist_x-0', partition: 'persist:x-0', src: 'https://x.com/bob/status/1' });
  const reader = createWebView({ id: 'x-home-reader-persist_x-0', partition: 'persist:x-0', src: 'https://x.com/home' });
  webviews.push(status, reader);
  const used = [];
  await runtime.executeCompose({ accountId: '@alice' }, {}, async (request, context) => used.push(context.webview));
  assert.deepEqual(used, [reader]);

  webviews.length = 0;
  webviews.push(status);
  await assert.rejects(runtime.executeCompose({ accountId: '@alice' }, {}, async () => {}), /Home Column/);
});

test('a tapped notification reader attaches before loading X and returns X data', async () => {
  const attached = [];
  const captured = [{ captured: true, reason: 'like', targetUrl: 'https://x.com/me/status/9', text: 'liked' }];
  let mode = 'captured';
  const notificationCapture = {
    attach: async (id, partition) => { attached.push(partition); return true; },
    mode: () => mode,
    wait: async () => captured,
    last: () => captured,
    hasCaptured: () => mode === 'captured',
  };
  const { runtime, webviews } = createHarness({ notificationCapture });
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const reading = runtime.listNotifications({ accountId: '@alice', host: { appendChild() {} }, script: 'extract', retainReader: true, refreshReader: true, forceHidden: true });
  const [reader] = webviews;
  assert.equal(reader.src, 'about:blank');
  reader.getWebContentsId = () => 31;
  reader.emit('dom-ready');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(attached, ['persist:x-0']);
  assert.deepEqual(reader.loads, ['https://x.com/notifications']);
  assert.deepEqual(JSON.parse(JSON.stringify(await reading)), captured);
  assert.equal(reader.scripts.includes('extract'), false, 'the page text is not read');

  // An account whose data never arrived keeps reading the page.
  mode = 'page';
  await runtime.listNotifications({ accountId: '@alice', host: { appendChild() {} }, script: 'extract', retainReader: true, forceHidden: true });
  assert.equal(webviews.at(-1).scripts.includes('extract'), true);
});

test('Compose prefers the hidden Home page over a visible non-Home X Column', async () => {
  const { runtime, webviews } = createHarness();
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const notifications = createWebView({ id: 'wv-x-notif', partition: 'persist:x-0', src: 'https://x.com/notifications' });
  const reader = createWebView({ id: 'x-home-reader-persist_x-0', partition: 'persist:x-0', src: 'https://x.com/home' });
  webviews.push(notifications, reader);
  const used = [];
  await runtime.executeCompose({ accountId: '@alice' }, {}, async (request, context) => used.push(context.webview));
  assert.deepEqual(used, [reader]);
});

function createCaptureHarness(options = {}) {
  const captured = [{ captured: true, reason: 'like', targetUrl: 'https://x.com/me/status/9', text: 'liked' }];
  const waits = [];
  let fresh = true;
  let misses = 0;
  const notificationCapture = {
    attach: async () => true,
    mode: () => 'captured',
    wait: async (partition, since, timeoutMs) => { waits.push(timeoutMs); return fresh ? captured : null; },
    last: () => captured,
    hasCaptured: () => true,
    missed: () => (++misses >= 2 ? 'page' : 'captured'),
  };
  const harness = createHarness({ notificationCapture, ...options });
  harness.runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const host = { appendChild(webview) { harness.elements.set(webview.id, webview); } };
  const read = () => harness.runtime.listNotifications({ accountId: '@alice', host, script: 'extract', retainReader: true, refreshReader: true, forceHidden: true });
  async function start() {
    const reading = read();
    const [reader] = harness.webviews;
    reader.getWebContentsId = () => 31;
    reader.emit('dom-ready');
    await reading;
    return reader;
  }
  return { ...harness, captured, waits, read, start, setFresh: value => { fresh = value; } };
}

test('a kept notification page refreshes by pressing the X tab instead of reloading', async () => {
  const harness = createCaptureHarness();
  const reader = await harness.start();
  reader.executeJavaScript = async script => { reader.scripts.push(script); return 'notifications-clicked'; };
  const result = await harness.read();
  assert.deepEqual(JSON.parse(JSON.stringify(result)), JSON.parse(JSON.stringify(harness.captured)));
  assert.deepEqual(reader.scripts, ['refresh:notifications']);
  assert.equal(reader.reloadCount, undefined);
  assert.equal(harness.webviews.length, 1);
});

test('an account whose tab press brings no data falls back to reloading, then stops trying', async () => {
  const harness = createCaptureHarness({ realTimers: true });
  const reader = await harness.start();
  reader.executeJavaScript = async script => { reader.scripts.push(script); return 'notifications-clicked'; };
  // The page reloads, but X's data never arrives for the in-page attempts.
  reader.reload = () => {
    reader.reloadCount = (reader.reloadCount || 0) + 1;
    reader.dataset.ready = 'true';
    reader.emit('dom-ready');
  };
  harness.setFresh(false);
  await harness.read().catch(() => {});
  await harness.read().catch(() => {});
  await harness.read().catch(() => {});
  assert.equal(reader.scripts.filter(script => script === 'refresh:notifications').length, 2);
  assert.equal(reader.reloadCount, 3);
});

test('an account whose X data stops arriving reports it, then reads the page', async () => {
  const harness = createCaptureHarness({ realTimers: true });
  const reader = await harness.start();
  reader.executeJavaScript = async script => {
    reader.scripts.push(script);
    return script === 'extract' ? [{ text: 'from the page' }] : 'notifications-clicked';
  };
  reader.reload = () => {
    reader.dataset.ready = 'true';
    reader.emit('dom-ready');
  };
  harness.setFresh(false);

  await assert.rejects(harness.read(), /Xから通知データが届きませんでした/);
  assert.deepEqual(JSON.parse(JSON.stringify(await harness.read())), [{ text: 'from the page' }]);
});

// 2つのアカウントのホームと、通知でもホームでもないカラム
function createPausableColumns() {
  const paused = new Set();
  const harness = createHarness({ deferTimers: true, isPaused: partition => paused.has(partition) });
  const add = (name, partition, definitionId) => {
    const webview = createWebView({ id: `wv-${name}`, partition, src: 'https://x.com/home' });
    harness.webviews.push(webview);
    harness.elements.set(webview.id, webview);
    harness.elements.set(`col-${name}`, { dataset: { definitionId } });
    return webview;
  };
  const home = add('x-home', 'persist:x-0', 'x-home-new');
  const search = add('x-search', 'persist:x-0', 'x-search');
  const other = add('x-other', 'persist:x-1', 'x-home-new');
  harness.runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }, { username: '@bob', partition: 'persist:x-1' }]);
  return { ...harness, paused, home, search, other };
}

test('updates queued while posting are dropped for an account that was stopped in the meantime', async () => {
  const { runtime, paused, home, search, other } = createPausableColumns();
  await runtime.withPosting(async () => {
    assert.equal(await runtime.refreshNavigation('x-home'), 'queued');
    assert.equal((await runtime.reload('x-search')).status, 'queued');
    assert.equal(await runtime.refreshNavigation('x-other'), 'queued');
    paused.add('persist:x-0');
  });
  assert.deepEqual([home.scripts, home.loads, home.reloadCount], [[], [], undefined]);
  assert.deepEqual([search.scripts, search.loads, search.reloadCount], [[], [], undefined]);
  assert.deepEqual(other.scripts, ['refresh:home'], 'the other account updates as usual');

  // 再開した後に、捨てた予約が動き出さない
  paused.clear();
  await runtime.withPosting(async () => {});
  assert.equal(search.reloadCount, undefined);
});

test('automatic updates skip a stopped account, while the user can still reload its page', async () => {
  const { runtime, paused, home, search } = createPausableColumns();
  paused.add('persist:x-0');
  assert.equal(await runtime.refreshNavigation('x-home'), 'paused');
  assert.equal((await runtime.reload('x-search')).status, 'paused');
  assert.deepEqual([...await runtime.refreshAccount('@alice')].map(result => result.status), ['paused', 'paused']);
  assert.deepEqual([home.scripts, home.reloadCount, search.reloadCount], [[], undefined, undefined]);

  // 再試行ボタンと、カラムの見出しのクリック
  assert.equal((await runtime.reload('x-search', { silent: false })).status, 'reloading');
  await runtime.navigateToStart('x-search', 'https://x.com/home');
  assert.equal(search.reloadCount, 2);
});

// 取得の登録と取り外しを記録する、開いたままの通知専用ページ
async function openNotificationReader() {
  const detached = [];
  let finish = null;
  let held = false;
  const notificationCapture = {
    attach: async () => true,
    detach: async id => { detached.push(id); },
    mode: () => 'captured',
    wait: () => (held ? new Promise(resolve => { finish = () => resolve([{ text: 'late' }]); }) : Promise.resolve([{ text: 'liked' }])),
    last: () => [],
    hasCaptured: () => true,
    missed: () => 'captured',
  };
  const harness = createHarness({ notificationCapture });
  harness.runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const host = { appendChild(webview) { harness.elements.set(webview.id, webview); } };
  const read = () => harness.runtime.listNotifications({ accountId: '@alice', host, script: 'extract', retainReader: true, refreshReader: true, forceHidden: true });
  const reading = read();
  const [reader] = harness.webviews;
  reader.getWebContentsId = () => 31;
  reader.emit('dom-ready');
  await reading;
  return { ...harness, reader, detached, read, hold: () => { held = true; }, finish: () => finish() };
}

test('releasing a notification page detaches its capture once and leaves other accounts alone', async () => {
  const { runtime, webviews, reader, detached } = await openNotificationReader();
  const other = createWebView({ id: 'x-notif-reader-1', partition: 'persist:x-1', src: 'https://x.com/notifications' });
  const column = createWebView({ id: 'wv-x-notif', partition: 'persist:x-0', src: 'https://x.com/notifications' });
  webviews.push(other, column);
  assert.equal(runtime.releaseNotificationReader('persist:x-0'), true);
  assert.equal(reader.removed, true);
  assert.deepEqual(detached, [31]);
  assert.equal(other.removed, undefined);
  assert.equal(column.removed, undefined, 'a visible Column is never released');
  assert.equal(runtime.releaseNotificationReader('persist:x-0'), false);
  assert.deepEqual(detached, [31]);
});

test('a notification page being read is released only when the account is stopped', async () => {
  const { runtime, reader, detached, read, hold, finish } = await openNotificationReader();
  hold();
  // 通知タブを押した後、X の応答を待っているところ
  reader.executeJavaScript = async () => 'notifications-clicked';
  const reading = read().catch(() => {});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.releaseNotificationReader('persist:x-0'), false);
  assert.equal(reader.removed, undefined);
  assert.equal(runtime.releaseNotificationReader('persist:x-0', { force: true }), true);
  assert.equal(reader.removed, true);
  assert.deepEqual(detached, [31]);
  finish();
  await reading;
});

test('Compose opens a sleeping Home page before other X Columns and counts as posting while it waits', async () => {
  const opened = [];
  let wake = null;
  const { runtime, webviews } = createHarness({
    openHomePageForPosting: partition => { opened.push(partition); return new Promise(resolve => { wake = resolve; }); },
  });
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const notifications = createWebView({ id: 'wv-x-notif', partition: 'persist:x-0', src: 'https://x.com/notifications' });
  const reader = createWebView({ id: 'x-home-reader-persist_x-0', partition: 'persist:x-0', src: 'https://x.com/home' });
  webviews.push(notifications);
  const used = [];
  const compose = () => runtime.executeCompose({ accountId: '@alice' }, {}, async (request, context) => used.push(context.webview));
  const posting = compose();
  await Promise.resolve();
  assert.deepEqual(opened, ['persist:x-0']);
  assert.equal(runtime.isPosting(), true);
  assert.deepEqual(used, []);
  wake(reader);
  await posting;
  assert.deepEqual(used, [reader]);
  assert.equal(runtime.isPosting(), false);

  // ホームのカラムがないアカウントでは、これまでどおりほかのカラムを使う
  const fallback = compose();
  await Promise.resolve();
  wake(null);
  await fallback;
  assert.deepEqual(used, [reader, notifications]);
});

test('Compose never uses the hidden notification page', async () => {
  const { runtime, webviews } = createHarness();
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const notificationReader = createWebView({ id: 'x-notif-reader-0', partition: 'persist:x-0', src: 'https://x.com/notifications' });
  webviews.push(notificationReader);
  const used = [];
  const compose = () => runtime.executeCompose({ accountId: '@alice' }, {}, async (request, context) => used.push(context.webview));
  await assert.rejects(compose(), /requires a Home Column/);
  const search = createWebView({ id: 'wv-x-search', partition: 'persist:x-0', src: 'https://x.com/search?q=a' });
  webviews.push(search);
  await compose();
  assert.deepEqual(used, [search]);
});

test('a page being posted from is not released until the post ends', async () => {
  const page = createWebView({ id: 'x-notif-reader-0', partition: 'persist:x-0', src: 'https://x.com/notifications' });
  const { runtime, webviews } = createHarness({ openHomePageForPosting: async () => page });
  webviews.push(page);
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  await runtime.executeCompose({ accountId: '@alice' }, {}, async () => {
    assert.equal(runtime.releaseNotificationReader('persist:x-0'), false);
    assert.equal(runtime.disposeNotificationReaders(), 0);
    assert.equal(page.removed, undefined);
  });
  assert.equal(runtime.releaseNotificationReader('persist:x-0'), true);
  assert.equal(page.removed, true);
});

test('Compose never takes the hidden Home page from the document when its readiness can be checked', async () => {
  let answer = null;
  const opened = [];
  const { runtime, webviews } = createHarness({
    openHomePageForPosting: async partition => { opened.push(partition); return answer(); },
  });
  runtime.syncAccounts([{ username: '@alice', partition: 'persist:x-0' }]);
  const reader = createWebView({ id: 'x-home-reader-persist_x-0', partition: 'persist:x-0', src: 'https://x.com/home' });
  const notifications = createWebView({ id: 'wv-x-notif', partition: 'persist:x-0', src: 'https://x.com/notifications' });
  webviews.push(reader, notifications);
  const used = [];
  const compose = () => runtime.executeCompose({ accountId: '@alice' }, {}, async (request, context) => used.push(context.webview));

  answer = () => { throw new Error('X のホームを開けませんでした'); };
  await assert.rejects(compose(), /X のホームを開けませんでした/);
  assert.deepEqual(used, [], 'a page that is not ready is never used');
  answer = () => reader;
  await compose();
  assert.deepEqual(used, [reader]);
  // ログインしていないページは null になる。画面外のページではなく、表示中のカラムを使う
  answer = () => null;
  await compose();
  assert.deepEqual(used, [reader, notifications]);
  assert.deepEqual(opened, Array(3).fill('persist:x-0'));

  // 表示中の X のホームがあれば、画面外のページは開かない
  const home = createWebView({ id: 'wv-x-home', partition: 'persist:x-0', src: 'https://x.com/home' });
  webviews.push(home);
  await compose();
  assert.deepEqual(used.at(-1), home);
  assert.equal(opened.length, 3);
});

test('removing every account closes the notification pages that are being read too', async () => {
  const { runtime, reader, detached, read, hold, finish } = await openNotificationReader();
  hold();
  reader.executeJavaScript = async () => 'notifications-clicked';
  const reading = assert.rejects(read(), /通知ページを閉じた/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runtime.disposeNotificationReaders(), 0);
  assert.equal(runtime.disposeNotificationReaders({ force: true }), 1);
  assert.equal(reader.removed, true);
  assert.deepEqual(detached, [31]);
  finish();
  await reading;
});
