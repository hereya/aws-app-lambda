import { after, before, describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { AppStack } from '../lib/app-stack';

const FIXTURES = path.join(__dirname, 'fixtures');

// The stack reads its inputs from the environment at construction, and in
// external-DNS mode it shells out to `aws` at synth to read the certificate
// status (any failure there means "no certificate yet"). A stub `aws` that
// always fails keeps these tests offline and credential-free.
let tmpRoot: string;
let fakeBin: string;
const savedEnv = { ...process.env };

function makeProject(pages: string[]): string {
  const root = fs.mkdtempSync(path.join(tmpRoot, 'project-'));
  const backend = path.join(root, 'apps/backend/dist');
  fs.mkdirSync(backend, { recursive: true });
  fs.writeFileSync(path.join(backend, 'handler.js'), 'exports.handler=1;');
  for (const page of pages) {
    const file = path.join(root, 'apps/frontend/dist', page);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '<html></html>');
  }
  return root;
}

const SITE = ['index.html', '404.html', 'prix/index.html', 'en/index.html'];

function synth(env: Record<string, string>): Template {
  process.env = {
    ...savedEnv,
    PATH: `${fakeBin}${path.delimiter}${savedEnv.PATH ?? ''}`,
    domain: 'example.com',
    ...env,
  };
  try {
    const app = new cdk.App({ outdir: fs.mkdtempSync(path.join(tmpRoot, 'out-')) });
    const stack = new AppStack(app, 'TestStack', {
      env: { account: '111111111111', region: 'eu-west-1' },
    });
    return Template.fromStack(stack);
  } finally {
    process.env = { ...savedEnv };
  }
}

function functions(t: Template): any[] {
  return Object.values(t.findResources('AWS::CloudFront::Function'));
}

function distributionConfig(t: Template): any {
  const [dist] = Object.values(t.findResources('AWS::CloudFront::Distribution'));
  return (dist as any).Properties.DistributionConfig;
}

function eventTypes(behaviour: any): string[] {
  return (behaviour.FunctionAssociations ?? []).map((a: any) => a.EventType);
}

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'app-lambda-test-'));
  fakeBin = path.join(tmpRoot, 'bin');
  fs.mkdirSync(fakeBin);
  fs.writeFileSync(path.join(fakeBin, 'aws'), '#!/bin/sh\nexit 1\n', {
    mode: 0o755,
  });
});

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('stack without notFoundPage', () => {
  for (const [isSpa, fixture] of [
    ['false', 'viewer-request.mpa.example.com.txt'],
    ['true', 'viewer-request.spa.example.com.txt'],
  ]) {
    it(`isSpa=${isSpa}: one viewer-request function, code unchanged`, () => {
      const t = synth({ hereyaProjectRootDir: makeProject(SITE), isSpa });
      const fns = functions(t);
      assert.equal(fns.length, 1);
      assert.equal(
        fns[0].Properties.FunctionCode,
        fs.readFileSync(path.join(FIXTURES, fixture), 'utf8'),
      );
      const config = distributionConfig(t);
      assert.deepEqual(eventTypes(config.DefaultCacheBehavior), ['viewer-request']);
      for (const b of config.CacheBehaviors) {
        assert.deepEqual(eventTypes(b), []);
      }
    });
  }
});

