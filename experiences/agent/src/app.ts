import { StreamableHTTPTransport } from "@hono/mcp";
import { verifyAuthJwt } from "@todo/auth-jwt";
import { Hono } from "hono";
import type { Config } from "./env";
import { createServer } from "./tools";

function extractToken(request: Request): string | undefined {
  const auth = request.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return undefined;
}

/** The MCP transport is stateless — a fresh server + transport per request,
 * no session state to persist (the Durable Object the source pattern needed
 * for its legacy /sse transport is the documented divergence; streamable-http
 * is the only transport here). */
export function createApp(config: Config): Hono {
  const app = new Hono();

  app.all("/mcp", async (c) => {
    const request = c.req.raw;

    // Gate the transport behind Cognito. MCP clients present the caller's JWT
    // as a bearer; we validate it here. Inert until AUTH_AUD is set.
    const auth = await verifyAuthJwt(request, {
      issuer: config.authIssuer,
      aud: config.authAud,
    });
    if (auth.status === "unauthorized") {
      return c.json({ detail: "unauthorized" }, 401);
    }

    // Hand the raw token and the test declaration to the tools so every call
    // acts as the caller, not the service.
    const server = createServer(config, {
      token: extractToken(request),
      isTest: request.headers.get("x-test") === "true",
    });
    const transport = new StreamableHTTPTransport();
    await server.connect(transport);
    return transport.handleRequest(c);
  });

  app.notFound((c) => c.text("todo-agent — MCP on /mcp (streamable-http)", 404));

  return app;
}
