/** Stands in for the outbox table's Lambda event source mapping: polls the
 * table's DynamoDB Stream and invokes the relay handler in-process with the
 * same event shape the cloud mapping would deliver. `task up` runs it as a
 * loop; the integration tests drive `pollOnce()` directly — one code path for
 * dev and test. */
import { DescribeTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DescribeStreamCommand,
  DynamoDBStreamsClient,
  GetRecordsCommand,
  GetShardIteratorCommand,
  type ShardIteratorType,
} from "@aws-sdk/client-dynamodb-streams";
import { pathToFileURL } from "node:url";
import type { DynamoDBStreamEvent } from "aws-lambda";
import { createDeps } from "../domain/api/src/deps";
import type { Deps } from "../domain/api/src/env";
import { relay } from "../domain/api/src/relay";

export interface RelayRunner {
  /** Read whatever the stream has and relay it. Returns records processed. */
  pollOnce(): Promise<number>;
}

export async function createRelayRunner(
  deps: Deps,
  // Tests read from the stream's start (their table is fresh); the dev loop
  // starts at LATEST so a restart doesn't replay already-relayed rows.
  iteratorType: ShardIteratorType = "TRIM_HORIZON",
): Promise<RelayRunner> {
  const ddb = new DynamoDBClient({});
  const streams = new DynamoDBStreamsClient({});

  const table = await ddb.send(new DescribeTableCommand({ TableName: deps.config.outboxTable }));
  const streamArn = table.Table?.LatestStreamArn;
  if (!streamArn) throw new Error(`no stream on table ${deps.config.outboxTable}`);

  const iterators = new Map<string, string>();

  /** A just-created stream takes a moment to go ACTIVE (LocalStack surfaces
   * this as ResourceInUseException / InternalError) — retry briefly. */
  async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 30; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    throw lastErr;
  }

  async function refreshShards(): Promise<void> {
    const description = await withRetry(() =>
      streams.send(new DescribeStreamCommand({ StreamArn: streamArn })),
    );
    for (const shard of description.StreamDescription?.Shards ?? []) {
      if (!shard.ShardId || iterators.has(shard.ShardId)) continue;
      const it = await withRetry(() =>
        streams.send(
          new GetShardIteratorCommand({
            StreamArn: streamArn,
            ShardId: shard.ShardId,
            ShardIteratorType: iteratorType,
          }),
        ),
      );
      if (it.ShardIterator) iterators.set(shard.ShardId, it.ShardIterator);
    }
  }

  await refreshShards();

  return {
    async pollOnce(): Promise<number> {
      await refreshShards();
      let processed = 0;
      for (const [shardId, iterator] of iterators) {
        const result = await streams.send(new GetRecordsCommand({ ShardIterator: iterator }));
        if (result.NextShardIterator) {
          iterators.set(shardId, result.NextShardIterator);
        } else {
          iterators.delete(shardId);
        }
        const records = result.Records ?? [];
        if (records.length === 0) continue;
        // The stream record is shape-compatible with the Lambda event's
        // Records — this is exactly what the cloud event source mapping sends.
        const event = { Records: records } as unknown as DynamoDBStreamEvent;
        await relay(deps, event);
        processed += records.length;
      }
      return processed;
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const deps = createDeps();
  const runner = await createRelayRunner(deps, "LATEST");
  console.log(`relay-runner polling stream of ${deps.config.outboxTable}`);
  for (;;) {
    await runner.pollOnce();
    await new Promise((r) => setTimeout(r, 1000));
  }
}
