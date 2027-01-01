(function (global) {
  function createXWebViewRuntime({
    documentRef = global.document,
    getFontSize = () => null,
    isElectron = true,
    loginGate,
    isLoginPending = () => false,
    completeLogin = () => {},
    getRefreshInterval = () => undefined,
    setRefreshInterval = () => {},
    defaultRefreshInterval = 60000,
    createRefreshScript,
    getCanonicalUrl = () => null,
    getPreloadPath = () => '',
    allowDevTools = false,
    openImage = () => {},
    setTimeoutFn = global.setTimeout,
    clearTimeoutFn = global.clearTimeout,
    notificationCapture = null,
    now = () => Date.now(),
    // 止めているアカウントでは、自動の更新・読み込み直しをしない（利用者が開く・再試行する操作は受け付ける）
    isPaused = () => false,
    // ネイティブ版ホームの画面外のページを、投稿に使えるように開く。カラムがないアカウントでは null、
    // 開けなければ例外。渡されていれば、画面外のページは必ずこれで準備ができたことを確かめてから使う
    openHomePageForPosting = null,
  } = {}) {
    let accounts = [];
    let postingDepth = 0;
    const reloadQueue = new Set();
    const silentReloading = new Set();
    const notificationReads = new Set();
    // 投稿に使っているページ。投稿が終わるまで、使っていないページとして片付けない
    const composing = new Set();
    const extractedReaders = new WeakSet();
    // Accounts where pressing X's Notifications tab did not bring new data: those reload.
    const inPageRefreshMisses = new Map();
    const MAX_IN_PAGE_REFRESH_MISSES = 2;
    // 通知専用のページと、通知の取得を登録した WebContents の番号
    const captureIds = new WeakMap();
    const removedReaders = new WeakSet();

    // 通知専用のページを閉じる。取得の登録を外してから取り除く
    function removeReader(webview) {
      if (!webview || removedReaders.has(webview)) return;
      removedReaders.add(webview);
      if (captureIds.has(webview)) notificationCapture?.detach?.(captureIds.get(webview));
      captureIds.delete(webview);
      webview.remove();
    }

    const isInUse = webview => notificationReads.has(webview) || composing.has(webview);

    // アカウントの通知専用のページを閉じる。使っている間は閉じない（force なら閉じる）。閉じたら true
    function releaseNotificationReader(partition, { force = false } = {}) {
      let released = false;
      documentRef.querySelectorAll('webview').forEach(webview => {
        if (!/^x-notif-reader-\d+$/.test(webview.id || '') || webview.partition !== partition) return;
        if (removedReaders.has(webview) || (!force && isInUse(webview))) return;
        removeReader(webview);
        released = true;
      });
      return released;
    }

    function syncAccounts(nextAccounts = []) {
      accounts = nextAccounts.map((account, index) => ({
        ...account,
        index,
        partition: account.partition || `persist:x-${index}`,
      }));
      documentRef.querySelectorAll('webview').forEach(webview => {
        const match = /^x-notif-reader-(\d+)$/.exec(webview.id || '');
        if (!match) return;
        const account = accounts[Number(match[1])];
        if (!account || webview.partition !== account.partition) removeReader(webview);
      });
    }

    function findAccount(accountId) {
      return accounts.find(account => (
        account.username === accountId || account.partition === accountId
      )) || null;
    }

    function getWebView(id) {
      return documentRef.getElementById(`wv-${id}`);
    }

    function isColumnPaused(id) {
      const partition = getWebView(id)?.partition;
      return Boolean(partition && isPaused(partition));
    }

    function getColumn(id) {
      return documentRef.getElementById(`col-${id}`);
    }

    function setRefreshBusy(id, busy) {
      const button = documentRef.getElementById(`rfr-${id}`);
      if (button) button.classList.toggle('updating', Boolean(busy));
      const sub = documentRef.querySelector(`#col-${id} .col-sub`);
      if (!sub) return;
      if (busy) {
        if (!sub.dataset.origText) sub.dataset.origText = sub.innerHTML;
        sub.innerHTML = '<div class="ldot" style="background:var(--accent)"></div>更新中...';
      } else if (sub.dataset.origText) {
        sub.innerHTML = sub.dataset.origText;
        delete sub.dataset.origText;
      }
    }

    function finishReload(id, webview) {
      silentReloading.delete(id);
      setRefreshBusy(id, false);
      webview.style.opacity = webview.dataset.sdPrevOpacity || '';
      delete webview.dataset.sdPrevOpacity;
      const overlay = documentRef.getElementById(`wvov-${id}`);
      if (overlay) {
        overlay.style.display = 'none';
        overlay.style.backgroundImage = '';
        overlay.style.opacity = '1';
      }
    }

    function observeLogin(partition, id, url) {
      if (!loginGate) return;
      const wasActive = loginGate.isActive(partition);
      const parkedIds = loginGate.observe(partition, id, url);
      if (wasActive && !loginGate.isActive(partition)) {
        completeLogin(partition);
        releaseParked(partition, parkedIds);
      }
    }

    function releaseParked(partition, parkedIds) {
      parkedIds.forEach(id => {
        const webview = getWebView(id);
        if (!webview || webview.partition !== partition) return;
        webview.dataset.sdLoginParked = 'false';
        const loading = documentRef.getElementById(`wvload-${id}`);
        if (loading) loading.innerHTML = '<div class="spinner"></div>読み込み中…';
        webview.src = webview.dataset.sdLoginTarget;
      });
    }

    function createWebViewElement({ id, networkId, partition, targetUrl, preloadPath }) {
      const loginPending = networkId === 'x' && isLoginPending(partition);
      const parked = networkId === 'x' && loginGate
        ? loginGate.register(partition, id, loginPending)
        : false;
      const webview = documentRef.createElement('webview');
      webview.id = `wv-${id}`;
      webview.style.flex = '1';
      webview.style.display = 'none';
      webview.setAttribute('partition', partition);
      webview.setAttribute('webpreferences', 'backgroundThrottling=false');
      if (networkId === 'x' && preloadPath) webview.setAttribute('preload', preloadPath);
      webview.dataset.sdLoginParked = String(parked);
      webview.dataset.sdLoginTarget = targetUrl;
      webview.src = parked ? 'about:blank' : targetUrl;
      return { webview, parked };
    }

    function mountColumn({
      id,
      networkId,
      partition,
      targetUrl,
      host,
      preloadPath = '',
    }) {
      const loading = documentRef.getElementById(`wvload-${id}`);
      const overlay = documentRef.getElementById(`wvov-${id}`);
      const { webview, parked } = createWebViewElement({
        id, networkId, partition, targetUrl, preloadPath,
      });
      if (loading && parked) {
        loading.innerHTML = '<div class="spinner"></div>Xのログイン完了を待っています…';
      }
      host.insertBefore(webview, overlay || null);

      if (networkId === 'x') {
        const onNavigate = event => observeLogin(partition, id, event.url);
        webview.addEventListener('did-navigate', onNavigate);
        webview.addEventListener('did-navigate-in-page', onNavigate);
      }

      let readyOnce = false;
      webview.addEventListener('dom-ready', () => {
        if (webview.dataset.sdLoginParked === 'true') return;
        webview.dataset.ready = 'true';
        // Do not wait for slow images or other subresources to reveal an interactive page.
        finishReload(id, webview);
        if (loading) loading.style.display = 'none';
        webview.style.display = 'flex';
        if (!readyOnce) {
          readyOnce = true;
          if (getRefreshInterval(id) === undefined) {
            setRefreshInterval(id, defaultRefreshInterval);
          }
        }
      });

      webview.addEventListener('did-finish-load', () => {
        if (networkId === 'x') observeLogin(partition, id, webview.getURL());
        if (webview.dataset.sdLoginParked === 'true') return;
        finishReload(id, webview);
        const savedFontSize = getFontSize(id);
        if (savedFontSize && savedFontSize !== 13) {
          webview.insertCSS(`* { font-size: ${savedFontSize}px !important; }`).catch(() => {});
        }
      });

      webview.addEventListener('ipc-message', event => {
        if (event.channel !== 'x-img-open') return;
        try {
          const { urls, idx } = JSON.parse(event.args[0]);
          if (urls?.length) openImage(urls, idx);
        } catch {}
      });

      webview.addEventListener('did-fail-load', event => {
        if (event?.errorCode === -3) return;
        finishReload(id, webview);
        if (!loading) return;
        loading.style.display = '';
        loading.innerHTML = '<div style="color:var(--red);font-size:12px;text-align:center;padding:20px">読み込みに失敗しました<br><button type="button" style="margin-top:8px;padding:4px 10px;border-radius:5px;background:transparent;border:1px solid var(--red);color:var(--red);cursor:pointer;font-size:11px">再試行</button></div>';
        loading.querySelector('button')?.addEventListener('click', () => reload(id, { silent: false }));
      });

      return webview;
    }

    async function back(id) {
      const webview = getWebView(id);
      if (!webview) return false;
      const canonicalUrl = getCanonicalUrl(id);
      if (canonicalUrl) {
        await webview.loadURL(canonicalUrl);
        return true;
      }
      if (webview.canGoBack()) {
        webview.goBack();
        return true;
      }
      return false;
    }

    async function navigate(id, url) {
      const webview = getWebView(id);
      if (!webview?.loadURL) return false;
      await webview.loadURL(url);
      return true;
    }

    async function navigateToStart(id, originalUrl) {
      const webview = getWebView(id);
      if (!webview) return false;
      const targetUrl = getCanonicalUrl(id) || originalUrl || webview.src;
      if (webview.src === targetUrl) await reload(id, { userRequested: true });
      else await webview.loadURL(targetUrl);
      return true;
    }

    // userRequested: 利用者の操作による読み込み直し。自動の更新だけを、止めているアカウントで飛ばす
    async function reload(id, { silent = true, userRequested = !silent } = {}) {
      const webview = getWebView(id);
      if (!webview) return { status: 'unavailable' };
      if (!userRequested && isColumnPaused(id)) return { status: 'paused' };
      if (postingDepth > 0) {
        reloadQueue.add(id);
        return { status: 'queued' };
      }

      const overlay = documentRef.getElementById(`wvov-${id}`);
      if (silent) {
        silentReloading.add(id);
        setRefreshBusy(id, true);
      }
      if (silent && overlay && webview.style.display !== 'none') {
        overlay.style.backgroundImage = '';
        overlay.style.backgroundColor = '#000';
        overlay.style.display = 'block';
        overlay.style.opacity = '1';
        webview.dataset.sdPrevOpacity = webview.style.opacity || '';
        webview.style.opacity = '0';
      }

      const canonicalUrl = getCanonicalUrl(id);
      if (canonicalUrl) await webview.loadURL(canonicalUrl);
      else webview.reload();

      if (silent) {
        setTimeoutFn(() => {
          if (!silentReloading.has(id)) return;
          finishReload(id, webview);
        }, 30000);
      }
      return { status: 'reloading' };
    }

    async function refreshNavigation(id, destination = 'home') {
      const webview = getWebView(id);
      if (!webview || webview.style.display === 'none') return 'unavailable';
      if (isColumnPaused(id)) return 'paused';
      if (postingDepth > 0) {
        reloadQueue.add(id);
        return 'queued';
      }
      try {
        return await webview.executeJavaScript(createRefreshScript(destination));
      } catch {
        return 'failed';
      }
    }

    async function refreshIds(ids) {
      return Promise.all(ids.map(async id => {
        const definitionId = getColumn(id)?.dataset?.definitionId;
        const destination = definitionId === 'x-home-new'
          ? 'home'
          : definitionId === 'x-notif-new'
            ? 'notifications'
            : null;
        if (!destination) return reload(id);
        const result = await refreshNavigation(id, destination);
        const accepted = new Set([
          'home-clicked', 'notifications-clicked', 'banner-clicked',
          'deferred', 'not-following', 'interaction-open', 'queued', 'paused',
        ]);
        return accepted.has(result) ? { status: result } : reload(id);
      }));
    }

    async function flushReloadQueue() {
      if (postingDepth > 0 || reloadQueue.size === 0) return [];
      // 予約した後に止められたアカウントの分は、更新せずに捨てる（再開すると自動更新が動き直す）
      const ids = [...reloadQueue].filter(id => !isColumnPaused(id));
      reloadQueue.clear();
      return refreshIds(ids);
    }

    async function withPosting(task) {
      postingDepth += 1;
      try {
        return await task();
      } finally {
        postingDepth -= 1;
        if (postingDepth === 0) await flushReloadQueue();
      }
    }

    // home: 表示中の X のホームのカラム
    // reader: ネイティブ版ホームの画面外のページ。読み込めているとは限らない
    // fallback: 投稿欄がないことの多い、ほかの X のカラム
    function findComposeWebViews(partition) {
      let home = null;
      let fallback = null;
      let reader = null;
      documentRef.querySelectorAll('webview').forEach(webview => {
        if (webview.partition !== partition) return;
        const source = webview.src || '';
        // A status page's composer is a reply box: it must never receive a normal post.
        // 通知専用のページには投稿欄がなく、投稿の途中で閉じられることもある
        if (/^x-(?:status|notif)-reader-/.test(webview.id || '')) return;
        // A native Home column's hidden reader can post when no visible X column exists.
        if (/^x-home-reader-/.test(webview.id || '')) {
          if (/x\.com|twitter\.com/.test(source)) reader = webview;
          return;
        }
        if (/x\.com\/home|twitter\.com\/home/.test(source)) home = webview;
        else if (!fallback && /x\.com|twitter\.com/.test(source)) fallback = webview;
      });
      // Home pages have X's composer; other X pages (notifications, search) usually do not.
      return { home, reader, fallback };
    }

    // 投稿するページを決める。ネイティブ版ホームのページは使っていないと閉じているので、開き直して待つ
    async function resolveComposeWebView(accountId) {
      const account = findAccount(accountId);
      if (!account) return null;
      const { home, reader, fallback } = findComposeWebViews(account.partition);
      if (home) return home;
      // 画面外のページは、URL が X でも読み込みに失敗していることがあるので、そのままは使わない
      const ready = openHomePageForPosting ? await openHomePageForPosting(account.partition) : reader;
      return ready || fallback;
    }

    async function executeCompose(delivery, context, execute) {
      // ページを開き直すのを待つ間も投稿中として扱い、ほかの更新やスリープに割り込ませない
      return withPosting(async () => {
        const webview = await resolveComposeWebView(delivery.accountId);
        if (!webview) throw new Error('X compose delivery requires a Home Column');
        composing.add(webview);
        try {
          return await execute(delivery, { ...context, webview });
        } finally {
          composing.delete(webview);
        }
      });
    }

    async function refreshAccount(accountId) {
      const account = findAccount(accountId);
      if (!account) return [];
      const ids = [];
      documentRef.querySelectorAll('webview').forEach(webview => {
        if (webview.partition !== account.partition) return;
        if (!webview.id?.startsWith('wv-')) return;
        const id = webview.id?.replace(/^wv-/, '');
        if (id) ids.push(id);
      });
      return refreshIds(ids);
    }

    function disposeColumn(id) {
      reloadQueue.delete(id);
      silentReloading.delete(id);
      const webview = getWebView(id);
      const partition = webview?.partition;
      if (!partition || !loginGate?.unregister) return;
      const parkedIds = loginGate.unregister(partition, id);
      const remainingIds = parkedIds.filter(parkedId => (
        parkedId !== id && Boolean(getWebView(parkedId))
      ));
      const nextOwnerId = remainingIds.shift();
      if (!nextOwnerId) return;
      loginGate.register(partition, nextOwnerId, true);
      remainingIds.forEach(parkedId => loginGate.register(partition, parkedId, true));
      const nextOwner = getWebView(nextOwnerId);
      if (!nextOwner) return;
      releaseParked(partition, [nextOwnerId]);
    }

    function openDevTools() {
      if (!allowDevTools) return false;
      let target = null;
      documentRef.querySelectorAll('webview').forEach(webview => {
        const source = webview.src || '';
        if (!/x\.com|twitter\.com/.test(source)) return;
        if (/^x-home-reader-/.test(webview.id || '') && target) return;
        if (!target || /x\.com\/home|twitter\.com\/home/.test(source)) target = webview;
      });
      if (!target?.openDevTools) return false;
      target.openDevTools();
      return true;
    }

    function setFontSize(id, fontSize) {
      const webview = getWebView(id);
      if (!webview?.insertCSS) return false;
      webview.insertCSS(`* { font-size: ${fontSize}px !important; }`).catch(() => {});
      return true;
    }

    function waitUntilReady(webview, message = 'Xページを読み込めませんでした') {
      if (webview.dataset.ready === 'true') return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timeout = setTimeoutFn(() => {
          cleanup();
          reject(new Error(message));
        }, 15000);
        const ready = () => {
          // A tapped reader first opens about:blank to attach the tap before X loads.
          if (/^about:/.test(webview.getURL?.() || '')) return;
          cleanup();
          resolve();
        };
        const failed = event => {
          if (event.errorCode === -3) return;
          cleanup();
          reject(new Error(message));
        };
        const cleanup = () => {
          clearTimeoutFn(timeout);
          webview.removeEventListener('dom-ready', ready);
          webview.removeEventListener('did-fail-load', failed);
        };
        webview.addEventListener('dom-ready', ready);
        webview.addEventListener('did-fail-load', failed);
      });
    }

    function findVisibleNotificationWebView(partition) {
      const columns = documentRef.querySelectorAll('.col');
      for (const column of columns) {
        if (column.dataset?.definitionId !== 'x-notif-new') continue;
        const webview = column.querySelector?.('webview');
        if (webview?.partition !== partition) continue;
        const currentUrl = webview.getURL?.() || webview.src || '';
        try {
          if (new URL(currentUrl).pathname.startsWith('/notifications')) return webview;
        } catch {}
      }
      return null;
    }

    function getNotificationReader(host, account, forceHidden = false) {
      const id = `x-notif-reader-${account.index}`;
      const visible = forceHidden ? null : findVisibleNotificationWebView(account.partition);
      if (visible) {
        removeReader(documentRef.getElementById(id));
        return visible;
      }
      if (!host || !isElectron || account.loginPending) return null;
      let webview = documentRef.getElementById(id);
      if (webview && webview.partition !== account.partition) {
        removeReader(webview);
        webview = null;
      }
      if (webview) return webview;

      webview = documentRef.createElement('webview');
      webview.id = id;
      webview.setAttribute('partition', account.partition);
      webview.setAttribute('webpreferences', 'backgroundThrottling=false');
      const preloadPath = getPreloadPath();
      if (preloadPath) webview.setAttribute('preload', preloadPath);
      webview.addEventListener('did-start-loading', () => { webview.dataset.ready = 'false'; });
      if (notificationCapture) {
        // Attach the tap first, then load X, so the notification request itself is read.
        webview.addEventListener('dom-ready', () => {
          if (webview.dataset.sdTapped) {
            if (!/^about:/.test(webview.getURL?.() || '')) webview.dataset.ready = 'true';
            return;
          }
          webview.dataset.sdTapped = 'pending';
          const webContentsId = webview.getWebContentsId();
          notificationCapture.attach(webContentsId, account.partition)
            .catch(() => false)
            .then(attached => {
              // 接続を待つ間に閉じられた
              if (removedReaders.has(webview)) {
                notificationCapture.detach?.(webContentsId);
                return;
              }
              if (attached) captureIds.set(webview, webContentsId);
              webview.dataset.sdTapped = 'true';
              webview.loadURL('https://x.com/notifications').catch(() => {});
            });
        });
        webview.src = 'about:blank';
      } else {
        webview.addEventListener('dom-ready', () => { webview.dataset.ready = 'true'; });
        webview.src = 'https://x.com/notifications';
      }
      host.appendChild(webview);
      return webview;
    }

    // すべてのアカウントの通知専用のページを閉じる。使っている間は閉じない（force なら閉じる）。閉じた数を返す
    function disposeNotificationReaders({ force = false } = {}) {
      let disposed = 0;
      documentRef.querySelectorAll('webview').forEach(webview => {
        if (!/^x-notif-reader-\d+$/.test(webview.id || '')) return;
        if (removedReaders.has(webview) || (!force && isInUse(webview))) return;
        removeReader(webview);
        disposed += 1;
      });
      return disposed;
    }

    function getMemoryStats() {
      let columnWebViewCount = 0;
      let notificationReaderCount = 0;
      documentRef.querySelectorAll('webview').forEach(webview => {
        const id = String(webview.id || '');
        if (/^x-notif-reader-\d+$/.test(id)) {
          notificationReaderCount += 1;
        } else if (/^wv-x-/.test(id)) {
          columnWebViewCount += 1;
        }
      });
      return { columnWebViewCount, notificationReaderCount };
    }

    // A kept notification page refreshes like a person would: pressing X's Notifications tab
    // makes X fetch only the notification data, instead of reloading the whole page.
    async function refreshInPage(webview, partition, since) {
      if (!notificationCapture || !createRefreshScript || webview.dataset.ready !== 'true') return null;
      if (notificationCapture.mode(partition) !== 'captured') return null;
      if ((inPageRefreshMisses.get(partition) || 0) >= MAX_IN_PAGE_REFRESH_MISSES) return null;
      const result = await webview.executeJavaScript(createRefreshScript('notifications')).catch(() => 'failed');
      const captured = result === 'notifications-clicked'
        ? await notificationCapture.wait(partition, since, 5000)
        : null;
      inPageRefreshMisses.set(partition, captured ? 0 : (inPageRefreshMisses.get(partition) || 0) + 1);
      return captured;
    }

    async function listNotifications({ accountId, host, script, retainReader = false, refreshReader = false, forceHidden = false }) {
      const account = findAccount(accountId);
      if (!account) return [];
      const since = now();
      const webview = getNotificationReader(host, account, forceHidden);
      if (!webview) return [];
      const hiddenReader = /^x-notif-reader-\d+$/.test(webview.id || '');
      notificationReads.add(webview);
      // 読む間にアカウントを消した・止めたら、閉じたページの内容は使わない
      const assertOpen = () => {
        if (removedReaders.has(webview)) throw new Error('Xの通知ページを閉じたため、取得を中止しました');
      };
      try {
        if (hiddenReader && refreshReader && extractedReaders.has(webview)) {
          const refreshed = await refreshInPage(webview, account.partition, since);
          assertOpen();
          if (refreshed) return refreshed;
          // A retained reader needs a refresh; a new reader is already navigating via src.
          // reload() has no loadURL promise that can reject on X's client redirects.
          webview.dataset.ready = 'false';
          const ready = waitUntilReady(webview, 'X通知ページを読み込めませんでした');
          webview.reload();
          await ready;
        }
        await waitUntilReady(webview, 'X通知ページを読み込めませんでした');
        assertOpen();
        const currentUrl = webview.getURL?.() || webview.src || '';
        if (/\/i\/flow\/login|\/login(?:[/?#]|$)/.test(currentUrl)) {
          throw Object.assign(new Error('Xへのログインが必要です'), { code: 'X_LOGIN_REQUIRED' });
        }
        const source = hiddenReader && notificationCapture ? notificationCapture.mode(account.partition) : 'page';
        if (source !== 'page') {
          // X's data (with post ids) once it is known to arrive; the page text otherwise.
          const captured = await notificationCapture.wait(account.partition, since, source === 'captured' ? 8000 : 4000);
          assertOpen();
          if (captured) {
            extractedReaders.add(webview);
            return captured;
          }
          // An account that used to receive X's data reports the miss (its last notifications
          // stay listed); after repeated misses it reads the page like any other account.
          if (source === 'captured' && notificationCapture.missed(account.partition) === 'captured') {
            extractedReaders.add(webview);
            throw new Error('Xから通知データが届きませんでした');
          }
        }
        const items = await webview.executeJavaScript(script) || [];
        assertOpen();
        extractedReaders.add(webview);
        return items;
      } finally {
        notificationReads.delete(webview);
        if (hiddenReader && !retainReader) removeReader(webview);
      }
    }

    async function openNotificationTarget({ columnId, item, notificationUrl, activationScript }) {
      const webview = getWebView(columnId);
      if (!webview) return { status: 'unavailable' };
      const targetUrl = item.targetUrl || notificationUrl;
      const needsActivation = ['like', 'repost', 'reply', 'mention', 'quote'].includes(item.reason)
        && !/\/status\/\d+/.test(targetUrl);
      if (!needsActivation) {
        await waitUntilReady(webview, 'X通知カラムを読み込めませんでした');
        await webview.loadURL(targetUrl);
        return { status: 'opened' };
      }

      await waitUntilReady(webview, 'X通知カラムを読み込めませんでした');
      if (webview.getURL?.() !== notificationUrl) await webview.loadURL(notificationUrl);
      // 項目を押してはいけないとき（X の自動化機能を使わない設定など）は通知ページを開くだけ
      if (!activationScript) return { status: 'page-only' };
      const activated = await webview.executeJavaScript(activationScript);
      return { status: activated ? 'opened' : 'not-found' };
    }

    return {
      back,
      disposeNotificationReaders,
      releaseNotificationReader,
      disposeColumn,
      executeCompose,
      getMemoryStats,
      isPosting: () => postingDepth > 0,
      listNotifications,
      mountColumn,
      navigate,
      navigateToStart,
      openDevTools,
      openNotificationTarget,
      refreshAccount,
      refreshNavigation,
      reload,
      setFontSize,
      syncAccounts,
      withPosting,
    };
  }

  global.SocialDeckXWebViewRuntime = { createXWebViewRuntime };
})(window);
