const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixtures/x-home-timeline.json');
const {
  buildSegments,
  normalizeTimelineResponse,
  normalizeTweetDetailResponse,
  normalizeUser,
  timelineOperation,
} = require('../src/main/x-timeline-normalizer');

test('recognizes only the captured GraphQL operations on X hosts', () => {
  assert.equal(timelineOperation('https://x.com/i/api/graphql/abc123/HomeTimeline?variables=%7B%7D'), 'HomeTimeline');
  assert.equal(timelineOperation('https://x.com/i/api/graphql/abc123/HomeLatestTimeline'), 'HomeLatestTimeline');
  assert.equal(timelineOperation('https://x.com/i/api/graphql/abc123/ListLatestTweetsTimeline'), 'ListLatestTweetsTimeline');
  assert.equal(timelineOperation('https://x.com/i/api/graphql/abc123/UserTweets'), null);
  assert.equal(timelineOperation('https://evil.example/i/api/graphql/abc123/HomeTimeline'), null);
  assert.equal(timelineOperation('not a url'), null);
});

test('normalizes tweets, reposts and conversation modules while dropping ads', () => {
  const timeline = normalizeTimelineResponse(fixture, 'HomeLatestTimeline');
  assert.equal(timeline.timeline, 'following');
  assert.deepEqual(timeline.cursors, { top: 'TOPCURSOR', bottom: 'BOTTOMCURSOR' });
  assert.deepEqual(timeline.posts.map(post => post.id), [
    '1800000000000000003',
    '1700000000000000001',
    '1800000000000000001',
  ]);

  const [first, repost, conversation] = timeline.posts;
  assert.deepEqual(first.author, {
    id: '11',
    handle: 'alice',
    name: 'Alice',
    avatar: 'https://pbs.twimg.com/profile_images/1/alice_bigger.jpg',
    verified: true,
    protected: false,
  });
  assert.equal(first.url, 'https://x.com/alice/status/1800000000000000003');
  assert.equal(first.createdAt, '2026-10-05T03:00:00.000Z');
  assert.deepEqual(first.counts, { reply: 3, repost: 5, like: 42, quote: 1, view: 12345 });
  assert.deepEqual(first.viewer, { liked: true, reposted: false });
  assert.equal(first.sortIndex, '1900000000000000003');
  assert.deepEqual(first.media.map(item => [item.type, item.url, item.alt]), [
    ['photo', 'https://pbs.twimg.com/media/AAA.jpg?name=large', 'a cat'],
    ['photo', 'https://pbs.twimg.com/media/BBB.jpg?name=large', ''],
  ]);

  assert.deepEqual(repost.repostedBy, { handle: 'carol', name: 'Carol' });
  assert.equal(repost.author.handle, 'dave');
  assert.equal(repost.counts.like, 100);
  assert.equal(repost.viewer.reposted, true);
  assert.equal(repost.sortIndex, '1900000000000000002');
  assert.equal(repost.media[0].type, 'video');
  assert.equal(repost.media[0].videoUrl, 'https://video.twimg.com/ext_tw_video/1/pu/vid/1280x720/mid.mp4');

  assert.equal(conversation.replyTo, 'erin');
  assert.deepEqual(conversation.segments, [
    { type: 'text', text: 'A long post that goes beyond the limit ' },
    { type: 'link', url: 'https://example.org/long', text: 'example.org/long' },
  ]);
  assert.equal(conversation.quoted.author.handle, 'frank');
  assert.deepEqual(conversation.quoted.segments, [{ type: 'text', text: 'quoted <b>text</b>' }]);
});

test('builds text segments by locating entities and removes media links', () => {
  const [first] = normalizeTimelineResponse(fixture).posts;
  assert.deepEqual(first.segments, [
    { type: 'text', text: 'Tom & Jerry with ' },
    { type: 'mention', handle: 'bob', text: '@bob' },
    { type: 'text', text: ' ' },
    { type: 'hashtag', tag: 'anime', text: '#anime' },
    { type: 'text', text: ' ' },
    { type: 'link', url: 'https://example.com/article', text: 'example.com/article' },
  ]);
});

test('keeps unsafe link targets as plain text', () => {
  assert.deepEqual(buildSegments('see https://t.co/x', {
    urls: [{ url: 'https://t.co/x', expanded_url: 'javascript:alert(1)', display_url: 'bad' }],
  }), [{ type: 'text', text: 'see https://t.co/x' }]);
});

test('returns null for responses that are not Home timelines', () => {
  assert.equal(normalizeTimelineResponse({ data: {} }), null);
  assert.equal(normalizeTimelineResponse(null), null);
});

