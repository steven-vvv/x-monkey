import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import type { ZodIssue, ZodTypeAny } from 'zod';
import * as tweetRawSchema from '../src/schema/tweet-raw-schema';
import * as relaySchema from '../src/schema/tweet-raw-schema-relay';

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

type SchemaKind = 'old' | 'relay';

interface RootTweetResultNode {
  file: string;
  path: string;
  value: unknown;
  kind: SchemaKind;
}

interface ParseFailure {
  file: string;
  path: string;
  typename: string | null;
  message: string;
}

interface FieldCoverageStat {
  fieldName: string;
  optional: boolean;
  presentCount: number;
  missingCount: number;
}

interface ObjectCoverageStat {
  objectName: string;
  objectCount: number;
  fields: Map<string, FieldCoverageStat>;
}

const ROOT = resolve(process.cwd());
const DUMPS_DIR = join(ROOT, 'dumps');

/** 旧版网页端：只认 `tweet_results.result`。 */
const OLD_TWEET_RESULT_TYPENAMES = new Set([
  'Tweet',
  'TweetWithVisibilityResults',
  'TweetTombstone',
]);
/** 新版（Relay）网页端的帖子根节点类型。 */
const RELAY_TWEET_RESULT_TYPENAMES = new Set([
  'Tweet',
  'TweetWithVisibilityResults',
  'TweetUnavailable',
]);
/** 新版里可能直接挂帖子根节点的容器字段，节点位于容器的 `result` 下。 */
const RELAY_ROOT_CONTAINER_KEYS = new Set([
  'tweet_results',
  'tweet_result_by_rest_id',
  'quoted_tweet_results',
  'nested_quoted_tweet_results',
  'reply_to_results',
  'retweeted_status_results',
]);

interface SchemaSuite {
  kind: SchemaKind;
  title: string;
  module: Record<string, unknown>;
  entry: ZodTypeAny;
  entryName: string;
  schemaNames: Map<ZodTypeAny, string>;
  coverageStats: Map<string, ObjectCoverageStat>;
  roots: RootTweetResultNode[];
  failures: ParseFailure[];
}

function createSuite(
  kind: SchemaKind,
  title: string,
  module: Record<string, unknown>,
  entryName: string,
): SchemaSuite {
  return {
    kind,
    title,
    module,
    entry: module[entryName] as ZodTypeAny,
    entryName,
    schemaNames: new Map(),
    coverageStats: new Map(),
    roots: [],
    failures: [],
  };
}

const suites: Record<SchemaKind, SchemaSuite> = {
  old: createSuite('old', 'Old Web Client', tweetRawSchema, 'TweetResultSchema'),
  relay: createSuite('relay', 'Relay Web Client', relaySchema, 'RelayTweetResultSchema'),
};

function listJsonFiles(dir: string): string[] {
  const result: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push(...listJsonFiles(fullPath));
      continue;
    }
    if (entry.isFile() && entry.name.endsWith('.json')) {
      result.push(fullPath);
    }
  }

  return result.sort();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function unwrapSchema(schema: ZodTypeAny): ZodTypeAny {
  let current = schema;

  while (true) {
    const type = current.def?.type;

    if (type === 'lazy') {
      current = current.def.getter();
      continue;
    }

    if (
      type === 'optional'
      || type === 'nullable'
      || type === 'default'
      || type === 'prefault'
      || type === 'catch'
      || type === 'nonoptional'
    ) {
      current = current.def.innerType;
      continue;
    }

    if (type === 'pipe') {
      current = current.def.out;
      continue;
    }

    return current;
  }
}

function registerExportedSchemaNames(suite: SchemaSuite) {
  for (const [exportName, value] of Object.entries(suite.module)) {
    if (!exportName.endsWith('Schema')) continue;
    if (!value || typeof value !== 'object' || !('def' in value)) continue;

    const rawSchema = value as ZodTypeAny;
    suite.schemaNames.set(rawSchema, exportName.replace(/Schema$/, ''));

    const resolved = unwrapSchema(rawSchema);
    if (resolved.def?.type !== 'object') continue;

    const schemaName = exportName.replace(/Schema$/, '');
    if (!suite.schemaNames.has(resolved)) {
      suite.schemaNames.set(resolved, schemaName);
    }
  }
}

function getObjectName(
  suite: SchemaSuite,
  schemaInput: ZodTypeAny,
  schema: ZodTypeAny,
  fallbackName: string,
): string {
  return suite.schemaNames.get(schemaInput) ?? suite.schemaNames.get(schema) ?? fallbackName;
}

function getOrCreateObjectStat(suite: SchemaSuite, objectName: string): ObjectCoverageStat {
  let stat = suite.coverageStats.get(objectName);
  if (!stat) {
    stat = {
      objectName,
      objectCount: 0,
      fields: new Map(),
    };
    suite.coverageStats.set(objectName, stat);
  }
  return stat;
}

