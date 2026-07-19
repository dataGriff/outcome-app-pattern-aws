# Deployment

Deploy is a single `task deploy` — `cdk deploy --all --require-approval never
--outputs-file cdk-outputs.json` from `platform/infra` — run automatically by CI on push to
`main`. The CDK app (`bin/todo.ts`) orders the stacks by reference: domain → platform →
experiences, so the experiences' `DOMAIN_API_URL` is wired from an already-live domain.
`task synth` synthesizes the same app with no credentials — the infra-drift gate in `task ci`.

## The stacks

| Stack | Role-named constructs, honest implementation names |
| --- | --- |
| `TodoAuth` | opt-in (`-c auth=on`): the `todo-users` Cognito pool, Hosted UI, three PKCE clients — see [security](../security/index.md) |
| `TodoDomain` | the DynamoDB tables (single-sourced from `domain/api/src/store/names.ts`, rendered as `CfnTable`), `todo-behaviour-service` behind a **streaming** Function URL, `todo-outbox-relay` on the outbox stream (INSERT filter, batch 50, bisect-on-error, `ReportBatchItemFailures`, DLQ) plus the 15-minute EventBridge backstop rule (`{"source":"backstop"}`) |
| `TodoPlatform` | the `todo-data-hungovercoders` bucket (pinned by the data contracts — override `-c bucket=...` only if you change them too), the `todo-events-operational` queue + DLQ subscribed raw to the events topic, `todo-streaming-consumer` (SQS batches of 25 / 5 s), `todo-summariser` (the dbt transform) on an hourly cron, `todo-compaction` on a daily cron, and `todo-data-products` behind a buffered Function URL |
| `TodoExperiences` | `todo-web` and `todo-agent`, each behind a **streaming** Function URL (web pipes the SSE proxy; the MCP transport replies over SSE) |

Every function is a `NodejsFunction` (esbuild-bundled, `nodejs22.x`, 256 MB) except
`todo-summariser`, which is a **container image** (`DockerImageFunction` — dbt + DuckDB don't
fit a zip; 1024 MB, 10-minute timeout). Deploys therefore need Docker running (GitHub runners
have it), and the image lands in the ECR repository `cdk bootstrap` created. The
behaviour/web/agent functions get the 15-minute timeout — the ceiling the in-app
~13.5-minute SSE deadline stays under.

## One-time cloud setup

1. **Bootstrap the account** once: `npx cdk bootstrap` (in `platform/infra`) with admin-ish
   credentials — it creates the CDK deploy roles and staging bucket every later deploy uses.
2. **A GitHub OIDC deploy role:** an IAM role trusting GitHub's OIDC provider
   (`token.actions.githubusercontent.com`, scoped to this repo) with permission to deploy the
   stacks (assume the CDK bootstrap roles). Its ARN is the one **GitHub secret**:
   `AWS_ROLE_ARN` — no long-lived AWS keys in CI. Region is `eu-west-2`; the deploy and verify
   jobs run in the `production` environment.
