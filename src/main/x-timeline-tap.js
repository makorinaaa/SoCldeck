const { normalizeCapturedResponse, timelineOperation } = require('./x-timeline-normalizer');

const MAX_BODY_BYTES = 8 * 1024 * 1024;
// 応答は届くとすぐに読むので、1件の上限より少し多く残せればよい
const MAX_TOTAL_BUFFER_BYTES = 12 * 1024 * 1024;

// The hidden pages only feed data to SocialDeck, which loads the media itself. Blocking it
// there saves the decoded images, video buffers and bandwidth of a second copy.
// 文字の形も見えないので、Web フォントも読み込まない。スクリプト（abs.twimg.com/responsive-web）、API、
// 投稿の添付（upload.x.com）は、読み取りと投稿に必要なので止めない。
const HIDDEN_PAGE_BLOCKED_URLS = [
  '*://pbs.twimg.com/*',
  '*://video.twimg.com/*',
  '*://ton.twimg.com/*',
  '*://abs-0.twimg.com/emoji/*',
  '*://abs.twimg.com/fonts/*',
  '*://abs.twimg.com/responsive-web/client-web/*.woff',
  '*://abs.twimg.com/responsive-web/client-web/*.woff2',
];

// X sends GraphQL variables in the query (GET) or the JSON body (POST). A cursor means
// the request continues a timeline instead of fetching its first page; seenTweetIds means
// the server may leave out posts the page already shows. Either way the response is not
// the complete first page.
function requestKind(request = {}) {
  const read = text => {
    try {
      const value = JSON.parse(text || '{}');
      return value && typeof value === 'object' ? value : {};
    } catch {
      return {};
    }
  };
  let variables = {};
  let queryCursor = '';
  try {
    const { searchParams } = new URL(request.url);
    variables = read(searchParams.get('variables'));
    // X's older REST notification endpoint takes the cursor as its own query parameter.
    queryCursor = searchParams.get('cursor') || '';
  } catch {}
  if (!variables.cursor && request.postData) variables = { ...variables, ...read(request.postData).variables };
  if (!variables.cursor && queryCursor) variables = { ...variables, cursor: queryCursor };
  return {
    cursor: typeof variables.cursor === 'string' ? variables.cursor : '',
    partial: [variables.seenTweetIds, variables.seen_tweet_ids].some(ids => Array.isArray(ids) && ids.length > 0),
  };
}

// 別のホスト（api.x.com など）に送る前の確認（CORS プリフライト）。同じ URL・状態コード 200 で届くが、
// 本文がなく、読むと必ず「No resource with given identifier found」になる。
function isPreflight(params = {}) {
  return params.type === 'Preflight' || params.request?.method === 'OPTIONS';
}

function requestCursor(request = {}) {
  return requestKind(request).cursor;
}

