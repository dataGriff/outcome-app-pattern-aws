import type { AuthIdentity } from "@todo/auth-jwt";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { parse } from "yaml";
import type { components } from "../types/api";
import { requireAuth } from "./auth";
import { openapiYaml } from "./contract";
import { createTodo, deleteTodo, getTodo, listTodos, updateTodo } from "./db";
import type { Deps } from "./env";
import { CHANNELS, type Channel, type Origin } from "./event";
import { rateLimit } from "./ratelimit";
import { streamEvents } from "./stream";

type NewTodo = components["schemas"]["NewTodo"];
type TodoPatch = components["schemas"]["TodoPatch"];

/** The committed OpenAPI contract, served verbatim at /openapi.json. */
export const openapiDoc = parse(openapiYaml) as {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, unknown> };
};

const DOCS_HTML = `<!doctype html>
<html>
  <head><title>Todo Service — API docs</title><meta charset="utf-8"></head>
  <body>
    <div id="swagger-ui"></div>
    <link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css">
    <script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
    <script>SwaggerUIBundle({ url: "/openapi.json", dom_id: "#swagger-ui" });</script>
  </body>
</html>`;

type Ctx = { Variables: { identity: AuthIdentity } };

const TITLE_MAX = 256;

/** Validate a request body against the contract's NewTodo/TodoPatch rules.
 * Returns the invalid-field detail, or null when valid. Mirrors the spec
 * (required title on create, ≥1 known field on patch, no unknown fields,
 * title 1..256) — the Schemathesis run fuzzes exactly these bounds. */
function invalidTodoBody(body: unknown, requireTitle: boolean): string | null {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return "body must be a JSON object";
  }
  const rec = body as Record<string, unknown>;
  const unknown = Object.keys(rec).filter((k) => k !== "title" && k !== "completed");
  if (unknown.length > 0) return `unknown field: ${unknown[0]}`;
  if (requireTitle && rec.title === undefined) return "title is required";
  if (!requireTitle && rec.title === undefined && rec.completed === undefined) {
    return "at least one of title / completed is required";
  }
  if (rec.title !== undefined) {
    if (typeof rec.title !== "string" || rec.title.length < 1 || rec.title.length > TITLE_MAX) {
      return `title must be a string of 1..${TITLE_MAX} characters`;
    }
  }
  if (rec.completed !== undefined && typeof rec.completed !== "boolean") {
    return "completed must be a boolean";
  }
  return null;
}

async function parseBody(c: { req: { json(): Promise<unknown> } }): Promise<unknown | undefined> {
  try {
    return await c.req.json();
  } catch {
    return undefined;
  }
}

/** Analytics dimensions for the mutation's event: which experience performed
 * it (X-Channel, self-declared by the first-party channels; anything else is
 * "api") and whether the caller flagged it as test traffic (X-Test). Recorded,
 * never rejected — hygiene for the data products, not a security boundary. */
function originOf(request: Request): Origin {
  const declared = request.headers.get("x-channel");
  const channel: Channel = (CHANNELS as readonly string[]).includes(declared ?? "")
    ? (declared as Channel)
    : "api";
  return { channel, is_test: request.headers.get("x-test") === "true" };
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];

/** Match a concrete request path against a spec path, treating {param}
 * segments as single-segment wildcards — an unspec'd method on /todos/abc
 * must find /todos/{id}, which a literal lookup can't. */
function specPathFor(path: string): Record<string, unknown> | undefined {
  if (openapiDoc.paths[path] !== undefined) return openapiDoc.paths[path];
  for (const [specPath, item] of Object.entries(openapiDoc.paths)) {
    if (!specPath.includes("{")) continue;
    const pattern = new RegExp(
      `^${specPath.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\{[^}]+\}/g, "[^/]+")}$`,
    );
    if (pattern.test(path)) return item;
  }
  return undefined;
}

