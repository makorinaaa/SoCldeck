const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createXVideoFileService } = require('../src/main/x-video-file');

const sourcePath = path.resolve('fixture-video.mp4');
const temporaryPath = path.join(os.tmpdir(), 'socialdeck_trim_fixture.mp4');

test('validates the video and trim range before starting FFmpeg', async () => {
  let runs = 0;
  const files = createXVideoFileService({ exists: () => true, runTrim: () => { runs++; } });
  for (const input of [
    { filePath: 'fixture.txt', startSec: 0, endSec: 10 },
    { filePath: sourcePath, startSec: -1, endSec: 10 },
    { filePath: sourcePath, startSec: 0, endSec: 141 },
    { filePath: sourcePath, startSec: 10, endSec: 10 },
  ]) await assert.rejects(files.trim(input));
  assert.equal(runs, 0);
});

test('trims high bitrate video with the same output budget and bundled FFmpeg', async () => {
  let request;
  const files = createXVideoFileService({
    isPackaged: true, exists: () => true,
    stat: async file => ({ size: file === sourcePath ? 1_849_604_376 : 40_000_000 }),
    makeTempPath: () => temporaryPath,
    resolveFfmpeg: options => { assert.equal(options.isPackaged, true); return 'bundled-ffmpeg'; },
    runTrim: async value => { request = value; },
  });
  assert.equal(await files.trim({ filePath: sourcePath, startSec: 5, endSec: 65, durationSec: 295.55 }), temporaryPath);
  assert.equal(request.inputPath, sourcePath);
  assert.equal(request.durationSeconds, 60);
  assert.equal(request.ffmpegPath, 'bundled-ffmpeg');
  assert.equal(request.videoBitrateBps, 8_000_000);
});

test('removes an oversized trim result before reporting the error', async () => {
  const removed = [];
  const files = createXVideoFileService({ exists: () => true,
    stat: async () => ({ size: 200_000_000 }), makeTempPath: () => temporaryPath,
    resolveFfmpeg: () => 'fixture', runTrim: async () => {}, removeFile: async file => removed.push(file),
  });
  await assert.rejects(files.trim({ filePath: sourcePath, startSec: 0, endSec: 10, durationSec: 60 }), /大きすぎ/);
  assert.deepEqual(removed, [temporaryPath]);
});

test('temporary-file reads and deletes cannot escape the temporary directory', async () => {
  const reads = [], deletes = [];
  const files = createXVideoFileService({ stat: async () => ({ size: 1 }),
    readFile: async file => { reads.push(file); return Buffer.from('x'); },
    removeFile: async file => { deletes.push(file); },
  });
  for (const file of [sourcePath, path.join(os.tmpdir(), 'other.mp4'), path.join(os.tmpdir(), '..', 'socialdeck_trim_escape.mp4')]) {
    await assert.rejects(files.readDataUrl(file), /Invalid temp/);
    assert.equal(await files.remove(file), false);
  }
  assert.deepEqual(reads, []);
  assert.deepEqual(deletes, []);
  assert.equal(await files.readDataUrl(temporaryPath), 'data:video/mp4;base64,eA==');
  assert.equal(await files.remove(temporaryPath), true);
  assert.deepEqual(deletes, [temporaryPath]);
});

test('rejects unsupported and oversized temporary videos before reading their bytes', async () => {
  const files = createXVideoFileService({ stat: async () => ({ size: 200_000_000 }),
    readFile: () => assert.fail('must not read'),
  });
  await assert.rejects(files.readDataUrl(temporaryPath.replace('.mp4', '.txt')), /Unsupported/);
  await assert.rejects(files.readDataUrl(temporaryPath), /大きすぎ/);
});

test('accepts only existing, non-empty video files of up to 512MB for an upload', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'socialdeck-upload-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = (name, content = 'video') => {
    const filePath = path.join(directory, name);
    fs.writeFileSync(filePath, content);
    return filePath;
  };
  const files = createXVideoFileService();

  for (const name of ['clip.mp4', 'clip.MOV', 'clip.m4v', '日本語 名.webm']) {
    const accepted = await files.validateUpload(file(name));
    assert.equal(path.basename(accepted.path), name);
    assert.equal(accepted.size, 5);
  }
  fs.mkdirSync(path.join(directory, 'folder.mp4'));
  for (const [input, message] of [
    [null, /場所が正しくありません/],
    ['', /場所が正しくありません/],
    ['clip.mp4', /場所が正しくありません/],
    [`${path.join(directory, 'clip.txt')}\0.mp4`, /場所が正しくありません/],
    [path.join(directory, 'missing.mp4'), /見つかりません/],
    [path.join(directory, 'folder.mp4'), /動画ファイルではありません/],
    [file('secret.txt'), /対応していない/],
    [file('no-extension'), /対応していない/],
    [file('empty.mp4', ''), /空です/],
  ]) {
    await assert.rejects(files.validateUpload(input),
      error => error.code === 'INVALID_VIDEO_FILE' && message.test(error.message), String(input));
  }
});

