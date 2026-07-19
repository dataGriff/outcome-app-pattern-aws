/** Housekeeping and read paths for the S3 data products.
 *
 * The todo-performance transform itself lives in the dbt project
 * (../transform) — the summariser role runs `dbt build` in its own container
 * Lambda, full recompute per run. What remains here is the storage-tier
 * housekeeping dbt can't do (compacting a closed day's many small JSONL
 * fragments into one file) and the read helpers the products surface uses.
 */
import { OPERATIONAL_PREFIX, partitionPrefix } from "./consumer";
import type { Env } from "./env";

export const PERFORMANCE_PREFIX = "todo-performance/";
const COMPACTED_NAME = "part-0000.jsonl";
const DEFAULT_OPEN_DAYS = 2;

interface OperationalRow {
  event_type: string;
  todo_id: string;
  user_id: string;
  timestamp: string;
  channel: string;
  is_test: boolean;
}

export interface PerformanceRow {
  date: string;
  event_type: string;
  channel: string;
  is_test: boolean;
  count: number;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** The dt= partition dates present in the raw product, sorted ascending. */
export async function listPartitionDates(env: Env): Promise<string[]> {
  const dates: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await env.OBJECT_STORAGE.list({
      prefix: OPERATIONAL_PREFIX,
      delimiter: "/",
      cursor,
    });
    for (const prefix of listed.delimitedPrefixes) {
      const m = prefix.match(/dt=(\d{4}-\d{2}-\d{2})\/$/);
      if (m) dates.push(m[1]);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
  return dates.sort();
}

/** Read every JSONL record in one day's raw partition. */
export async function readDay(env: Env, day: string): Promise<OperationalRow[]> {
  const rows: OperationalRow[] = [];
  let cursor: string | undefined;
  do {
    const listed = await env.OBJECT_STORAGE.list({ prefix: partitionPrefix(day), cursor });
    for (const obj of listed.objects) {
      if (!obj.key.endsWith(".jsonl")) continue;
      const body = await env.OBJECT_STORAGE.get(obj.key);
      if (body === null) continue;
      for (const line of (await body.text()).split("\n")) {
        if (line.trim()) rows.push(JSON.parse(line) as OperationalRow);
      }
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
  return rows;
}

/** Merge a sealed day's many small JSONL fragments into one file, keeping all
 * data. Write the compacted file, then delete the fragments it replaced.
 * Idempotent: a day that is already one compacted file is a no-op. */
async function compactDay(env: Env, day: string): Promise<void> {
  const prefix = partitionPrefix(day);
  const compactedKey = `${prefix}${COMPACTED_NAME}`;
  const fragments: string[] = [];
  const lines: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await env.OBJECT_STORAGE.list({ prefix, cursor });
    for (const obj of listed.objects) {
      if (obj.key === compactedKey || !obj.key.endsWith(".jsonl")) continue;
      const body = await env.OBJECT_STORAGE.get(obj.key);
      if (body === null) continue;
      for (const line of (await body.text()).split("\n")) {
        if (line.trim()) lines.push(line);
      }
      fragments.push(obj.key);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);

  if (fragments.length === 0) return; // already compacted
  await env.OBJECT_STORAGE.put(compactedKey, `${lines.join("\n")}\n`, {
    contentType: "application/json",
  });
  await env.OBJECT_STORAGE.delete(fragments);
}

/** Compact every closed day (older than the open window). No watermark: the
 * per-day no-op guard makes re-runs free, and days can never reopen. */
export async function compactClosedDays(env: Env): Promise<void> {
  const openDays = Number(env.SUMMARISER_OPEN_DAYS ?? "") || DEFAULT_OPEN_DAYS;
  const openFrom = addDays(today(), -(openDays - 1)); // inclusive earliest open date
  for (const day of await listPartitionDates(env)) {
    if (day < openFrom) await compactDay(env, day);
  }
}

/** Read only the most recent partitions of the raw product — the operational
 * "what's happening now" view. Full history stays in S3 for occasional audit,
 * but is never the hot read path. */
export async function readRecentOperational(
  env: Env,
  days = DEFAULT_OPEN_DAYS,
): Promise<OperationalRow[]> {
  const from = addDays(today(), -(days - 1));
  const rows: OperationalRow[] = [];
  for (const day of await listPartitionDates(env)) {
    if (day >= from) rows.push(...(await readDay(env, day)));
  }
  return rows;
}

/** Read the whole curated product back (all per-day Parquets concatenated). */
export async function listPerformanceKeys(env: Env): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await env.OBJECT_STORAGE.list({ prefix: PERFORMANCE_PREFIX, cursor });
    for (const obj of listed.objects) {
      if (obj.key.endsWith(".parquet")) keys.push(obj.key);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
  return keys.sort();
}