describe('stack with notFoundPage', () => {
  it('adds a viewer-response function on the default behaviour only', () => {
    const t = synth({
      hereyaProjectRootDir: makeProject(SITE),
      notFoundPage: '/404.html',
      viewerCountryPaths: '/api/m*',
    });
    assert.equal(functions(t).length, 2);
    const config = distributionConfig(t);
    assert.deepEqual(eventTypes(config.DefaultCacheBehavior), [
      'viewer-request',
      'viewer-response',
    ]);
    assert.ok(config.CacheBehaviors.length >= 5);
    for (const b of config.CacheBehaviors) {
      assert.deepEqual(eventTypes(b), [], `behaviour ${b.PathPattern}`);
    }
    assert.equal(config.CustomErrorResponses, undefined);
  });

  it('inlines the known page paths of the build', () => {
    const t = synth({
      hereyaProjectRootDir: makeProject(SITE),
      notFoundPage: '/404.html',
    });
    for (const fn of functions(t)) {
      assert.match(
        fn.Properties.FunctionCode,
        /var KNOWN_PAGES = \{"\/":1,"\/404":1,"\/en":1,"\/prix":1\};/,
      );
    }
  });

  it('refuses isSpa=true', () => {
    assert.throws(
      () =>
        synth({
          hereyaProjectRootDir: makeProject(SITE),
          notFoundPage: '/404.html',
          isSpa: 'true',
        }),
      /notFoundPage cannot be combined with isSpa=true/,
    );
  });

  it('refuses a page missing from the build', () => {
    assert.throws(
      () =>
        synth({
          hereyaProjectRootDir: makeProject(SITE),
          notFoundPage: '/not-there.html',
        }),
      /does not exist in the frontend build/,
    );
  });

  it('refuses a build whose page list would overflow the function size cap', () => {
    const many = Array.from(
      { length: 400 },
      (_, i) => `section-${i}/a-rather-long-page-name-${i}/index.html`,
    );
    assert.throws(
      () =>
        synth({
          hereyaProjectRootDir: makeProject([...SITE, ...many]),
          notFoundPage: '/404.html',
        }),
      /above the .*-byte guard/,
    );
  });
});

describe('stack with isSpa', () => {
  const SPA_SITE = ['index.html', 'docs/index.html', 'assets/app.js'];

  it('without spaEdgeRewrite keeps the legacy error responses', () => {
    const t = synth({ hereyaProjectRootDir: makeProject(SPA_SITE), isSpa: 'true' });
    const codes = distributionConfig(t).CustomErrorResponses.map((r: any) => r.ErrorCode);
    assert.deepEqual(codes, [404, 403]);
  });

  it('with spaEdgeRewrite: no error responses, function on the default behaviour only', () => {
    const t = synth({
      hereyaProjectRootDir: makeProject(SPA_SITE),
      isSpa: 'true',
      spaEdgeRewrite: 'true',
      viewerCountryPaths: '/api/m*',
    });
    const config = distributionConfig(t);
    assert.equal(config.CustomErrorResponses, undefined);
    assert.deepEqual(eventTypes(config.DefaultCacheBehavior), ['viewer-request']);
    assert.ok(config.CacheBehaviors.length >= 5);
    for (const b of config.CacheBehaviors) {
      assert.deepEqual(eventTypes(b), [], `behaviour ${b.PathPattern}`);
    }
    const fns = functions(t);
    assert.equal(fns.length, 1);
    const code = fns[0].Properties.FunctionCode as string;
    assert.match(code, /var SPA_INDEX_DIRS = \{"\/docs":1\};/);
    assert.match(code, /"\^\/api\/m\.\*\$"/);
  });

  it('refuses spaEdgeRewrite without isSpa', () => {
    assert.throws(
      () => synth({ hereyaProjectRootDir: makeProject(SITE), spaEdgeRewrite: 'true' }),
      /requires isSpa=true/,
    );
  });
});

describe('stack with redirects', () => {
  it('inlines the rules in the viewer-request function', () => {
    const t = synth({
      hereyaProjectRootDir: makeProject(SITE),
      notFoundPage: '/404.html',
      redirects: '/old-page -> /, /en/old-page -> /en',
    });
    const codes = functions(t).map((f) => f.Properties.FunctionCode as string);
    const request = codes.find((c) => c.includes('var REDIRECTS'));
    assert.ok(request, 'viewer-request carries the rules');
    assert.match(request!, /var REDIRECTS = \{"\/old-page":"\/","\/en\/old-page":"\/en"\};/);
  });

  it('refuses a redirect that would hide a page of the build', () => {
    assert.throws(
      () =>
        synth({
          hereyaProjectRootDir: makeProject(SITE),
          redirects: '/prix -> /',
        }),
      /still a page of the build/,
    );
  });
});

