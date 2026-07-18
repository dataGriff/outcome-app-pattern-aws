import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { SNSClient } from "@aws-sdk/client-sns";

/** Configuration every handler reads — resolved once from process.env in
 * deps.ts (the wrangler.jsonc vars analogue). */
export interface Config {
  todoTable: string;
  outboxTable: string;
  rateLimitTable: string;
  /** ARN of the events role — the SNS topic the relay publishes to. */
  eventsTopicArn: string;
  outboxRetentionSeconds: number;
  /** SSE feed poll interval and connection lifetime (tests shrink both). */
  streamPollMs: number;
  streamDeadlineMs: number;
  // "on" enforces rate limiting; anything else (dev/test) skips it.
  rateLimit: string;
  // Cognito identity. Set both to require a valid ID token on every todo
  // endpoint; unset = inert (dev identity). See src/auth.ts.
  authIssuer?: string;
  authAud?: string;
}

/** The service's bindings — AWS SDK clients plus config, threaded through the
 * app factory instead of Workers' per-request c.env. */
export interface Deps {
  store: DynamoDBDocumentClient;
  events: SNSClient;
  config: Config;
}
