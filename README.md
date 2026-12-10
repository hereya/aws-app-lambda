# hereya/aws-app-lambda

Single CDK stack that provisions a fullstack app's runtime + delivery on AWS:

- **API Gateway v2 (HTTP API)** with a Lambda integration (catch-all `ANY /` and `ANY /{proxy+}`)
- **Pre-bundled Node.js Lambda** (use `Code.fromAsset` on your `apps/backend/dist`)
- **S3 bucket** for built static frontend assets
- **CloudFront distribution** with two behaviors:
  - `/api/*` → API Gateway origin (`AllowedMethods.ALLOW_ALL`, `CachePolicy.CACHING_DISABLED`, origin-request forwards cookie `hereya_sid` + `Authorization` + `Content-Type`)
  - default `*` → S3 origin (cached, optional SPA fallback to `/index.html` when `isSpa=true`; with `spaEdgeRewrite=true` that fallback is done at the edge on this behavior only)
- **ACM certificate** in `us-east-1` for `domain` + `www.${domain}`. Two modes: auto-Route 53 (single deploy, `DnsValidatedCertificate` validated against the workspace's hosted zone) or external DNS (two deploys, `RequestCertificate` + `AddTagsToCertificate` + `DescribeCertificate` custom resources). The cert is tagged with `hereya:stackName=<stack>` after creation so that a tag-filtered synth-time lookup can find THIS stack's cert without colliding with unrelated certs for the same hostname elsewhere in the account. **Non-blocking** in external mode — pass 1 completes on the default `*.cloudfront.net` cert and emits the DNS records the operator must add.
- **CloudFront Function** on the default behavior: `www → apex 301`, the optional `redirects` (301), the optional `stripTrailingSlash` (301), then URL rewrite (SPA or MPA). With `notFoundPage`, a second function (viewer-response) on the same behavior sets the not-found page's status to 404.
- **Consolidated Secrets Manager secret** — every `secret://`-prefixed env var collected into one JSON secret. Lambda receives `HEREYA_SECRETS_ARN`; the Lambda is expected to read and inject those values on cold start (see template's `secrets.ts`).
- **IAM auto-attach** — any env var with key matching `iamPolicy*` / `IAM_POLICY_*` is JSON-parsed and its `Statement[]` is attached to the Lambda role.

## Inputs

| Var | Required | Default | Purpose |
|-----|----------|---------|---------|
| `STACK_NAME` | yes | — | CDK stack id |
| `hereyaProjectRootDir` | yes | — | Project root |
| `domain` | **yes** | — | Apex domain (e.g. `domain.xyz`) — apex + `www.${domain}` are served |
| `backendDistFolder` | no | `apps/backend/dist` | Pre-bundled Lambda code (must contain `handler.js` exporting `handler`) |
| `frontendDistFolder` | no | `apps/frontend/dist` | Built static assets |
| `lambdaHandler` | no | `handler.handler` | Handler export |
| `lambdaMemoryMb` | no | `512` | Lambda memory |
| `lambdaTimeoutSec` | no | `30` | Lambda timeout |
| `nodeRuntime` | no | `nodejs22.x` | Lambda runtime (`nodejs18.x` / `nodejs20.x` / `nodejs22.x` / `nodejs24.x`) — AWS deprecates `nodejs22.x` on 2027-04-30 |
| `isSpa` | no | `false` | SPA fallback on static origin |
| `spaEdgeRewrite` | no | — | With `isSpa=true`: `true` does the SPA fallback in the viewer-request function of the static behavior and removes the distribution-wide 403/404 error responses, so backend 4xx keep their status and body. See [SPA fallback at the edge](#spa-fallback-at-the-edge-spaedgerewrite). **Absent = legacy error responses** |
| `runMigrations` | no | `true` | Create the migration Lambda + its Custom Resource |
| `migrationHandler` | no | `migrate.handler` | Migration handler export, inside the same backend bundle |
| `migrationHashFolder` | no | `drizzle` | Folder (inside the bundle) whose files decide when migrations re-run |
| `migrationHashExtensions` | no | `.sql` | Extensions counted when hashing that folder |
| `migrationTimeoutSec` | no | `300` | Migration Lambda timeout |
| `migrationMemoryMb` | no | `512` | Migration Lambda memory |
| `scheduledWakeCron` | no | — | EventBridge expression (`cron(...)` / `rate(...)`). **Absent = the whole feature is off** |
| `scheduledWakeHandler` | no | `scheduled.handler` | Handler export woken by the cron, inside the same backend bundle |
| `scheduledWakeTimeoutSec` | no | `300` | Scheduled-wake Lambda timeout |
| `scheduledWakeMemoryMb` | no | `512` | Worker Lambda memory (cron and/or queue) |
| `workerQueue` | no | — | `true` adds an SQS queue + DLQ whose messages invoke the same worker handler. **Absent = no queue** |
| `workerQueueVisibilityTimeoutSec` | no | `scheduledWakeTimeoutSec + 60` | Recovery delay: how long before a message is handed to another worker. Must exceed the function timeout |
| `workerQueueMaxReceiveCount` | no | `4` | Deliveries before a message goes to the dead-letter queue |
| `workerQueueBatchSize` | no | `1` | Messages per invocation |
| `workerQueueMaxConcurrency` | no | `2` | Ceiling on workers running at once (minimum 2) |
| `alertTopicArn` | no | — | SNS topic the stack's alarms publish to. **Absent = no alarms at all** |
| `scheduledWakeSilenceHours` | no | — | Alarm when the **cron** handler has not run once in N hours. **Absent = no silence alarm** |
| `logAlarms` | no | — | JSON array of log lines that must never appear; each becomes a metric filter + alarm. **Absent = none** (requires `alertTopicArn`) |
| `viewerCountryPaths` | no | — | Comma-separated CloudFront path patterns that must receive `CloudFront-Viewer-Country`. **Absent = no extra behavior** |
| `notFoundPage` | no | — | URI of the site's not-found page in the frontend build (e.g. `/404.html`). Unknown page paths are served that page with status **404** instead of S3's `403 AccessDenied`. Multi-page builds only (refused with `isSpa=true`). **Absent = no change** |
| `redirects` | no | — | Comma-separated `from -> to` pairs of paths answered with a **301** at the edge, query string kept (e.g. `/old-page -> /, /en/old-page -> /en`). Refused at synth if a source is still a page of the build, the root, a loop or a chain. **Absent = no change** |
| `stripTrailingSlash` | no | — | `true`: a GET/HEAD for a path ending in `/` (root excepted) gets a **301** to the same path without it, query string kept, so `/docs/` and `/docs` are not indexed as duplicates. Static behavior only; multi-page builds only (refused with `isSpa=true`). See [One URL per page](#one-url-per-page-striptrailingslash). **Absent = no change** |
| `frontendDeploymentMemoryMb` | no | `1024` | Memory (MB, 128–10240) of the handler that copies the frontend build to the bucket and invalidates the distribution. CDK's default (128) runs out of memory on a build with a few MB of media: the handler dies without answering CloudFormation and the stack hangs until the custom resource times out (1 h), then rolls back. |
| `frontendPreservePrefixes` | no | — | Comma-separated key prefixes of the frontend bucket ending in `/` (e.g. `media/`) that deploys never copy nor prune. Large media (videos) are uploaded once out of band (`aws s3 sync ./media s3://<frontendBucketName>/media/ --cache-control "public, max-age=31536000"`) and served by the same distribution and default behavior at `/media/...`. Refused at synth if the build itself contains that folder. Exports `frontendBucketName`. Note: each deploy still invalidates `/*`, so edges re-fetch them from the bucket once. **Absent = no change** |
| `stripTrailingSlashExclude` | no | — | With `stripTrailingSlash=true`: comma-separated exact paths (`/app/`) or prefixes ending in `*` (`/app/*`) left alone, e.g. a PWA whose scope is `/app/`. **Absent = every trailing-slash path redirects** |

## Deploy-time migrations — when do they actually run?

The migration Lambda is invoked by a CloudFormation Custom Resource, and a
Custom Resource only fires when **one of its properties changes**. That property
is a hash, computed at synth time from two inputs:

1. the **migration folder** (`migrationHashFolder`, `.sql` by default), and
2. the **compiled migration handler** itself (`migrate.js` & co).

**The second input landed in 0.5.4, and it is a fix, not a refinement.** Before
that, only the folder was hashed — so a project whose migrations are *code*
rather than `.sql` files (one-shot functions gated by a sentinel row, the usual
shape for a key/value store) hashed a folder that did not exist, got the
constant `no-migrations`, and its Custom Resource fired **exactly once, at stack
creation**. The handler was redeployed on every deploy thereafter and never
invoked again. Migrations shipped, were believed applied, and did nothing —
silently, because nothing errors in that state.

Practical consequences:

- **Upgrading to 0.5.4 changes the hash for every existing stack**, so the
  Custom Resource fires once on the next deploy. That is the intended healing
  step. Your migration runner must be idempotent — Drizzle's is, and the
  sentinel pattern is by construction.
- Afterwards, migrations re-run whenever the backend bundle's migration handler
  changes, which is precisely when you have added one.
- The cost of a redundant fire is one Lambda invocation that no-ops. Nothing is
  replaced or recreated: the Custom Resource gates the app Lambda's rollout, it
  does not rebuild it.
- Set `runMigrations=false` if your backend has no database at all.

## Scheduled wake — doing something because TIME passed

Some work isn't triggered by a request: a reminder before a deadline, a notice
before a retention cut-off, any periodic sweep. Set `scheduledWakeCron` and the
stack adds an EventBridge rule that invokes a **dedicated handler out of the
same backend bundle** (default export `scheduled.handler`).

```yaml
# hereyaconfig/hereyavars/hereya-aws-app-lambda.yaml
scheduledWakeCron: cron(0 * * * ? *)   # every hour, on the hour (UTC)
```

- **Entirely opt-in.** No `scheduledWakeCron` → no rule, no Lambda, no
  permission, nothing added. An app that says nothing about schedules
  synthesizes a byte-for-byte identical template to before this feature
  existed.
- **A separate function, not a cron on the app handler.** The app handler is an
  HTTP adapter; feeding it an EventBridge event would make every app grow a
  shape-sniffing branch at its front door, where getting it wrong breaks the
  website rather than the cron. Your app learns "I was woken by the clock, not
  by a request" from *which entry point ran*.
- Same environment, secrets (`HEREYA_SECRETS_ARN`) and IAM as the app Lambda,
  and it waits for deploy-time migrations exactly like the app does.
- Retries twice, then stops (`maxEventAge` 30 min). The default EventBridge
  policy — 185 retries over 24 h — would only pile duplicate work onto an app
  already having a bad day.

⚠️ **Your handler must be idempotent.** EventBridge delivers at least once and
retries on failure, so a sweep that acts *per run* rather than *per due item*
will eventually act twice — which, for anything that emails a customer or
deletes data, is the way this feature does real harm. Mark each item done as
you handle it, and make re-running a no-op.

## Work queue — doing something the request had no time for

Some work belongs off the request path entirely: a transfer that takes minutes,
a report to build, anything whose duration is set on the other side of a wire
you do not control. API Gateway caps a request at 30 s, and no amount of tuning
inside it reaches a number someone else sets.

Set `workerQueue: "true"` and the stack adds an SQS queue, a dead-letter queue
behind it, and an event source that invokes the **same worker handler** the
cron would have (default `scheduled.handler`). The app handler is granted
`SendMessage` and receives the queue URL as `workerQueueUrl`.

```yaml
# hereyaconfig/hereyavars/hereya-aws-app-lambda.yaml
workerQueue: "true"
scheduledWakeTimeoutSec: "300"   # the worker's budget, well past the API's 30 s
```

**Prefer this to a cron whenever the work is event-shaped** — i.e. whenever
something *happened* and a job now exists. A cron for that asks a question
nobody posed: it wakes on the clock, runs thousands of times to find nothing,
writes a log line each time saying so, and still makes the caller wait up to a
full period for work that was ready the moment they asked. A queue inverts all
three — the write **is** the wake.

It also hands you, for free, the three things a cron-driven worker has to build
by hand and usually builds wrong:

| | cron | queue |
|---|---|---|
| **Retry** | your table needs an `attempts` column and a claim protocol | a failed invocation is redelivered |
| **Recovery** from an invocation killed mid-flight | a lease column, an expiry, and a sweep to notice | the message reappears after `workerQueueVisibilityTimeoutSec` |
| **Work that never succeeds** | disappears into a log | sits in the dead-letter queue, where `WorkerDlqAlarm` counts it |

- **Entirely opt-in**, same doctrine as the cron: no `workerQueue`, no queue,
  no DLQ, no event source, no permission.
- **Both triggers, one handler.** An app may set the cron, the queue, or both.
  What differs is the event shape — an SQS event carries `Records`, a scheduled
  event does not — so a handler that serves both branches on that.
- **`reportBatchItemFailures` is on.** Return `{ batchItemFailures: [...] }`
  with the ids you could not finish, and only those go back to the queue.
  Return nothing and a thrown error sends the whole batch back, redoing work
  that was already done.
- **`workerQueueVisibilityTimeoutSec` must exceed the function timeout**, or
  the queue hands the same message to a second worker while the first is still
  on it. The default (`timeout + 60`) already does.
- **Concurrency is capped at 2 by default.** Left unbounded, a burst of
  enqueues can take the account's whole Lambda concurrency and starve the app
  handler serving actual visitors — a background job taking down the website.

⚠️ **Idempotent here too.** SQS delivers at least once: the same message can
arrive twice, and a message whose worker was killed *after* the work but
*before* the delete will certainly arrive again.

## Viewer country — the header the all-viewer policy cannot carry

CloudFront knows which country a request came from. It will tell your origin —
but only if a policy asks for it, and the backend behaviours here cannot ask.
They forward *all viewer headers except Host*
(`Managed-AllViewerExceptHostHeader`, the canonical choice for an API Gateway
origin, which answers a forwarded viewer `Host` with a flat 403), and
`CloudFront-Viewer-Country` is **not a viewer header** — CloudFront adds it.
Of CloudFront's five header behaviours only `allViewerAndWhitelistCloudFront`
adds CloudFront's own headers, and that one forwards `Host` too. There is no
"all except Host, plus these CloudFront headers".

So the country never arrives, a handler that reads it sees `undefined` for
ever, and nothing in any log says why. (Measured on dilaya.eu, 2026-09-07:
every row of the audience table had an empty country.)

The remaining door is an explicit allow list — which must **not** go in front
of a whole backend surface, because it silently drops every header it does not
name, `Authorization` included. Hence a narrow, declared surface:

```yaml
# hereyaconfig/hereyavars/hereya-aws-app-lambda.yaml
viewerCountryPaths: "/api/m*"
```

Each pattern gets its own CloudFront behaviour — same Lambda origin, same
`CACHING_DISABLED` — whose origin-request policy allow-lists
`CloudFront-Viewer-Country` plus `Accept`, `Accept-Language`, `Content-Type`,
`Origin`, `Referer` and `User-Agent`, and still forwards **all** cookies and
query strings (so a visitor cookie the endpoint sets and reads keeps working).

Two things the package enforces, because both failures are silent:

- The declared behaviours are inserted **before** the built-in ones.
  CloudFront serves the first matching pattern, so `/api/m*` listed after
  `/api/*` would never be reached — and the country would stay empty with
  every deploy green.
- Naming a built-in pattern (`/api/*`, `/mcp`, `/oauth/*`, `/.well-known/*`)
  is refused at synth. That would put the allow list in front of the
  authenticated surface and strip the credential from every request: a stack
  that came up would authenticate nobody.

`Authorization` is deliberately absent from the list. This is for an
**unauthenticated** browser endpoint — a counter, a beacon.

## Not-found page — a 404 for unknown pages, and only for pages

Without it, a multi-page static site answers an unknown path with S3's
`403 AccessDenied` XML: the bucket is private, so a missing key is reported
as "forbidden", not "not found". Visitors see an XML error, and crawlers see a
403 rather than a 404.

```yaml
# hereyaconfig/hereyavars/hereya-aws-app-lambda.yaml
notFoundPage: /404.html
```

The value is the URI of a page that exists in `frontendDistFolder` (Astro
builds `src/pages/404.astro` to `dist/404.html`).

**Why not CloudFront custom error responses.** `CustomErrorResponses` apply
to the whole distribution, not to one behavior. On a distribution that mixes a
static origin with an API origin — as this one does, with `/api/*`, `/mcp`,
`/oauth/*` and `/.well-known/*` — a 404 or 403 rule would also replace the
JSON and OAuth error bodies the backend returns on purpose with an HTML page.
API clients would then get a web page where they expect a machine-readable
error. So this feature uses CloudFront Functions on the **default (static)
behavior only**, and the backend behaviors keep passing their responses
through untouched.

How it works:

- At synth, the stack walks the build and lists its page paths:
  `dir/index.html` → `/dir`, `index.html` → `/`, `name.html` → `/name`.
  The list is inlined into the function code.
- **Viewer request** (after the `www` redirect): a path whose last segment
  has no dot and whose normalized form (percent-decoded, trailing `/` and
  trailing `/index.html` removed) is not in the list is rewritten to
  `notFoundPage`. Every other path keeps the usual rewrite.
- **Viewer response**: a `200` for `notFoundPage` (or for an unknown page,
  re-checked with the same rule) becomes `404 Not Found`. Other statuses —
  a `304` revalidation included — pass through.

Limits, all enforced at synth:

- Refused with `isSpa=true` — an SPA routes on the client, so the edge cannot
  tell an unknown route from a real one.
- The page must exist in the build.
- The list lives in the function code, and CloudFront caps a function at
  10 KB. A build whose list would exceed ~9.5 KB is refused.

### SPA fallback at the edge (`spaEdgeRewrite`)

With `isSpa=true` alone, the SPA fallback is a pair of CloudFront custom
error responses: a `403` or `404` becomes `/index.html` with a `200`. They
apply to the **whole distribution** (see above), so a `403`
or a `404` returned by `/api/*`, `/mcp`, `/oauth/*` or `/.well-known/*`
reaches the client as the app's HTML with a `200`. An OAuth or MCP client,
or a `fetch`, then gets a web page where it expects its JSON error.

```yaml
isSpa: "true"
spaEdgeRewrite: "true"
```

removes the error responses and lets the viewer-request function of the
**default (static) behavior** do the fallback. The backend behaviors never run
it, so their responses pass through untouched. After the `www` redirect and
`redirects`:

| Request | Served |
|---|---|
| `/`, or a path whose last segment has no dot (`/dashboard`, `/users/42`) | `/index.html` (200) |
| a trailing-slash path whose directory has its own `index.html` in the build (`/docs/`) | that `index.html` |
| any other trailing-slash path (`/settings/`) | `/index.html` (200) |
| a path whose last segment has a dot (`/assets/app.js`, `/favicon.ico`) | the file, or S3's `403` if it does not exist |
| a backend path, if one ever reached the function | untouched |

The query string is kept on every rewrite.

**What changes against the legacy fallback**, and why it is opt-in: a path
whose last segment contains a dot and that is not a file of the build — a
missing asset, or a client route such as `/u/jane.doe` — used to get the app
shell with a `200`; it now gets S3's `403`. For a stale hashed chunk this is
the better answer (the loader sees an error, not HTML parsed as JavaScript);
a client route with a dot in its last segment must be renamed before turning
this on. Every other static path is served the same as before.

Limits: refused without `isSpa=true`; the list of directories holding an
`index.html` is inlined into the function code, under the same ~9.5 KB guard
as `notFoundPage`.

### Permanent redirects (`redirects`)

A static build cannot answer with a status code: Astro's `redirects` in
static mode emits a meta-refresh page served with a 200, which search engines
treat as a weaker signal than a 301, and which drops the query string. With
`redirects`, the viewer-request function answers `301 Moved Permanently`
itself, after the `www` redirect and before the not-found handling:

```yaml
redirects: "/old-page -> /, /en/old-page -> /en"
```

- The source is matched like a page path: percent-decoded, trailing `/` and
  `/index.html` ignored. The `Location` is the target on the same host,
  with the request's query string appended.
- `=` is not the separator on purpose: hereya splits a `-p` value on it.
- Refused at synth: a source that is still a page of the build (the redirect
  would hide it), the root, a path redirected to itself, the same source
  twice, and a target that is itself redirected (point at the final target).

Out of scope: unknown **asset** paths (`/missing.css`) still get S3's 403, as
before. The list is fixed at synth, so a page added to the build is only known
after the next deploy — which is also when it is uploaded.

### One URL per page (`stripTrailingSlash`)

A multi-page build serves `/docs` and `/docs/` with the same page (both are
rewritten to `docs/index.html`), so search engines see two addresses for one
page. With `stripTrailingSlash`, the viewer-request function answers
`301 Moved Permanently` to the slash-less path:

```yaml
stripTrailingSlash: "true"
```

- Any path ending in `/` except the root: `/docs/` → `/docs`,
  `/docs/?a=1` → `/docs?a=1` (query string kept).
- **GET and HEAD only.** Any other method passes through unchanged (a 301
  turns a POST into a GET in most clients).
- Runs of `/` are collapsed in the target (`/a//b/` → `/a/b`, `//` → `/`),
  so the `Location` is always a path on the same host — never a
  protocol-relative `//host` (no open redirect).
- Order: after the `www` redirect and `redirects` (a redirected source with a
  trailing slash goes straight to its target, one hop), before the not-found
  handling and the URL rewrite.
- Backend paths (`/api/*`, `/mcp`, `/oauth/*`, `/.well-known/*`, and any
  `viewerCountryPaths`) are never redirected: their behaviors do not run the
  function. A trailing-slash API path reaches the backend as sent.
- `stripTrailingSlashExclude` keeps some paths as they are: an exact path
  (`/app/`) or a prefix ending in `*` (`/app/*`), matched on the URI as
  sent. Use it for a section whose URLs are built on the slash — an
  installed PWA whose manifest `scope`/`start_url` and service-worker scope
  are `/app/`: redirecting `/app/` to `/app` would take the page out of
  its own scope.

  ```yaml
  stripTrailingSlash: "true"
  stripTrailingSlashExclude: "/app/*"
  ```
- Refused with `isSpa=true`: an SPA serves `/dir/` from `dir/index.html` but
  `/dir` from the app shell, so the redirect would change the page served.

Your site's own links should point at the slash-less form (e.g. Astro
`trailingSlash: 'never'`), or each internal click costs a redirect.

## Alarms — noticing a failure without reading a dashboard

Set `alertTopicArn` and the stack alarms itself into an SNS topic you own. Set
nothing and **no alarm is created**: an app that says nothing about alerting
deploys exactly as it did before this feature existed, and pays nothing for it.
That default is deliberate — CloudWatch bills per alarm, and quietly adding a
handful to every consumer's next deploy is not this package's decision to make.

**Why a topic ARN and not a notification channel.** Alarming and *notifying* are
different jobs. This package knows what is worth watching in the stack it built;
it knows nothing about who should be woken, in which language, or through which
medium. You subscribe email, SMS, Chatbot or your own relay Lambda to the topic,
and change your mind without redeploying the app. The topic may live in another
stack — SNS's default topic policy already lets CloudWatch publish from the same
account, so a cross-stack ARN needs no extra grant.

| Alarm | Fires when | Sees what nothing else sees |
|-------|-----------|------------------------------|
| `HandlerErrors` / `HandlerThrottles` | ≥ 1 in 5 min | The app handler threw, or was throttled |
| `ScheduledWakeErrors` / `ScheduledWakeThrottles` | ≥ 1 in 5 min | Same, for the worker handler (only with `scheduledWakeCron` or `workerQueue`) |
| `HttpApi5xx` | ≥ 1 in 5 min | **A failure the Lambda metric structurally cannot see**: a 502 malformed response, a refused integration, a 504 integration timeout. None of those make the function throw, so `Errors` stays flat at zero while every visitor gets an error page |
| `ScheduledWakeSilence` | no invocation in `scheduledWakeSilenceHours` | A cron handler that stopped being called *at all* — no error, no log line, no request. Nothing else in the stack mentions it |
| `WorkerDlq` | ≥ 1 message in the dead-letter queue | **Work that was asked for and never done.** The worker's `Errors` alarm cannot tell that apart: failed invocations are retried, so a job that eventually lands and one that never lands look identical from it. Only with `workerQueue` |

Thresholds are "≥ 1 in 5 minutes" because the expected floor is exactly zero;
against a zero baseline that is the smallest signal that means something
happened, not a noisy one. `4xx` is deliberately **not** alarmed — a public
endpoint takes a constant drizzle of scanner traffic, and alarming it teaches
its reader to ignore the topic, which is how an alerting layer dies. The
migration Lambda is deliberately not alarmed either: a failed migration already
fails and rolls back the deploy, in front of whoever is deploying.

### `logAlarms` — the failure that succeeds

The four alarms above all count **failures**. None of them can see a component
that fails *cleanly*: a request refused on purpose is a 4xx, an integration that
answers "no" is a 200, and a handler that catches its own error and writes a
line about it never throws. `Lambda Errors` reads 0, `ApiGateway 5xx` reads 0,
and the only witness is a sentence in a log nobody reads at 3am.

Measured, not theorised (dilaya.eu, 2026-08-27): 210 Stripe webhooks refused for
a bad signature over three hours, every instrument in this stack flat at zero
throughout, because each refusal was the design working. It surfaced only in a
twice-daily manual sweep.

So name the lines that must never appear:

```yaml
logAlarms: |
  [{"id": "StripeWebhookRejectedLive",
    "pattern": "\"[stripe-webhook] REJECTED live=true\"",
    "description": "A LIVE Stripe webhook was refused for a bad signature — the vaulted signing secret no longer matches the endpoint, and real billing events are being dropped."}]
```

| Field | Required | Default | Meaning |
|-------|----------|---------|---------|
| `id` | yes | — | 3–64 alphanumerics, starts with a letter. Becomes the CloudWatch metric name, under namespace `Hereya/AppLogs/<stackName>`, and part of the construct id |
| `pattern` | yes | — | A CloudWatch **filter pattern**, passed through verbatim. The quoting is CloudWatch's own — a quoted term is an exact substring match |
| `description` | yes | — | One sentence saying what it means when this fires. It *is* the alert text |
| `threshold` | no | `1` | Matching lines per period before it fires |
| `periodMinutes` | no | `5` | The period, 1–1440 |

The filters attach to the **app handler's** log group. Every malformed entry
**throws at synth**, deliberately: this feature exists to stop things failing
quietly, so a typo that produced a green deploy and an alarm that was never
created would reproduce that exact failure one level up. A list without
`alertTopicArn` throws for the same reason.

Prove a pattern before you ship it — read-only, no resources touched:

```sh
aws logs test-metric-filter \
  --filter-pattern '"[stripe-webhook] REJECTED live=true"' \
  --log-event-messages 'WARN [stripe-webhook] REJECTED live=true evt=evt_1 …' \
                       'WARN [stripe-webhook] REJECTED live=false evt=evt_2 …'
```

⚠️ **A green `cdk synth` is not a validation of the API contract.** Two rules
CloudWatch Logs enforces and CDK does not check, both learned against the real
API (the second one on a production deploy that failed and rolled back): a
metric transformation may not carry `dimensions` *and* `defaultValue`, and
`dimensions` require a filter pattern that EXTRACTS named fields — which a
"this line must never appear" substring pattern never does. That is why the
stack name lives in the **namespace** here rather than in a dimension. Prove a
new shape with `aws logs put-metric-filter` against a throwaway log group before
you ship it.

⚠️ **The pattern is a contract with the code that writes the line.** Reword the
log line and the filter silently stops matching — and a filter that matches
nothing looks exactly like a system with nothing to report. Say so at the place
the line is written.

`scheduledWakeSilenceHours` has no default on purpose. This package accepts any
cron expression, from every minute to once a month, so any silence window it
picked for you would be wrong. Pick one that spans at least two ticks: a single
missed tick is then absorbed, and only a dead clock alarms.

⚠️ **Two notes for whoever subscribes to the topic.** Both states are published
(ALARM *and* OK) — an alert that never says "it is over" trains its reader to
ignore it. And a brand-new alarm is born `INSUFFICIENT_DATA`, then flips to `OK`
as soon as it can judge: with an OK subscriber, the deploy that *creates* the
alarms sends one message per alarm. Filter on `OldStateValue === "ALARM"` to
announce a recovery only when something actually broke.

## Outputs

| Output | Description |
|--------|-------------|
| `cloudfrontUrl` | Distribution default URL (works on first deploy, before DNS) |
| `appUrl` | `https://${domain}` (canonical, active once aliases are attached) |
| `apiUrl` | `${appUrl}/api` |
| `certificateArn` | ACM certificate ARN (us-east-1) |
| `certificateStatus` | `PENDING_VALIDATION` or `ISSUED` |
| `dnsRecordCertValidationApex{Name,Type,Value}` | ACM validation CNAME for apex |
| `dnsRecordCertValidationWww{Name,Type,Value}` | ACM validation CNAME for www |
| `dnsRecordCloudfrontApex{Name,Type,Value}` | CNAME (or ALIAS) record at apex → CloudFront |
| `dnsRecordCloudfrontWww{Name,Type,Value}` | CNAME `www.${domain}` → CloudFront |
| `dnsRecordsToAdd` | Aggregated JSON array of all records |
| `scheduledWakeFunctionName` | Worker Lambda (only when `scheduledWakeCron` or `workerQueue` is set) |
| `workerQueueUrl` | SQS queue whose messages invoke the worker (only with `workerQueue`) |
| `workerDlqUrl` | Dead-letter queue for work that never succeeded (only with `workerQueue`) |
| `alertTopicArn` | Topic the alarms publish to (only when `alertTopicArn` is set) |

## Two-deploy ACM flow (external DNS)

1. **First `hereya deploy`** — `RequestCertCr` creates the cert (status `PENDING_VALIDATION`); `TagCertCr` stamps it with `Tags=[{hereya:stackName=<stack>}]`; `DescribeCertCr` polls until both apex + www `DomainValidationOptions` are populated and emits them as flat top-level attributes. The synth-time lookup finds no tagged cert yet, so the distribution comes up at `https://dxxxx.cloudfront.net` on the default `*.cloudfront.net` cert with no Aliases. Every DNS record the operator must add (cert validation CNAMEs + CloudFront apex/www CNAMEs) is emitted as a stack output.
2. Operator adds the records in their external DNS provider. ACM validates the cert (~5–30 min).
3. **Second `hereya deploy`** — synth-time `aws acm list-certificates` + `list-tags-for-certificate` + `describe-certificate` pipeline finds this stack's tagged cert in `ISSUED` status. The L2 Distribution gets `domainNames: [domain, www.${domain}]` and `certificate: <ARN>` props; CFn updates ViewerCertificate + Aliases in one deploy. CloudFront propagates (~5–15 min). The app is now live at `https://${domain}`.

> The lookup filters on **this stack's** tag (`hereya:stackName=<stack>`), not just `DomainName`, so a stale ACM cert for the same hostname elsewhere in the account (e.g. from a previously hand-rolled CloudFront) cannot trick the gate into reporting ISSUED and attaching this stack's freshly-requested PENDING cert. Fixed in `0.5.3`.

> **Why not a deploy-time CFn Condition keyed on `DescribeCertCr.Status`?** CloudFormation evaluates Conditions before resource creation, so a Condition referencing a resource attribute fails with `Unresolved dependencies [DescribeCertCr]`. v0.5.0 tried this and had to be reverted (commit a7125e4); v0.5.3 keeps the synth-time gate from v0.5.1 but scopes the lookup by tag.

> **Upgrading from `<0.5.3`.** Transparent. `RequestCertCr`'s Properties are byte-identical to <0.5.3 (same domain + SANs + IdempotencyToken hash), so CFn does not fire the CR's Update event and ACM does not mint a new cert — the existing cert stays. The new `TagCertCr` resource Creates on first 0.5.3 deploy and tags the existing cert. On that first deploy the synth-time lookup hits a fallback: it queries CloudFormation for the stack's prior `certificateArn` output, uses that ARN's live Status, and aliases stay attached for the whole upgrade. Subsequent deploys use the by-tag fast path.

## Secret-injection pattern

This package collects every `secret://`-prefixed env value into a **single** consolidated Secrets Manager secret (one resource, one IAM grant, one cold-start `GetSecretValue` call in the Lambda). The Lambda receives `HEREYA_SECRETS_ARN`; it is responsible for fetching and merging the values into `process.env` on cold start. See `hereya-fullstack-serverless-template/apps/backend/src/secrets.ts` for the canonical loader.

This intentionally differs from `aws-mcp-lambda`, which creates one secret per env var.
