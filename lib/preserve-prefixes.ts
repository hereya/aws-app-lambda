import * as fs from 'fs';
import * as path from 'path';

/**
 * Prefixes of the frontend bucket left alone by deploys
 * (`frontendPreservePrefixes`) — OPT-IN.
 *
 * Every deploy copies the frontend build to the bucket and PRUNES what the
 * build no longer contains. Large media (videos) in the build are therefore
 * re-copied on every deploy, which is slow and, with a small handler, runs out
 * of memory. With `frontendPreservePrefixes=media/` the objects under `media/`
 * are excluded from the copy AND from the prune: they are uploaded once, out
 * of band (e.g. `aws s3 sync ... s3://<bucket>/media/`), and stay in place
 * across deploys. They are served by the same distribution and the same
 * default (static) behaviour, at `/media/...` — no new origin or behaviour.
 *
 * - A prefix is a relative key prefix ending in `/` (`media/`, `assets/big/`);
 *   no leading `/`, no wildcard, no `..`.
 * - Refused at synth when the build itself contains that folder: its files
 *   would silently never be uploaded.
 * - Absent = the deployment is exactly what it was before the feature.
 */

const PREFIX_RE = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*\/$/;

/**
 * Parses and validates `frontendPreservePrefixes`. Returns the prefixes
 * (possibly empty). When `distDir` is given, refuses a prefix the build
 * already holds.
 */
export function parsePreservePrefixes(
  raw: string | undefined,
  distDir?: string,
): string[] {
  const prefixes = (raw ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  for (const p of prefixes) {
    if (!PREFIX_RE.test(p) || p.split('/').some((s) => s === '.' || s === '..')) {
      throw new Error(
        `frontendPreservePrefixes: '${p}' is not a valid prefix. Use a ` +
          `relative key prefix ending in '/', such as 'media/' (no leading ` +
          `'/', no '*', no '..').`,
      );
    }
    if (seen.has(p)) {
      throw new Error(`frontendPreservePrefixes: '${p}' is listed twice.`);
    }
    seen.add(p);
    if (distDir && fs.existsSync(path.join(distDir, ...p.split('/').filter(Boolean)))) {
      throw new Error(
        `frontendPreservePrefixes: the frontend build contains '${p}'. Files ` +
          `under a preserved prefix are never uploaded by the deploy; move ` +
          `them out of the build and upload them to the bucket directly.`,
      );
    }
  }
  return prefixes;
}

/** The BucketDeployment `exclude` patterns for the given prefixes. */
export function preserveExcludePatterns(prefixes: string[]): string[] {
  return prefixes.map((p) => `${p}*`);
}
