# Testing

Two layers: a hermetic suite that runs pre-deploy, and the real `datacontract test` that runs
post-deploy against S3. Together they are the drift gates — keep them green.

## Hermetic suite (`task ci`)

Runs with no cloud dependencies — LocalStack in Docker is the only backing service — the one
command agents, developers, and CI all invoke. Cognito is absent locally, so every request
acts as the fixed dev identity — the per-user code paths run exactly as they do in production,
just with one known user.

The suites run against **real LocalStack resources**: each suite creates uniquely-suffixed
tables / topics / queues / buckets in its harness (`domain/api/tests/harness.ts`; a per-run
bucket in the data-product tests) while the handlers are invoked **in-process**, orchestrated
by the same runner code `task up` uses (the relay tests drive `relay-runner`'s `pollOnce()`
directly). No Lambdas are deployed into LocalStack — the cloud wiring (event source mappings,
Function URLs) is covered by the post-deploy verify smoke instead.

- **Contract lints** — the OpenAPI, AsyncAPI, and data contracts.
- **Generated-types staleness** — the typed client, server handler types, and the embedded
  text assets (contract / viz / web page modules) are regenerated and must match what's
  committed.
- **Typecheck + `cdk synth`** — across every service + the mobile app; synth catches infra
  drift without credentials.
- **Shared / unit / integration / data-product / agent tests** — JWT verification with
  locally-signed RS256 keys (9 tests); full CRUD behaviour and rate limiting; the event
  contract per mutation type against the AsyncAPI schema (including the origin dimensions:
  declared `X-Channel`/`X-Test` flow into the event, unrecognised channels record as `api`);
  the transactional outbox with a full Streams→SNS→SQS round-trip plus the backstop sweep;
  spec drift (39 tests across `domain/api`); the queue consumer landing partitioned JSONL
  **with the todo title stripped** and the origin fields kept, the bronze compaction
  housekeeping, the read surface and viz (9 tests); and the agent's MCP tools over the real
  streamable-http transport, whose mocked user-aware domain 401s calls without the forwarded
  bearer (1 test).
- **The transform gate** (`task test:transform`) — seeds a fixture bucket in LocalStack, runs
  the **real dbt build** (the same entrypoint the summariser Lambda runs: models plus the
  schema tests mirroring the contract), then asserts the landed Parquet — file schema exactly
  the contract's five columns, counts right, a clean second full recompute, and the PII bar
  (no title anywhere in the DAG's output).
- **User isolation** (`user-isolation.test.ts`) — alice and bob at the db seam: list / get /
  patch / delete never cross users. HTTP-level cross-user tests aren't possible hermetically
  (a second identity would need a real Cognito JWT and remote JWKS), but every handler maps
  identity to data through exactly one seam — `identity.sub → user_id` in `src/db.ts` — so
  locking that seam down covers the property.
- **Stream routing** (`stream-routing.test.ts`) — a mixed-user outbox is drained and each
  user's SSE stream must carry only their own frames (the stream handler polls the outbox's
  `by_user` GSI, so routing is by key, not by broadcast).
- **Schemathesis** — conformance of the running service against the committed OpenAPI, via
  the local Node server on `:8787` (`--exclude-path /events/stream`), fuzzing the POST/PATCH
  bodies and the `/todos/{id}` path parameter too. (`schemathesis.toml` disables one
  false-positive check on `GET /todos`: negative-mode scalar query params serialise
  identically to valid ones, so "negative data rejection" can't be meaningfully probed there —
  the real negative cases are asserted in the unit suite.)

Two LocalStack quirks are worked around, not fought: TTL deletion is lazy (so tests never
assert that expired rows are gone), and Cognito isn't in the community image (the dev
identity stands in, as above).

## Post-deploy verification (CI `verify` job)

After `task deploy`, CI smoke-tests the **deployed** stack end to end as the dev fallback
identity, declaring `X-Test: true` on every write so smoke traffic lands marked as test —
create ×3 (asserting the contract shape), list, PATCH to completed (asserting
`completed_at`), the per-user SSE feed over the Function URL (including the
duplicate-broadcast race check: two near-simultaneous writes must each reach the stream
exactly once, despite the publish-before-mark relay and the backstop sweep overlapping),
SNS→SQS delivery to the operational product **with an explicit no-`title`-field assertion
(the PII gate) and an `is_test`/`channel` origin assertion**, and the dbt summariser (invoked
through `POST /run/summarise` → the container Lambda) —
then runs the real **`datacontract test`** against both products straight from S3 (the
endpoint is declared in each contract; the OIDC role's session credentials are mapped to the
`DATACONTRACT_S3_*` env names). See [deployment](../deployment/index.md).

Once auth is enforced (`-c auth=on`) the smoke needs a real Cognito user's ID token — see
[security](../security/index.md).
