# Documentation

The canonical topic index for this repo — for humans and agents alike. Entry files
(`README.md`, `AGENTS.md`) route here; each topic below owns its subject in
`docs/{topic}/index.md`, where the detailed documentation is kept.

| Topic | What it covers |
| --- | --- |
| [Architecture](architecture/index.md) | The pattern, the three zones, and the role → AWS-primitive mapping. |
| [Contracts](contracts/index.md) | The OpenAPI, AsyncAPI, and data contracts (authored here — the todo domain's source of truth). |
| [Development](development/index.md) | Local dev (LocalStack + one Node process per service), the Taskfile, and conventions. |
| [Testing](testing/index.md) | The hermetic suite and the post-deploy `datacontract test` against S3. |
| [Data products](data-products/index.md) | The S3 storage model — bronze/silver, day-sealing, and the incremental summariser watermark. |
| [Experiences](experiences/index.md) | The web, mobile, and agent channels — and how to interact with the deployed MCP agent. |
| [Security](security/index.md) | Authentication — Cognito + the shared JWT verifier across all four Lambdas and the mobile app. |
| [Deployment](deployment/index.md) | One-time cloud setup (`cdk bootstrap`), GitHub OIDC, and the CI deploy + verify flow. |
| [Productionising](productionising/index.md) | Pointer to the source repo's production-readiness checklist, plus the AWS-specific levers. |
| [Replication](replication/index.md) | This port is the *second* platform swap — the verdict, and a pointer to the source repo's lift-out guide. |
