import { streamHandle } from "hono/aws-lambda";
import { createApp } from "./app";
import { createDeps } from "./deps";

/** The behaviour API behind its streaming Function URL — streaming so
 * GET /events/stream can hold an SSE response open. */
export const handler = streamHandle(createApp(createDeps()));
