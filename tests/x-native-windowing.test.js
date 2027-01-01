const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

// 画面から離れた投稿を空き（スロット）に置き換える動きを、小さな DOM で確かめる。
// 監視（IntersectionObserver）の通知は、テストから手で送る
function createHarness() {
  const children = [];
  const listeners = {};
  const observers = [];
  const warnings = [];
  let selected = null;
  class IntersectionObserver {
    constructor(callback, options) {
      Object.assign(this, { callback, options, targets: new Set(), disconnected: 0 });
      observers.push(this);
    }
    observe(element) { this.targets.add(element); }
    unobserve(element) { this.targets.delete(element); }
    disconnect() { this.targets.clear(); this.disconnected += 1; }
  }
  const window = { IntersectionObserver, getSelection: () => ({ containsNode: element => element === selected }) };
  const context = { window, URL, console: { ...console, warn: (...args) => warnings.push(args.join(' ')) } };
  for (const name of ['html-escape.js', 'x-native-column-view.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', name), 'utf8'), context);
  }
  const host = {
    children,
    get firstElementChild() { return children[0] || null; },
    set innerHTML(html) { children.splice(0).forEach(node => { node.parentElement = null; }); host.html = html; },
    insertBefore(node, reference) {
      const from = children.indexOf(node);
      if (from >= 0) children.splice(from, 1);
      children.splice(reference ? children.indexOf(reference) : children.length, 0, node);
      node.parentElement = host;
    },
    addEventListener(type, listener) { (listeners[type] ||= []).push(listener); },
    removeEventListener(type, listener) { listeners[type] = (listeners[type] || []).filter(item => item !== listener); },
    querySelectorAll: () => [],
  };
  const drawn = [];
  const broken = new Set();
  const view = window.SocialDeckXNativeColumnView.createXNativeColumnView({
    renderPost: post => {
      drawn.push(post.id);
      if (broken.has(post.id)) throw new TypeError('secret text');
      return `<div class="post" data-x-id="${post.id}">${post.text || ''}</div>`;
    },
    createElementFromHtml: html => {
      if (!html.trim()) return null;
      const attribute = name => new RegExp(`${name}="([^"]*)"`).exec(html)?.[1];
      const node = {
        html, focused: 0, hasFocus: false, videos: [], parentElement: null,
        dataset: { ...(attribute('data-x-id') ? { xId: attribute('data-x-id') } : {}), ...(attribute('data-slot-id') ? { slotId: attribute('data-slot-id') } : {}) },
        hasAttribute: name => html.includes(name),
        matches: selector => selector === ':focus-within' && node.hasFocus,
        querySelectorAll: selector => (selector === 'video' ? node.videos : []),
        get nextElementSibling() { return children[children.indexOf(node) + 1] || null; },
        remove() { children.splice(children.indexOf(node), 1); node.parentElement = null; },
        replaceWith(next) { children[children.indexOf(node)] = next; next.parentElement = host; node.parentElement = null; },
        focus() { node.focused += 1; },
      };
      return node;
    },
  });
  const column = { host, rendered: new WeakMap(), signature: null, baseSubtitle: '' };
  const posts = (count, from = 1) => Array.from({ length: count }, (_, index) => ({ id: String(from + index) }));
  const render = (visible, reader = {}) => view.render(column, {
    reader: { status: 'ready', timeline: 'following', ...reader }, visible, optionsFor: () => ({ partition: 'persist:x-0' }),
  });
  const find = id => children.find(node => node.dataset.xId === id || node.dataset.slotId === id);
  const see = (id, isIntersecting, height = 240) => observers.at(-1).callback([{ target: find(id), isIntersecting, boundingClientRect: { height } }]);
  const mounted = () => children.map(node => node.dataset.xId).filter(Boolean);
  const slots = () => children.map(node => node.dataset.slotId).filter(Boolean);
  return { view, column, host, listeners, observers, warnings, drawn, broken, posts, render, find, see, mounted, slots,
    select: node => { selected = node; } };
}

test('a short Column draws every post and watches nothing', () => {
  const harness = createHarness();
  harness.render(harness.posts(19));
  assert.equal(harness.mounted().length, 19);
  assert.equal(harness.observers.length, 0);
});

test('a long Column draws the first posts and keeps a slot for the others', () => {
  const harness = createHarness();
  harness.render(harness.posts(30));
  assert.deepEqual(harness.mounted(), ['1', '2', '3', '4', '5', '6', '7', '8']);
  assert.equal(harness.slots().length, 22);
  assert.match(harness.find('9').html, /tabindex="0" style="height:180px"/);
  const [observer] = harness.observers;
  assert.equal(observer.options.root, harness.host);
  assert.equal(observer.targets.size, 30, 'tabs and the load-more button are not watched');
});

