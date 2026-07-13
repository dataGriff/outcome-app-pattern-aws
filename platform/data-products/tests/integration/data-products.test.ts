/** Structural verification of both data products against their contracts —
 * the hermetic pre-deploy layer. The real `datacontract test` runs post-deploy
 * against the S3 bucket in CI.
 *
 * Also covers the system-of-record tiering: date-partitioned raw, per-day
 * curated Parquet, day-sealing with compaction, and the watermark that keeps
 * sealed days from ever being re-read — and the PII bar: the transported todo
 * title must never land in either product.
 */
import { readFileSync } from "node:fs";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import type { SQSEvent } from "aws-lambda";
import type { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "../../src/app";
import { consume } from "../../src/consumer";
import type { Env, TodoEvent } from "../../src/env";
import { createObjectStorage } from "../../src/storage";

interface ContractModel {
  fields: Record<string, { type: string; enum?: string[] }>;
}

function contractModel(file: string, model: string): ContractModel {
  const yaml = readFileSync(
    new URL(`../../../../domain/contracts/data/${file}`, import.meta.url),
    "utf8",
  );
  const contract = parse(yaml) as { models: Record<string, ContractModel> };
  return contract.models[model];
}

const today = new Date().toISOString().slice(0, 10);

let env: Env;
let app: Hono;

beforeAll(async () => {
  const bucket = `todo-data-test-${crypto.randomUUID().slice(0, 8)}`;
  await new S3Client({ forcePathStyle: true }).send(new CreateBucketCommand({ Bucket: bucket }));
  env = { OBJECT_STORAGE: createObjectStorage(bucket) };
  app = createApp(env);
});

function event(
  type: string,
  timestamp: string,
  origin: { channel?: string; is_test?: boolean } = {},
): TodoEvent {
  return {
    id: crypto.randomUUID(),
    source: "urn:outcome-app-pattern:todo-service",
    specversion: "1.0",
    type,
    time: timestamp,
    data: {
      todo_id: crypto.randomUUID(),
      user_id: "dev",
      title: "SECRET user content — must never land",
      completed: type === "todo.completed",
      timestamp,
      channel: origin.channel ?? "api",
      is_test: origin.is_test ?? false,
    },
  };
}

/** Deliver a batch the way the SQS event source mapping would. */
async function deliver(events: TodoEvent[]): Promise<void> {
  const sqsEvent = {
    Records: events.map((e) => ({ body: JSON.stringify(e) })),
  } as SQSEvent;
  await consume(sqsEvent, env);
}

async function keysUnder(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await env.OBJECT_STORAGE.list({ prefix, cursor });
    keys.push(...listed.objects.map((o) => o.key));
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor !== undefined);
  return keys.sort();
}

async function exists(key: string): Promise<boolean> {
  return (await env.OBJECT_STORAGE.get(key)) !== null;
}

beforeEach(async () => {
  const keys = await keysUnder("");
  if (keys.length > 0) await env.OBJECT_STORAGE.delete(keys);
});

describe("todo-operational product", () => {
  it("the consumer lands JSONL records in a dt= partition, matching the contract, title stripped", async () => {
    await deliver([
      event("todo.created", "2026-07-08T10:00:00.000Z", { channel: "web" }),
      event("todo.completed", "2026-07-08T10:01:00.000Z", { channel: "web" }),
    ]);

    const keys = await keysUnder("todo-operational/");
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^todo-operational\/dt=2026-07-08\/.*\.jsonl$/);

    const body = await (await env.OBJECT_STORAGE.get(keys[0]))!.text();
    // The PII gate: transported user content never lands in the 10-year layer.
    expect(body).not.toContain("SECRET");
    const rows = body
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toHaveLength(2);

    const model = contractModel("todo-operational.contract.yaml", "todo_operational");
    for (const row of rows) {
      // Envelope stripped: exactly the contract's fields, nothing more.
      expect(Object.keys(row).sort()).toEqual(Object.keys(model.fields).sort());
      expect(model.fields.event_type.enum).toContain(row.event_type);
      expect(row.user_id).toBe("dev");
      expect(Number.isNaN(Date.parse(row.timestamp as string))).toBe(false);
      expect(row.channel).toBe("web");
      expect(row.is_test).toBe(false);
    }
  });

  it("events on different days split into separate partitions", async () => {
    await deliver([
      event("todo.created", "2026-07-07T23:59:00.000Z"),
      event("todo.created", "2026-07-08T00:01:00.000Z"),
    ]);
    expect(await keysUnder("todo-operational/dt=2026-07-07/")).toHaveLength(1);
    expect(await keysUnder("todo-operational/dt=2026-07-08/")).toHaveLength(1);
  });
});

