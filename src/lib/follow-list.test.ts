import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildFollowCsv, csvField, followCsvFilename, formatCreatedAt, mergeFollowPage, parseFollowPage,
  profileHandleFromPageUrl, type FollowList, type FollowUser, followListKind,
} from './follow-list.ts';

type Raw = Record<string, any>;

function userEntry(id: string, overrides: Raw = {}): Raw {
  return {
    entryId: `user-${id}`,
    content: {
      entryType: 'TimelineTimelineItem',
      itemContent: {
        itemType: 'TimelineUser',
        user_results: {
          result: {
            __typename: 'User',
            rest_id: id,
            core: { created_at: 'Sun Jun 02 00:26:10 +0000 2019', name: `name ${id}`, screen_name: `h${id}` },
            is_blue_verified: false,
            privacy: { protected: false },
            relationship_counts: { followers: 140, following: 370 },
            tweet_counts: { tweets: 727 },
            ...overrides,
          },
        },
      },
    },
  };
}

const cursor = (type: 'Top' | 'Bottom', value: string): Raw => ({
  entryId: `cursor-${type.toLowerCase()}-1`,
  content: { entryType: 'TimelineTimelineCursor', cursorType: type, value },
});

function response(entries: Raw[], extra: Raw[] = []): Raw {
  return {
    data: { user: { result: { __typename: 'User', timeline: { timeline: { instructions: [
      { type: 'TimelineClearCache' },
      ...extra,
      { type: 'TimelineAddEntries', entries },
    ] } } } } },
  };
}

const base = { kind: 'following', ownerId: '1', ownerHandle: 'me' } as const;

test('parses users from the core / privacy / relationship_counts containers in X order', () => {
  const page = parseFollowPage(response([userEntry('11'), userEntry('12', { is_blue_verified: true }), cursor('Top', '-1|9'), cursor('Bottom', '123|9')]));
  assert.ok(page);
  assert.deepEqual(page.users.map((u) => u.id), ['11', '12']);
  assert.deepEqual(page.users[0], {
    id: '11', handle: 'h11', name: 'name 11', protected: false, verifiedBlue: false, followers: 140, following: 370, posts: 727,
    createdAt: 'Sun Jun 02 00:26:10 +0000 2019', unavailableReason: '',
  });
  assert.equal(page.users[1].verifiedBlue, true);
  assert.equal(page.bottomCursor, '123|9');
  assert.equal(page.reachedEnd, false);
});

test('falls back to the legacy container and keeps unknown numbers empty', () => {
  const node = {
    rest_id: '5',
    legacy: { screen_name: 'old', name: 'Old', protected: true, followers_count: 3, friends_count: 4, statuses_count: 5, created_at: 'Mon Jan 01 00:00:00 +0000 2018' },
  };
  const page = parseFollowPage(response([{ entryId: 'user-5', content: { itemContent: { user_results: { result: node } } } }]));
  assert.deepEqual(page?.users[0], {
    id: '5', handle: 'old', name: 'Old', protected: true, verifiedBlue: null, followers: 3, following: 4, posts: 5,
    createdAt: 'Mon Jan 01 00:00:00 +0000 2018', unavailableReason: '',
  });
});

test('an unavailable account becomes a row with the id from the entry and its reason', () => {
  const entry = { entryId: 'user-77', content: { itemContent: { user_results: { result: { __typename: 'UserUnavailable', reason: 'Suspended' } } } } };
  const page = parseFollowPage(response([entry]));
  assert.equal(page?.users.length, 1);
  assert.equal(page?.users[0].id, '77');
  assert.equal(page?.users[0].unavailableReason, 'Suspended');
  assert.equal(page?.users[0].handle, '');
});

