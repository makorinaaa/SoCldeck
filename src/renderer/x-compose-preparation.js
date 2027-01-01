(function (global) {
  async function prepareXComposer({
    observe,
    clearText,
    removeMedia,
    schedule = setTimeout,
    intervalMs = 200,
    maxChecks = 1,
  }) {
    let observation = observe();
    if (!observation.composerFound) {
      return { status: 'blocked', reason: 'composer-missing' };
    }

    if (!observation.textEmpty) clearText();
    if (observation.mediaPresent) removeMedia();

    for (let check = 0; check < maxChecks; check += 1) {
      if (observation.textEmpty && !observation.mediaPresent) {
        return { status: 'ready' };
      }
      if (check < maxChecks - 1) {
        await new Promise(resolve => schedule(resolve, intervalMs));
        observation = observe();
      }
    }

    return { status: 'blocked', reason: 'cleanup-timeout' };
  }

  function observeXComposer(documentLike, inspectXComposer) {
    const { composer, media } = inspectXComposer(documentLike);
    return {
      composerFound: !!composer,
      textEmpty: !composer || !String(composer.textContent || '').trim(),
      mediaPresent: !!media,
    };
  }

  function clearXComposerText(documentLike, windowLike) {
    const composer = documentLike.querySelector('[data-testid="tweetTextarea_0"]');
    if (!composer) return;
    composer.style?.setProperty('display', 'block', 'important');
    let parent = composer.parentElement;
    while (parent) {
      parent.style?.removeProperty('display');
      if (parent.dataset?.testid === 'primaryColumn') break;
      parent = parent.parentElement;
    }
    composer.focus();
    const selection = windowLike.getSelection();
    const range = documentLike.createRange();
    range.selectNodeContents(composer);
    selection.removeAllRanges();
    selection.addRange(range);
    if (typeof documentLike.execCommand === 'function') {
      documentLike.execCommand('delete', false, null);
    }
    composer.dispatchEvent(new InputEvent('input', {
      bubbles: true,
      inputType: 'deleteContentBackward',
    }));
  }

  function removeXComposerMedia(documentLike) {
    const selector = [
      'button[aria-label*="Remove media"]',
      'button[aria-label*="メディアを削除"]',
    ].join(',');
    Array.from(documentLike.querySelectorAll(selector)).forEach(button => button.click());
  }

  // submissionToken を渡すと、空にした投稿欄に目印を付ける。この後の段階（x-composer-submit.mjs）は
  // 目印の付いた投稿欄だけを使うので、動画のトリムなどを待つ間に開かれた別の投稿欄には送らない
  function createPreparationScript({ intervalMs = 200, maxChecks = 10, submissionToken = null } = {}) {
    if (submissionToken !== null && !/^[A-Za-z0-9-]{16,64}$/.test(submissionToken)) {
      throw new Error('投稿の識別子が正しくありません');
    }
    return `(async function() {
      const result = await (${prepareXComposer.toString()})({
        observe: function() { return (${observeXComposer.toString()})(document, ${global.SocialDeckXComposerDom.inspectXComposer.toString()}); },
        clearText: function() { return (${clearXComposerText.toString()})(document, window); },
        removeMedia: function() { return (${removeXComposerMedia.toString()})(document); },
        schedule: setTimeout,
        intervalMs: ${JSON.stringify(intervalMs)},
        maxChecks: ${JSON.stringify(maxChecks)}
      });
      if (result.status === 'ready') {
        const submissionToken = ${JSON.stringify(submissionToken)};
        const composer = document.querySelector('[data-testid="tweetTextarea_0"]');
        composer?.removeAttribute('data-sd-compose-submit');
        if (submissionToken) {
          if (!composer) return { status: 'blocked', reason: 'composer-missing' };
          // 前の投稿が残した目印はすべて外す
          for (const marker of ['data-sd-compose-token', 'data-sd-file-input-token']) {
            document.querySelectorAll('[' + marker + ']').forEach(element => element.removeAttribute(marker));
          }
          composer.setAttribute('data-sd-compose-token', submissionToken);
        }
      }
      return result;
    })()`;
  }

  global.SocialDeckXComposePreparation = {
    prepareXComposer,
    observeXComposer,
    createPreparationScript,
  };
})(window);