test('a post that leaves the screen becomes a slot of the same height and comes back', () => {
  const harness = createHarness();
  const posts = harness.posts(30);
  harness.render(posts);
  harness.see('1', false, 312.5);
  assert.equal(harness.find('1').dataset.slotId, '1');
  assert.match(harness.find('1').html, /height:312\.5px/);
  harness.see('20', true);
  assert.equal(harness.find('20').dataset.xId, '20');

  // 描き直しても、いまの状態と順番を保つ
  const kept = harness.find('20');
  harness.render([{ id: '0' }, ...posts]);
  assert.equal(harness.find('20'), kept);
  assert.equal(harness.find('1').dataset.slotId, '1');
  assert.deepEqual(harness.host.children.slice(1, 32).map(node => node.dataset.xId || node.dataset.slotId),
    Array.from({ length: 31 }, (_, index) => String(index)));
  assert.equal(harness.find('0').dataset.xId, '0', 'a new post at the top is drawn at once');
  harness.see('1', true);
  assert.equal(harness.find('1').dataset.xId, '1');
});

test('a post in use stays: focus, selection and a playing video, but not a looping GIF', () => {
  const harness = createHarness();
  harness.render(harness.posts(30));
  harness.find('1').hasFocus = true;
  harness.select(harness.find('2'));
  harness.find('3').videos = [{ paused: false, loop: false }];
  harness.find('4').videos = [{ paused: false, loop: true }];
  harness.find('5').videos = [{ paused: true, loop: false }];
  ['1', '2', '3', '4', '5'].forEach(id => harness.see(id, false));
  assert.deepEqual(harness.mounted().slice(0, 3), ['1', '2', '3']);
  assert.deepEqual(harness.slots().slice(0, 2), ['4', '5']);
});

test('a collapsed Column, where every height is 0, keeps its posts', () => {
  const harness = createHarness();
  harness.render(harness.posts(30));
  harness.see('1', false, 0);
  assert.equal(harness.find('1').dataset.xId, '1');
});

test('moving the focus to a slot draws its post and passes the focus on', () => {
  const harness = createHarness();
  harness.render(harness.posts(30));
  harness.listeners.focusin[0]({ target: harness.find('15') });
  assert.equal(harness.find('15').dataset.xId, '15');
  assert.equal(harness.find('15').focused, 1);
});

test('a post that cannot be drawn gets no slot and never stops the others', () => {
  const harness = createHarness();
  ['3', '25'].forEach(id => harness.broken.add(id));
  const posts = harness.posts(30);
  harness.render(posts);
  assert.equal(harness.find('3'), undefined);
  assert.equal(harness.find('25'), undefined, 'a broken post outside the screen leaves no empty slot');
  assert.equal(harness.mounted().length + harness.slots().length, 28);
  assert.equal(harness.warnings.length, 2);
  assert.equal(harness.warnings.join().includes('secret'), false);

  // スロットの間に描けなくなった投稿は、次の描画で外す
  harness.broken.add('20');
  harness.render(posts.map(post => (post.id === '20' ? { id: '20', text: 'edited' } : post)));
  assert.equal(harness.find('20'), undefined);
  harness.see('21', true);
  assert.equal(harness.find('21').dataset.xId, '21');
});

test('release stops watching, and a Column that becomes short or empty releases itself', () => {
  const harness = createHarness();
  const { view, column, observers, listeners } = harness;
  harness.render(harness.posts(30));
  const late = harness.find('20');
  view.release(column);
  view.release(column);
  assert.equal(observers[0].targets.size, 0);
  assert.deepEqual(listeners.focusin, []);
  observers[0].callback([{ target: late, isIntersecting: true, boundingClientRect: { height: 200 } }]);
  assert.equal(harness.find('20').dataset.slotId, '20', 'a late notice from a released observer is ignored');

  harness.render(harness.posts(31));
  assert.equal(observers.length, 2);
  harness.render(harness.posts(5));
  assert.equal(column.windowed, null);
  assert.deepEqual(harness.mounted(), ['1', '2', '3', '4', '5']);
  harness.render(harness.posts(30));
  harness.render([], { status: 'login' });
  assert.equal(column.windowed, null);
  assert.deepEqual(listeners.focusin, []);
});

test('X post images are decoded off the main thread', () => {
  const window = {};
  for (const name of ['html-escape.js', 'x-post-view.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', name), 'utf8'), { window, URL });
  }
  const html = window.SocialDeckXPostView.createXPostView({}).renderPost({
    id: '1', url: 'https://x.com/a/status/1', segments: [], counts: {},
    author: { handle: 'a', name: 'A', avatar: 'https://pbs.twimg.com/profile_images/a.jpg' },
    media: [{ type: 'photo', thumb: 'https://pbs.twimg.com/media/a.jpg', url: 'https://pbs.twimg.com/media/a.jpg?name=large' }],
  });
  const images = html.match(/<img [^>]*>/g);
  assert.equal(images.length, 2);
  images.forEach(image => assert.match(image, /loading="lazy" decoding="async"/));
});
