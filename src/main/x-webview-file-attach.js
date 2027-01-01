// X の投稿欄のファイル入力へ、ローカルの動画をパスのまま添付する（CDP の DOM.setFileInputFiles）。
// 動画の中身は Renderer・IPC・executeJavaScript を通らないので、大きな動画でもメモリを使い果たさない。

// 画面側のスクリプト（x-composer-submit.mjs）は、投稿ごとのトークンを投稿欄と添付先の input の両方に付ける。
// 両方が1つずつ残っているときだけ添付し、途中で開かれた別の投稿欄には添付しない
const SUBMISSION_TOKEN = /^[A-Za-z0-9-]{16,64}$/;
function fileInputExpression(token) {
  return `(() => {
    const boxes = document.querySelectorAll('[data-testid="tweetTextarea_0"][data-sd-compose-token="${token}"]');
    const inputs = document.querySelectorAll('input[type="file"][data-sd-file-input-token="${token}"]');
    return boxes.length === 1 && inputs.length === 1 ? inputs[0] : null;
  })()`;
}
const X_HOST_PATTERN = /^(?:[a-z0-9-]+\.)*(?:x|twitter)\.com$/i;

// 利用者にそのまま見せてよいメッセージのエラー
class AttachError extends Error {}

function isXPage(contents) {
  try {
    const url = new URL(contents.getURL());
    return url.protocol === 'https:' && X_HOST_PATTERN.test(url.hostname);
  } catch {
    return false;
  }
}

// 1つの WebContents に繋げるデバッガーは1つだけで、非表示の X ページには x-timeline-tap が
// 繋いだままにしている。すでに繋がっていれば借りるだけにし、自分で繋いだときだけ外す。
async function withDebugger(contents, task) {
  const api = contents.debugger;
  if (api.isAttached()) return task(api);

  api.attach('1.3');
  let owned = true;
  // 途中で外れた後に別の機能が繋いだ接続を、後始末で外さないため
  const onDetach = () => { owned = false; };
  api.once('detach', onDetach);
  try {
    return await task(api);
  } finally {
    try { api.removeListener('detach', onDetach); } catch {}
    try {
      if (owned && !contents.isDestroyed() && api.isAttached()) api.detach();
    } catch {}
  }
}

// assertUsable: 添付を続けてよいかを確かめる。CDP の応答を待つ間に、利用者が止めたりページが移ったりする
async function setInputFile(api, filePath, submissionToken, assertUsable) {
  const { result } = await api.sendCommand('Runtime.evaluate', { expression: fileInputExpression(submissionToken) });
  const objectId = result?.objectId;
  if (!objectId) throw new AttachError('Xの投稿欄にファイル入力欄が見つかりません');
  try {
    assertUsable();
    const { node } = await api.sendCommand('DOM.describeNode', { objectId });
    if (!node?.backendNodeId) throw new AttachError('Xの投稿欄にファイル入力欄が見つかりません');
    assertUsable();
    await api.sendCommand('DOM.setFileInputFiles', { files: [filePath], backendNodeId: node.backendNodeId });
  } finally {
    // ページの移動や破棄で先に消えていることがある
    try { await api.sendCommand('Runtime.releaseObject', { objectId }); } catch {}
  }
}

// resolveContents(sender, webContentsId): 送信元のウィンドウが持つ X の WebView だけを返す
// allowsPage(contents): X の自動化に同意していて、そのアカウントを止めていないか（ADR 0013・0014）
// resolveVideoFile(fileToken): Main が発行したトークンの動画なら { path, size } を返し、だめなら例外を投げる
function createXWebviewFileAttach({ resolveContents, allowsPage, resolveVideoFile, logger = console }) {
  const queues = new WeakMap();

  // 同じページへの添付は1つずつ行う。並行すると、先に終わった方が後の方の接続を外してしまう
  function enqueue(contents, task) {
    const next = (queues.get(contents) || Promise.resolve()).then(task);
    queues.set(contents, next.catch(() => {}));
    return next;
  }

  function assertAllowed(contents) {
    if (!allowsPage(contents)) {
      throw new AttachError('X の自動化機能を使わない設定か、このアカウントの X の操作を止めているため、動画を添付しませんでした');
    }
  }

  // ページに触れてよい状態か
  function assertUsable(contents) {
    if (contents.isDestroyed()) throw new AttachError('Xのページが閉じられたため、動画を添付できませんでした');
    if (!isXPage(contents)) throw new AttachError('Xのページ以外には動画を添付できません');
    assertAllowed(contents);
  }

  async function attach(sender, webContentsId, fileToken, submissionToken) {
    try {
      const contents = resolveContents(sender, webContentsId);
      if (!contents) throw new AttachError('動画を添付するXのページが見つかりません');
      assertAllowed(contents);
      if (typeof submissionToken !== 'string' || !SUBMISSION_TOKEN.test(submissionToken)) {
        throw new AttachError('添付先の投稿欄を確認できませんでした');
      }
      const file = await resolveVideoFile(fileToken);
      await enqueue(contents, async () => {
        // ファイルの確認や順番を待つ間に、止められていることがある
        assertUsable(contents);
        await withDebugger(contents, api => setInputFile(api, file.path, submissionToken, () => assertUsable(contents)));
      });
      return { status: 'attached', size: file.size };
    } catch (error) {
      if (error instanceof AttachError || error?.code === 'INVALID_VIDEO_FILE') {
        return { status: 'failed', message: error.message };
      }
      logger.warn('[XFileAttach] Could not attach the video', error?.message || error);
      return { status: 'failed', message: 'Xの投稿欄に動画を添付できませんでした。Xカラムを確認して再試行してください' };
    }
  }

  return { attach };
}

module.exports = { createXWebviewFileAttach };
