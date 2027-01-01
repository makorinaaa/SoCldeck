const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

function loadPreparationRuntime() {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'x-composer-dom.js'), 'utf8'), context);
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'renderer', 'x-compose-preparation.js'),
    'utf8',
  );
  vm.runInNewContext(source, context);
  return context.window.SocialDeckXComposePreparation;
}

test('clears stale X compose content before reporting ready', async () => {
  const observations = [
    { composerFound: true, textEmpty: false, mediaPresent: true },
    { composerFound: true, textEmpty: true, mediaPresent: false },
  ];
  const actions = [];
  let observationIndex = 0;

  const result = await loadPreparationRuntime().prepareXComposer({
    observe: () => observations[observationIndex++],
    clearText: () => actions.push('clear-text'),
    removeMedia: () => actions.push('remove-media'),
    schedule: callback => callback(),
    maxChecks: 2,
  });

  assert.deepEqual(actions, ['clear-text', 'remove-media']);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    status: 'ready',
  });
});

test('runs X composer preparation through the generated WebView script', async () => {
  const runtime = loadPreparationRuntime();
  let mediaPresent = true;
  const composerBlock = {
    parentElement: null,
    querySelector: selector => {
      if (selector === '[data-testid="toolBar"]') return {};
      if (selector.includes('[data-testid="attachments"]')) {
        return mediaPresent ? {} : null;
      }
      return null;
    },
  };
  const composer = {
    textContent: 'stale post',
    parentElement: composerBlock,
    focus: () => {},
    dispatchEvent: () => {},
    removeAttribute: () => {},
  };
  const removeButton = { click: () => { mediaPresent = false; } };
  const documentLike = {
    querySelector: selector => {
      if (selector === '[data-testid="tweetTextarea_0"]') return composer;
      return null;
    },
    querySelectorAll: selector => selector.includes('Remove media') && mediaPresent
      ? [removeButton]
      : [],
    createRange: () => ({ selectNodeContents: () => {} }),
    execCommand: command => {
      if (command === 'delete') composer.textContent = '';
    },
  };

  const result = await vm.runInNewContext(runtime.createPreparationScript({ maxChecks: 2 }), {
    document: documentLike,
    window: {
      getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }),
    },
    InputEvent: class InputEvent {},
    setTimeout: callback => callback(),
  });

  assert.equal(result.status, 'ready');
  assert.equal(composer.textContent, '');
  assert.equal(mediaPresent, false);
});

test('ignores timeline videos outside the composer during preparation', async () => {
  const runtime = loadPreparationRuntime();
  const composerBlock = {
    parentElement: null,
    querySelector: selector => (selector === '[data-testid="toolBar"]' ? {} : null),
  };
  const composer = {
    textContent: '',
    parentElement: composerBlock,
    focus: () => {},
    dispatchEvent: () => {},
    removeAttribute: () => {},
  };
  const documentLike = {
    querySelector: selector => {
      if (selector === '[data-testid="tweetTextarea_0"]') return composer;
      if (selector.includes('[data-testid="videoPlayer"]')) return {};
      return null;
    },
    querySelectorAll: () => [],
  };

  const result = await vm.runInNewContext(runtime.createPreparationScript({ maxChecks: 2 }), {
    document: documentLike,
    window: {
      getSelection: () => ({ removeAllRanges: () => {}, addRange: () => {} }),
    },
    InputEvent: class InputEvent {},
    setTimeout: callback => callback(),
  });

  assert.equal(result.status, 'ready');
});

test('blocks delivery when stale X compose content cannot be cleared', async () => {
  let clearAttempts = 0;
  let removeAttempts = 0;
  const result = await loadPreparationRuntime().prepareXComposer({
    observe: () => ({
      composerFound: true,
      textEmpty: false,
      mediaPresent: true,
    }),
    clearText: () => { clearAttempts += 1; },
    removeMedia: () => { removeAttempts += 1; },
    schedule: callback => callback(),
    maxChecks: 2,
  });

  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    status: 'blocked',
    reason: 'cleanup-timeout',
  });
  assert.equal(clearAttempts, 1);
  assert.equal(removeAttempts, 1);
});

test('marks the composer it emptied with the submission token and removes older markers', async () => {
  const TOKEN = 'submission-token-0001';
  const runtime = loadPreparationRuntime();
  const element = attributes => ({
    attributes: new Map(Object.entries(attributes)),
    textContent: '',
    parentElement: { parentElement: null, querySelector: selector => (selector === '[data-testid="toolBar"]' ? {} : null) },
    setAttribute(name, value) { this.attributes.set(name, value); },
    removeAttribute(name) { this.attributes.delete(name); },
  });
  const run = async (options, { found = true } = {}) => {
    const composer = element({ 'data-sd-compose-submit': 'pending' });
    const other = element({ 'data-sd-compose-token': 'left-by-an-old-post' });
    const input = element({ 'data-sd-file-input-token': 'left-by-an-old-post' });
    const result = await vm.runInNewContext(runtime.createPreparationScript({ maxChecks: 1, ...options }), {
      document: {
        querySelector: selector => (selector === '[data-testid="tweetTextarea_0"]' && found ? composer : null),
        querySelectorAll: selector => [composer, other, input].filter(item => item.attributes.has(selector.slice(1, -1))),
      },
      window: {},
      setTimeout: callback => callback(),
    });
    return { status: result.status, markers: [composer, other, input].map(item => [...item.attributes]) };
  };

  assert.deepEqual(await run({ submissionToken: TOKEN }), {
    status: 'ready', markers: [[['data-sd-compose-token', TOKEN]], [], []],
  });
  // トークンを渡さなければ、目印には触れない
  assert.deepEqual((await run()).markers, [
    [], [['data-sd-compose-token', 'left-by-an-old-post']], [['data-sd-file-input-token', 'left-by-an-old-post']],
  ]);
  assert.equal((await run({ submissionToken: TOKEN }, { found: false })).status, 'blocked');
  for (const submissionToken of ['', 'short', 'quote"]-and-more-text']) {
    assert.throws(() => runtime.createPreparationScript({ submissionToken }), /識別子/);
  }
});
