/** Outbox relay: drain unpublished outbox rows to the events topic.
 *
 * The outbox table's DynamoDB Stream is the poke: every insert invokes this
 * handler with the new rows, which it publishes to SNS and then marks —
 * publish-before-mark, so a crash in between redelivers (at-least-once),
 * never drops. The stream's event source mapping serialises per shard, the
 * relay's alarm-backstop analogue is an EventBridge Scheduler rule invoking
 * the same handler in sweep mode over the sparse unpublished index (stream
 * retention is 24h — "published failed, retries exhausted" rows must not be
 * invisible forever). Pruning is the table's native TTL: marking a row sets
 * expires_at = published + OUTBOX_RETENTION_SECONDS, so published rows are a
 * bounded delivery log while unpublished rows never expire.
 *
 * There is no push fan-out to SSE clients here — the feed's poll loop reads
 * the same outbox rows this handler drains (see src/stream.ts).
 */
import { PublishBatchCommand } from "@aws-sdk/client-sns";
import { QueryCommand, UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { unmarshall } from "@aws-sdk/util-dynamodb";
import type { DynamoDBStreamEvent } from "aws-lambda";
import { createDeps } from "./deps";
import type { Deps } from "./env";
import { OUTBOX_UNPUBLISHED_INDEX, createdSortKey } from "./store/names";

const SWEEP_BATCH = 50;
/** Sweep only rows the stream path has had a fair chance at. */
const SWEEP_MIN_AGE_MS = 120_000;
const SNS_BATCH = 10;

export type RelayInput = DynamoDBStreamEvent | { source: "backstop" };

interface OutboxRow {
  id: string;
  payload: string;
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Publish a batch to the topic, then mark the rows published. Marking also
 * starts the TTL clock and drops the row from the sparse unpublished index. */
async function publishAndMark(deps: Deps, rows: OutboxRow[]): Promise<void> {
  for (const batch of chunk(rows, SNS_BATCH)) {
    await deps.events.send(
      new PublishBatchCommand({
        TopicArn: deps.config.eventsTopicArn,
        PublishBatchRequestEntries: batch.map((row, i) => ({
          Id: `e${i}`,
          Message: row.payload,
        })),
      }),
    );
    const publishedAt = new Date();
    await Promise.all(
      batch.map((row) =>
        deps.store
          .send(
            new UpdateCommand({
              TableName: deps.config.outboxTable,
              Key: { id: row.id },
              UpdateExpression: "SET published_at = :ts, expires_at = :exp REMOVE unpublished",
              ConditionExpression: "attribute_exists(id)",
              ExpressionAttributeValues: {
                ":ts": publishedAt.toISOString(),
                ":exp": Math.floor(publishedAt.getTime() / 1000) + deps.config.outboxRetentionSeconds,
              },
            }),
          )
          .catch((err: Error) => {
            // A pruned row (TTL raced the mark) is already delivered — ignore.
            if (err.name !== "ConditionalCheckFailedException") throw err;
          }),
      ),
    );
  }
}

/** Sweep mode: drain whatever the stream path left behind. */
async function sweep(deps: Deps): Promise<number> {
  let drained = 0;
  const cutoff = createdSortKey(new Date(Date.now() - SWEEP_MIN_AGE_MS).toISOString(), "");
  for (;;) {
    const page = await deps.store.send(
      new QueryCommand({
        TableName: deps.config.outboxTable,
        IndexName: OUTBOX_UNPUBLISHED_INDEX,
        KeyConditionExpression: "unpublished = :u AND created_sk < :cutoff",
        ExpressionAttributeValues: { ":u": "1", ":cutoff": cutoff },
        Limit: SWEEP_BATCH,
      }),
    );
    const rows = (page.Items ?? []) as OutboxRow[];
    if (rows.length === 0) return drained;
    await publishAndMark(deps, rows);
    drained += rows.length;
  }
}

export async function relay(
  deps: Deps,
  event: RelayInput,
): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  if ("source" in event && event.source === "backstop") {
    await sweep(deps);
    return { batchItemFailures: [] };
  }

  const records = (event as DynamoDBStreamEvent).Records.filter(
    (r) => r.eventName === "INSERT" && r.dynamodb?.NewImage !== undefined,
  );
  const failures: { itemIdentifier: string }[] = [];
  // Chunked so one failed publish only redelivers its own slice of the batch.
  for (const slice of chunk(records, SNS_BATCH)) {
    const rows = slice.map(
      // aws-lambda's stream AttributeValue and the SDK's are structurally the
      // same shape but nominally different types.
      (r) => unmarshall(r.dynamodb!.NewImage as Parameters<typeof unmarshall>[0]) as unknown as OutboxRow,
    );
    try {
      await publishAndMark(deps, rows);
    } catch {
      failures.push(
        ...slice
          .map((r) => r.dynamodb?.SequenceNumber)
          .filter((s): s is string => s !== undefined)
          .map((s) => ({ itemIdentifier: s })),
      );
    }
  }
  return { batchItemFailures: failures };
}

let defaultDeps: Deps | undefined;

export async function handler(event: RelayInput) {
  defaultDeps ??= createDeps();
  return relay(defaultDeps, event);
}
