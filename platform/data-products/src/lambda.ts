import type { SQSEvent, ScheduledEvent } from "aws-lambda";
import { handle } from "hono/aws-lambda";
import { createApp } from "./app";
import { consume } from "./consumer";
import { envFromProcess } from "./deps";
import { summariseOnce } from "./summariser";

const env = envFromProcess();

/** Read surface + viz: buffered Function URL (no streaming responses here). */
export const handler = handle(createApp(env));

/** The streaming role: SQS event source mapping on the operational queue. */
export async function consumerHandler(event: SQSEvent): Promise<void> {
  await consume(event, env);
}

/** The summariser role: hourly EventBridge cron. */
export async function summariserHandler(_event: ScheduledEvent): Promise<void> {
  await summariseOnce(env);
}
