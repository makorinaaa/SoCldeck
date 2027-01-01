const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadFactory() {
  const context = { window: {} };
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'x-compose-delivery.js'),
    'utf8',
  );
  vm.runInNewContext(source, context);
  return context.window.SocialDeckXComposeDelivery.createXComposeDelivery;
}

const SUBMISSION = 'submission-token-0001';

// 準備・確認・動画の各段階のスクリプトに、うまくいったときの答えを返す
function answerStage(script) {
  if (script.includes('check < 40')) return true;
  if (script === 'prepare') return { status: 'ready' };
  if (script === 'confirm') return { status: 'succeeded' };
  return JSON.parse(script).stage === 'wait-file' ? 'ready' : 'ok';
}

test('executes an X image delivery through one WebView adapter', async () => {
  const createDelivery = loadFactory();
  const scripts = [];
  const webview = {
    async executeJavaScript(script) {
      if (String(script).includes('check < 40')) return true;
      scripts.push(script);
      if (script.startsWith('prepare:')) return { status: 'ready' };
      if (script.startsWith('confirm:')) return { status: 'succeeded' };
      return answerStage(script);
    },
  };
  const delivery = createDelivery({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: options => `prepare:${options.submissionToken}`,
    createConfirmationScript: input => `confirm:${JSON.stringify(input)}`,
    createSubmissionToken: () => SUBMISSION,
    readFileAsDataUrl: async file => `data:${file.name}`,
  });

  const result = await delivery.execute({
    text: 'hello from SocialDeck',
    imageFiles: [{ name: 'photo.png', type: 'image/png' }],
    video: null,
  }, { webview });

  assert.deepEqual(result, { status: 'succeeded' });
  assert.equal(scripts[0], `prepare:${SUBMISSION}`, 'the composer is marked from the start');
  const common = { text: 'hello from SocialDeck', submissionToken: SUBMISSION, media: 'images' };
  assert.deepEqual(scripts.slice(1, -1).map(script => JSON.parse(script)), [
    { ...common, stage: 'prepare-file', images: [{ dataUrl: 'data:photo.png', type: 'image/png', name: 'photo.png' }] },
    // 画像の中身は、添付する段階にだけ渡す
    { ...common, stage: 'wait-file', imageCount: 1 },
    { ...common, stage: 'submit-file', imageCount: 1 },
  ]);
  assert.match(scripts.at(-1), /"hadText":true/);
  assert.match(scripts.at(-1), /"hadMedia":true/);
});

test('owns X video trimming and temporary file cleanup', async () => {
  const createDelivery = loadFactory();
  const calls = [];
  const webview = { executeJavaScript: async script => answerStage(script) };
  const delivery = createDelivery({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: () => 'prepare',
    createConfirmationScript: () => 'confirm',
    readFileAsDataUrl: async () => 'untrimmed',
    createSubmissionToken: () => SUBMISSION,
    registerVideoFile: async file => ({ status: 'registered', token: `token of ${file.name}` }),
    trimVideo: async (...args) => {
      calls.push(['trim', ...args]);
      return { path: 'trimmed.mp4', token: 'trimmed token' };
    },
    readFileBase64: async filePath => {
      calls.push(['read', filePath]);
      return 'trimmed-data';
    },
    deleteTempFile: async filePath => calls.push(['delete', filePath]),
    setStatus: status => calls.push(['status', status]),
  });

  await delivery.execute({
    text: '',
    imageFiles: [],
    video: {
      file: { name: 'clip.mp4', type: 'video/mp4' },
      trim: { startSeconds: 2, endSeconds: 12 },
    },
  }, {
    webview,
    videoPath: 'clip.mp4',
    videoDuration: 20,
  });

  assert.deepEqual(calls, [
    ['status', 'トリミング中…'],
    // 再エンコード要否を判断するため元動画の長さも渡す
    ['trim', 'token of clip.mp4', 2, 12, 20],
    ['status', '読み込み中…'],
    ['read', 'trimmed.mp4'],
    ['delete', 'trimmed.mp4'],
    ['status', ''],
  ]);
});

