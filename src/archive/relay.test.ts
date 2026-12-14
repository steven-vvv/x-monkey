import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MediaSchema, PostSchema, UserSchema } from './model.ts';
import { ArchiveCollector, collectTweet, collectUser } from './normalize.ts';
import { getSupportedEndpoint } from '../lib/endpoint-support.ts';
import { parseTimelineResponse, parseTweetDetailResponse, parseUserResponse } from '../lib/parser.ts';

// Hand-trimmed nodes of the Relay web client (2026-12-14 captures).
type Raw = Record<string, any>;

const globalId = (type: string, key: string) => Buffer.from(`${type}:${key}`).toString('base64');

function relayUser(id: string, extra: Raw = {}): Raw {
  return {
    __typename: 'User',
    id: globalId('User', id),
    rest_id: id,
    core: { name: `User ${id}`, screen_name: `user_${id}` },
    avatar: { image_url: `https://pbs.twimg.com/profile_images/${id}/a_normal.jpg` },
    privacy: { protected: false },
    verification: { is_blue_verified: true },
    ...extra,
  };
}

function relayTweet(id: string, authorId: string, extra: Raw = {}): Raw {
  return {
    __typename: 'Tweet',
    id: globalId('Tweet', id),
    rest_id: id,
    core: { user_results: { result: relayUser(authorId) } },
    counts: { bookmark_count: 1, favorite_count: 2, quote_count: 3, reply_count: 4, retweet_count: 5 },
    details: { full_text: `post ${id}`, created_at_ms: 1797262220000, display_text_range: [0, `post ${id}`.length] },
    edit_control: { __typename: 'EditControlInitial', edit_tweet_ids: [id] },
    legacy: { conversation_id_str: id, lang: 'en' },
    media_entities2: [],
    mention_entities: [],
    url_entities: [],
    views: { count: '6' },
    ...extra,
  };
}

function collect(raw: Raw) {
  const collector = new ArchiveCollector();
  const id = collectTweet(raw, 'test', collector);
  assert.deepEqual(collector.warnings, []);
  for (const post of collector.posts.values()) PostSchema.parse(post);
  for (const user of collector.users.values()) UserSchema.parse(user);
  for (const media of collector.media.values()) MediaSchema.parse(media);
  return { id, collector, post: id ? collector.posts.get(id)! : undefined };
}

test('relay post: text, entities and visible range come from details and the entity arrays', () => {
  const text = '@a x &amp; y https://t.co/u https://t.co/m';
  const { post } = collect(relayTweet('2132498429716881734', '1', {
    details: { full_text: text, created_at_ms: 1797262220000, display_text_range: [3, 27], hashtag_entities: [], cashtag_entities: [], smarttags: [] },
    mention_entities: [{ id_str: '9', indices: [0, 2], screen_name: 'a' }],
    url_entities: [{ __typename: 'UrlsEntity', display_url: 'e.com', expanded_url: 'https://e.com/', indices: [15, 27], url: 'https://t.co/u' }],
    media_entities2: [{
      __typename: 'ApiMediaEntity', id_str: '77', type: 'photo', indices: [28, 42], expanded_url: 'https://x.com/a/status/1/photo/1',
      media_url_https: 'https://pbs.twimg.com/media/p.jpg', original_info: { width: 640, height: 480 }, ext_media_availability: { status: 'Available' },
    }],
    // `legacy.entities.media` is a stub without indices; it must not be read.
    legacy: { conversation_id_str: '100', lang: 'zh', possibly_sensitive: false, entities: { media: [{ expanded_url: 'https://x.com/a/status/1/photo/1' }] } },
  }));
  assert.equal(post!.createdAt, '2026-12-14T15:30:20Z');
  assert.equal(post!.text!.text, '@a x & y https://t.co/u https://t.co/m');
  assert.deepEqual(post!.text!.visible, [3, 23]);
  assert.deepEqual(post!.text!.entities, [
    { type: 'mention', range: [0, 2], userId: '9' },
    { type: 'url', range: [11, 23], expanded: 'https://e.com/' },
    { type: 'url', range: [24, 38], expanded: 'https://x.com/a/status/1/photo/1' },
  ]);
  assert.deepEqual(post!.mediaIds, ['77']);
  assert.equal(post!.conversationId, '100');
  assert.equal(post!.lang, 'zh');
  assert.equal(post!.sensitive, false);
  assert.deepEqual(post!.counts, { replies: 4, reposts: 5, quotes: 3, likes: 2, bookmarks: 1, views: 6 });
});

