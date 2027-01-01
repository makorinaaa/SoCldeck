// X のページへ渡してよい動画を、Main が発行したトークンだけで指せるようにする。
// 発行するのは次の2つだけ。どちらも画面（Renderer）が書いたパスの文字列からは作れない。
// - 利用者が選んだ File: preload が webUtils でパスを求めて登録する（画面は File しか渡せない）
// - Main がトリムして作った一時ファイル
const { randomUUID } = require('node:crypto');

// トリムと大きな動画のアップロード（最大約20分）が終わるまで使えればよい
const TOKEN_TTL_MS = 30 * 60 * 1000;
const MAX_TOKENS = 20;

// files: x-video-file.js のサービス
function createXVideoFileAccess({
  files,
  ttlMs = TOKEN_TTL_MS,
  maxTokens = MAX_TOKENS,
  now = Date.now,
  createToken = randomUUID,
}) {
  const granted = new Map();
  // トリムした一時ファイル → 作った画面の監視をやめる関数
  const temporary = new Map();

  function grant(filePath) {
    for (const [token, entry] of granted) if (now() >= entry.expiresAt) granted.delete(token);
    // Map は追加した順に並ぶので、古いものから外す
    while (granted.size >= maxTokens) granted.delete(granted.keys().next().value);
    const token = createToken();
    granted.set(token, { filePath, expiresAt: now() + ttlMs });
    return token;
  }

  function pathOf(token) {
    const entry = typeof token === 'string' ? granted.get(token) : null;
    if (!entry || now() >= entry.expiresAt) {
      throw Object.assign(
        new Error('動画ファイルの選択を確認できません（期限切れの可能性があります）。動画を選び直してください'),
        { code: 'INVALID_VIDEO_FILE' },
      );
    }
    return entry.filePath;
  }

  // 利用者が選んだ動画。元の動画はトリムして小さくできるので、大きさは添付するときに確かめる
  async function register(filePath) {
    try {
      const file = await files.validateSource(filePath);
      return { status: 'registered', token: grant(file.path) };
    } catch (error) {
      return {
        status: 'failed',
        message: error?.code === 'INVALID_VIDEO_FILE' ? error.message : '動画ファイルを確認できませんでした',
      };
    }
  }

  // 画面が消したり読んだりできるのは、Main がトリムして作り、まだ消していない一時ファイルだけ
  const isIssuedTemporary = filePath => typeof filePath === 'string' && temporary.has(filePath);

  async function remove(filePath) {
    for (const [token, entry] of granted) if (entry.filePath === filePath) granted.delete(token);
    temporary.get(filePath)?.();
    temporary.delete(filePath);
    return files.remove(filePath);
  }

  // owner: 依頼した画面の WebContents。同意の変更などで読み込み直されると、画面の後始末は動かないので Main が消す
  async function trim(owner, { token, ...range } = {}) {
    const sourcePath = pathOf(token);
    let left = false;
    let trimmedPath = null;
    const onLeave = () => {
      left = true;
      if (trimmedPath) remove(trimmedPath);
    };
    const unwatch = () => ['did-navigate', 'destroyed'].forEach(event => owner.removeListener(event, onLeave));
    ['did-navigate', 'destroyed'].forEach(event => owner.on(event, onLeave));
    try {
      trimmedPath = await files.trim({ ...range, filePath: sourcePath });
    } catch (error) {
      unwatch();
      throw error;
    }
    temporary.set(trimmedPath, unwatch);
    if (left) {
      await remove(trimmedPath);
      throw new Error('画面が読み込み直されたため、トリミングを中止しました');
    }
    return { path: trimmedPath, token: grant(trimmedPath) };
  }

  return {
    register,
    remove: async filePath => (isIssuedTemporary(filePath) ? remove(filePath) : false),
    readDataUrl: async filePath => {
      if (!isIssuedTemporary(filePath)) throw new Error('トリムした動画を確認できません。動画を選び直してください');
      return files.readDataUrl(filePath);
    },
    trim,
    // 添付する直前に、トークンが指すファイルをもう一度確かめる
    resolve: async token => files.validateUpload(pathOf(token)),
  };
}

module.exports = { MAX_TOKENS, TOKEN_TTL_MS, createXVideoFileAccess };
