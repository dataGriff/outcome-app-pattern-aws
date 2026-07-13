import { streamHandle } from "hono/aws-lambda";
import { createApp } from "./app";
import { configFromEnv } from "./env";

/** The agent channel behind its streaming Function URL — streaming because the
 * MCP streamable-http transport replies over SSE. */
export const handler = streamHandle(createApp(configFromEnv()));
