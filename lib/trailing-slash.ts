/**
 * One canonical URL per page (`stripTrailingSlash`) — OPT-IN.
 *
 * A multi-page static build serves `/docs` and `/docs/` with the same page
 * (both are rewritten to `docs/index.html`), so search engines index the two
 * addresses as duplicates. With `stripTrailingSlash=true` the viewer-request
 * function of the DEFAULT (static) behaviour answers any path ending in `/`
 * — the root `/` excepted — with a 301 to the same path without it, query
 * string kept.
 *
 * - GET and HEAD only: another method passes through unchanged (a 301 would
 *   turn a POST into a GET in most clients).
 * - Backend behaviours (/api/*, /mcp, /oauth/*, /.well-known/*) never run this
 *   function, so their paths are never redirected.
 * - Runs of `/` are collapsed in the target, so `//evil.example/` can never
 *   become a protocol-relative `Location: //evil.example` (open redirect);
 *   `//` alone goes to `/`.
 * - The `Location` is a path on the same host, never an absolute URL.
 * - `stripTrailingSlashExclude` (comma-separated) leaves paths alone: an
 *   exact path (`/app/`) or a prefix ending in `*` (`/app/*`). Meant for a
 *   section whose URLs are BUILT on the slash, e.g. an installed PWA whose
 *   manifest scope / start_url and service worker scope are `/app/`.
 */

export interface TrailingSlashOptions {
  /** Exact paths, or prefixes ending in `*`, never redirected. */
  exclude: string[];
}

const EXCLUDE_RE = /^\/[^\s?#,*]*\*?$/;

/**
 * Reads `stripTrailingSlash`. Anything but `true` keeps the function as it
 * was. Refused with `isSpa=true`: an SPA serves `/dir/` from `dir/index.html`
 * but `/dir` from the app shell, so the redirect would change the page served.
 */
export function resolveStripTrailingSlash(
  raw: string | undefined,
  isSpa: boolean,
  rawExclude?: string,
): TrailingSlashOptions | undefined {
  const on = raw?.trim() === 'true';
  const exclude = (rawExclude ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (exclude.length > 0 && !on) {
    throw new Error(
      `stripTrailingSlashExclude is set but stripTrailingSlash is not 'true'. ` +
        `Remove the exclusion, or turn the redirect on.`,
    );
  }
  for (const p of exclude) {
    if (!EXCLUDE_RE.test(p)) {
      throw new Error(
        `stripTrailingSlashExclude: '${p}' is not an absolute path or a ` +
          `prefix ending in '*' (e.g. '/app/' or '/app/*'). No space, query ` +
          `string or fragment, and '*' only at the end.`,
      );
    }
  }
  if (on && isSpa) {
    throw new Error(
      `stripTrailingSlash=true cannot be combined with isSpa=true: an SPA ` +
        `serves '/dir/' from dir/index.html but '/dir' from the app shell, so ` +
        `the redirect would change the page served. Remove stripTrailingSlash, ` +
        `or set isSpa=false for a multi-page build.`,
    );
  }
  return on ? { exclude } : undefined;
}

/**
 * Helpers inserted in the viewer-request function. `hasQueryStringHelper` =
 * the redirects prelude already defines `queryString`, so it is not repeated.
 */
export function buildTrailingSlashPrelude(
  opts: TrailingSlashOptions,
  hasQueryStringHelper: boolean,
): string {
  const exact: Record<string, 1> = {};
  const prefixes: string[] = [];
  for (const p of opts.exclude) {
    if (p.endsWith('*')) prefixes.push(p.slice(0, -1));
    else exact[p] = 1;
  }
  const keep =
    opts.exclude.length === 0
      ? ''
      : `
  if (TS_KEEP[uri] === 1) {
    return null;
  }
  for (var i = 0; i < TS_KEEP_PREFIXES.length; i++) {
    if (uri.startsWith(TS_KEEP_PREFIXES[i])) {
      return null;
    }
  }`;
  const keepVars =
    opts.exclude.length === 0
      ? ''
      : `
var TS_KEEP = ${JSON.stringify(exact)};
var TS_KEEP_PREFIXES = ${JSON.stringify(prefixes)};
`;
  const qs = hasQueryStringHelper
    ? ''
    : `
function queryString(qs) {
  var parts = [];
  for (var k in qs) {
    var v = qs[k];
    var values = v.multiValue ? v.multiValue : [v];
    for (var i = 0; i < values.length; i++) {
      parts.push(values[i].value === '' ? k : k + '=' + values[i].value);
    }
  }
  return parts.length ? '?' + parts.join('&') : '';
}
`;
  return `${keepVars}
function trailingSlashTarget(uri) {
  if (uri === '/' || uri.charAt(uri.length - 1) !== '/') {
    return null;
  }${keep}
  var p = uri.replace(/\\/{2,}/g, '/');
  while (p.length > 1 && p.charAt(p.length - 1) === '/') {
    p = p.slice(0, -1);
  }
  return p === '' ? '/' : p;
}
${qs}`;
}

export function buildTrailingSlashBlock(): string {
  return `
  // 1a'. Trailing slash -> same path without it (opt-in), GET/HEAD only
  var method = request.method || 'GET';
  if (method === 'GET' || method === 'HEAD') {
    var canonical = trailingSlashTarget(uri);
    if (canonical !== null) {
      return {
        statusCode: 301,
        statusDescription: 'Moved Permanently',
        headers: { location: { value: canonical + queryString(request.querystring || {}) } }
      };
    }
  }
`;
}
