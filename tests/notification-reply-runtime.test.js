const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const test = require('node:test');

function load() {
  const context = { window: {}, URL };
  vm.runInNewContext(fs.readFileSync('src/renderer/notification-reply-runtime.js', 'utf8'), context);
  return context.window.SocialDeckNotificationReply;
}

test('notification pages resolve likes, follows, and Bluesky post owners', () => {
  const { notificationUrl } = load();
  assert.equal(notificationUrl({ networkId: 'x', reason: 'like', targetUrl: 'https://x.com/me/status/123' }), 'https://x.com/me/status/123');
  assert.equal(notificationUrl({ networkId: 'x', reason: 'like', targetUrl: 'https://x.com/alice' }), 'https://x.com/notifications');
  assert.equal(notificationUrl({ networkId: 'x', reason: 'follow', author: { handle: 'alice' } }), 'https://x.com/alice');
  assert.equal(notificationUrl({ networkId: 'b', reason: 'like', targetUri: 'at://did:plc:owner/app.bsky.feed.post/abc', author: { did: 'did:plc:liker' } }), 'https://bsky.app/profile/did%3Aplc%3Aowner/post/abc');
});

test('reply view opens the conversation post without tracking or media suffixes', () => {
  const { replyUrl } = load();
  const item = { networkId: 'x', reason: 'reply', targetUrl: 'https://x.com/alice/status/123?ref=notification' };
  assert.equal(replyUrl(item), 'https://x.com/alice/status/123');
  assert.equal(replyUrl({ ...item, reason: 'mention', targetUrl: 'https://twitter.com/alice/status/123/photo/1' }), 'https://x.com/alice/status/123');
  assert.equal(replyUrl({ ...item, reason: 'quote', targetUrl: 'https://x.com/alice/status/123#replies' }), 'https://x.com/alice/status/123');
  assert.equal(replyUrl({ ...item, targetUrl: 'https://example.com/alice/status/123' }), null);
  assert.equal(replyUrl({ ...item, reason: 'like' }), null);
  assert.equal(replyUrl({ ...item, targetUrl: 'https://x.com/notifications' }), null);
});

function createReplyHarness({ blocked = null } = {}) {
  const elements = new Map();
  const element = id => {
    if (!elements.has(id)) {
      const listeners = {};
      elements.set(id, {
        id, hidden: true, textContent: '', listeners,
        classList: { add() {}, remove() {} },
        addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
        replaceChildren() {},
      });
    }
    return elements.get(id);
  };
  const scripts = [];
  const webviews = [];
  const documentRef = {
    getElementById: element,
    createElement: () => {
      const listeners = {};
      const webview = {
        listeners,
        setAttribute() {},
        addEventListener: (type, fn) => { (listeners[type] ||= []).push(fn); },
        executeJavaScript: script => { scripts.push(script); return Promise.resolve(true); },
      };
      webviews.push(webview);
      return webview;
    },
  };
  const runtime = load().createNotificationReplyRuntime({
    documentRef,
    getAccounts: () => [{ username: 'me', partition: 'persist:x-0' }],
    getPreloadPath: () => 'file:///webview-preload.js',
    getActivationScript: () => 'ACTIVATE',
    activationBlockedReason: partition => (partition === 'persist:x-0' ? blocked : null),
  });
  return { runtime, scripts, webviews, status: element('notif-reply-status') };
}

test('opening a saved X notification presses its item on X only while X automation may run', async () => {
  const item = { id: 'n1', networkId: 'x', reason: 'like', targetUrl: 'https://x.com/alice', account: { partition: 'persist:x-0' } };

  const allowed = createReplyHarness();
  assert.equal(allowed.runtime.open(item), true);
  await Promise.all(allowed.webviews[0].listeners['did-finish-load'].map(fn => fn()));
  assert.deepEqual(allowed.scripts, ['ACTIVATE']);

  // Not agreed to, or the account is paused: the notification page is shown as it is
  const refused = createReplyHarness({ blocked: 'X の自動化機能を使わない設定です' });
  assert.equal(refused.runtime.open(item), true);
  await Promise.all(refused.webviews[0].listeners['did-finish-load'].map(fn => fn()));
  assert.deepEqual(refused.scripts, []);
  assert.match(refused.status.textContent, /自動化機能を使わない設定です。表示中の通知ページから確認できます/);
});