// Reads the timeline responses that X's own web client fetches inside a hidden
// WebView. Only the Network domain is enabled, so nothing is injected into the page
// and no extra requests are sent to X.
function createXTimelineTap({ resolveContents, logger = console } = {}) {
  const taps = new Map();

  // Posting with media needs X's media hosts: the composer previews uploads from them.
  async function setMediaBlocked(webContentsId, blocked) {
    const tap = taps.get(webContentsId);
    if (!tap) return false;
    try {
      await tap.contents.debugger.sendCommand('Network.setBlockedURLs', { urls: blocked ? HIDDEN_PAGE_BLOCKED_URLS : [] });
      return true;
    } catch {
      return false;
    }
  }

  function detach(webContentsId) {
    const tap = taps.get(webContentsId);
    if (!tap) return false;
    taps.delete(webContentsId);
    const { contents, onMessage, onDetach, onDestroyed, onNavigate } = tap;
    try { contents.debugger.removeListener('message', onMessage); } catch {}
    try { contents.debugger.removeListener('detach', onDetach); } catch {}
    try { contents.removeListener('destroyed', onDestroyed); } catch {}
    try { contents.removeListener('did-navigate', onNavigate); } catch {}
    try { if (!contents.isDestroyed() && contents.debugger.isAttached()) contents.debugger.detach(); } catch {}
    return true;
  }

  async function readBody(tap, requestId, { operation, url, page }) {
    try {
      const { body, base64Encoded } = await tap.contents.debugger.sendCommand('Network.getResponseBody', { requestId });
      if (typeof body !== 'string' || body.length > MAX_BODY_BYTES) return;
      const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
      const timeline = normalizeCapturedResponse(JSON.parse(text), operation, url);
      // 読んでいる間にページを移っていたら、前のページの内容で新しいページの表示を上書きしない
      if (page !== tap.page) return;
      const kind = tap.requests.get(requestId) || { cursor: '', partial: true };
      if (timeline) tap.onTimeline({ ...timeline, requestCursor: kind.cursor, firstPage: !kind.cursor && !kind.partial });
    } catch (error) {
      // ページを移ると、前のページの応答は Chromium が捨てる。次のページが取り直すので異常ではない
      const discarded = page !== tap.page && /No resource with given identifier/i.test(error?.message || '');
      if (!discarded) logger.warn('[XTimelineTap] Could not read timeline response', operation, error?.message || error);
    } finally {
      tap.requests.delete(requestId);
    }
  }

  // Resolves once capturing is active, so the caller can load X right after.
  async function attach(webContentsId, onTimeline) {
    if (taps.has(webContentsId)) {
      taps.get(webContentsId).onTimeline = onTimeline;
      return true;
    }
    const contents = resolveContents(webContentsId);
    if (!contents || contents.isDestroyed()) return false;
    if (contents.debugger.isAttached()) return false;
    try {
      contents.debugger.attach('1.3');
    } catch (error) {
      logger.warn('[XTimelineTap] Debugger attach failed', error?.message || error);
      return false;
    }

    const pending = new Map();
    // requests: 送ったリクエストの種類と、送ったときのページ（page）。ヘッダーが届く前にページを移ると、
    // 前のページの応答が移った後に届くので、どのページのものかはリクエストの時点で決める
    const tap = { contents, onTimeline, requests: new Map(), page: 0 };
    tap.onMessage = (_, method, params) => {
      if (isPreflight(params)) return;
      if (method === 'Network.requestWillBeSent') {
        if (!timelineOperation(params?.request?.url)) {
          // タイムライン以外へ転送された（転送後も requestId は同じ）
          tap.requests.delete(params?.requestId);
        } else if (!params.redirectResponse || !tap.requests.has(params.requestId)) {
          // 転送で本文（variables）が落ちることがあるので、最初のリクエストの内容を残す
          if (tap.requests.size >= 100) tap.requests.delete(tap.requests.keys().next().value);
          tap.requests.set(params.requestId, { ...requestKind(params.request), page: tap.page });
        }
      } else if (method === 'Network.responseReceived') {
        const operation = timelineOperation(params?.response?.url);
        if (operation && params.response.status === 200) {
          // 取得を始める前に送られていたリクエストは、送った時点が分からない
          const page = tap.requests.get(params.requestId)?.page ?? tap.page;
          pending.set(params.requestId, { operation, url: params.response.url, page });
        }
      } else if (method === 'Network.loadingFinished') {
        const response = pending.get(params?.requestId);
        if (!response) return;
        pending.delete(params.requestId);
        // encodedDataLength は見ない: キャッシュや Service Worker からの応答は 0 でも本文を読める
        readBody(tap, params.requestId, response);
      } else if (method === 'Network.loadingFailed') {
        pending.delete(params?.requestId);
        tap.requests.delete(params?.requestId);
      }
    };
    tap.onDetach = () => detach(webContentsId);
    tap.onDestroyed = () => detach(webContentsId);
    tap.onNavigate = () => { tap.page += 1; };
    contents.debugger.on('message', tap.onMessage);
    contents.debugger.on('detach', tap.onDetach);
    contents.once('destroyed', tap.onDestroyed);
    contents.on('did-navigate', tap.onNavigate);
    taps.set(webContentsId, tap);

    // Chromium buffers every response body (X's scripts too) up to these limits, dropping the
    // oldest first. A body is read as soon as it finishes, so the total stays small: every hidden
    // page may use that much memory.
    try {
      await contents.debugger.sendCommand('Network.enable', {
        maxTotalBufferSize: MAX_TOTAL_BUFFER_BYTES,
        maxResourceBufferSize: MAX_BODY_BYTES,
      });
    } catch (error) {
      logger.warn('[XTimelineTap] Network.enable failed', error?.message || error);
      detach(webContentsId);
      return false;
    }
    // Media blocking only saves resources; capturing works without it.
    await contents.debugger.sendCommand('Network.setBlockedURLs', { urls: HIDDEN_PAGE_BLOCKED_URLS })
      .catch(error => logger.warn('[XTimelineTap] Media blocking unavailable', error?.message || error));
    return true;
  }

  return {
    attach,
    detach,
    isAttached: webContentsId => taps.has(webContentsId),
    setMediaBlocked,
  };
}

module.exports = { HIDDEN_PAGE_BLOCKED_URLS, createXTimelineTap, requestCursor, requestKind };
