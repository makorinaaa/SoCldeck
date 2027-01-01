const test = require('node:test');
const assert = require('node:assert/strict');
const fixture = require('./fixtures/x-home-timeline.json');
const { normalizeCapturedResponse, timelineOperation } = require('../src/main/x-timeline-normalizer');
const { reasonFromIcon } = require('../src/main/x-notification-normalizer');

const plain = value => JSON.parse(JSON.stringify(value));

test('recognizes the notification requests of both X formats', () => {
  assert.equal(timelineOperation('https://x.com/i/api/2/notifications/all.json?count=40'), 'NotificationsRest');
  assert.equal(timelineOperation('https://x.com/i/api/2/notifications/mentions.json'), 'NotificationsRest');
  assert.equal(timelineOperation('https://x.com/i/api/graphql/abc/NotificationsTimeline'), 'NotificationsTimeline');
  assert.equal(timelineOperation('https://evil.example/i/api/2/notifications/all.json'), null);
});

test('reads the adaptive REST format with liked post ids and mentions', () => {
  const json = {
    globalObjects: {
      users: {
        1: { screen_name: 'shun', name: 'shun', profile_image_url_https: 'https://pbs.twimg.com/profile_images/1/s_normal.jpg' },
        2: { screen_name: 'me', name: 'Me' },
        3: { screen_name: 'bob', name: 'Bob' },
      },
      tweets: {
        9: { full_text: 'いい更新だ', user_id_str: '2' },
        10: { full_text: '@me hello', user_id_str: '3', in_reply_to_status_id_str: '9', created_at: 'Mon Oct 05 03:00:00 +0000 2026' },
      },
      notifications: {
        n1: {
          id: 'n1', icon: { id: 'heart_icon' }, timestampMs: '1790000000000',
          message: { text: 'shunさんがあなたのポストをいいねしました' },
          template: { aggregateUserActionsV1: { targetObjects: [{ tweet: { id: '9' } }], fromUsers: [{ user: { id: '1' } }] } },
        },
      },
    },
    timeline: { instructions: [{ addEntries: { entries: [
      { entryId: 'notification-n1', sortIndex: '5', content: { item: { content: { notification: { id: 'n1' } } } } },
      { entryId: 'notification-10', sortIndex: '6', content: { item: { content: { tweet: { id: '10' } } } } },
    ] } }] },
  };
  const result = normalizeCapturedResponse(json, 'NotificationsRest');
  assert.equal(result.operation, 'Notifications');
  const [reply, like] = result.notifications;
  assert.deepEqual(plain({ reason: like.reason, targetId: like.targetId, targetUrl: like.targetUrl, actorHandle: like.actorHandle, postText: like.postText }), {
    reason: 'like', targetId: '9', targetUrl: 'https://x.com/me/status/9', actorHandle: 'shun', postText: 'いい更新だ',
  });
  assert.equal(like.avatar, 'https://pbs.twimg.com/profile_images/1/s_bigger.jpg');
  assert.equal(reply.reason, 'reply');
  assert.equal(reply.targetUrl, 'https://x.com/bob/status/10');
  assert.equal(reply.postText, '@me hello');
});

test('reads the GraphQL format: aggregated actions and post notifications', () => {
  const tweet = fixture.data.home.home_timeline_urt.instructions[0].entries[0].content.itemContent.tweet_results.result;
  const json = {
    data: { viewer_v2: { user_results: { result: { notification_timeline: { timeline: { instructions: [{
      type: 'TimelineAddEntries',
      entries: [
        { entryId: 'notification-a', sortIndex: '9', content: { itemContent: {
          itemType: 'TimelineNotification', id: 'a', notification_icon: 'retweet_icon', timestamp_ms: '1790000000000',
          rich_message: { text: 'Bobさんがあなたのポストをリポストしました' },
          template: {
            target_objects: [{ tweet_results: { result: tweet } }],
            from_users: [{ user_results: { result: { rest_id: '3', core: { name: 'Bob', screen_name: 'bob' }, legacy: {} } } }],
          },
        } } },
        { entryId: 'notification-b', sortIndex: '8', content: { itemContent: { itemType: 'TimelineTweet', tweet_results: { result: tweet } } } },
      ],
    }] } } } } } },
  };
  const result = normalizeCapturedResponse(json, 'NotificationsTimeline');
  const repost = result.notifications.find(item => item.id === 'a');
  assert.equal(repost.reason, 'repost');
  assert.equal(repost.targetUrl, 'https://x.com/alice/status/1800000000000000003');
  assert.equal(repost.actorHandle, 'bob');
  assert.match(repost.text, /リポスト/);
  const mention = result.notifications.find(item => item.id !== 'a');
  assert.equal(mention.reason, 'mention');
  assert.equal(mention.targetId, '1800000000000000003');
  // Native notification Columns draw these posts themselves.
  assert.equal(mention.post.id, '1800000000000000003');
  assert.equal(repost.target.id, '1800000000000000003');
});

