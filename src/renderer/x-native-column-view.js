(function (global) {
  const { escapeHtml } = global.SocialDeckHtmlEscape;

  const TIMELINE_LABELS = { 'for-you': 'おすすめ', following: 'フォロー中' };
  // この件数以上のカラムでは、画面から離れた投稿を同じ高さの空き（スロット）に置き換える
  const WINDOW_MIN_POSTS = 20;
  // 画面の上下のこの範囲までは、先に描いておく
  const WINDOW_MARGIN_PX = 800;
  const DEFAULT_SLOT_HEIGHT = 180;
  // 最初の描画と新着では、位置が分かる前から先頭の投稿を描いて、空白を見せない
  const INITIAL_MOUNTED_POSTS = 8;

  // Updates a list in place: unchanged entries keep their DOM nodes (a playing video keeps
  // playing, images are not decoded again) and only new or changed entries are built.
  // Chromium's scroll anchoring keeps the reading position when entries are added above.
  // `rendered` maps each element to the HTML it was built from; `keyOf` names an element.
  function patchKeyedChildren({ host, entries, rendered, keyOf, createElementFromHtml }) {
    if (typeof host.insertBefore !== 'function') {
      host.innerHTML = entries.map(entry => entry.html).join('');
      return;
    }
    const existing = new Map();
    Array.from(host.children || []).forEach(element => {
      const key = keyOf(element);
      if (key && !existing.has(key) && rendered.has(element)) existing.set(key, element);
      else element.remove();
    });
    let cursor = host.firstElementChild;
    for (const entry of entries) {
      let element = existing.get(entry.key);
      existing.delete(entry.key);
      if (element && rendered.get(element) !== entry.html) {
        const fresh = createElementFromHtml(entry.html);
        if (cursor === element) cursor = fresh;
        element.replaceWith(fresh);
        element = fresh;
      }
      if (!element) element = createElementFromHtml(entry.html);
      rendered.set(element, entry.html);
      if (element === cursor) cursor = cursor.nextElementSibling;
      else host.insertBefore(element, cursor);
    }
    existing.forEach(element => element.remove());
  }

  // Draws a native X Column from a reader's state. It owns only DOM work: rendered HTML is
  // cached per post and the Column is patched in place.
  function createXNativeColumnView({
    documentRef = global.document,
    renderPost,
    relTime = () => '',
    getPendingReaction = () => null,
    createElementFromHtml = html => {
      const template = documentRef.createElement('template');
      template.innerHTML = html.trim();
      return template.content.firstElementChild;
    },
  } = {}) {
    if (typeof renderPost !== 'function') throw new Error('X native column view requires a post renderer');

    // Posts are immutable objects (an update makes a new one), so a post's HTML is kept until
    // the post, its account view, or a pending reaction on it changes.
    const postHtmlCache = new WeakMap();

    // 1件の投稿が描けなくても、ほかの投稿は表示する。描けない投稿は空文字にして render() で除く。
    // 記録するのは例外の名前だけで、投稿の内容は記録しない
    function renderPostSafely(post, options) {
      try {
        return renderPost(post, options);
      } catch (error) {
        const name = /^[A-Za-z]{1,60}$/.test(error?.name) ? error.name : 'unknown';
        console.warn(`[XTimeline] Skipped a post that could not be drawn: error=${name}`);
        return '';
      }
    }

    function postHtml(post, options) {
      const like = getPendingReaction('like', post.id, options.partition);
      const repost = getPendingReaction('repost', post.id, options.partition);
      const key = [options.partition, options.own ? 1 : 0, options.deleting ? 1 : 0,
        like ? like.active : '-', repost ? repost.active : '-'].join('|');
      let variants = postHtmlCache.get(post);
      if (!variants) {
        variants = new Map();
        postHtmlCache.set(post, variants);
      }
      let html = variants.get(key);
      if (html === undefined) {
        if (variants.size >= 4) variants.clear();
        html = renderPostSafely(post, options);
        variants.set(key, html);
      }
      return html;
    }

    function keyOf(element) {
      if (element.dataset?.slotId) return `post:${element.dataset.slotId}`;
      if (element.dataset?.xId) return `post:${element.dataset.xId}`;
      if (element.hasAttribute?.('data-x-native-more')) return 'more';
      if (element.hasAttribute?.('data-x-native-tabs')) return 'tabs';
      if (element.hasAttribute?.('data-x-native-login')) return 'login';
      if (element.classList?.contains('x-native-notice')) return 'notice';
      return null;
    }

    function patchColumn(column, entries) {
      patchKeyedChildren({ host: column.host, entries, rendered: column.rendered, keyOf, createElementFromHtml });
    }

    // カラムの監視を止める。ログイン画面に替えるときと、カラムを閉じるときに呼ぶ
    function release(column) {
      const state = column.windowed;
      if (!state) return;
      column.windowed = null;
      state.observer.disconnect();
      column.host.removeEventListener('focusin', state.handleFocus);
    }

    // 選択・フォーカス・再生中の動画がある投稿は、画面の外でも残す（自動再生の GIF は除く）
    function isInUse(element) {
      return element.matches(':focus-within')
        || global.getSelection?.()?.containsNode?.(element, true) === true
        || Array.from(element.querySelectorAll('video')).some(video => !video.paused && !video.loop);
    }

    function createWindow(column) {
      const { host } = column;
      const state = { rows: new Map(), mounted: new Set(), heights: new Map() };

      function swap(element, html) {
        const next = createElementFromHtml(html);
        column.rendered.set(next, html);
        state.observer.unobserve(element);
        element.replaceWith(next);
        state.observer.observe(next);
        return next;
      }

      function mountSlot(slot, { focus = false } = {}) {
        const id = slot.dataset.slotId;
        const html = state.rows.get(id)?.html();
        // 描けない投稿の HTML は空。要素を作れないので、スロットのままにする
        if (!html || slot.parentElement !== host) return;
        state.mounted.add(id);
        const element = swap(slot, html);
        refreshTimes(element);
        if (focus) element.focus({ preventScroll: true });
      }

      function unmountPost(element, height) {
        const id = element.dataset.xId;
        // 折りたたんだカラムでは高さが 0 になる。高さが分からないまま置き換えない
        if (!state.rows.has(id) || !height || isInUse(element)) return;
        state.heights.set(id, height);
        state.mounted.delete(id);
        swap(element, state.rows.get(id).slot());
      }

      state.observer = new global.IntersectionObserver(changes => {
        if (column.windowed !== state) return;
        changes.forEach(({ target, isIntersecting, boundingClientRect }) => {
          if (target.parentElement !== host) return;
          if (target.dataset.slotId) {
            if (isIntersecting) mountSlot(target);
          } else if (!isIntersecting) {
            unmountPost(target, boundingClientRect.height);
          }
        });
      }, { root: host, rootMargin: `${WINDOW_MARGIN_PX}px 0px` });
      // キーボードで画面外の投稿へ移ったときは、描いてからフォーカスを渡す
      state.handleFocus = event => {
        if (event.target?.dataset?.slotId) mountSlot(event.target, { focus: true });
      };
      host.addEventListener('focusin', state.handleFocus);
      return state;
    }

    // 描画する投稿を近くのものだけにする。`drawable` は描ける投稿と HTML の組。件数が少なければ null
    function windowPosts(column, drawable, optionsFor) {
      if (!global.IntersectionObserver || drawable.length < WINDOW_MIN_POSTS) {
        release(column);
        return null;
      }
      column.windowed ||= createWindow(column);
      const state = column.windowed;
      const known = state.rows;
      state.rows = new Map(drawable.map(({ id, post }) => [id, {
        html: () => postHtml(post, optionsFor(post)),
        slot: () => `<div class="x-native-slot" data-slot-id="${escapeHtml(id)}" tabindex="0" style="height:${state.heights.get(id) || DEFAULT_SLOT_HEIGHT}px"></div>`,
      }]));
      drawable.slice(0, INITIAL_MOUNTED_POSTS).forEach(({ id }) => { if (!known.has(id)) state.mounted.add(id); });
      for (const id of state.heights.keys()) if (!state.rows.has(id)) state.heights.delete(id);
      for (const id of state.mounted) if (!state.rows.has(id)) state.mounted.delete(id);
      return state;
    }

    function observePosts(column) {
      const { observer } = column.windowed;
      observer.disconnect();
      Array.from(column.host.children).forEach(element => {
        if (element.dataset.xId || element.dataset.slotId) observer.observe(element);
      });
    }

    // Only Home has tabs; a list Column has none.
    function tabsHtml(reader) {
      if (reader.listId) return '';
      const current = reader.switching || reader.timeline;
      const button = (timeline, label) => `<button type="button" data-x-timeline="${timeline}" class="${current === timeline ? 'on' : ''}"${reader.switching ? ' disabled' : ''} aria-pressed="${current === timeline}">${label}</button>`;
      return `<div class="x-native-tabs" data-x-native-tabs role="group" aria-label="タイムライン">${button('for-you', 'おすすめ')}${button('following', 'フォロー中')}</div>`;
    }

    function loginHtml(reader) {
      return `<div class="x-native-login" data-x-native-login>
        <div>${escapeHtml(reader.message || 'このアカウントで X にログインしてください')}</div>
        <button type="button" data-x-native-open-login>X にログイン</button>
      </div>`;
    }

    function refreshTimes(host) {
      host?.querySelectorAll?.('.p-time[data-created-at], .nago[data-created-at]').forEach(element => {
        const label = relTime(element.dataset.createdAt);
        if (element.textContent !== label) element.textContent = label;
      });
    }

    // `visible` are the reader's posts this Column shows; `optionsFor` gives each post's
    // per-account rendering options (own post, deletion in progress).
    function render(column, { reader, visible, optionsFor }) {
      const { host } = column;
      if (column.login) return;
      if (!visible.length) release(column);
      if (column.subtitle) {
        const label = TIMELINE_LABELS[reader.timeline];
        column.subtitle.textContent = label ? `${column.baseSubtitle} · ${label}` : column.baseSubtitle;
      }
      if (reader.status === 'login' && !visible.length) {
        const html = loginHtml(reader);
        if (column.signature !== html) host.innerHTML = html;
        column.signature = html;
        return;
      }
      if (!visible.length) {
        const tabs = reader.timeline || reader.switching ? tabsHtml(reader) : '';
        const html = tabs + (reader.status === 'loading' || reader.switching
          ? '<div class="feed-loading"><div class="spinner"></div>X のタイムラインを読み込み中…</div>'
          : reader.status === 'ready'
            ? '<div class="feed-empty">表示できるポストがありません</div>'
            : `<div class="feed-empty">${escapeHtml(reader.message || '読み込めませんでした')}</div>`);
        if (column.signature !== html) host.innerHTML = html;
        column.signature = html;
        return;
      }
      const tabs = tabsHtml(reader);
      const entries = tabs ? [{ key: 'tabs', html: tabs }] : [];
      if (reader.status === 'login') entries.push({ key: 'login', html: loginHtml(reader) });
      else if (reader.status === 'error') {
        entries.push({ key: 'notice', html: `<div class="x-native-notice">${escapeHtml(reader.message)}</div>` });
      }
      // 空の HTML からは要素を作れないので、描けない投稿はここで除く
      const drawable = visible
        .map(post => ({ id: String(post.id), post, html: postHtml(post, optionsFor(post)) }))
        .filter(({ html }) => html);
      const state = windowPosts(column, drawable, optionsFor);
      drawable.forEach(({ id, html }) => {
        entries.push({ key: `post:${id}`, html: !state || state.mounted.has(id) ? html : state.rows.get(id).slot() });
      });
      entries.push({
        key: 'more',
        html: `<button type="button" class="x-native-more" data-x-native-more${reader.loadingMore ? ' disabled' : ''}>${reader.loadingMore ? '読み込み中…' : 'さらに読み込む'}</button>`,
      });
      // Most captures (a refresh with no new posts) change nothing: skip the DOM entirely.
      const signature = entries.map(entry => entry.html).join('');
      if (column.signature === signature) return;
      column.signature = signature;
      patchColumn(column, entries);
      if (state) observePosts(column);
      // Cached HTML may carry an older relative time: refresh the visible labels.
      refreshTimes(column.host);
    }

    return { refreshTimes, release, render };
  }

  // The parts of a subtitle that name the tab are added by render(); a restored subtitle
  // may already end with one.
  function baseSubtitleOf(text) {
    return String(text || '').replace(/(?:\s*·\s*(?:おすすめ|フォロー中))+\s*$/, '');
  }

  global.SocialDeckXNativeColumnView = { baseSubtitleOf, createXNativeColumnView, patchKeyedChildren };
})(window);
