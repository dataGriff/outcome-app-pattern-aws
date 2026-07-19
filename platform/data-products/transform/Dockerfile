FROM public.ecr.aws/lambda/python:3.12

RUN pip install --no-cache-dir "dbt-duckdb~=1.9.0"

COPY . ${LAMBDA_TASK_ROOT}/

CMD ["handler.handler"]