test('normalizes the CreateTweet response so the new post can be shown at once', () => {
  const { normalizeCapturedResponse } = require('../src/main/x-timeline-normalizer');
  const tweet = fixture.data.home.home_timeline_urt.instructions[0].entries[0]
    .content.itemContent.tweet_results.result;
  assert.equal(timelineOperation('https://x.com/i/api/graphql/q/CreateTweet'), 'CreateTweet');
  const created = normalizeCapturedResponse({ data: { create_tweet: { tweet_results: { result: tweet } } } }, 'CreateTweet');
  assert.equal(created.operation, 'CreateTweet');
  assert.equal(created.timeline, null);
  assert.deepEqual(created.posts.map(post => post.id), ['1800000000000000003']);
  assert.equal(normalizeCapturedResponse({ data: {} }, 'CreateTweet'), null);
});

test('normalizes TweetDetail into ancestors, the focal post and reply chains', () => {
  const { normalizeCapturedResponse } = require('../src/main/x-timeline-normalizer');
  const entries = fixture.data.home.home_timeline_urt.instructions[0].entries;
  const tweetEntry = (entryId, index) => ({ ...entries[index], entryId });
  const detail = {
    data: {
      threaded_conversation_with_injections_v2: {
        instructions: [{
          type: 'TimelineAddEntries',
          entries: [
            tweetEntry('tweet-1800000000000000003', 0),
            tweetEntry('tweet-1800000000000000002', 1),
            entries[2],
            {
              entryId: 'conversationthread-1',
              content: {
                entryType: 'TimelineTimelineModule',
                items: entries[3].content.items,
              },
            },
          ],
        }],
      },
    },
  };
  const url = `https://x.com/i/api/graphql/q/TweetDetail?variables=${encodeURIComponent(JSON.stringify({ focalTweetId: '1700000000000000001' }))}`;
  const result = normalizeCapturedResponse(detail, 'TweetDetail', url);
  assert.equal(result.operation, 'TweetDetail');
  assert.equal(result.focalId, '1700000000000000001');
  assert.deepEqual(result.thread.map(post => post.id), ['1800000000000000003', '1700000000000000001']);
  assert.equal(result.thread[1].author.handle, 'dave');
  assert.deepEqual(result.replies.map(chain => [chain.post.id, chain.replies.length]), [['1800000000000000001', 0]]);
  // Without a focal id in the request URL the whole thread is returned for the renderer to pick from.
  assert.equal(normalizeCapturedResponse(detail, 'TweetDetail', 'https://x.com/i/api/graphql/q/TweetDetail').focalId, '');
  assert.equal(normalizeCapturedResponse(detail, 'TweetDetail', 'https://x.com/i/api/graphql/q/TweetDetail?variables=%7B%22focalTweetId%22%3A%229%22%7D'), null);
});

test('marks protected accounts from either the privacy or the legacy field', () => {
  const user = extra => ({ result: { rest_id: '1', core: { screen_name: 'locked' }, ...extra } });
  assert.equal(normalizeUser(user({ privacy: { protected: true } })).protected, true);
  assert.equal(normalizeUser(user({ legacy: { protected: true } })).protected, true);
  assert.equal(normalizeUser(user({ privacy: { protected: false }, legacy: { protected: true } })).protected, false);
  assert.equal(normalizeUser(user({})).protected, false);
});

test('keeps the replied-to user id for timeline filtering', () => {
  const [, , conversation] = normalizeTimelineResponse({
    data: { home: { home_timeline_urt: { instructions: [{
      type: 'TimelineAddEntries',
      entries: fixture.data.home.home_timeline_urt.instructions[0].entries.map(entry => JSON.parse(JSON.stringify(entry).replace('"in_reply_to_screen_name":"erin"', '"in_reply_to_screen_name":"frank","in_reply_to_user_id_str":"16"'))),
    }] } } },
  }).posts;
  assert.equal(conversation.replyTo, 'frank');
  assert.equal(conversation.replyToId, '16');
});

test('accepts any home timeline operation and labels only the known ones', () => {
  assert.equal(timelineOperation('https://x.com/i/api/graphql/q/HomeFollowingTimeline'), 'HomeFollowingTimeline');
  assert.equal(timelineOperation('https://x.com/i/api/graphql/q/UserTweets'), null);
  assert.equal(normalizeTimelineResponse(fixture, 'HomeFollowingTimeline').timeline, null);
  assert.equal(normalizeTimelineResponse(fixture, 'HomeLatestTimeline').timeline, 'following');
});

