import { ArchiveCollector, collectTweet, collectUser, readTombstone, userIdOf } from '../archive/normalize';
import type { EndpointKind } from './endpoint-support';
import type { ParsedResponse } from './types';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Reads the first present field; the Relay client (2026-12) renamed camelCase timeline fields to snake_case. */
function field(value: unknown, ...names: string[]): unknown {
  if (!isPlainObject(value)) return undefined;
  for (const name of names) {
    if (value[name] !== undefined) return value[name];
  }
  return undefined;
}

interface WalkContext {
  collector: ArchiveCollector;
  /** Top-level post ids in response order; omitted for responses without a meaningful order. */
  orderedIds?: string[];
  seenIds: Set<string>;
  /** Notices shown in place of unavailable posts, by the post id in their entry id. */
  tombstones: Map<string, string>;
  bottomCursor?: string;
}

/** Entry ids end with the post id: `tweet-<id>`, `conversationthread-<root>-tweet-<id>`. */
const TWEET_ENTRY_ID = /(?:^|-)tweet-(\d+)$/;
const COMMUNITY_URL = /\/communities\/(\d+)(?:[/?#]|$)/;

/**
 * Names the community of a collected post. The tweet only carries the
 * community id; its name arrives with the timeline item's social context.
 */
function nameCommunity(postId: string, socialContext: unknown, ctx: WalkContext): void {
  if (!isPlainObject(socialContext) || field(socialContext, 'contextType', 'context_type') !== 'Community') return;
  const post = ctx.collector.posts.get(postId);
  const landingUrl = field(field(socialContext, 'landingUrl', 'landing_url'), 'url');
  const id = typeof landingUrl === 'string' ? COMMUNITY_URL.exec(landingUrl)?.[1] : undefined;
  const name = typeof socialContext.text === 'string' ? socialContext.text.trim() : '';
  if (post?.community && post.community.id === id && name) post.community.name = name;
}

/** Collects one timeline item; promoted items (ads) are skipped entirely. */
function walkItemContent(itemContent: unknown, entryId: unknown, path: string, ctx: WalkContext): void {
  if (!isPlainObject(itemContent) || field(itemContent, 'promotedMetadata', 'promoted_metadata') !== undefined) return;

  const result = (itemContent.tweet_results as { result?: unknown } | undefined)?.result;
  if (result === undefined) return;

  const tombstone = readTombstone(result);
  const tombstoneId = typeof entryId === 'string' ? TWEET_ENTRY_ID.exec(entryId)?.[1] : undefined;
  if (tombstone && tombstoneId) ctx.tombstones.set(tombstoneId, tombstone);

  const postId = collectTweet(result, `${path}.tweet_results.result`, ctx.collector);
  if (postId) nameCommunity(postId, field(itemContent, 'socialContext', 'social_context'), ctx);
  if (!postId || !ctx.orderedIds || ctx.seenIds.has(postId)) return;
  ctx.seenIds.add(postId);
  ctx.orderedIds.push(postId);
}

/** Item content: `itemContent` in the old client, `content` in the Relay client. */
function itemContentKey(container: unknown): 'itemContent' | 'content' {
  return field(container, 'itemContent') !== undefined ? 'itemContent' : 'content';
}

function walkModuleItem(item: unknown, path: string, ctx: WalkContext): void {
  const inner = field(item, 'item');
  const key = itemContentKey(inner);
  walkItemContent(field(inner, key), field(item, 'entryId', 'entry_id'), `${path}.item.${key}`, ctx);
}

function walkEntry(entry: unknown, path: string, ctx: WalkContext): void {
  const content = field(entry, 'content');
  if (!isPlainObject(content)) return;
  if (field(content, 'cursorType', 'cursor_type') === 'Bottom' && typeof content.value === 'string') ctx.bottomCursor = content.value;

  const key = itemContentKey(content);
  walkItemContent(content[key], field(entry, 'entryId', 'entry_id'), `${path}.content.${key}`, ctx);
  if (Array.isArray(content.items)) {
    for (const [index, item] of content.items.entries()) {
      walkModuleItem(item, `${path}.content.items[${index}]`, ctx);
    }
  }
}

function walkInstruction(instruction: unknown, path: string, ctx: WalkContext): void {
  if (!isPlainObject(instruction)) return;

  if (Array.isArray(instruction.entries)) {
    for (const [index, entry] of instruction.entries.entries()) {
      walkEntry(entry, `${path}.entries[${index}]`, ctx);
    }
  }
  if (instruction.entry !== undefined) {
    walkEntry(instruction.entry, `${path}.entry`, ctx);
  }
  const moduleKey = Array.isArray(instruction.moduleItems) ? 'moduleItems' : 'module_items';
  const moduleItems = instruction[moduleKey];
  if (Array.isArray(moduleItems)) {
    for (const [index, item] of moduleItems.entries()) {
      walkModuleItem(item, `${path}.${moduleKey}[${index}]`, ctx);
    }
  }
}

interface Found {
  path: string;
  value: unknown;
  /** Objects on the way from `data` to the value, outermost first. */
  ancestors: Record<string, unknown>[];
}

interface Candidate {
  path: string;
  read: (response: any) => unknown;
}

/** Paths of the 2026-10 web client, tried first so their `instructionPath` stays as it was. */
const TIMELINE_INSTRUCTION_CANDIDATES: Candidate[] = [
  { path: 'data.user.result.timeline.timeline.instructions', read: (r) => r?.data?.user?.result?.timeline?.timeline?.instructions },
  { path: 'data.home.home_timeline_urt.instructions', read: (r) => r?.data?.home?.home_timeline_urt?.instructions },
  { path: 'data.bookmark_timeline_v2.timeline.instructions', read: (r) => r?.data?.bookmark_timeline_v2?.timeline?.instructions },
  { path: 'data.search_by_raw_query.search_timeline.timeline.instructions', read: (r) => r?.data?.search_by_raw_query?.search_timeline?.timeline?.instructions },
];

const TWEET_DETAIL_INSTRUCTION_CANDIDATES: Candidate[] = [
  { path: 'data.threaded_conversation_with_injections_v2.instructions', read: (r) => r?.data?.threaded_conversation_with_injections_v2?.instructions },
];

const USER_CANDIDATES: Candidate[] = [
  { path: 'data.user.result', read: (r) => r?.data?.user?.result },
  { path: 'data.user_result_by_screen_name.result', read: (r) => r?.data?.user_result_by_screen_name?.result },
];

const TWEET_TYPENAMES = new Set(['Tweet', 'TweetWithVisibilityResults', 'TweetTombstone', 'TweetUnavailable']);
const USER_TYPENAMES = new Set(['User', 'UserUnavailable']);
/** Deep enough for `data.user_result_by_rest_id.result.favorites_by_time_timeline_v2.timeline.instructions`. */
const SEARCH_DEPTH = 6;

function findCandidate(json: unknown, candidates: Candidate[], accept: (value: unknown) => boolean): Found | undefined {
  for (const candidate of candidates) {
    const value = candidate.read(json);
    if (accept(value)) return { path: candidate.path, value, ancestors: ancestorsOf(json, candidate.path) };
  }
  return undefined;
}

function ancestorsOf(json: unknown, path: string): Record<string, unknown>[] {
  const ancestors: Record<string, unknown>[] = [];
  let current: unknown = json;
  for (const key of path.split('.').slice(0, -1)) {
    current = isPlainObject(current) ? current[key] : undefined;
    if (!isPlainObject(current)) break;
    ancestors.push(current);
  }
  return ancestors.slice(1);
}

/**
 * Searches `data` breadth first, through objects only (never into arrays, so not into timeline entries), for the
 * shallowest field the test accepts. The Relay client nests each operation's timeline under its own field
 * (`user_result_by_screen_name.result.profile_user_originals_timeline.timeline.instructions`), so operations
 * without a sample still have a good chance of being found.
 */
function searchData(json: unknown, accept: (value: unknown, key: string) => boolean, maxDepth = SEARCH_DEPTH): Found | undefined {
  const data = isPlainObject(json) ? json.data : undefined;
  if (!isPlainObject(data)) return undefined;
  let level: Array<{ node: Record<string, unknown>; path: string; ancestors: Record<string, unknown>[] }> = [{ node: data, path: 'data', ancestors: [] }];
  for (let depth = 0; depth < maxDepth && level.length > 0; depth += 1) {
    const next: typeof level = [];
    for (const { node, path, ancestors } of level) {
      for (const [key, value] of Object.entries(node)) {
        if (accept(value, key)) return { path: `${path}.${key}`, value, ancestors: [...ancestors, node].slice(1) };
        if (isPlainObject(value)) next.push({ node: value, path: `${path}.${key}`, ancestors: [...ancestors, node] });
      }
    }
    level = next;
  }
  return undefined;
}

const isInstructions = (value: unknown, key: string) => key === 'instructions' && Array.isArray(value);
const hasTypename = (names: Set<string>) => (value: unknown) => isPlainObject(value) && typeof value.__typename === 'string' && names.has(value.__typename);

/** The account a timeline belongs to: the nearest `User` around its instructions (`rest_id` or its Relay global id). */
function timelineOwnerId(found: Found | undefined): string | undefined {
  const owner = [...(found?.ancestors ?? [])].reverse().find((node) => node.__typename === 'User');
  return owner ? userIdOf(owner) : undefined;
}

function parseInstructions(json: unknown, candidates: Candidate[], label: string, ordered: boolean, observedAt?: string, allowSingleTweet = false): TimelineParsedResponse {
  const collector = new ArchiveCollector(observedAt);
  const ctx: WalkContext = { collector, orderedIds: ordered ? [] : undefined, seenIds: new Set(), tombstones: new Map() };
  const found = findCandidate(json, candidates, Array.isArray) ?? searchData(json, isInstructions);
  // A single post response (`TweetResultByRestId`) has the post itself instead of a timeline.
  const single = !found && allowSingleTweet ? searchData(json, (value, key) => key === 'result' && hasTypename(TWEET_TYPENAMES)(value), 3) : undefined;

  if (found) {
    for (const [index, instruction] of (found.value as unknown[]).entries()) {
      walkInstruction(instruction, `${found.path}[${index}]`, ctx);
    }
  } else if (single) {
    collectTweet(single.value, single.path, collector, undefined, { restId: single.ancestors[single.ancestors.length - 1]?.rest_id });
  } else {
    collector.warn(label, isPlainObject(json) ? 'no instructions found at known paths' : 'response was not an object');
  }

  // A reply whose parent X no longer serves keeps the notice shown in its place.
  for (const post of collector.posts.values()) {
    const tombstone = post.replyTo && ctx.tombstones.get(post.replyTo.postId);
    if (tombstone) post.replyTo!.tombstone = tombstone;
  }

  return {
    users: collector.users,
    posts: collector.posts,
    media: collector.media,
    postIds: ctx.orderedIds ?? [],
    bottomCursor: ctx.bottomCursor,
    ownerId: timelineOwnerId(found),
    meta: { instructionPath: (found ?? single)?.path ?? null, warnings: collector.warnings },
  };
}

export interface TimelineParsedResponse extends ParsedResponse {
  /** Top-level posts in timeline order. */
  postIds: string[];
  /** Requests the page below this one. */
  bottomCursor?: string;
  /**
   * The account whose timeline this is, when the response nests the timeline in a `User` (profile timelines of the
   * Relay client, which are requested by `screenName` rather than `userId`).
   */
  ownerId?: string;
}

export function parseTimelineResponse(json: unknown, observedAt?: string): TimelineParsedResponse {
  return parseInstructions(json, TIMELINE_INSTRUCTION_CANDIDATES, 'timeline', true, observedAt);
}

export function parseTweetDetailResponse(json: unknown, observedAt?: string): ParsedResponse {
  return parseInstructions(json, TWEET_DETAIL_INSTRUCTION_CANDIDATES, 'tweet detail', false, observedAt, true);
}

/**
 * Parses a profile request (`UserByScreenName`). Unavailable accounts, such as
 * suspended ones, come without an id and yield no record. The Relay client
 * first requests a reduced profile (`withIdentity: false`, without the name),
 * then the full one; the reduced one yields no record either.
 */
export function parseUserResponse(json: unknown, observedAt?: string): ParsedResponse {
  const collector = new ArchiveCollector(observedAt);
  const found = findCandidate(json, USER_CANDIDATES, hasTypename(USER_TYPENAMES))
    ?? searchData(json, (value, key) => key === 'result' && hasTypename(USER_TYPENAMES)(value), 2);
  const result = found?.value as Record<string, unknown> | undefined;
  const reduced = result?.__typename === 'User'
    && (result.core as Record<string, unknown> | undefined)?.name === undefined
    && (result.legacy as Record<string, unknown> | undefined)?.name === undefined;
  if (result?.__typename === 'User' && !reduced) collectUser(result, found!.path, collector, 'profile');
  else if (!found) collector.warn('user', 'no user at data.user.result or data.user_result_by_screen_name.result');

  return {
    users: collector.users,
    posts: collector.posts,
    media: collector.media,
    meta: { instructionPath: result?.__typename === 'User' ? found!.path : null, warnings: collector.warnings },
  };
}

/** Parses a response of a supported operation by its kind. */
export function parseEndpointResponse(kind: EndpointKind, json: unknown, observedAt?: string): ParsedResponse | TimelineParsedResponse {
  if (kind === 'tweet-detail') return parseTweetDetailResponse(json, observedAt);
  if (kind === 'user') return parseUserResponse(json, observedAt);
  return parseTimelineResponse(json, observedAt);
}
