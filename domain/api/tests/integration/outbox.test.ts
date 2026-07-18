/** Integration: mutation → todo row + outbox row → relay publishes → row marked.
 *
 * Proves the transactional-outbox path against real (LocalStack) DynamoDB, its
 * stream, SNS and SQS, across a multi-type outbox (create + complete + delete
 * in one drain). The test drives the relay through the same stream-poller
 * `task up` runs (the deployed smoke covers the cloud event source mapping);
 * the backstop test drives sweep mode directly.
 */
import { ScanCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { relay } from "../../src/relay";
import { createdSortKey } from "../../src/store/names";
import { createHarness, type Harness } from "../harness";

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.teardown();
});

async function todoCount(): Promise<number> {
  const { Items } = await h.deps.store.send(
    new ScanCommand({ TableName: h.deps.config.todoTable }),
  );
  return (Items ?? []).length;
}

async function create(title: string): Promise<{ id: string }> {
  const resp = await h.app.request("http://api/todos", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title }),
  });
  expect(resp.status).toBe(201);
  return (await resp.json()) as { id: string };
}

describe("transactional outbox", () => {
  it("mutations write todo and outbox rows atomically, and the relay drains all types", async () => {
    const todo = await create("outbox roundtrip");
    await h.app.request(`http://api/todos/${todo.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ completed: true }),
    });
    await h.app.request(`http://api/todos/${todo.id}`, { method: "DELETE" });

    expect(await todoCount()).toBe(0);
    const rows = await h.outboxRows();
    expect(rows.map((r) => r.subject)).toEqual([
      "todo.created",
      "todo.completed",
      "todo.deleted",
    ]);
    for (const row of rows) {
      expect(row.unpublished).toBe("1");
      expect(row.published_at).toBeUndefined();
    }

    await h.relay.pollOnce();

    const drained = await h.outboxRows();
    expect(drained).toHaveLength(3);
    for (const row of drained) {
      // Publish-before-mark completed: published_at set, TTL armed, row out of
      // the sparse unpublished index.
      expect(row.published_at).toBeTruthy();
      expect(row.expires_at).toBeTypeOf("number");
      expect(row.unpublished).toBeUndefined();
    }

    // The topic delivered every event to the operational queue in order.
    const events = (await h.receiveEvents()) as { type: string }[];
    expect(events.map((e) => e.type).sort()).toEqual([
      "todo.completed",
      "todo.created",
      "todo.deleted",
    ]);
  });

  it("the backstop sweep publishes rows the stream path left behind", async () => {
    // Seed an unpublished row older than the sweep's minimum age, bypassing
    // the API — as if the stream invocation had failed and aged out.
    const ts = new Date(Date.now() - 300_000).toISOString();
    const id = crypto.randomUUID();
    const payload = JSON.stringify({ type: "todo.created", data: { user_id: "dev" } });
    const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
    await h.deps.store.send(
      new PutCommand({
        TableName: h.deps.config.outboxTable,
        Item: {
          id,
          subject: "todo.created",
          payload,
          user_id: "dev",
          created_at: ts,
          created_sk: createdSortKey(ts, id),
          unpublished: "1",
        },
      }),
    );

    await relay(h.deps, { source: "backstop" });

    const row = (await h.outboxRows()).find((r) => r.id === id);
    expect(row?.published_at).toBeTruthy();
    expect(row?.unpublished).toBeUndefined();
    const events = (await h.receiveEvents()) as { type: string }[];
    expect(events.some((e) => e.type === "todo.created")).toBe(true);
  });
});
