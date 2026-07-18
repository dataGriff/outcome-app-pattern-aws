import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { SNSClient } from "@aws-sdk/client-sns";
import { OUTBOX_TABLE, RATE_LIMIT_TABLE, TODO_TABLE } from "./store/names";
import type { Config, Deps } from "./env";

/** Resolve the service's bindings from process.env. The SDK clients pick up
 * AWS_REGION / AWS_ENDPOINT_URL themselves, so the same code runs against the
 * cloud and against LocalStack. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    todoTable: env.TODO_TABLE ?? TODO_TABLE,
    outboxTable: env.OUTBOX_TABLE ?? OUTBOX_TABLE,
    rateLimitTable: env.RATE_LIMIT_TABLE ?? RATE_LIMIT_TABLE,
    eventsTopicArn: env.EVENTS_TOPIC_ARN ?? "",
    outboxRetentionSeconds: Number(env.OUTBOX_RETENTION_SECONDS ?? "3600"),
    // 13.5 minutes keeps a stream inside the Function URL's 15-minute ceiling.
    streamPollMs: Number(env.STREAM_POLL_MS ?? "2000"),
    streamDeadlineMs: Number(env.STREAM_DEADLINE_MS ?? String(13.5 * 60_000)),
    rateLimit: env.RATE_LIMIT ?? "on",
    authIssuer: env.AUTH_ISSUER,
    authAud: env.AUTH_AUD,
  };
}

export function createDeps(config: Config = configFromEnv()): Deps {
  const ddb = new DynamoDBClient({});
  return {
    // Strip undefined attributes (completed_at) instead of erroring on them.
    store: DynamoDBDocumentClient.from(ddb, {
      marshallOptions: { removeUndefinedValues: true },
    }),
    events: new SNSClient({}),
    config,
  };
}
