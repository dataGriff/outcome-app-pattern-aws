import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config } from "./env";

type ToolContent = { content: { type: "text"; text: string }[]; isError?: boolean };

/** Per-request session context, captured at the transport boundary and
 * forwarded on every domain call: the caller's bearer (so the todos the tools
 * touch are the caller's own) and their X-Test declaration (so test traffic
 * through the agent stays marked in the data products). */
export interface Session {
  token?: string;
  isTest?: boolean;
}

/** The agent channel: the one todo API exposed as MCP tools, so an LLM client
 * drives the same domain the web and mobile channels do — as the same user.
 * Four tools over the identical endpoints, forwarding the caller's bearer on
 * every call. */
export function createServer(config: Config, session: Session): McpServer {
  const server = new McpServer({ name: "todo-domain", version: "1.0.0" });
  const base = config.domainApiUrl;

  const headers = (): Record<string, string> => ({
    "content-type": "application/json",
    "x-channel": "agent",
    ...(session.token ? { authorization: `Bearer ${session.token}` } : {}),
    ...(session.isTest ? { "x-test": "true" } : {}),
  });

  const rateLimited = (r: Response): ToolContent | null => {
    if (r.status !== 429) return null;
    const retry = r.headers.get("Retry-After") ?? "60";
    return {
      content: [{ type: "text", text: `Rate limited: too many todo writes. Retry after ${retry} seconds.` }],
      isError: true,
    };
  };

  server.tool(
    "add_todo",
    "Add a todo for the calling user (POST /todos).",
    { title: z.string().min(1).max(256) },
    async ({ title }) => {
      const r = await fetch(`${base}/todos`, {
        method: "POST",
        headers: headers(),
        body: JSON.stringify({ title }),
      });
      return rateLimited(r) ?? { content: [{ type: "text", text: await r.text() }] };
    },
  );

  server.tool(
    "list_todos",
    "List the calling user's todos, most recent first (GET /todos). Optionally filter by completion state and cap the count.",
    { completed: z.boolean().optional(), limit: z.number().optional() },
    async ({ completed, limit }) => {
      const params = new URLSearchParams();
      if (completed !== undefined) params.set("completed", String(completed));
      if (limit !== undefined) params.set("limit", String(limit));
      const qs = params.size > 0 ? `?${params}` : "";
      const r = await fetch(`${base}/todos${qs}`, { headers: headers() });
      return { content: [{ type: "text", text: await r.text() }] };
    },
  );

  server.tool(
    "complete_todo",
    "Mark one of the calling user's todos as completed (PATCH /todos/{id}).",
    { id: z.string() },
    async ({ id }) => {
      const r = await fetch(`${base}/todos/${id}`, {
        method: "PATCH",
        headers: headers(),
        body: JSON.stringify({ completed: true }),
      });
      return rateLimited(r) ?? { content: [{ type: "text", text: await r.text() }] };
    },
  );

  server.tool(
    "delete_todo",
    "Delete one of the calling user's todos (DELETE /todos/{id}).",
    { id: z.string() },
    async ({ id }) => {
      const r = await fetch(`${base}/todos/${id}`, {
        method: "DELETE",
        headers: headers(),
      });
      const limited = rateLimited(r);
      if (limited) return limited;
      if (r.status === 204) {
        return { content: [{ type: "text", text: JSON.stringify({ deleted: true, id }) }] };
      }
      return { content: [{ type: "text", text: await r.text() }] };
    },
  );

  return server;
}