test('preserves sub-second trim edges for X delivery', async () => {
  const createDelivery = loadFactory();
  const trimCalls = [];
  const delivery = createDelivery({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: () => 'prepare',
    createConfirmationScript: () => 'confirm',
    createSubmissionToken: () => SUBMISSION,
    registerVideoFile: async () => ({ status: 'registered', token: 'token' }),
    trimVideo: async (...args) => { trimCalls.push(args); return { path: 'trimmed.mp4', token: 'trimmed token' }; },
    readFileBase64: async () => 'trimmed-data',
    deleteTempFile: async () => {},
  });

  await delivery.execute({
    text: '',
    imageFiles: [],
    video: {
      file: { name: 'clip.mp4', type: 'video/mp4' },
      trim: { startSeconds: 0.1, endSeconds: 19.9 },
    },
  }, {
    webview: { executeJavaScript: async script => answerStage(script) },
    videoPath: 'clip.mp4',
    videoDuration: 20,
  });

  assert.deepEqual(trimCalls, [['token', 0.1, 19.9, 20]]);
});

test('stops X delivery when the WebView composer is not ready', async () => {
  const createDelivery = loadFactory();
  const delivery = createDelivery({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: () => 'prepare',
    createConfirmationScript: () => 'confirm',
    createSubmissionToken: () => SUBMISSION,
    readFileAsDataUrl: async () => '',
  });

  await assert.rejects(
    delivery.execute({ text: 'hello', imageFiles: [], video: null }, {
      webview: { executeJavaScript: async () => ({ status: 'blocked' }) },
    }),
    /Xの投稿欄を初期化できませんでした/,
  );
});

test('waits for the composer of a page that is still loading and fails clearly without one', async () => {
  const createDelivery = loadFactory();
  const options = {
    createSubmissionScript: input => input.stage,
    createPreparationScript: () => 'prepare-script',
    createConfirmationScript: () => 'confirm',
    createSubmissionToken: () => SUBMISSION,
    readFileAsDataUrl: async () => '',
  };
  const order = [];
  const result = await createDelivery(options).execute({ text: 'hi', imageFiles: [], video: null }, {
    webview: {
      async executeJavaScript(script) {
        if (script.includes('check < 40')) { order.push('wait'); return true; }
        order.push(script);
        return { 'prepare-script': { status: 'ready' }, confirm: { status: 'succeeded' }, 'wait-file': 'ready' }[script] || 'ok';
      },
    },
  });
  assert.deepEqual(result, { status: 'succeeded' });
  assert.deepEqual(order, ['wait', 'prepare-script', 'prepare-file', 'wait-file', 'submit-file', 'confirm']);

  await assert.rejects(createDelivery(options).execute({ text: 'hi', imageFiles: [], video: null }, {
    webview: { executeJavaScript: async script => (script.includes('check < 40') ? false : { status: 'ready' }) },
  }), /投稿欄が表示されませんでした/);
});

test('marks a post that X refused with a limit notice', async () => {
  const createDelivery = loadFactory();
  const webview = {
    executeJavaScript: async script => (script === 'confirm'
      ? { status: 'failed', limited: true, message: 'You are over the daily limit for sending posts.' }
      : answerStage(script)),
  };
  const delivery = createDelivery({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: () => 'prepare',
    createConfirmationScript: () => 'confirm',
    createSubmissionToken: () => SUBMISSION,
    readFileAsDataUrl: async () => '',
  });

  await assert.rejects(
    delivery.execute({ text: 'hello', imageFiles: [], video: null }, { webview }),
    error => error.code === 'X_LIMITED' && /daily limit/.test(error.message),
  );
});

