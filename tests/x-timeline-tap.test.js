const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fixture = require('./fixtures/x-home-timeline.json');
const { createXTimelineTap } = require('../src/main/x-timeline-tap');

function createContents({ bodies = {} } = {}) {
  const contents = new EventEmitter();
  const debuggerApi = new EventEmitter();
  debuggerApi.attached = false;
  debuggerApi.commands = [];
  debuggerApi.attach = () => { debuggerApi.attached = true; };
  debuggerApi.detach = () => { debuggerApi.attached = false; };
  debuggerApi.isAttached = () => debuggerApi.attached;
  debuggerApi.sendCommand = async (method, params) => {
    debuggerApi.commands.push(method);
    if (method === 'Network.getResponseBody') return bodies[params.requestId];
    return {};
  };
  contents.debugger = debuggerApi;
  contents.destroyed = false;
  contents.isDestroyed = () => contents.destroyed;
  return contents;
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('reads Home timeline response bodies and ignores other requests', async () => {
  const contents = createContents({
    bodies: {
      home: { body: JSON.stringify(fixture), base64Encoded: false },
      encoded: { body: Buffer.from(JSON.stringify(fixture)).toString('base64'), base64Encoded: true },
    },
  });
  const tap = createXTimelineTap({ resolveContents: id => (id === 7 ? contents : null) });
  const captured = [];
  assert.equal(await tap.attach(7, timeline => captured.push(timeline)), true);
  assert.deepEqual(contents.debugger.commands, ['Network.enable', 'Network.setBlockedURLs']);

  const emit = (method, params) => contents.debugger.emit('message', {}, method, params);
  emit('Network.responseReceived', { requestId: 'other', response: { url: 'https://x.com/i/api/graphql/q/UserTweets', status: 200 } });
  emit('Network.loadingFinished', { requestId: 'other' });
  emit('Network.responseReceived', { requestId: 'home', response: { url: 'https://x.com/i/api/graphql/q/HomeTimeline', status: 200 } });
  emit('Network.loadingFinished', { requestId: 'home' });
  emit('Network.responseReceived', { requestId: 'encoded', response: { url: 'https://x.com/i/api/graphql/q/HomeLatestTimeline', status: 200 } });
  emit('Network.loadingFinished', { requestId: 'encoded' });
  await flush();

  assert.equal(contents.debugger.commands.filter(name => name === 'Network.getResponseBody').length, 2);
  assert.deepEqual(captured.map(item => item.timeline), ['for-you', 'following']);
  assert.equal(captured[0].posts.length, 3);
});

test('refuses contents that are missing or already debugged and cleans up on destroy', async () => {
  const busy = createContents();
  busy.debugger.attached = true;
  const contents = createContents();
  const tap = createXTimelineTap({ resolveContents: id => ({ 1: busy, 2: contents }[id] || null) });
  assert.equal(await tap.attach(1, () => {}), false);
  assert.equal(await tap.attach(3, () => {}), false);
  assert.equal(await tap.attach(2, () => {}), true);
  contents.emit('destroyed');
  assert.equal(tap.isAttached(2), false);
  assert.equal(contents.debugger.listenerCount('message'), 0);
});

test('detach releases the debugger', async () => {
  const contents = createContents();
  const tap = createXTimelineTap({ resolveContents: () => contents });
  await tap.attach(5, () => {});
  assert.equal(tap.detach(5), true);
  assert.equal(contents.debugger.attached, false);
  assert.equal(tap.detach(5), false);
});

test('marks continued timeline pages by the cursor in the request', async () => {
  const { requestCursor } = require('../src/main/x-timeline-tap');
  const vars = value => encodeURIComponent(JSON.stringify(value));
  assert.equal(requestCursor({ url: `https://x.com/i/api/graphql/q/HomeLatestTimeline?variables=${vars({ count: 20 })}` }), '');
  assert.equal(requestCursor({ url: `https://x.com/i/api/graphql/q/HomeLatestTimeline?variables=${vars({ cursor: 'BOTTOM' })}` }), 'BOTTOM');
  assert.equal(requestCursor({ url: 'https://x.com/i/api/graphql/q/HomeTimeline', postData: JSON.stringify({ variables: { cursor: 'TOP' } }) }), 'TOP');
  assert.equal(requestCursor({ url: 'https://x.com/i/api/graphql/q/HomeTimeline', postData: 'not json' }), '');
  assert.equal(requestCursor({ url: 'https://x.com/i/api/2/notifications/all.json?count=20&cursor=NEWER' }), 'NEWER');

  const contents = createContents({ bodies: { first: { body: JSON.stringify(fixture), base64Encoded: false }, next: { body: JSON.stringify(fixture), base64Encoded: false } } });
  const tap = createXTimelineTap({ resolveContents: () => contents });
  const captured = [];
  await tap.attach(3, timeline => captured.push(timeline.requestCursor));
  const emit = (method, params) => contents.debugger.emit('message', {}, method, params);
  const url = 'https://x.com/i/api/graphql/q/HomeTimeline';
  emit('Network.requestWillBeSent', { requestId: 'first', request: { url, postData: JSON.stringify({ variables: { count: 20 } }) } });
  emit('Network.requestWillBeSent', { requestId: 'next', request: { url, postData: JSON.stringify({ variables: { cursor: 'BOTTOM' } }) } });
  for (const requestId of ['first', 'next']) {
    emit('Network.responseReceived', { requestId, response: { url, status: 200 } });
    emit('Network.loadingFinished', { requestId });
  }
  await flush();
  assert.deepEqual(captured, ['', 'BOTTOM']);
});

test('only a page load without seen posts counts as a complete first page', async () => {
  const contents = createContents({ bodies: { load: { body: JSON.stringify(fixture), base64Encoded: false }, poll: { body: JSON.stringify(fixture), base64Encoded: false }, unknown: { body: JSON.stringify(fixture), base64Encoded: false } } });
  const tap = createXTimelineTap({ resolveContents: () => contents });
  const captured = [];
  await tap.attach(4, timeline => captured.push(timeline.firstPage));
  const emit = (method, params) => contents.debugger.emit('message', {}, method, params);
  const url = 'https://x.com/i/api/graphql/q/HomeLatestTimeline';
  emit('Network.requestWillBeSent', { requestId: 'load', request: { url, postData: JSON.stringify({ variables: { count: 20 } }) } });
  emit('Network.requestWillBeSent', { requestId: 'poll', request: { url, postData: JSON.stringify({ variables: { seenTweetIds: ['1'] } }) } });
  for (const requestId of ['load', 'poll', 'unknown']) {
    emit('Network.responseReceived', { requestId, response: { url, status: 200 } });
    emit('Network.loadingFinished', { requestId });
  }
  await flush();
  assert.deepEqual(captured, [true, false, false]);
});

test('hidden pages block X media but never X scripts or API calls', async () => {
  const { HIDDEN_PAGE_BLOCKED_URLS } = require('../src/main/x-timeline-tap');
  // CDP URL patterns: '*' matches any characters.
  const toRegExp = pattern => new RegExp(`^${pattern.split('*').map(part => part.replace(/[.?+^$()|[\]{}\\/]/g, '\\$&')).join('.*')}$`);
  const blocked = url => HIDDEN_PAGE_BLOCKED_URLS.some(pattern => toRegExp(pattern).test(url));
  assert.equal(blocked('https://pbs.twimg.com/media/A.jpg?name=small'), true);
  assert.equal(blocked('https://video.twimg.com/ext_tw_video/1/pu/vid/a.mp4'), true);
  assert.equal(blocked('https://abs.twimg.com/responsive-web/client-web/main.js'), false);
  assert.equal(blocked('https://x.com/i/api/graphql/q/HomeTimeline'), false);
  assert.equal(blocked('https://upload.x.com/i/media/upload.json'), false);
  // 画面外では見えない Web フォントも止める。スクリプト・API・添付の送信は止めない
  for (const font of ['https://abs.twimg.com/fonts/chirp-regular-web.woff2', 'https://abs.twimg.com/fonts/v1/chirp-bold-web.woff',
    'https://abs.twimg.com/responsive-web/client-web/chirp-extended-heavy-web.ebb34e4a.woff2']) assert.equal(blocked(font), true, font);
  for (const needed of ['https://abs.twimg.com/responsive-web/client-web/vendor.1a2b3c4a.js', 'https://abs.twimg.com/responsive-web/client-web/bundle.Compose.js',
    'https://x.com/home', 'https://api.x.com/graphql/q/HomeLatestTimelineQuery', 'https://x.com/i/api/graphql/q/CreateTweet',
    'https://upload.x.com/i/media/upload2.json?command=APPEND', 'https://upload.twitter.com/i/media/upload.json']) assert.equal(blocked(needed), false, needed);

  // Capturing still works when media blocking is unavailable.
  const contents = createContents();
  const original = contents.debugger.sendCommand;
  contents.debugger.sendCommand = async (method, params) => {
    if (method === 'Network.setBlockedURLs') throw new Error('unsupported');
    return original(method, params);
  };
  const tap = createXTimelineTap({ resolveContents: () => contents, logger: { warn() {} } });
  assert.equal(await tap.attach(8, () => {}), true);
  assert.equal(tap.isAttached(8), true);
});

test('media blocking can be lifted for a post with attachments and restored', async () => {
  const { HIDDEN_PAGE_BLOCKED_URLS } = require('../src/main/x-timeline-tap');
  const contents = createContents();
  const sent = [];
  const original = contents.debugger.sendCommand;
  contents.debugger.sendCommand = async (method, params) => {
    if (method === 'Network.setBlockedURLs') sent.push(params.urls.length);
    return original(method, params);
  };
  const tap = createXTimelineTap({ resolveContents: () => contents });
  await tap.attach(9, () => {});
  assert.equal(await tap.setMediaBlocked(9, false), true);
  assert.equal(await tap.setMediaBlocked(9, true), true);
  assert.deepEqual(sent, [HIDDEN_PAGE_BLOCKED_URLS.length, 0, HIDDEN_PAGE_BLOCKED_URLS.length]);
  assert.equal(await tap.setMediaBlocked(10, false), false, 'unknown pages are ignored');
});

const HOME = 'https://api.x.com/graphql/q/HomeLatestTimelineQuery';
const homeBody = () => ({ body: JSON.stringify(fixture), base64Encoded: false });
const missing = () => { throw new Error('No resource with given identifier found'); };

// attach 済みの tap と、CDP のイベントを送る emit、受け取ったもの・警告・本文の読み取りの記録
async function startTap(readBody = homeBody) {
  const contents = createContents();
  const captured = [];
  const warnings = [];
  const reads = [];
  const enabled = [];
  contents.debugger.sendCommand = async (method, params) => {
    if (method === 'Network.enable') enabled.push(params);
    if (method !== 'Network.getResponseBody') return {};
    reads.push(params.requestId);
    return readBody(params.requestId, contents);
  };
  const tap = createXTimelineTap({ resolveContents: () => contents, logger: { warn: (...args) => warnings.push(args.join(' ')) } });
  await tap.attach(1, timeline => captured.push(timeline));
  const emit = (method, params) => contents.debugger.emit('message', {}, `Network.${method}`, params);
  return { captured, contents, emit, enabled, reads, tap, warnings };
}

test('reads the new Query operations and reports them under their usual name', async () => {
  const { captured, emit } = await startTap();
  emit('requestWillBeSent', { requestId: '1', request: { url: HOME, method: 'POST', postData: '{"variables":{"count":20}}' } });
  emit('responseReceived', { requestId: '1', response: { url: HOME, status: 200 } });
  emit('loadingFinished', { requestId: '1' });
  await flush();
  assert.deepEqual(captured.map(item => [item.operation, item.timeline, item.firstPage]), [['HomeLatestTimeline', 'following', true]]);
});

test('does not read the body of a CORS preflight, which never has one', async () => {
  const { captured, emit, reads, warnings } = await startTap(id => (id === 'preflight' ? missing() : homeBody()));
  for (const [requestId, type, method] of [['preflight', 'Preflight', 'OPTIONS'], ['fetch', 'Fetch', 'GET']]) {
    emit('requestWillBeSent', { requestId, type, request: { url: HOME, method } });
    emit('responseReceived', { requestId, type, response: { url: HOME, status: 200 } });
    emit('loadingFinished', { requestId, encodedDataLength: type === 'Preflight' ? 0 : 500 });
  }
  await flush();
  assert.deepEqual(reads, ['fetch']);
  assert.equal(captured.length, 1);
  assert.deepEqual(warnings, []);
});

test('reads responses served by a cache, whose encoded length is zero', async () => {
  const { captured, emit } = await startTap();
  emit('requestWillBeSent', { requestId: '1', request: { url: HOME } });
  emit('responseReceived', { requestId: '1', response: { url: HOME, status: 200, fromServiceWorker: true } });
  emit('loadingFinished', { requestId: '1', encodedDataLength: 0 });
  await flush();
  assert.equal(captured.length, 1);
});

test('stays quiet only about responses lost to a page change', async () => {
  const load = emit => {
    emit('responseReceived', { requestId: '1', response: { url: HOME, status: 200 } });
    emit('loadingFinished', { requestId: '1' });
  };
  const left = await startTap((_, contents) => { contents.emit('did-navigate', {}, 'https://x.com/home'); return missing(); });
  load(left.emit);
  await flush();
  assert.deepEqual(left.warnings, []);

  const stayed = await startTap(missing);
  load(stayed.emit);
  await flush();
  assert.match(stayed.warnings.join(), /Could not read timeline response HomeLatestTimeline No resource/);

  const broken = await startTap((_, contents) => { contents.emit('did-navigate', {}, 'https://x.com/home'); return { body: '{', base64Encoded: false }; });
  load(broken.emit);
  await flush();
  assert.equal(broken.warnings.length, 1, 'other failures are still reported');

  left.tap.detach(1);
  assert.equal(left.contents.listenerCount('did-navigate'), 0);
});

test('discards a response read for a page that X has already left', async () => {
  let release;
  const { captured, contents, emit, warnings } = await startTap(id => (
    id === 'old' ? new Promise(resolve => { release = () => resolve(homeBody()); }) : homeBody()));
  const respond = requestId => {
    emit('requestWillBeSent', { requestId, request: { url: HOME, postData: '{"variables":{"count":20}}' } });
    emit('responseReceived', { requestId, response: { url: HOME, status: 200 } });
    emit('loadingFinished', { requestId });
  };
  respond('old');
  contents.emit('did-navigate', {}, 'https://x.com/home');
  respond('new');
  await flush();
  assert.equal(captured.length, 1);
  release();
  await flush();
  assert.equal(captured.length, 1, 'the old page must not overwrite the new one');
  assert.deepEqual(warnings, []);
  // 移った後のページの応答は、続けて受け取る
  respond('next');
  await flush();
  assert.equal(captured.length, 2);
});

test('a redirected request keeps its original variables', async () => {
  const { captured, emit } = await startTap();
  emit('requestWillBeSent', { requestId: '1', request: { url: HOME, postData: '{"variables":{"cursor":"OLDER"}}' } });
  emit('requestWillBeSent', { requestId: '1', request: { url: HOME }, redirectResponse: { status: 302 } });
  emit('responseReceived', { requestId: '1', response: { url: HOME, status: 200 } });
  emit('loadingFinished', { requestId: '1' });
  // 別のページへ転送されたものは読まない
  emit('requestWillBeSent', { requestId: '2', request: { url: HOME } });
  emit('requestWillBeSent', { requestId: '2', request: { url: 'https://x.com/login' }, redirectResponse: { status: 302 } });
  emit('responseReceived', { requestId: '2', response: { url: 'https://x.com/login', status: 200 } });
  emit('loadingFinished', { requestId: '2' });
  await flush();
  assert.deepEqual(captured.map(item => item.requestCursor), ['OLDER']);
});

test('reads seen posts and cursors in either spelling from the query or the body', () => {
  const { requestKind } = require('../src/main/x-timeline-tap');
  const query = variables => ({ url: `${HOME}?variables=${encodeURIComponent(JSON.stringify(variables))}` });
  const body = variables => ({ url: HOME, postData: JSON.stringify({ variables }) });
  for (const request of [query, body]) {
    assert.deepEqual(requestKind(request({ seen_tweet_ids: ['1'] })), { cursor: '', partial: true });
    assert.deepEqual(requestKind(request({ seenTweetIds: ['1'], cursor: 'A' })), { cursor: 'A', partial: true });
    assert.deepEqual(requestKind(request({ seen_tweet_ids: [], cursor: 5 })), { cursor: '', partial: false });
  }
  assert.deepEqual(requestKind({ ...query({ seen_tweet_ids: ['1'] }), postData: '{"variables":{"count":20}}' }), { cursor: '', partial: true });
  for (const postData of ['null', '[]', '"text"', '{"variables":null}']) {
    assert.deepEqual(requestKind({ url: `${HOME}?variables=null`, postData }), { cursor: '', partial: false }, postData);
  }
});

test('limits how much response data Chromium keeps for each hidden page', async () => {
  const { enabled } = await startTap();
  assert.deepEqual(enabled, [{ maxTotalBufferSize: 12 * 1024 * 1024, maxResourceBufferSize: 8 * 1024 * 1024 }]);
});

test('a response belongs to the page that requested it, even when its headers arrive after the page changed', async () => {
  const { captured, contents, emit, warnings } = await startTap();
  const request = requestId => emit('requestWillBeSent', { requestId, request: { url: HOME, postData: '{"variables":{"count":20}}' } });
  const respond = requestId => {
    emit('responseReceived', { requestId, response: { url: HOME, status: 200 } });
    emit('loadingFinished', { requestId });
  };
  request('old');
  request('redirected');
  contents.emit('did-navigate', {}, 'https://x.com/home');
  // 転送されても、最初に送ったページのもののまま
  emit('requestWillBeSent', { requestId: 'redirected', request: { url: HOME }, redirectResponse: { status: 302 } });
  request('new');
  ['old', 'redirected'].forEach(respond);
  await flush();
  assert.deepEqual(captured, [], 'the old page must not fill the new one');
  respond('new');
  await flush();
  assert.equal(captured.length, 1);
  assert.equal(captured[0].firstPage, true);
  assert.deepEqual(warnings, []);
});
