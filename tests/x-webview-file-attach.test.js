const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const test = require('node:test');
const vm = require('node:vm');
const { createXTimelineTap } = require('../src/main/x-timeline-tap');
const { createXWebviewFileAttach } = require('../src/main/x-webview-file-attach');

const VIDEO = 'C:\\media\\clip.mp4';
const FILE_TOKEN = 'issued-file-token';
const SUBMISSION = 'submission-token-0001';
const flush = () => new Promise(resolve => setImmediate(resolve));

// commands は実行順の記録。respond で CDP の応答や失敗を差し替える
function createContents({ attached = false, url = 'https://x.com/home', respond = () => undefined } = {}) {
  const contents = new EventEmitter();
  const api = new EventEmitter();
  const calls = [];
  let isAttached = attached;
  Object.assign(api, {
    isAttached: () => isAttached,
    attach(version) {
      if (isAttached) throw new Error('Debugger is already attached to the target');
      isAttached = true;
      calls.push(['attach', version]);
    },
    detach() {
      isAttached = false;
      calls.push(['detach']);
      api.emit('detach');
    },
    async sendCommand(method, params) {
      if (!isAttached) throw new Error('No target available');
      calls.push([method, params]);
      const response = await respond(method, params);
      if (response !== undefined) return response;
      if (method === 'Runtime.evaluate') return { result: { objectId: 'input-1' } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 42 } };
      return {};
    },
  });
  contents.debugger = api;
  contents.destroyed = false;
  contents.isDestroyed = () => contents.destroyed;
  contents.url = url;
  contents.getURL = () => contents.url;
  return { contents, calls, names: () => calls.map(([name]) => name) };
}

function createService(contents, overrides = {}) {
  return createXWebviewFileAttach({
    resolveContents: () => contents,
    allowsPage: () => true,
    resolveVideoFile: async token => ({ path: token === FILE_TOKEN ? VIDEO : token, size: 1234 }),
    logger: { warn() {} },
    ...overrides,
  });
}

test('attaches the debugger only for the upload and releases it afterwards', async () => {
  const { contents, calls } = createContents();
  const result = await createService(contents).attach({ id: 1 }, 7, FILE_TOKEN, SUBMISSION);

  assert.deepEqual(result, { status: 'attached', size: 1234 });
  assert.deepEqual(calls.map(([name]) => name), [
    'attach', 'Runtime.evaluate', 'DOM.describeNode', 'DOM.setFileInputFiles', 'Runtime.releaseObject', 'detach',
  ]);
  const { expression } = calls[1][1];
  assert.match(expression, /input\[type="file"\]\[data-sd-file-input-token="submission-token-0001"\]/);
  assert.match(expression, /\[data-testid="tweetTextarea_0"\]\[data-sd-compose-token="submission-token-0001"\]/);
  assert.deepEqual(calls[2][1], { objectId: 'input-1' });
  assert.deepEqual(calls[3][1], { files: [VIDEO], backendNodeId: 42 });
  assert.equal(contents.debugger.listenerCount('detach'), 0);
});

test('borrows a debugger that is already attached and never detaches it', async () => {
  const ok = createContents({ attached: true });
  assert.equal((await createService(ok.contents).attach({}, 7, FILE_TOKEN, SUBMISSION)).status, 'attached');
  const failing = createContents({
    attached: true,
    respond: method => { if (method === 'DOM.setFileInputFiles') throw new Error('Not allowed'); },
  });
  assert.equal((await createService(failing.contents).attach({}, 7, FILE_TOKEN, SUBMISSION)).status, 'failed');

  for (const { contents, names } of [ok, failing]) {
    assert.equal(names().includes('attach'), false);
    assert.equal(names().includes('detach'), false);
    assert.equal(names().at(-1), 'Runtime.releaseObject');
    assert.equal(contents.debugger.isAttached(), true);
  }
});

test('an upload through a tapped page keeps its timeline capture running', async () => {
  const { contents } = createContents();
  const tap = createXTimelineTap({ resolveContents: () => contents });
  await tap.attach(7, () => {});
  assert.equal((await createService(contents).attach({}, 7, FILE_TOKEN, SUBMISSION)).status, 'attached');
  assert.equal(tap.isAttached(7), true);
  assert.equal(contents.debugger.isAttached(), true);
  assert.equal(contents.debugger.listenerCount('message'), 1);
});