// 動画をパスで添付する経路。calls に、ページ・Main・一時ファイルへの操作を順番に記録する
// blockDuring: その操作の途中で、同意の撤回やアカウントの停止が起きたことにする
function createFileDelivery({ fail = {}, confirmation = { status: 'succeeded' }, withPath = true, size = 500_000_000, blockDuring = null, options = {} } = {}) {
  const calls = [];
  let blocked = blockDuring === 'start';
  const step = (name, value) => {
    calls.push(name);
    if (name === blockDuring) blocked = true;
    if (fail[name]) throw new Error(`${name} failed`);
    return value;
  };
  const webview = {
    getWebContentsId: () => 7,
    async executeJavaScript(script) {
      if (script.includes('check < 40')) return true;
      if (script === 'prepare') return step('prepare', { status: 'ready' });
      if (script === 'confirm') return step('confirm', confirmation);
      const input = JSON.parse(script);
      assert.equal('videoDataUrl' in input, false, 'the page must not receive the video itself');
      assert.equal(input.text, '動画です');
      assert.equal(input.submissionToken, SUBMISSION, 'every stage works on the same composer');
      if (input.stage === 'wait-file') calls.timeoutMs = input.uploadTimeoutMs;
      return step(input.stage, answerStage(script));
    },
  };
  const delivery = loadFactory()({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: () => 'prepare',
    createConfirmationScript: () => 'confirm',
    readFileAsDataUrl: () => assert.fail('must not read the video as Base64'),
    readFileBase64: () => assert.fail('must not read the video as Base64'),
    createSubmissionToken: () => SUBMISSION,
    assertCanPost: () => { if (blocked) throw new Error('X の操作を止めています'); },
    registerVideoFile: async () => ({ status: 'registered', token: 'source token' }),
    trimVideo: async token => step('trim', (calls.trimmed = token, { path: 'C:\\temp\\trimmed.mp4', token: 'trimmed token' })),
    attachVideoFile: async (...args) => step('attach', (calls.attached = args, { status: 'attached', size: 500_000_000 })),
    deleteTempFile: async filePath => { calls.push(`delete ${filePath}`); },
    setStatus: status => { calls.status = status; },
    ...options,
  });
  return {
    calls,
    run: (trim = { startSeconds: 2, endSeconds: 12 }) => delivery.execute({
      text: '動画です',
      imageFiles: [],
      video: { file: { name: 'clip.mp4', type: 'video/mp4', size }, trim },
    }, { webview, videoPath: withPath ? 'C:\\media\\clip.mp4' : null, videoDuration: 20 }),
  };
}

test('attaches a trimmed video by path and deletes it only after the post is confirmed', async () => {
  const { calls, run } = createFileDelivery();
  assert.deepEqual(await run(), { status: 'succeeded' });
  assert.deepEqual([...calls], [
    'prepare', 'trim', 'prepare-file', 'attach', 'wait-file', 'submit-file', 'confirm', 'delete C:\\temp\\trimmed.mp4',
  ]);
  assert.equal(calls.trimmed, 'source token');
  assert.deepEqual(calls.attached, [7, 'trimmed token', SUBMISSION]);
  assert.equal(calls.status, '');
  // 大きな動画ほど長く待つ
  assert.equal(calls.timeoutMs, 120_000 + 1_000_000);
});

test('attaches the original file when no trim is needed and never deletes it', async () => {
  const { calls, run } = createFileDelivery();
  await run({ startSeconds: 0, endSeconds: 20 });
  assert.deepEqual([...calls], ['prepare', 'prepare-file', 'attach', 'wait-file', 'submit-file', 'confirm']);
  assert.deepEqual(calls.attached, [7, 'source token', SUBMISSION]);
  assert.equal(calls.status, '');
});

