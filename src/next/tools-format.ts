/** Formatting and copy for the "工具" views (XHR capture list and detail). Pure functions, no store access. */
import type { CapturedXhr } from '../lib/xhr-capture-service';
import type { IncompatReason } from '../lib/incompat-diagnosis';
import type { FollowListKind } from '../lib/follow-list';

/** Characters of a body shown in the detail view; the full content is copied / downloaded. */
export const PREVIEW_LIMIT = 4000;
export const PREVIEW_NOTE = `仅预览前 ${PREVIEW_LIMIT} 字符，完整内容请下载。`;

function pad(value: number): string {
  return String(value).padStart(2, '0');
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

/** Local `HH:mm:ss`. */
export function formatClock(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function durationMs(capture: Pick<CapturedXhr, 'startedAt' | 'timestamp'>): number {
  return Math.max(0, capture.timestamp - capture.startedAt);
}

/** `/path?query` of a page URL (the URL itself when it does not parse). */
export function formatPagePath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

export type StatusTone = 'ok' | 'warn' | 'danger';

export function statusTone(status: number): StatusTone {
  if (status >= 200 && status < 300) return 'ok';
  if (status >= 400) return 'danger';
  return 'warn';
}

export function itemCountLabel(count: number): string {
  return `${count} 项`;
}

/** Hint for a collapsed fold: item count for a JSON object / array, otherwise the text size. */
export function foldHint(text: string, parsed?: unknown): string {
  if (parsed !== null && typeof parsed === 'object') {
    return itemCountLabel(Array.isArray(parsed) ? parsed.length : Object.keys(parsed).length);
  }
  return formatSize(text.length);
}

export interface JsonToken {
  text: string;
  kind: '' | 'k' | 's';
}

const STRING_RE = /"(?:[^"\\\n]|\\.)*"/g;

/** Splits JSON-looking text into plain / key / string tokens (rendered as text nodes, never as HTML). */
export function tokenizeJson(text: string): JsonToken[] {
  if (!/^\s*[{[]/.test(text)) return [{ text, kind: '' }];
  const tokens: JsonToken[] = [];
  let last = 0;
  for (const match of text.matchAll(STRING_RE)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (start > last) tokens.push({ text: text.slice(last, start), kind: '' });
    const isKey = /^\s*:/.test(text.slice(end, end + 8));
    tokens.push({ text: match[0], kind: isKey ? 'k' : 's' });
    last = end;
  }
  if (last < text.length) tokens.push({ text: text.slice(last), kind: '' });
  return tokens;
}

export const TOOLS_COPY = {
  entryTitle: 'XHR 请求捕获',
  entryDesc: '记录 X 的 GraphQL 请求，导出为 JSON 供解析器调试',
  emptyIdle: '点击“开始录制”后，新的 GraphQL 请求会出现在这里',
  emptyRecording: '正在等待请求…',
  notFound: '未找到该请求',
} as const;

export function requestCountLabel(count: number): string {
  return `${count} 个请求`;
}

export const INCOMPAT_COPY = {
  entryTitle: '不兼容请求',
  entryDesc: '自动保存解析失败或丢弃了记录的请求，仅存于内存',
  switchLabel: '自动捕获',
  emptyOff: '开启后，解析不了或只解析了一部分的请求会自动保存在这里',
  emptyOn: '暂未遇到不兼容的请求',
  memoryNote: '仅存于内存，刷新页面后清空',
} as const;

export const INCOMPAT_REASON_LABEL: Record<IncompatReason, string> = {
  'handler-error': '解析出错',
  'no-instructions': '无法识别结构',
  'parse-warnings': '部分记录被丢弃',
  'invalid-json': '响应不是 JSON',
};

export function incompatCountLabel(count: number): string {
  return `${count} 条`;
}

export function droppedLabel(count: number): string {
  return `已丢弃较早的 ${count} 条`;
}

export const FOLLOW_COPY = {
  entryTitle: '关注列表导出',
  entryDesc: '打开账号的“正在关注 / 关注者”页并向下滚动，收集后导出 CSV',
  empty: '还没有收集到列表',
  emptyHint: '打开账号主页的“正在关注”或“关注者”页并向下滚动，加载到的用户会出现在这里',
  memoryNote: '仅存于内存，不会提交到 Tweet DB',
  reachedEnd: '已到底',
  scrollMore: '继续向下滚动以加载更多',
} as const;

export const FOLLOW_KIND_LABEL: Record<FollowListKind, string> = {
  'following': '正在关注',
  'followers': '关注者',
  'verified-followers': '认证关注者',
  'followers-you-know': '你认识的关注者',
};

export function followListCountLabel(count: number): string {
  return `${count} 个列表`;
}

export function followUserCountLabel(count: number): string {
  return `${count} 人`;
}
