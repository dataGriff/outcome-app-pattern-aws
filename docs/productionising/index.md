# Productionising

This port runs on the AWS always-free tier and inherits the same demo boundaries as the source
pattern. Rather than duplicate the checklist, see the source repo's canonical guide:

- **[Productionising checklist](https://github.com/dataGriff/outcome-app-pattern/blob/main/docs/productionising/index.md)** —
  delivery semantics, contract evolution, observability, security, and scale-out.

AWS-specific production levers noted elsewhere in these docs:

- **Enforce Cognito.** The demo deploys open (dev-identity fallback); `cdk deploy -c auth=on`
  provisions the `TodoAuth` stack and wires enforcement into every service. Client callback
  URLs are context-driven and need **two passes** — Function URLs don't exist until the
  experiences stack deploys, so deploy once, then redeploy with the real `WebUrl` in the
  callbacks. See [security](../security/index.md).
- **Real Turnstile keys.** The web channel's bot check is config-gated on `TURNSTILE_SECRET` —
  unset in the demo, so creates are unchallenged.
- **CloudFront / custom domains** in front of the Function URLs. Today every service is a bare
  `*.lambda-url.*` URL with auth mode NONE (auth and rate limiting are in-app middleware) —
  production wants a distribution for stable domains, TLS certs you own, WAF, and caching.
- **Alarms on the DLQs.** The relay DLQ (`todo-outbox-relay-dlq`) and the operational queue's
  DLQ exist but nothing watches them — a CloudWatch alarm on `ApproximateNumberOfMessagesVisible`
  is the first observability gap to close.
- **Provisioned-capacity headroom.** All three tables run PROVISIONED at always-free levels;
  under real load they throttle rather than bill. Raise the provisioned units or switch to
  on-demand (a paid lever) before launch.
- **SSE concurrency ceiling** is the tightest compute budget — each live stream pins one Lambda
  execution for up to ~14 minutes, so concurrent *connections* multiply pinned concurrency
  directly. The first thing to watch under real load — the AWS analogue of the Cloudflare
  port's Durable Object wall-clock budget.
- **Token refresh.** Cognito ID tokens expire after an hour; the channels currently drop the
  expired token and send the user back through the Hosted UI. Production wants silent
  refresh-token rotation instead of hourly re-login.

## Known gap — machine callers once Cognito is enforced

The CI verify job smokes the deployed API as the **dev fallback identity**, which only exists
while `AUTH_AUD` is unset. Once Cognito is enforced in production the smoke needs a real
token — and Cognito's machine analogue (a client-credentials app client) issues **access
tokens**, which the shared verifier rejects (`token_use !== "id"`) and which carry no per-user
`sub` to scope todos by. The fix when it's needed: accept machine tokens at the `requireAuth`
seam and map them to a synthetic machine user id. Documented here deliberately rather than
built — the demo doesn't enforce Cognito yet.
