/** Drives the agent app over the real MCP streamable-http transport: a full
 * initialize handshake, then tools/list and tools/call for each of the four
 * tools. The domain API is a mock HTTP server with a user-aware store that
 * 401s unless the agent forwarded the caller's bearer — so this proves the
 * transport wiring, tool registration, the API mapping AND the identity
 * forwarding end to end. */
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../../src/app";

// The token the transport requests carry; Cognito is unprovisioned in tests so
// it isn't validated — but the agent must still forward it to the domain (the
// mock rejects calls without it).
const TOKEN = "test-user-jwt";
const HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  authorization: `Bearer ${TOKEN}`,
};

interface Todo {
  id: string;
  title: string;
  completed: boolean;
  created_at: string;
  completed_at: string | null;
}

function mockDomain(): Hono {
  const stores = new Map<string, Todo[]>();
  const app = new Hono();

  app.use("*", async (c, next) => {
    const auth = c.req.header("authorization");
    if (!auth?.toLowerCase().startsWith("bearer ")) {
      return c.json({ detail: "unauthorized" }, 401);
    }
    await next();
  });

  const todosOf = (c: { req: { header(name: string): string | undefined } }): Todo[] => {
    const user = c.req.header("authorization")!.slice(7);
    if (!stores.has(user)) stores.set(user, []);
    return stores.get(user)!;
  };

  app.post("/todos", async (c) => {
    const { title } = await c.req.json<{ title: string }>();
    const todo: Todo = {
      id: crypto.randomUUID(),
      title,
      completed: false,
      created_at: new Date().toISOString(),
      completed_at: null,
    };
    todosOf(c).unshift(todo);
    return c.json(todo, 201);
  });

  app.get("/todos", (c) => {
    let list = todosOf(c);
    const completed = c.req.query("completed");
    if (completed !== undefined) list = list.filter((t) => t.completed === (completed === "true"));
    const limit = c.req.query("limit");
    if (limit !== undefined) list = list.slice(0, Number(limit));
    return c.json(list);
  });

  app.patch("/todos/:id", async (c) => {
    const todo = todosOf(c).find((t) => t.id === c.req.param("id"));
    if (!todo) return c.json({ detail: "not found" }, 404);
    const { completed } = await c.req.json<{ completed: boolean }>();
    todo.completed = completed;
    todo.completed_at = completed ? new Date().toISOString() : null;
    return c.json(todo);
  });

  app.delete("/todos/:id", (c) => {
    const list = todosOf(c);
    const i = list.findIndex((t) => t.id === c.req.param("id"));
    if (i === -1) return c.json({ detail: "not found" }, 404);
    list.splice(i, 1);
    return c.body(null, 204);
  });

  return app;
}

let domainServer: ReturnType<typeof serve>;
let app: Hono;

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    domainServer = serve({ fetch: mockDomain().fetch, port: 0 }, (info) => resolve(info.port));
  });
  app = createApp({ domainApiUrl: `http://localhost:${port}` });
});

afterAll(() => {
  domainServer.close();
});

/** Parse a JSON-RPC reply whether it comes back as plain JSON or SSE frames. */
async function rpcResult(resp: Response): Promise<any> {
  const text = await resp.text();
  const ct = resp.headers.get("content-type") ?? "";
  if (ct.includes("text/event-stream")) {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return line ? JSON.parse(line.slice(5).trim()) : null;
  }
  return JSON.parse(text);
}

// The transport is stateless — no session id; each request stands alone, but
// real clients still open with the initialize handshake, so the test does too.
async function initialize(): Promise<void> {
  const resp = await app.request("/mcp", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1.0" } },
    }),
  });
  const init = await rpcResult(resp);
  expect(init.result.serverInfo.name).toBe("todo-domain");
}

async function call(id: number, method: string, params: unknown): Promise<any> {
  const resp = await app.request("/mcp", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return rpcResult(resp);
}

const toolText = (result: any) => JSON.parse(result.result.content[0].text);

describe("todo agent MCP tools", () => {
  it("lists four tools and drives the todo API through each as the caller", async () => {
    await initialize();

    const tools = await call(2, "tools/list", {});
    const names = tools.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(["add_todo", "complete_todo", "delete_todo", "list_todos"]);

    // The mock 401s without the forwarded bearer, so a successful add proves
    // the agent passed the caller's token through.
    const added = toolText(await call(3, "tools/call", { name: "add_todo", arguments: { title: "buy milk" } }));
    expect(added.title).toBe("buy milk");
    expect(added.completed).toBe(false);

    const listed = toolText(await call(4, "tools/call", { name: "list_todos", arguments: {} }));
    expect(listed.map((t: { id: string }) => t.id)).toContain(added.id);

    const completed = toolText(
      await call(5, "tools/call", { name: "complete_todo", arguments: { id: added.id } }),
    );
    expect(completed.completed).toBe(true);
    expect(completed.completed_at).toBeTruthy();

    const remaining = toolText(
      await call(6, "tools/call", { name: "list_todos", arguments: { completed: false } }),
    );
    expect(remaining.map((t: { id: string }) => t.id)).not.toContain(added.id);

    const deleted = toolText(
      await call(7, "tools/call", { name: "delete_todo", arguments: { id: added.id } }),
    );
    expect(deleted).toEqual({ deleted: true, id: added.id });

    const missing = toolText(
      await call(8, "tools/call", { name: "complete_todo", arguments: { id: added.id } }),
    );
    expect(missing).toEqual({ detail: "not found" });
  });
});