test('deletes the trimmed video whichever step after the trim fails', async () => {
  for (const name of ['prepare-file', 'attach', 'wait-file', 'submit-file', 'confirm']) {
    const { calls, run } = createFileDelivery({ fail: { [name]: true } });
    await assert.rejects(run(), new RegExp(`${name} failed`));
    // 送信できていなければ、投稿欄に付けた目印も外す
    const cleanup = name === 'confirm' ? [] : ['cleanup'];
    assert.deepEqual(calls.slice(-2 - cleanup.length), [name, ...cleanup, 'delete C:\\temp\\trimmed.mp4']);
    assert.equal(calls.status, '', name);
  }

  const rejected = createFileDelivery({ confirmation: { status: 'failed', limited: true, message: 'daily limit' } });
  await assert.rejects(rejected.run(), error => error.code === 'X_LIMITED');
  assert.equal(rejected.calls.at(-1), 'delete C:\\temp\\trimmed.mp4');

  // トリム自体の失敗では消すファイルがない。表示だけを戻す
  const untrimmed = createFileDelivery({ fail: { trim: true } });
  await assert.rejects(untrimmed.run(), /trim failed/);
  assert.deepEqual([...untrimmed.calls], ['prepare', 'trim', 'cleanup']);
  assert.equal(untrimmed.calls.status, '');
});

test('stops before submitting when the main process refuses the file', async () => {
  const { calls, run } = createFileDelivery({
    options: { attachVideoFile: async () => ({ status: 'failed', message: '動画が大きすぎます' }) },
  });
  await assert.rejects(run(), /動画が大きすぎます/);
  assert.equal(calls.includes('submit-file'), false);
  assert.equal(calls.at(-1), 'delete C:\\temp\\trimmed.mp4');
});

test('never posts when X is stopped or the consent is withdrawn while the video is on its way', async () => {
  const deleted = 'delete C:\\temp\\trimmed.mp4';
  for (const [blockDuring, expected] of [
    ['start', []],
    ['trim', ['prepare', 'trim', 'cleanup', deleted]],
    ['prepare-file', ['prepare', 'trim', 'prepare-file', 'cleanup', deleted]],
    ['attach', ['prepare', 'trim', 'prepare-file', 'attach', 'wait-file', 'cleanup', deleted]],
    ['wait-file', ['prepare', 'trim', 'prepare-file', 'attach', 'wait-file', 'cleanup', deleted]],
  ]) {
    const { calls, run } = createFileDelivery({ blockDuring });
    await assert.rejects(run(), /X の操作を止めています/, blockDuring);
    assert.deepEqual([...calls], expected, blockDuring);
  }
});

test('does not submit unless the page reports that the upload finished', async () => {
  const scripts = [];
  const delivery = loadFactory()({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: () => 'prepare',
    createConfirmationScript: () => 'confirm',
    createSubmissionToken: () => SUBMISSION,
    readFileAsDataUrl: async () => 'data:video/mp4;base64,eA==',
  });
  await assert.rejects(delivery.execute({
    text: '', imageFiles: [], video: { file: { name: 'clip.mp4', size: 1 }, trim: { startSeconds: 0, endSeconds: 0 } },
  }, {
    webview: {
      async executeJavaScript(script) {
        if (!script.startsWith('{')) return answerStage(script);
        scripts.push(JSON.parse(script).stage);
        return undefined;
      },
    },
  }), /完了を確認できません/);
  assert.deepEqual(scripts, ['prepare-file', 'wait-file', 'cleanup']);
});

test('refuses to post the whole video when a requested trim cannot be made, whatever its size', async () => {
  const trims = [{ startSeconds: 2, endSeconds: 20 }, { startSeconds: 0, endSeconds: 12 }];
  for (const size of [1000, 500_000_000]) {
    for (const trim of trims) {
      for (const setup of [
        { withPath: false },
        { options: { trimVideo: null } },
        { options: { registerVideoFile: async () => null } },
      ]) {
        const { calls, run } = createFileDelivery({ size, ...setup });
        await assert.rejects(run(trim), /トリミングできないため、投稿を中止/);
        assert.deepEqual([...calls], ['prepare', 'cleanup']);
        assert.equal(calls.status, '');
      }
    }
  }
});

