import { serve } from "@hono/node-server";
import { createApp } from "./app";
import { envFromProcess } from "./deps";

const port = Number(process.env.PORT ?? "8788");
serve({ fetch: createApp(envFromProcess()).fetch, port });
console.log(`todo-data-products listening on http://localhost:${port}`);
