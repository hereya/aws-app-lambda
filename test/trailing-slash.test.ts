import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as vm from 'vm';
import { buildCloudFrontFunctionCode } from '../lib/cloudfront-functions';
import { parseRedirects } from '../lib/redirects';
import { resolveStripTrailingSlash } from '../lib/trailing-slash';

const DOMAIN = 'example.com';

function load(code: string): (event: any) => any {
  return vm.runInNewContext(`${code}\n;handler`, {}) as (event: any) => any;
}

function event(
  uri: string,
  opts: { method?: string; querystring?: Record<string, any>; host?: string } = {},
) {
  return {
    request: {
      method: opts.method ?? 'GET',
      uri,
      querystring: opts.querystring ?? {},
      headers: { host: { value: opts.host ?? DOMAIN } },
    },
  };
}

describe('resolveStripTrailingSlash', () => {
  it('only the string true turns it on', () => {
    assert.equal(resolveStripTrailingSlash(undefined, false), undefined);
    assert.equal(resolveStripTrailingSlash('', false), undefined);
    assert.equal(resolveStripTrailingSlash('false', false), undefined);
    assert.deepEqual(resolveStripTrailingSlash(' true ', false), { exclude: [] });
    assert.deepEqual(resolveStripTrailingSlash('true', false, ' /app/*, /keep/ '), {
      exclude: ['/app/*', '/keep/'],
    });
  });

  it('validates the exclusions', () => {
    assert.throws(() => resolveStripTrailingSlash(undefined, false, '/app/*'), /is not 'true'/);
    for (const bad of ['app/', '/a b/', '/a*/b', '/a/?x', '*']) {
      assert.throws(() => resolveStripTrailingSlash('true', false, bad), /not an absolute path/);
    }
  });

  it('refuses isSpa=true', () => {
    assert.throws(() => resolveStripTrailingSlash('true', true), /isSpa=true/);
    assert.doesNotThrow(() => resolveStripTrailingSlash('false', true));
  });
});

describe('viewer-request without stripTrailingSlash', () => {
  it('the function code is unchanged', () => {
    for (const isSpa of [false, true]) {
      assert.equal(
        buildCloudFrontFunctionCode({ domain: DOMAIN, isSpa, stripTrailingSlash: undefined }),
        buildCloudFrontFunctionCode({ domain: DOMAIN, isSpa }),
      );
    }
  });
});

describe('viewer-request with stripTrailingSlash', () => {
  const variants: Array<[string, Parameters<typeof buildCloudFrontFunctionCode>[0]]> = [
    ['alone', { domain: DOMAIN, isSpa: false, stripTrailingSlash: { exclude: [] } }],
    [
      'with notFoundPage and redirects',
      {
        domain: DOMAIN,
        isSpa: false,
        stripTrailingSlash: { exclude: [] },
        notFound: { page: '/404.html', knownPaths: ['/', '/404', '/en', '/en/terms'] },
        redirects: parseRedirects('/old-page -> /en'),
      },
    ],
  ];
  for (const [label, opts] of variants) {
    const handler = load(buildCloudFrontFunctionCode(opts));

    const cases: Array<[string, string]> = [
      ['/en/', '/en'],
      ['/en/terms/', '/en/terms'],
      ['/en/terms///', '/en/terms'],
      ['/en//terms/', '/en/terms'],
      ['//', '/'],
      ['///', '/'],
      ['//evil.example/', '/evil.example'],
    ];
    for (const [uri, location] of cases) {
      it(`${label}: GET ${uri} -> 301 ${location}`, () => {
        const res = handler(event(uri));
        assert.equal(res.statusCode, 301);
        assert.equal(res.statusDescription, 'Moved Permanently');
        assert.equal(res.headers.location.value, location);
      });
    }

    it(`${label}: HEAD redirects too`, () => {
      assert.equal(handler(event('/en/', { method: 'HEAD' })).statusCode, 301);
    });

    it(`${label}: keeps the query string`, () => {
      const res = handler(
        event('/en/', {
          querystring: {
            utm_source: { value: 'ads' },
            tag: { value: 'a', multiValue: [{ value: 'a' }, { value: 'b' }] },
            flag: { value: '' },
          },
        }),
      );
      assert.equal(res.headers.location.value, '/en?utm_source=ads&tag=a&tag=b&flag');
    });

    it(`${label}: the root and slash-less paths are not redirected`, () => {
      assert.equal(handler(event('/')).uri, '/index.html');
      assert.equal(handler(event('/en')).uri, '/en/index.html');
      assert.equal(handler(event('/style.css')).uri, '/style.css');
    });

    it(`${label}: other methods pass through`, () => {
      for (const method of ['POST', 'PUT', 'DELETE', 'OPTIONS']) {
        const res = handler(event('/en/', { method }));
        assert.equal(res.statusCode, undefined);
        assert.equal(res.uri, '/en/index.html');
      }
    });

    it(`${label}: www goes to the apex first`, () => {
      const res = handler(event('/en/', { host: `www.${DOMAIN}` }));
      assert.equal(res.headers.location.value, `https://${DOMAIN}/en/`);
    });
  }

  it('a redirect source with a trailing slash goes to its target in one hop', () => {
    const handler = load(
      buildCloudFrontFunctionCode({
        domain: DOMAIN,
        isSpa: false,
        stripTrailingSlash: { exclude: [] },
        redirects: parseRedirects('/old-page -> /en'),
      }),
    );
    const res = handler(event('/old-page/', { querystring: { a: { value: '1' } } }));
    assert.equal(res.headers.location.value, '/en?a=1');
  });

  it('leaves excluded paths alone', () => {
    const handler = load(
      buildCloudFrontFunctionCode({
        domain: DOMAIN,
        isSpa: false,
        stripTrailingSlash: resolveStripTrailingSlash('true', false, '/app/*, /keep/'),
      }),
    );
    assert.equal(handler(event('/app/')).uri, '/app/index.html');
    assert.equal(handler(event('/app/link/')).uri, '/app/link/index.html');
    assert.equal(handler(event('/keep/')).uri, '/keep/index.html');
    assert.equal(handler(event('/keep/sub/')).headers.location.value, '/keep/sub');
    assert.equal(handler(event('/apples/')).headers.location.value, '/apples');
    assert.equal(handler(event('/app')).uri, '/app/index.html');
  });

  it('defines queryString once when combined with redirects', () => {
    const code = buildCloudFrontFunctionCode({
      domain: DOMAIN,
      isSpa: false,
      stripTrailingSlash: { exclude: [] },
      redirects: parseRedirects('/old-page -> /en'),
    });
    assert.equal(code.match(/function queryString\(/g)?.length, 1);
  });
});