test('reports why the main process refused the chosen file', async () => {
  const { calls, run } = createFileDelivery({
    options: { registerVideoFile: async () => ({ status: 'failed', message: '動画ファイルが空です' }) },
  });
  await assert.rejects(run(), /動画ファイルが空です/);
  assert.deepEqual([...calls], ['prepare', 'cleanup']);
});

test('does not keep the result of a post waiting for a locked temporary file', async () => {
  const { run } = createFileDelivery({ options: { deleteTempFile: () => new Promise(() => {}) } });
  assert.deepEqual(await run(), { status: 'succeeded' });
});

test('refuses a large video without a path instead of reading it into memory', async () => {
  const { calls, run } = createFileDelivery({ withPath: false });
  await assert.rejects(run({ startSeconds: 0, endSeconds: 20 }), /30MB/);
  assert.deepEqual([...calls], ['prepare', 'cleanup']);
  assert.equal(calls.status, '');
});

test('still sends a small video without a path as a data URL', async () => {
  const scripts = [];
  const delivery = loadFactory()({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: () => 'prepare',
    createConfirmationScript: () => 'confirm',
    readFileAsDataUrl: async () => 'data:video/mp4;base64,eA==',
    attachVideoFile: () => assert.fail('has no path to attach'),
    createSubmissionToken: () => SUBMISSION,
  });
  await delivery.execute({
    text: '', imageFiles: [],
    video: { file: { name: 'clip.mp4', size: 30 * 1024 * 1024 }, trim: { startSeconds: 0, endSeconds: 0 } },
  }, {
    webview: {
      getWebContentsId: () => 7,
      async executeJavaScript(script) {
        scripts.push(script);
        return answerStage(script);
      },
    },
  });
  const stages = scripts.slice(2, -1).map(script => JSON.parse(script));
  assert.deepEqual(stages.map(input => input.stage), ['prepare-file', 'wait-file', 'submit-file']);
  assert.deepEqual(stages.map(input => input.videoDataUrl), ['data:video/mp4;base64,eA==', undefined, undefined]);
});

// 画像・本文だけの投稿。blockDuring: その段階の途中で、同意の撤回やアカウントの停止が起きたことにする
function createPostDelivery({ blockDuring = null, fail = null, waitResult = 'ready' } = {}) {
  const calls = [];
  let blocked = false;
  const step = (name, value) => {
    calls.push(name);
    if (name === blockDuring) blocked = true;
    if (name === fail) throw new Error(`${name} failed`);
    return value;
  };
  const delivery = loadFactory()({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: options => JSON.stringify({ stage: 'prepare', ...options }),
    createConfirmationScript: () => 'confirm',
    createSubmissionToken: () => SUBMISSION,
    readFileAsDataUrl: async () => step('read', 'data:image/png;base64,eA=='),
    assertCanPost: () => { if (blocked) throw new Error('X の操作を止めています'); },
  });
  const webview = {
    async executeJavaScript(script) {
      if (script.includes('check < 40')) {
        if (blockDuring === 'composer') blocked = true;
        return true;
      }
      if (script === 'confirm') return step('confirm', { status: 'succeeded' });
      const input = JSON.parse(script);
      assert.equal(input.submissionToken, SUBMISSION, 'every step works on the same composer');
      return step(input.stage, { prepare: { status: 'ready' }, 'wait-file': waitResult }[input.stage] || 'ok');
    },
  };
  return {
    calls,
    run: (imageFiles = [{ name: 'a.png', type: 'image/png' }]) => delivery.execute({ text: 'hello', imageFiles, video: null }, { webview }),
  };
}

