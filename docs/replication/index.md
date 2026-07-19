# Replication

This repo is the **second platform swap**: the same per-user todo domain the
[Cloudflare port](https://github.com/dataGriff/outcome-app-pattern-cloudflare) proved, lifted
onto a completely different platform again (the AWS always-free tier, still TypeScript). The
first swap tested whether the pattern survives leaving its source containers; this one tests
whether that was luck. The verdict holds again — the structure carried over unchanged; only
the platform bindings moved.

**What generalised unchanged, twice now:** the contract-first order of work, the three zones,
the per-user seam (verify the caller, scope every row by `sub`), the transactional outbox with
publish-before-mark (duplicates possible, loss impossible), the summariser role feeding the
curated product from the immutable bronze log, the PII gate at the streaming consumer, the
dev-identity fallback that keeps local dev and the hermetic gates token-free, and the single
`task ci` / `task deploy` that agents, developers, and CI all run.

**What each platform forced to change** — every one of these is a binding behind a role name,
not a change to the pattern:

| Seam | Cloudflare | AWS |
| --- | --- | --- |
| Outbox transaction | D1 SQL, one atomic `batch()` | two DynamoDB tables, one `TransactWriteItems` |
| Relay trigger | Durable Object poke on write + alarm backstop | DynamoDB Streams event source mapping + 15-min scheduled backstop over a sparse `unpublished` index |
| Live per-user SSE | one `StreamDO` per user, pushed fan-out | in-handler poll loop over the outbox `by_user` GSI, bounded at ~13.5 min (clients reconnect) |
| Channel → API wiring | service bindings | plain Function URLs, with the web proxy owning `x-channel` |
| Identity injection | Cloudflare Access at the edge | client-side OAuth + PKCE against the Cognito Hosted UI |
| Agent transport | `McpAgent` Durable Object (`/sse` + `/mcp`) | stateless streamable-http `/mcp` only — the session-stateful `/sse` transport needed DO state and was dropped |
| Summariser definition | bespoke TypeScript (watermark + day-sealing, `hyparquet-writer`) | a **dbt DAG** (dbt-duckdb in a container Lambda, full recompute; lineage published by CI) — the transform's *definition* moved from imperative code to declarative SQL, but the role and its platform residency did not move |

See the [architecture role mapping](../architecture/index.md#this-implementation) for the full
table and the reasoning behind each binding.

The conclusion after two swaps: the pattern's **seams held**. Every place a platform pushed
back was already a named role with a swappable implementation behind it — nothing leaked
across a zone boundary, and the contracts and tests carried over as the drift gates that
proved each port conformant.

The canonical lift-out guide, including the platform-swap analysis both ports fed back into,
lives in the source repo:

- **[Replicating this pattern for your own domain](https://github.com/dataGriff/outcome-app-pattern/blob/main/docs/replication/index.md)** —
  the three zones, the order of work, the naming rules, the exact domain-specific touchpoints
  to swap, and the "Porting to a different platform" section (for which the Cloudflare repo
  was the dry run and this repo is the replication).