test('relay media: media_entities2 maps to the same media record, source user from source_user_results', () => {
  const { collector } = collect(relayTweet('2132498429716881734', '1', {
    media_entities2: [{
      __typename: 'ApiMediaEntity', id_str: '78', type: 'video', indices: [0, 1],
      media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/78/pu/img/v.jpg', original_info: { width: 1920, height: 1080 },
      ext_alt_text: 'alt', source_status_id_str: '55', source_user_results: { result: relayUser('56') },
      sensitive_media_warning: { __typename: 'SensitiveMediaWarning', adult_content: true, other: false },
      features: { all: { tags: [{ __typename: 'ApiMediaEntityTag', user_id: '57', screen_name: 'tagged', type: 'user' }] } },
      video_info: { duration_millis: 1234, variants: [{ content_type: 'video/mp4', bitrate: 256000, url: 'https://video.twimg.com/v.mp4' }] },
    }],
  }));
  assert.deepEqual(collector.media.get('78'), {
    id: '78', type: 'video', url: 'https://pbs.twimg.com/ext_tw_video_thumb/78/pu/img/v.jpg', width: 1920, height: 1080, alt: 'alt',
    tags: [{ userId: '57', handle: 'tagged' }],
    video: { durationMs: 1234, variants: [{ url: 'https://video.twimg.com/v.mp4', type: 'video/mp4', bitrate: 256000 }] },
    sourcePostId: '55', sourceUserId: '56', sensitive: ['adult_content'],
  });
  assert.ok(collector.users.has('56'));
});

test('relay links: quote, nested quote reference, unavailable quote, reply and repost', () => {
  // A quoted post has its own quote twice: as a bare reference and in full as `nested_quoted_tweet_results`.
  const quoted = relayTweet('2132498429716881702', '2', {
    quoted_tweet_results: { rest_id: '2132498429716881703', result: { __typename: 'Tweet', id: globalId('Tweet', '2132498429716881703'), rest_id: '2132498429716881703', core: { user_results: { result: { __typename: 'User', core: { screen_name: 'x' }, rest_id: '3' } } } } },
    nested_quoted_tweet_results: { rest_id: '2132498429716881703', result: relayTweet('2132498429716881703', '3') },
  });
  const { post, collector } = collect(relayTweet('2132498429716881701', '1', {
    quoted_tweet_results: { __typename: 'TweetResults', rest_id: '2132498429716881702', result: quoted },
    legacy: { conversation_id_str: '2132498429716881700', quoted_status_permalink: { expanded: 'https://x.com/u/status/2132498429716881702' } },
    reply_to_results: { __typename: 'TweetResults', rest_id: '2132498429716881700' },
    reply_to_user_results: { rest_id: '4', result: { __typename: 'User', core: { screen_name: 'parent' }, id: globalId('User', '4') } },
  }));
  assert.deepEqual(post!.quote, { postId: '2132498429716881702', url: 'https://x.com/u/status/2132498429716881702' });
  assert.deepEqual(post!.replyTo, { postId: '2132498429716881700', userId: '4', handle: 'parent' });
  assert.deepEqual(collector.posts.get('2132498429716881702')!.quote, { postId: '2132498429716881703' });
  assert.ok(collector.posts.has('2132498429716881703'));

  const blocked = collect(relayTweet('2132498429716881704', '1', {
    quoted_tweet_results: { rest_id: '2132498429716881705', result: { __typename: 'TweetUnavailable', unavailable_reason: 'Blocked' } },
  }));
  assert.deepEqual(blocked.post!.quote, { postId: '2132498429716881705' });

  const repost = collect(relayTweet('2132498429716881706', '1', {
    legacy: { retweeted_status_results: { rest_id: '2132498429716881707', result: relayTweet('2132498429716881707', '2') } },
  }));
  assert.deepEqual(repost.post, { id: '2132498429716881706', authorId: '1', createdAt: '2026-12-14T15:30:20Z', repostOf: '2132498429716881707' });
});

test('full relay post with empty entity arrays still has its text observed', () => {
  const { post } = collect(relayTweet('2132498429716881734', '1'));
  assert.deepEqual(post!.text, { text: 'post 2132498429716881734' });
  const linked = collect(relayTweet('2132498429716881735', '1', {
    details: { full_text: 'see https://t.co/u', created_at_ms: 1797262220000, display_text_range: [0, 18] },
    url_entities: [{ expanded_url: 'https://e.com/', indices: [4, 18], url: 'https://t.co/u' }],
  }));
  assert.deepEqual(linked.post!.text, { text: 'see https://t.co/u', entities: [{ type: 'url', range: [4, 18], expanded: 'https://e.com/' }] });
});