test('never posts images or text when X is stopped or the consent is withdrawn while the page works', async () => {
  for (const [blockDuring, expected] of [
    ['prepare', ['prepare', 'read', 'cleanup']],
    ['read', ['prepare', 'read', 'cleanup']],
    ['prepare-file', ['prepare', 'read', 'prepare-file', 'wait-file', 'cleanup']],
    ['wait-file', ['prepare', 'read', 'prepare-file', 'wait-file', 'cleanup']],
  ]) {
    const { calls, run } = createPostDelivery({ blockDuring });
    await assert.rejects(run(), /X の操作を止めています/, blockDuring);
    assert.deepEqual(calls, expected, blockDuring);
  }
  // 本文だけの投稿も、投稿ボタンが押せるようになるのを待つ間に止められたら送らない
  const text = createPostDelivery({ blockDuring: 'wait-file' });
  await assert.rejects(text.run([]), /X の操作を止めています/);
  assert.deepEqual(text.calls, ['prepare', 'prepare-file', 'wait-file', 'cleanup']);
});

test('an account stopped while the composer is awaited leaves the composer untouched', async () => {
  const { calls, run } = createPostDelivery({ blockDuring: 'composer' });
  await assert.rejects(run(), /X の操作を止めています/);
  assert.deepEqual(calls, [], 'neither the preparation nor the cleanup runs');
});

test('removes the markers whichever step of an image post fails', async () => {
  for (const fail of ['prepare', 'read', 'prepare-file', 'wait-file', 'submit-file']) {
    const { calls, run } = createPostDelivery({ fail });
    await assert.rejects(run(), new RegExp(`${fail} failed`));
    assert.deepEqual(calls.slice(-2), [fail, 'cleanup']);
  }
  const unfinished = createPostDelivery({ waitResult: 'pending' });
  await assert.rejects(unfinished.run(), /添付の完了を確認できません/);
  assert.equal(unfinished.calls.includes('submit-file'), false);
  const done = createPostDelivery();
  await done.run();
  assert.deepEqual(done.calls, ['prepare', 'read', 'prepare-file', 'wait-file', 'submit-file', 'confirm']);
});

test('chooses the composer before the trim starts and gives up when the trim outlives it', async () => {
  const clicks = [];
  const deleted = [];
  let composers = [{ name: 'A', token: null }];
  const delivery = loadFactory()({
    createSubmissionScript: input => JSON.stringify(input),
    createPreparationScript: options => JSON.stringify({ stage: 'prepare', ...options }),
    createConfirmationScript: () => assert.fail('nothing was sent'),
    createSubmissionToken: () => SUBMISSION,
    registerVideoFile: async () => ({ status: 'registered', token: 'source token' }),
    trimVideo: async () => {
      assert.deepEqual(composers, [{ name: 'A', token: SUBMISSION }]);
      composers = [{ name: 'B', token: null }];
      return { path: 'trimmed.mp4', token: 'trimmed token' };
    },
    attachVideoFile: () => assert.fail('must not attach to another composer'),
    deleteTempFile: async filePath => { deleted.push(filePath); },
  });
  const webview = {
    getWebContentsId: () => 7,
    async executeJavaScript(script) {
      if (script.includes('check < 40')) return true;
      const { stage, submissionToken } = JSON.parse(script);
      if (stage === 'prepare') {
        composers[0].token = submissionToken;
        return { status: 'ready' };
      }
      if (stage === 'cleanup') return 'ok';
      const box = composers.find(item => item.token === submissionToken);
      if (!box) throw new Error('準備した投稿欄が見つからないため、投稿を中止しました');
      if (stage === 'submit-file') clicks.push(box.name);
      return 'ready';
    },
  };
  await assert.rejects(delivery.execute({
    text: '動画です', imageFiles: [], video: { file: { name: 'clip.mp4', size: 1 }, trim: { startSeconds: 2, endSeconds: 12 } },
  }, { webview, videoPath: 'clip.mp4', videoDuration: 20 }), /準備した投稿欄が見つからない/);
  assert.deepEqual(clicks, []);
  assert.deepEqual(deleted, ['trimmed.mp4']);
});
