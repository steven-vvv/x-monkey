import { shallowRef } from 'vue';
import { onXhrCapture, type CapturedXhr } from './fetch-interceptor';
import { getDbUser } from './db-service';
import {
  followListKey, followListKind, mergeFollowPage, parseFollowPage, profileHandleFromPageUrl, type FollowList,
} from './follow-list';

export type { FollowList, FollowListKind } from './follow-list';

/**
 * Following / follower lists collected while the user scrolls a profile's list page. Memory only, local only: nothing
 * here reaches the archive or Tweet DB, and it resets with the page.
 */
export const followLists = shallowRef<FollowList[]>([]);

function readOwnerId(url: string, body: string | null): string | null {
  try {
    const variables = new URL(url).searchParams.get('variables') ?? (body ? JSON.stringify(JSON.parse(body)?.variables) : null);
    const id = variables ? (JSON.parse(variables) as { userId?: unknown }).userId : undefined;
    return typeof id === 'string' && id ? id : typeof id === 'number' ? String(id) : null;
  } catch {
    return null;
  }
}

function ingest(capture: CapturedXhr): void {
  const kind = followListKind(capture.operationName);
  if (!kind || capture.status !== 200) return;
  let page;
  try {
    page = parseFollowPage(JSON.parse(capture.responseBody));
  } catch {
    return;
  }
  if (!page) return;
  // The Relay client (2026-12) requests the lists by `screenName`; the response names the owner then.
  const ownerId = readOwnerId(capture.url, capture.requestBody) ?? page.ownerId;
  if (!ownerId) return;

  const key = followListKey(kind, ownerId);
  const current = followLists.value.find((list) => list.key === key);
  const ownerHandle = profileHandleFromPageUrl(capture.pageUrl) || getDbUser(ownerId)?.handle || '';
  const next = mergeFollowPage(current, { kind, ownerId, ownerHandle }, page, capture.timestamp);
  followLists.value = current
    ? followLists.value.map((list) => (list.key === key ? next : list))
    : [...followLists.value, next];
}

let unsubscribe: (() => void) | null = null;

/** Starts collecting; called once at startup because the pages load as the user scrolls, with or without the panel open. */
export function startFollowListCapture(): void {
  if (unsubscribe) return;
  unsubscribe = onXhrCapture(ingest);
}

export function getFollowList(key: string): FollowList | undefined {
  return followLists.value.find((list) => list.key === key);
}

export function clearFollowList(key: string): void {
  followLists.value = followLists.value.filter((list) => list.key !== key);
}

export function clearFollowLists(): void {
  followLists.value = [];
}