test('unknown notification data yields nothing, so the page is read instead', () => {
  assert.equal(normalizeCapturedResponse({ data: { something: {} } }, 'NotificationsTimeline'), null);
  assert.equal(normalizeCapturedResponse({}, 'NotificationsRest'), null);
});

test('maps X notification icons and wording to reasons', () => {
  assert.equal(reasonFromIcon('heart_icon'), 'like');
  assert.equal(reasonFromIcon('retweet_icon'), 'repost');
  assert.equal(reasonFromIcon('person_icon'), 'follow');
  assert.equal(reasonFromIcon('', 'Aliceさんがあなたをフォローしました'), 'follow');
  assert.equal(reasonFromIcon('bird_icon', 'something else'), null);
});

test('notification items name the author of their target post', () => {
  const json = {
    globalObjects: {
      users: { 1: { screen_name: 'shun', name: 'shun' }, 2: { screen_name: 'realme', name: 'Me' } },
      tweets: { 9: { full_text: 'post', user_id_str: '2' } },
      notifications: { n1: { id: 'n1', icon: { id: 'heart_icon' }, timestampMs: '1', message: { text: 'liked' },
        template: { aggregateUserActionsV1: { targetObjects: [{ tweet: { id: '9' } }], fromUsers: [{ user: { id: '1' } }] } } } },
    },
    timeline: { instructions: [{ addEntries: { entries: [{ sortIndex: '1', content: { item: { content: { notification: { id: 'n1' } } } } }] } }] },
  };
  const [like] = normalizeCapturedResponse(json, 'NotificationsRest').notifications;
  assert.equal(like.targetAuthorId, '2');
  assert.equal(like.targetAuthorHandle, 'realme');
});

function graphqlNotifications(entries) {
  return { data: { viewer_v2: { user_results: { result: { notification_timeline: { timeline: { instructions: [{
    type: 'TimelineAddEntries',
    entries: entries.map(({ id, sortIndex = '', ...time }) => ({ entryId: `notification-${id}`, sortIndex, content: { itemContent: {
      itemType: 'TimelineNotification', id, notification_icon: 'heart_icon', ...time,
      rich_message: { text: 'Bobさんがあなたのポストをいいねしました' },
      template: { from_users: [{ user_results: { result: { rest_id: '3', core: { name: 'Bob', screen_name: 'bob' }, legacy: {} } } }] },
    } } })),
  }] } } } } } } };
}

test('reads notification times sent as milliseconds, date strings or a millisecond sort index', () => {
  const { notifications } = normalizeCapturedResponse(graphqlNotifications([
    { id: 'number', timestamp_ms: 1790000003000 },
    { id: 'digits', timestamp_ms: '1790000002000' },
    { id: 'date', timestamp_ms: '2026-09-21T14:13:21.000Z' },
    { id: 'sort', sortIndex: '1790000000000' },
  ]), 'NotificationsTimeline');
  assert.deepEqual(plain(notifications.map(item => [item.id, item.indexedAt])), [
    ['number', new Date(1790000003000).toISOString()],
    ['digits', new Date(1790000002000).toISOString()],
    ['date', '2026-09-21T14:13:21.000Z'],
    ['sort', new Date(1790000000000).toISOString()],
  ]);
});

