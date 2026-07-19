# Architecture

The [outcome-app-pattern](https://github.com/dataGriff/outcome-app-pattern) — a
**source-aligned, API-first, multichannel domain** — rebuilt on the AWS always-free tier as a
**per-user todo-list domain**. The structure is unchanged from the source and from the
[Cloudflare port](https://github.com/dataGriff/outcome-app-pattern-cloudflare): the three
zones, the naming rules, and the contract-first order of work all carry over. What is
deliberately swapped is the implementations behind the role names (Workers/D1/Queues/R2 →
Lambda/DynamoDB/SNS+SQS/S3) — this repo is the **second** platform swap, proving the shape
generalises again.

## The pattern

The logical shape, independent of any platform — the same topology as the
[source repo](https://github.com/dataGriff/outcome-app-pattern/blob/main/docs/architecture/index.md),
with this repo's domain in the boxes:

```mermaid
flowchart TB
  user([POST /todos]) --> api
  subgraph domain["domain/ — the source-aligned core"]
    api[Todo API]
    store[("Operational store<br/>per-user todos + outbox")]
    relay[Relay]
    api -->|one transaction| store --> relay
  end
  subgraph platform["platform/ — infrastructure + analytics"]
    events{{Event broker}}
    streaming[Streaming]
    raw[("Object storage<br/>todo-operational · raw")]
    summariser[Summariser]
    curated[("Object storage<br/>todo-performance · curated")]
    viz[Visualisation]
    events --> streaming --> raw --> summariser --> curated --> viz
  end
  subgraph experiences["experiences/ — one API, many channels"]
    web[web]
    mobile[mobile]
    agent[agent]
  end
  relay -->|todo.* events| events
  events -. per-user SSE bridge .-> api
  web & mobile & agent -->|call the one API as the user| api
  api -. live per-user SSE .-> experiences
```

## The three zones

| Zone | Owns |
| --- | --- |
| `domain/` | The todo Lambda, the DynamoDB operational store (todos keyed by user) + outbox table, the outbox-relay Lambda, all contracts, and the event schema. |
| `experiences/` | One directory per channel — `web`, `mobile`, `agent` — each consuming the one API as the authenticated caller. See [experiences](../experiences/index.md). |
| `platform/` | The queue consumer (→ raw JSONL, title stripped), the summariser (→ curated Parquet), the visualisation page, and the CDK infrastructure. See [data products](../data-products/index.md). |

## This implementation

The same pattern, realised on AWS — identical topology to [the pattern](#the-pattern) above,
concrete primitives in each box (Lambda, DynamoDB, SNS, SQS, S3, …). One honest divergence
from the diagram above: the per-user SSE bridge taps the **outbox**, not the broker — each
live stream is an in-handler poll loop over the outbox's `by_user` index, and since the
verified `sub` is the partition key, each feed carries only its owner's events — isolation by
key:

```mermaid
flowchart TB
  user([POST /todos]) --> api
  subgraph domain["domain/ — the source-aligned core"]
    api["Todo API<br/>Lambda · Hono · streaming Function URL"]
    store[("DynamoDB<br/>todo (per user) + outbox · TransactWriteItems")]
    relay["Relay<br/>todo-outbox-relay · Streams ESM + backstop"]
    api -->|one transaction| store --> relay
  end
  subgraph platform["platform/ — infrastructure + analytics"]
    events{{"SNS todo-events → SQS todo-events-operational"}}
    streaming["Streaming<br/>SQS consumer · strips title"]
    raw[("S3<br/>todo-operational · JSONL")]
    summariser["Summariser<br/>dbt · hourly EventBridge cron"]
    curated[("S3<br/>todo-performance · Parquet")]
    viz["Visualisation<br/>static page + /products/*"]
    events --> streaming --> raw --> summariser --> curated --> viz
  end
  subgraph experiences["experiences/ — one API, many channels"]
    web["web · todo-web Lambda"]
    mobile["mobile · Expo/RN"]
    agent["agent · todo-agent · MCP http"]
  end
  relay -->|todo.* events| events
  store -. "per-user SSE · by_user GSI poll" .-> api
  web & mobile & agent -->|call the one API as the user| api
  api -. live per-user SSE .-> experiences
```

Every role keeps its name; only the implementation underneath is swapped. Role-named
constructs live in the `platform/infra` CDK stacks (`TodoAuth` opt-in, `TodoDomain`,
`TodoPlatform`, `TodoExperiences`) with honest implementation names (`functionName: todo-*`):

| Pattern role | Source implementation | AWS implementation |
| --- | --- | --- |
| behaviour API | FastAPI | `todo-behaviour-service` Lambda (Hono via `streamHandle`) behind a streaming Function URL |
| operational-store | Postgres | DynamoDB `todo` (PK = the verified `sub`) + `todo-outbox`; one `TransactWriteItems` is the outbox transaction |
| relay | asyncpg loop | `todo-outbox-relay` Lambda — DynamoDB Streams event source (publish-before-mark) + 15-min EventBridge backstop sweep; prune via native TTL |
| events | NATS | SNS topic `todo-events` → SQS `todo-events-operational` (raw delivery) + DLQ |
| SSE bridge | in-API NATS subscriber | in-handler poll loop over the outbox `by_user` GSI — the `sub` partition key **is** the isolation; self-terminates at ~13.5 min, clients reconnect |
| streaming | bento | `todo-streaming-consumer` Lambda (SQS event source) → JSONL to S3 (strips the todo title — no user content in the analytical layer) |
| object-storage | SeaweedFS (S3) | S3 bucket `todo-data-hungovercoders` (pinned by the data contracts) |
| summariser | pandas loop | `todo-summariser` Lambda (container image: **dbt + DuckDB**, full recompute) — hourly EventBridge cron → partitioned Parquet; the lineage DAG is published by CI. `todo-compaction` Lambda handles the bronze fragment merge dbt can't |
| visualisation | Streamlit | `todo-data-products` Lambda — static page + `/products/*` read endpoints |
| web experience | Flask | `todo-web` Lambda (embedded page + same-origin proxy, JWT forwarded on every call; the browser runs the Cognito PKCE flow itself) |
| mobile experience | Expo/React Native | Expo port — Cognito Hosted UI via `expo-auth-session`, sends the ID token; points at the deployed API; bearer-auth SSE reader |
| agent experience | MCP server (stdio) | `todo-agent` Lambda (MCP over stateless streamable-http, caller JWT forwarded) |
| identity (port addition) | — (source is open) | Cognito user pool `todo-users` (Hosted UI, three public PKCE clients); every service verifies the ID token with the shared `auth-jwt` verifier, and the domain scopes every row to the caller's `sub`. See [security](../security/index.md). |

## What the platform swap forced

The interesting decisions a second serverless port makes — DynamoDB has no SQL and no
`batch()`, so the outbox transaction is a `TransactWriteItems` across two tables; there are no
Durable Objects, so the relay is a Streams event source mapping with a scheduled backstop
sweeping a sparse `unpublished` index, and the per-user SSE feed is a bounded poll loop
instead of a pushed fan-out; there are no service bindings, so channels call plain Function
URLs and the web proxy owns `x-channel`; there is no edge to inject identity, so the clients
run OAuth + PKCE themselves. The full second-swap verdict lives in
[replication](../replication/index.md).

**Where the per-user seam landed.** The domain came over unchanged from the Cloudflare port —
and per-user isolation got *stronger* by construction: the verified `sub` is the DynamoDB
partition key on both the todo table and the outbox's `by_user` index, so every query and
every live stream is scoped by key, not by a `WHERE` clause. Auth stays on every route (with
the fixed dev identity while Cognito is unprovisioned), and the analytical layer keeps the
same PII stance (event snapshots carry the title for live UI only; the consumer strips it
before the 10-year-retention products).

The **platform zone owns the infrastructure.** The source repo splits `platform/` into
separate container services; here the streaming consumer, summariser, products read surface,
and visualisation are three small Lambdas in the one `TodoPlatform` stack, sharing the S3
bucket and deploying together — and `platform/infra` holds the CDK app that provisions all
four stacks. There is **no `platform/storage/`** — S3 is managed (created by the
`TodoPlatform` stack), and the operational store's schema is single-sourced in
`domain/api/src/store/names.ts`, imported by both the CDK `TodoDomain` stack and the
LocalStack bootstrap (the D1-migration analogue: one definition, zero drift). Same roles
(they're all in the mapping above), fewer moving parts.
