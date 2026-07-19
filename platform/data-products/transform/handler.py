"""The summariser role: run the dbt DAG that publishes todo-performance.

One code path for every context: the hourly Lambda invokes handler(), and
`task summarise` / test:transform run this file as a script against LocalStack.
Full recompute per run, so the previous product files are cleared first (dbt
can't delete S3 objects) and the row count of the fresh product is returned —
the same {"rows": N} shape the TypeScript summariser reported.
"""

import json
import os
import subprocess
import sys

import boto3  # ships in the Lambda base image; pip install locally

HERE = os.path.dirname(os.path.abspath(__file__))
PERFORMANCE_PREFIX = "todo-performance/"
OPERATIONAL_PREFIX = "todo-operational/"


def _bucket() -> str:
    return os.environ.get("OBJECT_STORAGE_BUCKET", "todo-data")


def _s3():
    # boto3 honours AWS_ENDPOINT_URL, so the same call reaches LocalStack.
    return boto3.client("s3")


def _list_keys(s3, prefix: str) -> list[str]:
    keys: list[str] = []
    paginator = s3.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=_bucket(), Prefix=prefix):
        keys.extend(obj["Key"] for obj in page.get("Contents", []))
    return keys


def _clear_product(s3) -> None:
    keys = _list_keys(s3, PERFORMANCE_PREFIX)
    for i in range(0, len(keys), 1000):
        s3.delete_objects(
            Bucket=_bucket(),
            Delete={"Objects": [{"Key": k} for k in keys[i : i + 1000]]},
        )


def _dbt_build() -> None:
    env = {
        **os.environ,
        # The image's task root is read-only; dbt artefacts and duckdb's
        # extension cache go to /tmp.
        "HOME": "/tmp",
        "DBT_TARGET_PATH": "/tmp/dbt-target",
        "DBT_LOG_PATH": "/tmp/dbt-logs",
    }
    subprocess.run(
        ["dbt", "build", "--project-dir", HERE, "--profiles-dir", HERE],
        check=True,
        env=env,
    )


def _count_rows() -> int:
    import duckdb

    con = duckdb.connect()
    con.execute("SET home_directory='/tmp'")
    con.execute("INSTALL httpfs; LOAD httpfs")
    if os.environ.get("DBT_TARGET") == "local":
        endpoint = os.environ.get("S3_ENDPOINT", "localhost:4566")
        con.execute(
            "CREATE SECRET (TYPE S3, KEY_ID 'test', SECRET 'test', "
            f"REGION '{os.environ.get('AWS_REGION', 'eu-west-2')}', "
            f"ENDPOINT '{endpoint}', URL_STYLE 'path', USE_SSL 'false')"
        )
    else:
        con.execute(
            "CREATE SECRET (TYPE S3, PROVIDER CREDENTIAL_CHAIN, "
            f"REGION '{os.environ.get('AWS_REGION', 'eu-west-2')}')"
        )
    return con.sql(
        f"select count(*) from read_parquet('s3://{_bucket()}/{PERFORMANCE_PREFIX}*/*.parquet')"
    ).fetchone()[0]


def summarise() -> dict:
    s3 = _s3()
    if not _list_keys(s3, OPERATIONAL_PREFIX):
        print("No raw events yet; nothing to summarise.")
        return {"rows": 0}
    _clear_product(s3)
    _dbt_build()
    return {"rows": _count_rows()}


def handler(_event, _context):
    return summarise()


if __name__ == "__main__":
    print(json.dumps(summarise()))
    sys.exit(0)