test('a notification without a readable time keeps the place X gave it', () => {
  const { notifications } = normalizeCapturedResponse(graphqlNotifications([
    { id: 'newest', sortIndex: '9' },
    { id: 'reply', timestamp_ms: '1790000002000' },
    { id: 'middle', timestamp_ms: 'soon', sortIndex: '1234567890123456789' },
    { id: 'old', timestamp_ms: '1790000000000' },
  ]), 'NotificationsTimeline');
  assert.deepEqual(notifications.map(item => item.id), ['newest', 'reply', 'middle', 'old']);
  // No time is made up for display; only the order uses the neighbouring time.
  assert.equal(notifications[0].indexedAt, '');
  assert.ok(Date.parse(notifications[0].sortAt) > 1790000002000);
  assert.equal(notifications[2].indexedAt, '');
  assert.equal(notifications[2].sortAt, new Date(1790000002000).toISOString());
});

test('recognizes notification operations ending in Query', () => {
  const at = name => timelineOperation(`https://x.com/i/api/graphql/abc/${name}`);
  assert.equal(at('NotificationsTimelineQuery'), 'NotificationsTimeline');
  assert.equal(at('NotificationsQuery'), 'Notifications');
  assert.equal(at('BadgeCountQuery'), null);
  assert.equal(timelineOperation('https://evil.example/i/api/graphql/abc/NotificationsTimelineQuery'), null);
});

test('reads notifications with the new field names, alone or in a module', () => {
  const user = { user_results: { result: { rest_id: '3', core: { name: 'Bob', screen_name: 'bob' } } } };
  const tweet = { __typename: 'Tweet', rest_id: '42', core: user, details: { full_text: 'hello', created_at_ms: 1790000001000 } };
  const like = {
    __typename: 'TimelineNotification', id: 'a', notification_icon: 'heart_icon', rich_message: { text: 'liked your post' },
    template: { from_users: [user], target_objects: [{ tweet_results: { result: tweet } }] },
  };
  const result = normalizeCapturedResponse({ data: { viewer_v2: { timeline: { instructions: [{ __typename: 'TimelineAddEntries', entries: [
    { entry_id: 'notification-a', sort_index: '1790000002000', content: { __typename: 'TimelineTimelineItem', item_content: like } },
    { entry_id: 'notification-b', sort_index: '1790000001000', content: { __typename: 'TimelineTimelineModule', items: [
      { item: { item_content: { __typename: 'TimelineTweet', tweet_results: { result: tweet } } } },
    ] } },
  ] }] } } } }, 'NotificationsTimelineQuery');
  assert.deepEqual(plain(result.notifications.map(item => [item.reason, item.targetId, item.actorHandle, item.sortIndex, item.indexedAt])), [
    ['like', '42', 'bob', '1790000002000', new Date(1790000002000).toISOString()],
    ['mention', '42', 'bob', '1790000001000', new Date(1790000001000).toISOString()],
  ]);
  assert.equal(result.notifications[0].postText, 'hello');
});

test('ads never become mentions, whichever way X marks them', () => {
  const tweet = id => ({ __typename: 'Tweet', rest_id: id, details: { full_text: `post ${id}`, created_at_ms: 1790000001000 },
    core: { user_results: { result: { rest_id: '3', core: { name: 'Bob', screen_name: 'bob' } } } } });
  const item = (id, extra = {}) => ({ __typename: 'TimelineTweet', tweet_results: { result: tweet(id) }, ...extra });
  const single = (entry, itemContent) => ({ ...entry, content: { item_content: itemContent } });
  const read = entries => normalizeCapturedResponse({ data: { timeline: { instructions: [{ entries }] } } }, 'NotificationsTimelineQuery')
    .notifications.map(notification => notification.targetId);
  assert.deepEqual(read([
    single({ entry_id: 'notification-1' }, item('1')),
    single({ entry_id: 'promoted-tweet-91' }, item('91')),
    single({ entryId: 'promoted-tweet-92' }, item('92')),
    single({ entry_id: 'tweet-93' }, item('93', { promoted_metadata: {} })),
    single({ entry_id: 'tweet-94' }, item('94', { promotedMetadata: {} })),
    { entry_id: 'module-1', content: { items: [
      { entry_id: 'module-1-tweet-2', item: { item_content: item('2') } },
      { entry_id: 'module-1-promoted-tweet-95', item: { item_content: item('95') } },
      { entryId: 'promoted-tweet-96', item: { itemContent: item('96') } },
      { item: { item_content: item('97', { promoted_metadata: {} }) } },
    ] } },
  ]), ['1', '2']);
  // 広告だけの応答も読めた応答なので、ページの読み取りへ切り替えない
  assert.deepEqual(read([single({ entry_id: 'promoted-tweet-91' }, item('91'))]), []);

  const entry = (entryId, id, extra = {}) => ({ entryId, sortIndex: '1', content: { item: { content: { tweet: { id, ...extra } } } } });
  const adaptive = normalizeCapturedResponse({
    globalObjects: {
      users: { 3: { screen_name: 'bob', name: 'Bob' } },
      tweets: Object.fromEntries(['1', '91', '92'].map(id => [id, { user_id_str: '3', full_text: id }])),
    },
    timeline: { instructions: [null, { addEntries: { entries: [
      entry('notification-1', '1'), entry('promoted-tweet-91', '91'), entry('tweet-92', '92', { promotedMetadata: {} }),
    ] } }] },
  }, 'NotificationsRest');
  assert.deepEqual(adaptive.notifications.map(notification => notification.targetId), ['1']);
});

