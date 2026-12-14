/**
 * Opt-in check of the following / followers extraction against an xhr-capture dump (dumps/ is not committed).
 *
 *   pnpm exec tsx scripts/verify-follow-lists.ts [dump.json] [reference.csv]
 *
 * Feeds every `Following` / `Followers` record through parse + merge, counts `user_results` entries independently
 * (a raw walk of the JSON, no shared code) and compares both. With a reference CSV (same columns) it also compares
 * the rows, dates normalised.
 */
import { readFileSync } from 'node:fs';
import { buildFollowCsv, followListKind, formatCreatedAt, mergeFollowPage, parseFollowPage, type FollowList } from '../src/lib/follow-list.ts';

const dumpPath = process.argv[2] ?? 'dumps/xhr-capture-20261130-183607-31.json';
const referencePath = process.argv[3];

interface DumpRecord { request: { url: string }; response: { body: unknown } }
const dump = JSON.parse(readFileSync(dumpPath, 'utf8')) as { records: DumpRecord[] };

/** `rest_id`, else the Relay global id `base64("User:<id>")` (Relay leaves `rest_id` out of some nodes). */
function rawUserId(result: Record<string, unknown> | undefined): string {
  if (typeof result?.rest_id === 'string') return result.rest_id;
  const user = result?.user as Record<string, unknown> | undefined;
  if (typeof user?.rest_id === 'string') return user.rest_id;
  const id = typeof result?.id === 'string' ? Buffer.from(result.id, 'base64').toString('latin1') : '';
  return id.startsWith('User:') ? id.slice(5) : String(result?.rest_id);
}

/** Independent count: every `user_results` key anywhere under the response, entries and users by id. */
function rawCount(node: unknown, ids: string[]): void {
  if (Array.isArray(node)) { node.forEach((item) => rawCount(item, ids)); return; }
  if (node === null || typeof node !== 'object') return;
  for (const [key, value] of Object.entries(node)) {
    if (key === 'user_results') ids.push(rawUserId((value as { result?: Record<string, unknown> }).result));
    else rawCount(value, ids);
  }
}

const lists = new Map<string, FollowList>();
let pages = 0;
const rawIds: string[] = [];
/** Raw ids per list key: one dump can hold several lists (正在关注, 关注者, 认证关注者). */
const rawIdsByKey = new Map<string, string[]>();
for (const record of dump.records) {
  const operation = new URL(record.request.url).pathname.split('/').pop() ?? '';
  const kind = followListKind(operation);
  if (!kind) continue;
  pages++;
  const page = parseFollowPage(record.response.body);
  if (!page) { console.error(`page ${pages}: not a list`); process.exitCode = 1; continue; }
  const variables = JSON.parse(new URL(record.request.url).searchParams.get('variables') ?? '{}') as { userId?: string };
  // Relay requests (2026-12) carry `screenName`; the owner id then comes from the response.
  const ownerId = variables.userId ?? page.ownerId;
  if (!ownerId) { console.error(`page ${pages}: no owner id`); process.exitCode = 1; continue; }
  const key = `${kind}:${ownerId}`;
  const pageRaw: string[] = [];
  rawCount(record.response.body, pageRaw);
  rawIds.push(...pageRaw);
  rawIdsByKey.set(key, [...(rawIdsByKey.get(key) ?? []), ...pageRaw]);
  lists.set(key, mergeFollowPage(lists.get(key), { kind, ownerId, ownerHandle: '' }, page, 0));
}

const rawUnique = new Set(rawIds);
console.log(`pages: ${pages}, raw user_results entries: ${rawIds.length} (${rawUnique.size} unique)`);
for (const list of lists.values()) {
  console.log(`${list.key}: ${list.users.length} users, reachedEnd=${list.reachedEnd}`);
  const listRaw = rawIdsByKey.get(list.key) ?? [];
  if (list.users.length !== new Set(listRaw).size) { console.error('MISMATCH with the raw unique count'); process.exitCode = 1; }
  const order = list.users.map((user) => user.id);
  const firstSeen = [...new Set(listRaw)];
  if (order.join() !== firstSeen.join()) { console.error('MISMATCH in order'); process.exitCode = 1; }
}

if (referencePath) {
  const list = [...lists.values()][0];
  const reference = readFileSync(referencePath, 'utf8').replace(/^﻿/, '').trim().split(/\r?\n/);
  const mine = buildFollowCsv(list.users).replace(/^﻿/, '').trim().split('\r\n');
  const normalise = (row: string) => row.replace(/,([A-Z][a-z]{2} [A-Z][a-z]{2} \d{2} [\d:]{8} \+0000 \d{4}),/, (_, date: string) => `,${formatCreatedAt(date)},`);
  let different = 0;
  mine.forEach((row, index) => { if (normalise(reference[index] ?? '') !== row) { if (different++ < 3) console.error(`row ${index}:\n  ${row}\n  ${reference[index]}`); } });
  console.log(`reference rows: ${reference.length}, mine: ${mine.length}, different: ${different}`);
  if (different > 0 || reference.length !== mine.length) process.exitCode = 1;
}