test('relay note tweet keeps the reply prefix of details and the note entities', () => {
  const { post } = collect(relayTweet('2132498429716881734', '1', {
    details: { full_text: '@a short…', created_at_ms: 1797262220000, display_text_range: [3, 9] },
    mention_entities: [{ id_str: '9', indices: [0, 2] }],
    note_tweet: { is_expandable: true, note_tweet_results: { result: {
      __typename: 'NoteTweet', text: 'long text @b',
      entity_set: { hashtags: [], symbols: [], urls: [], user_mentions: [{ id_str: '8', indices: [10, 12] }] },
      richtext: { richtext_tags: [{ from_index: 0, to_index: 4, richtext_types: ['Bold'] }] },
    } } },
  }));
  assert.deepEqual(post!.text, {
    text: '@a long text @b',
    visible: [3, 15],
    entities: [{ type: 'mention', range: [0, 2], userId: '9' }, { type: 'mention', range: [13, 15], userId: '8' }],
    styles: [{ range: [3, 7], styles: ['Bold'] }],
  });
});

test('relay community note and content warning read snake_case fields', () => {
  const { post } = collect({
    __typename: 'TweetWithVisibilityResults',
    media_visibility_results: { blurred_image_interstitial: { title: { text: 'Content warning' }, text: { text: 'Adult content' } } },
    tweet: relayTweet('2132498429716881734', '1', {
      birdwatch_pivot: {
        title: 'Readers added context', destination_url: 'https://x.com/i/birdwatch/n/1',
        note: { rest_id: '2131993110255223268', language: '' },
        subtitle: { text: 'See e.com', entities: [{ from_index: 4, to_index: 9, ref: { __typename: 'TimelineUrl', url: 'https://e.com/' } }] },
      },
    }),
  });
  assert.deepEqual(post!.contentWarning, { title: 'Content warning', text: 'Adult content' });
  assert.deepEqual(post!.communityNote, {
    id: '2131993110255223268', title: 'Readers added context', url: 'https://x.com/i/birdwatch/n/1',
    text: { text: 'See e.com', entities: [{ type: 'url', range: [4, 9], expanded: 'https://e.com/' }] },
  });
});

test('reduced media-grid fragment: time from the post id, no text, no warning', () => {
  const { post } = collect({
    __typename: 'Tweet', id: globalId('Tweet', '2122178701039137144'), rest_id: '2122178701039137144',
    core: { user_results: { result: relayUser('44') } },
    counts: { favorite_count: 9, quote_count: 0, reply_count: 1, retweet_count: 2 },
    details: { full_text: '@nbcsnl lol https://t.co/7v' },
    legacy: {},
    media_entities2: [{ id_str: '2122178695964041216', media_url_https: 'https://pbs.twimg.com/media/g.jpg', original_info: { height: 784, width: 1168 }, type: 'photo' }],
  });
  assert.equal(post!.createdAt, '2026-11-16T04:03:25Z');
  // Without its range and entities the text is not observed: Tweet DB would replace a stored full text with it.
  assert.equal(post!.text, undefined);
  assert.equal(post!.authorId, '44');
  assert.deepEqual(post!.counts, { replies: 1, reposts: 2, quotes: 0, likes: 9 });
  assert.deepEqual(post!.mediaIds, ['2122178695964041216']);
});

