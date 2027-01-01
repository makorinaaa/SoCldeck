// Converts the notification responses X's web client fetches into items for SocialDeck's
// notification center. X has served two formats: a GraphQL timeline and the older
// "adaptive" REST response. Both are read defensively; unknown shapes yield null so the
// caller can fall back to reading the page.

const { graphqlOperation, parseXDataUrl } = require('./x-graphql-operation');
const { asArray, collectItems, hasPromotedMetadata, isPromotedEntry, readSafely, safeText, sortIndexOf } = require('./x-timeline-entry');

const NOTIFICATION_REST_PATH = /^\/i\/api\/2\/notifications\/(?:all|mentions|verified)\.json$/;

function isNotificationOperation(name) {
  return /^Notifications[A-Za-z]*$/.test(name || '');
}

function notificationOperation(url) {
  if (NOTIFICATION_REST_PATH.test(parseXDataUrl(url)?.pathname || '')) return 'NotificationsRest';
  const name = graphqlOperation(url);
  return isNotificationOperation(name) ? name : null;
}

function reasonFromIcon(icon = '', text = '') {
  const value = safeText(icon).toLowerCase();
  if (value.includes('heart') || value.includes('like')) return 'like';
  if (value.includes('retweet') || value.includes('repost')) return 'repost';
  if (value.includes('person') || value.includes('follow')) return 'follow';
  if (value.includes('reply')) return 'reply';
  if (value.includes('quote')) return 'quote';
  if (/liked|いいね/i.test(text)) return 'like';
  if (/reposted|retweeted|リポスト|リツイート/i.test(text)) return 'repost';
  if (/followed|フォロー/i.test(text)) return 'follow';
  return null;
}

const EARLIEST_TIME = Date.UTC(2006, 0, 1);
const DAY_MS = 24 * 60 * 60 * 1000;

// X has sent notification times as milliseconds (a number or a string of digits) and as
// date strings; times outside X's lifetime are not times.
function toIso(value, now = Date.now()) {
  const text = safeText(value).trim();
  if (!text) return '';
  const time = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  return Number.isFinite(time) && time >= EARLIEST_TIME && time <= now + DAY_MS
    ? new Date(time).toISOString() : '';
}

// An entry's sort index is its time when it holds milliseconds.
function sortIndexTime(sortIndex, now = Date.now()) {
  const text = safeText(sortIndex);
  return /^\d{13}$/.test(text) ? toIso(text, now) : '';
}

function statusUrl(handle, id) {
  return id ? `https://x.com/${encodeURIComponent(handle || 'i')}/status/${encodeURIComponent(id)}` : '';
}

function profileUrl(handle) {
  return handle ? `https://x.com/${encodeURIComponent(handle)}` : '';
}

function textOf(segments = []) {
  return segments.map(segment => segment.text || '').join('').trim();
}

// A notification about a post (a mention, a reply or a quote) arrives as the post itself.
function postNotification(post, { id = '', sortIndex = '' } = {}) {
  if (!post?.id) return null;
  const reason = post.replyTo ? 'reply' : post.quoted ? 'quote' : 'mention';
  return {
    id: id || `post-${post.id}`,
    reason,
    text: textOf(post.segments),
    postText: textOf(post.segments),
    targetId: post.id,
    targetUrl: post.url,
    targetAuthorId: post.author?.id || '',
    targetAuthorHandle: post.author?.handle || '',
    profileUrl: profileUrl(post.author?.handle),
    actorName: post.author?.name || post.author?.handle || '',
    actorHandle: post.author?.handle || '',
    avatar: post.author?.avatar || '',
    indexedAt: post.createdAt || '',
    sortIndex,
    // Native notification Columns draw the post itself, with its actions.
    post,
  };
}

