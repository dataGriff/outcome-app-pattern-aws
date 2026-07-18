import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import type { AuthIdentity } from "@todo/auth-jwt";
import type { Context, Next } from "hono";
import type { Deps } from "./env";

/** Guards the write endpoints against abuse that would drive S3 writes and
 * storage cost. Two limits over one DynamoDB counter table: per-caller catches
 * a single flooder; the global cap is the wallet ceiling against distributed
 * abuse. Fixed one-minute windows, counted with an atomic ADD; rows expire via
 * the table's TTL so the table stays bounded.
 *
 * Enforced only when RATE_LIMIT === "on", so the hermetic dev/test gates
 * (which override RATE_LIMIT to "off") are never throttled. Returns a
 * contract-documented 429 with Retry-After when either limit trips. */

const PER_CALLER_PER_MINUTE = 10;
const GLOBAL_PER_MINUTE = 60;

async function bump(deps: Deps, key: string, windowEnd: number): Promise<number> {
  const { Attributes } = await deps.store.send(
    new UpdateCommand({
      TableName: deps.config.rateLimitTable,
      Key: { key },
      UpdateExpression: "ADD #count :one SET expires_at = if_not_exists(expires_at, :exp)",
      ExpressionAttributeNames: { "#count": "count" },
      ExpressionAttributeValues: { ":one": 1, ":exp": windowEnd + 120 },
      ReturnValues: "ALL_NEW",
    }),
  );
  return (Attributes?.count as number | undefined) ?? 0;
}

export function rateLimit(deps: Deps) {
  return async (
    c: Context<{ Variables: { identity: AuthIdentity } }>,
    next: Next,
  ): Promise<Response | void> => {
    if (deps.config.rateLimit === "on") {
      // Per-caller bucketing: with Cognito enforced, requireAuth has already
      // established who is calling, and every channel proxies through shared
      // Lambda egress IPs — so the authenticated sub is the honest bucket.
      // Without a real identity (auth disabled), fall back to the caller's IP
      // (Function URLs and the web proxy both set x-forwarded-for). Either way
      // one flooder can't spend the global budget alone.
      const sub = deps.config.authAud ? c.get("identity")?.sub : undefined;
      const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
      const caller = sub ?? ip;
      const minute = Math.floor(Date.now() / 60_000);
      const windowEnd = (minute + 1) * 60;
      const counts = await Promise.all([
        bump(deps, `global#todos#${minute}`, windowEnd),
        ...(caller ? [bump(deps, `caller#${caller}#${minute}`, windowEnd)] : []),
      ]);
      const [globalCount, callerCount] = counts;
      if (globalCount > GLOBAL_PER_MINUTE || (callerCount ?? 0) > PER_CALLER_PER_MINUTE) {
        return c.json({ detail: "rate limited" }, 429, { "Retry-After": "60" });
      }
    }
    await next();
  };
}
