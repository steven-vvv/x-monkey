import { lookupOperation } from './graphql-url';

export type EndpointKind = 'timeline' | 'tweet-detail' | 'user';

export interface EndpointSupportRecord {
  operationName: string;
  kind: EndpointKind;
  /**
   * `user` timelines belong to the profile in `variables.userId`, `query` ones
   * to the search in `variables.rawQuery`; `global` ones are a single list.
   */
  scope?: 'user' | 'global' | 'query';
  /**
   * New pages land on top (home feeds) instead of being appended; a page
   * requested with the bottom cursor of an earlier one still goes below it.
   */
  prepend?: boolean;
  /** The boolean variable that selects the operation's `popular` list. */
  popularVariable?: string;
}

/** GraphQL operations captured into the in-memory database (2026-10 web client). */
export const SUPPORTED_ENDPOINTS = [
  { operationName: 'TweetDetail', kind: 'tweet-detail' },
  // A single post (Relay client, 2026-12): entities only, like TweetDetail, without an ordered list.
  { operationName: 'TweetResultByRestId', kind: 'tweet-detail' },
  { operationName: 'HomeTimeline', kind: 'timeline', scope: 'global', prepend: true },
  // The Following feed: POST requests; `enableRanking` is its Popular sort, Recent otherwise.
  { operationName: 'HomeLatestTimeline', kind: 'timeline', scope: 'global', prepend: true, popularVariable: 'enableRanking' },
  { operationName: 'Bookmarks', kind: 'timeline', scope: 'global' },
  // Likes are private since 2024: the list always belongs to the signed-in account.
  { operationName: 'Likes', kind: 'timeline', scope: 'global' },
  { operationName: 'UserOriginalsTimeline', kind: 'timeline', scope: 'user', popularVariable: 'sortByMostLiked' },
  { operationName: 'UserTweetsAndReplies', kind: 'timeline', scope: 'user', popularVariable: 'sortByMostLiked' },
  { operationName: 'UserHighlightsTweets', kind: 'timeline', scope: 'user', popularVariable: 'sortByMostLiked' },
  { operationName: 'UserRepliesTimeline', kind: 'timeline', scope: 'user' },
  { operationName: 'UserRepostsTimeline', kind: 'timeline', scope: 'user' },
  { operationName: 'UserArticlesTweets', kind: 'timeline', scope: 'user' },
  { operationName: 'UserVideoTimeline', kind: 'timeline', scope: 'user' },
  { operationName: 'UserPhotoTimeline', kind: 'timeline', scope: 'user' },
  { operationName: 'SearchTimeline', kind: 'timeline', scope: 'query' },
  // The profile header request; it adds the account's record without posts.
  { operationName: 'UserByScreenName', kind: 'user' },
] as const satisfies readonly EndpointSupportRecord[];

export type SupportedEndpoint = (typeof SUPPORTED_ENDPOINTS)[number];
export type SupportedTimelineOperationName = Extract<SupportedEndpoint, { kind: 'timeline' }>['operationName'];

/**
 * Operations the Relay web client (2026-12-14) renamed, mapped to the record of the old name. The record keeps the old
 * name, which keys stored lists (`Bookmarks`, `Likes`, `SearchTimeline#<product>`) and feature routes.
 */
export const ENDPOINT_ALIASES: Readonly<Record<string, SupportedEndpoint['operationName']>> = {
  BookmarkTimeline: 'Bookmarks',
  likesQuery: 'Likes',
  SearchByRawQuery: 'SearchTimeline',
  // The full article of a post; the same `tweet_result_by_rest_id` wrapper as TweetResultByRestId.
  ArticleByTweetId: 'TweetResultByRestId',
};

const endpointsByName = new Map<string, EndpointSupportRecord>(SUPPORTED_ENDPOINTS.map((item) => [item.operationName, item]));

/**
 * Accepts the Relay names too: a `Query` suffix (`HomeLatestTimelineQuery`) and the renamed operations in
 * `ENDPOINT_ALIASES`; the record keeps the old name, which keys stored lists.
 */
export function getSupportedEndpoint(operationName: string): EndpointSupportRecord | undefined {
  return lookupOperation(operationName, (name) => endpointsByName.get(Object.prototype.hasOwnProperty.call(ENDPOINT_ALIASES, name) ? ENDPOINT_ALIASES[name] : name));
}

/**
 * Identifies one ordered list. An operation serves several lists when a
 * variable selects one: `popular` for its `popularVariable` (the
 * `?sort=popular` profile views, the Popular sort of the Following feed) and
 * the search `product` (`Top`, `Latest`, `Media`).
 */
export function getTimelineNamespace(operationName: string, variant?: string): string {
  return variant ? `${operationName}#${variant}` : operationName;
}