describe('stack with stripTrailingSlash', () => {
  it('adds the redirect to the viewer-request function', () => {
    const t = synth({
      hereyaProjectRootDir: makeProject(SITE),
      notFoundPage: '/404.html',
      stripTrailingSlash: 'true',
    });
    const codes = functions(t).map((f) => f.Properties.FunctionCode as string);
    assert.ok(codes.some((c) => c.includes('function trailingSlashTarget(')));
  });

  it('absent or false = the function code is unchanged', () => {
    const code = (env: Record<string, string>) =>
      functions(synth({ hereyaProjectRootDir: makeProject(SITE), ...env }))
        .map((f) => f.Properties.FunctionCode as string)
        .sort();
    assert.deepEqual(code({ stripTrailingSlash: 'false' }), code({}));
  });

  it('inlines the exclusions', () => {
    const t = synth({
      hereyaProjectRootDir: makeProject(SITE),
      stripTrailingSlash: 'true',
      stripTrailingSlashExclude: '/app/*',
    });
    const codes = functions(t).map((f) => f.Properties.FunctionCode as string);
    assert.ok(codes.some((c) => c.includes('var TS_KEEP_PREFIXES = ["/app/"];')));
  });

  it('refuses isSpa=true', () => {
    assert.throws(
      () =>
        synth({
          hereyaProjectRootDir: makeProject(SITE),
          isSpa: 'true',
          stripTrailingSlash: 'true',
        }),
      /cannot be combined with isSpa=true/,
    );
  });
});

describe('frontend deployment memory', () => {
  const memories = (t: ReturnType<typeof synth>) =>
    Object.values(t.toJSON().Resources ?? {})
      .filter((r: any) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r.Properties?.Layers ?? '').includes('AwsCliLayer'))
      .map((r: any) => r.Properties.MemorySize);

  it('defaults to 1024 MB (CDK default 128 runs out of memory on media)', () => {
    assert.deepEqual(memories(synth({ hereyaProjectRootDir: makeProject(SITE) })), [1024]);
  });

  it('frontendDeploymentMemoryMb overrides it, and out-of-range is refused', () => {
    assert.deepEqual(memories(synth({ hereyaProjectRootDir: makeProject(SITE), frontendDeploymentMemoryMb: '2048' })), [2048]);
    assert.throws(() => synth({ hereyaProjectRootDir: makeProject(SITE), frontendDeploymentMemoryMb: '64' }), /frontendDeploymentMemoryMb/);
  });
});

describe('frontendPreservePrefixes', () => {
  const deployment = (t: ReturnType<typeof synth>) =>
    Object.values(t.findResources('Custom::CDKBucketDeployment'))[0] as any;
  const outputs = (t: ReturnType<typeof synth>) => Object.keys(t.toJSON().Outputs ?? {});

  it('absent: no exclude, no bucket-name output (deployment unchanged)', () => {
    const t = synth({ hereyaProjectRootDir: makeProject(SITE) });
    assert.equal(deployment(t).Properties.Exclude, undefined);
    assert.equal(deployment(t).Properties.Prune, true);
    assert.ok(!outputs(t).includes('frontendBucketName'));
  });

  it('media/: excluded from copy and prune, bucket name exported', () => {
    const t = synth({ hereyaProjectRootDir: makeProject(SITE), frontendPreservePrefixes: 'media/, big/files/' });
    assert.deepEqual(deployment(t).Properties.Exclude, ['media/*', 'big/files/*']);
    assert.equal(deployment(t).Properties.Prune, true);
    assert.ok(outputs(t).includes('frontendBucketName'));
  });

  it('refused when the build itself holds the prefix', () => {
    assert.throws(
      () => synth({ hereyaProjectRootDir: makeProject([...SITE, 'media/a.mp4']), frontendPreservePrefixes: 'media/' }),
      /frontend build contains 'media\/'/,
    );
  });
});
