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
 */

/**
 * Reads `stripTrailingSlash`. Anything but `true` keeps the function as it
 * was. Refused with `isSpa=true`: an SPA serves `/dir/` from `dir/index.html`
 * but `/dir` from the app shell, so the redirect would change the page served.
 */
export function resolveStripTrailingSlash(
  raw: string | undefined,
  isSpa: boolean,
): boolean {
  const on = raw?.trim() === 'true';
  if (on && isSpa) {
    throw new Error(
      `stripTrailingSlash=true cannot be combined with isSpa=true: an SPA ` +
        `serves '/dir/' from dir/index.html but '/dir' from the app shell, so ` +
        `the redirect would change the page served. Remove stripTrailingSlash, ` +
        `or set isSpa=false for a multi-page build.`,
    );
  }
  return on;
}

/**
 * Helpers inserted in the viewer-request function. `hasQueryStringHelper` =
 * the redirects prelude already defines `queryString`, so it is not repeated.
 */
export function buildTrailingSlashPrelude(hasQueryStringHelper: boolean): string {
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
  return `
function trailingSlashTarget(uri) {
  if (uri === '/' || uri.charAt(uri.length - 1) !== '/') {
    return null;
  }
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
