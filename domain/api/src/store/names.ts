/** The operational store's shape — the AWS analogue of the D1 migration.
 *
 * The domain owns its store schema; provisioning lives elsewhere (the CDK
 * DomainStack in platform/infra and local/resources.ts both import these
 * specs), so the table/index/attribute names can never drift between cloud,
 * local dev and the test suite.
 */
import type { CreateTableCommandInput } from "@aws-sdk/client-dynamodb";

export const TODO_TABLE = "todo";
export const OUTBOX_TABLE = "todo-outbox";
export const RATE_LIMIT_TABLE = "todo-rate-limits";

/** LSI ordering todos per user by creation time (the D1 (user_id, created_at
 * DESC) index). An LSI, not a GSI: it shares the table's capacity and supports
 * the strongly consistent read that keeps create-then-list read-your-writes. */
export const TODOS_BY_CREATED_INDEX = "by_created";

/** GSI feeding the per-user SSE poll loop — outbox rows keyed by owner. */
export const OUTBOX_BY_USER_INDEX = "by_user";

/** Sparse GSI over rows not yet published (the D1 partial index
 * outbox_unpublished_idx) — the backstop sweep's work list. `unpublished` is
 * removed when the relay marks a row, which removes it from this index. */
export const OUTBOX_UNPUBLISHED_INDEX = "unpublished";

let seq = 0;

/** Same-millisecond writes need a stable tie-break (the D1 ORDER BY used
 * rowid): a per-process monotonic counter keeps one writer's inserts in
 * insertion order, and the id suffix keeps the key unique across writers. */
export function createdSortKey(createdAt: string, id: string): string {
  seq = (seq + 1) % 36 ** 4;
  return `${createdAt}#${seq.toString(36).padStart(4, "0")}#${id}`;
}

export function todoTableSpec(tableName: string): CreateTableCommandInput {
  return {
    TableName: tableName,
    BillingMode: "PROVISIONED",
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
    AttributeDefinitions: [
      { AttributeName: "user_id", AttributeType: "S" },
      { AttributeName: "id", AttributeType: "S" },
      { AttributeName: "created_sk", AttributeType: "S" },
    ],
    KeySchema: [
      { AttributeName: "user_id", KeyType: "HASH" },
      { AttributeName: "id", KeyType: "RANGE" },
    ],
    LocalSecondaryIndexes: [
      {
        IndexName: TODOS_BY_CREATED_INDEX,
        KeySchema: [
          { AttributeName: "user_id", KeyType: "HASH" },
          { AttributeName: "created_sk", KeyType: "RANGE" },
        ],
        Projection: { ProjectionType: "ALL" },
      },
    ],
  };
}

export function outboxTableSpec(tableName: string): CreateTableCommandInput {
  return {
    TableName: tableName,
    BillingMode: "PROVISIONED",
    ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 },
    AttributeDefinitions: [
      { AttributeName: "id", AttributeType: "S" },
      { AttributeName: "user_id", AttributeType: "S" },
      { AttributeName: "created_sk", AttributeType: "S" },
      { AttributeName: "unpublished", AttributeType: "S" },
    ],
    KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
    GlobalSecondaryIndexes: [
      {
        IndexName: OUTBOX_BY_USER_INDEX,
        KeySchema: [
          { AttributeName: "user_id", KeyType: "HASH" },
          { AttributeName: "created_sk", KeyType: "RANGE" },
        ],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 3, WriteCapacityUnits: 3 },
      },
      {
        IndexName: OUTBOX_UNPUBLISHED_INDEX,
        KeySchema: [
          { AttributeName: "unpublished", KeyType: "HASH" },
          { AttributeName: "created_sk", KeyType: "RANGE" },
        ],
        Projection: { ProjectionType: "ALL" },
        ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
      },
    ],
    StreamSpecification: { StreamEnabled: true, StreamViewType: "NEW_IMAGE" },
  };
}

export function rateLimitTableSpec(tableName: string): CreateTableCommandInput {
  return {
    TableName: tableName,
    BillingMode: "PROVISIONED",
    ProvisionedThroughput: { ReadCapacityUnits: 2, WriteCapacityUnits: 2 },
    AttributeDefinitions: [{ AttributeName: "key", AttributeType: "S" }],
    KeySchema: [{ AttributeName: "key", KeyType: "HASH" }],
  };
}
