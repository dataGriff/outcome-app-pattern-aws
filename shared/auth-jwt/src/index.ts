/** Cognito JWT verification — the one identity seam every service shares.
 * Cognito is the identity provider: it hosts the Hosted UI login, brokers the
 * OAuth + PKCE flows, and mints signed ID tokens. This module only *validates*
 * those tokens, in-process, against the user pool's public JWKS — there is no
 * managed authorizer in front of the Function URLs, so every service verifies
 * the forwarded token itself.
 *
 * Config-gated exactly like the web channel's TURNSTILE_SECRET: with AUTH_AUD
 * unset the result is `disabled` and callers stay open, so the hermetic test
 * suite and local dev need no tokens. Set the two vars in prod to enforce.
 *
 * Issuer-agnostic by construction: swapping Cognito for another OIDC provider
 * later means changing only `issuer`/`aud` and the JWKS URL — every
 * enforcement point calling this stays put. */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";

export interface AuthConfig {
  /** AUTH_ISSUER, e.g. https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_abc123 — also the `iss`. */
  issuer?: string;
  /** AUTH_AUD — the accepted client id(s), comma-separated (web, mobile, agent clients). */
  aud?: string;
}

export interface AuthIdentity {
  /** The authenticated user's email (empty if the token carries none). */
  email: string;
  /** The Cognito subject claim. */
  sub: string;
}

export type AuthResult =
  | { status: "disabled" }
  | { status: "ok"; identity: AuthIdentity }
  | { status: "unauthorized"; reason: string };

/** The fixed identity every request acts as while Cognito is disabled
 * (AUTH_AUD unset) — local dev and the hermetic suite run as this user.
 * Defined here so every enforcement point agrees on the one dev user; the
 * verifier itself never returns it (policy belongs at the enforcement point). */
export const DEV_IDENTITY: AuthIdentity = { sub: "dev", email: "dev@localhost" };

const jwksCache = new Map<string, JWTVerifyGetKey>();

function jwksFor(issuer: string): JWTVerifyGetKey {
  let jwks = jwksCache.get(issuer);
  if (!jwks) {
    jwks = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`));
    jwksCache.set(issuer, jwks);
  }
  return jwks;
}

/** Native, web and first-party channels all present the token as a bearer —
 * there is no edge-injected header on AWS. */
function extractToken(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth?.toLowerCase().startsWith("bearer ")) return auth.slice(7).trim();
  return null;
}

/** Verify the auth JWT on a request. `key` is injectable for tests; in
 * production it defaults to the user pool's remote JWKS. */
export async function verifyAuthJwt(
  request: Request,
  config: AuthConfig,
  key?: JWTVerifyGetKey,
): Promise<AuthResult> {
  const { issuer, aud } = config;
  if (!issuer || !aud) return { status: "disabled" };

  const token = extractToken(request);
  if (!token) return { status: "unauthorized", reason: "missing auth token" };

  try {
    const { payload } = await jwtVerify(token, key ?? jwksFor(issuer), {
      issuer,
      audience: aud.split(",").map((a) => a.trim()),
    });
    // Cognito mints both access and ID tokens from the same JWKS; only the ID
    // token carries the identity claims every enforcement point relies on.
    if (payload.token_use !== "id") {
      return { status: "unauthorized", reason: "not an id token" };
    }
    return {
      status: "ok",
      identity: {
        email: typeof payload.email === "string" ? payload.email : "",
        sub: typeof payload.sub === "string" ? payload.sub : "",
      },
    };
  } catch {
    return { status: "unauthorized", reason: "invalid auth token" };
  }
}
