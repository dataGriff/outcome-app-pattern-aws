# AGENTS.md

The canonical working agreement for anyone — human or agent — changing this repo.
Keep it thin: durable rules live here, everything else routes through
[`docs/index.md`](docs/index.md).

## What this repo is

The [outcome-app-pattern](https://github.com/dataGriff/outcome-app-pattern) reference — a
**source-aligned, API-first, multichannel domain** — rebuilt to run on the **AWS always-free
tier**, in TypeScript, as a **per-user todo-list domain**. Same pattern, same zones, same
roles as the [Cloudflare port](https://github.com/dataGriff/outcome-app-pattern-cloudflare);
this repo is the second platform swap, proving the shape generalises again. `domain/` owns
the todo Lambda + contracts + events; `experiences/` (web, mobile, agent) consume the one API
as the authenticated caller; `platform/` runs the streaming consumer, summariser,
visualisation, and the CDK infrastructure. See
[`docs/architecture/`](docs/architecture/index.md).

## Working agreement

- **Contract-first.** The contracts in `domain/contracts/` are authored and owned here. Keep
  the implementation conformant to them. See [`docs/contracts/`](docs/contracts/index.md).
- **Test-driven.** The hermetic suite (LocalStack-backed) plus the post-deploy
  `datacontract test` are the drift gates — keep them green. See
  [`docs/testing/`](docs/testing/index.md).
- **One `task ci` / `task deploy`.** Agents, developers, and CI run the *same* Taskfile
  targets — never duplicate a lint/test/build/deploy command across contexts.
- **LocalStack local dev.** Each service runs as a plain Node process on a distinct port;
  `task up` wires them plus the relay/queue runners against LocalStack. See
  [`docs/development/`](docs/development/index.md).
- **Conventional commits** (`feat:`, `fix:`, `docs:`, `chore:`).
- **Role-named constructs, honest implementation names** in the CDK stacks — see the role
  mapping in [`docs/architecture/`](docs/architecture/index.md).

## Documentation hub

All topics live in **[`docs/index.md`](docs/index.md)** — route through it. Entry files (this
one, `README.md`) stay thin and point there; the fanned-out documentation lives in
`docs/{topic}/index.md`.

## Keeping docs correct

When something changes, update the matching topic so the docs stay true:

| You changed… | Update… |
| --- | --- |
| A role → AWS primitive mapping, or the zones | [`docs/architecture/`](docs/architecture/index.md) |
| A contract | [`docs/contracts/`](docs/contracts/index.md) |
| Local dev, ports, or a Taskfile target | [`docs/development/`](docs/development/index.md) |
| A test or conformance gate | [`docs/testing/`](docs/testing/index.md) |
| The S3 storage layout / summariser / watermark | [`docs/data-products/`](docs/data-products/index.md) |
| A channel (web / mobile / agent) or the agent's endpoints | [`docs/experiences/`](docs/experiences/index.md) |
| Authentication (Cognito, the shared JWT verifier, an enforcement point) | [`docs/security/`](docs/security/index.md) |
| The deploy flow, cloud setup, or CI secrets/vars | [`docs/deployment/`](docs/deployment/index.md) |