test('relay profile user: times, verification, identity label; unsent containers are not reported as null', () => {
  const collector = new ArchiveCollector();
  const id = collectUser({
    __typename: 'User', id: globalId('User', '44196397'),
    core: { name: 'Elon', screen_name: 'elonmusk', created_at_ms: 1243973549042 },
    avatar: { image_url: 'https://pbs.twimg.com/a.jpg' }, banner: { image_url: 'https://pbs.twimg.com/b' },
    location: { location: '' }, privacy: { protected: false }, possibly_sensitive: false,
    profile_bio: { description: 'bio', entities: { description: { urls: [] } } },
    profile_image_shape: 'Circle', profile_metadata: { profile_interstitial_type: '' }, parody_commentary_fan_label: 'None',
    professional: { id: 'UHJvZmVzc2lvbmFs', category: [{ name: 'Media' }] },
    affiliates_highlighted_label: { label: { description: 'X' } },
    identity_profile_labels_highlighted_label: { label: { badge: { url: 'https://pbs.twimg.com/x.jpg' }, description: 'X', url: { url: 'https://twitter.com/X' }, user_label_type: 'BusinessLabel' } },
    relationship_counts: { followers: 10, following: 2 }, tweet_counts: { tweets: 7, media_tweets: 3 },
    verification: { is_blue_verified: true },
  }, 'test', collector, 'profile');
  assert.equal(id, '44196397');
  assert.deepEqual(collector.warnings, []);
  const user = UserSchema.parse(collector.users.get('44196397'));
  assert.equal(user.createdAt, '2009-06-02T20:12:29Z');
  assert.deepEqual(user.verified, { blue: true, type: null });
  assert.deepEqual(user.affiliation, { name: 'X', url: 'https://twitter.com/X', badgeUrl: 'https://pbs.twimg.com/x.jpg', kind: 'BusinessLabel' });
  assert.equal(user.pinnedPostIds, undefined);
  assert.deepEqual(user.professional, { categories: ['Media'] });
  assert.equal(user.website, null);
  assert.deepEqual(user.counts, { followers: 10, following: 2, posts: 7, mediaPosts: 3 });
});

test('relay user: a bio without its entities is not observed, with them it is', () => {
  const collector = new ArchiveCollector();
  collectUser(relayUser('61', { profile_bio: { description: 'see https://t.co/b' } }), 'test', collector);
  collectUser(relayUser('62', { profile_bio: { description: 'see https://t.co/b' } }), 'test', collector, 'profile');
  collectUser(relayUser('63', { profile_bio: { description: 'see https://t.co/b', entities: { description: { urls: [{ expanded_url: 'https://e.com/', indices: [4, 18] }] } } } }), 'test', collector);
  assert.deepEqual(collector.warnings, []);
  assert.equal(collector.users.get('61')!.bio, undefined);
  assert.equal(collector.users.get('62')!.bio, undefined);
  assert.deepEqual(collector.users.get('63')!.bio, { text: 'see https://t.co/b', entities: [{ type: 'url', range: [4, 18], expanded: 'https://e.com/' }] });
});

test('relay profile timeline: wrapper search, snake_case entries, module items, owner id from the global id', () => {
  const parsed = parseTimelineResponse({ data: { user_result_by_screen_name: { result: {
    __typename: 'User', id: globalId('User', '44'),
    profile_user_photo_timeline: { timeline: { instructions: [
      { __typename: 'TimelineAddToModule', module_entry_id: 'grid', module_items: [
        { entry_id: 'grid-tweet-2132498429716881710', item: { content: { __typename: 'TimelineTweet', tweet_results: { result: relayTweet('2132498429716881710', '44') } } } },
      ] },
      { __typename: 'TimelineAddEntries', entries: [
        { entry_id: 'tweet-2132498429716881711', content: { content: { tweet_results: { result: relayTweet('2132498429716881711', '44') } } } },
        { entry_id: 'promoted-tweet-1', content: { content: { promotedMetadata: {}, tweet_results: { result: relayTweet('2132498429716881712', '45') } } } },
        { entry_id: 'cursor-bottom-1', content: { cursor_type: 'Bottom', value: 'next' } },
      ] },
    ] } },
  } } } });
  assert.deepEqual(parsed.meta, { instructionPath: 'data.user_result_by_screen_name.result.profile_user_photo_timeline.timeline.instructions', warnings: [] });
  assert.deepEqual(parsed.postIds, ['2132498429716881710', '2132498429716881711']);
  assert.equal(parsed.bottomCursor, 'next');
  assert.equal(parsed.ownerId, '44');
});

