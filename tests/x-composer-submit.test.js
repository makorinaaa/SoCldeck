const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const TOKEN = 'submission-token-0001';

// 添付欄の要素。X では動画のプレビューの中に <video> があるなど、入れ子になっている
function element(kind, ...children) {
  return {
    kind,
    contains(other) { return other === this || children.some(child => child.contains(other)); },
    all() { return [this, ...children.flatMap(child => child.all())]; },
  };
}
const elements = (kind, count) => Array.from({ length: count }, () => element(kind));

async function composer({ ticks = [], fileInput = true, characterCounter = false, prepared = true } = {}) {
  const state = { photos: 0, video: false, media: [], busy: false, disabled: false, clicks: 0, polls: 0, error: '', files: [] };
  const style = { setProperty() {}, removeProperty() {} };
  const button = { get disabled() { return state.disabled; }, getAttribute: () => null, click() { state.clicks++; } };
  // 目印の属性を持てる要素
  const markable = element => {
    const attributes = new Map();
    return Object.assign(element, {
      attributes,
      getAttribute: name => attributes.get(name) ?? null,
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: name => attributes.delete(name),
    });
  };
  const input = markable({
    value: 'C:\\fakepath\\previous.mp4',
    dispatchEvent() { state.files = this.files; },
  });
  const scope = {
    isConnected: true, style, parentElement: null,
    querySelector(selector) {
      if (selector.includes('toolBar')) return {};
      if (selector.includes('fileInput')) return fileInput ? input : null;
      if (selector.includes('progressbar')) return (state.busy || (characterCounter && !selector.includes('attachments'))) ? {} : null;
      if (selector.includes('tweetButton')) return button;
      if (selector.includes('alert')) return state.error ? { textContent: state.error } : null;
      return null;
    },
    querySelectorAll(selector) {
      const kinds = [['[data-testid="tweetPhoto"]', 'photo'], ['img[src^="blob:"]', 'blob'],
        ['[data-testid="videoPlayer"]', 'player'], ['video[src^="blob:"]', 'video']]
        .filter(([part]) => selector.includes(part)).map(([, kind]) => kind);
      return [
        ...elements('photo', state.photos), ...elements('blob', state.blobPreviews || 0),
        ...elements('video', state.video ? 1 : 0), ...state.media.flatMap(item => item.all()),
      ].filter(item => kinds.includes(item.kind));
    },
  };
  const createBox = () => markable({
    parentElement: scope, isConnected: true, style, textContent: '', click() {}, focus() {},
    dispatchEvent(event) {
      if (event.type === 'paste') this.textContent = event.clipboardData.text;
      if (event.type === 'drop') state.files = event.dataTransfer.files;
    },
  });
  const box = createBox();
  // 初期化（x-compose-preparation.js）が付けた目印
  if (prepared) box.setAttribute('data-sd-compose-token', TOKEN);
  // ページにある投稿欄。先頭のものが、目印なしで探したときに見つかる
  state.boxes = [box];
  const marked = selector => {
    const [, name, value] = selector.match(/\[(data-sd-[a-z-]+)(?:="([^"]*)")?\]$/) || [];
    return [...state.boxes, input].filter(element => name && element.attributes.has(name)
      && (value === undefined || element.attributes.get(name) === value));
  };
  class Transfer {
    constructor() { this.files = []; this.items = { add: file => this.files.push(file) }; }
    setData(type, text) { this.text = text; }
  }
  class BrowserEvent { constructor(type, options) { this.type = type; Object.assign(this, options); } }
  const context = {
    window: {}, document: { querySelector: () => state.boxes[0], querySelectorAll: marked },
    DataTransfer: Transfer, Event: BrowserEvent, ClipboardEvent: BrowserEvent, DragEvent: BrowserEvent,
    File: class { constructor(bytes, name, options) { this.bytes = [...bytes[0]]; this.name = name; this.type = options.type; } },
    atob: text => Buffer.from(text, 'base64').toString('binary'),
    Date: { now: () => state.polls * 200 },
    setTimeout(resolve) { state.polls++; ticks.shift()?.(state, box); resolve(); },
  };
  const { createSubmissionScript } = await import('../src/renderer/x-composer-submit.mjs');
  const submit = input => vm.runInNewContext(createSubmissionScript({ timeoutMs: 1000, ...input }), context);
  // 本文と画像の投稿を、画面側（x-compose-delivery.js）と同じ順番で最後まで行う
  async function post({ text, images = [] }) {
    const shared = { text, submissionToken: TOKEN, media: images.length ? 'images' : 'none' };
    await submit({ ...shared, stage: 'prepare-file', images });
    assert.equal(await submit({ ...shared, stage: 'wait-file', imageCount: images.length }), 'ready');
    assert.equal(state.clicks, 0, 'waiting never submits');
    await submit({ ...shared, stage: 'submit-file', imageCount: images.length });
  }
  return { state, input, box, context, createBox, post, submit };
}
const staged = (stage, options = {}) => ({ text: '動画です', submissionToken: TOKEN, stage, ...options });
const markersOf = ({ box, input }) => [box, input].flatMap(element => [...element.attributes]
  .filter(([name]) => name !== 'data-sd-compose-submit'));
const photo = { name: 'photo.png', type: 'image/png', dataUrl: 'data:image/png;base64,eA==' };

test('waits for every image and processing to finish even when the post button is enabled', async () => {
  const { state, post } = await composer({ ticks: [
    state => { state.photos = 1; assert.equal(state.clicks, 0); },
    state => { state.photos = 2; state.busy = true; assert.equal(state.clicks, 0); },
    state => { state.busy = false; },
  ] });
  await post({ text: 'hello', images: [photo, photo] });
  assert.equal(state.clicks, 1);
  assert.equal(state.polls, 3);
  assert.equal(state.files.length, 2);
});

test('does not send text alone when an attachment never appears', async () => {
  const { state, post } = await composer();
  await assert.rejects(post({ text: 'hello', images: [photo] }), /添付/);
  assert.equal(state.clicks, 0);
});

test('waits for video processing and button enablement', async () => {
  const { state, submit } = await composer({ ticks: [
    state => { state.video = true; state.busy = true; },
    state => { state.busy = false; state.disabled = true; },
    state => { state.disabled = false; },
  ] });
  await submit(staged('prepare-file', { text: '', videoDataUrl: 'data:video/mp4;base64,eA==' }));
  await submit(staged('wait-file', { text: '' }));
  await submit(staged('submit-file', { text: '' }));
  assert.equal(state.clicks, 1);
  assert.equal(state.polls, 3);
});

test('stops without clicking when the composer disappears or reports an upload error', async () => {
  for (const tick of [
    (state, box) => { box.isConnected = false; },
    state => { state.error = 'Upload failed'; },
  ]) {
    const { state, post } = await composer({ ticks: [tick] });
    await assert.rejects(post({ text: '', images: [photo] }), /閉じられ|Upload failed/);
    assert.equal(state.clicks, 0);
  }
});

test('supports image drop fallback and text-only submission', async () => {
  const dropped = await composer({ fileInput: false, ticks: [state => { state.photos = 1; }] });
  await dropped.post({ text: '', images: [photo] });
  assert.equal(dropped.state.files.length, 1);
  assert.equal(dropped.state.clicks, 1);
  const plain = await composer();
  await plain.post({ text: 'hello' });
  assert.equal(plain.state.clicks, 1);
});

test('posts with the persistent character-count progressbar present', async () => {
  const { state, post } = await composer({ characterCounter: true, ticks: [state => { state.photos = 1; }] });
  await post({ text: 'スピン募集', images: [photo] });
  assert.equal(state.clicks, 1);
});

test('text-only X post ignores the character counter too', async () => {
  const { state, post } = await composer({ characterCounter: true });
  await post({ text: '本文のみ' });
  assert.equal(state.clicks, 1);
  assert.equal(state.polls, 0);
});

test('counts upload previews shown as blob images when X omits its test ids', async () => {
  const { state, post } = await composer({ ticks: [
    state => { state.blobPreviews = 2; },
  ] });
  await post({ text: 'hello', images: [photo, photo] });
  assert.equal(state.clicks, 1);
});

test('reports which condition kept a post with media from being sent', async () => {
  const { state, post } = await composer({ ticks: [state => { state.photos = 1; state.disabled = true; }] });
  await assert.rejects(post({ text: 'hello', images: [photo, photo] }), /添付 1\/2・アップロード中 なし・投稿ボタン disabled/);
  assert.equal(state.clicks, 0);
});

test('decodes attachments byte for byte', async () => {
  const bytes = Array.from({ length: 256 }, (_, index) => index);
  const { state, post } = await composer({ ticks: [state => { state.photos = 1; }] });
  await post({ text: '', images: [{ ...photo, dataUrl: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` }] });
  assert.deepEqual(state.files[0].bytes, bytes);
});

test('prepares the composer and the file input for a video without submitting', async () => {
  const page = await composer();
  const { state, submit, input, box } = page;
  // 前の画像投稿が files を上書きしたままになっている状態
  Object.defineProperty(input, 'files', { value: ['old image'], configurable: true });
  await submit(staged('prepare-file'));
  assert.equal(box.textContent, '動画です');
  assert.deepEqual(markersOf(page), [['data-sd-compose-token', TOKEN], ['data-sd-file-input-token', TOKEN]]);
  assert.equal(Object.hasOwn(input, 'files'), false, 'X must read the newly attached file');
  assert.equal(input.value, '', 'choosing the same file again must still raise a change event');
  assert.equal(state.clicks, 0);

  const missing = await composer({ fileInput: false });
  await assert.rejects(missing.submit(staged('prepare-file')), /ファイル入力欄/);
  await missing.submit(staged('cleanup'));
  assert.deepEqual(markersOf(missing), []);
  for (const submissionToken of ['', 'short', 'quote"]-and-more-text']) {
    await assert.rejects(missing.submit(staged('prepare-file', { submissionToken })), /識別子/);
  }
});

test('waits for the upload without pressing the post button, then submits as a separate step', async () => {
  const page = await composer({ ticks: [
    state => { state.video = true; state.busy = true; },
    // プレビューが出た後は、通常の待ち時間（1秒）を超えてもアップロードの完了を待つ
    ...Array(20).fill(() => {}),
    state => { state.busy = false; },
  ] });
  const { state, submit, box } = page;
  await submit(staged('prepare-file'));
  box.dispatchEvent = () => assert.fail('must not paste again');
  assert.equal(await submit(staged('wait-file', { uploadTimeoutMs: 60_000 })), 'ready');
  assert.equal(state.clicks, 0, 'waiting never submits');
  box.click = () => assert.fail('must not touch the composer right before submitting');
  await submit(staged('submit-file'));
  assert.equal(state.clicks, 1);
  assert.deepEqual(markersOf(page), []);
  assert.equal(box.getAttribute('data-sd-compose-submit'), 'pending');
});

test('attaches an inline video while preparing and submits it in the same steps', async () => {
  const { state, submit } = await composer({ ticks: [state => { state.video = true; }] });
  await submit(staged('prepare-file', { videoDataUrl: 'data:video/mp4;base64,eA==' }));
  assert.equal(state.files[0].name, 'video.mp4');
  assert.equal(await submit(staged('wait-file')), 'ready');
  assert.equal(state.clicks, 0);
  await submit(staged('submit-file'));
  assert.equal(state.clicks, 1);
});

test('gives up early when X never shows the video', async () => {
  const { state, submit } = await composer();
  await submit(staged('prepare-file'));
  await assert.rejects(submit(staged('wait-file', { uploadTimeoutMs: 60_000 })), /添付 0\/1/);
  assert.equal(state.polls, 5);
  assert.equal(state.clicks, 0);
});

test('never posts a text that differs from the requested one', async () => {
  for (const [text, changed] of [
    ['動画です', ''],
    ['動画です', '動画です。追記'],
    ['動画です', '別の本文'],
    ['', '入力された本文'],
  ]) {
    const { state, submit, box } = await composer({ ticks: [state => { state.video = true; }] });
    await submit(staged('prepare-file', { text }));
    await submit(staged('wait-file', { text }));
    box.textContent = changed;
    await assert.rejects(submit(staged('submit-file', { text })), /本文が変わった/, `${text} → ${changed}`);
    assert.equal(state.clicks, 0);
  }
  // 改行の種類と前後の空白の違いは、同じ本文とみなす
  const same = await composer({ ticks: [state => { state.video = true; }] });
  await same.submit(staged('prepare-file', { text: '1行目\r\n2行目 ' }));
  same.box.textContent = '1行目\n2行目';
  await same.submit(staged('wait-file', { text: '1行目\r\n2行目 ' }));
  await same.submit(staged('submit-file', { text: '1行目\r\n2行目 ' }));
  assert.equal(same.state.clicks, 1);

  const images = await composer({ ticks: [(state, box) => { state.photos = 1; box.textContent = '書き換え'; }] });
  await assert.rejects(images.post({ text: 'hello', images: [photo] }), /本文が変わった/);
  assert.equal(images.state.clicks, 0);
});

// 添付が終わった後、投稿ボタンを押す直前に添付欄が変わった場合
async function submitAfterChange(options, shown, change) {
  const page = await composer();
  const shared = { text: 'hello', submissionToken: TOKEN, ...options };
  await page.submit({ ...shared, stage: 'prepare-file', images: Array(options.imageCount || 0).fill(photo) });
  shown(page.state);
  assert.equal(await page.submit({ ...shared, stage: 'wait-file' }), 'ready');
  change(page.state);
  return { page, submitting: page.submit({ ...shared, stage: 'submit-file' }) };
}

test('never posts attachments that differ from the requested ones', async () => {
  const none = { media: 'none' };
  const oneImage = { media: 'images', imageCount: 1 };
  const video = { media: 'video' };
  const nothing = () => {};
  const showPhoto = state => { state.photos = 1; };
  const showVideo = state => { state.video = true; };
  for (const [label, options, shown, change] of [
    ['text only, an image was added', none, nothing, showPhoto],
    ['text only, an image without test ids was added', none, nothing, state => { state.blobPreviews = 1; }],
    ['text only, a video was added', none, nothing, showVideo],
    ['one image became two', oneImage, showPhoto, state => { state.photos = 2; }],
    // X の目印が付いた画像枠の外に、目印のないプレビューが増えた
    ['an image without test ids was added to an image', oneImage, showPhoto, state => { state.blobPreviews = 1; }],
    ['an image without test ids was added to a framed preview', oneImage,
      state => { state.media = [element('photo', element('blob'))]; },
      state => { state.media = [element('photo', element('blob')), element('blob')]; }],
    ['one image was removed', oneImage, showPhoto, state => { state.photos = 0; }],
    ['a video was added to an image', oneImage, showPhoto, showVideo],
    ['an image was added to a video', video, showVideo, showPhoto],
    ['the video became two', video, showVideo, state => { state.media = [element('player', element('video'))]; }],
    ['the video was replaced by an image', video, showVideo, state => { state.video = false; state.photos = 1; }],
  ]) {
    const { page, submitting } = await submitAfterChange(options, shown, change);
    await assert.rejects(submitting, /添付内容が変わったため、投稿を中止しました/, label);
    assert.equal(page.state.clicks, 0, label);
    assert.deepEqual(markersOf(page), [], label);
    assert.equal(page.box.getAttribute('data-sd-compose-submit'), null, label);
  }
});

test('counts one video once, however X nests its preview', async () => {
  for (const [label, preview] of [
    ['a player holding the video element', element('player', element('video'))],
    ['a player holding two video elements', element('player', element('video'), element('video'))],
    ['a photo frame around the player and its poster', element('photo', element('blob'), element('player', element('video')))],
  ]) {
    const { page, submitting } = await submitAfterChange({ media: 'video' }, state => { state.media = [preview]; }, () => {});
    await submitting;
    assert.equal(page.state.clicks, 1, label);
  }
});

test('counts an image once when its frame holds the blob preview', async () => {
  const framed = () => element('photo', element('blob'));
  for (const [label, imageCount, media] of [
    ['one framed image', 1, [framed()]],
    ['two framed images', 2, [framed(), framed()]],
    ['a framed image and one X left unmarked', 2, [framed(), element('blob')]],
  ]) {
    const { page, submitting } = await submitAfterChange({ media: 'images', imageCount }, state => { state.media = media; }, () => {});
    await submitting;
    assert.equal(page.state.clicks, 1, label);
  }
});

test('waiting does not report ready while the composer holds more than was requested', async () => {
  const { state, submit } = await composer();
  const shared = { text: 'hello', media: 'none', submissionToken: TOKEN };
  await submit({ ...shared, stage: 'prepare-file' });
  state.photos = 1;
  await assert.rejects(submit({ ...shared, stage: 'wait-file' }), /添付 1\/0.*画像 1・動画 0/);
  assert.equal(state.clicks, 0);
});

test('never posts from a composer other than the prepared one', async () => {
  const prepared = async ticks => {
    const page = await composer({ ticks });
    await page.submit(staged('prepare-file'));
    return page;
  };
  const shown = [state => { state.video = true; }];

  // 返信の画面が開いて先頭の投稿欄が変わっても、準備した投稿欄から送る
  const covered = await prepared(shown);
  const reply = covered.createBox();
  reply.click = reply.setAttribute = () => assert.fail('must not touch another composer');
  covered.state.boxes.unshift(reply);
  await covered.submit(staged('wait-file'));
  await covered.submit(staged('submit-file'));
  assert.equal(covered.state.clicks, 1);

  // 準備した投稿欄が作り直された・別の投稿が使い始めた・目印が違う
  const replaced = await prepared(shown);
  replaced.state.boxes = [Object.assign(replaced.createBox(), { textContent: '動画です' })];
  const reused = await prepared(shown);
  reused.box.setAttribute('data-sd-compose-token', 'submission-token-0002');
  const stale = await prepared(shown);
  for (const [page, options] of [[replaced], [reused], [stale, { submissionToken: 'submission-token-0003' }]]) {
    page.state.video = true;
    for (const stage of ['prepare-file', 'wait-file', 'submit-file']) {
      await assert.rejects(page.submit(staged(stage, options)), /準備した投稿欄が見つからない/);
    }
    assert.equal(page.state.clicks, 0);
  }

  // アップロードを待つ間に、別の投稿が同じ投稿欄を使い始めた
  const taken = await prepared([(state, box) => box.setAttribute('data-sd-compose-token', 'submission-token-0002')]);
  await assert.rejects(taken.submit(staged('wait-file')), /別の投稿に使われた/);
});

test('submits only while the composer is still ready, and cleans up only its own markers', async () => {
  const page = await composer({ ticks: [state => { state.video = true; }] });
  await page.submit(staged('prepare-file'));
  await page.submit(staged('wait-file'));
  page.state.disabled = true;
  await assert.rejects(page.submit(staged('submit-file')), /投稿ボタン disabled/);
  assert.equal(page.state.clicks, 0);
  await page.submit(staged('cleanup', { submissionToken: 'submission-token-0002' }));
  assert.equal(markersOf(page).length, 2);
  await page.submit(staged('cleanup'));
  assert.deepEqual(markersOf(page), []);
});

test('does not choose a composer by itself: one that was not initialized is refused at every stage', async () => {
  const page = await composer({ prepared: false });
  for (const stage of ['prepare-file', 'wait-file', 'submit-file']) {
    await assert.rejects(page.submit({ text: 'hello', media: 'none', submissionToken: TOKEN, stage }), /準備した投稿欄が見つからない/);
  }
  assert.equal(page.box.textContent, '');
  assert.equal(page.state.clicks, 0);
  await assert.rejects(page.submit({ text: 'hello', submissionToken: TOKEN }), /段階が正しくありません/);
});

test('attaches images only while preparing, and waits for as many previews as were attached', async () => {
  const { state, submit, box } = await composer({ ticks: [state => { state.photos = 1; }, state => { state.photos = 2; }] });
  const shared = { text: 'hello', media: 'images', submissionToken: TOKEN };
  await submit({ ...shared, stage: 'prepare-file', images: [photo, photo] });
  assert.equal(state.files.length, 2);
  state.files = [];
  box.dispatchEvent = () => assert.fail('must not paste or drop again');
  assert.equal(await submit({ ...shared, stage: 'wait-file', imageCount: 2 }), 'ready');
  assert.equal(state.polls, 2);
  assert.equal(state.clicks, 0, 'waiting never submits');
  await submit({ ...shared, stage: 'submit-file', imageCount: 2 });
  assert.deepEqual(state.files, [], 'the images are attached once');
  assert.equal(state.clicks, 1);
});

// 実際の初期化・投稿のスクリプトを、画面側（x-compose-delivery.js）から投稿欄の代わりに対して動かす
function deliverTo(page, options = {}) {
  const sandbox = { window: { crypto: { randomUUID: () => TOKEN } } };
  for (const name of ['x-composer-dom.js', 'x-compose-preparation.js', 'x-compose-delivery.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', name), 'utf8'), sandbox);
  }
  const { createPreparationScript } = sandbox.window.SocialDeckXComposePreparation;
  const deleted = [];
  const executor = import('../src/renderer/x-composer-submit.mjs').then(({ createSubmissionScript }) => (
    sandbox.window.SocialDeckXComposeDelivery.createXComposeDelivery({
      createSubmissionScript: input => createSubmissionScript({ timeoutMs: 1000, ...input }),
      createPreparationScript,
      createConfirmationScript: () => '({ status: "succeeded" })',
      readFileAsDataUrl: async () => photo.dataUrl,
      registerVideoFile: async () => ({ status: 'registered', token: 'source token' }),
      attachVideoFile: async () => { page.state.attached = true; page.state.video = true; return { status: 'attached', size: 1 }; },
      deleteTempFile: async filePath => { deleted.push(filePath); },
      ...options,
    })));
  const webview = { getWebContentsId: () => 7, executeJavaScript: async script => vm.runInNewContext(script, page.context) };
  return {
    deleted,
    images: async files => (await executor).execute({ text: '画像です', imageFiles: files, video: null }, { webview }),
    video: async () => (await executor).execute({
      text: '動画です', imageFiles: [],
      video: { file: { name: 'clip.mp4', size: 1 }, trim: { startSeconds: 2, endSeconds: 12 } },
    }, { webview, videoPath: 'C:\\media\\clip.mp4', videoDuration: 20 }),
  };
}

test('an account stopped while images upload is not posted to, even though the post button became ready', async () => {
  let stopped = false;
  const assertCanPost = () => { if (stopped) throw new Error('X の操作を止めています'); };
  const ticks = stopAt => [
    state => { state.photos = 1; state.busy = true; },
    state => { state.busy = false; if (stopAt) stopped = true; },
  ];
  const page = await composer({ prepared: false, ticks: ticks(true) });
  await assert.rejects(deliverTo(page, { assertCanPost }).images([photo]), /X の操作を止めています/);
  assert.equal(page.state.files.length, 1, 'the image had been attached');
  assert.equal(page.state.clicks, 0);
  assert.deepEqual(markersOf(page), [], 'the markers are removed');

  stopped = false;
  const allowed = await composer({ prepared: false, ticks: ticks(false) });
  await deliverTo(allowed, { assertCanPost }).images([photo]);
  assert.equal(allowed.state.clicks, 1);
  assert.deepEqual(markersOf(allowed), []);
});

test('a composer that replaces the initialized one during the trim never receives the video', async () => {
  const trimmed = { path: 'C:\\temp\\trimmed.mp4', token: 'trimmed token' };
  const page = await composer({ prepared: false });
  const other = page.createBox();
  const swapped = deliverTo(page, {
    trimVideo: async () => {
      assert.equal(page.box.getAttribute('data-sd-compose-token'), TOKEN, 'marked before the trim starts');
      other.click = other.focus = other.dispatchEvent = () => assert.fail('must not touch another composer');
      page.state.boxes = [other];
      return trimmed;
    },
  });
  await assert.rejects(swapped.video(), /準備した投稿欄が見つからない/);
  assert.equal(page.state.clicks, 0);
  assert.equal(page.state.attached, undefined, 'the video is not attached anywhere');
  assert.equal(other.textContent, '');
  assert.deepEqual([...other.attributes], []);
  assert.deepEqual(swapped.deleted, [trimmed.path]);

  // 別の投稿欄が手前に開いただけなら、初期化した投稿欄から送る
  const covered = await composer({ prepared: false });
  const front = covered.createBox();
  const kept = deliverTo(covered, { trimVideo: async () => { covered.state.boxes.unshift(front); return trimmed; } });
  await kept.video();
  assert.equal(covered.box.textContent, '動画です');
  assert.equal(front.textContent, '');
  assert.equal(covered.state.clicks, 1);
  assert.deepEqual(kept.deleted, [trimmed.path]);
});
