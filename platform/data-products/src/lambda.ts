import type { SQSEvent, ScheduledEvent } from "aws-lambda";
import { handle } from "hono/aws-lambda";
import { createApp } from "./app";
import { consume } from "./consumer";
import { envFromProcess } from "./deps";
import { compactClosedDays } from "./summariser";

const env = envFromProcess();

/** Read surface + viz: buffered Function URL (no streaming responses here). */
export const handler = handle(createApp(env));

/** The streaming role: SQS event source mapping on the operational queue.
 * (The summariser role lives in ../transform — a dbt container Lambda.) */
export async function consumerHandler(event: SQSEvent): Promise<void> {
  await consume(event, env);
}

/** Bronze housekeeping: daily EventBridge cron merging each closed day's
 * JSONL fragments into one file. */
export async function compactionHandler(_event: ScheduledEvent): Promise<void> {
  await compactClosedDays(env);
}
