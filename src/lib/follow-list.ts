/**
 * Following / followers lists seen on a profile's 正在关注 / 关注者 pages: parsing of one GraphQL page, merging pages into
 * an ordered, deduplicated list and the CSV export. Pure functions (no GM or Vue imports) so they run under `tsx --test`.
 *
 * The list is local only. It is not part of the archive model: the record keeps the few account fields the CSV needs.
 */

import { lookupOperation } from './graphql-url';

export type FollowListKind = 'following' | 'followers' | 'verified-followers' | 'followers-you-know';

/**
 * GraphQL operations of the profile list pages, 2026-11 web client; all return `data.user.result.timeline.timeline`.
 * The Relay client (2026-12-14) renamed them (`FOLLOW_OPERATION_ALIASES`), requests them by `screenName` instead of
 * `userId` and nests the timeline under `data.user_result_by_screen_name.result.<kind>_timeline`.
 */
export const FOLLOW_OPERATIONS: Readonly<Record<string, FollowListKind>> = {
  Following: 'following',
  Followers: 'followers',
  BlueVerifiedFollowers: 'verified-followers',
  FollowersYouKnow: 'followers-you-know',
};

/** Relay (2026-12-14) names of the list operations. */
export const FOLLOW_OPERATION_ALIASES: Readonly<Record<string, keyof typeof FOLLOW_OPERATIONS>> = {
  followingQuery: 'Following',
  followersQuery: 'Followers',
  verifiedFollowersQuery: 'BlueVerifiedFollowers',
  // 共同关注 (/followers_you_follow), timeline under `friends_following_timeline`.
  followersYouFollowQuery: 'FollowersYouKnow',
};

/** The list kind of an operation, old or Relay name (a bare `Query` suffix included). */
export function followListKind(operationName: string): FollowListKind | undefined {
  const lookup = (name: string): FollowListKind | undefined => {
    const target = Object.prototype.hasOwnProperty.call(FOLLOW_OPERATION_ALIASES, name) ? FOLLOW_OPERATION_ALIASES[name] : name;
    return Object.prototype.hasOwnProperty.call(FOLLOW_OPERATIONS, target) ? FOLLOW_OPERATIONS[target] : undefined;
  };
  return lookupOperation(operationName, lookup);
}

export interface FollowUser {
  id: string;
  /** Empty for an unavailable account (suspended, deactivated, ...). */
  handle: string;
  name: string;
  protected: boolean | null;
  verifiedBlue: boolean | null;
  followers: number | null;
  following: number | null;
  posts: number | null;
  /** The account creation time as sent by X (`Sun Jun 02 00:26:10 +0000 2019`). */
  createdAt: string;
  /** Set when the entry is a placeholder X sends for an account it does not show, e.g. `Suspended`. */
  unavailableReason: string;
}

export interface FollowPage {
  /** In the order X sent them; may repeat an id. */
  users: FollowUser[];
  /** The value of the bottom cursor entry, if any. */
  bottomCursor: string | null;
  /** The page says nothing follows it: a closing bottom cursor (`0|...`), a bottom terminator or no bottom cursor at all. */
  reachedEnd: boolean;
  /**
   * The account whose list this is, from the user that wraps the timeline. The Relay client requests the lists by
   * `screenName`, so this is the only numeric id it gives.
   */
  ownerId?: string;
}

export interface FollowList {
  /** `<kind>:<owner user id>` */
  key: string;
  kind: FollowListKind;
  ownerId: string;
  /** The profile handle, empty when it was never seen; the owner id is shown instead. */
  ownerHandle: string;
  users: FollowUser[];
  reachedEnd: boolean;
  updatedAt: number;
}

// ---- parsing ----

type Raw = Record<string, unknown>;

function obj(value: unknown): Raw | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Raw : undefined;
}