test('refuses a path that is not named like a video without looking at the disk', async () => {
  const files = createXVideoFileService({
    realpath: () => assert.fail('must not resolve the path'),
    stat: () => assert.fail('must not look at the file'),
  });
  for (const check of [files.validateSource, files.validateUpload]) {
    for (const [input, message] of [
      [path.resolve('missing.txt'), /対応していない/],
      [path.resolve('Cookies'), /対応していない/],
      [path.resolve('clip.mp4.exe'), /対応していない/],
      ['clip.mp4', /場所が正しくありません/],
      [{ toString: () => sourcePath }, /場所が正しくありません/],
    ]) await assert.rejects(check(input), error => error.code === 'INVALID_VIDEO_FILE' && message.test(error.message));
  }
});

test('writes a re-encoded video as MP4 and keeps the container of a copied one', async () => {
  const trim = async (name, size) => {
    const outputs = [];
    const files = createXVideoFileService({
      exists: () => true, resolveFfmpeg: () => 'fixture',
      stat: async file => ({ size: path.basename(file) === name ? size : 1000 }),
      runTrim: async ({ outputPath, videoBitrateBps }) => { outputs.push([path.extname(outputPath), Boolean(videoBitrateBps)]); },
    });
    const output = await files.trim({ filePath: path.resolve(name), startSec: 0, endSec: 10, durationSec: 20 });
    assert.equal(path.extname(output), outputs[0][0]);
    return outputs[0];
  };
  for (const ext of ['.webm', '.mov', '.m4v', '.mp4']) {
    assert.deepEqual(await trim(`large${ext}`, 1_000_000_000), ['.mp4', true], ext);
    assert.deepEqual(await trim(`small${ext}`, 1_000_000), [ext, false], ext);
  }
});

test('retries deleting a trimmed video that is still in use, and gives up after a few times', async () => {
  const run = async (failures, code = 'EBUSY') => {
    const waits = [];
    const warnings = [];
    let attempts = 0;
    const files = createXVideoFileService({
      wait: async ms => { waits.push(ms); },
      logger: { warn: (...args) => warnings.push(args.join(' ')) },
      removeFile: async file => {
        assert.equal(file, temporaryPath);
        attempts += 1;
        if (attempts <= failures) throw Object.assign(new Error('locked'), { code });
      },
    });
    return { removed: await files.remove(temporaryPath), attempts, waits, warnings };
  };
  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    const { removed, attempts, waits, warnings } = await run(2, code);
    assert.deepEqual([removed, attempts, waits.length, warnings.length], [true, 3, 2, 0], code);
  }
  const locked = await run(Infinity);
  assert.deepEqual([locked.removed, locked.attempts, locked.warnings.length], [false, 5, 1]);
  assert.equal(locked.warnings[0].includes(temporaryPath), false);
  const other = await run(Infinity, 'EIO');
  assert.deepEqual([other.removed, other.attempts], [false, 1], 'only a file in use is worth waiting for');
});

test('leaves no partial file behind when FFmpeg fails', async () => {
  const removed = [];
  const files = createXVideoFileService({ exists: () => true, stat: async () => ({ size: 1000 }),
    makeTempPath: () => temporaryPath, resolveFfmpeg: () => 'fixture',
    runTrim: async () => { throw new Error('FFmpeg exited with code 1'); }, removeFile: async file => { removed.push(file); },
  });
  await assert.rejects(files.trim({ filePath: sourcePath, startSec: 0, endSec: 10, durationSec: 60 }), /FFmpeg exited/);
  assert.deepEqual(removed, [temporaryPath]);
});

test('limits an upload to 512MB and judges a symbolic link by its target', async () => {
  const limit = 512 * 1024 * 1024;
  const create = (size, realpath = async filePath => filePath) => createXVideoFileService({
    stat: async () => ({ size, isFile: () => true }), realpath,
  });
  assert.equal((await create(limit).validateUpload(sourcePath)).size, limit);
  await assert.rejects(create(limit + 1).validateUpload(sourcePath), /512MB/);
  assert.equal((await create(limit + 1).validateSource(sourcePath)).size, limit + 1, 'a large source may still be trimmed');
  await assert.rejects(create(1, async () => path.resolve('secret.txt')).validateUpload(sourcePath), /対応していない/);
});

test('refuses to inline a trimmed video larger than 30MB', async () => {
  const files = createXVideoFileService({
    stat: async () => ({ size: 30 * 1024 * 1024 + 1 }),
    readFile: () => assert.fail('must not read'),
  });
  await assert.rejects(files.readDataUrl(temporaryPath), /大きすぎ/);
});
