// X の応答（タイムライン・投稿の詳細・通知）のエントリを読む共通の部品。
// これまでの形式は entryId・itemType、新しい形式は entry_id・__typename のように名前が違う。

const asArray = value => (Array.isArray(value) ? value : []);
const instructionType = instruction => instruction?.type || instruction?.__typename;

// 例外を投げない文字列化。String() は、文字列にできないオブジェクトで例外になる。
// 文字列と数値のほかは、値がないものとして扱う
function safeText(value) {
  if (typeof value === 'string') return value;
  return typeof value === 'bigint' || Number.isFinite(value) ? String(value) : '';
}

const entryIdOf = entry => safeText(entry?.entryId) || safeText(entry?.entry_id);
const sortIndexOf = entry => safeText(entry?.sortIndex) || safeText(entry?.sort_index);
const hasPromotedMetadata = value => Boolean(value?.promotedMetadata || value?.promoted_metadata);

// 広告の ID は promoted-tweet-…。モジュールの中では home-conversation-…-promoted-tweet-… のように途中に入る
const isPromotedEntry = entry => /(?:^|-)promoted(?:-|tweet)/i.test(entryIdOf(entry));

function describeItem(holder, { promoted = false } = {}) {
  const itemContent = holder?.itemContent || holder?.item_content;
  return {
    itemContent,
    type: itemContent?.itemType || itemContent?.__typename,
    promoted: promoted || hasPromotedMetadata(holder) || hasPromotedMetadata(itemContent),
  };
}

// エントリに入っている項目。1つだけのエントリも、複数をまとめたモジュールも同じ形で返す。
// 広告の印はモジュール全体や、項目を包む側に付くこともあるので、中の項目へ引き継ぐ
function collectItems(entry) {
  const content = entry?.content;
  const promoted = isPromotedEntry(entry) || hasPromotedMetadata(content);
  const single = describeItem(content, { promoted });
  const items = single.itemContent ? [single] : asArray(content?.items).map(item => describeItem(item?.item, {
    promoted: promoted || isPromotedEntry(item) || isPromotedEntry(item?.item) || hasPromotedMetadata(item),
  }));
  return items.filter(item => item.itemContent && typeof item.itemContent === 'object');
}

// 記録してよいのは英字だけの名前。投稿の内容やアカウントの情報が混ざらないようにする
const logName = value => (typeof value === 'string' && /^[A-Za-z]{1,60}$/.test(value) ? value : 'unknown');

// 形の壊れた1件のために応答全体を失わないよう、その1件だけを飛ばす（null にする）。
// 記録するのは、何を読んでいたか（kind）・操作名・例外の名前だけで、中身は記録しない
function readSafely(read, { kind, operation } = {}) {
  try {
    return read();
  } catch (error) {
    console.warn(`[XTimeline] Skipped a malformed item: kind=${logName(kind)} operation=${logName(operation)} error=${logName(error?.name)}`);
    return null;
  }
}

module.exports = {
  asArray, collectItems, entryIdOf, hasPromotedMetadata, instructionType, isPromotedEntry, readSafely, safeText, sortIndexOf,
};
