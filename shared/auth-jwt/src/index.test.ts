import { SignJWT, generateKeyPair, type JWTVerifyGetKey } from "jose";
import { describe, expect, it } from "vitest";
import { DEV_IDENTITY, verifyAuthJwt, type AuthConfig } from "./index";

const ISSUER = "https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_test";
const AUD = "web-client-id,mobile-client-id";
const CONFIG: AuthConfig = { issuer: ISSUER, aud: AUD };

const keys = await generateKeyPair("RS256");
// A resolver that ignores the (unreachable in tests) remote JWKS and returns our
// local public key, so the verification path is exercised without network.
const localKey: JWTVerifyGetKey = async () => keys.publicKey;

async function sign(
  claims: Record<string, unknown>,
  opts?: { aud?: string; iss?: string; exp?: string },
) {
  return new SignJWT({ token_use: "id", ...claims })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(opts?.iss ?? ISSUER)
    .setAudience(opts?.aud ?? "web-client-id")
    .setExpirationTime(opts?.exp ?? "1h")
    .sign(keys.privateKey);
}

function req(headers: Record<string, string> = {}): Request {
  return new Request("https://example.com/todos", { method: "POST", headers });
}

describe("verifyAuthJwt", () => {
  it("is disabled (open) when AUTH_AUD is unset", async () => {
    const r = await verifyAuthJwt(req(), { issuer: ISSUER });
    expect(r.status).toBe("disabled");
  });

  it("rejects a request with no token when enabled", async () => {
    const r = await verifyAuthJwt(req(), CONFIG, localKey);
    expect(r).toEqual({ status: "unauthorized", reason: "missing auth token" });
  });

  it("accepts a valid bearer token and extracts identity", async () => {
    const token = await sign({ email: "dog@domainapps.org", sub: "user-1" });
    const r = await verifyAuthJwt(req({ authorization: `Bearer ${token}` }), CONFIG, localKey);
    expect(r.status).toBe("ok");
    if (r.status === "ok") {
      expect(r.identity.email).toBe("dog@domainapps.org");
      expect(r.identity.sub).toBe("user-1");
    }
  });

  it("accepts any configured audience (second client id)", async () => {
    const token = await sign({ email: "dog@domainapps.org" }, { aud: "mobile-client-id" });
    const r = await verifyAuthJwt(req({ authorization: `Bearer ${token}` }), CONFIG, localKey);
    expect(r.status).toBe("ok");
  });

  it("rejects an expired token", async () => {
    const token = await sign({ email: "dog@domainapps.org" }, { exp: "0s" });
    const r = await verifyAuthJwt(req({ authorization: `Bearer ${token}` }), CONFIG, localKey);
    expect(r.status).toBe("unauthorized");
  });

  it("rejects a token with the wrong audience", async () => {
    const token = await sign({ email: "dog@domainapps.org" }, { aud: "some-other-app" });
    const r = await verifyAuthJwt(req({ authorization: `Bearer ${token}` }), CONFIG, localKey);
    expect(r.status).toBe("unauthorized");
  });

  it("rejects a token from the wrong issuer", async () => {
    const token = await sign(
      { email: "dog@domainapps.org" },
      { iss: "https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_evil" },
    );
    const r = await verifyAuthJwt(req({ authorization: `Bearer ${token}` }), CONFIG, localKey);
    expect(r.status).toBe("unauthorized");
  });

  it("rejects an access token (token_use !== id)", async () => {
    const token = await sign({ email: "dog@domainapps.org", token_use: "access" });
    const r = await verifyAuthJwt(req({ authorization: `Bearer ${token}` }), CONFIG, localKey);
    expect(r).toEqual({ status: "unauthorized", reason: "not an id token" });
  });
});

describe("DEV_IDENTITY", () => {
  it("is the fixed dev-mode identity", () => {
    expect(DEV_IDENTITY).toEqual({ sub: "dev", email: "dev@localhost" });
  });
});
