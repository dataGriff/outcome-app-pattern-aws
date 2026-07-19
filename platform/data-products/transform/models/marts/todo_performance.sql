-- The curated performance product: daily counts per event type, channel and
-- traffic kind. Full recompute each run (the source repo's summarise_daily.py
-- precedent — trivial at this volume); written straight to the product's S3
-- location as Parquet, partitioned per day. Partitioning by `date` itself
-- keeps the in-file schema exactly the contract's (write_partition_columns
-- pins the column into the files as well as the date=YYYY-MM-DD/ path).
{{
    config(
        materialized = 'external',
        location = 's3://' ~ env_var('OBJECT_STORAGE_BUCKET', 'todo-data') ~ '/todo-performance',
        format = 'parquet',
        options = {'partition_by': 'date', 'overwrite_or_ignore': true, 'write_partition_columns': true},
    )
}}
select
    date,
    event_type,
    channel,
    is_test,
    cast(count(*) as integer) as count
from {{ ref('stg_todo_operational') }}
group by date, event_type, channel, is_test
order by date, event_type, channel, is_test
