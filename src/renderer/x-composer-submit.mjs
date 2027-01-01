// Serialized into the guest page: this function must be self-contained.
//
// 添付のアップロードや投稿ボタンが押せるようになるまで時間がかかるので、本文だけの投稿も含めて段階に分ける。
// 画面側（x-compose-delivery.js）は段階の間に、投稿を続けてよいか（同意・アカウントの停止）を確かめる。
// 投稿欄には、初期化したとき（x-compose-preparation.js）に submissionToken の目印が付いている。
// どの段階も目印の付いた投稿欄だけを使い、途中で開かれた別の投稿欄には送らない。
//   stage 'prepare-file' … 本文を入れ、画像（images）か予備の経路の動画（videoDataUrl）を添付する。
//     どちらもない動画の投稿では、添付先の input に目印を付ける
//   （この後に Main が CDP でファイルを添付する: src/main/x-webview-file-attach.js）
//   stage 'wait-file'    … プレビューの表示とアップロードの完了を待つ。投稿ボタンは押さず 'ready' を返す
//   stage 'submit-file'  … 本文・添付・送信できる状態をもう一度確かめ、投稿ボタンを押す
//   stage 'cleanup'      … 途中でやめたときに目印を外す
// media: 'video'・'images'・'none'。imageCount は画像の数。
// 添付の種類と数が依頼とちょうど同じときだけ投稿する（多くても少なくても投稿しない）
async function submitXComposer({
  text, media = 'video', images = [], imageCount = images.length, videoDataUrl = null, stage, submissionToken = '',
  timeoutMs = 120000, uploadTimeoutMs = timeoutMs, intervalMs = 200,
}) {
  const boxMarker = 'data-sd-compose-token';
  const inputMarker = 'data-sd-file-input-token';
  const hasVideo = media === 'video';
  const boxSelector = '[data-testid="tweetTextarea_0"]';
  const buttonSelector = '[data-testid="tweetButton"],[data-testid="tweetButtonInline"]';
  // ほかの投稿の目印は外さない
  function clearMarkers() {
    for (const marker of [boxMarker, inputMarker]) {
      document.querySelectorAll(`[${marker}="${submissionToken}"]`).forEach(element => element.removeAttribute(marker));
    }
  }
  if (!/^[A-Za-z0-9-]{16,64}$/.test(submissionToken)) throw new Error('投稿の識別子が正しくありません');
  if (stage === 'cleanup') {
    clearMarkers();
    return 'ok';
  }
  if (!['prepare-file', 'wait-file', 'submit-file'].includes(stage)) throw new Error('投稿の段階が正しくありません');

  const marked = document.querySelectorAll(`${boxSelector}[${boxMarker}="${submissionToken}"]`);
  if (marked.length !== 1) throw new Error('準備した投稿欄が見つからないため、投稿を中止しました');
  const box = marked[0];
  let scope = box.parentElement;
  while (scope && !scope.querySelector('[data-testid="toolBar"]')) scope = scope.parentElement;
  if (!scope || scope === document.body || scope === document.documentElement) {
    throw new Error('投稿欄の範囲を確認できませんでした');
  }
  scope.querySelectorAll(`${boxSelector},${buttonSelector},[data-testid="toolBar"],[data-testid="tweetTextarea_0RichTextInputContainer"],[data-testid="tweetTextarea_0_label"]`).forEach(el => {
    el.style.setProperty('display', 'block', 'important');
  });
  let parent = box;
  while (parent && parent !== scope.parentElement) {
    // Override SocialDeck's home-composer hiding stylesheet, including wrappers.
    parent.style.setProperty('display', 'block', 'important');
    parent = parent.parentElement;
  }
  // 送信する直前には投稿欄の状態を変えない
  if (stage !== 'submit-file') {
    box.click();
    box.focus();
  }
  const normalized = value => value.replace(/\r\n/g, '\n').trim();
  const textMatches = () => normalized(box.textContent) === normalized(text || '');
  const startedAt = Date.now();
  async function waitFor(check, message, limitMs = timeoutMs) {
    while (true) {
      if (!box.isConnected || !scope.isConnected) throw new Error('投稿欄が閉じられました');
      if (box.getAttribute(boxMarker) !== submissionToken) {
        throw new Error('投稿欄が別の投稿に使われたため、投稿を中止しました');
      }
      const error = scope.querySelector('[role="alert"]');
      if (error?.textContent?.trim()) throw new Error(error.textContent.trim());
      if (check()) return;
      if (Date.now() >= startedAt + limitMs) throw new Error(typeof message === 'function' ? message() : message);
      await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
  }
  if (stage === 'prepare-file' && text) {
    const transfer = new DataTransfer();
    transfer.setData('text/plain', text);
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true }));
    await waitFor(textMatches, '投稿本文の反映を確認できませんでした');
  }
  function findFileInput() {
    return scope.querySelector('input[data-testid="fileInput"],input[type="file"][accept*="image"],input[type="file"][accept*="video"]');
  }
  if (stage === 'prepare-file' && hasVideo && !videoDataUrl) {
    const input = findFileInput();
    if (!input) throw new Error('ファイル入力欄が見つかりません');
    // 画像の投稿で上書きした files が残っていると、X は新しい動画ではなく前の画像を読む
    delete input.files;
    // 前と同じファイルを選び直したときは change が起きないので、選択を空に戻しておく
    input.value = '';
    input.setAttribute(inputMarker, submissionToken);
    return 'ok';
  }
  const attachments = hasVideo
    ? [{ dataUrl: videoDataUrl, type: 'video/mp4', name: 'video.mp4' }]
    : images;
  if (stage === 'prepare-file' && attachments.length) {
    const transfer = new DataTransfer();
    attachments.forEach(attachment => {
      const binary = atob(attachment.dataUrl.slice(attachment.dataUrl.indexOf(',') + 1));
      const bytes = new Uint8Array(binary.length);
      for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
      transfer.items.add(new File([bytes], attachment.name, { type: attachment.type }));
    });
    const input = findFileInput();
    if (input) {
      Object.defineProperty(input, 'files', { value: transfer.files, configurable: true });
      input.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (!hasVideo) {
      for (const type of ['dragenter', 'dragover', 'drop']) {
        box.dispatchEvent(new DragEvent(type, { bubbles: true, dataTransfer: transfer }));
      }
    } else {
      throw new Error('ファイル入力欄が見つかりません');
    }
  }
  if (stage === 'prepare-file') return 'ok';
  // Only media within this composer counts, never timeline media. X marks previews with
  // test ids in some layouts only, so local upload previews (blob: URLs) count as well.
  // 1本の動画は videoPlayer の中に <video> があるので、いちばん外側の要素だけを1本と数える。
  // tweetPhoto が動画を包むことや、動画の中にサムネイルの img があることもあり、それらは画像に数えない
  function countMedia() {
    const all = selector => Array.from(scope.querySelectorAll(selector));
    const videos = all('[data-testid="attachments"] [data-testid="videoPlayer"], [data-testid="attachments"] video, video[src^="blob:"]');
    const frames = all('[data-testid="attachments"] [data-testid="tweetPhoto"]');
    const videoParts = [...videos, ...frames.filter(frame => videos.some(video => frame.contains(video)))];
    const isPhoto = element => !videoParts.some(part => part.contains(element));
    // 画像枠の中のプレビューは枠と同じ1枚。枠の外にあるプレビューは、別の画像として足す
    const isFramed = image => frames.some(frame => frame.contains(image));
    return {
      photos: frames.filter(isPhoto).length
        + all('img[src^="blob:"]').filter(image => isPhoto(image) && !isFramed(image)).length,
      videos: videos.filter(video => !videos.some(other => other !== video && other.contains(video))).length,
    };
  }
  // The toolbar's character counter is also a permanent progressbar.
  // Only attachment progress blocks delivery; the post button gates other work.
  function isBusy() {
    return Boolean(scope.querySelector('[data-testid="attachments"] [role="progressbar"], [data-testid="attachments"] [aria-busy="true"]'));
  }
  function buttonState() {
    const button = scope.querySelector(buttonSelector);
    if (!button) return 'missing';
    return button.disabled || button.getAttribute('aria-disabled') === 'true' ? 'disabled' : 'enabled';
  }
  const expected = { photos: media === 'images' ? imageCount : 0, videos: hasVideo ? 1 : 0 };
  function mediaMatches() {
    const { photos, videos } = countMedia();
    return photos === expected.photos && videos === expected.videos;
  }
  function isReady() {
    return mediaMatches() && !isBusy() && buttonState() === 'enabled';
  }
  const notReady = () => {
    const { photos, videos } = countMedia();
    return `添付の完了または送信可能な状態を確認できませんでした（添付 ${photos + videos}/${expected.photos + expected.videos}・アップロード中 ${isBusy() ? 'あり' : 'なし'}・投稿ボタン ${buttonState()}・画像 ${photos}・動画 ${videos}）。Xの投稿欄を確認してください`;
  };
  if (stage === 'wait-file') {
    // 大きな動画のアップロードは長く待つが、プレビューも出ないときはそこまで待たない
    await waitFor(mediaMatches, notReady);
    await waitFor(isReady, notReady, uploadTimeoutMs);
    return 'ready';
  }
  // 'submit-file' は待ち終わった後なので、送信できる状態かを1回だけ確かめる
  await waitFor(() => !mediaMatches() || isReady(), notReady, 0);
  // 添付を待つ間に添付や本文が変えられていたら、依頼と違う内容を投稿しない
  if (!mediaMatches()) {
    clearMarkers();
    throw new Error('投稿欄の添付内容が変わったため、投稿を中止しました');
  }
  if (!textMatches()) throw new Error('投稿欄の本文が変わったため、投稿を中止しました');
  clearMarkers();
  box.setAttribute('data-sd-compose-submit', 'pending');
  scope.querySelector(buttonSelector).click();
  return 'ok';
}

function createSubmissionScript(input) {
  return `(${submitXComposer.toString()})(${JSON.stringify(input)})`;
}


export { createSubmissionScript };
