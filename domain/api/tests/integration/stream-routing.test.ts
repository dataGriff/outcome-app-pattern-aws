/** Per-user SSE routing: a user's feed queries the outbox by their own
 * partition key — isolation by key condition, no cross-user filter to get
 * wrong. Two users' streams are opened, a mixed-user outbox is seeded, and
 * each stream must carry exactly its owner's frames.
 */
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTodoEvent, type TodoEvent } from "../../src/event";
import { streamEvents } from "../../src/stream";
import { createdSortKey } from "../../src/store/names";
import { createHarness, type Harness } from "../harness";

interface Frame {
  type: string;
  data: { todo_id: string; user_id: string };
}

let h: Harness;
beforeAll(async () => {
  h = await createHarness();
});
afterAll(async () => {
  await h.teardown();
});

function openStream(user: string): ReadableStreamDefaultReader<Uint8Array> {
  const resp = streamEvents(h.deps, user);
  expect(resp.headers.get("content-type")).toBe("text/event-stream");
  return resp.body!.getReader();
}

/** Read SSE data frames until `n` arrive or the timeout elapses (returning
 * whatever arrived — the caller asserts, so a routing bug fails loudly). */
async function readFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  n: number,
  timeoutMs = 3_000,
): Promise<Frame[]> {
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (frames.length < n && Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), deadline - Date.now())),
    ]);
    if (chunk === null || chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let idx = buffer.indexOf("\n\n");
    while (idx !== -1) {
      const raw = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      if (raw.startsWith("data: ")) frames.push(JSON.parse(raw.slice(6)) as Frame);
      idx = buffer.indexOf("\n\n");
    }
  }
  return frames;
}

async function seedOutbox(event: TodoEvent): Promise<void> {
  const id = crypto.randomUUID();
  await h.deps.store.send(
    new PutCommand({
      TableName: h.deps.config.outboxTable,
      Item: {
        id,
        subject: event.type,
        payload: JSON.stringify(event),
        user_id: event.data.user_id,
        created_at: event.time,
        created_sk: createdSortKey(new Date().toISOString(), id),
        unpublished: "1",
      },
    }),
  );
}

describe("per-user stream routing", () => {
  it("each user's stream carries only their own events", async () => {
    const aliceReader = openStream("alice");
    const bobReader = openStream("bob");

    const ts = new Date().toISOString();
    const origin = { channel: "api", is_test: false } as const;
    const aliceCreated = buildTodoEvent("todo.created", {
      todo_id: crypto.randomUUID(),
      user_id: "alice",
      title: "alice's todo",
      completed: false,
      timestamp: ts,
      ...origin,
    });
    const aliceCompleted = buildTodoEvent("todo.completed", {
      todo_id: aliceCreated.data.todo_id,
      user_id: "alice",
      title: "alice's todo",
      completed: true,
      timestamp: ts,
      ...origin,
    });
    const bobCreated = buildTodoEvent("todo.created", {
      todo_id: crypto.randomUUID(),
      user_id: "bob",
      title: "bob's todo",
      completed: false,
      timestamp: ts,
      ...origin,
    });
    await seedOutbox(aliceCreated);
    await seedOutbox(bobCreated);
    await seedOutbox(aliceCompleted);

    const aliceFrames = await readFrames(aliceReader, 2);
    expect(aliceFrames.map((f) => f.type)).toEqual(["todo.created", "todo.completed"]);
    for (const f of aliceFrames) expect(f.data.user_id).toBe("alice");

    const bobFrames = await readFrames(bobReader, 1);
    expect(bobFrames).toHaveLength(1);
    expect(bobFrames[0].data.user_id).toBe("bob");
    expect(bobFrames[0].data.todo_id).toBe(bobCreated.data.todo_id);

    // Nothing else should arrive on bob's stream — a short extra read must
    // come back empty, or alice's events leaked.
    expect(await readFrames(bobReader, 1, 500)).toHaveLength(0);

    await aliceReader.cancel();
    await bobReader.cancel();
  });
});
