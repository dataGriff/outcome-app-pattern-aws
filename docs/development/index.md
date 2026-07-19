# Development

How this repo is worked on locally. The build order and conventions follow the source repo's
[development guide](https://github.com/dataGriff/outcome-app-pattern/blob/main/docs/development/index.md);
this page covers what is specific to the AWS port.

## Run it locally

One command brings up LocalStack plus one plain Node process per service, each on its own
port, wired against the same resource names the cloud uses:

```bash
npm ci
task up      # domain :8787  data-products :8788  web :8789  agent :8790
```

Then open the web channel at http://localhost:8789, run the mobile app with `task run:mobile`,
point an MCP client at http://localhost:8790/mcp (see [experiences](../experiences/index.md)),
or create a todo with `task post:api`. `task summarise` runs the dbt transform against
LocalStack (needs Python 3.11+; it pip-installs `dbt-duckdb`) — the local stand-in for the
hourly summariser Lambda, since the container isn't deployed locally.

## LocalStack + multi-process dev

`task up` starts LocalStack community (`docker compose`, image `localstack/localstack:4.5`, on
`:4566`, `SQS_ENDPOINT_STRATEGY=path` so queue URLs resolve offline), waits for health, then
runs `local/bootstrap.ts` — idempotent resource creation from `local/resources.ts`, which
imports the domain-owned table specs in `domain/api/src/store/names.ts` so local dev, tests
and the CDK stacks share one schema source. Four `tsx watch` servers then run on distinct
ports, plus two runners that stand in for the cloud event source mappings: `local/relay-runner.ts`
polls the outbox table's DynamoDB Stream and invokes the relay in-process, and
`local/queue-runner.ts` long-polls SQS and invokes the streaming consumer, deleting messages
only after a successful consume. Everything talks to LocalStack via
`AWS_ENDPOINT_URL=http://localhost:4566` (region `eu-west-2`, dummy credentials,
`RATE_LIMIT=off`, `EVENTS_TOPIC_ARN` pointed at the local `todo-events` topic), so the stack
behaves like the deployed topology.

## Conventions

- **Contract-first, test-driven, conventional commits** — as in the source pattern.
- **One Taskfile.** Any repetitive command CI also needs lives in `Taskfile.yml`, so agents,
  developers, and CI run the same thing. `task ci` runs the whole hermetic suite (contract
  lints, generated-types staleness, typecheck across every service + mobile, `cdk synth`,
  shared / unit / integration / data-product / transform (dbt) / agent tests, and Schemathesis
  vs the local Node server). Deploy is `task deploy` — see
  [deployment](../deployment/index.md).
- **Role-named constructs, honest implementation names** in the CDK stacks (see
  [architecture](../architecture/index.md)).
