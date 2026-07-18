import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { createDeps } from "./deps";

const port = Number(process.env.PORT ?? "8787");
serve({ fetch: createApp(createDeps()).fetch, port });
console.log(`todo-behaviour-service listening on http://localhost:${port}`);
