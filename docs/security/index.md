# Security — authentication & the per-user model

Identity for this pattern is a **Cognito user pool** (`todo-users`, Lite tier — always-free):
it hosts the login UI (the Hosted UI), brokers the OAuth + PKCE flows all three channels run,
and mints signed ID tokens. Every service validates that token with **one shared module** —
`shared/auth-jwt` (`verifyAuthJwt`) — against the pool's public JWKS, **in-process**: there is
no managed authorizer in front of the Function URLs, so each service verifies the forwarded
token itself.

The domain is **per-user**: every todo row is owned by the caller (`user_id` = the Cognito
`sub` claim), every query is keyed by it, and the live SSE feed queries only the caller's
partition. Identity is therefore not an add-on guard but the row key.

Auth is **config-gated like rate limiting and Turnstile** — with one important difference from
a simple on/off. With `AUTH_AUD` unset the verifier returns `disabled` and every request acts
as the fixed **dev identity** `{ sub: "dev", email: "dev@localhost" }` (`DEV_IDENTITY` in
`shared/auth-jwt`), so the hermetic suite (`task ci`) and local `task up` need no tokens while
still exercising the per-user code paths. Setting the two vars per service turns real
enforcement on: a missing or invalid token is then **always 401** on every todo endpoint —
there is no trusted-transport pass-through, because per-user data requires an identity, not
transport trust. First-party channels must forward the caller's bearer on every proxied call
(web and agent both do).

## Provisioning — `-c auth=on`

The demo deploys open; passing `-c auth=on` to the CDK app adds the **`TodoAuth` stack**: the
`todo-users` pool, a Hosted UI domain (prefix `todo-<accountId>`, override with
`-c cognitoPrefix=...`), and one **public PKCE client per channel** — no client secrets, so
nothing sensitive ships in a browser or app binary.

| Channel | Client | Presents the token as |
| --- | --- | --- |
| `todo-web` | in-page Hosted UI redirect (S256 PKCE) | `Authorization: Bearer` on every `/api/*` call |
| `todo-agent` | the MCP client's credential | `Authorization: Bearer` on `/mcp` |
| `todo-mobile` | system-browser Hosted UI flow (`expo-auth-session`) | `Authorization: Bearer` on every API call |

Client callback URLs are **context-driven** (`-c webCallbacks=...`, `-c agentCallbacks=...`,
`-c mobileCallbacks=...`) because the Function URLs don't exist until the experiences stack
deploys: deploy once, then re-run with the real `WebUrl` added — a two-pass setup step, not a
recurring cost.

## The one seam — `shared/auth-jwt`