test('end of list: closing cursor, bottom terminator or no bottom cursor', () => {
  assert.equal(parseFollowPage(response([userEntry('1'), cursor('Bottom', '0|55')]))?.reachedEnd, true);
  assert.equal(parseFollowPage(response([userEntry('1'), cursor('Bottom', '9|55')], [{ type: 'TimelineTerminateTimeline', direction: 'Bottom' }]))?.reachedEnd, true);
  assert.equal(parseFollowPage(response([userEntry('1'), cursor('Top', '-1|5')]))?.reachedEnd, true);
  assert.equal(parseFollowPage(response([userEntry('1'), cursor('Bottom', '9|55')], [{ type: 'TimelineTerminateTimeline', direction: 'Top' }]))?.reachedEnd, false);
});

test('not a list: no timeline, error body', () => {
  assert.equal(parseFollowPage({ data: {} }), null);
  assert.equal(parseFollowPage({ errors: [{ message: 'x' }] }), null);
  assert.equal(parseFollowPage(null), null);
  assert.deepEqual(parseFollowPage(response([]))?.users, []);
});

test('merge appends in order, dedupes by id (keeps place, takes the newer record) and keeps the end flag', () => {
  const first = mergeFollowPage(undefined, base, parseFollowPage(response([userEntry('1'), userEntry('2'), cursor('Bottom', '9|1')]))!, 10);
  assert.deepEqual(first.users.map((u) => u.id), ['1', '2']);
  assert.equal(first.reachedEnd, false);
  assert.equal(first.key, 'following:1');

  const second = mergeFollowPage(first, base, parseFollowPage(response([
    userEntry('3'), userEntry('2', { relationship_counts: { followers: 999, following: 1 } }), cursor('Bottom', '0|2'),
  ]))!, 20);
  assert.deepEqual(second.users.map((u) => u.id), ['1', '2', '3']);
  assert.equal(second.users[1].followers, 999);
  assert.equal(second.reachedEnd, true);
  assert.equal(first.users.length, 2, 'the earlier list is not mutated');

  // a refetched first page later does not reset the end flag
  const third = mergeFollowPage(second, { ...base, ownerHandle: '' }, parseFollowPage(response([userEntry('1'), cursor('Bottom', '9|1')]))!, 30);
  assert.equal(third.reachedEnd, true);
  assert.equal(third.ownerHandle, 'me');
  assert.equal(third.users.length, 3);
});

test('profile handle comes from the list page URL only', () => {
  assert.equal(profileHandleFromPageUrl('https://x.com/Steven15911051/following'), 'Steven15911051');
  assert.equal(profileHandleFromPageUrl('https://x.com/abc/verified_followers'), 'abc');
  assert.equal(profileHandleFromPageUrl('https://x.com/abc'), '');
  assert.equal(profileHandleFromPageUrl('nonsense'), '');
});

const user = (overrides: Partial<FollowUser> = {}): FollowUser => ({
  id: '1', handle: 'a', name: 'A', protected: false, verifiedBlue: true, followers: 1, following: 2, posts: 3,
  createdAt: 'Sun Jun 02 00:26:10 +0000 2019', unavailableReason: '', ...overrides,
});

test('CSV: BOM, header, CRLF, order numbers and ISO dates', () => {
  const csv = buildFollowCsv([user(), user({ id: '2', handle: 'b' })]);
  assert.ok(csv.startsWith('﻿order,user_id,handle,name,protected,verified_blue,followers,following,posts,created_at,unavailable_reason\r\n'));
  const rows = csv.slice(1).split('\r\n');
  assert.equal(rows.length, 4);
  assert.equal(rows[1], '1,1,a,A,false,true,1,2,3,2019-06-02T00:26:10Z,');
  assert.ok(rows[2].startsWith('2,2,b,'));
  assert.equal(rows[3], '');
});

