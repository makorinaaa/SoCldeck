const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { MAX_TRIM_OUTPUT_BYTES, planTrimEncoding, resolveFfmpegPath, runFfmpegTrim } = require('./ffmpeg-runtime');
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.m4v', '.webm']);
// X が受け付ける動画の上限
const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
// Base64 で画面へ渡す予備の経路の上限。これより大きい文字列を X のページへ渡すとクラッシュする
const MAX_INLINE_BYTES = 30 * 1024 * 1024;
// Windows では、FFmpeg や X のページが閉じた直後のファイルはまだ使用中で消せないことがある
const LOCKED_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES']);
const REMOVE_RETRY_DELAYS_MS = [100, 300, 1000, 3000];

// 利用者にそのまま見せるエラー
function invalidVideoFile(message) {
  return Object.assign(new Error(message), { code: 'INVALID_VIDEO_FILE' });
}

function hasVideoExtension(filePath) {
  return VIDEO_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

function isSocialDeckTempFile(filePath) {
  if (typeof filePath !== 'string') return false;
  const resolved = path.resolve(filePath);
  const tmpRoot = path.resolve(os.tmpdir());
  const relative = path.relative(tmpRoot, resolved);
  return relative &&
    !relative.startsWith('..') &&
    !path.isAbsolute(relative) &&
    path.basename(resolved).startsWith('socialdeck_trim_');
}

function createXVideoFileService({
  isPackaged = false,
  exists = fs.existsSync,
  stat = filePath => fs.promises.stat(filePath),
  // ネイティブ版の realpath は RAM ディスクなどで失敗するため、JavaScript 版を使う
  realpath = promisify(fs.realpath),
  readFile = filePath => fs.promises.readFile(filePath),
  removeFile = filePath => fs.promises.rm(filePath, { force: true }),
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)),
  makeTempPath = ext => path.join(os.tmpdir(), `socialdeck_trim_${randomUUID()}${ext}`),
  resolveFfmpeg = resolveFfmpegPath,
  runTrim = runFfmpegTrim,
  logger = console,
} = {}) {
  // 使用中で消せないときは、間を空けて数回やり直す
  async function removeTemporary(filePath) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await removeFile(filePath);
        return true;
      } catch (error) {
        if (!LOCKED_ERRORS.has(error?.code) || attempt >= REMOVE_RETRY_DELAYS_MS.length) {
          logger.warn('[XVideoFile] Could not delete a trimmed video:', error?.code || error?.message);
          return false;
        }
        await wait(REMOVE_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  async function trim({ filePath, startSec, endSec, durationSec }) {
    if (typeof filePath !== 'string') throw new Error('Invalid video file');
    const inputPath = path.resolve(filePath);
    const ext = path.extname(inputPath).toLowerCase() || '.mp4';
    if (!VIDEO_EXTENSIONS.has(ext)) throw new Error('Unsupported video format');
    if (!exists(inputPath)) throw new Error('Video file not found');

    const start = Number(startSec);
    const end = Number(endSec);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) {
      throw new Error('Invalid trim range');
    }
    const duration = end - start;
    if (duration <= 0) throw new Error('トリム範囲が不正です');
    if (duration > 140) throw new Error('動画が2分20秒を超えています');

    // 高ビットレート素材はコピーすると数百MBになり投稿経路が破綻するため再エンコードする
    const { size: sourceBytes } = await stat(inputPath);
    const { videoBitrateBps } = planTrimEncoding({
      sourceBytes,
      sourceDurationSeconds: durationSec,
      trimDurationSeconds: duration,
    });
    // 再エンコードは H.264/AAC なので、WebM などの元の拡張子のままだと FFmpeg が書き出せない
    const outPath = makeTempPath(videoBitrateBps ? '.mp4' : ext);

    const ffmpegPath = resolveFfmpeg({ isPackaged });
    try {
      await runTrim({
        ffmpegPath,
        inputPath,
        outputPath: outPath,
        startSeconds: start,
        durationSeconds: duration,
        videoBitrateBps,
      });
      const { size: trimmedBytes } = await stat(outPath);
      if (trimmedBytes > MAX_TRIM_OUTPUT_BYTES * 2) {
        throw new Error('トリム後の動画が大きすぎます。範囲を短くしてください');
      }
    } catch (error) {
      await removeTemporary(outPath);
      throw error;
    }
    return outPath;
  }

  // 動画として扱ってよいファイルか。動画以外のファイルを X へ送らないための境界なので、
  // シンボリックリンクはリンク先の実体で判定し、その実体のパスを返す。
  // 動画ではない名前のパスには、存在するかどうかも含めて触れない
  async function validateSource(filePath) {
    if (typeof filePath !== 'string' || filePath.includes('\0') || !path.isAbsolute(filePath)) {
      throw invalidVideoFile('動画ファイルの場所が正しくありません');
    }
    const unsupported = () => invalidVideoFile('対応していない動画形式です（MP4・MOV・M4V・WebM のみ）');
    if (!hasVideoExtension(filePath)) throw unsupported();
    let resolved;
    let info;
    try {
      resolved = await realpath(path.resolve(filePath));
      info = await stat(resolved);
    } catch {
      throw invalidVideoFile('動画ファイルが見つかりません');
    }
    if (!info.isFile()) throw invalidVideoFile('動画ファイルではありません');
    if (!hasVideoExtension(resolved)) throw unsupported();
    if (!(info.size > 0)) throw invalidVideoFile('動画ファイルが空です');
    return { path: resolved, size: info.size };
  }

  // そのまま X のページへ渡してよい動画か
  async function validateUpload(filePath) {
    const file = await validateSource(filePath);
    if (file.size > MAX_UPLOAD_BYTES) {
      throw invalidVideoFile('動画が大きすぎます。Xに投稿できるのは512MBまでです');
    }
    return file;
  }

  // 消せたかを返す。トリムした一時ファイル以外は消さない
  async function remove(filePath) {
    return isSocialDeckTempFile(filePath) ? removeTemporary(path.resolve(filePath)) : false;
  }

  async function readDataUrl(filePath) {
    try {
      if (!isSocialDeckTempFile(filePath)) throw new Error('Invalid temp file');
      const resolved = path.resolve(filePath);
      const ext = path.extname(resolved).slice(1).toLowerCase() || 'mp4';
      if (!VIDEO_EXTENSIONS.has(`.${ext}`)) throw new Error('Unsupported video format');
      // 同期読み込みはメインプロセスを止めてアプリ全体を固まらせるため非同期にする
      const { size } = await stat(resolved);
      if (size > MAX_INLINE_BYTES) {
        throw new Error('動画が大きすぎます。トリム範囲を短くしてください');
      }
      const data = await readFile(resolved);
      const mime = ext === 'mp4' ? 'video/mp4' : `video/${ext}`;
      return `data:${mime};base64,${data.toString('base64')}`;
    } catch (e) {
      throw new Error('ファイル読み込みエラー: ' + e.message);
    }
  }

  return { trim, validateSource, validateUpload, remove, readDataUrl };
}

module.exports = { createXVideoFileService };
