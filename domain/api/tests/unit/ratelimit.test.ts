/** Hermetic coverage of the rate-limit middleware against the real counter
 * table (LocalStack): a tiny Hono app wired exactly like the routes, with
 * RATE_LIMIT forced on. Keeps the abuse-guard logic tested without throttling
 * the other suites (which run with RATE_LIMIT off). */
import type { AuthIdentity } from "@todo/auth-jwt";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Deps } from "../../src/env";
import { rateLimit } from "../../src/ratelimit";
import { createHarness, type Harness } from "../harness";

const PER_CALLER = 10;
const GLOBAL = 60;

let h: Harness;
beforeAll(async () => {
  h = await createHarness({ rateLimit: "on" });
});
afterAll(async () => {
  await h.teardown();
});

function appFor(deps: Deps, identity: AuthIdentity = { sub: "dev", email: "dev@localhost" }) {
  const app = new Hono<{ Variables: { identity: AuthIdentity } }>();
  // Identity is always present in the real app: requireAuth runs before
  // rateLimit and falls back to the dev identity when Cognito is off.
  app.use("*", async (c, next) => {
    c.set("identity", identity);
    await next();
  });
  app.post("/todos", rateLimit(deps), (c) => c.json({ ok: true }, 201));
  return app;
}

async function post(deps: Deps, headers?: Record<string, string>): Promise<Response> {
  return appFor(deps).request("/todos", { method: "POST", headers });
}

describe("rate limiting todo writes", () => {
  it("allows up to the per-caller cap then 429s (with Retry-After)", async () => {
    const ip = { "x-forwarded-for": "203.0.113.7" };
    for (let i = 0; i < PER_CALLER; i++) {
      expect((await post(h.deps, ip)).status).toBe(201);
    }
    const blocked = await post(h.deps, ip);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect(await blocked.json()).toEqual({ detail: "rate limited" });
  });

  it("buckets per caller — a second caller is not throttled by the first", async () => {
    const resp = await post(h.deps, { "x-forwarded-for": "203.0.113.99" });
    expect(resp.status).toBe(201);
  });

  it("enforces the global cap across distinct callers", async () => {
    const fresh = await createHarness({ rateLimit: "on" });
    try {
      let blocked: Response | undefined;
      // Distinct IPs so the per-caller cap never trips; the global counter
      // (shared window) must.
      for (let i = 0; i < GLOBAL + 1; i++) {
        const resp = await post(fresh.deps, { "x-forwarded-for": `198.51.100.${i}` });
        if (resp.status === 429) {
          blocked = resp;
          break;
        }
      }
      expect(blocked?.status).toBe(429);
    } finally {
      await fresh.teardown();
    }
  });

  it("skips limiting entirely when RATE_LIMIT is not 'on'", async () => {
    const off = { ...h.deps, config: { ...h.deps.config, rateLimit: "off" } };
    // Same throttled IP as the first test — with enforcement off it passes.
    const resp = await post(off, { "x-forwarded-for": "203.0.113.7" });
    expect(resp.status).toBe(201);
  });

  it("keys the per-caller bucket on the authenticated sub when auth is enforced", async () => {
    // With Cognito enforced every channel proxies through shared egress IPs,
    // so the sub — not the IP — is the honest per-caller bucket.
    const enforced = {
      ...h.deps,
      config: { ...h.deps.config, authAud: "some-client-id" },
    };
    const sameIp = { "x-forwarded-for": "203.0.113.7" };
    const resp = await appFor(enforced, { sub: `user-${crypto.randomUUID()}`, email: "" }).request(
      "/todos",
      { method: "POST", headers: sameIp },
    );
    // The IP's bucket is exhausted from the first test; a fresh sub passes.
    expect(resp.status).toBe(201);
  });
});