function getOrCreateFieldStat(
  objectStat: ObjectCoverageStat,
  fieldName: string,
  optional: boolean,
): FieldCoverageStat {
  let stat = objectStat.fields.get(fieldName);
  if (!stat) {
    stat = {
      fieldName,
      optional,
      presentCount: 0,
      missingCount: 0,
    };
    objectStat.fields.set(fieldName, stat);
  }
  return stat;
}

function selectUnionOption(schema: ZodTypeAny, value: unknown): ZodTypeAny | null {
  for (const option of schema.def.options as ZodTypeAny[]) {
    if ((option as ZodTypeAny).safeParse(value).success) {
      return option;
    }
  }
  return null;
}

function walkCoverage(
  suite: SchemaSuite,
  schemaInput: ZodTypeAny,
  value: unknown,
  fallbackName: string,
) {
  const schema = unwrapSchema(schemaInput);
  const type = schema.def?.type;

  if (type === 'union') {
    const option = selectUnionOption(schema, value);
    if (option) {
      walkCoverage(suite, option, value, fallbackName);
    }
    return;
  }

  if (type === 'array') {
    if (!Array.isArray(value)) return;
    for (const item of value) {
      walkCoverage(suite, schema.def.element, item, `${fallbackName}[]`);
    }
    return;
  }

  if (type !== 'object' || !isPlainObject(value)) {
    return;
  }

  const objectName = getObjectName(suite, schemaInput, schema, fallbackName);
  const objectStat = getOrCreateObjectStat(suite, objectName);
  objectStat.objectCount++;

  for (const [fieldName, fieldSchema] of Object.entries(schema.def.shape as Record<string, ZodTypeAny>)) {
    const fieldStat = getOrCreateFieldStat(objectStat, fieldName, fieldSchema.isOptional());
    const hasField = Object.prototype.hasOwnProperty.call(value, fieldName);

    if (!hasField) {
      fieldStat.missingCount++;
      continue;
    }

    fieldStat.presentCount++;
    walkCoverage(suite, fieldSchema, value[fieldName], `${objectName}.${fieldName}`);
  }
}

/**
 * 判定一个帖子根节点属于旧版还是新版（Relay）网页端。
 *
 * 旧版的 `Tweet` 把正文放在 `legacy.full_text`，新版把正文放到 `details.full_text`，
 * `legacy` 只剩残留字段。`TweetWithVisibilityResults` 看内层 `tweet`。
 * 因此：`legacy.full_text` 是字符串 → 旧版，否则 → 新版。
 * 例外：`TweetTombstone` 只存在于旧版，`TweetUnavailable` 只存在于新版。
 */
function classifyRoot(node: Record<string, unknown>): SchemaKind {
  if (node.__typename === 'TweetTombstone') return 'old';
  if (node.__typename === 'TweetUnavailable') return 'relay';

  const inner = node.__typename === 'TweetWithVisibilityResults' && isPlainObject(node.tweet)
    ? node.tweet
    : node;
  const legacy = inner.legacy;
  return isPlainObject(legacy) && typeof legacy.full_text === 'string' ? 'old' : 'relay';
}

/**
 * 收集帖子根节点。
 *
 * 旧版：沿用 `tweet_results.result`，并继续向下查找。
 * 新版：`RELAY_ROOT_CONTAINER_KEYS` 容器的 `result`；找到后不再向下，
 * 被引用、被回复、转推的帖子由 `RelayTweetResultSchema` 递归校验。
 */
function collectTweetResultRoots(
  value: unknown,
  file: string,
  currentPath = '',
  roots: RootTweetResultNode[] = [],
): RootTweetResultNode[] {
  if (!isPlainObject(value) && !Array.isArray(value)) {
    return roots;
  }

  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      collectTweetResultRoots(item, file, `${currentPath}[${index}]`, roots);
    });
    return roots;
  }

  for (const [key, child] of Object.entries(value)) {
    const childPath = currentPath ? `${currentPath}.${key}` : key;

    if (RELAY_ROOT_CONTAINER_KEYS.has(key) && isPlainObject(child) && isPlainObject(child.result)) {
      const node = child.result;
      const typename = typeof node.__typename === 'string' ? node.__typename : null;
      if (typename) {
        const kind = classifyRoot(node);
        if (kind === 'relay' && RELAY_TWEET_RESULT_TYPENAMES.has(typename)) {
          roots.push({ file, path: `${childPath}.result`, value: node, kind });
          continue;
        }
        if (kind === 'old' && key === 'tweet_results' && OLD_TWEET_RESULT_TYPENAMES.has(typename)) {
          roots.push({ file, path: `${childPath}.result`, value: node, kind });
        }
      }
    }

    collectTweetResultRoots(child, file, childPath, roots);
  }

  return roots;
}

function formatFieldList(fields: string[]): string {
  return fields.length === 0 ? '(none)' : fields.join(', ');
}

/** 取联合校验里最贴近的叶子问题，避免只看到 "Invalid input"。 */
function describeIssues(issues: ZodIssue[]): string {
  const leaves = flattenIssues(issues);
  const first = leaves[0];
  if (!first) return 'Unknown parse error';
  const where = first.path.length > 0 ? `${first.path.join('.')}: ` : '';
  const detail = first.code === 'unrecognized_keys'
    ? `unrecognized key(s) ${first.keys.join(', ')}`
    : first.message;
  return `${where}${detail}`;
}

