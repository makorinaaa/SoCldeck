const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const test = require('node:test');

const projectRoot = path.join(__dirname, '..');
const preloadPath = path.join(projectRoot, 'src/preload.js');

function loadPreloadBridge() {
  const invoked = [];
  const invocations = [];
  let exposed = null;
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (_, api) => { exposed = api; } },
    ipcRenderer: {
      invoke: (channel, ...args) => { invoked.push(channel); invocations.push([channel, ...args]); return Promise.resolve(null); },
      on() {},
      removeListener() {},
    },
    // 選択された File（name を持つもの）からだけパスが分かる
    webUtils: { getPathForFile: file => (file?.name || typeof file === 'string' ? 'C:\\media\\clip.mp4' : '') },
  };
  const originalLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === 'electron') return fakeElectron;
    return originalLoad.call(this, request, ...rest);
  };
  try {
    delete require.cache[preloadPath];
    require(preloadPath);
  } finally {
    Module._load = originalLoad;
    delete require.cache[preloadPath];
  }
  return { api: exposed, invoked, invocations };
}

function invokedChannels() {
  const { api, invoked } = loadPreloadBridge();
  for (const value of Object.values(api)) {
    if (typeof value !== 'function') continue;
    try { value('persist:x', 0, 1, 1)?.catch?.(() => {}); } catch {}
  }
  api.invokeBluesky('getTimeline').catch(() => {});
  return new Set(invoked);
}

function mainHandlers() {
  const source = fs.readFileSync(path.join(projectRoot, 'src/main.js'), 'utf8');
  return new Set([...source.matchAll(/handleTrustedIpc\('([a-z0-9-]+)'/g)].map(match => match[1]));
}

test('the renderer bridge cannot read or replace the main process config', () => {
  const { api } = loadPreloadBridge();
  const channels = invokedChannels();
  for (const channel of ['get-config', 'set-config']) {
    assert.equal(channels.has(channel), false, `${channel} must not be reachable from the renderer`);
  }
  assert.equal('setConfig' in api, false);
  assert.equal('getConfig' in api, false);
});

test('every channel the bridge invokes has a trusted main handler', () => {
  const handlers = mainHandlers();
  const missing = [...invokedChannels()].filter(channel => !handlers.has(channel));
  assert.deepEqual(missing, []);
});

test('the main process registers no handler the bridge cannot reach', () => {
  const channels = invokedChannels();
  const unreachable = [...mainHandlers()].filter(channel => !channels.has(channel));
  assert.deepEqual(unreachable, []);
});

test('the video attachment bridge passes only a page id and tokens', async () => {
  const { api, invocations } = loadPreloadBridge();
  await api.attachXVideoFile(7, 'file-token', 'submission-token', 'extra');
  await api.attachXVideoFile('invalid', null);
  await api.trimVideo('file-token', 1, '2', null);
  await api.trimVideo({ filePath: 'C:\\secret.mp4' }, 1, 2, 3);
  assert.deepEqual(invocations, [
    ['x-attach-video-file', 7, 'file-token', 'submission-token'],
    ['x-attach-video-file', -1, '', ''],
    ['trim-video', { token: 'file-token', startSec: 1, endSec: 2, durationSec: 0 }],
    ['trim-video', { token: '[object Object]', startSec: 1, endSec: 2, durationSec: 3 }],
  ]);
});

test('registers a video by the path of the chosen File, never by a path the page names', async () => {
  const { api, invocations } = loadPreloadBridge();
  await api.registerVideoFile({ name: 'clip.mp4', path: 'C:\\secret.mp4' });
  assert.deepEqual(invocations, [['register-video-file', 'C:\\media\\clip.mp4']]);
  // 画面が自分で作った File にはパスがない
  assert.equal(await api.registerVideoFile({}), null);
  assert.equal(invocations.length, 1);
});