`verifyAuthJwt(request, { issuer, aud }, key?)` returns `disabled` (auth off), `ok` (with the
caller's `{ email, sub }`), or `unauthorized` (with a reason). It reads the token from an
`Authorization: Bearer` header only — there is no edge-injected header on AWS — and verifies
signature (against `https://cognito-idp.<region>.amazonaws.com/<poolId>/.well-known/jwks.json`,
derived from the issuer), `iss`, `aud` (the accepted client ids, comma-separated — the domain
accepts a token minted for any channel), expiry, **and `token_use === "id"`**: Cognito mints
access and ID tokens from the same JWKS, and only the ID token carries the identity claims.
`key` is injectable so the unit tests verify against a locally-signed key with no network. The
module also exports `DEV_IDENTITY` — the one fixed identity every enforcement point falls back
to while auth is disabled (policy lives at the enforcement points; the verifier stays pure).
Issuer-agnostic by construction: swapping Cognito for another OIDC provider later changes only
`AUTH_ISSUER`/`AUTH_AUD` and the JWKS URL — every enforcement point below stays put.

## Where it's enforced

- **Domain API (`domain/api`).** `requireAuth` guards **every route** — all five `/todos`
  operations and the per-user `GET /events/stream` (only `/openapi.json` and `/docs` stay
  open). It runs before the rate limiter, so an unauthorised caller spends no budget, and it
  resolves the identity the handlers scope their queries by (`identity.sub → user_id`, the
  seam the user-isolation test locks down). With Cognito enabled there is no unauthenticated
  path: proxied calls with no token get 401 like anyone else — the web and agent channels
  forward the caller's bearer. The rate limiter buckets callers by the authenticated `sub`
  when auth is enforced, else by the `x-forwarded-for` IP — the **inverse** of the Cloudflare
  port's precedence, because here every proxied channel shares Lambda egress IPs, so the IP is
  only an honest bucket for direct callers while auth is off. The contract documents the
  scheme: a `bearerAuth` security scheme + a `401` on every operation.
- **Web (`experiences/web`).** The browser runs the Hosted UI OAuth + PKCE flow itself (driven
  by `GET /config`) and holds the ID token in `sessionStorage`; the proxy validates it on
  `/api/*` (defence in depth) and forwards the bearer to the domain on **every** proxied call —
  including the SSE stream, which identifies whose feed to serve. A 401 drops the session.
- **Mobile (`experiences/mobile`).** A native app can't run an in-page redirect, so
  `src/auth.ts` runs the Hosted UI flow in a system browser (`expo-auth-session`, OAuth +
  PKCE) and attaches the **ID token** as a bearer — via an `openapi-fetch` middleware for
  HTTP, and via the fetch-streaming SSE reader (`src/sse.ts`) for the live feed
  (`EventSource` can't send headers). Gated on `EXPO_PUBLIC_COGNITO_*` — inert in the open demo.
- **Agent (`experiences/agent`).** `/mcp` is gated at the transport boundary: MCP clients
  present a Cognito ID token as the bearer, which the Lambda validates — then hands, raw, to
  the per-request tool server, which **forwards it on every domain call**, so the tools act on
  the caller's own todos.
- **Data products (`platform/data-products`).** A Hono middleware guards the read surface —
  the visualisation page, `/products/*` and the `/run/summarise` trigger. The products
  themselves are PII-free by construction (see [data products](../data-products/index.md)).

## Turning it on

1. Deploy with auth: `npx cdk deploy --all -c auth=on` (in `platform/infra`). The outputs
   include the pool id, Hosted UI domain, and the three client ids.
2. Re-run with the real callback URLs once the Function URLs exist:
   `-c auth=on -c webCallbacks=<WebUrl>` (and agent/mobile equivalents) — the two-pass step
   above.
3. The stacks wire the vars themselves (neither is secret): `AUTH_ISSUER` (the pool's issuer
   URL) and `AUTH_AUD` (the accepted client ids — all three for the domain and data products,
   the channel's own for web and agent). For mobile, set `EXPO_PUBLIC_COGNITO_DOMAIN` and
   `EXPO_PUBLIC_COGNITO_CLIENT_ID` at build time.

Validation needs only public material (JWKS + issuer + client ids), so **no secret lands in
service code**.

## Scope, honestly

- The pool allows **self-service signup** (email + verification) — the opposite trade to the
  Cloudflare port's allow-listed Access: consumer-style signup out of the box, no gating
  policy. If the real product needs invited-only access, that's a pool policy change — the
  `verifyAuthJwt` seam, the forwarded-bearer flow, the `sub → user_id` mapping, and the
  contract are unchanged.
- **ID tokens expire after an hour** and the channels don't refresh — a 401 drops the session
  and the user signs in again. Token refresh is a productionising item — see
  [productionising](../productionising/index.md).
- This layer is **authentication + row-level ownership**: every row is scoped to the caller's
  `sub`, and a missing todo is indistinguishable from another user's (404 either way — ids
  never leak across users). There is still no *sharing* or role model — one user, one silo.
- Until the auth stack is provisioned every caller is the same dev identity, so the deployed
  demo behaves like a single shared list. That is the config gate working as designed — deploy
  with `-c auth=on` to get real per-user isolation.