describe("todo-performance product", () => {
  it("the summariser writes a per-day Parquet aggregate split by channel and traffic kind", async () => {
    await deliver([event("todo.created", "2026-07-07T09:00:00.000Z", { channel: "web" })]);
    await deliver([event("todo.created", "2026-07-07T10:00:00.000Z", { channel: "web" })]); // second fragment, same day
    await deliver([event("todo.created", "2026-07-07T11:00:00.000Z", { channel: "agent" })]);
    await deliver([event("todo.completed", "2026-07-08T09:00:00.000Z", { is_test: true })]);

    const run = await app.request("http://products/run/summarise", { method: "POST" });
    expect(run.status).toBe(200);
    expect(((await run.json()) as { rows: number }).rows).toBe(3);

    // Per-day silver Parquet, one file per day.
    expect(await exists("todo-performance/dt=2026-07-07/part.parquet")).toBe(true);
    expect(await exists("todo-performance/dt=2026-07-08/part.parquet")).toBe(true);

    const resp = await app.request("http://products/products/todo-performance");
    expect(resp.status).toBe(200);
    const rows = (await resp.json()) as Record<string, unknown>[];
    expect(rows).toHaveLength(3);

    const model = contractModel("todo-performance.contract.yaml", "todo_performance");
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(Object.keys(model.fields).sort());
      expect(model.fields.event_type.enum).toContain(row.event_type);
      expect(model.fields.channel.enum).toContain(row.channel);
      expect(row.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Number.isInteger(row.count)).toBe(true);
    }
    // Same event type, different channels → separate rows.
    const created7web = rows.find(
      (r) => r.date === "2026-07-07" && r.event_type === "todo.created" && r.channel === "web",
    );
    expect(created7web?.count).toBe(2);
    expect(created7web?.is_test).toBe(false); // boolean survives the Parquet round-trip
    const created7agent = rows.find(
      (r) => r.date === "2026-07-07" && r.event_type === "todo.created" && r.channel === "agent",
    );
    expect(created7agent?.count).toBe(1);
    const completed8 = rows.find((r) => r.date === "2026-07-08");
    expect(completed8?.is_test).toBe(true);
  });

  it("sealing a closed day compacts its raw fragments to one file and sets the watermark", async () => {
    await deliver([event("todo.created", "2026-07-07T09:00:00.000Z")]);
    await deliver([event("todo.deleted", "2026-07-07T10:00:00.000Z")]);
    expect(await keysUnder("todo-operational/dt=2026-07-07/")).toHaveLength(2);

    await app.request("http://products/run/summarise", { method: "POST" });

    const raw = await keysUnder("todo-operational/dt=2026-07-07/");
    expect(raw).toEqual(["todo-operational/dt=2026-07-07/part-0000.jsonl"]);
    const compacted = await (await env.OBJECT_STORAGE.get(raw[0]))!.text();
    expect(compacted.split("\n").filter((l) => l.trim())).toHaveLength(2); // no data lost

    const watermark = JSON.parse(
      await (await env.OBJECT_STORAGE.get("_state/summariser.json"))!.text(),
    );
    expect(watermark).toEqual({ sealedThrough: "2026-07-07" });
  });

  it("does not re-read a sealed day on the next run (incremental)", async () => {
    await deliver([event("todo.created", "2026-07-07T09:00:00.000Z")]);
    await app.request("http://products/run/summarise", { method: "POST" });
    expect(await exists("todo-performance/dt=2026-07-07/part.parquet")).toBe(true);

    // Delete the sealed day's curated output, then run again: because the day is
    // at/under the watermark it is skipped, so the Parquet is NOT regenerated.
    await env.OBJECT_STORAGE.delete(["todo-performance/dt=2026-07-07/part.parquet"]);
    const run = await app.request("http://products/run/summarise", { method: "POST" });
    expect(((await run.json()) as { rows: number }).rows).toBe(0);
    expect(await exists("todo-performance/dt=2026-07-07/part.parquet")).toBe(false);
  });

  it("keeps today's partition open — recomputed, not compacted, not watermarked", async () => {
    await deliver([event("todo.created", `${today}T09:00:00.000Z`)]);
    await deliver([event("todo.completed", `${today}T10:00:00.000Z`)]);

    await app.request("http://products/run/summarise", { method: "POST" });

    expect(await exists(`todo-performance/dt=${today}/part.parquet`)).toBe(true);
    // Two fragments remain uncompacted (day still open).
    expect(await keysUnder(`todo-operational/dt=${today}/`)).toHaveLength(2);
    // Nothing sealed.
    expect(await exists("_state/summariser.json")).toBe(false);
  });
});

describe("products read surface", () => {
  it("serves the recent operational window, most recent first", async () => {
    await deliver([
      event("todo.created", `${today}T10:00:00.000Z`),
      event("todo.completed", `${today}T11:00:00.000Z`),
    ]);
    const resp = await app.request("http://products/products/todo-operational");
    const rows = (await resp.json()) as { event_type: string; timestamp: string }[];
    expect(rows.map((r) => r.event_type)).toEqual(["todo.completed", "todo.created"]);
  });

  it("serves an empty performance product before the first summarise", async () => {
    const resp = await app.request("http://products/products/todo-performance");
    expect(resp.status).toBe(200);
    expect(await resp.json()).toEqual([]);
  });

  it("serves the visualisation page at the root", async () => {
    const resp = await app.request("http://products/");
    expect(resp.status).toBe(200);
    expect(await resp.text()).toContain("Todo Data Products");
  });
});