3. **Optional:** `TURNSTILE_SECRET` (see [bot protection](#bot-protection-turnstile)) — the
   experiences stack picks it up from the deploy environment when set.

## CI flow

On push to `main`: `test` (the hermetic `task ci`, LocalStack via the runner's Docker) →
`deploy` (assumes the OIDC role, `task deploy`, uploads `cdk-outputs.json`) → `verify`, plus
`dag-docs` — `dbt docs generate --static` publishing the transform's lineage DAG to GitHub
Pages (enable **Settings → Pages → Source: GitHub Actions** once). The
**verify** job smoke-tests the deployed stack end to end as the dev fallback identity, with
`X-Test: true` on every write so smoke rows land marked as test traffic — create ×3, list,
PATCH to completed, the per-user SSE feed (with the duplicate-broadcast race check),
cross-process queue delivery to the operational product **with the no-`title` PII assertion
and the `is_test`/`channel` origin assertion**, and the Parquet summariser — and runs the real
`datacontract test` against both products over S3, mapping the OIDC role's session credentials
to the `DATACONTRACT_S3_*` env names the CLI reads. See [testing](../testing/index.md). Once
Cognito is enforced the smoke needs a real user's ID token — see
[productionising](../productionising/index.md).

## Live channels

Once deployed, the Function URLs land in `cdk-outputs.json` (uploaded as a CI artifact):

- `DomainApiUrl` — the domain API
- `DataProductsUrl` — products + visualisation
- `WebUrl` — the web channel
- `AgentUrl` — the MCP agent, at `<AgentUrl>/mcp` (see
  [experiences](../experiences/index.md#interacting-with-the-deployed-agent))

With `-c auth=on` the outputs also include the pool id, Hosted UI domain, and the three client
ids — the values the channels' callback re-run and the mobile build need.

## Authentication

Identity is a **Cognito user pool** — config-gated and inert until provisioned: while
`AUTH_AUD` is unset every request acts as the fixed dev identity, so the deployed demo works
tokenless (as one shared user). Every service validates the ID token with one shared verifier;
the whole todo surface, the MCP endpoint, and the data-products read surface all enforce it
once the `TodoAuth` stack wires `AUTH_ISSUER` + `AUTH_AUD`. Full model, the per-channel PKCE
clients, and the two-pass callback setup are in [security](../security/index.md). The rate
limiting and Turnstile below are the *cost* guards that apply whether or not auth is on.

## Abuse protection (rate limiting)

The **write** endpoints — `POST /todos`, `PATCH /todos/{id}`, `DELETE /todos/{id}` — each drive
an outbox row and, downstream, S3 writes and storage, so they're guarded against abuse. An
in-app middleware (`domain/api/src/ratelimit.ts`) counts fixed one-minute windows in the
`todo-rate-limits` DynamoDB table — an atomic `ADD` per request, rows pruned by the table's
TTL — enforcing two limits:

- **Per caller** — 10 requests/min: keyed by the authenticated user's `sub` when auth is
  enforced, else by the first `x-forwarded-for` IP. That precedence is the **inverse** of the
  Cloudflare port's (IP first, `sub` for service-binding traffic), because here every proxied
  channel shares Lambda egress IPs — the IP is only an honest per-caller bucket for direct
  callers while auth is off, and once auth is on the `sub` is always the honest one.
- **Global** — 60 requests/min across all callers: the **wallet ceiling** against distributed
  abuse (per-caller limits don't stop many callers). When either trips, the endpoint returns a
  contract-documented **429** with `Retry-After: 60`.

Reads (`GET /todos`, `GET /todos/{id}`, `/events/stream`) are unlimited — they don't write.
Enforcement is gated by the `RATE_LIMIT` var: it defaults **on** (so the deployed API is
guarded with no extra config), and `task up`, the hermetic suites, and the Schemathesis run
override it to `"off"` so the local gates aren't throttled. The limits are constants in
`ratelimit.ts`; tune them there.

Every channel surfaces the 429 to its user: web/mobile show a "rate limited — try again in Ns"
notice (the API exposes `Retry-After` via CORS so the cross-origin mobile channel can read it),
and the agent tool returns an `isError` result telling the model to back off.

## Bot protection (Turnstile)

Rate limiting bounds *cost*; [Turnstile](https://developers.cloudflare.com/turnstile/) keeps
casual bots off the public **web** UI — and it travels: the widget script and the `siteverify`
endpoint work from any platform, so the AWS web channel verifies a Turnstile token before it
forwards a todo creation to the domain API. It's **config-gated and inert until you provision
keys**:

1. Create a Turnstile widget in the Cloudflare dashboard (Turnstile → Add site) for your web
   channel's hostname. You get a **sitekey** (public) and a **secret** (private).
2. Put the sitekey in `experiences/web/public/index.html` (replace the always-pass **test**
   sitekey `1x00000000000000000000AA` in the `cf-turnstile` widget) and regenerate the page
   (`task gen:types`).
3. Set `TURNSTILE_SECRET` in the deploy environment — the experiences stack passes it to the
   web Lambda.

With the secret set, the proxy calls `siteverify` and returns **403** on failure (the UI shows
"bot check failed — please retry"). Unset, the widget still renders but nothing is enforced, so
the demo runs without keys.

**Scope, honestly:** Turnstile only guards the web channel's create. It can't gate the
**agent** (an LLM can't solve a challenge) or native **mobile**, and a bot can still hit the
`DomainApiUrl` **directly**, bypassing the web proxy. So the **rate limiter above remains the
real cost ceiling** — Turnstile just removes low-effort UI bot traffic. Once Cognito is
enforced, unauthenticated bots are cut off entirely.

## Cost alerting (billing usage alert)

A backstop so runaway usage reaches you before the bill does. This is a **console action**
(there's no in-repo IaC for it):

1. AWS console → **Billing** → **Budgets**: create a zero-spend budget with your email — plus
   the built-in **Free Tier usage alerts** (Billing preferences), which warn as any free-tier
   ceiling approaches.
2. Know what's always-free and what isn't: Lambda (1M requests + 400k GB-seconds/mo),
   DynamoDB provisioned capacity (25 RCU/WCU + 25 GB), SNS, SQS, and the Cognito Lite tier
   are **always-free**; **S3 is not** (the 5 GB tier lapses after 12 months) — and storage is
   the unbounded one, since every event is retained as the system of record in `todo-data-*`.
   The summariser's **container image in ECR** is also 12-month-free (500 MB private
   storage), then pennies per month.
3. The other ceiling the pattern leans on: each open SSE stream **pins a Lambda for up to
   ~13.5 minutes** (256 MB × ~810 s ≈ 200 GB-seconds per connection, spent from the 400k
   GB-second pool) — fine for a reference, worth alarming on before real concurrent users.