function flattenIssues(issues: ZodIssue[]): ZodIssue[] {
  const result: ZodIssue[] = [];
  for (const issue of issues) {
    if (issue.code !== 'invalid_union') {
      result.push(issue);
      continue;
    }

    // 选“问题最少”的分支；`__typename` 不匹配的分支排在最后。
    const branches = (issue.errors as ZodIssue[][])
      .map((branch) => ({
        leaves: flattenIssues(branch).map((leaf) => ({
          ...leaf,
          path: [...issue.path, ...leaf.path],
        }) as ZodIssue),
        typenameMismatch: branch.some((leaf) => leaf.path[0] === '__typename'),
      }))
      .sort((a, b) => Number(a.typenameMismatch) - Number(b.typenameMismatch)
        || a.leaves.length - b.leaves.length);
    result.push(...(branches[0]?.leaves ?? [issue]));
  }
  return result;
}

function reportSuite(suite: SchemaSuite, moduleFile: string) {
  const zeroHitOptionalFields = [...suite.coverageStats.values()]
    .map((objectStat) => ({
      objectName: objectStat.objectName,
      objectCount: objectStat.objectCount,
      fields: [...objectStat.fields.values()]
        .filter((field) => field.optional && field.presentCount === 0)
        .map((field) => field.fieldName)
        .sort(),
    }))
    .filter((item) => item.fields.length > 0)
    .sort((a, b) => a.objectName.localeCompare(b.objectName));

  const unseenExportedObjects = [...suite.schemaNames.entries()]
    .map(([, objectName]) => objectName)
    .filter((objectName, index, arr) => arr.indexOf(objectName) === index)
    .filter((objectName) => !suite.coverageStats.has(objectName))
    .sort();

  console.log(`# ${suite.title} (${moduleFile})`);
  console.log(`- tweet-result-roots: ${suite.roots.length}`);
  console.log(`- parse-failures: ${suite.failures.length}`);
  console.log(`- observed-object-schemas: ${suite.coverageStats.size}`);
  console.log();

  console.log('## Optional Fields Never Seen In Samples');
  if (zeroHitOptionalFields.length === 0) {
    console.log('- (none)');
  } else {
    for (const item of zeroHitOptionalFields) {
      console.log(`- ${item.objectName} (objects=${item.objectCount}): ${formatFieldList(item.fields)}`);
    }
  }
  console.log();

  console.log('## Exported Object Schemas Never Reached');
  console.log(`- ${formatFieldList(unseenExportedObjects)}`);
  console.log();

  console.log('## Parse Failures');
  if (suite.failures.length === 0) {
    console.log('- (none)');
  } else {
    for (const failure of suite.failures.slice(0, 20)) {
      console.log(`- ${failure.file} :: ${failure.path} :: ${failure.typename ?? '(unknown)'} :: ${failure.message}`);
    }
    if (suite.failures.length > 20) {
      console.log(`- ... ${suite.failures.length - 20} more`);
    }
  }
  console.log();
}

function main() {
  const suiteList = [suites.old, suites.relay];
  for (const suite of suiteList) {
    registerExportedSchemaNames(suite);
  }

  const files = listJsonFiles(DUMPS_DIR);

  for (const filePath of files) {
    const relFile = relative(ROOT, filePath);
    const json = JSON.parse(readFileSync(filePath, 'utf8')) as JsonValue;
    for (const root of collectTweetResultRoots(json, relFile)) {
      suites[root.kind].roots.push(root);
    }
  }

  for (const suite of suiteList) {
    for (const root of suite.roots) {
      const parsed = suite.entry.safeParse(root.value);
      if (!parsed.success) {
        suite.failures.push({
          file: root.file,
          path: root.path,
          typename: isPlainObject(root.value) && typeof root.value.__typename === 'string'
            ? root.value.__typename
            : null,
          message: describeIssues(parsed.error.issues),
        });
        continue;
      }

      walkCoverage(suite, suite.entry, root.value, suite.entryName.replace(/Schema$/, ''));
    }
  }

  const totalRoots = suiteList.reduce((sum, suite) => sum + suite.roots.length, 0);
  const totalFailures = suiteList.reduce((sum, suite) => sum + suite.failures.length, 0);

  console.log('# Tweet Raw Schema Coverage');
  console.log(`- json-files: ${files.length}`);
  console.log(`- tweet-result-roots: ${totalRoots} (old: ${suites.old.roots.length}, relay: ${suites.relay.roots.length})`);
  console.log(`- parse-failures: ${totalFailures}`);
  console.log();

  reportSuite(suites.old, 'src/schema/tweet-raw-schema.ts');
  reportSuite(suites.relay, 'src/schema/tweet-raw-schema-relay.ts');

  if (totalFailures > 0) {
    process.exitCode = 1;
  }
}

main();