test('normalizes a list timeline like the Home timeline', () => {
  const json = { data: { list: { tweets_timeline: { timeline: { instructions: fixture.data.home.home_timeline_urt.instructions } } } } };
  const list = normalizeTimelineResponse(json, 'ListLatestTweetsTimeline');
  const home = normalizeTimelineResponse(fixture, 'HomeLatestTimeline');
  assert.equal(list.timeline, 'list');
  assert.deepEqual(list.posts.map(post => post.id), home.posts.map(post => post.id));
  assert.deepEqual(list.cursors, home.cursors);
});

// X の新しい画面が使う形式: 本文は details、件数は counts、自分の操作は perspective に分かれ、
// 応答の項目名は entry_id・sort_index・__typename になる。
function newUser(handle, extra = {}) {
  return { user_results: { result: { __typename: 'User', rest_id: `id-${handle}`, core: { screen_name: handle, name: handle }, ...extra } } };
}

function newTweet(id, { handle = 'alice', text = `post ${id}`, details = {}, ...extra } = {}) {
  return {
    __typename: 'Tweet', rest_id: id, core: newUser(handle),
    details: { full_text: text, created_at_ms: 1700000000000, ...details },
    ...extra,
  };
}

const newItem = (result, extra = {}) => ({ __typename: 'TimelineTweet', tweet_results: { result }, ...extra });
const newEntry = (id, itemContent) => ({
  entry_id: `tweet-${id}`, sort_index: `9${id}`, content: { __typename: 'TimelineTimelineItem', item_content: itemContent },
});
const newHome = entries => ({ data: { home: { home_timeline_urt: { instructions: [{ __typename: 'TimelineAddEntries', entries }] } } } });
const normalizeOne = tweet => normalizeTimelineResponse(newHome([newEntry('1', newItem(tweet))])).posts[0];

test('recognizes the new operation names ending in Query under their usual name', () => {
  const at = (name, host = 'x.com') => timelineOperation(`https://${host}/i/api/graphql/abc123/${name}?variables=%7B%7D`);
  assert.equal(at('HomeLatestTimelineQuery'), 'HomeLatestTimeline');
  assert.equal(at('HomeTimelineQuery', 'api.x.com'), 'HomeTimeline');
  assert.equal(at('HomeFollowingTimelineQuery'), 'HomeFollowingTimeline');
  assert.equal(at('ListLatestTweetsTimelineQuery'), 'ListLatestTweetsTimeline');
  assert.equal(at('TweetDetailQuery'), 'TweetDetail');
  assert.equal(at('CreateTweetQuery'), 'CreateTweet');
  assert.equal(at('UserTweetsQuery'), null);
  assert.equal(at('Query'), null);
  assert.equal(at('HomeTimelineQuery', 'evil.example'), null);
  assert.equal(at('HomeTimelineQuery', 'x.com.evil.example'), null);
  assert.equal(normalizeTimelineResponse(fixture, 'HomeLatestTimelineQuery').timeline, 'following');
});

test('reads the new Home response: split fields, modules, cursors and ads', () => {
  const tweet = newTweet('1', {
    legacy: {},
    counts: { reply_count: 1, retweet_count: 2, favorite_count: 17, quote_count: 3 },
    perspective: { favorited: true, retweeted: true },
    views: { count: '99' },
  });
  const { posts, cursors } = normalizeTimelineResponse(newHome([
    newEntry('1', newItem(tweet)),
    { ...newEntry('2', newItem(newTweet('2'))), entry_id: 'promoted-tweet-2' },
    newEntry('3', newItem(newTweet('3'), { promoted_metadata: { advertiser: {} } })),
    { entry_id: 'home-conversation-4', sort_index: '94', content: { __typename: 'TimelineTimelineModule', items: [
      { item: { item_content: newItem(newTweet('4')) } },
      { item: { item_content: newItem(newTweet('5'), { promoted_metadata: {} }) } },
      { item: { item_content: { __typename: 'TimelineUser' } } },
    ] } },
    { entry_id: 'cursor-top', content: { __typename: 'TimelineTimelineCursor', cursor_type: 'Top', value: 'newer' } },
    { entry_id: 'cursor-bottom', content: { __typename: 'TimelineTimelineCursor', cursor_type: 'Bottom', value: 'older' } },
  ]), 'HomeTimeline');
  assert.deepEqual(posts.map(post => [post.id, post.sortIndex]), [['1', '91'], ['4', '94']]);
  assert.deepEqual(cursors, { top: 'newer', bottom: 'older' });
  assert.deepEqual(posts[0].segments, [{ type: 'text', text: 'post 1' }]);
  assert.equal(posts[0].createdAt, '2023-11-14T22:13:20.000Z');
  assert.deepEqual(posts[0].counts, { reply: 1, repost: 2, like: 17, quote: 3, view: 99 });
  assert.deepEqual(posts[0].viewer, { liked: true, reposted: true });
});