test('releases its own debugger when any step of the upload fails', async () => {
  for (const failing of ['Runtime.evaluate', 'DOM.describeNode', 'DOM.setFileInputFiles', 'Runtime.releaseObject']) {
    const { contents, names } = createContents({
      respond: method => { if (method === failing) throw new Error('target closed'); },
    });
    const result = await createService(contents).attach({}, 7, FILE_TOKEN, SUBMISSION);
    // 後始末の失敗だけなら、添付そのものは成功している
    assert.equal(result.status, failing === 'Runtime.releaseObject' ? 'attached' : 'failed', failing);
    assert.equal(names().at(-1), 'detach', failing);
    assert.equal(contents.debugger.isAttached(), false, failing);
  }
});

test('reports a page without a marked file input', async () => {
  const { contents, names } = createContents({
    respond: method => (method === 'Runtime.evaluate' ? { result: { type: 'object', subtype: 'null' } } : undefined),
  });
  const result = await createService(contents).attach({}, 7, FILE_TOKEN, SUBMISSION);
  assert.match(result.message, /ファイル入力欄が見つかりません/);
  assert.equal(names().includes('DOM.setFileInputFiles'), false);
  assert.equal(names().at(-1), 'detach');
});

test('never touches a missing, destroyed or non-X page', async () => {
  const missing = await createService(null, { resolveVideoFile: () => assert.fail('must not look at the file') })
    .attach({}, 7, FILE_TOKEN, SUBMISSION);
  assert.equal(missing.status, 'failed');

  const destroyed = createContents();
  destroyed.contents.destroyed = true;
  const pages = [destroyed, ...['about:blank', 'http://x.com/home', 'https://bsky.app/', 'https://x.com.evil.test/', 'https://evilx.com/']
    .map(url => createContents({ url }))];
  for (const { contents, calls } of pages) {
    assert.equal((await createService(contents).attach({}, 7, FILE_TOKEN, SUBMISSION)).status, 'failed');
    assert.deepEqual(calls, []);
  }
});

test('marks exactly one composer and one file input, or attaches nothing', async () => {
  const { contents, calls } = createContents();
  await createService(contents).attach({}, 7, FILE_TOKEN, SUBMISSION);
  const input = {};
  const evaluate = (boxes, inputs) => vm.runInNewContext(calls[1][1].expression, {
    document: { querySelectorAll: selector => Array(selector.startsWith('input') ? inputs : boxes).fill(input) },
  });
  assert.equal(evaluate(1, 1), input);
  // 投稿欄が作り直された・入力欄だけが残った・目印が重なった
  for (const [boxes, inputs] of [[0, 1], [1, 0], [2, 1], [1, 2]]) assert.equal(evaluate(boxes, inputs), null);
});

test('refuses a malformed submission token before touching the file or the page', async () => {
  const { contents, calls } = createContents();
  const service = createService(contents, { resolveVideoFile: () => assert.fail('must not look at the file') });
  for (const token of [undefined, '', 'short', `${SUBMISSION}"]`, 'a'.repeat(65), { toString: () => SUBMISSION }]) {
    const result = await service.attach({}, 7, FILE_TOKEN, token);
    assert.match(result.message, /添付先の投稿欄/);
  }
  assert.deepEqual(calls, []);
});

test('attaches nothing to an account that is stopped or without consent', async () => {
  const stopped = createContents();
  const service = createService(stopped.contents, {
    allowsPage: contents => { assert.equal(contents, stopped.contents); return false; },
    resolveVideoFile: () => assert.fail('must not look at the file'),
  });
  const result = await service.attach({}, 7, FILE_TOKEN, SUBMISSION);
  assert.equal(result.status, 'failed');
  assert.match(result.message, /操作を止めている/);
  assert.deepEqual(stopped.calls, []);

  // ファイルを確かめている間に止められた
  let allowed = true;
  const paused = createContents();
  const late = createService(paused.contents, {
    allowsPage: () => allowed,
    resolveVideoFile: async () => { allowed = false; return { path: VIDEO, size: 1 }; },
  });
  assert.equal((await late.attach({}, 7, FILE_TOKEN, SUBMISSION)).status, 'failed');
  assert.deepEqual(paused.calls, []);
});