test('CSV: quotes, commas and newlines in names; formula-looking names; unavailable rows', () => {
  assert.equal(csvField('plain'), 'plain');
  assert.equal(csvField('a,b'), '"a,b"');
  assert.equal(csvField('say "hi"'), '"say ""hi"""');
  assert.equal(csvField('line1\nline2'), '"line1\nline2"');
  assert.equal(csvField('=SUM(A1)', true), "'=SUM(A1)");
  assert.equal(csvField('@x', true), "'@x");
  assert.equal(csvField('-1', true), "'-1");
  assert.equal(csvField('=x'), '=x');

  const csv = buildFollowCsv([
    user({ name: 'Mr "X", Esq\nII' }),
    user({ id: '9', handle: '', name: '', protected: null, verifiedBlue: null, followers: null, following: null, posts: null, createdAt: '', unavailableReason: 'Suspended' }),
  ]);
  const body = csv.slice(1);
  assert.ok(body.includes('"Mr ""X"", Esq\nII"'));
  assert.ok(body.includes('\r\n2,9,,,,,,,,,Suspended\r\n'));
});

test('formatCreatedAt keeps unparsable text', () => {
  assert.equal(formatCreatedAt(''), '');
  assert.equal(formatCreatedAt('Sun Jun 02 00:26:10 +0000 2019'), '2019-06-02T00:26:10Z');
  assert.equal(formatCreatedAt('not a date'), 'not a date');
});

test('file names: kind, handle and local date; owner id when the handle is unknown', () => {
  const day = new Date(2026, 10, 30, 23, 59);
  const list = (o: Partial<FollowList>) => ({ kind: 'following', ownerId: '42', ownerHandle: 'Steven_1', ...o }) as FollowList;
  assert.equal(followCsvFilename(list({}), day), 'following-Steven_1-20261130.csv');
  assert.equal(followCsvFilename(list({ kind: 'followers' }), day), 'followers-Steven_1-20261130.csv');
  assert.equal(followCsvFilename(list({ ownerHandle: '' }), day), 'following-42-20261130.csv');
});

test('parseFollowPage accepts the Relay (2026-12) shape: nested timeline field, snake_case entries, global ids', () => {
  const page = parseFollowPage({ data: { user_result_by_screen_name: { result: { __typename: 'User', following_timeline: { timeline: { instructions: [
    { __typename: 'TimelineAddEntries', entries: [
      { entry_id: 'user-12', content: { content: { user_results: { result: {
        __typename: 'User', id: btoa('User:12'),
        core: { name: 'Twelve', screen_name: 'twelve', created_at_ms: 1578408013042 },
        privacy: { protected: true }, verification: { is_blue_verified: false },
        relationship_counts: { followers: 3, following: 4 }, tweet_counts: { tweets: 5 },
      } } } } },
      { entry_id: 'cursor-bottom-1', content: { cursor_type: 'Bottom', value: '123|456' } },
    ] },
  ] } } } } } });
  assert.deepEqual(page, {
    users: [{ id: '12', handle: 'twelve', name: 'Twelve', protected: true, verifiedBlue: false, followers: 3, following: 4, posts: 5, createdAt: '2020-01-07T14:40:13Z', unavailableReason: '' }],
    bottomCursor: '123|456',
    reachedEnd: false,
  });
});

test('Relay (2026-12) list operations map to their kinds and name the owner in the response', () => {
  assert.equal(followListKind('Following'), 'following');
  assert.equal(followListKind('followingQuery'), 'following');
  assert.equal(followListKind('followersQuery'), 'followers');
  assert.equal(followListKind('verifiedFollowersQuery'), 'verified-followers');
  assert.equal(followListKind('FollowersYouKnowQuery'), 'followers-you-know');
  assert.equal(followListKind('followersYouFollowQuery'), 'followers-you-know');
  assert.equal(followListKind('toString'), undefined);
  assert.equal(followListKind('UserByScreenName'), undefined);

  const page = parseFollowPage({
    data: {
      user_result_by_screen_name: {
        result: {
          __typename: 'User',
          id: Buffer.from('User:42').toString('base64'),
          following_timeline: { timeline: { instructions: [{ __typename: 'TimelineAddEntries', entries: [] }] } },
        },
      },
    },
  });
  assert.equal(page?.ownerId, '42');
});
