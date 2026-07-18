import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { configFromEnv } from "./env";

const port = Number(process.env.PORT ?? "8790");
serve({ fetch: createApp(configFromEnv()).fetch, port });
console.log(`todo-agent listening on http://localhost:${port}`);
