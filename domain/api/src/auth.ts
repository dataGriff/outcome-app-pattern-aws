import { DEV_IDENTITY, type AuthIdentity, verifyAuthJwt } from "@todo/auth-jwt";
import type { Context, Next } from "hono";
import type { Deps } from "./env";

/** Requires a Cognito identity on every todo endpoint. Cognito is the identity
 * provider; this only validates the ID token it issued — against the user
 * pool's public JWKS, in-process, because there is no managed authorizer in
 * front of the Function URL to have checked it.
 *
 * Per-user data needs an identity on every request, so there is no
 * pass-through: with Cognito enabled, a missing or invalid token is always
 * 401 — first-party channels must forward the caller's bearer on every
 * proxied call.
 *
 * Config-gated like rateLimit/Turnstile: with AUTH_AUD unset the verifier
 * returns `disabled` and every request acts as the fixed DEV_IDENTITY, so the
 * hermetic gates and local dev need no tokens and still exercise the per-user
 * paths. Set AUTH_ISSUER + AUTH_AUD to enforce. */
export function requireAuth(deps: Deps) {
  return async (
    c: Context<{ Variables: { identity: AuthIdentity } }>,
    next: Next,
  ): Promise<Response | void> => {
    const result = await verifyAuthJwt(c.req.raw, {
      issuer: deps.config.authIssuer,
      aud: deps.config.authAud,
    });
    if (result.status === "unauthorized") {
      return c.json({ detail: "unauthorized" }, 401);
    }
    c.set("identity", result.status === "ok" ? result.identity : DEV_IDENTITY);
    await next();
  };
}
