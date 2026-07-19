# Data products

The raw operational product is the durable **system of record** — kept forever, never
re-scanned wholesale. Both products live in the one S3 bucket: `todo-data-hungovercoders` in
the cloud (pinned by the [data contracts](../contracts/index.md)), `todo-data` locally.

Both are **deliberately PII-free**: the streaming consumer lands
`{event_type, todo_id, user_id, timestamp, channel, is_test}` by explicit field picks, so the
transported todo title (user content) structurally cannot reach this 10-year-retention layer,
and `user_id` is the opaque Cognito `sub` claim — never an email. The hermetic suite and the
CI verify job both assert the no-title bar.

Both products carry the **origin dimensions**: `channel` records which experience performed
the mutation (`web` / `mobile` / `agent`, self-declared via the `X-Channel` header; anything
else lands as `api`) and `is_test` separates declared test traffic (the CI smoke sets
`X-Test: true`) from real usage. The curated product aggregates across users to
`{date, event_type, channel, is_test, count}` — the created-vs-completed burn-up, sliceable by
where todos are generated, with test volume kept out of real trends.

## Storage layout

```
todo-operational/dt=YYYY-MM-DD/<ts>-<id>.jsonl   # bronze — immutable, date-partitioned
todo-operational/dt=YYYY-MM-DD/part-0000.jsonl   #   closed day, fragments compacted to one
todo-performance/date=YYYY-MM-DD/data_0.parquet  # silver — per-day curated Parquet (dbt-written)
```

## The dbt summariser

The transform that publishes `todo-performance` is a **dbt project** —
[`platform/data-products/transform/`](../../platform/data-products/transform/dbt_project.yml)
— run by the `todo-summariser` Lambda (a container image: dbt + DuckDB reading and writing
S3 directly, no warehouse). The DAG is deliberately legible:

```
source raw.todo_operational  →  stg_todo_operational  →  todo_performance
   (bronze JSONL, hive-read)      (typed view)            (external Parquet, partitioned by date)
```

Each hourly run is a **full recompute** (the source repo's `summarise_daily.py` precedent —
honest at this volume): clear the product prefix, `dbt build` (which also runs the schema
tests mirroring the [data contract](../contracts/index.md)), and report the row count. There
is no watermark; the published lineage DAG (`dbt docs`, deployed to GitHub Pages by CI) is
the documentation of how the performance publication is created. Scale levers when full
recompute stops being honest: dbt incremental models over the same DAG, or the
[Iceberg step](#table-format-storage-iceberg--scale-lever) below.

What dbt cannot do — merge a closed day's many small bronze JSONL fragments into one file —
stays TypeScript housekeeping: the `todo-compaction` Lambda compacts every day older than the
open window (`SUMMARISER_OPEN_DAYS`, default 2) on a daily schedule, idempotently.

## Read surface

The `todo-data-products` Lambda (buffered Function URL) serves both products as JSON at
`/products/todo-operational` and `/products/todo-performance`, triggers the summariser Lambda
via `POST /run/summarise` (locally: `task summarise`), and renders the burn-up visualisation
at `/`.

## Cold tiering (paid lever)

Cold-tiering sealed partitions to an infrequent-access storage class (S3 Standard-IA /
Glacier) via a lifecycle rule is the paid production lever. The always-free tier does the
tiering *logically* — a sealed partition is simply one you don't read. This is the
platform-agnostic upgrade the Cloudflare port fed back into the
[source pattern](https://github.com/dataGriff/outcome-app-pattern), and it transfers here
unchanged.

## Table-format storage (Iceberg — scale lever)

Iceberg is **not a replacement for Parquet** — it's a *table format* layered on top of it (an
Iceberg table's data files are Parquet). AWS exposes it as **S3 Tables** (managed Apache
Iceberg tables over S3) with the Glue Data Catalog and engines like Athena on top. Over bare
Parquet files it adds ACID snapshots, schema/partition evolution, time travel, and
multi-engine reads (DuckDB, Spark, PyIceberg, …) with catalog-level partition pruning.

This demo keeps **plain Parquet**: the curated product is tiny per-day aggregates with a single
reader and no query engine, and the summariser Lambda writes Parquet directly — whereas Iceberg
writes want a compute engine (PyIceberg / Spark / Athena) to commit the manifests/snapshots.
Reach for Iceberg when the curated product grows to large, long-history, multi-consumer
analytics that need ACID appends and external-engine queries. The dbt DAG above is the
natural on-ramp: dbt-duckdb (or dbt-athena) can materialise the same models to Iceberg
tables when that day comes, without the transform definition moving.
