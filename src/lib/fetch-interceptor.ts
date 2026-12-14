import { GM_log, unsafeWindow } from '$';
import { getSupportedEndpoint, getTimelineNamespace, type EndpointSupportRecord } from './endpoint-support';
import { parseTimelineResponse, parseTweetDetailResponse, parseUserResponse, type TimelineParsedResponse } from './parser';
import { getDbUser, runDbBatch, upsertMedia, upsertPost, upsertUser } from './db-service';
import type { ParsedResponse } from './types';
import { buildTimelineRecordKey, ingestTimeline } from './timeline-store';
import { noteArchiveCapture } from './auto-archive';
import type { CapturedXhr } from './captured-xhr';
import { diagnoseResponse, type IncompatDiagnosis, type IncompatRecord } from './incompat-diagnosis';
import { isGraphqlUrl, parseGraphqlUrl } from './graphql-url';

// --- Simple notification listeners (for badge count etc.) ---
type CaptureListener = () => void;

const listeners: Set<CaptureListener> = new Set();

export function onCapture(fn: CaptureListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notifyListeners() {
  listeners.forEach((fn) => fn());
}

// --- XHR capture broadcast (fan-out to multiple subscribers) ---
export type { CapturedXhr };

type XhrCaptureListener = (data: CapturedXhr) => void;
const xhrCaptureListeners: Set<XhrCaptureListener> = new Set();

export function onXhrCapture(fn: XhrCaptureListener): () => void {
  xhrCaptureListeners.add(fn);
  return () => xhrCaptureListeners.delete(fn);
}

function broadcastXhrCapture(data: CapturedXhr) {
  xhrCaptureListeners.forEach((fn) => fn(data));
}

// --- Incompatible responses: supported operations the parser could not (fully) handle ---
type IncompatListener = (record: IncompatRecord) => void;
const incompatListeners: Set<IncompatListener> = new Set();

export function onIncompatibleResponse(fn: IncompatListener): () => void {
  incompatListeners.add(fn);
  return () => incompatListeners.delete(fn);
}

let captureIdCounter = 0;

interface GraphqlRequestContext {
  method: string;
  url: string;
  graphqlId: string;
  operationName: string;
  variables: Record<string, unknown> | null;
}

interface TrackedXhrRequest {
  method: string;
  url: string;
  requestHeaders: Array<[string, string]>;
  requestBody: string | null;
  pageUrl: string;
  startedAt: number;
}

/** GET requests carry the variables in the query; POST ones (the old home feeds) in the JSON body. */
function extractRequestVariables(url: string, body: string | null): Record<string, unknown> | null {
  try {
    const vars = new URL(url).searchParams.get('variables');
    const parsed = vars ? JSON.parse(vars) : body ? JSON.parse(body)?.variables : null;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
  } catch { /* ignore */ }
  return null;
}

function readStringVariable(variables: Record<string, unknown> | null, names: string[]): string | null {
  if (!variables) return null;
  for (const name of names) {
    const value = variables[name];
    if (typeof value === 'string' && value) return value;
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  }
  return null;
}

function logParseWarnings(label: string, parsed: ParsedResponse): void {
  if (!parsed.meta.warnings.length) return;
  GM_log(`[${label}] Parse warnings: ${parsed.meta.warnings.join(' | ')}`);
}

function ingestEntities(parsed: ParsedResponse): void {
  runDbBatch(() => {
    for (const user of parsed.users.values()) upsertUser(user);
    for (const media of parsed.media.values()) upsertMedia(media);
    for (const post of parsed.posts.values()) upsertPost(post);
  });
}

/**
 * Finds the list a response belongs to. User timelines are requested by
 * `variables.userId` (old client) or `variables.screenName` (Relay client) and
 * keyed by the numeric id; the profile handle used in feature routes is added as an
 * alias once the owner's record is known. Search results belong to their query
 * and product.
 */
function resolveTimelineIdentity(
  endpoint: EndpointSupportRecord,
  request: GraphqlRequestContext,
  parsed: TimelineParsedResponse,
): { variant?: string; scope: string | null; aliases: string[] } {
  if (endpoint.scope === 'query') {
    const query = readStringVariable(request.variables, ['rawQuery']);
    return { variant: readStringVariable(request.variables, ['product']) ?? undefined, scope: query, aliases: query ? [query] : [] };
  }

  const popularVariable = endpoint.popularVariable;
  const variant = popularVariable && request.variables?.[popularVariable] === true ? 'popular' : undefined;
  if (endpoint.scope !== 'user') return { variant, scope: null, aliases: [] };

  // The Relay client (2026-12) requests profile timelines by `screenName`; the list stays keyed by the numeric id,
  // which the response gives as the owner of the timeline (or the parsed account with that handle).
  const screenName = readStringVariable(request.variables, ['screen_name', 'screenName']);
  const ownerId = readStringVariable(request.variables, ['userId', 'rest_id'])
    ?? parsed.ownerId
    ?? (screenName ? [...parsed.users.values()].find((user) => user.handle.toLowerCase() === screenName.toLowerCase())?.id : undefined);
  const owner = ownerId ? parsed.users.get(ownerId) ?? getDbUser(ownerId) : undefined;
  const aliases = [ownerId, screenName, owner?.handle].filter((alias): alias is string => !!alias);
  return { variant, scope: ownerId ?? screenName, aliases };
}

function ingestTimelineResponse(endpoint: EndpointSupportRecord, request: GraphqlRequestContext, parsed: TimelineParsedResponse, capturedAt: number): void {
  const label = endpoint.operationName;
  logParseWarnings(label, parsed);

  const { variant, scope, aliases } = resolveTimelineIdentity(endpoint, request, parsed);
  const namespace = getTimelineNamespace(label, variant);
  const timelineKey = buildTimelineRecordKey(namespace, scope);

  if (parsed.postIds.length === 0 && parsed.posts.size === 0) {
    GM_log(`[${label}] Parsed empty response (path: ${parsed.meta.instructionPath ?? 'n/a'}, key: ${timelineKey})`);
    return;
  }

  ingestEntities(parsed);
  noteArchiveCapture({ source: namespace, postIds: [...parsed.posts.keys()], userIds: [...parsed.users.keys()] });
  ingestTimeline({
    key: timelineKey,
    namespace,
    postIds: parsed.postIds,
    aliases,
    insertMode: endpoint.prepend ? 'prepend' : 'append',
    cursor: readStringVariable(request.variables, ['cursor']) ?? undefined,
    bottomCursor: parsed.bottomCursor,
    capturedAt,
  });

  notifyListeners();
  GM_log(`[${label}] Ingested ${parsed.postIds.length} ordered posts, ${parsed.posts.size} total posts (key: ${timelineKey})`);
}

function ingestTweetDetailResponse(request: GraphqlRequestContext, parsed: ParsedResponse): void {
  logParseWarnings('TweetDetail', parsed);

  if (parsed.posts.size === 0) {
    GM_log(`[TweetDetail] Parsed empty response (path: ${parsed.meta.instructionPath ?? 'n/a'})`);
    return;
  }

  const focalId = readStringVariable(request.variables, ['focalTweetId']);
  if (focalId) GM_log(`[TweetDetail] focalTweetId: ${focalId}`);

  ingestEntities(parsed);
  noteArchiveCapture({ source: 'tweet-detail', postIds: [...parsed.posts.keys()], userIds: [...parsed.users.keys()] });
  notifyListeners();
}

function ingestUserResponse(request: GraphqlRequestContext, parsed: ParsedResponse): void {
  logParseWarnings(request.operationName, parsed);
  // Suspended and other unavailable accounts come without an id.
  if (parsed.users.size === 0) return;

  ingestEntities(parsed);
  noteArchiveCapture({ source: 'user', postIds: [], userIds: [...parsed.users.keys()] });
  notifyListeners();
}

/** Parses and ingests a response of a supported operation; returns why the parser could not fully handle it, if so. */
function handleGraphqlResponse(request: GraphqlRequestContext, responseBody: string, timestamp: number): IncompatDiagnosis | null {
  const endpoint = getSupportedEndpoint(request.operationName);
  if (!endpoint) return null;

  let json: unknown;
  try {
    json = JSON.parse(responseBody);
  } catch (error) {
    GM_log(`[XHR Interceptor] Failed to parse ${request.operationName} response JSON`, error);
    return diagnoseResponse(endpoint.kind, { stage: 'json', error });
  }

  try {
    const observedAt = new Date(timestamp).toISOString();
    let parsed: ParsedResponse;
    if (endpoint.kind === 'tweet-detail') {
      parsed = parseTweetDetailResponse(json, observedAt);
      ingestTweetDetailResponse(request, parsed);
    } else if (endpoint.kind === 'user') {
      parsed = parseUserResponse(json, observedAt);
      ingestUserResponse(request, parsed);
    } else {
      const timeline = parseTimelineResponse(json, observedAt);
      parsed = timeline;
      ingestTimelineResponse(endpoint, request, timeline, timestamp);
    }
    return diagnoseResponse(endpoint.kind, { stage: 'parsed', json, meta: parsed.meta });
  } catch (error) {
    GM_log(`[XHR Interceptor] Failed to handle ${request.operationName} response`, error);
    return diagnoseResponse(endpoint.kind, { stage: 'handler', json, error });
  }
}

function describeRequestBody(body: unknown): string | null {
  if (body == null) return null;
  if (typeof body === 'string') return body;
  // Non-text bodies are not used by X GraphQL requests; keep only their type.
  return `[${Object.prototype.toString.call(body).slice(8, -1)}]`;
}

interface CompletedResponse {
  status: number;
  statusText: string;
  headers: string;
  body: string;
}

/** Records one finished GraphQL request (XHR or fetch) and ingests it when its operation is supported. */
function processGraphqlExchange(tracked: TrackedXhrRequest, response: CompletedResponse, timestamp: number): void {
  const parts = parseGraphqlUrl(tracked.url);
  if (!parts) return;
  const request: GraphqlRequestContext = {
    method: tracked.method,
    url: tracked.url,
    graphqlId: parts.graphqlId,
    operationName: parts.operationName,
    variables: extractRequestVariables(tracked.url, tracked.requestBody),
  };

  const capture: CapturedXhr = {
    id: String(++captureIdCounter),
    timestamp,
    startedAt: tracked.startedAt,
    pageUrl: tracked.pageUrl,
    method: tracked.method,
    url: tracked.url,
    graphqlId: request.graphqlId,
    operationName: request.operationName,
    requestHeaders: tracked.requestHeaders,
    requestBody: tracked.requestBody,
    status: response.status,
    statusText: response.statusText,
    responseHeaders: response.headers,
    responseBody: response.body,
    responseSize: response.body.length,
  };
  broadcastXhrCapture(capture);

  if (response.status === 200) {
    const diagnosis = handleGraphqlResponse(request, response.body, timestamp);
    if (diagnosis) incompatListeners.forEach((fn) => fn({ capture, diagnosis }));
  }
}

/** Absolute URL of an XHR/fetch target; relative ones resolve against the page. */
function resolveRequestUrl(raw: string): string {
  try {
    return new URL(raw, unsafeWindow.location.href).href;
  } catch {
    return raw;
  }
}

export function installXhrInterceptor(): void {
  const XHR = unsafeWindow.XMLHttpRequest.prototype;
  const nativeOpen = XHR.open;
  const nativeSetRequestHeader = XHR.setRequestHeader;
  const nativeSend = XHR.send;

  // State is reset on every open() so reused XHR objects never leak data between requests.
  const trackedRequests = new WeakMap<XMLHttpRequest, TrackedXhrRequest>();
  const listenedXhrs = new WeakSet<XMLHttpRequest>();

  function handleTrackedLoad(this: XMLHttpRequest) {
    if (this.readyState !== 4) return;
    const tracked = trackedRequests.get(this);
    if (!tracked) return;
    const timestamp = Date.now();
    trackedRequests.delete(this);
    processGraphqlExchange(tracked, {
      status: this.status,
      statusText: this.statusText,
      headers: this.getAllResponseHeaders(),
      body: this.responseText,
    }, timestamp);
  }

  XHR.open = function (this: XMLHttpRequest, ...args: any[]) {
    const method = String(args[0]).toUpperCase();
    const url = resolveRequestUrl(String(args[1]));
    if (isGraphqlUrl(url)) {
      trackedRequests.set(this, {
        method,
        url,
        requestHeaders: [],
        requestBody: null,
        pageUrl: '',
        startedAt: 0,
      });
    } else {
      trackedRequests.delete(this);
    }
    return nativeOpen.apply(this, args as any);
  };

  XHR.setRequestHeader = function (this: XMLHttpRequest, name: string, value: string) {
    const result = nativeSetRequestHeader.call(this, name, value);
    trackedRequests.get(this)?.requestHeaders.push([String(name), String(value)]);
    return result;
  };

  XHR.send = function (this: XMLHttpRequest, ...args: any[]) {
    const tracked = trackedRequests.get(this);
    if (tracked) {
      tracked.requestBody = describeRequestBody(args[0]);
      tracked.pageUrl = unsafeWindow.location.href;
      tracked.startedAt = Date.now();
      if (!listenedXhrs.has(this)) {
        listenedXhrs.add(this);
        this.addEventListener('load', handleTrackedLoad);
      }
    }
    return nativeSend.apply(this, args as any);
  };

  GM_log('[XHR Interceptor] XMLHttpRequest interceptor installed');
  installFetchInterceptor();
}

function formatHeaders(headers: Headers): string {
  let text = '';
  headers.forEach((value, name) => { text += `${name}: ${value}\r\n`; });
  return text;
}

/**
 * The Relay client may call GraphQL through `fetch` instead of XHR. The response is cloned, so the page reads its own
 * copy untouched; request bodies of `Request` objects cannot be read synchronously and are recorded only when passed
 * in `init`.
 */
function installFetchInterceptor(): void {
  const win = unsafeWindow as Window & typeof globalThis;
  const nativeFetch = win.fetch;
  if (typeof nativeFetch !== 'function') return;

  win.fetch = function (input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    let tracked: TrackedXhrRequest | null = null;
    try {
      // The page's own Request class: under the userscript sandbox `Request` may belong to another realm.
      const isRequest = typeof win.Request === 'function' && input instanceof win.Request;
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      const url = resolveRequestUrl(rawUrl);
      if (isGraphqlUrl(url)) {
        const headers = new Headers(init?.headers ?? (isRequest ? (input as Request).headers : undefined));
        const requestHeaders: Array<[string, string]> = [];
        headers.forEach((value, name) => requestHeaders.push([name, value]));
        tracked = {
          method: String(init?.method ?? (isRequest ? (input as Request).method : 'GET')).toUpperCase(),
          url,
          requestHeaders,
          requestBody: describeRequestBody(init?.body),
          pageUrl: unsafeWindow.location.href,
          startedAt: Date.now(),
        };
      }
    } catch (error) {
      GM_log('[Fetch Interceptor] Failed to inspect request', error);
      tracked = null;
    }

    const result = nativeFetch.call(win, input as RequestInfo, init);
    if (!tracked) return result;
    const request = tracked;
    return result.then((response) => {
      response.clone().text().then(
        (body) => {
          try {
            processGraphqlExchange(request, {
              status: response.status,
              statusText: response.statusText,
              headers: formatHeaders(response.headers),
              body,
            }, Date.now());
          } catch (error) {
            GM_log('[Fetch Interceptor] Failed to handle response', error);
          }
        },
        (error) => GM_log('[Fetch Interceptor] Failed to read response', error),
      );
      return response;
    });
  };

  GM_log('[Fetch Interceptor] fetch interceptor installed');
}