test('single post responses: TweetResultByRestId and ArticleByTweetId', () => {
  const single = parseTweetDetailResponse({ data: { tweet_result_by_rest_id: { rest_id: '2132498429716881734', result: relayTweet('2132498429716881734', '1') } } });
  assert.deepEqual([...single.posts.keys()], ['2132498429716881734']);
  assert.deepEqual(single.meta, { instructionPath: 'data.tweet_result_by_rest_id.result', warnings: [] });

  const article = parseTweetDetailResponse({ data: { tweet_result_by_rest_id: { rest_id: '2130079456899252582', result: {
    __typename: 'Tweet', id: globalId('Tweet', '2130079456899252582'),
    core: { user_results: { result: relayUser('1') } },
    article: { article_results: { result: {
      __typename: 'ArticleEntity', id: globalId('ArticleEntity', '2130070276516012032'), title: 'T', preview_text: 'P',
      metadata: { first_published_at_secs: 1796685492, modified_at_secs: 1796685346 },
      content_state: { blocks: [{ key: 'k', type: 'unstyled', text: 'Hello', data: {}, entity_ranges: [], inline_style_ranges: [{ offset: 0, length: 5, style: 'Bold' }] }], entity_map: [] },
      // Timelines send the cover without `media_id`; its Relay id carries it.
      cover_media_results: { result: { __typename: 'ApiMedia', id: 'QXBpTWVkaWE6DAAFCgABHY+IIZ+W8AAKAAIc4odKKxYwAAAA', media_info: { __typename: 'ApiImage', original_img_url: 'https://pbs.twimg.com/media/c.jpg', original_img_width: 1983, original_img_height: 793 } } },
    } } },
  } } } });
  assert.deepEqual(article.meta.warnings, []);
  const post = PostSchema.parse(article.posts.get('2130079456899252582'));
  assert.equal(post.createdAt, '2026-12-07T23:18:12Z');
  assert.deepEqual(post.article, {
    id: '2130070276516012032', title: 'T', preview: 'P', coverMediaId: '2130070826762301440',
    publishedAt: '2026-12-07T23:18:12Z', modifiedAt: '2026-12-07T23:15:46Z',
    blocks: [{ type: 'unstyled', text: 'Hello', styles: [[0, 5, 'Bold']] }],
  });
  assert.equal(article.media.get('2130070826762301440')?.width, 1983);
});

test('UserByScreenName: the reduced profile yields no record and no warning; the full one is a profile', () => {
  const reduced = parseUserResponse({ data: { user_result_by_screen_name: { result: { __typename: 'User', id: globalId('User', '44'), rest_id: '44', core: { screen_name: 'u' } } } } });
  assert.equal(reduced.users.size, 0);
  assert.deepEqual(reduced.meta.warnings, []);
  const full = parseUserResponse({ data: { user_result_by_screen_name: { result: relayUser('44', { core: { name: 'U', screen_name: 'u', created_at_ms: 1578408013042 } }) } } });
  assert.equal(full.users.get('44')?.createdAt, '2020-01-07T14:40:13Z');
  assert.equal(full.meta.instructionPath, 'data.user_result_by_screen_name.result');
});

test('renamed Relay operations resolve to the records of their old names', () => {
  assert.equal(getSupportedEndpoint('BookmarkTimeline')?.operationName, 'Bookmarks');
  assert.equal(getSupportedEndpoint('likesQuery')?.operationName, 'Likes');
  assert.equal(getSupportedEndpoint('SearchByRawQuery')?.operationName, 'SearchTimeline');
  assert.equal(getSupportedEndpoint('ArticleByTweetId')?.kind, 'tweet-detail');
  assert.equal(getSupportedEndpoint('HomeLatestTimelineQuery')?.operationName, 'HomeLatestTimeline');
  assert.equal(getSupportedEndpoint('constructor'), undefined);
});

test('nested relay quote whose media lacks expanded_url: text not observed (its media link would lose the entity)', () => {
  const text = 'look https://t.co/m';
  const media = { id_str: '7', type: 'photo', media_url_https: 'https://pbs.twimg.com/media/x.jpg', original_info: { width: 10, height: 10 }, indices: [5, 19] };
  const reduced = collect(relayTweet('2122891483904901394', '1', {
    details: { full_text: text, created_at_ms: 1797262220000, display_text_range: [0, 4] },
    media_entities2: [media],
  }));
  assert.equal(reduced.post!.text, undefined);
  assert.deepEqual(reduced.post!.mediaIds, ['7']);
  const full = collect(relayTweet('2122891483904901395', '1', {
    details: { full_text: text, created_at_ms: 1797262220000, display_text_range: [0, 4] },
    media_entities2: [{ ...media, expanded_url: 'https://x.com/user_1/status/2122891483904901395/photo/1' }],
  }));
  assert.deepEqual(full.post!.text, {
    text, visible: [0, 4], entities: [{ type: 'url', range: [5, 19], expanded: 'https://x.com/user_1/status/2122891483904901395/photo/1' }],
  });
});