function createGraphqlReader({ normalizeTweet, normalizeUser, unwrapTweet }) {
  function collectInstructions(value, found = [], depth = 0) {
    if (!value || typeof value !== 'object' || depth > 12) return found;
    if (Array.isArray(value.instructions)) found.push(...value.instructions);
    Object.values(value).forEach(child => {
      if (child && typeof child === 'object') collectInstructions(child, found, depth + 1);
    });
    return found;
  }

  function aggregate(item, sortIndex, operation) {
    const template = item.template || {};
    const text = String(item.rich_message?.text || item.message?.text || '');
    const targets = asArray(template.target_objects || template.targetObjects)
      .map(target => unwrapTweet(target?.tweet_results?.result || target?.tweet?.tweet_results?.result))
      .filter(Boolean);
    const target = targets[0] ? normalizeTweet(targets[0], operation) : null;
    const urlId = /\/status\/(\d+)/.exec(safeText(item.notification_url?.url))?.[1] || '';
    const users = asArray(template.from_users || template.fromUsers)
      .map(entry => normalizeUser(entry?.user_results || entry?.user)).filter(Boolean);
    const actor = users[0] || null;
    const targetId = target?.id || safeText(targets[0]?.rest_id) || urlId;
    return {
      id: safeText(item.id) || `${safeText(item.notification_icon) || 'notification'}-${safeText(item.timestamp_ms) || sortIndex}`,
      reason: reasonFromIcon(item.notification_icon, text),
      text: target ? `${text}\n${textOf(target.segments)}`.trim() : text,
      postText: target ? textOf(target.segments) : '',
      targetId,
      targetUrl: targetId ? statusUrl(target?.author?.handle, targetId) : profileUrl(actor?.handle),
      targetAuthorId: target?.author?.id || '',
      targetAuthorHandle: target?.author?.handle || '',
      profileUrl: profileUrl(actor?.handle),
      actorName: actor?.name || actor?.handle || '',
      actorHandle: actor?.handle || '',
      avatar: actor?.avatar || '',
      indexedAt: toIso(item.timestamp_ms ?? item.timestampMs ?? item.timestamp) || sortIndexTime(sortIndex),
      sortIndex,
      target: target || null,
    };
  }

  // 1件のエントリに入っている通知。通知か投稿の項目が1つもなければ null
  function readEntry(entry, operation) {
    const items = collectItems(entry).filter(({ type }) => type === 'TimelineNotification' || type === 'TimelineTweet');
    if (!items.length) return null;
    const sortIndex = sortIndexOf(entry);
    // 広告は返信やメンションではない
    return items.filter(({ promoted }) => !promoted).map(({ itemContent: item, type }) => readSafely(
      () => (type === 'TimelineNotification'
        ? aggregate(item, sortIndex, operation)
        : postNotification(normalizeTweet(item.tweet_results?.result, operation), { sortIndex })),
      { kind: 'notification', operation },
    )).filter(Boolean);
  }

  return function read(json, operation) {
    const instructions = collectInstructions(json?.data);
    if (!instructions.length) return null;
    const notifications = [];
    let recognized = false;
    for (const instruction of instructions) {
      const entries = instruction?.entry ? [instruction.entry] : asArray(instruction?.entries);
      for (const entry of entries) {
        const found = readSafely(() => readEntry(entry, operation), { kind: 'entry', operation });
        if (!found) continue;
        recognized = true;
        notifications.push(...found);
      }
    }
    return recognized ? notifications : null;
  };
}

const textIn = value => (typeof value === 'string' && value.trim() ? value : '');

