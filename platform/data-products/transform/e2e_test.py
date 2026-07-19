"""Hermetic transform gate: seed a fresh LocalStack bucket with two days of
bronze JSONL, run the real summariser entrypoint (handler.summarise → dbt
build, which includes the schema tests), then assert the published Parquet —
schema exactly as the data contract, counts right, and the PII gate: no title
column anywhere in the DAG's output.

Run via `task test:transform` (exports the LocalStack env this expects).
"""

import json
import os
import uuid

os.environ.setdefault("DBT_TARGET", "local")
os.environ["OBJECT_STORAGE_BUCKET"] = f"todo-data-transform-{uuid.uuid4().hex[:8]}"

import boto3
import duckdb

import handler

ROWS = [
    # dt=2026-01-01: 2x created/web/real, 1x created/web/test, 1x completed/api/real
    ("2026-01-01", {"event_type": "todo.created", "channel": "web", "is_test": False}),
    ("2026-01-01", {"event_type": "todo.created", "channel": "web", "is_test": False}),
    ("2026-01-01", {"event_type": "todo.created", "channel": "web", "is_test": True}),
    ("2026-01-01", {"event_type": "todo.completed", "channel": "api", "is_test": False}),
    # dt=2026-01-02: 1x deleted/agent/real
    ("2026-01-02", {"event_type": "todo.deleted", "channel": "agent", "is_test": False}),
]


def seed(s3, bucket: str) -> None:
    s3.create_bucket(
        Bucket=bucket,
        CreateBucketConfiguration={"LocationConstraint": os.environ.get("AWS_REGION", "eu-west-2")},
    )
    by_day: dict[str, list[str]] = {}
    for i, (day, fields) in enumerate(ROWS):
        record = {
            **fields,
            "todo_id": f"todo-{i}",
            "user_id": "dev",
            "timestamp": f"{day}T12:00:0{i}Z",
        }
        by_day.setdefault(day, []).append(json.dumps(record))
    for day, lines in by_day.items():
        s3.put_object(
            Bucket=bucket,
            Key=f"todo-operational/dt={day}/events-0.jsonl",
            Body=("\n".join(lines) + "\n").encode(),
        )


def main() -> None:
    bucket = os.environ["OBJECT_STORAGE_BUCKET"]
    s3 = boto3.client("s3")
    seed(s3, bucket)

    result = handler.summarise()
    assert result["rows"] == 4, result  # 3 groups on day 1 + 1 on day 2

    con = duckdb.connect()
    con.execute("INSTALL httpfs; LOAD httpfs")
    endpoint = os.environ.get("S3_ENDPOINT", "localhost:4566")
    con.execute(
        "CREATE SECRET (TYPE S3, KEY_ID 'test', SECRET 'test', "
        f"REGION '{os.environ.get('AWS_REGION', 'eu-west-2')}', "
        f"ENDPOINT '{endpoint}', URL_STYLE 'path', USE_SSL 'false')"
    )

    # The file schema is the contract's: date/event_type/channel/is_test/count.
    # hive_partitioning=0 reads the file bytes as the production reader
    # (hyparquet) does — no path-derived column coercion. Title never entered
    # the DAG.
    described = con.sql(
        f"describe select * from read_parquet('s3://{bucket}/todo-performance/*/*.parquet', hive_partitioning=0)"
    ).fetchall()
    assert [(c[0], c[1]) for c in described] == [
        ("date", "VARCHAR"),
        ("event_type", "VARCHAR"),
        ("channel", "VARCHAR"),
        ("is_test", "BOOLEAN"),
        ("count", "INTEGER"),
    ], described

    rows = con.sql(
        f"select * from read_parquet('s3://{bucket}/todo-performance/*/*.parquet', hive_partitioning=0) order by date, event_type, channel"
    ).fetchall()
    assert ("2026-01-01", "todo.completed", "api", False, 1) in rows, rows
    assert ("2026-01-01", "todo.created", "web", False, 2) in rows, rows
    assert ("2026-01-01", "todo.created", "web", True, 1) in rows, rows
    assert ("2026-01-02", "todo.deleted", "agent", False, 1) in rows, rows

    # Second run is a clean full recompute — same result, no duplicate files.
    assert handler.summarise()["rows"] == 4

    print(f"transform e2e ok: {len(rows)} product rows, contract schema, PII-free")


if __name__ == "__main__":
    main()
