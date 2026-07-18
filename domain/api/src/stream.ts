/** SSE bridge: a poll loop over the outbox's by_user index fans a user's todo
 * events out to their SSE clients.
 *
 * The topic is not browser-native, so this bridge is what lets web, mobile and
 * agent experiences all consume the same live event feed over plain HTTP. On
 * Lambda there is no addressable per-user object for the relay to push to, so
 * the handler polls instead: outbox rows carry user_id as a top-level
 * attribute, the caller's verified sub is the partition key of the query, and
 * a user's feed can only ever carry their own todos — isolation by key
 * condition. Rows outlive the feed's window (TTL starts only once published),
 * and polling fires on insert, so live delivery is at least as fast as the
 * relay's own drain.
 *
 * A single response streams for ~13.5 minutes (inside the Function URL's
 * 15-minute ceiling), then closes; clients reconnect.
 */
import { QueryCommand } from "@aws-sdk/lib-dynamodb";
import type { Deps } from "./env";
import { OUTBOX_BY_USER_INDEX, createdSortKey } from "./store/names";

const HEARTBEAT_MS = 30_000;
const encoder = new TextEncoder();

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

export function streamEvents(deps: Deps, userId: string, signal?: AbortSignal): Response {
  const { streamPollMs, streamDeadlineMs } = deps.config;
  const deadline = Date.now() + streamDeadlineMs;
  // Feed starts at connection open — the sort key is time-ordered, so the
  // cursor is simply "now".
  let cursor = createdSortKey(new Date().toISOString(), "");
  let cancelled = false;

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (text: string): boolean => {
        try {
          controller.enqueue(encoder.encode(text));
          return true;
        } catch {
          return false;
        }
      };
      send(": connected\n\n");
      let lastBeat = Date.now();
      while (!cancelled && !signal?.aborted && Date.now() < deadline) {
        const page = await deps.store.send(
          new QueryCommand({
            TableName: deps.config.outboxTable,
            IndexName: OUTBOX_BY_USER_INDEX,
            KeyConditionExpression: "user_id = :u AND created_sk > :cursor",
            ExpressionAttributeValues: { ":u": userId, ":cursor": cursor },
          }),
        );
        for (const item of page.Items ?? []) {
          const event = JSON.parse(item.payload as string) as { type: string; data: unknown };
          if (!send(`data: ${JSON.stringify({ type: event.type, data: event.data })}\n\n`)) {
            cancelled = true;
            break;
          }
          cursor = item.created_sk as string;
        }
        if (Date.now() - lastBeat >= HEARTBEAT_MS) {
          if (!send(": ping\n\n")) break;
          lastBeat = Date.now();
        }
        await sleep(streamPollMs, signal);
      }
      try {
        controller.close();
      } catch {
        // already closed by the client
      }
    },
    cancel() {
      cancelled = true;
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Access-Control-Allow-Origin": "*",
    },
  });
}