function readAdaptive(json, operation) {
  const objects = json?.globalObjects;
  if (!objects?.notifications && !objects?.tweets) return null;
  const users = objects.users || {};
  const tweets = objects.tweets || {};
  const user = id => {
    const value = users[id];
    const handle = textIn(value?.screen_name);
    if (!handle) return null;
    return {
      handle,
      name: textIn(value.name) || handle,
      avatar: textIn(value.profile_image_url_https).replace(/_normal(\.\w+)$/, '_bigger$1'),
    };
  };
  const entries = asArray(json.timeline?.instructions)
    .flatMap(instruction => asArray(instruction?.addEntries?.entries));
  function readEntry(entry) {
    const content = entry?.content?.item?.content || {};
    if (isPromotedEntry(entry) || hasPromotedMetadata(content) || hasPromotedMetadata(content.tweet)) return null;
    const sortIndex = sortIndexOf(entry);
    if (content.notification?.id) {
      const value = objects.notifications?.[content.notification.id];
      if (!value) return null;
      const text = safeText(value.message?.text);
      const actions = value.template?.aggregateUserActionsV1 || {};
      const targetId = safeText(actions.targetObjects?.[0]?.tweet?.id);
      const target = targetId ? tweets[targetId] : null;
      const actor = user(actions.fromUsers?.[0]?.user?.id);
      const targetText = safeText(target?.full_text).trim();
      return {
        id: safeText(value.id) || safeText(content.notification.id),
        reason: reasonFromIcon(value.icon?.id, text),
        text: targetText ? `${text}\n${targetText}` : text,
        postText: targetText,
        targetId,
        targetUrl: targetId ? statusUrl(user(target?.user_id_str)?.handle, targetId) : profileUrl(actor?.handle),
        targetAuthorId: safeText(target?.user_id_str),
        targetAuthorHandle: user(target?.user_id_str)?.handle || '',
        profileUrl: profileUrl(actor?.handle),
        actorName: actor?.name || '',
        actorHandle: actor?.handle || '',
        avatar: actor?.avatar || '',
        indexedAt: toIso(value.timestampMs) || sortIndexTime(sortIndex),
        sortIndex,
      };
    }
    if (!content.tweet?.id) return null;
    const tweet = tweets[content.tweet.id];
    const author = user(tweet?.user_id_str);
    if (!tweet || !author) return null;
    const targetId = safeText(content.tweet.id);
    const postText = safeText(tweet.full_text).trim();
    const createdAt = Date.parse(safeText(tweet.created_at));
    return {
      id: `post-${targetId}`,
      reason: tweet.in_reply_to_status_id_str ? 'reply' : tweet.is_quote_status ? 'quote' : 'mention',
      text: postText,
      postText,
      targetId,
      targetUrl: statusUrl(author.handle, targetId),
      targetAuthorId: safeText(tweet.user_id_str),
      targetAuthorHandle: author.handle,
      profileUrl: profileUrl(author.handle),
      actorName: author.name,
      actorHandle: author.handle,
      avatar: author.avatar,
      indexedAt: Number.isFinite(createdAt) ? new Date(createdAt).toISOString() : '',
      sortIndex,
    };
  }
  return entries.map(entry => readSafely(() => readEntry(entry), { kind: 'notification', operation })).filter(Boolean);
}

// X sends the newest notification first. One without a readable time keeps its place
// instead of sinking below every dated one: it sorts with the time of the newer
// notification before it, or the time it was read when it comes first. Its own time
// (indexedAt) stays empty, so no made-up time is shown.
function withSortTimes(notifications, now) {
  let previous = new Date(now).toISOString();
  return notifications.map(item => {
    if (item.indexedAt) previous = item.indexedAt;
    return { ...item, sortAt: item.indexedAt || previous };
  });
}

function createNotificationNormalizer({ now = Date.now, ...helpers }) {
  const readGraphql = createGraphqlReader(helpers);
  return function normalizeNotificationsResponse(json, operation) {
    const notifications = readAdaptive(json, operation) || readGraphql(json, operation);
    if (!notifications) return null;
    return {
      operation: 'Notifications',
      notifications: withSortTimes(notifications, now())
        .sort((a, b) => (Date.parse(b.sortAt) || 0) - (Date.parse(a.sortAt) || 0)),
    };
  };
}

module.exports = {
  createNotificationNormalizer,
  isNotificationOperation,
  notificationOperation,
  reasonFromIcon,
};
