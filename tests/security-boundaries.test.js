const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { pathToFileURL } = require('node:url');
const { createAtprotoClient } = require('../src/main/bluesky-atproto-client');
const { createBlueskySessionVault } = require('../src/main/bluesky-session-vault');
const { inspect } = require('../scripts/check-secrets.cjs');
const { registerTrustedIpcHandler } = require('../src/main/electron-trust-policy');
const { createXAccountPauseStore } = require('../src/main/x-account-pause');
const { createXAutomationControl } = require('../src/main/x-automation-control');
const { createXVideoFileService } = require('../src/main/x-video-file');
const { createXVideoFileAccess } = require('../src/main/x-video-file-access');
const { createXWebviewFileAttach } = require('../src/main/x-webview-file-attach');

test('deletes only records of the authenticated owner and expected collection', async () => {
  const calls = [];
  const client = createAtprotoClient({ fetchImpl: async (url, options) => {
    calls.push(options);
    return { ok: true, text: async () => '{}' };
  } });
  for (const [operation, collection] of [
    ['unlike', 'app.bsky.feed.like'], ['unrepost', 'app.bsky.feed.repost'], ['unfollow', 'app.bsky.graph.follow'],
  ]) {
    for (const uri of [`at://did:plc:bob/${collection}/1`, 'https://evil.test/1', `at://did:plc:alice/wrong/1`, `at://did:plc:alice/${collection}/..`]) {
      assert.throws(() => client[operation]('fixture', 'did:plc:alice', uri), /ownership/);
    }
    const count = calls.length;
    await client[operation]('fixture', 'did:plc:alice', `at://did:plc:alice/${collection}/123`);
    assert.equal(calls.length, count + 1);
    assert.deepEqual(JSON.parse(calls.at(-1).body), { repo: 'did:plc:alice', collection, rkey: '123' });
    assert.equal(calls.at(-1).redirect, 'error');
    assert.equal(calls.at(-1).credentials, 'omit');
  }
  assert.equal(calls.length, 3);
});

test('refuses the safeStorage plaintext fallback before persisting a session', () => {
  const vault = createBlueskySessionVault({ filePath: 'unused', safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'basic_text',
    encryptString: () => assert.fail('must not encrypt with fallback'),
  } });
  assert.throws(() => vault.save({}), /encryption is unavailable/);
});

test('secret detection returns redacted locations for synthetic credentials', () => {
  const key = ['sk-', 'proj-', 'a'.repeat(40)].join('');
  const findings = inspect(`const value = '${key}';`);
  assert.deepEqual(findings, [{ line: 1, rule: 'provider-key' }]);
  assert.equal(JSON.stringify(findings).includes(key), false);
  assert.equal(inspect('const apiKey = process.env.API_KEY;').length, 0);
  assert.equal(inspect(`apiKey = '${'a'.repeat(24)}'`).length, 1);
});

// main.js と同じ組み立てで、動画の IPC を画面からの呼び出しとして試す
function createVideoIpc({ allowed = () => true } = {}) {
  const commands = [];
  const contents = {
    isDestroyed: () => false,
    getURL: () => 'https://x.com/home',
    debugger: { isAttached: () => true, sendCommand: async (method, params) => {
      commands.push([method, params]);
      return { result: { objectId: 'input' }, node: { backendNodeId: 1 } };
    } },
  };
  const indexPath = path.resolve('src/index.html');
  const frame = { url: pathToFileURL(indexPath).toString(), parent: null };
  const owner = Object.assign(new EventEmitter(), { id: 1 });
  const access = createXVideoFileAccess({ files: createXVideoFileService({
    exists: () => true, resolveFfmpeg: () => 'fixture', runTrim: async () => {}, removeFile: async () => {},
    stat: async () => ({ size: 10, isFile: () => true }), realpath: async filePath => filePath,
  }) });
  const service = createXWebviewFileAttach({
    resolveContents: (sender, id) => (sender === owner && id === 7 ? contents : null),
    allowsPage: () => allowed(),
    resolveVideoFile: token => access.resolve(token),
    logger: { warn() {} },
  });
  const handlers = new Map();
  const ipcMain = { handle: (channel, handler) => handlers.set(channel, handler) };
  const handle = (channel, handler) => registerTrustedIpcHandler({ ipcMain, indexPath, channel, handler });
  handle('register-video-file', (_, filePath) => access.register(filePath));
  handle('trim-video', (event, input) => access.trim(event.sender, input));
  handle('x-attach-video-file', (event, ...args) => service.attach(event.sender, ...args));
  const invoke = async (channel, ...args) => handlers.get(channel)({ sender: owner, senderFrame: frame }, ...args);
  const invokeAs = async (sender, channel, ...args) => handlers.get(channel)({ sender, senderFrame: frame }, ...args);
  return { commands, invoke, invokeAs };
}

