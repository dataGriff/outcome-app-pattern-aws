/** Per-suite test harness: real LocalStack resources under unique names, the
 * app and relay invoked in-process — the same code paths `task up` wires, so
 * dev and test can't diverge. */
import { DeleteTableCommand, DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DeleteTopicCommand, SNSClient } from "@aws-sdk/client-sns";
import { DeleteQueueCommand, PurgeQueueCommand, ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { QueryCommand, ScanCommand } from "@aws-sdk/lib-dynamodb";
import type { Hono } from "hono";
import { createApp } from "../src/app";
import { createDeps } from "../src/deps";
import type { Deps } from "../src/env";
import { ensureResources } from "../../../local/resources";
import { createRelayRunner, type RelayRunner } from "../../../local/relay-runner";

export interface Harness {
  deps: Deps;
  app: Hono<never>;
  relay: RelayRunner;
  operationalQueueUrl: string;
  /** All outbox rows, oldest first. */
  outboxRows(): Promise<Record<string, unknown>[]>;
  /** Drain currently visible messages from the operational queue. */
  receiveEvents(): Promise<unknown[]>;
  teardown(): Promise<void>;
}

export async function createHarness(overrides?: Partial<Deps["config"]>): Promise<Harness> {
  const suffix = crypto.randomUUID().slice(0, 8);
  const names = {
    todoTable: `todo-${suffix}`,
    outboxTable: `todo-outbox-${suffix}`,
    rateLimitTable: `todo-rate-limits-${suffix}`,
    eventsTopic: `todo-events-${suffix}`,
    operationalQueue: `todo-events-operational-${suffix}`,
    bucket: `todo-data-${suffix}`,
  };
  const { eventsTopicArn, operationalQueueUrl } = await ensureResources(names);

  const deps = createDeps({
    todoTable: names.todoTable,
    outboxTable: names.outboxTable,
    rateLimitTable: names.rateLimitTable,
    eventsTopicArn,
    outboxRetentionSeconds: 3600,
    streamPollMs: 100,
    streamDeadlineMs: 60_000,
    rateLimit: "off",
    ...overrides,
  });

  const app = createApp(deps) as unknown as Hono<never>;
  const relay = await createRelayRunner(deps);
  const sqs = new SQSClient({ useQueueUrlAsEndpoint: false });

  return {
    deps,
    app,
    relay,
    operationalQueueUrl,
    async outboxRows() {
      const { Items } = await deps.store.send(
        new ScanCommand({ TableName: names.outboxTable }),
      );
      return ((Items ?? []) as Record<string, unknown>[]).sort((a, b) =>
        String(a.created_sk).localeCompare(String(b.created_sk)),
      );
    },
    async receiveEvents() {
      const events: unknown[] = [];
      for (;;) {
        const { Messages } = await sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: operationalQueueUrl,
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 1,
          }),
        );
        if (!Messages || Messages.length === 0) return events;
        for (const m of Messages) events.push(JSON.parse(m.Body!));
      }
    },
    async teardown() {
      const ddb = new DynamoDBClient({});
      const sns = new SNSClient({});
      await Promise.allSettled([
        ddb.send(new DeleteTableCommand({ TableName: names.todoTable })),
        ddb.send(new DeleteTableCommand({ TableName: names.outboxTable })),
        ddb.send(new DeleteTableCommand({ TableName: names.rateLimitTable })),
        sns.send(new DeleteTopicCommand({ TopicArn: eventsTopicArn })),
        sqs.send(new DeleteQueueCommand({ QueueUrl: operationalQueueUrl })),
      ]);
    },
  };
}

export { QueryCommand, PurgeQueueCommand };
