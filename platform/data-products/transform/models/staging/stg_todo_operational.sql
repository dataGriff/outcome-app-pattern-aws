-- Typed view over the raw JSONL. No filtering: test traffic stays in, flagged,
-- so consumers chart real usage with is_test = false.
select
    cast(dt as varchar) as date,
    cast(event_type as varchar) as event_type,
    cast(todo_id as varchar) as todo_id,
    cast(user_id as varchar) as user_id,
    cast("timestamp" as timestamp) as event_at,
    cast(channel as varchar) as channel,
    cast(is_test as boolean) as is_test
from {{ source('raw', 'todo_operational') }}
