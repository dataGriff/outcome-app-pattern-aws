# outcome-app-pattern-aws

The [outcome-app-pattern](https://github.com/dataGriff/outcome-app-pattern) reference —
a **source-aligned, API-first, multichannel domain** — rebuilt to run on the **AWS
always-free tier**, in TypeScript, as a **per-user todo-list domain**.

Same pattern, third implementation: the source repo proves the shape with containers, the
[Cloudflare port](https://github.com/dataGriff/outcome-app-pattern-cloudflare) proves it on
a serverless edge platform, and this repo proves it a second time on AWS — Lambda Function
URLs, DynamoDB, SNS/SQS, S3, and CDK, with the contracts, zones, and role names carried
over unchanged. Every role keeps its name; the full role → AWS mapping is in
[docs/architecture](docs/architecture/index.md).

## Run it locally

One command brings up LocalStack plus every service, each on its own port:

```bash
npm ci
task up      # domain :8787  data-products :8788  web :8789  agent :8790
```

With Cognito unprovisioned (the default), every request acts as the fixed dev identity — so
the per-user paths run locally with no tokens. Open the web channel at
http://localhost:8789, run the mobile app with `task run:mobile`, or point an MCP client at
http://localhost:8790/mcp. `task ci` runs the whole hermetic suite. Full local-dev detail is
in [docs/development](docs/development/index.md).

## Documentation

All documentation is indexed in **[docs/index.md](docs/index.md)** — the canonical topic
router for humans and agents.

Agents: the working agreement is [AGENTS.md](AGENTS.md).
