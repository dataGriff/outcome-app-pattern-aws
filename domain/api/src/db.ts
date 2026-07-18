/** Operational store (DynamoDB) for the todo domain.
 *
 * The API's durable state and its transactional outbox live here. Writing the
 * todo mutation and the outbox row in one TransactWriteItems is what lets the
 * relay ship events without a dual-write to the topic inside the request.
 *
 * Every function takes the owning user (the Cognito `sub` claim) and keys its
 * reads and writes on it — the todo table's partition key IS the user, so this
 * module is the one seam where identity becomes row ownership, which is what
 * the user-isolation test locks down. Another user's todo id is a natural key
 * miss, indistinguishable from a missing one.
 */
import {
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
  type TransactWriteCommandInput,
} from "@aws-sdk/lib-dynamodb";
import type { components } from "../types/api";
import type { Deps } from "./env";
import { buildTodoEvent, type Origin, type TodoEventType } from "./event";
import { TODOS_BY_CREATED_INDEX, createdSortKey } from "./store/names";

export type Todo = components["schemas"]["Todo"];

interface TodoRow {
  user_id: string;
  id: string;
  title: string;
  completed: boolean;
  created_at: string;
  created_sk: string;
  completed_at: string | null;
}

function toTodo(row: TodoRow): Todo {
  return {
    id: row.id,
    title: row.title,
    completed: row.completed,
    created_at: row.created_at,
    completed_at: row.completed_at ?? null,
  };
}

type TransactItem = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

/** The outbox half of every mutation's transaction. The full CloudEvent is the
 * payload (byte-identical to what the relay publishes); user_id and created_sk
 * are lifted to top-level attributes for the SSE feed's by_user index, and
 * `unpublished` keeps the row in the backstop's sparse index until the relay
 * marks it. */
function outboxPut(deps: Deps, type: TodoEventType, row: TodoRow, ts: string, origin: Origin): TransactItem {
  const event = buildTodoEvent(type, {
    todo_id: row.id,
    user_id: row.user_id,
    title: row.title,
    completed: row.completed,
    timestamp: ts,
    channel: origin.channel,
    is_test: origin.is_test,
  });
  const id = crypto.randomUUID();
  return {
    Put: {
      TableName: deps.config.outboxTable,
      Item: {
        id,
        subject: event.type,
        payload: JSON.stringify(event),
        user_id: row.user_id,
        created_at: ts,
        created_sk: createdSortKey(ts, id),
        unpublished: "1",
      },
    },
  };
}

/** Insert the todo and its todo.created outbox event in one atomic transaction.
 *
 * Transaction items cannot read each other's results, so the app clock
 * supplies the single timestamp that the operational row, the outbox row and
 * the event all share (the same reasoning as the D1 batch). */
export async function createTodo(
  deps: Deps,
  userId: string,
  title: string,
  origin: Origin,
): Promise<Todo> {
  const ts = new Date().toISOString();
  const id = crypto.randomUUID();
  const row: TodoRow = {
    user_id: userId,
    id,
    title,
    completed: false,
    created_at: ts,
    created_sk: createdSortKey(ts, id),
    completed_at: null,
  };
  await deps.store.send(
    new TransactWriteCommand({
      TransactItems: [
        { Put: { TableName: deps.config.todoTable, Item: row } },
        outboxPut(deps, "todo.created", row, ts, origin),
      ],
    }),
  );
  return toTodo(row);
}

export async function listTodos(
  deps: Deps,
  userId: string,
  opts: { completed?: boolean; limit: number },
): Promise<Todo[]> {
  const todos: Todo[] = [];
  let cursor: Record<string, unknown> | undefined;
  // DynamoDB applies Limit before FilterExpression, so a filtered list pages
  // until it has `limit` matches or the user's partition is exhausted.
  do {
    const page = await deps.store.send(
      new QueryCommand({
        TableName: deps.config.todoTable,
        IndexName: TODOS_BY_CREATED_INDEX,
        KeyConditionExpression: "user_id = :u",
        ExpressionAttributeValues: {
          ":u": userId,
          ...(opts.completed === undefined ? {} : { ":c": opts.completed }),
        },
        ...(opts.completed === undefined ? {} : { FilterExpression: "completed = :c" }),
        ScanIndexForward: false,
        ConsistentRead: true,
        Limit: opts.limit,
        ExclusiveStartKey: cursor,
      }),
    );
    for (const item of page.Items ?? []) {
      todos.push(toTodo(item as TodoRow));
      if (todos.length === opts.limit) return todos;
    }
    cursor = page.LastEvaluatedKey;
  } while (cursor !== undefined);
  return todos;
}

async function getRow(deps: Deps, userId: string, id: string): Promise<TodoRow | null> {
  const { Item } = await deps.store.send(
    new GetCommand({
      TableName: deps.config.todoTable,
      Key: { user_id: userId, id },
      ConsistentRead: true,
    }),
  );
  return (Item as TodoRow | undefined) ?? null;
}

export async function getTodo(deps: Deps, userId: string, id: string): Promise<Todo | null> {
  const row = await getRow(deps, userId, id);
  return row ? toTodo(row) : null;
}

/** Apply a partial update and enqueue the matching event: transitioning to
 * completed emits todo.completed; anything else (rename, un-complete) emits
 * todo.updated. Returns null when the todo doesn't exist for this user. */
export async function updateTodo(
  deps: Deps,
  userId: string,
  id: string,
  patch: { title?: string; completed?: boolean },
  origin: Origin,
): Promise<Todo | null> {
  const existing = await getRow(deps, userId, id);
  if (!existing) return null;

  const ts = new Date().toISOString();
  const wasCompleted = existing.completed;
  const nowCompleted = patch.completed ?? wasCompleted;
  const row: TodoRow = {
    ...existing,
    title: patch.title ?? existing.title,
    completed: nowCompleted,
    completed_at: nowCompleted ? (wasCompleted ? existing.completed_at : ts) : null,
  };
  const type: TodoEventType = !wasCompleted && nowCompleted ? "todo.completed" : "todo.updated";
  try {
    await deps.store.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Put: {
              TableName: deps.config.todoTable,
              Item: row,
              // Deleted between our read and this write — update must not
              // resurrect it.
              ConditionExpression: "attribute_exists(id)",
            },
          },
          outboxPut(deps, type, row, ts, origin),
        ],
      }),
    );
  } catch (err) {
    if ((err as Error).name === "TransactionCanceledException") return null;
    throw err;
  }
  return toTodo(row);
}

/** Delete and enqueue todo.deleted (snapshot of the pre-delete state).
 * Returns false when the todo doesn't exist for this user. */
export async function deleteTodo(
  deps: Deps,
  userId: string,
  id: string,
  origin: Origin,
): Promise<boolean> {
  const existing = await getRow(deps, userId, id);
  if (!existing) return false;

  const ts = new Date().toISOString();
  try {
    await deps.store.send(
      new TransactWriteCommand({
        TransactItems: [
          {
            Delete: {
              TableName: deps.config.todoTable,
              Key: { user_id: userId, id },
              ConditionExpression: "attribute_exists(id)",
            },
          },
          outboxPut(deps, "todo.deleted", existing, ts, origin),
        ],
      }),
    );
  } catch (err) {
    if ((err as Error).name === "TransactionCanceledException") return false;
    throw err;
  }
  return true;
}
