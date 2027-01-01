// Converts X web client GraphQL timeline responses into the small post shape the
// renderer draws. Only fields needed for display leave the main process.

// CreateTweet is read so the account's own new post appears at once: X's client marks it
// as seen and leaves it out of later timeline responses.
// TweetDetail is fetched when a status page opens; it feeds the post detail view.
// ListLatestTweetsTimeline is a list page's timeline; native list Columns read it.
const { canonicalOperation, graphqlOperation } = require('./x-graphql-operation');
const { asArray, collectItems, entryIdOf, instructionType, readSafely, safeText, sortIndexOf } = require('./x-timeline-entry');
const { createNotificationNormalizer, isNotificationOperation, notificationOperation } = require('./x-notification-normalizer');

const TIMELINE_OPERATIONS = new Set(['HomeTimeline', 'HomeLatestTimeline', 'ListLatestTweetsTimeline', 'CreateTweet', 'TweetDetail']);
const MAX_SEGMENTS = 400;

function timelineOperation(url) {
  const notifications = notificationOperation(url);
  if (notifications) return notifications;
  const name = graphqlOperation(url);
  // X can serve the home tabs (and the Following sort orders) through other Home*Timeline
  // operations; the renderer decides which tab a response belongs to from the page itself.
  return TIMELINE_OPERATIONS.has(name) || /^Home[A-Za-z]*Timeline$/.test(name || '') ? name : null;
}

function safeHttpsUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? url.toString() : '';
  } catch {
    return '';
  }
}

// 一覧のうち、形の正しい項目だけを使う（X の応答には null などが混ざることがある）
const objectsIn = list => asArray(list).filter(item => item && typeof item === 'object');
const textOr = (value, fallback = '') => (typeof value === 'string' && value ? value : fallback);
// 空白だけの名前も、ないものとして扱う
const nameOr = (value, fallback = '') => (typeof value === 'string' && value.trim() ? value : fallback);
// 単独のサロゲートを含む文字列は encodeURIComponent が例外を投げるので、URL には使えない
const isWellFormedString = value => typeof value === 'string' && value.isWellFormed();
const numberOf = value => Number(safeText(value)) || 0;

