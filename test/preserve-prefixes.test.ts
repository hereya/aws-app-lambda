import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { parsePreservePrefixes, preserveExcludePatterns } from '../lib/preserve-prefixes';

describe('parsePreservePrefixes', () => {
  it('absent or empty = none', () => {
    assert.deepEqual(parsePreservePrefixes(undefined), []);
    assert.deepEqual(parsePreservePrefixes(' , '), []);
  });

  it('accepts relative prefixes ending in /', () => {
    assert.deepEqual(parsePreservePrefixes('media/, a/b-c_d.e/'), ['media/', 'a/b-c_d.e/']);
    assert.deepEqual(preserveExcludePatterns(['media/']), ['media/*']);
  });

  it('refuses malformed, wildcard, traversal and duplicate prefixes', () => {
    for (const bad of ['/media/', 'media', 'media/*', '*', '../x/', 'a/../', 'a//b/', 'a b/']) {
      assert.throws(() => parsePreservePrefixes(bad), /not a valid prefix/, bad);
    }
    assert.throws(() => parsePreservePrefixes('media/,media/'), /listed twice/);
  });
});
