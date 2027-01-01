(function (global) {
  const COMPOSER_WAIT_SCRIPT = `(async () => {
    for (let check = 0; check < 40; check += 1) {
      if (document.querySelector('[data-testid="tweetTextarea_0"]')) return true;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    return false;
  })()`;

  // Base64 で X のページへ渡してよい動画の上限。これより大きいとページがクラッシュする
  const MAX_INLINE_VIDEO_BYTES = 30 * 1024 * 1024;
  // アップロードを待つ時間。遅い回線（約4Mbps）でも大きな動画を送り切れるようにする
  const BASE_UPLOAD_TIMEOUT_MS = 120000;
  const MIN_UPLOAD_BYTES_PER_MS = 500;

  // 投稿を初期化から送信まで同じ投稿欄で行うための目印
  function defaultSubmissionToken() {
    return global.crypto.randomUUID();
  }

  function uploadTimeoutMs(bytes) {
    return BASE_UPLOAD_TIMEOUT_MS + Math.ceil((Number(bytes) || 0) / MIN_UPLOAD_BYTES_PER_MS);
  }

  // registerVideoFile(file): 選んだ動画を Main に登録し { status, token | message } を返す。パスが分からなければ null
  // trimVideo(token, …): トリムした一時ファイルの { path, token } を返す
  // assertCanPost(delivery): 同意の撤回やアカウントの停止で、投稿を続けてはいけないときに例外を投げる
  function createXComposeDelivery({
    createSubmissionScript,
    createPreparationScript,
    createConfirmationScript,
    readFileAsDataUrl,
    assertCanPost = () => {},
    createSubmissionToken = defaultSubmissionToken,
    registerVideoFile = null,
    trimVideo = null,
    readFileBase64 = null,
    attachVideoFile = null,
    deleteTempFile = async () => {},
    setStatus = () => {},
  }) {
    async function execute(delivery, {
      webview,
      videoPath = null,
      videoDuration = 0,
    } = {}) {
      if (!webview) throw new Error('X compose delivery requires a WebView');
      assertCanPost(delivery);
      // The page may still be loading (a refresh or a reset of the hidden page): wait for
      // X's composer instead of failing at once.
      const composerShown = await webview.executeJavaScript(COMPOSER_WAIT_SCRIPT).catch(() => false);
      // 待つ間に止められたら、投稿欄に触れない（準備では、書きかけの本文や添付を消す）
      assertCanPost(delivery);
      if (composerShown === false) {
        throw new Error('Xの投稿欄が表示されませんでした。Xのページを確認して再試行してください');
      }
      // 目印は、時間のかかるトリムなどを始める前に付ける。待つ間に別の投稿欄が開いても、そちらには送らない
      const submissionToken = createSubmissionToken();
      const runStage = async (stage, options = {}) => webview.executeJavaScript(createSubmissionScript({
        text: delivery.text, stage, submissionToken, ...options,
      }));
      // トリムした一時ファイルは X のページがアップロード中に直接読むため、送信の確認が終わるまで消さない
      let trimmed = null;
      try {
        try {
          const preparation = await webview.executeJavaScript(createPreparationScript({ submissionToken }));
          if (preparation.status !== 'ready') {
            throw new Error('Xの投稿欄を初期化できませんでした。Xカラムを確認して再試行してください');
          }
          if (delivery.video) {
            const sourceToken = videoPath ? await registerSource(delivery.video.file) : null;
            trimmed = await trimIfNeeded(delivery, sourceToken, videoDuration);
            await submitVideo(webview, delivery, {
              fileToken: trimmed?.token || sourceToken, trimmed, submissionToken, runStage,
            });
          } else {
            await submitTextAndImages(delivery, runStage);
          }
        } catch (error) {
          // ページが応答しないことがあるので、目印の後始末は待たない（残っても次の投稿の準備で外れる）
          runStage('cleanup').catch(() => {});
          throw error;
        }
        return await confirmSubmission(webview, delivery);
      } finally {
        // 使用中で消せないときは Main が数回やり直す。投稿の結果はそれを待たずに知らせる
        if (trimmed) Promise.resolve(deleteTempFile(trimmed.path)).catch(() => {});
        if (delivery.video) setStatus('');
      }
    }

    // 範囲が指定されていれば、切り取った一時ファイルの { path, token } を返す
    async function trimIfNeeded(delivery, sourceToken, videoDuration) {
      const trimStart = delivery.video.trim.startSeconds || 0;
      const trimEnd = delivery.video.trim.endSeconds || videoDuration;
      const needsTrim = trimStart > 0.001 || (videoDuration > 0 && trimEnd < videoDuration - 0.001);
      if (!needsTrim) return null;
      // 切り取れないまま進めると、利用者が除いた部分まで投稿してしまう
      if (!sourceToken || !trimVideo) {
        throw new Error('動画をトリミングできないため、投稿を中止しました。動画を選び直してください');
      }
      setStatus('トリミング中…');
      return trimVideo(sourceToken, trimStart, trimEnd, videoDuration);
    }

    async function registerSource(file) {
      const registered = registerVideoFile ? await registerVideoFile(file) : null;
      if (registered?.status === 'failed') throw new Error(registered.message || '動画ファイルを確認できませんでした');
      return registered?.token || null;
    }

    // 添付の完了を待ち、投稿ボタンを押す。待つ間に止められることがあるので、押す直前に確かめ直す
    async function waitAndSubmit(delivery, runStage, options, message) {
      const state = await runStage('wait-file', options);
      if (state !== 'ready') throw new Error(message);
      assertCanPost(delivery);
      await runStage('submit-file', options);
    }

    async function submitTextAndImages(delivery, runStage) {
      const images = await Promise.all(delivery.imageFiles.map(async file => ({
        dataUrl: await readFileAsDataUrl(file),
        type: file.type,
        name: file.name,
      })));
      assertCanPost(delivery);
      const media = images.length ? 'images' : 'none';
      await runStage('prepare-file', { media, images });
      // 画像の中身を渡すのは添付するときだけ。後の段階には枚数だけを渡す
      await waitAndSubmit(delivery, runStage, { media, imageCount: images.length }, '添付の完了を確認できませんでした');
    }

    async function submitVideo(webview, delivery, { fileToken, trimmed, submissionToken, runStage }) {
      // トリムを待つ間に止められていることがある
      assertCanPost(delivery);
      const canAttachFile = Boolean(fileToken && attachVideoFile && typeof webview.getWebContentsId === 'function');
      const size = canAttachFile
        ? await attachByToken(webview, delivery, { fileToken, submissionToken, runStage })
        : await attachInline(delivery, { trimmed, runStage });
      await waitAndSubmit(delivery, runStage, { media: 'video', uploadTimeoutMs: uploadTimeoutMs(size) },
        '動画のアップロードの完了を確認できませんでした');
    }

    // 動画の中身を読まず、Main から X のファイル入力欄へファイルのまま添付する
    async function attachByToken(webview, delivery, { fileToken, submissionToken, runStage }) {
      setStatus('動画をアップロード中…');
      await runStage('prepare-file', { media: 'video' });
      assertCanPost(delivery);
      const attached = await attachVideoFile(webview.getWebContentsId(), fileToken, submissionToken);
      if (attached?.status !== 'attached') {
        throw new Error(attached?.message || 'Xの投稿欄に動画を添付できませんでした');
      }
      return attached.size;
    }

    // ファイルのまま添付できないときの予備の経路。小さな動画だけを Base64 で渡す
    async function attachInline(delivery, { trimmed, runStage }) {
      const { file } = delivery.video;
      if (!trimmed && file.size > MAX_INLINE_VIDEO_BYTES) {
        throw new Error('動画ファイルの場所を取得できないため、30MBを超える動画は投稿できません。動画を選び直してください');
      }
      setStatus('読み込み中…');
      const videoDataUrl = trimmed ? await readFileBase64(trimmed.path) : await readFileAsDataUrl(file);
      assertCanPost(delivery);
      await runStage('prepare-file', { media: 'video', videoDataUrl });
      return Math.min(Number(file.size) || 0, MAX_INLINE_VIDEO_BYTES);
    }

    async function confirmSubmission(webview, delivery) {
      const confirmation = await webview.executeJavaScript(createConfirmationScript({
        hadText: Boolean(delivery.text),
        hadMedia: Boolean(delivery.video) || delivery.imageFiles.length > 0,
      }));
      if (confirmation.status === 'failed') {
        const error = new Error(confirmation.message || 'X rejected the post');
        // X が回数制限・上限・本人確認などを示した。renderer はそのアカウントの X の自動操作を止める
        if (confirmation.limited) error.code = 'X_LIMITED';
        throw error;
      }
      return confirmation;
    }

    return { execute };
  }

  global.SocialDeckXComposeDelivery = {
    createXComposeDelivery,
  };
})(window);
