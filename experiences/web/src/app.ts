import { verifyAuthJwt } from "@todo/auth-jwt";
import { Hono } from "hono";
import type { Config } from "./env";
import { indexHtml } from "./page";

const TURNSTILE_VERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";

/** Forward the caller's bearer to the domain, so the domain knows who is
 * calling — on every call, including the SSE stream (the per-user feed is
 * useless without it). Content-Type rides along for the JSON write bodies.
 * The proxy owns the X-Channel declaration (a browser can't spoof it past
 * here); an inbound X-Test flag passes through so web traffic can be marked
 * as test too. */
function forwardedHeaders(request: Request): Record<string, string> {
  const headers: Record<string, string> = { "x-channel": "web" };
  const auth = request.headers.get("authorization");
  if (auth) headers.authorization = auth;
  const contentType = request.headers.get("content-type");
  if (contentType) headers["content-type"] = contentType;
  const test = request.headers.get("x-test");
  if (test) headers["x-test"] = test;
  return headers;
}

/** Verify a Turnstile token against Cloudflare's siteverify endpoint (usable
 * from any platform). Only called when turnstileSecret is configured; keeps
 * casual bots off the public web UI before a request ever reaches the todo
 * API. */
async function turnstilePassed(token: string | null, ip: string | null, secret: string): Promise<boolean> {
  if (!token) return false;
  const form = new FormData();
  form.append("secret", secret);
  form.append("response", token);
  if (ip) form.append("remoteip", ip);
  const resp = await fetch(TURNSTILE_VERIFY, { method: "POST", body: form });
  const outcome = (await resp.json()) as { success?: boolean };
  return outcome.success === true;
}

/** The web channel: the page at the root, a /config the page's login JS reads,
 * and a same-origin proxy for /api/* — the web equivalent of the source repo's
 * Flask proxy, covering the SSE feed too so no channel needs CORS. */
export function createApp(config: Config): Hono {
  const app = new Hono();

  app.get("/", (c) => c.html(indexHtml));

  // There is no edge to inject identity on AWS, so the browser runs the
  // Cognito Hosted UI OAuth + PKCE flow itself; this tells it where to go.
  // enabled: false (pool unset) → no login UI, every request acts as the dev
  // identity.
  app.get("/config", (c) =>
    c.json({
      enabled: Boolean(config.cognitoDomain && config.authAud),
      cognitoDomain: config.cognitoDomain ?? null,
      clientId: config.authAud?.split(",")[0] ?? null,
    }),
  );

  app.all("/api/*", async (c) => {
    const request = c.req.raw;
    const url = new URL(request.url);

    // Validate the bearer here too (defence in depth) — a valid identity is
    // required before we act. Inert when Cognito is unprovisioned. Applies to
    // the whole /api surface.
    const auth = await verifyAuthJwt(request, {
      issuer: config.authIssuer,
      aud: config.authAud,
    });
    if (auth.status === "unauthorized") {
      return c.json({ detail: "unauthorized" }, 401);
    }

    if (url.pathname === "/api/todos" && request.method === "POST" && config.turnstileSecret) {
      // Human-challenge the create when Turnstile is provisioned; inert otherwise.
      const token = request.headers.get("cf-turnstile-response");
      const ip = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? null;
      if (!(await turnstilePassed(token, ip, config.turnstileSecret))) {
        return c.json({ detail: "turnstile verification failed" }, 403);
      }
    }

    // Strip the /api prefix and pass everything else through. The domain owns
    // routing and validation — an unknown path 404s there, not here. The
    // response body is piped, not buffered, so the SSE feed streams.
    const target = `${config.domainApiUrl}${url.pathname.slice(4)}${url.search}`;
    return fetch(target, {
      method: request.method,
      headers: forwardedHeaders(request),
      body: request.body,
      duplex: "half",
    } as RequestInit);
  });

  return app;
}
