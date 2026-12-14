import { mergeCapturedArchiveRecord } from './merge';
import {
  ArticleSchema,
  CardSchema,
  MediaSchema,
  PostSchema,
  UserSchema,
  type Article,
  type ArticleBlock,
  type Card,
  type Entity,
  type Instant,
  type Media,
  type Place,
  type Poll,
  type Post,
  type Range,
  type Rect,
  type RichText,
  type TextStyle,
  type User,
} from './model';
import { codePointLength, isValidRange, sliceCodePoints, unescapeXText } from './text';

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function asText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function asCount(value: unknown): number | undefined {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : asNumber(value);
  return number !== undefined && Number.isSafeInteger(number) && number >= 0 ? number : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

function asId(value: unknown): string | undefined {
  return typeof value === 'string' && /^[1-9]\d*$/.test(value) ? value : undefined;
}

function read(value: unknown, ...path: string[]): unknown {
  let current = value;
  for (const key of path) {
    const object = asObject(current);
    if (!object) return undefined;
    current = object[key];
  }
  return current;
}

/** The first defined value among several paths: old (camelCase) and Relay (snake_case) field names. */
function readFirst(value: unknown, ...paths: string[][]): unknown {
  for (const path of paths) {
    const found = read(value, ...path);
    if (found !== undefined) return found;
  }
  return undefined;
}

function decodeBase64(text: string): string | undefined {
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return undefined;
  try {
    return atob(text);
  } catch {
    return undefined;
  }
}

/**
 * Decodes a Relay global id, `base64("<Type>:<key>")` (`VXNlcjo0NDE5NjM5Nw==` is `User:44196397`), into its key
 * when the type matches. The Relay client (2026-12) leaves `rest_id` out of some nodes.
 */
function decodeGlobalId(value: unknown, type: string): string | undefined {
  const decoded = typeof value === 'string' ? decodeBase64(value) : undefined;
  return decoded?.startsWith(`${type}:`) ? decoded.slice(type.length + 1) : undefined;
}

/** The id of a `User` node: `rest_id`, else its Relay global id. */
export function userIdOf(node: unknown): string | undefined {
  return asId(read(node, 'rest_id')) ?? asId(decodeGlobalId(read(node, 'id'), 'User'));
}

/**
 * The media id inside an `ApiMedia` global id. Its key is a Thrift struct whose first member is a struct (field 5)
 * that starts with the media id as an i64 (field 1): `0c 0005 0a 0001 <8 bytes>`. It equals `media_id` where X
 * sends both (ArticleByTweetId), and is the only id of an article cover in timelines.
 */
function decodeApiMediaId(value: unknown): string | undefined {
  const key = decodeGlobalId(value, 'ApiMedia');
  const header = [0x0c, 0x00, 0x05, 0x0a, 0x00, 0x01];
  if (!key || key.length < header.length + 8 || header.some((byte, index) => key.charCodeAt(index) !== byte)) return undefined;
  let id = 0n;
  for (let index = header.length; index < header.length + 8; index += 1) id = (id << 8n) | BigInt(key.charCodeAt(index));
  return asId(id.toString());
}

/** Drops `undefined` fields and empty containers so absent data stays absent. */
function compact<T extends Json>(value: T): T | undefined {
  const result: Json = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    if (Array.isArray(entry) && entry.length === 0) continue;
    if (asObject(entry) && Object.keys(entry as Json).length === 0) continue;
    result[key] = entry;
  }
  return Object.keys(result).length > 0 ? result as T : undefined;
}

