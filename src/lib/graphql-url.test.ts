import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isGraphqlUrl, lookupOperation, parseGraphqlUrl } from './graphql-url.ts';

test('parses the old x.com/i/api GraphQL URL', () => {
  assert.deepEqual(parseGraphqlUrl('https://x.com/i/api/graphql/abc/HomeTimeline?variables=%7B%7D'), {
    graphqlId: 'abc', operationName: 'HomeTimeline',
  });
});

test('parses the api.x.com Relay GraphQL URL', () => {
  assert.deepEqual(parseGraphqlUrl('https://api.x.com/graphql/v-bJr1fjwzF5WwK85Z-Tqg/HomeLatestTimelineQuery?variables=%7B%7D'), {
    graphqlId: 'v-bJr1fjwzF5WwK85Z-Tqg', operationName: 'HomeLatestTimelineQuery',
  });
});

test('ignores other URLs', () => {
  assert.equal(isGraphqlUrl('https://x.com/i/api/1.1/jot/client_event.json'), false);
  assert.equal(isGraphqlUrl('https://api.x.com/1.1/onboarding/task.json'), false);
  assert.equal(isGraphqlUrl('https://evil.example/https://api.x.com/graphql/a/B'), false);
});

test('looks operations up with and without the Relay Query suffix', () => {
  const table = new Map([['HomeLatestTimeline', 1], ['Following', 2]]);
  const get = (name: string) => table.get(name);
  assert.equal(lookupOperation('HomeLatestTimeline', get), 1);
  assert.equal(lookupOperation('HomeLatestTimelineQuery', get), 1);
  assert.equal(lookupOperation('FollowingQuery', get), 2);
  assert.equal(lookupOperation('Query', get), undefined);
  assert.equal(lookupOperation('Unknown', get), undefined);
});