test('refuses a file that fails validation before touching the page', async () => {
  const { contents, calls } = createContents();
  const service = createService(contents, {
    resolveVideoFile: async () => { throw Object.assign(new Error('動画ファイルが空です'), { code: 'INVALID_VIDEO_FILE' }); },
  });
  assert.deepEqual(await service.attach({}, 7, FILE_TOKEN, SUBMISSION), { status: 'failed', message: '動画ファイルが空です' });
  assert.deepEqual(calls, []);
});

test('survives the page being destroyed in the middle of an upload', async () => {
  const { contents, names } = createContents({
    respond: method => {
      if (method !== 'DOM.setFileInputFiles') return undefined;
      contents.destroyed = true;
      throw new Error('target closed while handling command');
    },
  });
  assert.equal((await createService(contents).attach({}, 7, FILE_TOKEN, SUBMISSION)).status, 'failed');
  assert.equal(names().includes('detach'), false);
});

test('does not detach a debugger that another feature attached after ours was dropped', async () => {
  const { contents, names } = createContents({
    respond: method => {
      if (method !== 'DOM.setFileInputFiles') return;
      contents.debugger.detach();
      contents.debugger.attach('1.3');
    },
  });
  await createService(contents).attach({}, 7, FILE_TOKEN, SUBMISSION);
  assert.equal(names().filter(name => name === 'detach').length, 1);
  assert.equal(contents.debugger.isAttached(), true);
});

test('runs uploads to the same page one at a time, even after a failure', async () => {
  let release;
  let running = 0;
  const { contents, names } = createContents({
    respond: async (method, params) => {
      if (method !== 'DOM.setFileInputFiles') return;
      running += 1;
      assert.equal(running, 1);
      if (params.files[0] === 'first.mp4') {
        await new Promise(resolve => { release = resolve; });
        running -= 1;
        throw new Error('first failed');
      }
      running -= 1;
    },
  });
  const service = createService(contents);
  const first = service.attach({}, 7, 'first.mp4', SUBMISSION);
  const second = service.attach({}, 7, 'second.mp4', SUBMISSION);
  await flush();
  assert.equal(names().filter(name => name === 'attach').length, 1);
  release();
  assert.deepEqual([(await first).status, (await second).status], ['failed', 'attached']);
  assert.equal(names().filter(name => name === 'attach').length, 2);
  assert.equal(names().filter(name => name === 'detach').length, 2);
  assert.equal(contents.debugger.isAttached(), false);
});

test('attaches nothing when the account is stopped or the page changes while the debugger answers', async () => {
  const changes = {
    stopped: { apply: page => { page.allowed = false; }, message: /操作を止めている/ },
    'left X': { apply: page => { page.contents.url = 'https://example.com/'; }, message: /Xのページ以外/ },
    'no longer HTTPS': { apply: page => { page.contents.url = 'http://x.com/home'; }, message: /Xのページ以外/ },
    destroyed: { apply: page => { page.contents.destroyed = true; }, message: /閉じられた/ },
  };
  for (const [name, { apply, message }] of Object.entries(changes)) {
    for (const during of ['Runtime.evaluate', 'DOM.describeNode']) {
      for (const attached of [false, true]) {
        const label = `${name} during ${during}, ${attached ? 'borrowed' : 'own'} debugger`;
        const page = { allowed: true };
        const { contents, calls, names } = createContents({
          attached,
          respond: async method => {
            if (method !== during) return;
            await flush();
            apply(page);
          },
        });
        page.contents = contents;
        const result = await createService(contents, { allowsPage: () => page.allowed }).attach({}, 7, FILE_TOKEN, SUBMISSION);
        assert.equal(result.status, 'failed', label);
        assert.match(result.message, message, label);
        assert.equal(names().includes('DOM.setFileInputFiles'), false, label);
        if (during === 'Runtime.evaluate') assert.equal(names().includes('DOM.describeNode'), false, label);
        assert.deepEqual(calls.find(([method]) => method === 'Runtime.releaseObject'), ['Runtime.releaseObject', { objectId: 'input-1' }], label);
        // 自分で繋いだ接続だけを外す。破棄されたページの接続は、ページと一緒になくなっている
        assert.equal(names().includes('detach'), !attached && name !== 'destroyed', label);
        assert.equal(contents.debugger.listenerCount('detach'), 0, label);
      }
    }
  }
});
