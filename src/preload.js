const { contextBridge, ipcRenderer, webUtils } = require('electron');

function isXPartition(partition) {
  return typeof partition === 'string' && /^persist:x(?:-\d+)?$/.test(partition);
}

// Main が送る停止状態（src/main/x-account-pause.js）のうち、形の正しいものだけを渡す
function xPauseEntries(value) {
  const entries = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return entries;
  Object.entries(value).forEach(([partition, entry]) => {
    if (!isXPartition(partition) || !['locked', 'rate-limit', 'post-limit'].includes(entry?.reason)) return;
    entries[partition] = {
      reason: entry.reason,
      at: Number.isFinite(entry.at) ? entry.at : 0,
      operation: /^[A-Za-z]{1,64}$/.test(entry.operation || '') ? entry.operation : null,
      until: Number.isFinite(entry.until) ? entry.until : null,
    };
  });
  return entries;
}

function toFiniteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function getE2EFixtures() {
  if (process.env.SOCIALDECK_E2E !== '1') return null;
  try {
    return JSON.parse(process.env.SOCIALDECK_E2E_FIXTURES || '{}');
  } catch {
    return {};
  }
}

const e2eFixtures = getE2EFixtures();
const isDevelopment = process.argv.includes('--dev');
const BLUESKY_OPERATIONS = new Set([
  'getTimeline', 'getFeed', 'searchPosts', 'listNotifications',
  'markNotificationsSeen', 'getProfile', 'follow', 'unfollow',
  'getThread', 'like', 'unlike', 'repost', 'unrepost',
  'getUnreadCount', 'searchActors', 'resolveHandle',
  'createPostRecord', 'uploadBlob', 'uploadVideo',
]);

function invokeBluesky(operation, payload = {}) {
  if (!BLUESKY_OPERATIONS.has(operation)) {
    return Promise.reject(new Error('Unsupported Bluesky operation'));
  }
  return ipcRenderer.invoke('bluesky-operation', operation, payload);
}