test('a malformed notification does not cost the others', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const json = graphqlNotifications([{ id: 'broken' }, { id: 'kept', timestamp_ms: 1790000003000 }]);
  const { entries } = json.data.viewer_v2.user_results.result.notification_timeline.timeline.instructions[0];
  entries[0].content.itemContent.rich_message.text = { toString: null, valueOf: null };
  entries.push(null, { content: { items: {} } });
  assert.deepEqual(normalizeCapturedResponse(json, 'NotificationsTimeline').notifications.map(item => item.id), ['kept']);
  assert.equal(warn.mock.callCount(), 1);
});

test('a notification with values that cannot become text does not cost the others', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const unreadable = Object.create(null);
  const json = graphqlNotifications([{ id: 'kept', timestamp_ms: 1790000003000 }]);
  const { entries } = json.data.viewer_v2.user_results.result.notification_timeline.timeline.instructions[0];
  const [kept] = entries;
  const variant = (entry, item) => ({ ...kept, ...entry, content: { itemContent: { ...kept.content.itemContent, ...item } } });
  entries.push(
    variant({ entryId: unreadable, sortIndex: unreadable }, { id: 'no-entry-id' }),
    variant({}, { id: unreadable, notification_icon: unreadable, timestamp_ms: unreadable, notification_url: { url: unreadable } }),
    variant({}, { id: 'odd-name', template: { from_users: [{ user_results: { result: { core: { screen_name: 'bob', name: 5 } } } }] } }),
    null,
  );
  const { notifications } = normalizeCapturedResponse(json, 'NotificationsTimelineQuery');
  assert.equal(notifications.length, 4);
  for (const item of notifications) {
    for (const name of ['id', 'targetId', 'actorName', 'actorHandle', 'sortIndex', 'indexedAt', 'sortAt']) assert.equal(typeof item[name], 'string', name);
  }
  assert.equal(notifications.find(item => item.id === 'odd-name').actorName, 'bob');
  assert.equal(warn.mock.callCount(), 0);
});

test('the older REST format skips only the notification it cannot read', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const unreadable = Object.create(null);
  const entry = (id, extra = {}) => ({ entryId: `notification-${String(id)}`, sortIndex: '1', content: { item: { content: { tweet: { id } } } }, ...extra });
  const broken = { entryId: 'x', sortIndex: '1', content: { item: { content: { tweet: { id: unreadable } } } } };
  const { notifications } = normalizeCapturedResponse({
    globalObjects: {
      users: { 3: { screen_name: 'bob', name: 7, profile_image_url_https: unreadable }, 4: { screen_name: 9 } },
      tweets: { 1: { user_id_str: '3', full_text: 'hi', created_at: unreadable }, 2: { user_id_str: '4', full_text: 'hi' } },
    },
    timeline: { instructions: [{ addEntries: { entries: [broken, entry('1', { entryId: unreadable, sortIndex: unreadable }), entry('2'), null] } }] },
  }, 'NotificationsRest');
  assert.deepEqual(plain(notifications.map(item => [item.targetId, item.actorName, item.avatar, item.sortIndex, item.indexedAt])), [['1', 'bob', '', '', '']]);
  assert.equal(warn.mock.callCount(), 1);
});