test('accepts a new post without legacy, and refuses one without any text field', () => {
  assert.equal(normalizeOne(newTweet('1')).id, '1');
  assert.deepEqual(normalizeOne(newTweet('1', { text: '' })).segments, [], 'a post may hold only media');
  assert.equal(normalizeOne({ ...newTweet('1'), details: {} }), undefined);
});

test('ignores an impossible creation time', () => {
  const createdAt = (ms, legacy) => normalizeOne(newTweet('1', { details: { created_at_ms: ms }, legacy })).createdAt;
  assert.equal(createdAt('1700000000000'), '2023-11-14T22:13:20.000Z');
  for (const ms of [0, -1, 8.64e15 + 1, 'soon', null]) assert.equal(createdAt(ms), '', String(ms));
  assert.equal(createdAt(0, { created_at: 'Mon Oct 05 03:00:00 +0000 2026' }), '2026-10-05T03:00:00.000Z');
});

test('builds links, mentions, hashtags and the reply target from the new fields', () => {
  const post = normalizeOne(newTweet('1', {
    text: '@bob see https://t.co/a #anime https://t.co/m',
    details: {
      hashtag_entities: [{ text: 'anime' }], in_reply_to_screen_name: 'bob', in_reply_to_user_id_str: 7,
    },
    url_entities: [
      { url: 'https://t.co/a', expanded_url: 'https://example.com/a', display_url: 'example.com/a' },
      { url: 'https://t.co/m', expanded_url: 'https://x.com/alice/status/1/photo/1', display_url: 'pic.x.com/m' },
    ],
    mention_entities: [{ screen_name: 'bob' }],
    media_entities: [{ type: 'photo', url: 'https://t.co/m', media_url_https: 'https://pbs.twimg.com/media/A.jpg' }],
  }));
  assert.deepEqual(post.segments, [
    { type: 'mention', handle: 'bob', text: '@bob' },
    { type: 'text', text: ' see ' },
    { type: 'link', url: 'https://example.com/a', text: 'example.com/a' },
    { type: 'text', text: ' ' },
    { type: 'hashtag', tag: 'anime', text: '#anime' },
  ]);
  assert.equal(post.replyTo, 'bob');
  assert.equal(post.replyToId, '7');
  const kept = normalizeOne(newTweet('1', {
    text: '#old', url_entities: [], details: { hashtag_entities: [] }, legacy: { entities: { hashtags: [{ text: 'old' }] } },
  }));
  assert.equal(kept.segments[0].type, 'hashtag', 'an empty new list keeps the legacy one');
});

