const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { GRAPHQL_URLS, createXPageDiagnostics, operation } = require('../src/main/x-page-diagnostics');

test('captures repeated detail attempts and errors without recording URLs or credentials', () => {
  const hooks = {};
  const filters = {};
  const view = new EventEmitter();
  view.id = 42;
  view.getURL = () => 'https://x.com/private_user/status/123';
  view.session = { webRequest: Object.fromEntries(['onSendHeaders', 'onCompleted', 'onErrorOccurred'].map(key => [key, (filter, callback) => {
    filters[key] = filter;
    hooks[key] = callback;
  }])) };
  let clock = 1000;
  let report;
  const diagnostics = createXPageDiagnostics({ now: () => clock, save: data => { report = data; }, setTimer: () => 1, clearTimer() {} });
  diagnostics.attachContents(view);
  for (const filter of Object.values(filters)) assert.deepEqual(filter, { urls: GRAPHQL_URLS });
  const details = { id: 1, webContentsId: 42, url: 'https://x.com/i/api/graphql/query/TweetDetail?variables=SECRET', requestHeaders: { authorization: 'SECRET' } };
  hooks.onSendHeaders(details);
  clock += 15000;
  view.emit('ipc-message', {}, 'x-page-diagnostic', { phase: 'stalled', elapsedMs: 15000, text: 'SECRET' });
  hooks.onErrorOccurred({ ...details, error: 'net::ERR_ABORTED' });
  diagnostics.blocked(details);
  hooks.onSendHeaders({ ...details, id: 2 });
  hooks.onCompleted({ ...details, id: 2, statusCode: 200 });
  diagnostics.flush();
  assert.equal(report.events.find(event => event.type === 'network-error').elapsedMs, 15000);
  assert.ok(report.events.some(event => event.type === 'adblock'));
  assert.ok(report.events.some(event => event.status === 200));
  assert.doesNotMatch(JSON.stringify(report), /SECRET|private_user|https/);
  assert.equal(operation('https://example.com/graphql/id/TweetDetail'), null);
});

test('diagnostic history is bounded', () => {
  let report;
  const diagnostics = createXPageDiagnostics({ save: data => { report = data; }, setTimer: () => 1, clearTimer() {} });
  for (let count = 0; count < 250; count++) diagnostics.blocked({ url: 'https://x.com/i/api/graphql/id/TweetDetail', webContentsId: 1 });
  diagnostics.flush();
  assert.equal(report.events.length, 200);
});

test('only GraphQL requests on X hosts pass the session hook filter', () => {
  // Mirrors Chromium match patterns: "*" in the path matches any characters.
  const matches = url => GRAPHQL_URLS.some(pattern => {
    const [, scheme, host, pathPattern] = pattern.match(/^([^:]+):\/\/([^/]+)(\/.*)$/);
    const parsed = new URL(url);
    const pathRe = new RegExp(`^${pathPattern.replace(/\./g, '\\.').replace(/\*/g, '.*')}$`);
    return (scheme === '*' || `${scheme}:` === parsed.protocol) && host === parsed.hostname && pathRe.test(parsed.pathname + parsed.search);
  });
  assert.equal(matches('https://x.com/i/api/graphql/abc/TweetDetail?variables=1'), true);
  assert.equal(matches('https://api.x.com/graphql/abc/TweetResultByRestId'), true);
  assert.equal(matches('https://pbs.twimg.com/media/abc.jpg'), false);
  assert.equal(matches('https://x.com/home'), false);
  for (const url of ['https://x.com/i/api/graphql/abc/TweetDetail', 'https://api.twitter.com/graphql/abc/TweetResultsByRestIds']) {
    assert.ok(operation(url));
    assert.equal(matches(url), true);
  }
});

test('saves asynchronously while running and synchronously on quit', async () => {
  const calls = [];
  let fire;
  const diagnostics = createXPageDiagnostics({
    save: async () => { calls.push('async'); throw new Error('disk full'); },
    saveSync: () => calls.push('sync'),
    setTimer: callback => { fire = callback; return 1; },
    clearTimer() {},
  });
  diagnostics.blocked({ url: 'https://x.com/i/api/graphql/id/TweetDetail', webContentsId: 1 });
  fire();
  await new Promise(resolve => setImmediate(resolve));
  diagnostics.flush();
  assert.deepEqual(calls, ['async', 'sync']);
});