function nonEmpty<T>(values: T[]): T[] | undefined {
  return values.length > 0 ? values : undefined;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const X_DATE = /^\w{3} (\w{3}) (\d{2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/;

function formatInstant(milliseconds: number): Instant | undefined {
  if (!Number.isFinite(milliseconds)) return undefined;
  return new Date(milliseconds).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/** Parses X's `Mon Oct 05 05:10:30 +0000 2026`, ISO strings and epoch seconds. */
function toInstant(value: unknown): Instant | undefined {
  if (typeof value === 'number') return formatInstant(value * 1000);
  const text = asText(value)?.trim();
  if (!text) return undefined;

  const match = X_DATE.exec(text);
  if (match) {
    const [, month, day, hours, minutes, seconds, sign, offsetHours, offsetMinutes, year] = match;
    const monthIndex = MONTHS.indexOf(month);
    if (monthIndex < 0) return undefined;
    const offset = (sign === '-' ? -1 : 1) * (Number(offsetHours) * 60 + Number(offsetMinutes));
    return formatInstant(
      Date.UTC(Number(year), monthIndex, Number(day), Number(hours), Number(minutes), Number(seconds)) - offset * 60_000,
    );
  }

  return formatInstant(Date.parse(text));
}

/** Relay times are epoch milliseconds; X's own times have whole seconds, kept so both schemas give the same instant. */
function msToInstant(value: unknown): Instant | undefined {
  const milliseconds = asNumber(value);
  return milliseconds === undefined ? undefined : formatInstant(Math.floor(milliseconds / 1000) * 1000);
}

const SNOWFLAKE_EPOCH_MS = 1288834974657n;

/**
 * The creation time encoded in a post id (snowflake ids, since 2010-11), truncated to the second like X's own
 * `created_at`, which it matched for every post of the 2026-10..12 captures. Only used for the reduced post
 * fragments of the Relay client (media grids, ArticleByTweetId) that carry no time.
 */
function snowflakeInstant(id: string): Instant | undefined {
  const value = BigInt(id);
  if (value < 1n << 36n) return undefined;
  return msToInstant(Number((value >> 22n) + SNOWFLAKE_EPOCH_MS));
}

function toRect(value: unknown): Rect | undefined {
  const rect = [read(value, 'x'), read(value, 'y'), read(value, 'w'), read(value, 'h')].map(asCount);
  return rect.every((part) => part !== undefined) ? rect as Rect : undefined;
}

function toRects(values: unknown): Rect[] | undefined {
  return nonEmpty(asArray(values).map(toRect).filter((rect): rect is Rect => rect !== undefined));
}

function stripSourceHtml(html: string | undefined): string | undefined {
  if (!html) return undefined;
  const match = />([^<]*)</.exec(html);
  return asText((match ? match[1] : html).trim());
}

/** Accumulates archive records from one or more X responses. */
export class ArchiveCollector {
  readonly users = new Map<string, User>();
  readonly posts = new Map<string, Post>();
  readonly media = new Map<string, Media>();
  readonly warnings: string[] = [];

  constructor(private readonly observedAt?: string) {}

  warn(path: string, message: string): void {
    this.warnings.push(`${path}: ${message}`);
  }

  private add<T extends { id: string }>(
    map: Map<string, T>,
    schema: { safeParse(value: unknown): { success: true; data: unknown } | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } } },
    candidate: T,
    path: string,
  ): boolean {
    const result = schema.safeParse(candidate);
    if (!result.success) {
      const issue = result.error.issues[0];
      this.warn(path, `invalid record: ${issue?.message ?? 'unknown'} at ${issue?.path.join('.') || '(root)'}`);
      return false;
    }

    const existing = map.get(candidate.id);
    if (existing) mergeCapturedArchiveRecord(existing as Json, candidate as Json);
    else map.set(candidate.id, candidate);
    return true;
  }

  addUser(user: User, path: string): boolean {
    if (this.observedAt && user.counts) {
      user.countsObservedAt = Object.fromEntries(Object.keys(user.counts).map((key) => [key, this.observedAt]));
    }
    return this.add(this.users, UserSchema, user, path);
  }

  addPost(post: Post, path: string): boolean {
    if (this.observedAt && post.counts) {
      post.countsObservedAt = Object.fromEntries(Object.keys(post.counts).map((key) => [key, this.observedAt]));
    }
    return this.add(this.posts, PostSchema, post, path);
  }

  addMedia(media: Media, path: string): boolean {
    return this.add(this.media, MediaSchema, media, path);
  }
}

// --- Text ---

interface SourceEntities {
  hashtags?: unknown;
  smarttags?: unknown;
  symbols?: unknown;
  urls?: unknown;
  user_mentions?: unknown;
  media?: unknown;
  timestamps?: unknown;
}

function toRange(indices: unknown, mapOffset: (offset: number) => number, length: number): Range | undefined {
  const [start, end] = asArray(indices).map(asCount);
  if (start === undefined || end === undefined) return undefined;
  const range: Range = [mapOffset(start), mapOffset(end)];
  return isValidRange(range, length) ? range : undefined;
}

function collectEntities(source: SourceEntities | undefined, mapOffset: (offset: number) => number, length: number): Entity[] {
  if (!source) return [];
  const entities: Entity[] = [];
  const seen = new Set<string>();
  const push = (entity: Entity | undefined) => {
    if (!entity) return;
    const key = `${entity.type}:${entity.range.join(',')}`;
    if (seen.has(key)) return;
    seen.add(key);
    entities.push(entity);
  };

  for (const item of [...asArray(source.urls), ...asArray(source.media)]) {
    const range = toRange(read(item, 'indices'), mapOffset, length);
    const expanded = asText(read(item, 'expanded_url'));
    if (range && expanded) push({ type: 'url', range, expanded });
  }
  for (const item of asArray(source.user_mentions)) {
    const range = toRange(read(item, 'indices'), mapOffset, length);
    const userId = asId(read(item, 'id_str'));
    if (range && userId) push({ type: 'mention', range, userId });
  }
  for (const item of asArray(source.hashtags)) {
    const range = toRange(read(item, 'indices'), mapOffset, length);
    if (range) push({ type: 'hashtag', range });
  }
  for (const item of asArray(source.symbols)) {
    const range = toRange(read(item, 'indices'), mapOffset, length);
    if (range) push(compact({ type: 'cashtag', range, name: asText(read(item, 'tag', 'info', 'info', 'name')) }) as Entity);
  }
  // Smart tags (seen since 2026-10) mark an asset identifier such as `bitcoin:native`,
  // which X shows as `$BTC`. Without a ticker the text is shown as written.
  for (const item of asArray(source.smarttags)) {
    const range = toRange(read(item, 'indices'), mapOffset, length);
    const ticker = asText(read(item, 'tag', 'info', 'info', 'ticker'));
    if (range && ticker) push(compact({ type: 'cashtag', range, name: asText(read(item, 'tag', 'info', 'info', 'name')), ticker }) as Entity);
  }
  for (const item of asArray(source.timestamps)) {
    const range = toRange(read(item, 'indices'), mapOffset, length);
    if (range) push({ type: 'timestamp', range });
  }

  return entities.sort((left, right) => left.range[0] - right.range[0] || left.range[1] - right.range[1]);
}

function collectStyles(richtext: unknown, offset: number, length: number): TextStyle[] {
  const styles: TextStyle[] = [];
  for (const tag of asArray(read(richtext, 'richtext_tags'))) {
    const from = asCount(read(tag, 'from_index'));
    const to = asCount(read(tag, 'to_index'));
    const names = asArray(read(tag, 'richtext_types')).map(asText).filter((name): name is string => !!name);
    if (from === undefined || to === undefined || names.length === 0) continue;
    const range: Range = [from + offset, to + offset];
    if (isValidRange(range, length)) styles.push({ range, styles: names });
  }
  return styles;
}

function toRichText(text: string, entities: Entity[], visible?: Range, styles: TextStyle[] = []): RichText {
  const length = codePointLength(text);
  return compact({
    text,
    visible: visible && !(visible[0] === 0 && visible[1] === length) ? visible : undefined,
    entities: nonEmpty(entities),
    styles: nonEmpty(styles),
  }) ?? { text };
}

/**
 * Builds the post text. Long posts use the full `note_tweet` text, prefixed
 * with the reply mentions X keeps only in `legacy.full_text`.
 */
function buildPostText(data: Json): RichText | undefined {
  const legacy = asObject(data.legacy);
  const details = asObject(data.details);
  const legacyText = asString(legacy?.full_text);
  // Reduced Relay fragments (media grids) send `details.full_text` without its range and entities, and a quoted
  // post's own quote (`nested_quoted_tweet_results`) sends its media without `expanded_url`, so the media link loses
  // its entity. Tweet DB replaces a stored text as a whole, so such a text is treated as not observed rather than as
  // one without links.
  const relayObserved = Array.isArray(details?.display_text_range)
    && Array.isArray(data.url_entities)
    && Array.isArray(data.mention_entities)
    && asArray(data.media_entities2).every((item) => read(item, 'indices') === undefined || asText(read(item, 'expanded_url')) !== undefined);
  const fullText = legacyText ?? (relayObserved ? asString(details?.full_text) : undefined);
  if (fullText === undefined) return undefined;

  // The Relay client moved the text to `details` and its entities next to it; `legacy.entities.media` is only a stub.
  const sourceEntities: SourceEntities | undefined = legacyText !== undefined
    ? asObject(legacy?.entities) as SourceEntities
    : {
      urls: data.url_entities,
      user_mentions: data.mention_entities,
      hashtags: details?.hashtag_entities,
      symbols: details?.cashtag_entities,
      smarttags: details?.smarttags,
      timestamps: details?.timestamps,
      media: data.media_entities2,
    };
  const unescaped = unescapeXText(fullText);
  const length = codePointLength(unescaped.text);
  const legacyEntities = collectEntities(sourceEntities, unescaped.mapOffset, length);
  const visible = toRange(legacyText !== undefined ? legacy?.display_text_range : details?.display_text_range, unescaped.mapOffset, length);

  const note = asObject(read(data, 'note_tweet', 'note_tweet_results', 'result'));
  const noteText = asString(note?.text);
  if (noteText === undefined) return toRichText(unescaped.text, legacyEntities, visible);

  const prefixLength = visible?.[0] ?? 0;
  const prefix = Array.from(unescaped.text).slice(0, prefixLength).join('');
  const text = prefix + noteText;
  const textLength = prefixLength + codePointLength(noteText);
  const shift = (offset: number) => offset + prefixLength;
  const entities = [
    ...legacyEntities.filter((entity) => entity.range[1] <= prefixLength),
    ...collectEntities(asObject(note?.entity_set) as SourceEntities, shift, textLength),
  ];
  return toRichText(text, entities, prefixLength > 0 ? [prefixLength, textLength] : undefined, collectStyles(note?.richtext, prefixLength, textLength));
}

/** Converts a `TimelineRichText` (community notes, labels) into rich text. */
function timelineTextToRichText(value: unknown): RichText | undefined {
  const text = asString(read(value, 'text'));
  if (text === undefined) return undefined;
  const length = codePointLength(text);
  const entities: Entity[] = [];
  for (const entity of asArray(read(value, 'entities'))) {
    const range: Range = [asCount(readFirst(entity, ['fromIndex'], ['from_index'])) ?? -1, asCount(readFirst(entity, ['toIndex'], ['to_index'])) ?? -1];
    // Note links carry the destination next to the t.co link; the text shows a shortened form.
    const url = asText(readFirst(entity, ['ref', 'expandedUrl'], ['ref', 'expanded_url'])) ?? asText(read(entity, 'ref', 'url'));
    const userId = asId(read(entity, 'ref', 'mention_results', 'result', 'rest_id'));
    if (range[0] < 0 || !isValidRange(range, length)) continue;
    if (userId) entities.push({ type: 'mention', range, userId });
    else if (url) entities.push({ type: 'url', range, expanded: url });
  }
  return toRichText(text, entities);
}

// --- Users ---

/**
 * The affiliation badge. The Relay client sends the full label as `identity_profile_labels_highlighted_label`
 * and at most its name in `affiliates_highlighted_label`; fields are read from either, in that order. Its
 * automated-account mentions carry only a handle, so `ownerId` is only known from the old client.
 */
function normalizeAffiliation(user: Json): User['affiliation'] {
  const labels = [read(user, 'identity_profile_labels_highlighted_label', 'label'), read(user, 'affiliates_highlighted_label', 'label')]
    .map(asObject)
    .filter((label): label is Json => !!label);
  const first = (...paths: string[][]) => labels.map((label) => asText(readFirst(label, ...paths))).find(Boolean);
  const name = first(['description']);
  if (!name) return undefined;

  const ownerId = labels
    .flatMap((label) => asArray(readFirst(label, ['longDescription', 'entities'], ['long_description', 'entities'])))
    .map((entity) => asId(read(entity, 'ref', 'mention_results', 'result', 'rest_id')))
    .find(Boolean);

  return compact({
    name,
    url: first(['url', 'url']),
    badgeUrl: first(['badge', 'url']),
    kind: first(['userLabelType'], ['user_label_type']),
    ownerId,
  });
}

/**
 * Where a `User` node came from. A `profile` response (`UserByScreenName`) is
 * authoritative for the whole account, so a field X does not carry is reported
 * as `null` ("observed absent"). An `embedded` node (timeline author, tweet
 * detail, user ref ...) is a partial view: a field is emitted only when its
 * source container is in the node, with its value or typed empty value, and
 * never as `null`, because absence there only means "not included".
 */
export type UserContext = 'profile' | 'embedded';

/** Drops `undefined` fields only; unlike `compact` it keeps `null`, `''`, `[]` and `{}`. */
function defined<T extends Json>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

/**
 * Text of a string field: the first non-blank candidate (dedicated object before
 * `legacy`), `''` when X sends only blank strings, `undefined` when none is a string.
 */
function observedText(...candidates: unknown[]): string | undefined {
  const texts = candidates.map(asString).filter((text): text is string => text !== undefined);
  if (texts.length === 0) return undefined;
  return texts.find((text) => text.trim() !== '') ?? '';
}

/** The first non-empty array among the candidates, else the first array, else `undefined`. */
function observedList(...candidates: unknown[]): unknown[] | undefined {
  const lists = candidates.filter(Array.isArray);
  return lists.find((list) => list.length > 0) ?? lists[0];
}

/**
 * Website from `entities.url.urls`: `''` for an empty list, `undefined` when
 * the container or the expanded link is missing.
 */
function observedWebsite(entities: unknown): string | undefined {
  const urls = read(entities, 'url', 'urls');
  if (!Array.isArray(urls)) return undefined;
  return urls.length === 0 ? '' : asText(read(urls[0], 'expanded_url'));
}

/**
 * Normalizes a `User` node. Since 2026-10 X omits `legacy` and serves its
 * fields from dedicated objects; `legacy` remains the fallback, and a
 * container found in either counts as present.
 *
 * `context` decides what a missing container means (the "gap"). Mapping of the
 * profile fields, source = dedicated object, then `legacy`:
 *
 * - bannerUrl: banner.image_url, profile_banner_url. Empty `''`.
 * - bio: profile_bio.description (+ entities), description (+ entities). Empty `{ text: '' }`.
 * - location: location.location, location. Empty `''`.
 * - website: entities.url.urls[0].expanded_url. Empty `''` (`urls: []`).
 * - pinnedPostIds: pinned_items.tweet_ids_str, pinned_tweet_ids_str. Empty `[]`.
 *   A bare `pinned_items: {}` means "none pinned" only in a profile; embedded it is a gap.
 * - withheldIn: profile_bio.withheld_in_countries, withheld_in_countries. Empty `[]`.
 * - interstitial: profile_metadata.profile_interstitial_type, same name on legacy. Empty `''`.
 * - parody: parody_commentary_fan_label. `None` or blank is the empty `''`.
 * - avatarShape: profile_image_shape. Empty `''`.
 * - sensitive: possibly_sensitive (boolean, no empty form).
 * - verified: is_blue_verified -> blue, verification.verified_type -> type (empty `''`).
 *   In a profile `type` is `null` when missing; embedded it is omitted.
 * - affiliation: affiliates_highlighted_label.label. No empty form: an empty label is a gap.
 * - professional: professional.professional_type -> type, professional.category[].name
 *   -> categories (empty `[]`). Missing members of a present container follow the gap rule.
 *
 * Gap: `null` in a profile, omitted when embedded. `createdAt`, `avatarUrl` and
 * `protected` are facts every account has, so they are omitted when missing in both.
 */
export function collectUser(input: unknown, path: string, collector: ArchiveCollector, context: UserContext = 'embedded'): string | undefined {
  const node = asObject(read(input, 'result')) ?? asObject(input);
  if (!node) return undefined;

  const id = userIdOf(node);
  const legacy = asObject(node.legacy);
  const handle = asText(read(node, 'core', 'screen_name')) ?? asText(legacy?.screen_name);
  const name = asString(read(node, 'core', 'name')) ?? asString(legacy?.name);
  if (!id || !handle || name === undefined) {
    collector.warn(path, 'user without id, handle or name');
    return undefined;
  }

  const profile = context === 'profile';
  const gap = profile ? null : undefined;
  // The Relay client (2026-12) times in milliseconds and moved `is_blue_verified` into `verification`. Its profile
  // query carries no pinned posts and no professional type, so those stay unobserved instead of `null`.
  const relay = read(node, 'core', 'created_at_ms') !== undefined || read(node, 'verification', 'is_blue_verified') !== undefined;
  const relayGap = relay ? undefined : gap;

  const profileBio = asObject(node.profile_bio);
  // Relay authors (2026-12) often carry `profile_bio.description` without its `entities`; Tweet DB replaces a stored
  // bio as a whole, so a non-blank description without its links is not observed (the old client always sent both).
  const description = asString(profileBio?.description);
  const dedicatedBio = profileBio?.entities !== undefined || description?.trim() === '' ? description : undefined;
  const legacyBio = asString(legacy?.description);
  const bioSource = dedicatedBio !== undefined
    ? { text: dedicatedBio, entities: asObject(profileBio?.entities) }
    : legacyBio !== undefined
      ? { text: unescapeXText(legacyBio).text, entities: asObject(legacy?.entities) }
      : undefined;
  const bioWithoutEntities = description !== undefined && dedicatedBio === undefined;
  let bio: RichText | null | undefined = bioWithoutEntities ? undefined : gap;
  if (bioSource) {
    const text = bioSource.text.trim() === '' ? '' : bioSource.text;
    bio = toRichText(text, collectEntities({ urls: read(bioSource.entities, 'description', 'urls') }, (offset) => offset, codePointLength(text)));
  }

  const websiteEntities = bioSource?.entities ?? asObject(profileBio?.entities) ?? asObject(legacy?.entities);

  const pinnedList = observedList(read(node, 'pinned_items', 'tweet_ids_str'), legacy?.pinned_tweet_ids_str)
    ?? (profile && asObject(node.pinned_items) ? [] : undefined);
  const pinnedGap = relay && !asObject(node.pinned_items) ? undefined : gap;
  const withheldList = observedList(read(node, 'profile_bio', 'withheld_in_countries'), legacy?.withheld_in_countries);

  const parodyLabel = asString(node.parody_commentary_fan_label);
  const parody = parodyLabel === undefined ? gap : parodyLabel.trim() === '' || parodyLabel === 'None' ? '' : parodyLabel;

  const blue = asBoolean(node.is_blue_verified) ?? asBoolean(read(node, 'verification', 'is_blue_verified'));
  const verifiedType = observedText(read(node, 'verification', 'verified_type'));
  const verified = blue === undefined && verifiedType === undefined
    ? gap
    : defined({ blue, type: verifiedType ?? gap });

  const professional = asObject(node.professional);
  const professionalType = observedText(professional?.professional_type);
  const categoryItems = professional?.category;
  const professionalCategories = Array.isArray(categoryItems)
    ? categoryItems.map((item) => asText(read(item, 'name'))).filter((value): value is string => !!value)
    : undefined;
  const professionalOut = professionalType === undefined && professionalCategories === undefined
    ? (relay && professional ? undefined : gap)
    : defined({ type: professionalType ?? relayGap, categories: professionalCategories ?? gap });

  const user: User = {
    id,
    handle,
    name,
    ...defined({
      createdAt: toInstant(read(node, 'core', 'created_at') ?? legacy?.created_at) ?? msToInstant(read(node, 'core', 'created_at_ms')),
      avatarUrl: asText(read(node, 'avatar', 'image_url')) ?? asText(legacy?.profile_image_url_https),
      avatarShape: observedText(node.profile_image_shape) ?? gap,
      bannerUrl: observedText(read(node, 'banner', 'image_url'), legacy?.profile_banner_url) ?? gap,
      bio,
      location: observedText(read(node, 'location', 'location'), legacy?.location) ?? gap,
      website: observedWebsite(websiteEntities) ?? gap,
      pinnedPostIds: pinnedList ? pinnedList.map(asId).filter((value): value is string => !!value) : pinnedGap,
      protected: asBoolean(read(node, 'privacy', 'protected')) ?? asBoolean(legacy?.protected),
      sensitive: asBoolean(node.possibly_sensitive) ?? asBoolean(legacy?.possibly_sensitive) ?? gap,
      interstitial: observedText(read(node, 'profile_metadata', 'profile_interstitial_type'), legacy?.profile_interstitial_type) ?? gap,
      withheldIn: withheldList ? withheldList.map(asText).filter((value): value is string => !!value) : gap,
      verified,
      affiliation: normalizeAffiliation(node) ?? gap,
      parody,
      professional: professionalOut,
      counts: compact({
        followers: asCount(read(node, 'relationship_counts', 'followers')) ?? asCount(legacy?.followers_count),
        following: asCount(read(node, 'relationship_counts', 'following')) ?? asCount(legacy?.friends_count),
        posts: asCount(read(node, 'tweet_counts', 'tweets')) ?? asCount(legacy?.statuses_count),
        mediaPosts: asCount(read(node, 'tweet_counts', 'media_tweets')) ?? asCount(legacy?.media_count),
        likes: asCount(read(node, 'action_counts', 'favorites_count')) ?? asCount(legacy?.favourites_count),
      }),
    }),
  };

  return collector.addUser(user, path) ? id : undefined;
}

// --- Media ---

const MEDIA_TYPES: Record<string, Media['type']> = { photo: 'photo', video: 'video', animated_gif: 'gif' };

function collectMedia(input: unknown, path: string, collector: ArchiveCollector): string | undefined {
  const item = asObject(input);
  const id = asId(item?.id_str);
  const type = MEDIA_TYPES[asString(item?.type) ?? ''];
  const url = asText(item?.media_url_https);
  if (!item || !id || !type || !url) {
    collector.warn(path, 'media without id, supported type or url');
    return undefined;
  }

  const sourceUserPath = read(item, 'source_user_results', 'result') !== undefined
    ? ['source_user_results', 'result']
    : ['additional_media_info', 'source_user', 'user_results', 'result'];
  const sourceUser = read(item, ...sourceUserPath);
  if (sourceUser !== undefined) collectUser(sourceUser, `${path}.${sourceUserPath.join('.')}`, collector);

  const availability = asText(read(item, 'ext_media_availability', 'status'));
  const unavailableReason = asText(read(item, 'ext_media_availability', 'reason'));
  const media: Media = {
    id,
    type,
    url,
    ...compact({
      width: asCount(read(item, 'original_info', 'width')),
      height: asCount(read(item, 'original_info', 'height')),
      alt: asText(item.ext_alt_text),
      crops: toRects(read(item, 'original_info', 'focus_rects')),
      faces: toRects(read(item, 'features', 'orig', 'faces')),
      tags: nonEmpty(asArray(read(item, 'features', 'all', 'tags')).flatMap((tag) => {
        const userId = asId(read(tag, 'user_id'));
        return userId ? [compact({ userId, handle: asText(read(tag, 'screen_name')) })!] : [];
      })) as Media['tags'],
      video: compact({
        durationMs: asCount(read(item, 'video_info', 'duration_millis')),
        variants: nonEmpty(asArray(read(item, 'video_info', 'variants')).flatMap((variant) => {
          const variantUrl = asText(read(variant, 'url'));
          const variantType = asText(read(variant, 'content_type'));
          return variantUrl && variantType
            ? [compact({ url: variantUrl, type: variantType, bitrate: asCount(read(variant, 'bitrate')) })!]
            : [];
        })),
      }) as Media['video'],
      sourcePostId: asId(item.source_status_id_str),
      sourceUserId: asId(item.source_user_id_str) ?? (sourceUser !== undefined ? userIdOf(sourceUser) : undefined),
      sensitive: nonEmpty(Object.entries(asObject(item.sensitive_media_warning) ?? {})
        .filter(([, flagged]) => flagged === true)
        .map(([name]) => name)
        .sort()),
      unavailable: availability && availability !== 'Available' ? unavailableReason ?? availability : undefined,
      title: asText(read(item, 'additional_media_info', 'title')),
      description: asText(read(item, 'additional_media_info', 'description')),
      link: asText(read(item, 'additional_media_info', 'call_to_actions', 'visit_site', 'url')),
    }),
  };
  if (media.video && !media.video.variants) delete media.video;

  return collector.addMedia(media, path) ? id : undefined;
}

/** Article images arrive as `ApiImage` references rather than tweet media; other kinds are not seen yet. */
function collectArticleMedia(input: unknown, path: string, collector: ArchiveCollector): string | undefined {
  // Relay wraps each one in `{ id, result }` (`cover_media_results`, `media_entities_results`).
  const node = read(input, 'media_info') === undefined && read(input, 'result') !== undefined ? read(input, 'result') : input;
  const id = asId(read(node, 'media_id')) ?? decodeApiMediaId(read(node, 'id'));
  const info = asObject(read(node, 'media_info'));
  const url = asText(info?.original_img_url);
  if (!id || !url || info?.__typename !== 'ApiImage') return undefined;
  const media: Media = {
    id,
    type: 'photo',
    url,
    ...compact({ width: asCount(info?.original_img_width), height: asCount(info?.original_img_height) }),
  };
  return collector.addMedia(media, path) ? id : undefined;
}

// --- Cards ---

type BindingValue = { type: 'string'; value: string } | { type: 'boolean'; value: boolean }
  | { type: 'image'; url: string; width?: number; height?: number; alt?: string }
  | { type: 'user'; id: string } | { type: 'other' };

function readBinding(value: unknown): BindingValue {
  const kind = asString(read(value, 'type'));
  if (kind === 'STRING' && asString(read(value, 'string_value')) !== undefined) {
    return { type: 'string', value: asString(read(value, 'string_value'))! };
  }
  if (kind === 'BOOLEAN' && asBoolean(read(value, 'boolean_value')) !== undefined) {
    return { type: 'boolean', value: asBoolean(read(value, 'boolean_value'))! };
  }
  if (kind === 'IMAGE' && asText(read(value, 'image_value', 'url'))) {
    return {
      type: 'image',
      url: asText(read(value, 'image_value', 'url'))!,
      width: asCount(read(value, 'image_value', 'width')),
      height: asCount(read(value, 'image_value', 'height')),
      alt: asText(read(value, 'image_value', 'alt')),
    };
  }
  if (kind === 'USER' && asId(read(value, 'user_value', 'id_str'))) {
    return { type: 'user', id: asId(read(value, 'user_value', 'id_str'))! };
  }
  return { type: 'other' };
}

/** Preferred card image groups; every group repeats one picture at several sizes. */
const CARD_IMAGE_PREFERENCE = ['photo_image_full_size', 'summary_photo_image', 'player_image', 'thumbnail_image'];
const CARD_IMAGE_SUFFIX = /_(original|x_large|large|small|color|alt_text)$/;
/** Modelled bindings, plus two that are never kept: the `card_url` placeholder and the viewer's own poll vote. */
const CARD_CONSUMED_KEYS = new Set(['title', 'description', 'domain', 'vanity_url', 'card_url', 'site', 'creator', 'player_url', 'player_width', 'player_height', 'selected_choice']);
/** Poll templates parsed into `Card.poll`; other poll templates have not been captured. */
const POLL_CARD_TYPES = new Set(['poll2choice_text_only', 'poll4choice_text_only']);
/** Poll bindings without content: the vote endpoint and the duration (end time minus post time). */
const POLL_DROPPED_KEYS = ['api', 'duration_minutes'];

type CardImage = Extract<BindingValue, { type: 'image' }>;

/** Keeps the original rendition of each image group, keyed by group name. */
function collectCardImages(bindings: Map<string, BindingValue>): Map<string, CardImage> {
  const groups = new Map<string, CardImage>();
  for (const [key, binding] of bindings) {
    if (binding.type !== 'image') continue;
    const group = key.replace(CARD_IMAGE_SUFFIX, '');
    if (!groups.has(group) || key.endsWith('_original')) groups.set(group, binding);
  }
  return groups;
}

function imageBase(url: string): string {
  return url.split('?')[0];
}

/** Reads a poll and reports the bindings it covers; needs at least two labelled choices. */
function collectPoll(bindings: Map<string, BindingValue>): { poll: Poll; keys: Set<string> } | undefined {
  const text = (key: string) => {
    const binding = bindings.get(key);
    return binding?.type === 'string' ? binding.value : undefined;
  };
  const keys = new Set(['end_datetime_utc', 'last_updated_datetime_utc', 'counts_are_final', ...POLL_DROPPED_KEYS]);
  const choices: Poll['choices'] = [];
  for (let index = 1; asText(text(`choice${index}_label`)) !== undefined; index += 1) {
    choices.push(compact({ label: text(`choice${index}_label`)!, count: asCount(text(`choice${index}_count`)) })!);
    keys.add(`choice${index}_label`).add(`choice${index}_count`);
  }
  if (choices.length < 2) return undefined;

  const final = bindings.get('counts_are_final');
  return {
    poll: {
      choices,
      ...compact({
        endsAt: toInstant(text('end_datetime_utc')),
        final: final?.type === 'boolean' ? final.value : undefined,
        updatedAt: toInstant(text('last_updated_datetime_utc')),
      }),
    },
    keys,
  };
}

function collectCard(input: unknown, path: string, collector: ArchiveCollector): Card | undefined {
  const legacy = asObject(read(input, 'legacy'));
  const type = asText(legacy?.name);
  const url = asText(legacy?.url) ?? asText(read(input, 'rest_id'));
  // Unexpanded cards carry only the t.co link that the text entity already has.
  if (!legacy || !type || !url) return undefined;

  for (const [index, ref] of asArray(legacy.user_refs_results).entries()) {
    collectUser(ref, `${path}.legacy.user_refs_results[${index}]`, collector);
  }

  const bindings = new Map<string, BindingValue>();
  for (const binding of asArray(legacy.binding_values)) {
    const key = asString(read(binding, 'key'));
    if (key) bindings.set(key, readBinding(read(binding, 'value')));
  }
  const text = (key: string) => {
    const binding = bindings.get(key);
    return binding?.type === 'string' ? asText(binding.value) : undefined;
  };
  const userId = (key: string) => {
    const binding = bindings.get(key);
    return binding?.type === 'user' ? binding.id : undefined;
  };

  const images = collectCardImages(bindings);
  const imageGroup = CARD_IMAGE_PREFERENCE.find((group) => images.has(group)) ?? images.keys().next().value;
  const imageBinding = imageGroup ? images.get(imageGroup) : undefined;
  const image = imageBinding
    ? compact({ url: imageBinding.url, width: imageBinding.width, height: imageBinding.height, alt: text(`${imageGroup}_alt_text`) ?? imageBinding.alt })
    : undefined;

  const playerUrl = text('player_url');
  const domain = text('domain') ?? text('vanity_url');
  const poll = POLL_CARD_TYPES.has(type) ? collectPoll(bindings) : undefined;
  const extra: Record<string, string | boolean> = {};
  for (const [key, binding] of bindings) {
    if (CARD_CONSUMED_KEYS.has(key) || poll?.keys.has(key)) continue;
    // Renditions, colors and alt texts belong to an image group handled below.
    if (images.has(key.replace(CARD_IMAGE_SUFFIX, ''))) continue;
    if (binding.type === 'string' || binding.type === 'boolean') extra[key] = binding.value;
    else if (binding.type === 'user') extra[key] = binding.id;
  }
  for (const [group, binding] of images) {
    if (group === imageGroup || (imageBinding && imageBase(binding.url) === imageBase(imageBinding.url))) continue;
    extra[group] = binding.url;
    const alt = text(`${group}_alt_text`);
    if (alt) extra[`${group}_alt_text`] = alt;
  }
  if (text('vanity_url') && text('vanity_url') !== domain) extra.vanity_url = text('vanity_url')!;

  return {
    type,
    url,
    ...compact({
      title: text('title'),
      description: text('description'),
      domain,
      image,
      siteUserId: userId('site'),
      creatorUserId: userId('creator'),
      player: playerUrl ? compact({ url: playerUrl, width: asCount(text('player_width')), height: asCount(text('player_height')) }) : undefined,
      poll: poll?.poll,
      extra: Object.keys(extra).length > 0 ? extra : undefined,
    }),
  } as Card;
}

// --- Articles ---

function collectArticle(input: unknown, path: string, collector: ArchiveCollector): Article | undefined {
  const result = asObject(read(input, 'article_results', 'result'));
  const id = asId(result?.rest_id) ?? asId(decodeGlobalId(result?.id, 'ArticleEntity'));
  const title = asString(result?.title);
  if (!result || !id || title === undefined) return undefined;

  const entityKeys = new Map<string, number>();
  const entities: NonNullable<Article['entities']> = [];
  for (const item of asArray(readFirst(result, ['content_state', 'entityMap'], ['content_state', 'entity_map']))) {
    const key = asString(read(item, 'key'));
    const type = asText(read(item, 'value', 'type'));
    if (key === undefined || !type) continue;
    // `entityKey` is an editor-internal UUID with no meaning outside Draft.js.
    const { entityKey: _entityKey, ...data } = asObject(read(item, 'value', 'data')) ?? {};
    entityKeys.set(key, entities.length);
    entities.push({ type, data });
  }

  const blocks: ArticleBlock[] = asArray(read(result, 'content_state', 'blocks')).flatMap((block) => {
    const type = asText(read(block, 'type'));
    const text = asString(read(block, 'text'));
    if (!type || text === undefined) return [];
    const styles = asArray(readFirst(block, ['inlineStyleRanges'], ['inline_style_ranges'])).flatMap((span) => {
      const offset = asCount(read(span, 'offset'));
      const length = asCount(read(span, 'length'));
      const style = asText(read(span, 'style'));
      return offset !== undefined && length !== undefined && style ? [[offset, length, style] as [number, number, string]] : [];
    });
    const spans = asArray(readFirst(block, ['entityRanges'], ['entity_ranges'])).flatMap((span) => {
      const offset = asCount(read(span, 'offset'));
      const length = asCount(read(span, 'length'));
      const key = entityKeys.get(String(read(span, 'key')));
      return offset !== undefined && length !== undefined && key !== undefined ? [[offset, length, key] as [number, number, number]] : [];
    });
    const data = asObject(read(block, 'data'));
    return [{
      type,
      text,
      ...compact({
        styles: nonEmpty(styles),
        entities: nonEmpty(spans),
        data: data && Object.keys(data).length > 0 ? data : undefined,
      }),
    }];
  });

  const coverKey = read(result, 'cover_media') !== undefined ? 'cover_media' : 'cover_media_results';
  const cover = read(result, coverKey);
  const coverMediaId = cover !== undefined ? collectArticleMedia(cover, `${path}.${coverKey}`, collector) : undefined;
  const mediaKey = Array.isArray(result.media_entities) && result.media_entities.length > 0 ? 'media_entities' : 'media_entities_results';
  const mediaIds = asArray(result[mediaKey])
    .map((item, index) => collectArticleMedia(item, `${path}.${mediaKey}[${index}]`, collector))
    .filter((value): value is string => !!value);

  const article = {
    id,
    title,
    ...compact({
      preview: asText(result.preview_text),
      coverMediaId,
      publishedAt: toInstant(read(result, 'metadata', 'first_published_at_secs')),
      modifiedAt: toInstant(readFirst(result, ['lifecycle_state', 'modified_at_secs'], ['metadata', 'modified_at_secs'])),
      blocks: nonEmpty(blocks),
      entities: nonEmpty(entities),
      mediaIds: nonEmpty(mediaIds),
    }),
  };
  const parsed = ArticleSchema.safeParse(article);
  if (!parsed.success) {
    collector.warn(path, `invalid article: ${parsed.error.issues[0]?.message}`);
    return undefined;
  }
  return article;
}

// --- Posts ---

function normalizePlace(input: unknown): Place | undefined {
  const place = asObject(input);
  const id = asText(place?.id);
  if (!place || !id) return undefined;

  const points = asArray(asArray(read(place, 'bounding_box', 'coordinates'))[0])
    .map((point) => asArray(point).map(asNumber))
    .filter((point): point is [number, number] => point.length >= 2 && point[0] !== undefined && point[1] !== undefined);
  const longitudes = points.map((point) => point[0]);
  const latitudes = points.map((point) => point[1]);

  return {
    id,
    ...compact({
      name: asText(place.name),
      fullName: asText(place.full_name),
      country: asText(place.country),
      countryCode: asText(place.country_code),
      type: asText(place.place_type),
      bbox: points.length > 0
        ? [Math.min(...longitudes), Math.min(...latitudes), Math.max(...longitudes), Math.max(...latitudes)] as Place['bbox']
        : undefined,
    }),
  };
}

/**
 * Reads the notice X shows in place of a post it does not serve (a
 * `TweetTombstone`), without the trailing "Learn more" link to its help pages.
 */
export function readTombstone(input: unknown): string | undefined {
  const node = asObject(input);
  const text = node?.__typename === 'TweetTombstone' ? asText(read(node, 'tombstone', 'text', 'text')) : undefined;
  if (!text) return undefined;
  const length = codePointLength(text);
  const linkStart = asArray(read(node, 'tombstone', 'text', 'entities'))
    .filter((entity) => asCount(readFirst(entity, ['toIndex'], ['to_index'])) === length)
    .map((entity) => asCount(readFirst(entity, ['fromIndex'], ['from_index'])))
    .find((start) => start !== undefined);
  return asText((linkStart === undefined ? text : sliceCodePoints(text, 0, linkStart)).trim());
}

function unwrapTweetResult(input: unknown): Json | undefined {
  const node = asObject(input);
  if (!node) return undefined;
  if (node.__typename === 'TweetWithVisibilityResults') return asObject(node.tweet);
  // `TweetUnavailable` (Relay, 2026-12) carries only a reason such as `Blocked`, no notice text.
  if (node.__typename === 'TweetTombstone' || node.__typename === 'TweetUnavailable') return undefined;
  return node;
}

/** The post id of a `*_results` wrapper (`quoted_tweet_results`, `reply_to_results`), also when its result is missing. */
function resultsId(data: Json, key: string): string | undefined {
  const wrapper = read(data, key);
  return asId(read(wrapper, 'rest_id'))
    ?? asId(read(wrapper, 'result', 'rest_id'))
    ?? asId(read(wrapper, 'result', 'tweet', 'rest_id'));
}

/** Options for a post whose node lacks its id (ArticleByTweetId); the wrapper's `rest_id` names it. */
export interface CollectTweetOptions {
  restId?: unknown;
}

/**
 * Collects a `tweet_results.result` node with its author, media and the posts
 * it references. Returns the post id, or `undefined` for tombstones.
 */
export function collectTweet(
  input: unknown,
  path: string,
  collector: ArchiveCollector,
  stack: Set<string> = new Set(),
  options: CollectTweetOptions = {},
): string | undefined {
  const data = unwrapTweetResult(input);
  const dataPath = asObject(input)?.__typename === 'TweetWithVisibilityResults' ? `${path}.tweet` : path;
  const id = asId(data?.rest_id) ?? asId(decodeGlobalId(data?.id, 'Tweet')) ?? asId(options.restId);
  if (!data || !id) {
    if (data) collector.warn(path, 'tweet without rest_id');
    return undefined;
  }
  if (stack.has(id)) return id;

  // Relay nodes (2026-12) have a global `id`, `details` instead of `legacy.full_text`, and `counts`.
  const relay = typeof data.id === 'string';
  const details = asObject(data.details);
  const legacy = asObject(data.legacy) ?? (relay ? {} : undefined);
  // A quote's own quote comes as a reference: author handle and id, no content. Its id is kept by the caller.
  if (relay && !details && data.article === undefined && legacy?.created_at === undefined) return undefined;

  const authorNode = read(data, 'core', 'user_results', 'result');
  const authorId = collectUser(authorNode, `${dataPath}.core.user_results.result`, collector)
    ?? asId(legacy?.user_id_str);
  // Reduced Relay fragments (media grids, ArticleByTweetId) have no time; the post id encodes it.
  const createdAt = toInstant(legacy?.created_at)
    ?? msToInstant(details?.created_at_ms)
    ?? (relay ? snowflakeInstant(id) : undefined);
  if (!legacy || !authorId || !createdAt) {
    collector.warn(dataPath, 'tweet without legacy, author or created_at');
    return undefined;
  }

  stack.add(id);
  try {
    const repostKey = read(legacy, 'retweeted_status_result', 'result') !== undefined ? 'retweeted_status_result' : 'retweeted_status_results';
    const repostResult = read(legacy, repostKey, 'result');
    const repostOf = repostResult !== undefined
      ? collectTweet(repostResult, `${dataPath}.legacy.${repostKey}.result`, collector, stack)
      : undefined;
    if (repostOf) {
      return collector.addPost({ id, authorId, createdAt, repostOf }, dataPath) ? id : undefined;
    }

    // A quoted tweet carries its own quote in `nested_quoted_tweet_results` (seen since 2026-10). The Relay client
    // uses `quoted_tweet_results`; inside a quoted post that one is a bare reference next to the full nested one.
    const quoteKeys = ['quoted_status_result', 'quoted_tweet_results', 'nested_quoted_tweet_results']
      .filter((key) => read(data, key, 'result') !== undefined);
    let quotedId: string | undefined;
    let quoteResult: unknown;
    for (const key of quoteKeys) {
      const result = read(data, key, 'result');
      const collected = collectTweet(result, `${dataPath}.${key}.result`, collector, stack);
      if (quoteResult === undefined || (collected && !quotedId)) quoteResult = result;
      quotedId ??= collected;
    }
    quotedId = quotedId
      ?? asId(legacy.quoted_status_id_str)
      ?? asId(read(data, 'quotedRefResult', 'result', 'rest_id'))
      ?? resultsId(data, 'quoted_tweet_results')
      ?? resultsId(data, 'nested_quoted_tweet_results');
    const quoteTombstone = readTombstone(quoteResult);

    // Relay media are full entities in `media_entities2`; `legacy.entities.media` keeps only their links.
    const mediaPath = asArray(read(legacy, 'extended_entities', 'media')).length > 0
      ? ['legacy', 'extended_entities', 'media']
      : Array.isArray(data.media_entities2) ? ['media_entities2'] : ['legacy', 'entities', 'media'];
    const mediaIds = [...new Set(asArray(read(data, ...mediaPath))
      .map((item, index) => collectMedia(item, `${dataPath}.${mediaPath.join('.')}[${index}]`, collector))
      .filter((value): value is string => !!value))];

    const replyToPostId = asId(legacy.in_reply_to_status_id_str) ?? resultsId(data, 'reply_to_results');
    const replyUser = read(data, 'reply_to_user_results');
    const replyToUserId = asId(legacy.in_reply_to_user_id_str)
      ?? asId(read(replyUser, 'rest_id'))
      ?? (read(replyUser, 'result') !== undefined ? userIdOf(read(replyUser, 'result')) : undefined);
    const replyToHandle = asText(legacy.in_reply_to_screen_name) ?? asText(read(replyUser, 'result', 'core', 'screen_name'));
    const conversationId = asId(legacy.conversation_id_str);
    const editIds = asArray(read(data, 'edit_control', 'edit_control_initial', 'edit_tweet_ids') ?? read(data, 'edit_control', 'edit_tweet_ids'))
      .map(asId)
      .filter((value): value is string => !!value);
    const note = asObject(data.birdwatch_pivot);
    const noteText = timelineTextToRichText(note?.subtitle);
    // The content warning sits on the visibility wrapper, next to the post.
    const warning = readFirst(input, ['mediaVisibilityResults', 'blurred_image_interstitial'], ['media_visibility_results', 'blurred_image_interstitial']);
    const warningTitle = asText(read(warning, 'title', 'text'));
    const communityId = asId(read(data, 'community_results', 'result', 'id_str'));
    const aiDisclosure = asObject(read(data, 'content_disclosure', 'ai_generated_disclosure'));
    const aiMedia = asBoolean(aiDisclosure?.has_ai_generated_media);
    const aiSource = asText(aiDisclosure?.ai_generated_detection_source);

    const post: Post = {
      id,
      authorId,
      createdAt,
      ...compact({
        conversationId: conversationId && conversationId !== id ? conversationId : undefined,
        replyTo: replyToPostId
          ? compact({ postId: replyToPostId, userId: replyToUserId, handle: replyToHandle })
          : undefined,
        quote: quotedId
          ? compact({ postId: quotedId, url: asText(read(legacy, 'quoted_status_permalink', 'expanded')), tombstone: quoteTombstone })
          : undefined,
        text: buildPostText(data),
        lang: asText(legacy.lang),
        source: stripSourceHtml(asString(data.source)),
        mediaIds: nonEmpty(mediaIds),
        card: collectCard(data.card, `${dataPath}.card`, collector),
        article: collectArticle(data.article, `${dataPath}.article`, collector),
        place: normalizePlace(legacy.place),
        counts: compact({
          replies: asCount(legacy.reply_count ?? read(data, 'counts', 'reply_count')),
          reposts: asCount(legacy.retweet_count ?? read(data, 'counts', 'retweet_count')),
          quotes: asCount(legacy.quote_count ?? read(data, 'counts', 'quote_count')),
          likes: asCount(legacy.favorite_count ?? read(data, 'counts', 'favorite_count')),
          bookmarks: asCount(legacy.bookmark_count ?? read(data, 'counts', 'bookmark_count')),
          views: asCount(read(data, 'views', 'count')),
        }),
        editIds: editIds.length > 1 ? editIds : undefined,
        communityNote: noteText
          ? compact({
            id: asId(read(note, 'note', 'rest_id')),
            title: asText(note?.title),
            text: noteText,
            lang: asText(read(note, 'note', 'language')),
            url: asText(note?.destinationUrl) ?? asText(note?.destination_url),
          })
          : undefined,
        sensitive: asBoolean(legacy.possibly_sensitive),
        contentWarning: warningTitle ? compact({ title: warningTitle, text: asText(read(warning, 'text', 'text')) }) : undefined,
        community: communityId ? { id: communityId } : undefined,
        replyPolicy: asText(read(legacy, 'conversation_control', 'policy') ?? read(data, 'conversation_control', 'policy')),
        paidPromotion: asBoolean(read(data, 'content_disclosure', 'advertising_disclosure', 'is_paid_promotion')),
        aiGenerated: aiMedia !== undefined && aiSource ? { media: aiMedia, source: aiSource } : undefined,
      }),
    } as Post;

    // Each attachment (a price chart under the post) repeats an asset the text tags, so it is not stored.
    const taggedAssets = new Set((post.text?.entities ?? [])
      .filter((entity) => entity.type === 'cashtag')
      .map((entity) => sliceCodePoints(post.text!.text, entity.range[0], entity.range[1]).toLowerCase()));
    for (const [index, attachment] of asArray(data.cashtag_attachments).entries()) {
      const asset = asText(read(attachment, 'rest_id'));
      if (!asset || !taggedAssets.has(asset.toLowerCase())) {
        collector.warn(`${dataPath}.cashtag_attachments[${index}]`, 'cashtag attachment is not tagged in the text');
      }
    }

    const card = post.card;
    if (card && !CardSchema.safeParse(card).success) {
      collector.warn(`${dataPath}.card`, 'invalid card dropped');
      delete post.card;
    }

    return collector.addPost(post, dataPath) ? id : undefined;
  } finally {
    stack.delete(id);
  }
}