export function createApp(deps: Deps): Hono<Ctx> {
  const app = new Hono<Ctx>();
  const auth = requireAuth(deps);
  const limited = rateLimit(deps);

  // Experiences (mobile web export, agents) call the API cross-origin. Expose
  // Retry-After so a cross-origin caller can read how long to back off on a 429.
  app.use("*", cors({ exposeHeaders: ["Retry-After"] }));

  // Auth on every route: per-user data means nothing is answerable without an
  // identity (the dev fallback supplies one while Cognito is unprovisioned).
  // Rate limiting guards the mutations — each drives an outbox row and,
  // downstream, an S3 write. See src/auth.ts and src/ratelimit.ts. No relay
  // poke here: the outbox table's stream invokes the relay on every insert.
  app.post("/todos", auth, limited, async (c) => {
    const body = await parseBody(c);
    const invalid = body === undefined ? "body must be valid JSON" : invalidTodoBody(body, true);
    if (invalid !== null) return c.json({ detail: invalid }, 422);
    const todo = await createTodo(deps, c.get("identity").sub, (body as NewTodo).title, originOf(c.req.raw));
    return c.json(todo, 201);
  });

  app.get("/todos", auth, async (c) => {
    // The contract defines exactly two query params — an unknown one is a
    // caller error, not something to silently ignore (Schemathesis probes this).
    // Raw searchParams, not c.req.query(): Hono drops empty-named params.
    const unknownParam = [...new URL(c.req.url).searchParams.keys()].find(
      (k) => k !== "limit" && k !== "completed",
    );
    if (unknownParam !== undefined) {
      return c.json({ detail: `unknown query parameter: ${JSON.stringify(unknownParam)}` }, 422);
    }
    const rawLimit = c.req.query("limit");
    let limit = 100;
    if (rawLimit !== undefined) {
      limit = Number(rawLimit);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        // 422 to match the contract, not a generic 400.
        return c.json({ detail: "limit must be an integer between 1 and 100" }, 422);
      }
    }
    const rawCompleted = c.req.query("completed");
    let completed: boolean | undefined;
    if (rawCompleted !== undefined) {
      if (rawCompleted !== "true" && rawCompleted !== "false") {
        return c.json({ detail: "completed must be true or false" }, 422);
      }
      completed = rawCompleted === "true";
    }
    const todos = await listTodos(deps, c.get("identity").sub, { completed, limit });
    return c.json(todos);
  });

  app.get("/todos/:id", auth, async (c) => {
    const todo = await getTodo(deps, c.get("identity").sub, c.req.param("id")!);
    // Another user's todo and a missing one are the same 404 — ids never leak.
    if (todo === null) return c.json({ detail: "not found" }, 404);
    return c.json(todo);
  });

  app.patch("/todos/:id", auth, limited, async (c) => {
    const body = await parseBody(c);
    const invalid = body === undefined ? "body must be valid JSON" : invalidTodoBody(body, false);
    if (invalid !== null) return c.json({ detail: invalid }, 422);
    const todo = await updateTodo(deps, c.get("identity").sub, c.req.param("id")!, body as TodoPatch, originOf(c.req.raw));
    if (todo === null) return c.json({ detail: "not found" }, 404);
    return c.json(todo);
  });

  app.delete("/todos/:id", auth, limited, async (c) => {
    const deleted = await deleteTodo(deps, c.get("identity").sub, c.req.param("id")!, originOf(c.req.raw));
    if (!deleted) return c.json({ detail: "not found" }, 404);
    return c.body(null, 204);
  });

  app.get("/events/stream", auth, (c) => {
    // The caller's verified sub is the partition key of the feed's query, so a
    // user's stream can only ever carry their own todos — isolation by key
    // condition, no cross-user filter to get wrong.
    return streamEvents(deps, c.get("identity").sub, c.req.raw.signal);
  });

  app.get("/openapi.json", (c) => c.json(openapiDoc));
  app.get("/docs", (c) => c.html(DOCS_HTML));

  // Contract-driven 405: a request to a path the spec knows, with a method it
  // doesn't, is method-not-allowed rather than not-found.
  app.notFound((c) => {
    const item = specPathFor(new URL(c.req.url).pathname);
    if (item !== undefined) {
      const allowed = Object.keys(item)
        .filter((m) => HTTP_METHODS.includes(m))
        .map((m) => m.toUpperCase());
      if (!allowed.includes(c.req.method)) {
        return c.json({ detail: "method not allowed" }, 405, { Allow: allowed.join(", ") });
      }
    }
    return c.json({ detail: "not found" }, 404);
  });

  return app;
}