function str(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function bool(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function read(node: unknown, ...path: string[]): unknown {
  let current: unknown = node;
  for (const key of path) {
    current = obj(current)?.[key];
    if (current === undefined) return undefined;
  }
  return current;
}

/** The key of a Relay global id `base64("User:<id>")` (2026-12 client, which leaves `rest_id` out of some nodes). */
function relayUserId(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  try {
    const decoded = atob(value);
    return /^User:\d+$/.test(decoded) ? decoded.slice(5) : undefined;
  } catch {
    return undefined;
  }
}

/** Relay times are epoch milliseconds; whole seconds like X's own `created_at`. */
function msToIso(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Date(Math.floor(value / 1000) * 1000).toISOString().replace('.000Z', 'Z')
    : undefined;
}

/** First `instructions` array under `data`, breadth first through objects (Relay nests it under a per-operation field). */
function findInstructions(json: unknown): unknown[] | undefined {
  const known = read(json, 'data', 'user', 'result', 'timeline', 'timeline', 'instructions');
  if (Array.isArray(known)) return known;
  let level = [obj(read(json, 'data'))].filter((node): node is Raw => !!node);
  for (let depth = 0; depth < 6 && level.length > 0; depth += 1) {
    const next: Raw[] = [];
    for (const node of level) {
      for (const [key, value] of Object.entries(node)) {
        if (key === 'instructions' && Array.isArray(value)) return value;
        const child = obj(value);
        if (child) next.push(child);
      }
    }
    level = next;
  }
  return undefined;
}

/** The id of the user wrapping the list timeline (old: `data.user.result`, Relay: `data.user_result_by_*.result`). */
function listOwnerId(json: unknown): string | undefined {
  for (const field of ['user', 'user_result_by_screen_name', 'user_result_by_rest_id']) {
    const owner = obj(read(json, 'data', field, 'result'));
    const id = owner ? str(owner.rest_id) ?? relayUserId(owner.id) : undefined;
    if (id) return id;
  }
  return undefined;
}

/** Fields moved from `legacy` to dedicated containers in 2026; read the new place first, then the old one. */
function parseUserNode(node: Raw, entryId: string | undefined): FollowUser | null {
  const legacy = obj(node.legacy);
  const id = str(node.rest_id) ?? relayUserId(node.id) ?? entryId;
  if (!id) return null;
  if (node.__typename === 'UserUnavailable') {
    return {
      id, handle: '', name: '', protected: null, verifiedBlue: null, followers: null, following: null, posts: null,
      createdAt: '', unavailableReason: str(node.reason) ?? str(node.unavailable_message) ?? 'Unavailable',
    };
  }
  return {
    id,
    handle: str(read(node, 'core', 'screen_name')) ?? str(legacy?.screen_name) ?? '',
    name: str(read(node, 'core', 'name')) ?? str(legacy?.name) ?? '',
    protected: bool(read(node, 'privacy', 'protected')) ?? bool(legacy?.protected),
    verifiedBlue: bool(node.is_blue_verified) ?? bool(read(node, 'verification', 'is_blue_verified')),
    followers: num(read(node, 'relationship_counts', 'followers')) ?? num(legacy?.followers_count),
    following: num(read(node, 'relationship_counts', 'following')) ?? num(legacy?.friends_count),
    posts: num(read(node, 'tweet_counts', 'tweets')) ?? num(legacy?.statuses_count),
    createdAt: str(read(node, 'core', 'created_at')) ?? str(legacy?.created_at) ?? msToIso(read(node, 'core', 'created_at_ms')) ?? '',
    unavailableReason: '',
  };
}

/**
 * Reads one response of a list operation. Returns `null` when it has no timeline at all (an error response, another
 * shape), so a caller can tell "empty page" (`users: []`) from "not a list".
 */
export function parseFollowPage(json: unknown): FollowPage | null {
  const instructions = findInstructions(json);
  if (!instructions) return null;
  const ownerId = listOwnerId(json);

  const users: FollowUser[] = [];
  let bottomCursor: string | null = null;
  let terminated = false;
  for (const instruction of instructions) {
    const item = obj(instruction);
    if (!item) continue;
    if ((item.type ?? item.__typename) === 'TimelineTerminateTimeline' && item.direction === 'Bottom') terminated = true;
    const entries = Array.isArray(item.entries) ? item.entries : [];
    for (const entry of entries) {
      const entryId = str(read(entry, 'entryId')) ?? str(read(entry, 'entry_id'));
      const content = obj(read(entry, 'content'));
      if (!content) continue;
      if ((content.cursorType ?? content.cursor_type) === 'Bottom') {
        bottomCursor = str(content.value) ?? bottomCursor;
        continue;
      }
      // Item content is `itemContent` in the old client and `content` in the Relay client.
      let result = obj(read(content, 'itemContent', 'user_results', 'result')) ?? obj(read(content, 'content', 'user_results', 'result'));
      // Accounts behind a visibility rule come as `UserWithVisibilityResults { user }`.
      if (result && !result.rest_id && obj(result.user)) result = obj(result.user);
      if (!result) continue;
      const user = parseUserNode(result, entryId?.startsWith('user-') ? entryId.slice(5) : undefined);
      if (user) users.push(user);
    }
  }
  return {
    users,
    bottomCursor,
    reachedEnd: terminated || bottomCursor === null || bottomCursor.startsWith('0|'),
    ...(ownerId ? { ownerId } : {}),
  };
}

// ---- merging ----

export function followListKey(kind: FollowListKind, ownerId: string): string {
  return `${kind}:${ownerId}`;
}

/**
 * Adds a page to a list (a new one when `list` is undefined). A user already in the list keeps its place and takes the
 * newer record; the end flag, once reached, stays until the list is cleared. Returns a new list, `list` is not changed.
 */
export function mergeFollowPage(
  list: FollowList | undefined,
  base: { kind: FollowListKind; ownerId: string; ownerHandle: string },
  page: FollowPage,
  now: number,
): FollowList {
  const users = list ? list.users.slice() : [];
  const positions = new Map<string, number>(users.map((user, index) => [user.id, index]));
  for (const user of page.users) {
    const at = positions.get(user.id);
    if (at === undefined) {
      positions.set(user.id, users.length);
      users.push(user);
    } else {
      users[at] = user;
    }
  }
  return {
    key: followListKey(base.kind, base.ownerId),
    kind: base.kind,
    ownerId: base.ownerId,
    ownerHandle: list?.ownerHandle || base.ownerHandle,
    users,
    reachedEnd: (list?.reachedEnd ?? false) || page.reachedEnd,
    updatedAt: now,
  };
}

/** `/<handle>/following` and the like; the handle of the profile whose list the page shows. */
const LIST_PAGE_RE = /^\/([A-Za-z0-9_]{1,15})\/(?:following|followers|verified_followers|followers_you_follow)\/?$/;

export function profileHandleFromPageUrl(pageUrl: string): string {
  try {
    return LIST_PAGE_RE.exec(new URL(pageUrl).pathname)?.[1] ?? '';
  } catch {
    return '';
  }
}

// ---- CSV ----

export const FOLLOW_CSV_HEADER = [
  'order', 'user_id', 'handle', 'name', 'protected', 'verified_blue', 'followers', 'following', 'posts', 'created_at',
  'unavailable_reason',
] as const;

const BOM = '﻿';

/**
 * RFC 4180 quoting. A text field that a spreadsheet would run as a formula (`=`, `+`, `-`, `@`, tab, CR first) gets a
 * leading apostrophe; display names are chosen by the accounts, so this is untrusted text.
 */
export function csvField(value: string, text = false): string {
  let out = value;
  if (text && /^[=+\-@\t\r]/.test(out)) out = `'${out}`;
  return /[",\r\n]/.test(out) ? `"${out.replace(/"/g, '""')}"` : out;
}

/** `Sun Jun 02 00:26:10 +0000 2019` -> `2019-06-02T00:26:10Z`; text that is not a date is kept as it is. */
export function formatCreatedAt(value: string): string {
  if (!value) return '';
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : new Date(time).toISOString().replace('.000Z', 'Z');
}

function cell(value: number | boolean | null): string {
  return value === null ? '' : String(value);
}

/** UTF-8 BOM, a header and one CRLF-terminated row per user in list order. */
export function buildFollowCsv(users: readonly FollowUser[]): string {
  const lines: string[] = [FOLLOW_CSV_HEADER.join(',')];
  users.forEach((user, index) => {
    lines.push([
      String(index + 1),
      user.id,
      csvField(user.handle),
      csvField(user.name, true),
      cell(user.protected),
      cell(user.verifiedBlue),
      cell(user.followers),
      cell(user.following),
      cell(user.posts),
      csvField(formatCreatedAt(user.createdAt)),
      csvField(user.unavailableReason),
    ].join(','));
  });
  return `${BOM}${lines.join('\r\n')}\r\n`;
}

const FILENAME_PREFIX: Record<FollowListKind, string> = {
  'following': 'following',
  'followers': 'followers',
  'verified-followers': 'verified-followers',
  'followers-you-know': 'followers-you-know',
};

function datestamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

/** `following-<handle>-<yyyymmdd>.csv` in the browser's local date; the owner id stands in for an unknown handle. */
export function followCsvFilename(list: Pick<FollowList, 'kind' | 'ownerId' | 'ownerHandle'>, now: Date): string {
  const who = (list.ownerHandle || list.ownerId).replace(/[^A-Za-z0-9_]/g, '_');
  return `${FILENAME_PREFIX[list.kind]}-${who}-${datestamp(now)}.csv`;
}
