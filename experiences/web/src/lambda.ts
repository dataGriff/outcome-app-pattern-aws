import { streamHandle } from "hono/aws-lambda";
import { createApp } from "./app";
import { configFromEnv } from "./env";

/** The web channel behind its streaming Function URL — streaming so the
 * /api/events/stream proxy can pipe the SSE feed through. */
export const handler = streamHandle(createApp(configFromEnv()));
