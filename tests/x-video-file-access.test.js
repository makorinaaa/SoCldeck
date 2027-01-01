const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { MAX_TOKENS, TOKEN_TTL_MS, createXVideoFileAccess } = require('../src/main/x-video-file-access');

const VIDEO = path.resolve('clip.mp4');
const TRIMMED = path.join(os.tmpdir(), 'socialdeck_trim_fixture.mp4');

function createAccess(files = {}) {
  const calls = [];
  const state = { time: 0 };
  const access = createXVideoFileAccess({
    now: () => state.time,
    files: {
      validateSource: async filePath => ({ path: filePath, size: 1 }),
      validateUpload: async filePath => ({ path: filePath, size: 1 }),
      trim: async input => { calls.push(['trim', input]); return TRIMMED; },
      remove: async filePath => { calls.push(['remove', filePath]); return true; },
      ...files,
    },
  });
  return { access, calls, state };
}

test('only an issued token points at a file, and the path itself is not one', async () => {
  const { access, calls } = createAccess();
  const { status, token } = await access.register(VIDEO);
  assert.equal(status, 'registered');
  assert.equal(token.includes('clip'), false);
  assert.deepEqual(await access.resolve(token), { path: VIDEO, size: 1 });

  for (const value of [VIDEO, '', null, undefined, {}, { toString: () => token }, 'a'.repeat(36)]) {
    await assert.rejects(access.resolve(value), error => error.code === 'INVALID_VIDEO_FILE' && /選び直して/.test(error.message));
    await assert.rejects(access.trim(new EventEmitter(), { token: value, startSec: 0, endSec: 1 }), /選び直して/);
  }
  // パスを直接指定しても、登録していない動画はトリムしない
  await assert.rejects(access.trim(new EventEmitter(), { filePath: VIDEO, startSec: 0, endSec: 1 }), /選び直して/);
  assert.deepEqual(calls, []);
});

test('tokens expire, and the oldest ones give way when there are too many', async () => {
  const { access, state } = createAccess();
  const first = (await access.register(VIDEO)).token;
  state.time = TOKEN_TTL_MS - 1;
  assert.equal((await access.resolve(first)).path, VIDEO);
  state.time = TOKEN_TTL_MS;
  await assert.rejects(access.resolve(first), /期限切れ/);

  const tokens = [];
  for (let index = 0; index <= MAX_TOKENS; index += 1) tokens.push((await access.register(VIDEO)).token);
  await assert.rejects(access.resolve(tokens[0]), /選び直して/);
  assert.equal((await access.resolve(tokens[1])).path, VIDEO);
});

test('a refused file gets no token, and unexpected errors stay out of the message', async () => {
  const refuse = error => createAccess({ validateSource: async () => { throw error; } }).access.register(VIDEO);
  assert.deepEqual(await refuse(Object.assign(new Error('動画ファイルが空です'), { code: 'INVALID_VIDEO_FILE' })),
    { status: 'failed', message: '動画ファイルが空です' });
  assert.deepEqual(await refuse(new Error(`EIO ${VIDEO}`)),
    { status: 'failed', message: '動画ファイルを確認できませんでした' });
});

test('a trimmed video gets its own token, which ends when the file is deleted', async () => {
  const { access, calls } = createAccess();
  const owner = new EventEmitter();
  const source = (await access.register(VIDEO)).token;
  const trimmed = await access.trim(owner, { token: source, startSec: 1, endSec: 2, durationSec: 3, filePath: 'C:\\ignored.mp4' });
  assert.deepEqual(calls, [['trim', { startSec: 1, endSec: 2, durationSec: 3, filePath: VIDEO }]]);
  assert.equal(trimmed.path, TRIMMED);
  assert.equal((await access.resolve(trimmed.token)).path, TRIMMED);

  assert.equal(await access.remove(TRIMMED), true);
  await assert.rejects(access.resolve(trimmed.token), /選び直して/);
  assert.equal((await access.resolve(source)).path, VIDEO);
  assert.equal(owner.listenerCount('did-navigate') + owner.listenerCount('destroyed'), 0);
});

test('deletes the trimmed video when its window reloads or closes before doing so itself', async () => {
  for (const event of ['did-navigate', 'destroyed']) {
    const { access, calls } = createAccess();
    const owner = new EventEmitter();
    const { token } = await access.register(VIDEO);
    await access.trim(owner, { token });
    owner.emit(event);
    assert.deepEqual(calls.at(-1), ['remove', TRIMMED], event);
  }

  // トリムしている途中で読み込み直された
  const owner = new EventEmitter();
  const removed = [];
  const { access } = createAccess({
    trim: async () => { owner.emit('did-navigate'); return TRIMMED; },
    remove: async filePath => { removed.push(filePath); return true; },
  });
  await assert.rejects(access.trim(owner, { token: (await access.register(VIDEO)).token }), /読み込み直された/);
  assert.deepEqual(removed, [TRIMMED]);

  const failing = createAccess({ trim: async () => { throw new Error('FFmpeg exited'); } });
  const other = new EventEmitter();
  await assert.rejects(failing.access.trim(other, { token: (await failing.access.register(VIDEO)).token }), /FFmpeg exited/);
  assert.equal(other.listenerCount('did-navigate') + other.listenerCount('destroyed'), 0);
});

test('the window can read and delete only the trimmed videos it was given', async () => {
  const read = [];
  const { access, calls } = createAccess({ readDataUrl: async filePath => { read.push(filePath); return 'data:video/mp4;base64,eA=='; } });
  const { token } = await access.register(VIDEO);
  // 名前が一時ファイルの形をしていても、Main が渡したものでなければ触らない
  for (const filePath of [TRIMMED, VIDEO, '', null, { toString: () => TRIMMED }]) {
    assert.equal(await access.remove(filePath), false);
    await assert.rejects(access.readDataUrl(filePath), /確認できません/);
  }
  assert.deepEqual([calls, read], [[], []]);

  const trimmed = await access.trim(new EventEmitter(), { token });
  assert.match(await access.readDataUrl(trimmed.path), /^data:/);
  assert.equal(await access.remove(trimmed.path), true);
  await assert.rejects(access.readDataUrl(trimmed.path), /確認できません/);
  assert.equal(await access.remove(trimmed.path), false, 'already deleted');
  assert.deepEqual(read, [TRIMMED]);
});
