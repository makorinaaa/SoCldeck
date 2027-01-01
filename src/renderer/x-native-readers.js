(function (global) {
  const HOME_URL = 'https://x.com/home';
  const listUrl = listId => `https://x.com/i/lists/${listId}`;
  const CAPTURE_TIMEOUT_MS = 20000;
  // Automatic reloads never run more often than this, whatever the column interval says.
  const MIN_AUTO_REFRESH_MS = 3 * 60 * 1000;
  const SOFT_REFRESH_RESULTS = new Set(['home-clicked', 'banner-clicked']);
  const LIST_ID = /^\d+$/;

  // An account's home reader is named by its partition; a list reader also by the list.
  function readerKey(partition, listId = null) {
    return listId ? `${partition}#list:${listId}` : partition;
  }
  const LOAD_TIMEOUT_MS = 30000;
  // A long-lived x.com page slowly grows; memory cleanup reloads readers older than this.
  const READER_REFRESH_AGE_MS = 30 * 60 * 1000;
  // A timeline response this long after SocialDeck last made the page fetch came from X's
  // own polling. While X keeps polling, the automatic refresh does not click Home itself.
  const DRIVEN_RESPONSE_MS = 8000;
  const X_POLLING_WINDOW_MS = 150 * 1000;
  // 画面外の X ページは1つで百数十MBを使う。使っていないページは閉じ（スリープ）、必要になったら開き直す
  const IDLE_SLEEP_MS = 45 * 1000;
  // 自動更新のためだけに開き直したページと、ウィンドウが隠れている間のページは、早めに閉じる
  const BACKGROUND_IDLE_SLEEP_MS = 15 * 1000;
  const HIDDEN_IDLE_SLEEP_MS = 10 * 1000;
  // 同時に読み込みを始めるページの数。一斉に開くとメモリと CPU の使用量が跳ね上がる
  const MAX_STARTING_PAGES = 2;
  // 応答しないページで、閉じる前の未読数の読み取りを待ち続けないため
  const BADGE_READ_TIMEOUT_MS = 2000;
  const CLOSED_PAGE_MESSAGE = 'X を読み込めませんでした。更新ボタンで再試行してください';
  // 開いたばかりのページで、選ばれているタブが描かれるのを待つ回数と間隔
  const TAB_READ_ATTEMPTS = 6;
  const TAB_READ_INTERVAL_MS = 200;
  const TAB_READ_TIMEOUT_MS = 2000;
  // 開き直したページは先頭から始まる。表示済みの続きに着くまで、この回数まで下へ送る
  const MAX_CATCH_UP_PAGES = 5;

  // One hidden x.com/home page per account, and one x.com/i/lists/<id> page per account and
  // list (each a "reader"), and the timeline it captures: loading, refreshing, switching home
  // tabs, loading more and the Following sort. It knows nothing about Columns; it reports
  // changes through notifyChange and newly arrived posts through notifyNewPosts.
  //
  // ページの状態（reader.webview が null なら、ページは開いていない）:
  //   queued   … 開く順番を待っている
  //   starting … 開いたが、まだタイムラインが届いていない（同時に maxStartingPages まで）
  //   booted   … 準備（about:blank での接続）が終わり、X を読み込み始めた（読み込めたとは限らない）
  //   loading  … X を読み込んでいて、まだタイムラインが届いていない
  //   asleep   … 閉じている（使っていない・開けなかった・止めている）。次の更新や操作で開き直す。
  //              投稿と読み込んだ時刻は残すので、表示は変わらない
  //   waking   … 閉じたページを開き直していて、まだタイムラインが届いていない
  // 開いているページを読み込み直す順番を待つときも queued になる（ログインした後・読み込みに失敗した後の投稿）。
  function createXNativeReaders({
    documentRef = global.document,
    getReaderHost = () => documentRef.getElementById('x-home-readers'),
    getPreloadPath = () => '',
    tap,
    isAuthenticated = async () => true,
    isBusy = () => false,
    // 止めているアカウントでは、ホームのページの更新・タブの切り替え・続きの読み込みをしない（表示は残す）
    pauseErrorOf = () => null,
    createRefreshScript = null,
    intents = {},
    log = () => {},
    now = () => Date.now(),
    setTimeoutFn = global.setTimeout,
    clearTimeoutFn = global.clearTimeout,
    notifyChange = () => {},
    notifyNewPosts = () => {},
    idleSleepMs = IDLE_SLEEP_MS,
    backgroundIdleSleepMs = BACKGROUND_IDLE_SLEEP_MS,
    hiddenIdleSleepMs = HIDDEN_IDLE_SLEEP_MS,
    maxStartingPages = MAX_STARTING_PAGES,
  } = {}) {
    const { MAX_POSTS, mergePosts, placeBelow, placeOnTop, reconcileFirstPage, sortValue } = global.SocialDeckXNativePosts;
    const scripts = global.SocialDeckXNativePageScripts;
    const readers = new Map();
    const startQueue = [];
    let windowHidden = false;

    function findByWebContentsId(webContentsId) {
      if (webContentsId == null) return null;
      return [...readers.values()].find(reader => reader.webContentsId === webContentsId) || null;
    }

    // A timeline response from a reader's page.
    function handleCapture(payload) {
      const reader = findByWebContentsId(payload?.webContentsId);
      if (!reader || !Array.isArray(payload.posts)) return false;
      // 読み込み直す順番を待っているページの、前の内容。読み込み直せば新しく届く
      if (reader.queued) return true;
      if (reader.heldCaptures) {
        reader.heldCaptures.push({
          payload, bootGeneration: reader.bootGeneration, switchGeneration: reader.switchGeneration,
        });
        return true;
      }
      if (payload.operation !== 'CreateTweet') {
        const unconfirmed = reader.waking || (reader.tabUnconfirmed && !reader.switching);
        confirmTimeline(reader);
        if (unconfirmed) {
          acceptUnconfirmedPage(reader, payload);
          return true;
        }
      }
      // A list page shows one timeline: the list. It never posts, so CreateTweet is not its own.
      if (reader.listId) {
        if (payload.operation !== 'CreateTweet') processCapture(reader, { ...payload, timeline: 'list' });
        return true;
      }
      if (reader.switching) {
        // 読み込み直す前に届いたものは、切り替える前のタブの応答かもしれない
        if (payload.operation !== 'CreateTweet' && payload.firstPage && reader.switchReloaded) {
          verifySwitchCapture(reader, payload);
        }
        return true;
      }
      // The page's selected tab decides which list a response belongs to; the operation
      // name is only a fallback until the tab is known.
      const timeline = reader.pageTab || payload.timeline;
      const replace = payload.operation !== 'CreateTweet' && isOtherTimeline(reader, timeline);
      if (replace && !canReplace(payload)) return true;
      processCapture(reader, { ...payload, timeline }, { replace });
      if (payload.firstPage && !reader.pageTab) learnPageTab(reader);
      return true;
    }

    // 表示中の一覧とは別のタブの応答か。混ぜると2つのタブの投稿が並んでしまう
    const isOtherTimeline = (reader, timeline) => Boolean(timeline && reader.timeline && timeline !== reader.timeline);

    // 表示中の一覧と入れ替えてよい応答か。続きや「新しい投稿はない」という応答では、一覧が欠ける・空になる
    const canReplace = payload => payload.firstPage === true && payload.posts.length > 0;

    // ページの切り替え・読み込み直し・破棄の前に届いた応答を、その後の判定に使わない
    function dropEarlierCaptures(reader) {
      reader.switchGeneration += 1;
      reader.heldCaptures = null;
    }

    // 開き直したページの最初の応答。閉じている間に、同じアカウントのほかのページでタブが変わっていることが
    // あるので、どちらのタブの一覧かをページに確かめてから取り込む。表示中の一覧と違えば、混ぜずに入れ替える。
    // 確かめている間に届いた応答は、取り込む順番が変わらないように待たせる
    async function acceptUnconfirmedPage(reader, payload) {
      const { bootGeneration, switchGeneration } = reader;
      const isCurrent = entry => entry.bootGeneration === reader.bootGeneration
        && entry.switchGeneration === reader.switchGeneration;
      // タブの切り替えのために開いた。この後でタブを選んで読み込み直すので、ここでは取り込まない
      if (reader.switching) return;
      if (reader.listId) {
        processCapture(reader, { ...payload, timeline: 'list' });
        return;
      }
      const held = [];
      reader.heldCaptures = held;
      reader.inUse += 1;
      const tab = await waitForPageTab(reader);
      reader.inUse -= 1;
      // 確かめている間に、ページを閉じた・読み込み直した・タブの切り替えを始めた。この応答も、待たせた応答も使わない
      if (!isCurrent({ bootGeneration, switchGeneration })) return;
      reader.heldCaptures = null;
      // タブが分からなければ、閉じる前のタブではなく、今回の応答の種類に従う
      const timeline = tab || payload.timeline;
      const replace = isOtherTimeline(reader, timeline);
      // 入れ替えられない応答なら、次の応答を待つ。選ばれているタブが分かっていれば、続きだけでも入れ替える
      if (!replace || canReplace(payload) || (tab && payload.posts.length)) {
        reader.pageTab = tab;
        reader.tabUnconfirmed = false;
        processCapture(reader, { ...payload, timeline }, { replace });
      }
      held.filter(isCurrent).forEach(entry => handleCapture(entry.payload));
    }

    function processCapture(reader, payload, { replace = false } = {}) {
      if (replace || (reader.sorting && payload.firstPage && payload.timeline === 'following' && payload.operation !== 'CreateTweet')) {
        reader.sorting = false;
        clearTimeoutFn(reader.sortingTimer);
        reader.posts = [];
      }
      // 続きを読むために開き直したページの1ページ目。表示済みの投稿は消さずに足す
      const continuing = reader.catchingUp && !replace && payload.operation !== 'CreateTweet';
      const isNew = post => !reader.posts.some(shown => shown.id === post.id);
      let incoming = payload.posts;
      if (payload.operation === 'CreateTweet') {
        incoming = placeOnTop(payload.posts.filter(isNew), reader.posts);
      } else if (continuing && payload.timeline === 'for-you') {
        // おすすめは取り直すたびに並びが変わる。読んでいる位置の続きになるように、初めての投稿は末尾に足す
        incoming = placeBelow(payload.posts.filter(isNew), reader.posts);
      }
      const shownBefore = new Set(reader.posts.map(post => post.id));
      const previousTop = reader.posts.reduce((max, post) => (post.local ? max : (sortValue(post) > max ? sortValue(post) : max)), 0n);
      const isFirstPage = payload.operation !== 'CreateTweet' && payload.firstPage === true;
      const driven = now() - (reader.lastDrivenAt || 0) <= DRIVEN_RESPONSE_MS;
      intents.postsSeen?.(reader.partition, payload.posts);
      if (payload.operation !== 'CreateTweet' && !driven) {
        reader.lastPolledAt = now();
        log('x polled', payload.operation, payload.posts.length);
      }
      log('captured', payload.operation, payload.timeline, payload.posts.length, isFirstPage ? 'first page' : 'partial');
      const base = isFirstPage && !continuing ? reconcileFirstPage(reader.posts, payload.posts, payload.timeline) : reader.posts;
      reader.posts = mergePosts(base, incoming);
      reader.timeline = payload.timeline || reader.timeline;
      reader.status = 'ready';
      reader.loadingMore = false;
      const waiters = reader.waiters.splice(0);
      waiters.forEach(resolve => resolve({ status: 'succeeded', detail: 'captured' }));
      notifyChange(reader);
      if (shownBefore.size && !replace && payload.operation !== 'CreateTweet') {
        const arrived = reader.posts.filter(post => !shownBefore.has(post.id) && !post.local && sortValue(post) > previousTop);
        if (arrived.length) notifyNewPosts(reader, arrived);
      }
      if (isFirstPage && reader.timeline === 'following' && !reader.sortChecked && !reader.switching) {
        ensureRecentSort(reader);
      }
      // X が自分で確認した分では、閉じるまでの時間を延ばさない（延ばすと、いつまでも閉じられない）
      if (driven || !reader.sleepScheduled) scheduleSleep(reader);
    }

    // 閉じたページでは、スクリプトを動かさずに失敗させる
    function runInPage(reader, script) {
      return reader.webview ? reader.webview.executeJavaScript(script) : Promise.reject(new Error('X page is closed'));
    }

    async function readPageTab(reader) {
      const tab = await runInPage(reader, scripts.createReadTabScript()).catch(() => null);
      return tab === 'following' || tab === 'for-you' ? tab : null;
    }

    // ms 以内に終わらなければ undefined
    function withTimeout(promise, ms) {
      let timer = null;
      const timeout = new Promise(resolve => { timer = setTimeoutFn(() => resolve(), ms); });
      return Promise.race([promise, timeout]).finally(() => clearTimeoutFn(timer));
    }

    // 開いたばかりのページではタブがまだ描かれていないことがあるので、少し待って読み直す。分からなければ null
    async function waitForPageTab(reader) {
      const { bootGeneration, switchGeneration } = reader;
      for (let attempt = 1; ; attempt += 1) {
        // 待つ間に閉じられた・切り替えが始まった・止められたら、もうページに触れない
        if (reader.bootGeneration !== bootGeneration || reader.switchGeneration !== switchGeneration
          || reader.switching || pauseErrorOf(reader.partition)) return null;
        const tab = await withTimeout(readPageTab(reader), TAB_READ_TIMEOUT_MS);
        if (tab) return tab;
        const answered = tab === null;
        if (!answered || attempt >= TAB_READ_ATTEMPTS) return null;
        await new Promise(resolve => setTimeoutFn(resolve, TAB_READ_INTERVAL_MS));
      }
    }

    async function learnPageTab(reader) {
      if (pauseErrorOf(reader.partition)) return;
      const { switchGeneration } = reader;
      const tab = await readPageTab(reader);
      if (!tab || reader.pageTab || reader.switching || reader.switchGeneration !== switchGeneration) return;
      reader.pageTab = tab;
      if (reader.timeline !== tab) {
        reader.timeline = tab;
        notifyChange(reader);
        if (tab === 'following' && !reader.sortChecked) ensureRecentSort(reader);
      }
    }

    // While switching, a first page counts only if X's page really shows the chosen tab.
    async function verifySwitchCapture(reader, payload) {
      const { switching: target, switchGeneration } = reader;
      const tab = (await readPageTab(reader)) || payload.timeline;
      if (reader.switching !== target || reader.switchGeneration !== switchGeneration) return;
      log('switch capture', payload.operation, tab);
      if (tab === target) {
        reader.pageTab = target;
        reader.tabUnconfirmed = false;
        processCapture(reader, { ...payload, timeline: target }, { replace: true });
        return;
      }
      // The reload reopened the other tab: X did not keep the click, so select it again.
      if (!reader.reselected && !isBusy() && !pauseErrorOf(reader.partition)) {
        reader.reselected = true;
        runInPage(reader, scripts.createSelectTabScript(target)).catch(() => {});
      }
    }

    // Following defaults to Recent. X remembers the choice, so this runs once per reader
    // start and after switching to Following.
    async function ensureRecentSort(reader) {
      if (isBusy() || pauseErrorOf(reader.partition)) return;
      reader.sortChecked = true;
      markDriven(reader);
      reader.inUse += 1;
      const result = await runInPage(reader, scripts.createFollowingRecentScript()).catch(() => 'failed');
      reader.inUse -= 1;
      log('following sort', result);
      if (result !== 'selected') return;
      reader.sorting = true;
      clearTimeoutFn(reader.sortingTimer);
      reader.sortingTimer = setTimeoutFn(() => { reader.sorting = false; }, CAPTURE_TIMEOUT_MS);
    }

    function setStatus(reader, status, message = '') {
      reader.status = status;
      reader.message = message;
      if (status !== 'loading') {
        discardConfirmation(reader);
        finishStarting(reader);
        finishOpening(reader, status === 'ready');
        // 読み込めなかったページも、使わなければ閉じる
        if (status === 'error') scheduleSleep(reader);
      }
      if (status !== 'ready') {
        reader.waiters.splice(0).forEach(resolve => resolve({ status: 'failed', detail: status, error: new Error(message) }));
      }
      notifyChange(reader);
    }

    function create(partition, listId) {
      if (!getReaderHost()) return null;
      const reader = {
        key: readerKey(partition, listId),
        partition,
        listId: listId || null,
        url: listId ? listUrl(listId) : HOME_URL,
        webview: null,
        webContentsId: null,
        posts: [],
        timeline: null,
        status: 'loading',
        message: '',
        loadingMore: false,
        lastLoadAt: now(),
        waiters: [],
        switching: null,
        pageTab: null,
        // 表示中の一覧とページのタブが同じか、まだ確かめていない
        tabUnconfirmed: false,
        // タブを確かめている間に届いた応答（届いたときの世代つき）。確かめていなければ null
        heldCaptures: null,
        // タブの切り替え・読み込み直し・破棄のたびに増やす。その前に届いた応答を見分ける
        switchGeneration: 0,
        // タブを切り替えるために、ページを読み込み直したか
        switchReloaded: false,
        queued: false,
        starting: false,
        booted: false,
        loading: false,
        // 読み込み・失敗・時間切れのたびに増やす。confirmedLoad と同じなら、その読み込みで
        // タイムラインか投稿欄を確かめてあり、投稿に使える
        loadGeneration: 0,
        confirmedLoad: null,
        // 読み込み直しを始めたが、まだ前の内容が表示されている
        showsOldDocument: false,
        asleep: false,
        waking: false,
        // ページを開くたび・閉じるたびに増やす。前に開いたページの遅れたイベントを見分ける
        bootGeneration: 0,
        // ページが使えるようになるのを待っている処理
        openWaiters: [],
        // ページを開いたときに、その WebView を受け取る関数
        pageWatchers: new Set(),
        // ページでスクリプトを動かしている数。0 になるまで閉じない
        inUse: 0,
        // 操作や読み込みのたびに増やす。閉じる準備の間に使われたかどうかを見分ける
        activity: 0,
        catchingUp: false,
        background: false,
        lastBadge: null,
        lastBadgeAt: 0,
      };
      readers.set(reader.key, reader);
      startPage(reader);
      return reader;
    }

    // ページを開く順番に並べる。利用者の操作で使うページ（urgent）は先頭に入れるが、同時に開く数は超えない
    function startPage(reader, { urgent = false } = {}) {
      leaveQueue(reader);
      reader.queued = true;
      if (urgent) startQueue.unshift(reader);
      else startQueue.push(reader);
      startQueuedPages();
    }

    // 空いている分だけ、順番を待っているページを開く。待つ間に止められたアカウントのページは開かない
    function startQueuedPages() {
      while (startQueue.length && [...readers.values()].filter(item => item.starting).length < maxStartingPages) {
        const next = startQueue.shift();
        next.queued = false;
        const paused = pauseErrorOf(next.partition);
        if (paused) parkStoppedReader(next, paused);
        else if (next.webview) reloadPage(next);
        else openPage(next);
      }
    }

    // 順番が来た、開いているページの読み込み直し。開き直したページと同じように、最初の応答でタブを確かめる
    function reloadPage(reader) {
      reader.starting = true;
      reader.pageTab = null;
      reader.tabUnconfirmed = Boolean(reader.timeline);
      loadPage(reader);
    }

    function leaveQueue(reader) {
      reader.queued = false;
      const index = startQueue.indexOf(reader);
      if (index >= 0) startQueue.splice(index, 1);
    }

    function finishStarting(reader) {
      if (!reader.starting) return;
      reader.starting = false;
      startQueuedPages();
    }

    function openPage(reader) {
      const { partition, listId } = reader;
      const host = getReaderHost();
      if (!host) {
        reader.asleep = true;
        setStatus(reader, 'error', 'X のタイムラインを開始できませんでした');
        return;
      }
      const webview = documentRef.createElement('webview');
      webview.id = listId
        ? `x-list-reader-${partition.replace(/[^a-z0-9-]/gi, '_')}-${listId}`
        : `x-home-reader-${partition.replace(/[^a-z0-9-]/gi, '_')}`;
      webview.setAttribute('partition', partition);
      webview.setAttribute('webpreferences', 'backgroundThrottling=false');
      const preloadPath = getPreloadPath();
      if (preloadPath) webview.setAttribute('preload', preloadPath);
      reader.webview = webview;
      reader.webContentsId = null;
      reader.starting = true;
      // 前のページのタブは引き継がない。表示中の一覧があれば、最初の応答でタブを確かめる
      reader.pageTab = null;
      reader.tabUnconfirmed = Boolean(reader.timeline);
      reader.bootGeneration += 1;
      const generation = reader.bootGeneration;
      // 閉じた（時間切れを含む）ページから遅れて届いたイベントでは、X を読み込まず、状態も変えない
      const isCurrent = () => reader.bootGeneration === generation && readers.get(reader.key) === reader;

      const onNavigate = event => {
        if (isCurrent() && scripts.isLoginUrl(event?.url)) setStatus(reader, 'login', 'このアカウントで X にログインしてください');
      };
      webview.addEventListener('did-navigate', onNavigate);
      webview.addEventListener('did-navigate-in-page', onNavigate);
      webview.addEventListener('did-fail-load', event => {
        if (!isCurrent() || event?.errorCode === -3 || event?.isMainFrame === false) return;
        closeUnbootedPage(reader);
        setStatus(reader, 'error', 'X を読み込めませんでした');
      });
      webview.addEventListener('dom-ready', async () => {
        if (!isCurrent()) return;
        if (reader.webContentsId !== null) {
          reader.showsOldDocument = false;
          return;
        }
        const webContentsId = webview.getWebContentsId();
        reader.webContentsId = webContentsId;
        const attached = await tap.attach(webContentsId).catch(() => false);
        if (!isCurrent()) return;
        if (!attached) {
          closeUnbootedPage(reader);
          setStatus(reader, 'error', 'タイムラインの取得を開始できませんでした');
          return;
        }
        if (!await Promise.resolve(isAuthenticated(partition)).catch(() => true)) {
          if (isCurrent()) setStatus(reader, 'login', 'このアカウントで X にログインしてください');
          return;
        }
        if (!isCurrent()) return;
        // 接続を待つ間に止められたら、X を読み込まない
        const paused = pauseErrorOf(partition);
        if (paused) {
          parkStoppedReader(reader, paused);
          return;
        }
        loadPage(reader);
      });
      reader.pageWatchers.forEach(watch => watch(webview));
      armLoadWatchdog(reader);
      webview.src = 'about:blank';
      host.appendChild(webview);
    }

    function closePage(reader) {
      const { webview, webContentsId } = reader;
      clearTimeoutFn(reader.loadWatchdog);
      clearTimeoutFn(reader.sortingTimer);
      clearTimeoutFn(reader.sleepTimer);
      reader.sleepScheduled = false;
      reader.sorting = false;
      reader.bootGeneration += 1;
      reader.booted = false;
      reader.showsOldDocument = false;
      discardConfirmation(reader);
      dropEarlierCaptures(reader);
      reader.webview = null;
      reader.webContentsId = null;
      if (webContentsId !== null) tap.detach?.(webContentsId)?.catch?.(() => {});
      webview?.remove();
      leaveQueue(reader);
      finishStarting(reader);
    }

    // X を読み込み始める前に失敗したページは使えないので、取り除く。次の更新や操作で新しく開く
    function closeUnbootedPage(reader) {
      if (reader.booted && reader.webContentsId !== null) return;
      closePage(reader);
      reader.asleep = true;
    }

    // ── スリープと復帰 ──

    // 投稿・読み込み・切り替えなど、ページを使っている間は閉じない
    function canSleep(reader) {
      return readers.get(reader.key) === reader && reader.webContentsId !== null
        && (reader.status === 'ready' || reader.status === 'error')
        && !isBusy() && !reader.waiters.length && !reader.switching && !reader.loadingMore
        && !reader.sorting && !isOpening(reader) && !reader.inUse;
    }

    function sleepDelay(reader) {
      if (windowHidden) return Math.min(hiddenIdleSleepMs, idleSleepMs);
      return reader.background ? Math.min(backgroundIdleSleepMs, idleSleepMs) : idleSleepMs;
    }

    function scheduleSleep(reader) {
      clearTimeoutFn(reader.sleepTimer);
      reader.sleepScheduled = false;
      if (!reader.webview) return;
      reader.sleepScheduled = true;
      reader.sleepTimer = setTimeoutFn(async () => {
        reader.sleepScheduled = false;
        if (!await sleepReader(reader) && readers.get(reader.key) === reader && !reader.sleepScheduled) scheduleSleep(reader);
      }, sleepDelay(reader));
    }

    // 利用者の操作やカラムの更新でページを使った。閉じるまでの時間を数え直す
    function touch(reader, { background = false } = {}) {
      reader.activity += 1;
      reader.background = background;
      scheduleSleep(reader);
    }

    // 使っていないページを閉じる。表示している投稿はそのまま残す
    async function sleepReader(reader) {
      if (!canSleep(reader)) return false;
      const { activity, webview } = reader;
      if (reader.status === 'ready' && !pauseErrorOf(reader.partition)) {
        await withTimeout(readBadgeOf(reader), BADGE_READ_TIMEOUT_MS);
      }
      // 未読数を読む間に使われ始めたら閉じない
      if (reader.webview !== webview || reader.activity !== activity || !canSleep(reader)) return false;
      closePage(reader);
      reader.asleep = true;
      reader.background = false;
      reader.lastPolledAt = 0;
      log('reader asleep', reader.key);
      return true;
    }

    // 使っていないページをすぐに閉じる（メモリ整理）。閉じた数を返す
    async function sleepIdle() {
      const results = await Promise.all([...readers.values()].map(sleepReader));
      return results.filter(Boolean).length;
    }

    // 閉じたページを開き直す。urgent なら、順番を待っているほかのページより先に開く
    function wakeReader(reader, { urgent = true } = {}) {
      if (reader.asleep) {
        reader.asleep = false;
        reader.waking = true;
        reader.activity += 1;
        reader.background = !urgent;
        log('reader waking', reader.key);
        startPage(reader, { urgent });
      } else if (reader.queued && urgent) {
        reader.background = false;
        startPage(reader, { urgent });
      }
    }

    // 最初の起動・開き直し・読み込み直しの途中で、まだタイムラインが届いていないか
    const isOpening = reader => reader.queued || reader.starting || reader.waking || reader.loading;

    // 今の読み込みで、タイムラインか投稿欄を確かめてあるか。読み込みに失敗したページ・時間切れのページは含まない
    const isPageReady = reader => reader.booted && !reader.queued && reader.confirmedLoad === reader.loadGeneration;

    // 今の読み込みのタイムラインが届いた。次に待っているページを開き、待っている処理を進める
    function confirmTimeline(reader) {
      reader.confirmedLoad = reader.loadGeneration;
      reader.loading = false;
      finishStarting(reader);
      finishOpening(reader, true);
    }

    // 読み込みに失敗した・時間切れになった・閉じた。確かめ直すまで投稿に使わない
    function discardConfirmation(reader) {
      reader.loadGeneration += 1;
      reader.loading = false;
    }

    // ページを（必要なら開いて）使えるようになるまで待つ。タイムラインが届いたら true、開けなければ false
    function whenOpened(reader) {
      wakeReader(reader);
      if (!isOpening(reader)) return Promise.resolve(isPageReady(reader));
      return new Promise(resolve => reader.openWaiters.push(resolve));
    }

    function finishOpening(reader, succeeded) {
      reader.waking = false;
      reader.openWaiters.splice(0).forEach(resolve => resolve(succeeded));
    }

    // 止めているアカウントのページは開かずに閉じておく。再開した後の更新や操作で開き直す
    function parkStoppedReader(reader, error) {
      closePage(reader);
      reader.asleep = true;
      reader.waiters.splice(0).forEach(resolve => resolve({ status: 'deferred', detail: 'paused', error }));
      if (reader.status === 'ready') {
        finishOpening(reader, false);
        return;
      }
      // まだ一度も読み込んでいないので、再開した後の自動更新を待たせない
      reader.lastLoadAt = 0;
      setStatus(reader, 'error', error.message);
    }

    // X へ投稿するためのホームのページ。開いていなければ開き、投稿欄が出るかタイムラインが届くまで待つ。
    // ホームのカラムがない・ログインしていないアカウントでは null、ページを開けなければ例外。
    // 呼び出し側は、投稿中（isBusy）にしてから呼ぶ
    async function openForPosting(partition) {
      const reader = readers.get(partition);
      if (!reader) return null;
      const paused = pauseErrorOf(partition);
      if (paused) throw paused;
      if (reader.status === 'login') return null;
      let usable = true;
      if (!isPageReady(reader)) {
        if (reader.status === 'error') setStatus(reader, 'loading');
        // 読み込みに失敗した・時間切れになったページは、そのままでは使えないので読み込み直す
        if (reader.webview && !isOpening(reader)) startPage(reader, { urgent: true });
        const opened = whenOpened(reader);
        const composer = watchComposer(reader);
        try {
          usable = await Promise.race([opened, composer.shown]);
        } finally {
          composer.stop();
        }
        const pausedMeanwhile = pauseErrorOf(partition);
        if (pausedMeanwhile) throw pausedMeanwhile;
      }
      if (readers.get(partition) !== reader || reader.status === 'login') return null;
      if (!usable || !isPageReady(reader)) throw new Error('X のホームを開けませんでした。更新ボタンで再試行してください');
      return reader.webview;
    }

    // ページに投稿欄が出たら shown が true になる。待ち終わったら必ず stop で監視を外す
    function watchComposer(reader) {
      let watched = null;
      let check = null;
      const shown = new Promise(resolve => {
        check = async () => {
          const webview = watched;
          const { loadGeneration } = reader;
          if (!webview || reader.queued || /^about:/.test(webview.getURL?.() || 'about:')) return;
          const found = await webview.executeJavaScript(scripts.createWaitForComposerScript()).catch(() => false);
          // 調べている間に読み込みが失敗した・読み込み直したページの投稿欄は使わない
          if (found !== true || watched !== webview || reader.queued || reader.loadGeneration !== loadGeneration) return;
          reader.confirmedLoad = loadGeneration;
          resolve(true);
        };
      });
      const unwatch = () => {
        watched?.removeEventListener('dom-ready', check);
        watched = null;
      };
      // 開く順番を待っているページは、開いたときに監視を始める
      const watch = webview => {
        unwatch();
        watched = webview;
        webview.addEventListener('dom-ready', check);
      };
      reader.pageWatchers.add(watch);
      if (reader.webview) watch(reader.webview);
      // 待ち始める前に、もう X のページが表示されていることがある
      if (reader.booted && !reader.showsOldDocument) check();
      return {
        shown,
        stop() {
          reader.pageWatchers.delete(watch);
          unwatch();
        },
      };
    }

    // ウィンドウが最小化・非表示になった、または戻った
    function setWindowHidden(hidden) {
      windowHidden = hidden === true;
      readers.forEach(reader => { if (reader.sleepScheduled) scheduleSleep(reader); });
    }

    // { listId } names a list's reader; without it, the account's home reader.
    function ensure(partition, { listId = null } = {}) {
      if (listId && !LIST_ID.test(String(listId))) return null;
      return readers.get(readerKey(partition, listId)) || create(partition, listId ? String(listId) : null);
    }

    function forPartition(partition) {
      return [...readers.values()].filter(reader => reader.partition === partition);
    }

    function markDriven(reader) {
      reader.lastDrivenAt = now();
    }

    // Loads X's home (or the list) in the reader; if no timeline arrives the Column stops
    // spinning and offers the refresh button instead of waiting forever.
    // 止めているアカウント・投稿中かどうかは、呼び出し側が直前に確かめる
    function loadPage(reader) {
      dropEarlierCaptures(reader);
      reader.showsOldDocument = reader.booted;
      reader.booted = true;
      reader.loadGeneration += 1;
      reader.loading = true;
      reader.lastLoadAt = now();
      markDriven(reader);
      reader.webview.loadURL(reader.url).catch(() => {});
      armLoadWatchdog(reader);
    }

    function armLoadWatchdog(reader) {
      clearTimeoutFn(reader.loadWatchdog);
      reader.loadWatchdog = setTimeoutFn(() => {
        // 読み込み直す順番を待っているページは、読み込み始めてから時間を数え直す
        if (readers.get(reader.key) !== reader || !reader.webview || reader.queued) return;
        if (reader.loading) discardConfirmation(reader);
        // ログイン画面のページは、ログインした後に使う
        if (reader.status !== 'login') closeUnbootedPage(reader);
        if (reader.status === 'loading') {
          setStatus(reader, 'error', 'タイムラインを読み込めませんでした。更新ボタンで再試行してください');
          return;
        }
        // 表示は残っているので、開き直せなかったことだけを待っている処理に知らせる
        finishStarting(reader);
        finishOpening(reader, false);
        if (!reader.sleepScheduled) scheduleSleep(reader);
      }, LOAD_TIMEOUT_MS);
    }

    // After signing in on X: the account's readers start over with the new session.
    // 一斉に読み込まないように、開いているページも順番に並べる（同時に maxStartingPages まで）。
    // 止めているアカウントでは読み込まず、理由を表示する。再開した後の更新で読み込み直す
    function restart(partition) {
      const paused = pauseErrorOf(partition);
      forPartition(partition).forEach(reader => {
        if (paused) {
          setStatus(reader, 'error', paused.message);
          return;
        }
        setStatus(reader, 'loading');
        if (reader.asleep) {
          wakeReader(reader);
        } else if (reader.starting && reader.booted) {
          // もう順番が来ているので、そのまま読み込み直す
          loadPage(reader);
        } else if (reader.webview) {
          // 準備中のページは、ログインする前の確認の結果を使わないように開き直す
          if (reader.starting) closePage(reader);
          startPage(reader);
        }
      });
    }

    function dispose(key) {
      const reader = readers.get(key);
      if (!reader) return;
      readers.delete(key);
      reader.waiters.splice(0).forEach(resolve => resolve({ status: 'deferred', detail: 'disposed' }));
      closePage(reader);
      finishOpening(reader, false);
    }

    function waitForCapture(reader, timeoutMs = CAPTURE_TIMEOUT_MS) {
      let cancel = () => {};
      const promise = new Promise(resolve => {
        let timer = null;
        const done = result => {
          clearTimeoutFn(timer);
          resolve(result);
        };
        const remove = () => {
          const index = reader.waiters.indexOf(done);
          if (index >= 0) reader.waiters.splice(index, 1);
        };
        timer = setTimeoutFn(() => {
          remove();
          resolve({ status: 'deferred', detail: 'no-timeline-response' });
        }, timeoutMs);
        cancel = () => {
          clearTimeoutFn(timer);
          remove();
        };
        reader.waiters.push(done);
      });
      promise.cancel = cancel;
      return promise;
    }

    // 初めて開いている途中か、読み込み直す順番を待っている。ページはまだ操作できない
    const isPreparing = reader => (reader.webContentsId === null || reader.queued) && !reader.asleep && !reader.waking;

    async function refresh(key, { force = false, reload = false, label = key } = {}) {
      const reader = readers.get(key);
      if (!reader) return { status: 'deferred', detail: 'unavailable' };
      if (reader.queued && reader.webview && force) {
        const reloaded = waitForCapture(reader, LOAD_TIMEOUT_MS);
        wakeReader(reader);
        return reloaded;
      }
      if (reader.queued && force) wakeReader(reader);
      if (isPreparing(reader)) return { status: 'deferred', detail: 'starting' };
      // Several columns may share one reader: join an in-flight reload instead of reloading again.
      if (reader.waking) return waitForCapture(reader, LOAD_TIMEOUT_MS);
      if (reader.waiters.length) return waitForCapture(reader);
      if (isBusy()) return { status: 'deferred', detail: 'posting' };
      const paused = pauseErrorOf(reader.partition);
      if (paused) return { status: 'deferred', detail: 'paused', error: paused };
      if (!force && documentRef.hidden) return { status: 'deferred', detail: 'hidden' };

      // 閉じているページは、開き直すとページ全体の読み込みになる。自動の更新では、読み込み直しと同じ間隔を空ける
      if (reader.asleep) {
        if (!force && now() - reader.lastLoadAt < MIN_AUTO_REFRESH_MS) return { status: 'deferred', detail: 'sleeping' };
        reader.lastLoadAt = now();
        if (reader.status !== 'ready') setStatus(reader, 'loading');
        const captured = waitForCapture(reader, LOAD_TIMEOUT_MS);
        wakeReader(reader, { urgent: force });
        return captured;
      }

      // Like a WebView Home Column, ask X for new posts by clicking Home: one light request.
      // The refresh button instead reloads the page so X sends a fresh first page.
      if (!force && reader.lastPolledAt && now() - reader.lastPolledAt < X_POLLING_WINDOW_MS) {
        return { status: 'succeeded', detail: 'x-polling' };
      }
      // A list page has no such button: it shows the new posts X's own polling found, if any.
      touch(reader);
      if (!reload && reader.status === 'ready' && (createRefreshScript || reader.listId)) {
        markDriven(reader);
        const captured = waitForCapture(reader);
        let result = 'failed';
        try {
          // X skips the refresh unless the page is at the top: scroll and refresh in one call.
          result = await runInPage(reader, reader.listId
            ? `(window.scrollTo(0, 0), ${scripts.createShowNewListPostsScript()})`
            : `(window.scrollTo(0, 0), ${createRefreshScript('home', { allowForYou: true })})`);
        } catch {}
        log('soft refresh', label, result);
        if (SOFT_REFRESH_RESULTS.has(result)) return captured;
        captured.cancel();
        // ボタンを押している間に閉じられた・止められた・投稿が始まったら、ページの読み込み直しへ進まない
        if (!reader.webview) return { status: 'deferred', detail: 'disposed' };
        const pausedMeanwhile = pauseErrorOf(reader.partition);
        if (pausedMeanwhile) return { status: 'deferred', detail: 'paused', error: pausedMeanwhile };
        if (isBusy()) return { status: 'deferred', detail: 'posting' };
      }

      if (!force && now() - reader.lastLoadAt < MIN_AUTO_REFRESH_MS) {
        return { status: 'deferred', detail: 'throttled' };
      }
      log('reload', label);
      reader.lastLoadAt = now();
      const captured = waitForCapture(reader);
      if (reader.status !== 'ready') setStatus(reader, 'loading');
      loadPage(reader);
      return captured;
    }

    // Switches the account's home between For you and Following by clicking X's own tab.
    // X remembers the tab, so the choice survives restarts.
    //
    // ページが開くのやタブを押すのを待つ間に、止められたり投稿が始まったりすることがある。投稿も同じページを使うので、
    // 待った後には必ず確かめ直し、投稿欄を壊さないように切り替えをやめる
    async function switchTimeline(key, timeline) {
      const reader = readers.get(key);
      if (!reader || reader.listId || reader.switching || isBusy()) return false;
      if (isPreparing(reader)) return false;
      if (!['for-you', 'following'].includes(timeline) || reader.timeline === timeline) return false;
      const paused = pauseErrorOf(reader.partition);
      if (paused) {
        intents.onOutcome?.({ kind: 'timeline', status: 'failed', error: paused });
        return false;
      }
      // 切り替える前に届いた応答は、切り替えた後のタブの判定に使わない
      dropEarlierCaptures(reader);
      reader.switching = timeline;
      reader.switchReloaded = false;
      reader.reselected = false;
      notifyChange(reader);
      if (reader.asleep || reader.waking) {
        const opened = await whenOpened(reader);
        const blocked = switchBlocker(reader);
        if (!opened || blocked) return cancelSwitch(reader, blocked || new Error(CLOSED_PAGE_MESSAGE));
      }
      touch(reader);
      // Clicking only changes X's remembered tab: X may show that tab from its cache without
      // a request. Reloading right after makes X fetch the chosen tab's first page.
      markDriven(reader);
      const result = await runInPage(reader, scripts.createSelectTabScript(timeline)).catch(() => 'failed');
      log('switch timeline', timeline, result);
      const selected = result === 'clicked' || result === 'already';
      if (selected) {
        // ページのタブは変わったが、表示中の一覧は前のタブのまま。切り替えられなければ、次の応答で確かめる
        reader.pageTab = null;
        reader.tabUnconfirmed = true;
      }
      const blocked = switchBlocker(reader);
      if (blocked || !selected) return cancelSwitch(reader, blocked || new Error('X のタブを切り替えられませんでした'));
      const captured = waitForCapture(reader);
      loadPage(reader);
      reader.switchReloaded = true;
      const succeeded = (await captured).status === 'succeeded' && reader.timeline === timeline;
      if (!succeeded) {
        return cancelSwitch(reader, new Error('X からタイムラインを受け取れませんでした。更新ボタンで再試行してください'));
      }
      reader.switching = null;
      notifyChange(reader);
      if (timeline === 'following') ensureRecentSort(reader);
      return true;
    }

    // タブの切り替えを続けられない理由。続けてよければ null
    function switchBlocker(reader) {
      const paused = pauseErrorOf(reader.partition);
      if (paused) return paused;
      if (!reader.webview) return new Error(reader.message || CLOSED_PAGE_MESSAGE);
      return isBusy() ? new Error('投稿中のため、タブを切り替えませんでした') : null;
    }

    function cancelSwitch(reader, error) {
      reader.switching = null;
      // 切り替えている間に閉じたカラムには何も知らせない
      if (readers.get(reader.key) !== reader) return false;
      notifyChange(reader);
      intents.onOutcome?.({ kind: 'timeline', status: 'failed', error });
      return false;
    }

    async function loadMore(key) {
      const reader = readers.get(key);
      if (!reader || reader.loadingMore || reader.switching || isBusy() || pauseErrorOf(reader.partition)) return false;
      if (reader.asleep || reader.waking) return loadMoreFromWokenPage(reader);
      if (isPreparing(reader)) return false;
      reader.loadingMore = true;
      notifyChange(reader);
      touch(reader);
      markDriven(reader);
      const captured = waitForCapture(reader);
      try {
        await runInPage(reader, 'window.scrollTo(0, document.documentElement.scrollHeight); true');
      } catch {}
      const result = await captured;
      finishLoadingMore(reader);
      return result.status === 'succeeded';
    }

    function finishLoadingMore(reader) {
      if (!reader.loadingMore) return;
      reader.loadingMore = false;
      notifyChange(reader);
    }

    // 開き直したページは先頭から始まるので、表示済みの投稿より古い投稿が届くまで下へ送る
    async function loadMoreFromWokenPage(reader) {
      // 保持する上限まで表示しているので、開き直して読み込んでも増えない
      if (reader.posts.length >= MAX_POSTS) return false;
      const { timeline } = reader;
      const shown = new Set(reader.posts.map(post => post.id));
      const oldest = reader.posts.reduce((min, post) => {
        const value = sortValue(post);
        return min === null || value < min ? value : min;
      }, null);
      const hasOlder = () => reader.posts.some(post => !shown.has(post.id) && (oldest === null || sortValue(post) < oldest));
      const continueLoading = () => {
        if (readers.get(reader.key) !== reader || !reader.webview || isBusy() || pauseErrorOf(reader.partition)) return false;
        reader.loadingMore = true;
        notifyChange(reader);
        return true;
      };
      reader.loadingMore = true;
      reader.catchingUp = true;
      notifyChange(reader);
      try {
        let captured = waitForCapture(reader, LOAD_TIMEOUT_MS);
        wakeReader(reader);
        let result = await captured;
        for (let page = 0; result.status === 'succeeded' && reader.timeline === timeline
          && !hasOlder() && page < MAX_CATCH_UP_PAGES; page += 1) {
          if (!continueLoading()) return false;
          markDriven(reader);
          captured = waitForCapture(reader);
          await runInPage(reader, scripts.createScrollToEndScript()).catch(() => false);
          result = await captured;
        }
        return hasOlder();
      } finally {
        reader.catchingUp = false;
        finishLoadingMore(reader);
        if (reader.webview) touch(reader);
      }
    }

    // The hidden home page's notification badge tells whether X has new notifications, so
    // the notification page only needs loading when the count changes. A list page shows the
    // same badge, for an account with only list Columns.
    async function readNotificationBadge(partition) {
      if (pauseErrorOf(partition)) return null;
      const candidates = [...new Set([readers.get(partition), ...forPartition(partition)])].filter(Boolean);
      for (const reader of candidates) {
        if (!showsBadge(reader)) continue;
        const count = await readBadgeOf(reader);
        // 読み取る間に止められたら、ほかのページへ進まない
        if (pauseErrorOf(partition)) return null;
        if (count !== null) return count;
      }
      // 閉じているページは、閉じる直前に読んだ未読数を使う
      const [latest] = candidates.filter(reader => isClosed(reader) && reader.lastBadge !== null)
        .sort((left, right) => right.lastBadgeAt - left.lastBadgeAt);
      return latest ? latest.lastBadge : null;
    }

    const showsBadge = reader => reader.status === 'ready' && reader.webContentsId !== null && !reader.waking;
    const isClosed = reader => reader.asleep || reader.waking;

    async function readBadgeOf(reader) {
      const count = await runInPage(reader, scripts.createNotificationBadgeScript()).catch(() => null);
      if (!Number.isInteger(count) || count < 0) return null;
      reader.lastBadge = count;
      reader.lastBadgeAt = now();
      return count;
    }

    // このアカウントのページがすべて閉じていて、今の未読数は読めないか
    function isAsleep(partition) {
      const own = forPartition(partition);
      return own.some(isClosed) && !own.some(showsBadge);
    }

    // Memory cleanup: trims long lists and resets pages that have been open a long time.
    function trim() {
      let reloaded = 0;
      readers.forEach(reader => {
        if (reader.posts.length > MAX_POSTS) reader.posts = reader.posts.slice(0, MAX_POSTS);
        const idle = !reader.switching && !reader.loadingMore && !reader.waiters.length && !isOpening(reader) && !isBusy();
        // 止めているアカウントのページは、古くなっていても読み込み直さない
        if (idle && !pauseErrorOf(reader.partition) && reader.status === 'ready' && reader.webContentsId !== null
          && now() - reader.lastLoadAt >= READER_REFRESH_AGE_MS && !documentRef.hidden) {
          loadPage(reader);
          reloaded += 1;
        }
      });
      return reloaded;
    }

    return {
      all: () => [...readers.values()],
      count: () => [...readers.values()].filter(reader => reader.webview).length,
      countAsleep: () => [...readers.values()].filter(reader => reader.asleep).length,
      dispose,
      ensure,
      forPartition,
      get: key => readers.get(key),
      handleCapture,
      isAsleep,
      loadMore,
      openForPosting,
      readNotificationBadge,
      refresh,
      restart,
      setWindowHidden,
      sleepIdle,
      switchTimeline,
      trim,
    };
  }

  global.SocialDeckXNativeReaders = { createXNativeReaders, readerKey };
})(window);