function unescapeHtml(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function unwrapTweet(result) {
  if (!result) return null;
  if (result.__typename === 'TweetWithVisibilityResults') return result.tweet || null;
  if (result.__typename && result.__typename !== 'Tweet') return null;
  // 新しい形式では本文が legacy ではなく details に入る
  return result.legacy || result.details?.full_text != null ? result : null;
}

// 画面は名前などを文字列として扱うので、文字列でない値はここで除く
function normalizeUser(userResult) {
  const user = userResult?.result || userResult;
  if (!user) return null;
  const legacy = user.legacy || {};
  const core = user.core || {};
  const handle = [core.screen_name, legacy.screen_name].find(value => nameOr(value) && isWellFormedString(value));
  if (!handle) return null;
  const avatar = safeHttpsUrl(textOr(user.avatar?.image_url, textOr(legacy.profile_image_url_https)))
    .replace(/_normal(\.\w+)$/, '_bigger$1');
  return {
    id: safeText(user.rest_id),
    handle,
    name: nameOr(core.name, nameOr(legacy.name, handle)),
    avatar,
    verified: Boolean(user.is_blue_verified || user.verification?.is_blue_verified || legacy.verified),
    // Newer responses carry this under privacy; older ones under legacy.
    protected: Boolean(user.privacy?.protected ?? legacy.protected),
  };
}

// 新しい形式でメディアがどこに、どの名前で入るかはまだ実データで確認できていない。
// X のほかの応答で使われている名前（media_info など）も読み、プレビューが欠けないようにする。
function mediaInfo(media) {
  return media.media_info || media.media_results?.result?.media_info || {};
}

function mediaThumb(media) {
  const info = mediaInfo(media);
  return [
    media.media_url_https,
    media.mediaUrlHttps,
    info.original_img_url,
    info.preview_image?.original_img_url,
  ].map(safeHttpsUrl).find(Boolean) || '';
}

function videoVariants(media) {
  const variants = media.video_info?.variants || media.videoInfo?.variants || mediaInfo(media).variants;
  return Array.isArray(variants) ? variants : [];
}

function mediaType(media) {
  const type = textOr(media.type, textOr(mediaInfo(media).__typename));
  if (/gif/i.test(type)) return 'gif';
  if (/video/i.test(type)) return 'video';
  // 種類が書かれていなくても、動画のファイルがあれば動画として扱う
  return !type && videoVariants(media).length ? 'video' : 'photo';
}

function pickVideoUrl(media) {
  const bitrate = variant => numberOf(variant.bitrate ?? variant.bit_rate);
  const variants = videoVariants(media)
    .filter(variant => (variant?.content_type || variant?.contentType) === 'video/mp4' && safeHttpsUrl(variant.url));
  variants.sort((a, b) => bitrate(b) - bitrate(a));
  // Prefer a mid bitrate: the highest one is often far larger than a column needs.
  const chosen = variants.find(variant => bitrate(variant) <= 2_200_000) || variants[0];
  return chosen ? safeHttpsUrl(chosen.url) : '';
}

// メディアの一覧が入りうる場所。entities.media は動画も photo と書くことがあるので後に見る
function mediaLists(tweet) {
  const legacy = tweet.legacy || {};
  const details = tweet.details || {};
  return [
    legacy.extended_entities?.media,
    tweet.extended_entities?.media,
    tweet.media_entities,
    details.extended_entities?.media,
    details.media_entities,
    legacy.entities?.media,
    tweet.entities?.media,
    details.entities?.media,
  ].map(objectsIn);
}

function sizedImageUrl(source, name) {
  const url = new URL(source);
  url.searchParams.set('name', name);
  return url.toString();
}

// 表示するメディア。場所によっては本文中のリンクだけで画像の URL がないので、表示できるものがある一覧を使う
function displayedMedia(lists) {
  return (lists.find(items => items.some(mediaThumb)) || []).slice(0, 4).filter(mediaThumb);
}

// 画面に出せるメディアか。再生できるファイルのない動画は、画面が何も描かない
const isShowable = media => mediaType(media) === 'photo' || Boolean(pickVideoUrl(media));

// 本文から取り除くリンク（drop）と、本文に残して開けるようにするリンク（keep）。
// 1つのリンクを複数のメディアが共有することがあり、表示できないものが1つでもあれば残す
function splitMediaLinks(displayed, lists) {
  const unshown = new Set(mediaLinks(displayed.filter(media => !isShowable(media)), lists));
  const drop = mediaLinks(displayed.filter(isShowable), lists).filter(url => !unshown.has(url));
  const keep = lists.flat().filter(media => textOr(media.url) && !drop.includes(media.url));
  return { drop, keep };
}

// メディアのリンク。リンクだけが別の一覧にあることもあるので、同じメディア（ID が同じもの）のリンクも集める
function mediaLinks(displayed, lists) {
  const idOf = media => media.id_str || media.media_key || null;
  const ids = new Set(displayed.map(idOf).filter(Boolean));
  const same = lists.flat().filter(media => ids.has(idOf(media)));
  return [...new Set([...displayed, ...same].map(media => textOr(media.url)).filter(Boolean))];
}

function normalizeMedia(displayed) {
  return displayed.map(media => {
    const thumb = mediaThumb(media);
    const type = mediaType(media);
    return {
      type,
      thumb: type === 'photo' ? sizedImageUrl(thumb, 'small') : thumb,
      url: type === 'photo' ? sizedImageUrl(thumb, 'large') : thumb,
      videoUrl: type === 'photo' ? '' : pickVideoUrl(media),
      alt: [media.ext_alt_text, media.extAltText, media.alt_text, mediaInfo(media).alt_text].map(safeText).find(Boolean) || '',
    };
  });
}

// Splits the text into display segments. Entities are located by their literal text
// rather than by index, which keeps working when HTML escaping shifts offsets.
function buildSegments(rawText, entities, { mediaUrls = [], keptMedia = [] } = {}) {
  const text = String(rawText || '');
  const lowered = text.toLowerCase();
  const found = [];
  const add = (needle, entity) => {
    if (!needle) return;
    let from = 0;
    while (from <= text.length) {
      const index = lowered.indexOf(needle.toLowerCase(), from);
      if (index < 0) return;
      const end = index + needle.length;
      if (!found.some(item => index < item.end && end > item.start)) {
        found.push({ start: index, end, ...entity });
        return;
      }
      from = end;
    }
  };
  // 新しい形式では、メディアのリンクが通常のリンクの一覧にも入ることがあるので、先に取り除く
  mediaUrls.forEach(url => add(url, { type: 'drop' }));
  [...objectsIn(entities?.urls), ...keptMedia].forEach(entity => {
    const url = textOr(entity.url);
    const expanded = textOr(entity.expanded_url, url);
    const href = safeHttpsUrl(expanded);
    add(url, href
      ? { type: 'link', url: href, text: textOr(entity.display_url, expanded) }
      : { type: 'text', text: url });
  });
  // URL にできない名前やタグはリンクにせず、本文の文字のまま残す
  objectsIn(entities?.user_mentions).forEach(mention => {
    const handle = textOr(mention.screen_name);
    if (handle && isWellFormedString(handle)) add(`@${handle}`, { type: 'mention', handle });
  });
  objectsIn(entities?.hashtags).forEach(hashtag => {
    const tag = textOr(hashtag.text);
    if (tag && isWellFormedString(tag)) add(`#${tag}`, { type: 'hashtag', tag });
  });
  found.sort((a, b) => a.start - b.start);

  const segments = [];
  const pushText = value => {
    const plain = unescapeHtml(value);
    if (!plain) return;
    const last = segments[segments.length - 1];
    if (last?.type === 'text') last.text += plain;
    else segments.push({ type: 'text', text: plain });
  };
  let cursor = 0;
  for (const item of found) {
    pushText(text.slice(cursor, item.start));
    const literal = unescapeHtml(text.slice(item.start, item.end));
    if (item.type === 'link') segments.push({ type: 'link', url: item.url, text: item.text });
    else if (item.type === 'mention') segments.push({ type: 'mention', handle: item.handle, text: literal });
    else if (item.type === 'hashtag') segments.push({ type: 'hashtag', tag: item.tag, text: literal });
    else if (item.type === 'text') pushText(item.text);
    cursor = item.end;
  }
  pushText(text.slice(cursor));
  const last = segments[segments.length - 1];
  if (last?.type === 'text') {
    last.text = last.text.replace(/\s+$/, '');
    if (!last.text) segments.pop();
  }
  return segments.slice(0, MAX_SEGMENTS);
}

function toIsoDate(value) {
  const time = Date.parse(safeText(value));
  return Number.isFinite(time) ? new Date(time).toISOString() : '';
}

// 新しい形式の created_at_ms（ミリ秒）。日付にできない値は使わない
function createdAtOf(details, legacy) {
  const ms = numberOf(details.created_at_ms);
  return ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : toIsoDate(legacy.created_at);
}

// 本文中のリンク・メンション・ハッシュタグ。新しい形式では別々の一覧に分かれている。
// 新しい側が空なら、これまでの形式の一覧を残す。
function mergedEntities(tweet, legacy, details) {
  const pick = (next, previous) => (objectsIn(next).length ? next : previous);
  const entities = { ...legacy.entities };
  entities.urls = pick(tweet.url_entities, entities.urls);
  entities.user_mentions = pick(tweet.mention_entities, entities.user_mentions);
  entities.hashtags = pick(details.hashtag_entities, entities.hashtags);
  return entities;
}

function normalizeTweetBody(tweet) {
  const legacy = tweet.legacy || {};
  const details = tweet.details || {};
  const author = normalizeUser(tweet.core?.user_results);
  const id = safeText(tweet.rest_id);
  if (!author || !id || !isWellFormedString(id)) return null;
  const lists = mediaLists(tweet);
  const displayed = displayedMedia(lists);
  const media = normalizeMedia(displayed);
  const { drop: mediaUrls, keep: keptMedia } = splitMediaLinks(displayed, lists);
  const replyTo = nameOr(details.in_reply_to_screen_name, nameOr(legacy.in_reply_to_screen_name));
  const replyToId = safeText(details.in_reply_to_user_id_str) || safeText(legacy.in_reply_to_user_id_str);
  const note = tweet.note_tweet?.note_tweet_results?.result;
  const segments = note?.text
    ? buildSegments(note.text, note.entity_set, { mediaUrls, keptMedia })
    : buildSegments(details.full_text ?? legacy.full_text, mergedEntities(tweet, legacy, details), { mediaUrls, keptMedia });
  return {
    id,
    url: `https://x.com/${encodeURIComponent(author.handle)}/status/${encodeURIComponent(id)}`,
    createdAt: createdAtOf(details, legacy),
    author,
    segments,
    media,
    replyTo: replyTo || null,
    replyToId: replyToId || null,
  };
}

// 1件の形が壊れていても例外にせず、その1件だけを null にする
function normalizeTweet(result, operation) {
  return readSafely(() => readTweet(result, operation), { kind: 'tweet', operation });
}

function readTweet(result, operation) {
  const tweet = unwrapTweet(result);
  if (!tweet) return null;
  const retweeted = unwrapTweet(tweet.legacy?.retweeted_status_result?.result
    || tweet.legacy?.retweeted_status_results?.result
    || tweet.retweeted_status_result?.result
    || tweet.retweeted_status_results?.result);
  if (retweeted) {
    const inner = normalizeTweet(retweeted, operation);
    const by = normalizeUser(tweet.core?.user_results);
    if (!inner || !by) return null;
    return { ...inner, repostedBy: { handle: by.handle, name: by.name } };
  }

  const body = normalizeTweetBody(tweet);
  if (!body) return null;
  // 新しい形式では、件数は counts、自分がいいね・リポスト済みかは perspective に分かれている
  const stats = { ...tweet.legacy, ...tweet.counts, ...tweet.perspective };
  const quotedTweet = unwrapTweet(tweet.quoted_status_result?.result || tweet.quoted_status_results?.result);
  const quoted = quotedTweet ? readSafely(() => normalizeTweetBody(quotedTweet), { kind: 'quote', operation }) : null;
  return {
    ...body,
    counts: {
      reply: numberOf(stats.reply_count),
      repost: numberOf(stats.retweet_count),
      like: numberOf(stats.favorite_count),
      quote: numberOf(stats.quote_count),
      view: numberOf(tweet.views?.count),
    },
    viewer: {
      liked: Boolean(stats.favorited),
      reposted: Boolean(stats.retweeted),
    },
    repostedBy: null,
    quoted,
  };
}

// 広告を除いた投稿
function tweetsIn(entry, operation) {
  return collectItems(entry)
    .filter(({ type, promoted }) => !promoted && type === 'TimelineTweet')
    .map(({ itemContent }) => normalizeTweet(itemContent.tweet_results?.result, operation))
    .filter(Boolean);
}

// 1件のエントリから、カーソルか投稿を読む
function readTimelineEntry(entry, operation) {
  const cursorType = entry?.content?.cursorType || entry?.content?.cursor_type;
  if (cursorType === 'Top' || cursorType === 'Bottom') {
    return { cursor: [cursorType.toLowerCase(), safeText(entry.content.value)], posts: [] };
  }
  const sortIndex = sortIndexOf(entry);
  return { cursor: null, posts: tweetsIn(entry, operation).map(post => ({ ...post, sortIndex })) };
}

function normalizeTimelineResponse(json, operationName = 'HomeTimeline') {
  const operation = canonicalOperation(operationName);
  const instructions = json?.data?.home?.home_timeline_urt?.instructions
    || json?.data?.list?.tweets_timeline?.timeline?.instructions;
  if (!Array.isArray(instructions)) return null;
  const posts = [];
  const cursors = {};
  const seen = new Set();
  for (const instruction of instructions) {
    const type = instructionType(instruction);
    const entries = type === 'TimelineAddEntries'
      ? asArray(instruction.entries)
      : type === 'TimelineReplaceEntry' && instruction.entry ? [instruction.entry] : [];
    for (const entry of entries) {
      const read = readSafely(() => readTimelineEntry(entry, operation), { kind: 'entry', operation });
      if (!read) continue;
      if (read.cursor) cursors[read.cursor[0]] = read.cursor[1];
      for (const post of read.posts) {
        if (seen.has(post.id)) continue;
        seen.add(post.id);
        posts.push(post);
      }
    }
  }
  return {
    operation,
    timeline: { HomeLatestTimeline: 'following', HomeTimeline: 'for-you', ListLatestTweetsTimeline: 'list' }[operation] || null,
    posts,
    cursors,
  };
}

function normalizeCreateTweetResponse(json) {
  const post = normalizeTweet(json?.data?.create_tweet?.tweet_results?.result, 'CreateTweet');
  if (!post) return null;
  return { operation: 'CreateTweet', timeline: null, posts: [post], cursors: {} };
}

function focalIdFromUrl(url) {
  try {
    const variables = JSON.parse(new URL(url).searchParams.get('variables') || '{}');
    const focalId = safeText(variables.focalTweetId) || safeText(variables.focal_tweet_id);
    return /^\d+$/.test(focalId) ? focalId : '';
  } catch {
    return '';
  }
}

// Shapes a status page conversation as ancestors, the focal post and reply chains.
function normalizeTweetDetailResponse(json, url = '') {
  const instructions = json?.data?.threaded_conversation_with_injections_v2?.instructions;
  if (!Array.isArray(instructions)) return null;
  const focalId = focalIdFromUrl(url);
  const thread = [];
  const replies = [];
  for (const instruction of instructions) {
    if (instructionType(instruction) !== 'TimelineAddEntries') continue;
    for (const entry of asArray(instruction.entries)) {
      const read = readSafely(() => ({
        items: tweetsIn(entry, 'TweetDetail'),
        isReply: /^conversationthread-/.test(entryIdOf(entry)),
      }), { kind: 'entry', operation: 'TweetDetail' });
      if (!read?.items.length) continue;
      if (read.isReply) {
        const [first, ...rest] = read.items;
        replies.push({ post: first, replies: rest });
      } else {
        thread.push(...read.items);
      }
    }
  }
  // The renderer picks the focal post by the id it opened: a status page can also list
  // unrelated posts (for example "discover more") after the conversation.
  if (focalId && !thread.some(post => post.id === focalId)) return null;
  if (!thread.length) return null;
  return { operation: 'TweetDetail', focalId, thread, replies };
}

let normalizeNotificationsResponse = null;

function normalizeCapturedResponse(json, operationName, url = '') {
  const operation = canonicalOperation(operationName);
  if (isNotificationOperation(operation)) {
    normalizeNotificationsResponse ||= createNotificationNormalizer({ normalizeTweet, normalizeUser, unwrapTweet });
    return normalizeNotificationsResponse(json, operation);
  }
  if (operation === 'CreateTweet') return normalizeCreateTweetResponse(json);
  if (operation === 'TweetDetail') return normalizeTweetDetailResponse(json, url);
  return normalizeTimelineResponse(json, operation);
}

module.exports = {
  buildSegments,
  normalizeCapturedResponse,
  normalizeCreateTweetResponse,
  normalizeTimelineResponse,
  normalizeTweet,
  normalizeTweetDetailResponse,
  normalizeUser,
  timelineOperation,
  unwrapTweet,
};
