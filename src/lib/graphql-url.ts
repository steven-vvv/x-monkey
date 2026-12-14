/**
 * X GraphQL request URLs. The web client used `https://x.com/i/api/graphql/<id>/<Operation>` until 2026-12; the
 * Relay client seen on 2026-12-14 calls `https://api.x.com/graphql/<id>/<Operation>Query` (GET for the Following
 * feed, which used to be a POST). Both forms are accepted.
 */
const GRAPHQL_URL_RE = /^https:\/\/(?:x\.com\/i\/api|api\.x\.com)\/graphql\/([^/?#]+)\/([^/?#]+)/;

export interface GraphqlUrlParts {
  graphqlId: string;
  operationName: string;
}

export function parseGraphqlUrl(url: string): GraphqlUrlParts | null {
  const match = GRAPHQL_URL_RE.exec(url);
  return match ? { graphqlId: match[1], operationName: match[2] } : null;
}

export function isGraphqlUrl(url: string): boolean {
  return GRAPHQL_URL_RE.test(url);
}

const RELAY_SUFFIX = 'Query';

/**
 * Looks an operation up by its name, then by the name without the Relay `Query` suffix
 * (`HomeLatestTimelineQuery` → `HomeLatestTimeline`), so tables keyed by the old names keep working.
 */
export function lookupOperation<T>(operationName: string, lookup: (name: string) => T | undefined): T | undefined {
  const direct = lookup(operationName);
  if (direct !== undefined) return direct;
  if (operationName.length > RELAY_SUFFIX.length && operationName.endsWith(RELAY_SUFFIX)) {
    return lookup(operationName.slice(0, -RELAY_SUFFIX.length));
  }
  return undefined;
}