const SUBMISSION = 'submission-token-0001';
const filesSentToX = commands => commands.filter(([method]) => method === 'DOM.setFileInputFiles').map(([, params]) => params.files);

test('a local file reaches X only through a token the main process issued for it', async () => {
  const { commands, invoke, invokeAs } = createVideoIpc();
  const video = path.resolve('clip.mp4');
  const { token } = await invoke('register-video-file', video);
  const attach = (id, file) => invoke('x-attach-video-file', id, file, SUBMISSION);

  // 動画の名前でも、登録していないパスは受け付けない
  for (const file of [video, path.resolve('bluesky-session.vault'), 'clip.mp4', '', null, { toString: () => token }, `${token}0`]) {
    const result = await attach(7, file);
    assert.equal(result.status, 'failed');
    assert.match(result.message, /選び直して/);
    await assert.rejects(invoke('trim-video', { token: file, filePath: video, startSec: 0, endSec: 5 }), /選び直して/);
  }
  assert.equal((await attach(8, token)).status, 'failed');
  assert.equal((await invokeAs({ id: 2 }, 'x-attach-video-file', 7, token, SUBMISSION)).status, 'failed');
  for (const file of ['bluesky-session.vault', 'Cookies', 'secret.txt'].map(name => path.resolve(name))) {
    const refused = await invoke('register-video-file', file);
    assert.equal(refused.status, 'failed');
    assert.equal('token' in refused, false);
  }
  assert.deepEqual(commands, []);

  assert.deepEqual(await attach(7, token), { status: 'attached', size: 10 });
  const trimmed = await invoke('trim-video', { token, startSec: 0, endSec: 5, durationSec: 10 });
  assert.equal((await attach(7, trimmed.path)).status, 'failed', 'not even the path of a trimmed file');
  assert.equal((await attach(7, trimmed.token)).status, 'attached');
  assert.deepEqual(filesSentToX(commands), [[video], [trimmed.path]]);
});

test('no video reaches an account that is stopped or whose automation was not agreed to', async () => {
  // 実際の停止状態と同意（ADR 0013・0014）で判定する
  const control = createXAutomationControl({ store: createXAccountPauseStore(), setTimer: () => 0, clearTimer() {} });
  const { commands, invoke } = createVideoIpc({ allowed: () => control.allowsPage('persist:x-0') });
  const { token } = await invoke('register-video-file', path.resolve('clip.mp4'));
  const attach = () => invoke('x-attach-video-file', 7, token, SUBMISSION);

  assert.match((await attach()).message, /自動化機能を使わない/);
  control.setEnabled(true);
  for (const reason of ['rate-limit', 'locked']) {
    control.pause('persist:x-0', reason);
    assert.equal((await attach()).status, 'failed', reason);
  }
  assert.deepEqual(commands, []);
  control.resume('persist:x-0');
  assert.equal((await attach()).status, 'attached');
  control.setEnabled(false);
  assert.equal((await attach()).status, 'failed');
  assert.equal(filesSentToX(commands).length, 1);
});

test('the main process wires the video requests through those checks', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'src/main.js'), 'utf8').replace(/\s+/g, ' ');
  assert.match(main, /allowsPage: contents => xAutomationControl\.allowsPage\(xPartitionOfContents\(contents\)\)/);
  assert.match(main, /resolveVideoFile: token => xVideoFileAccess\.resolve\(token\)/);
  assert.match(main, /handleTrustedIpc\('trim-video', \(event, input\) => xVideoFileAccess\.trim\(event\.sender, input\)\)/);
});