test('passes every X GraphQL response status to an observer', () => {
  const hooks = {};
  const view = new EventEmitter();
  view.id = 42;
  view.getURL = () => 'https://x.com/home';
  view.session = { webRequest: Object.fromEntries(['onSendHeaders', 'onCompleted', 'onErrorOccurred'].map(key => [key, (filter, callback) => { hooks[key] = callback; }])) };
  const observed = [];
  const diagnostics = createXPageDiagnostics({ save() {}, setTimer: () => 1, clearTimer() {}, observeResponse: details => observed.push(details.statusCode) });
  diagnostics.attachContents(view);

  hooks.onCompleted({ id: 1, webContentsId: 42, url: 'https://x.com/i/api/graphql/a/HomeTimeline', statusCode: 429 });
  hooks.onCompleted({ id: 2, webContentsId: 42, url: 'https://x.com/i/api/graphql/a/TweetDetail', statusCode: 200 });

  assert.deepEqual(observed, [429, 200]);
});

test('records which X operation was rate limited, without its URL', () => {
  const hooks = {};
  const view = new EventEmitter();
  view.id = 42;
  view.getURL = () => 'https://x.com/home';
  view.session = { webRequest: Object.fromEntries(['onSendHeaders', 'onCompleted', 'onErrorOccurred'].map(key => [key, (filter, callback) => { hooks[key] = callback; }])) };
  let report;
  const diagnostics = createXPageDiagnostics({ save: data => { report = data; }, setTimer: () => 1, clearTimer() {} });
  diagnostics.attachContents(view);

  hooks.onCompleted({ id: 1, webContentsId: 42, url: 'https://x.com/i/api/graphql/abc/DataSaverMode?variables=SECRET', statusCode: 429 });
  hooks.onCompleted({ id: 2, webContentsId: 42, url: 'https://x.com/i/api/graphql/abc/HomeTimeline', statusCode: 200 });
  diagnostics.flush();

  assert.deepEqual(report.events.filter(event => event.type === 'rate-limit').map(event => event.operation), ['DataSaverMode']);
  assert.doesNotMatch(JSON.stringify(report), /SECRET|https/);
});

test('treats detail operations ending in Query as the same operation', () => {
  const at = name => operation(`https://x.com/i/api/graphql/id/${name}?variables=1`);
  assert.equal(at('TweetDetailQuery'), 'TweetDetail');
  assert.equal(at('TweetResultByRestIdQuery'), 'TweetResultByRestId');
  assert.equal(at('TweetResultsByRestIdsQuery'), 'TweetResultsByRestIds');
  assert.equal(at('HomeTimelineQuery'), null);
  assert.equal(operation('https://example.com/graphql/id/TweetDetailQuery'), null);
});

test('names a rate-limited operation the same way as the other records', () => {
  const hooks = {};
  const view = new EventEmitter();
  view.id = 42;
  view.getURL = () => 'https://x.com/home';
  view.session = { webRequest: Object.fromEntries(['onSendHeaders', 'onCompleted', 'onErrorOccurred'].map(key => [key, (filter, callback) => { hooks[key] = callback; }])) };
  let report;
  const diagnostics = createXPageDiagnostics({ save: data => { report = data; }, setTimer: () => 1, clearTimer() {} });
  diagnostics.attachContents(view);
  for (const path of ['i/api/graphql/abc/TweetDetailQuery?variables=SECRET', 'i/api/graphql/abc/HomeTimelineQuery', 'i/api/graphql/broken']) {
    hooks.onCompleted({ id: 1, webContentsId: 42, url: `https://x.com/${path}`, statusCode: 429 });
  }
  diagnostics.flush();
  assert.deepEqual(report.events.filter(event => event.type === 'rate-limit').map(event => event.operation), ['TweetDetail', 'HomeTimeline', 'unknown']);
  assert.deepEqual(report.events.filter(event => event.type === 'response').map(event => event.operation), ['TweetDetail']);
});
