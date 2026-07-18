# Experiences

Three channels, zero shared code, all consuming the one todo API: **web**, **mobile**, and
**agent**. Each demonstrates a different consumption style over the identical endpoints
(`POST /todos`, `GET /todos`, `GET|PATCH|DELETE /todos/{id}`, and the per-user SSE feed at
`GET /events/stream`) — always as the authenticated caller, so each channel sees only that
user's todos.

Each channel also demonstrates a different **authentication** style once Cognito is
provisioned — the web page runs the Hosted UI OAuth + PKCE flow in the browser, the mobile app
runs the same flow in a system browser, and the agent's `/mcp` boundary expects the caller's
bearer. While Cognito is unprovisioned every request acts as the fixed dev identity, so the
demo works tokenless. See [security](../security/index.md).

Each channel **self-identifies** on every mutation via the `X-Channel` header (the web proxy
and agent set it server-side; the mobile client sets it in its fetch middleware), so every
emitted event — and both data products — record where the todo activity came from. Direct
callers record as `api`; `X-Test: true` marks traffic as test. See
[data products](../data-products/index.md).

## Web (`experiences/web`)

The `todo-web` Lambda sits behind a **streaming** Function URL and **proxies same-origin** to
the domain API: any `/api/*` method+path+query+body forwards to `DOMAIN_API_URL` with the
caller's `Authorization` bearer on **every** call — including the SSE stream, which is
per-user and useless without an identity — and the response body **piped, not buffered**, so
the feed streams. The proxy verifies the bearer in-process first (defence in depth, inert
while Cognito is unprovisioned) and runs the config-gated Turnstile check on `POST /api/todos`
(see [deployment](../deployment/index.md#bot-protection-turnstile)).

The page itself (authored in `public/index.html`, embedded as the generated `src/page.ts` by
`local/gen-contract.ts`) is a todo list: add, toggle, delete, and live `{type, data}` SSE
frames applied as idempotent upserts (another tab or the mobile app mutating the same account
stays in sync). There is no edge to inject identity on AWS, so the browser runs the **Cognito
Hosted UI OAuth + PKCE flow itself**, driven by `GET /config` (which returns
`{enabled, cognitoDomain, clientId}`): the sign-in button redirects to `/oauth2/authorize`
with an S256 challenge, the code is exchanged at `/oauth2/token`, and the resulting **ID
token** lands in `sessionStorage` and rides as the bearer on every call. A 401 drops the
session (tokens expire after an hour); sign-out goes through the Hosted UI `/logout`. The SSE
feed is read with a fetch-based reader because `EventSource` can't send an `Authorization`
header. Local: http://localhost:8789 (`task up`). Deployed: the `WebUrl` stack output.

## Mobile (`experiences/mobile`)

An Expo / React Native app. HTTP calls go through a **typed client** (`openapi-fetch` over
`src/api/schema.ts`, generated from the committed OpenAPI contract with `task gen:types`) — the
app cannot call an endpoint or read a field the contract doesn't define. The live feed uses a
small **fetch-streaming SSE reader** (`src/sse.ts`) rather than `EventSource`, because the
per-user stream is authenticated and `EventSource` can't send an `Authorization: Bearer`
header (native RN fetch doesn't stream, so there the feed reports unsupported; the web export
streams). Unlike web, mobile talks to the domain API **directly** — the CORS-enabled channel,
demonstrating cross-origin access to the same todo surface.

Once Cognito is provisioned, `src/auth.ts` runs the Hosted UI **OAuth + PKCE** flow in a
system browser (`expo-auth-session`) and sends the resulting **ID token** as the bearer — the
shared verifier requires `token_use === "id"`. Gated on `EXPO_PUBLIC_COGNITO_DOMAIN` (the
Hosted UI host) and `EXPO_PUBLIC_COGNITO_CLIENT_ID` — unset, the hook is inert and the app
talks to the open demo API unchanged.

The API base URL comes from `EXPO_PUBLIC_API_URL` (default `http://localhost:8787`, the domain
service's local port). Run `task up` first, then:

```bash
cd experiences/mobile
npm install
npx expo start      # open in Expo Go / a simulator, or press w for web
```

For a native device, set `EXPO_PUBLIC_API_URL` to a host reachable from the device (your LAN
IP, or the deployed API URL). Point it at the `DomainApiUrl` stack output and the same code
runs against production.

## Agent (`experiences/agent`)

The `todo-agent` Lambda (streaming Function URL) exposes the one todo API as **MCP tools**, so
an LLM client drives the same todo domain — as the calling user: the transport boundary
captures the caller's bearer and `src/tools.ts` forwards it (plus `x-channel: agent` and the
caller's `x-test` declaration) on every `DOMAIN_API_URL` call. The transport is Hono +
`@hono/mcp`'s `StreamableHTTPTransport`, **stateless** — a fresh server + transport per
request, nothing persisted between calls. The `/mcp` boundary is gated by the shared verifier
(`shared/auth-jwt`), inert until `AUTH_AUD` is set.

Four tools, over the identical endpoints:

| Tool | Endpoint | Notes |
|---|---|---|
| `add_todo` | `POST /todos` | create a todo (`title` 1–256 chars) |
| `list_todos` | `GET /todos?completed=&limit=` | most recent first; optional completion filter |
| `complete_todo` | `PATCH /todos/{id}` | sets `completed` (404 → `{ detail: "not found" }`) |
| `delete_todo` | `DELETE /todos/{id}` | 204 → `{ deleted: true, id }` |

One transport: `POST /mcp` — streamable-http (current MCP clients). The source pattern's
legacy `/sse` transport is **dropped** — a documented divergence: it needed Durable Object
session state, and the stateless streamable-http transport needs none.
`tests/integration/mcp-tools.test.ts` drives the real transport against a mock user-aware
domain that 401s without the forwarded bearer — proving the tools act as the caller.

### Interacting with the deployed agent

A **remote MCP server** at the `AgentUrl` stack output (open until Cognito is provisioned;
then clients present a Cognito ID token as the bearer):

- Streamable-HTTP: `<AgentUrl>/mcp`

Ways to connect:

1. **MCP Inspector** — `npx @modelcontextprotocol/inspector`, transport *Streamable HTTP*, the
   `/mcp` URL.
2. **Claude Code** — `claude mcp add --transport http todo <AgentUrl>/mcp`.
3. **Claude Desktop / Cursor** — for stdio-only clients, bridge with
   `npx mcp-remote <AgentUrl>/mcp`.
4. **Raw HTTP** — JSON-RPC over `/mcp`: `initialize` → `notifications/initialized` →
   `tools/list` → `tools/call`. The transport is stateless, so there is no
   `mcp-session-id` header to carry.

Locally, `task up` runs the agent as a Node process on port 8790 — point a client at
`http://localhost:8790/mcp`.