test('finds media wherever the new response puts it', () => {
  const photo = { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/A.jpg', ext_alt_text: 'a cat' };
  for (const [place, tweet] of Object.entries({
    'tweet.media_entities': { media_entities: [photo] },
    'details.media_entities': { details: { media_entities: [photo] } },
    'tweet.extended_entities': { extended_entities: { media: [photo] } },
    'tweet.entities': { entities: { media: [photo] } },
    'legacy without an image falls through': { legacy: { entities: { media: [{ url: 'https://t.co/m' }] } }, media_entities: [photo] },
  })) {
    assert.deepEqual(normalizeOne(newTweet('1', tweet)).media, [{
      type: 'photo', thumb: 'https://pbs.twimg.com/media/A.jpg?name=small', url: 'https://pbs.twimg.com/media/A.jpg?name=large',
      videoUrl: '', alt: 'a cat',
    }], place);
  }
});

test('reads videos and GIFs in either spelling and drops unsafe media URLs', () => {
  const thumb = 'https://pbs.twimg.com/ext_tw_video_thumb/1.jpg';
  const mp4 = 'https://video.twimg.com/1.mp4';
  const media = list => normalizeOne(newTweet('1', { media_entities: list })).media;
  assert.deepEqual(media([
    { type: 'video', media_url_https: thumb, video_info: { variants: [{ content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/1.m3u8' }, { content_type: 'video/mp4', bitrate: 1, url: mp4 }] } },
    { type: 'animated_gif', media_url_https: thumb, video_info: { variants: [{ content_type: 'video/mp4', bitrate: 0, url: mp4 }] } },
    { media_info: { __typename: 'ApiVideo', preview_image: { original_img_url: thumb }, variants: [{ content_type: 'video/mp4', bit_rate: 9_000_000, url: 'https://video.twimg.com/big.mp4' }, { content_type: 'video/mp4', bit_rate: 1, url: mp4 }] } },
    { media_info: { __typename: 'ApiImage', original_img_url: 'https://pbs.twimg.com/media/B.jpg' } },
  ]).map(item => [item.type, item.videoUrl]), [['video', mp4], ['gif', mp4], ['video', mp4], ['photo', '']]);
  assert.deepEqual(media([
    { type: 'photo', media_url_https: 'http://pbs.twimg.com/media/A.jpg' },
    { type: 'photo', media_url_https: 'javascript:alert(1)' },
    { type: 'photo', media_url_https: 'https://user:pass@pbs.twimg.com/media/A.jpg' },
    null,
  ]), []);
  assert.equal(media([{ type: 'video', media_url_https: thumb, video_info: { variants: [{ content_type: 'video/mp4', url: 'http://video.twimg.com/1.mp4' }] } }])[0].videoUrl, '');
});

test('finds reposts and quotes under every name X uses', () => {
  const inner = newTweet('2', { handle: 'dave' });
  for (const extra of [
    { legacy: { retweeted_status_result: { result: inner } } },
    { legacy: { retweeted_status_results: { result: inner } } },
    { retweeted_status_result: { result: inner } },
    { retweeted_status_results: { result: inner } },
  ]) {
    const post = normalizeOne(newTweet('1', { handle: 'carol', ...extra }));
    assert.equal(post.id, '2', JSON.stringify(Object.keys(extra)));
    assert.equal(post.repostedBy.handle, 'carol');
  }
  for (const name of ['quoted_status_result', 'quoted_status_results']) {
    assert.equal(normalizeOne(newTweet('1', { [name]: { result: inner } })).quoted.author.handle, 'dave', name);
  }
});

test('reads the verified mark from the new verification field', () => {
  const user = extra => normalizeUser(newUser('a', extra).user_results);
  assert.equal(user({ verification: { is_blue_verified: true } }).verified, true);
  assert.equal(user({ verification: { is_blue_verified: false } }).verified, false);
});

test('reads the new TweetDetail response', () => {
  const { normalizeCapturedResponse } = require('../src/main/x-timeline-normalizer');
  const json = { data: { threaded_conversation_with_injections_v2: { instructions: [{ __typename: 'TimelineAddEntries', entries: [
    newEntry('1', newItem(newTweet('1'))),
    { ...newEntry('8', newItem(newTweet('8'))), entry_id: 'promoted-tweet-8' },
    { entry_id: 'conversationthread-2', content: { __typename: 'TimelineTimelineModule', items: [
      { item: { item_content: newItem(newTweet('2')) } },
      { item: { item_content: newItem(newTweet('9'), { promoted_metadata: {} }) } },
      { item: { item_content: newItem(newTweet('3')) } },
    ] } },
  ] }] } } };
  const url = variables => `https://x.com/i/api/graphql/q/TweetDetailQuery?variables=${encodeURIComponent(JSON.stringify(variables))}`;
  const result = normalizeCapturedResponse(json, 'TweetDetailQuery', url({ focal_tweet_id: '1' }));
  assert.equal(result.operation, 'TweetDetail');
  assert.equal(result.focalId, '1');
  assert.deepEqual(result.thread.map(post => post.id), ['1']);
  assert.deepEqual(result.replies.map(chain => [chain.post.id, chain.replies.map(post => post.id)]), [['2', ['3']]]);
  assert.equal(normalizeCapturedResponse(json, 'TweetDetail', url({ focal_tweet_id: '404' })), null);
});

// 壊れた項目を飛ばしたことの記録（console.warn）を集め、テストの出力には出さない
function collectWarnings(t) {
  const warnings = [];
  t.mock.method(console, 'warn', (...args) => warnings.push(args.join(' ')));
  return warnings;
}

test('a malformed entity does not cost the post its text, nor the response its other posts', t => {
  const warnings = collectWarnings(t);
  const bad = [null, 123, 'text', [], {}, { url: 5, screen_name: {}, text: [] }];
  const { posts } = normalizeTimelineResponse(newHome([
    newEntry('1', newItem(newTweet('1', {
      text: 'broken @bob', mention_entities: [null], url_entities: [null, 123], details: { hashtag_entities: [{}] },
    }))),
    newEntry('2', newItem(newTweet('2', {
      text: '@bob #tag https://t.co/a',
      mention_entities: [...bad, { screen_name: 'bob' }],
      url_entities: [...bad, { url: 'https://t.co/a', expanded_url: 7, display_url: null }],
      details: { hashtag_entities: [...bad, { text: 'tag' }] },
      media_entities: [...bad, { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/A.jpg' }],
    }))),
    newEntry('3', newItem(newTweet('3', { mention_entities: 'bob', url_entities: {}, media_entities: 7 }))),
    newEntry('4', newItem(newTweet('4'))),
  ]));
  assert.deepEqual(posts.map(post => post.id), ['1', '2', '3', '4']);
  assert.deepEqual(posts[0].segments, [{ type: 'text', text: 'broken @bob' }]);
  assert.deepEqual(posts[1].segments.map(segment => [segment.type, segment.text]), [
    ['mention', '@bob'], ['text', ' '], ['hashtag', '#tag'], ['text', ' '], ['link', 'https://t.co/a'],
  ]);
  assert.equal(posts[1].media.length, 1);
  assert.deepEqual(posts[3].segments, [{ type: 'text', text: 'post 4' }]);
  assert.deepEqual(warnings, []);
  assert.deepEqual(buildSegments('plain', null), [{ type: 'text', text: 'plain' }]);

  // 新しい一覧に使える項目がなければ、これまでの形式の一覧を使う
  const kept = normalizeOne(newTweet('1', { text: '@old', mention_entities: [null], legacy: { entities: { user_mentions: [{ screen_name: 'old' }] } } }));
  assert.equal(kept.segments[0].type, 'mention');
});

test('a broken entry or post is skipped without losing the rest of a Home or detail response', t => {
  const warnings = collectWarnings(t);
  // 文字列にできない値は、どの項目にあっても例外になる
  const unreadable = { toString: null, valueOf: null };
  const broken = newTweet('9', { details: { full_text: unreadable } });
  const entries = [
    null, 5, {}, { entry_id: 'x', content: null }, { entry_id: 'x', content: { __typename: 'TimelineTimelineModule', items: {} } },
    { entry_id: 'x', content: { __typename: 'TimelineTimelineModule', items: [null, { item: null }, { item: { item_content: 'text' } }] } },
    newEntry('7', newItem(null)),
    newEntry('9', newItem(broken)),
    newEntry('1', newItem(newTweet('1'))),
    newEntry('2', newItem(newTweet('2', { quoted_status_result: { result: broken } }))),
  ];
  const { posts } = normalizeTimelineResponse(newHome(entries));
  assert.deepEqual(posts.map(post => post.id), ['1', '2']);
  assert.equal(posts[1].quoted, null);
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(warnings.join(), /post|alice/, 'the log must not hold what the post says');
  assert.deepEqual(normalizeTimelineResponse({ data: { home: { home_timeline_urt: { instructions: [
    null, { type: 'TimelineAddEntries', entries: {} }, { type: 'TimelineAddEntries', entries: [newEntry('1', newItem(newTweet('1')))] },
  ] } } } }).posts.map(post => post.id), ['1']);

  const detail = normalizeTweetDetailResponse({ data: { threaded_conversation_with_injections_v2: { instructions: [
    null, { __typename: 'TimelineAddEntries', entries: {} }, { __typename: 'TimelineAddEntries', entries },
  ] } } });
  assert.deepEqual(detail.thread.map(post => post.id), ['1', '2']);
});

test('removes only the links of media that is shown', () => {
  const photo = (url, extra = {}) => ({ type: 'photo', url, media_url_https: 'https://pbs.twimg.com/media/A.jpg', ...extra });
  const unsafe = { ...photo('https://t.co/b'), media_url_https: 'http://pbs.twimg.com/media/B.jpg' };
  const text = tweet => normalizeOne(newTweet('1', { text: 'see https://t.co/a https://t.co/b', ...tweet }))
    .segments.map(segment => segment.text).join('');
  assert.equal(text({ media_entities: [photo('https://t.co/a'), unsafe] }), 'see  https://t.co/b');
  assert.equal(text({ media_entities: [unsafe] }), 'see https://t.co/a https://t.co/b');
  // リンクだけが別の一覧にあっても、同じメディアなら取り除く
  assert.equal(text({
    media_entities: [photo(undefined, { media_key: '3_1' })],
    legacy: { entities: { media: [{ url: 'https://t.co/a', media_key: '3_1' }, { url: 'https://t.co/b', media_key: '3_2' }] } },
  }), 'see  https://t.co/b');
});

test('drops ads inside a module by either id or metadata', () => {
  const module = (name, item) => ({ [name]: 'home-conversation-1', content: { __typename: 'TimelineTimelineModule', items: [
    { [name]: 'home-conversation-1-tweet-1', item: { item_content: newItem(newTweet('1')) } }, item,
  ] } });
  const ad = newItem(newTweet('9'));
  for (const [name, item] of [
    ['entry_id', { entry_id: 'home-conversation-1-promoted-tweet-9', item: { item_content: ad } }],
    ['entryId', { entryId: 'promoted-tweet-9', item: { itemContent: { ...ad, itemType: 'TimelineTweet' } } }],
    ['entryId', { entryId: 'promotedTweet-9', item: { itemContent: ad } }],
    ['entry_id', { item: { item_content: { ...ad, promoted_metadata: {} } } }],
    ['entry_id', { item: { item_content: { ...ad, promotedMetadata: {} } } }],
    ['entry_id', { item: { item_content: ad, promoted_metadata: {} } }],
  ]) assert.deepEqual(normalizeTimelineResponse(newHome([module(name, item)])).posts.map(post => post.id), ['1'], JSON.stringify(Object.keys(item)));
});

// 文字列にしようとすると例外になる値
const unreadable = () => Object.create(null);

test('values that cannot become text are dropped one by one, never with the whole response', t => {
  const warnings = collectWarnings(t);
  const odd = [unreadable(), Symbol('x'), {}, [], true, NaN];
  const named = (handle, core) => ({ core: { user_results: { result: { rest_id: '5', core: { screen_name: handle, ...core } } } } });
  const entries = [
    ...odd.flatMap((value, index) => [
      { ...newEntry('1', newItem(newTweet(`1${index}`))), entry_id: value },
      { ...newEntry('1', newItem(newTweet(`2${index}`))), sort_index: value },
      // 名前がなければ handle を使い、handle がなければ投稿者が分からないので出さない
      newEntry('1', newItem({ ...newTweet(`3${index}`), ...named('alice', { name: value }) })),
      newEntry('1', newItem({ ...newTweet(`4${index}`), ...named(value, { name: 'Alice' }) })),
      newEntry('1', newItem({ ...newTweet('1'), rest_id: value })),
      { entry_id: 'cursor-bottom', content: { cursor_type: 'Bottom', value } },
    ]),
    newEntry('99', newItem(newTweet('99'))),
  ];
  const { posts, cursors } = normalizeTimelineResponse(newHome(entries));
  const expected = odd.flatMap((_, index) => [`1${index}`, `2${index}`, `3${index}`]);
  assert.deepEqual(posts.map(post => post.id), [...expected, '99']);
  assert.deepEqual(cursors, { bottom: '' });
  for (const post of posts) {
    for (const value of [post.id, post.sortIndex, post.author.id, post.author.handle, post.author.name, post.author.avatar]) {
      assert.equal(typeof value, 'string');
    }
  }
  assert.equal(posts.find(post => post.id === '30').author.name, 'alice');
  assert.equal(posts.find(post => post.id === '20').sortIndex, '');
  assert.deepEqual(warnings, []);

  const detail = normalizeTweetDetailResponse({ data: { threaded_conversation_with_injections_v2: { instructions: [
    { type: 'TimelineAddEntries', entries },
  ] } } });
  assert.deepEqual(detail.thread.map(post => post.id).slice(-1), ['99']);
});

test('a handle, hashtag or id with a lone surrogate never becomes a link, and the text stays', t => {
  const warnings = collectWarnings(t);
  const lone = '\uD800';
  const text = `hi @a${lone} #b${lone} @bob #tag`;
  assert.deepEqual(buildSegments(text, {
    user_mentions: [{ screen_name: `a${lone}` }, { screen_name: 'bob' }],
    hashtags: [{ text: `b${lone}` }, { text: 'tag' }],
  }), [
    { type: 'text', text: `hi @a${lone} #b${lone} ` },
    { type: 'mention', handle: 'bob', text: '@bob' },
    { type: 'text', text: ' ' },
    { type: 'hashtag', tag: 'tag', text: '#tag' },
  ]);
  // 正しいサロゲートペア（絵文字など）はリンクのまま
  assert.deepEqual(buildSegments('#\u{1F600}', { hashtags: [{ text: '\u{1F600}' }] }), [{ type: 'hashtag', tag: '\u{1F600}', text: '#\u{1F600}' }]);

  assert.equal(normalizeUser({ rest_id: '1', core: { screen_name: lone } }), null);
  assert.equal(normalizeUser({ rest_id: '1', core: { screen_name: lone }, legacy: { screen_name: 'alice' } }).handle, 'alice');
  const { posts } = normalizeTimelineResponse(newHome([
    newEntry('1', newItem(newTweet('1', { handle: lone }))),
    newEntry('2', newItem(newTweet(`2${lone}`))),
    newEntry('3', newItem(newTweet('3', { quoted_status_result: { result: newTweet('4', { handle: lone }) } }))),
  ]));
  assert.deepEqual(posts.map(post => [post.id, post.quoted]), [['3', null]]);
  assert.deepEqual(warnings, [], 'nothing threw');
});

test('an entry that throws while being read is skipped as a whole', t => {
  const warnings = collectWarnings(t);
  const throwing = { get content() { throw new TypeError('alice wrote this'); } };
  const entries = [throwing, newEntry('1', newItem(newTweet('1')))];
  assert.deepEqual(normalizeTimelineResponse(newHome(entries), 'HomeLatestTimelineQuery').posts.map(post => post.id), ['1']);
  assert.deepEqual(normalizeTweetDetailResponse({ data: { threaded_conversation_with_injections_v2: { instructions: [
    { type: 'TimelineAddEntries', entries },
  ] } } }).thread.map(post => post.id), ['1']);
  // 記録するのは、何を読んでいたか・操作名・例外の名前だけ
  assert.deepEqual(warnings, [
    '[XTimeline] Skipped a malformed item: kind=entry operation=HomeLatestTimeline error=TypeError',
    '[XTimeline] Skipped a malformed item: kind=entry operation=TweetDetail error=TypeError',
  ]);
});

test('the log about a skipped item never repeats what X sent', t => {
  const warnings = collectWarnings(t);
  const { readSafely } = require('../src/main/x-timeline-entry');
  const fail = error => () => { throw error; };
  assert.equal(readSafely(fail(Object.assign(new Error('secret text'), { name: '@alice said hello' })), { kind: 'tweet', operation: 'Home?token=1' }), null);
  assert.equal(readSafely(fail(null)), null);
  assert.deepEqual(warnings, [
    '[XTimeline] Skipped a malformed item: kind=tweet operation=unknown error=unknown',
    '[XTimeline] Skipped a malformed item: kind=unknown operation=unknown error=unknown',
  ]);
});

test('prefers a usable name or handle over a broken one in the other format', () => {
  const user = (core, legacy, extra = {}) => normalizeUser({ result: { rest_id: 7, core, legacy, ...extra } });
  assert.deepEqual(user({ screen_name: 5, name: 123 }, { screen_name: 'old', name: 'Old' }), {
    id: '7', handle: 'old', name: 'Old', avatar: '', verified: false, protected: false,
  });
  assert.equal(user({ screen_name: 'a', name: '  ' }, null).name, 'a');
  assert.equal(user({ screen_name: ' ' }, null), null);
  const avatar = 'https://pbs.twimg.com/a_normal.jpg';
  assert.equal(user({ screen_name: 'a' }, { profile_image_url_https: avatar }, { avatar: { image_url: unreadable() } }).avatar,
    'https://pbs.twimg.com/a_bigger.jpg');
});

test('keeps the link of a video or GIF that cannot be played, since nothing else would be shown', () => {
  const thumb = 'https://pbs.twimg.com/ext_tw_video_thumb/1.jpg';
  const motion = (type, url, file) => ({
    type, url, media_url_https: thumb, expanded_url: 'https://x.com/alice/status/1/video/1', display_url: 'pic.x.com/v',
    video_info: { variants: file ? [{ content_type: 'video/mp4', url: file }] : [{ content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/1.m3u8' }] },
  });
  const photo = { type: 'photo', url: 'https://t.co/p', media_url_https: 'https://pbs.twimg.com/media/A.jpg' };
  const segments = (media, text = 'see https://t.co/v') => normalizeOne(newTweet('1', { text, media_entities: media })).segments;
  const link = { type: 'link', url: 'https://x.com/alice/status/1/video/1', text: 'pic.x.com/v' };

  for (const type of ['video', 'animated_gif']) {
    assert.deepEqual(segments([motion(type, 'https://t.co/v')]), [{ type: 'text', text: 'see ' }, link], type);
    assert.deepEqual(segments([motion(type, 'https://t.co/v', 'https://video.twimg.com/1.mp4')]), [{ type: 'text', text: 'see' }], type);
  }
  // 画面に出せる画像のリンクだけを取り除く。1つのリンクを共有しているときは残す
  assert.deepEqual(segments([photo, motion('video', 'https://t.co/v')], 'https://t.co/p https://t.co/v'), [{ type: 'text', text: ' ' }, link]);
  assert.deepEqual(segments([{ ...photo, url: 'https://t.co/v' }, motion('video', 'https://t.co/v')]).length, 2);
});

test('drops ads marked on the module itself or on the wrapper of its items', () => {
  const wrapped = (id, extra = {}) => ({ entry_id: `module-tweet-${id}`, item: { item_content: newItem(newTweet(id)) }, ...extra });
  const read = (items, content = {}) => normalizeTimelineResponse(newHome([
    { entry_id: 'home-conversation-1', content: { __typename: 'TimelineTimelineModule', items, ...content } },
  ])).posts.map(post => post.id);
  assert.deepEqual(read([wrapped('1'), wrapped('2')]), ['1', '2']);
  for (const name of ['promotedMetadata', 'promoted_metadata']) {
    assert.deepEqual(read([wrapped('1'), wrapped('2')], { [name]: {} }), [], name);
    assert.deepEqual(read([wrapped('1'), wrapped('2', { [name]: {} })]), ['1'], name);
  }
});