contextBridge.exposeInMainWorld('electronAPI', {
  // アプリ情報・バックアップ・Bluesky
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  saveWorkspaceBackup: text => ipcRenderer.invoke('save-workspace-backup', text),
  openWorkspaceBackup: () => ipcRenderer.invoke('open-workspace-backup'),
  loadBlueskySession: () => ipcRenderer.invoke('load-bluesky-session'),
  storeBlueskySession: credentials => ipcRenderer.invoke('store-bluesky-session', credentials),
  clearBlueskySession: () => ipcRenderer.invoke('clear-bluesky-session'),
  loginBluesky: credentials => ipcRenderer.invoke('bluesky-login', credentials),
  invokeBluesky,
  showDesktopNotification: payload => ipcRenderer.invoke('show-desktop-notification', payload),
  onDesktopNotificationActivated: fn => {
    if (typeof fn !== 'function') return () => {};
    const listener = (_, key) => fn(key);
    ipcRenderer.on('desktop-notification-activated', listener);
    return () => ipcRenderer.removeListener('desktop-notification-activated', listener);
  },
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  getAnimeSchedule: (force = false) => e2eFixtures?.animeSchedule
    ? Promise.resolve(e2eFixtures.animeSchedule)
    : ipcRenderer.invoke('get-anime-schedule', { force: force === true }),
  onUpdateStatus: (fn) => {
    if (typeof fn !== 'function') return () => {};
    const listener = (_, status) => fn(status);
    ipcRenderer.on('update-status', listener);
    return () => ipcRenderer.removeListener('update-status', listener);
  },

  onWindowVisibility: fn => {
    if (typeof fn !== 'function') return () => {};
    const listener = (_, state) => fn({ hidden: state?.hidden === true });
    ipcRenderer.on('window-visibility', listener);
    return () => ipcRenderer.removeListener('window-visibility', listener);
  },

  // ウィンドウ
  minimize: () => ipcRenderer.invoke('minimize'),
  maximize: () => ipcRenderer.invoke('maximize'),
  close: () => ipcRenderer.invoke('close'),
  zoomIn: () => ipcRenderer.invoke('zoom-in'),
  zoomOut: () => ipcRenderer.invoke('zoom-out'),
  zoomReset: () => ipcRenderer.invoke('zoom-reset'),
  toggleFullscreen: () => ipcRenderer.invoke('toggle-fullscreen'),
  openDevTools: () => ipcRenderer.invoke('open-dev-tools'),

  // セッションクリア
  clearXSession: (partition) => isXPartition(partition)
    ? ipcRenderer.invoke('clear-x-session', partition)
    : Promise.resolve(false),
  initializeXSessionTheme: (partition) => isXPartition(partition)
    ? ipcRenderer.invoke('initialize-x-session-theme', partition)
    : Promise.resolve(false),
  isXSessionAuthenticated: (partition) => isXPartition(partition)
    ? ipcRenderer.invoke('is-x-session-authenticated', partition)
    : Promise.resolve(false),
  getXAccountId: (partition) => isXPartition(partition)
    ? ipcRenderer.invoke('get-x-account-id', partition)
    : Promise.resolve(null),
  clearAllXSessions: () => ipcRenderer.invoke('clear-all-x-sessions'),
  syncXNetworkAccounts: (partitions) => {
    const validPartitions = Array.isArray(partitions)
      ? partitions.filter(isXPartition).slice(0, 100)
      : [];
    return ipcRenderer.invoke('sync-x-network-accounts', validPartitions);
  },

  // Xホーム（ネイティブ表示）: 非表示WebViewのタイムライン応答を受け取る
  attachXTimelineTap: webContentsId => ipcRenderer.invoke('x-timeline-attach', toFiniteNumber(webContentsId, -1)),
  detachXTimelineTap: webContentsId => ipcRenderer.invoke('x-timeline-detach', toFiniteNumber(webContentsId, -1)),
  setXTimelineMediaBlocked: (webContentsId, blocked) =>
    ipcRenderer.invoke('x-timeline-media', toFiniteNumber(webContentsId, -1), blocked !== false),
  onXTimelineCaptured: fn => {
    if (typeof fn !== 'function') return () => {};
    const listener = (_, payload) => fn(payload);
    ipcRenderer.on('x-timeline-captured', listener);
    return () => ipcRenderer.removeListener('x-timeline-captured', listener);
  },
  // X の自動化機能への同意と、X が制限・本人確認を求めたアカウントの停止状態。Main が持ち、全ウィンドウで共有する
  reportXAutomation: enabled => ipcRenderer.invoke('report-x-automation', enabled === true),
  onXAutomationChanged: fn => {
    if (typeof fn !== 'function') return () => {};
    const listener = (_, payload) => fn({ enabled: payload?.enabled === true });
    ipcRenderer.on('x-automation-changed', listener);
    return () => ipcRenderer.removeListener('x-automation-changed', listener);
  },
  // 起動時に同期で受け取る。legacy: v2.6.3 までの localStorage の記録（Main が引き継ぐ）
  loadXAccountPause: legacy => xPauseEntries(ipcRenderer.sendSync('load-x-account-pause',
    typeof legacy === 'string' ? legacy : null)),
  pauseXAccount: (partition, reason, operation = null) => (isXPartition(partition)
    ? ipcRenderer.invoke('pause-x-account', partition, String(reason || ''), typeof operation === 'string' ? operation : null)
    : Promise.resolve(false)),
  resumeXAccount: partition => (isXPartition(partition)
    ? ipcRenderer.invoke('resume-x-account', partition)
    : Promise.resolve(false)),
  onXAccountPauseChanged: fn => {
    if (typeof fn !== 'function') return () => {};
    const listener = (_, payload) => {
      const change = isXPartition(payload?.change?.partition) && ['paused', 'resumed'].includes(payload.change.kind)
        ? { kind: payload.change.kind, partition: payload.change.partition }
        : null;
      fn({ entries: xPauseEntries(payload?.entries), change });
    };
    ipcRenderer.on('x-account-pause-changed', listener);
    return () => ipcRenderer.removeListener('x-account-pause-changed', listener);
  },

  // メモリクリア
  clearMemory: () => ipcRenderer.invoke('clear-memory'),
  getMemoryMetrics: () => ipcRenderer.invoke('get-memory-metrics'),

  // ユーザーが選択したFileだけをローカルパスへ解決
  getPathForFile: file => webUtils.getPathForFile(file),

  // 利用者が選んだ動画を、トリム・添付に使えるよう Main に登録する。画面からはパスではなく File だけを受け取り、
  // 選択された File からしかパスを求めない。{ status, token | message } を返し、パスの分からない File なら null
  registerVideoFile: async file => {
    const filePath = webUtils.getPathForFile(file);
    return filePath ? ipcRenderer.invoke('register-video-file', filePath) : null;
  },

  // 動画トリミング（メインプロセスのffmpegで実行）。fileToken: registerVideoFile のトークン
  // 一時ファイルの { path, token } を返す
  trimVideo: (fileToken, startSec, endSec, durationSec) =>
    ipcRenderer.invoke('trim-video', {
      token: String(fileToken || ''),
      startSec: toFiniteNumber(startSec),
      endSec: toFiniteNumber(endSec),
      durationSec: toFiniteNumber(durationSec),
    }),

  // X の投稿欄へ動画を添付する（中身は画面を通さない）。fileToken は registerVideoFile・trimVideo のトークン、
  // submissionToken は投稿欄に付けた目印
  attachXVideoFile: (webContentsId, fileToken, submissionToken) =>
    ipcRenderer.invoke('x-attach-video-file', toFiniteNumber(webContentsId, -1), String(fileToken || ''), String(submissionToken || '')),

  // 一時ファイル削除
  deleteTempFile: (filePath) => ipcRenderer.invoke('delete-temp-file', filePath),

  // ファイルをBase64で読み込む
  readFileBase64: (filePath) => ipcRenderer.invoke('read-file-base64', filePath),

  // webview-preloadパス取得（X画像ライトボックス用）
  getWebviewPreloadPath: () => ipcRenderer.invoke('get-webview-preload-path'),

  // ウィジェットウィンドウ
  openWidget: () => ipcRenderer.invoke('open-widget'),
  closeWidget: () => ipcRenderer.invoke('close-widget'),
  widgetToggleTop: () => ipcRenderer.invoke('widget-toggle-top'),
  widgetGetTop: () => ipcRenderer.invoke('widget-get-top'),
  widgetSetOpacity: (v) => ipcRenderer.invoke('widget-set-opacity', toFiniteNumber(v, 1)),
  widgetGetOpacity: () => ipcRenderer.invoke('widget-get-opacity'),
  widgetGetState: () => ipcRenderer.invoke('widget-get-state'),
  widgetToggleLock: () => ipcRenderer.invoke('widget-toggle-lock'),
  widgetSetBackgroundOnly: (enabled) => ipcRenderer.invoke('widget-set-background-only', enabled === true),

  // Electron環境かどうかの判定
  isElectron: true,
  devToolsEnabled: isDevelopment,
  ...(e2eFixtures ? { e2eFixtures } : {}),
});
