/** Idempotent creation of the AWS resources the stack needs, against whatever
 * endpoint the SDK resolves (LocalStack locally via AWS_ENDPOINT_URL). The
 * table shapes come from the domain's store/names.ts — the one schema source
 * shared with the CDK stacks — so local dev, tests and cloud can't drift. */
import {
  CreateTableCommand,
  DynamoDBClient,
  UpdateTimeToLiveCommand,
  waitUntilTableExists,
  type CreateTableCommandInput,
} from "@aws-sdk/client-dynamodb";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { CreateTopicCommand, SNSClient, SubscribeCommand } from "@aws-sdk/client-sns";
import { CreateQueueCommand, GetQueueAttributesCommand, SQSClient } from "@aws-sdk/client-sqs";
import {
  OUTBOX_TABLE,
  RATE_LIMIT_TABLE,
  TODO_TABLE,
  outboxTableSpec,
  rateLimitTableSpec,
  todoTableSpec,
} from "../domain/api/src/store/names";

export interface ResourceNames {
  todoTable: string;
  outboxTable: string;
  rateLimitTable: string;
  eventsTopic: string;
  operationalQueue: string;
  bucket: string;
}

export const DEFAULT_NAMES: ResourceNames = {
  todoTable: TODO_TABLE,
  outboxTable: OUTBOX_TABLE,
  rateLimitTable: RATE_LIMIT_TABLE,
  eventsTopic: "todo-events",
  operationalQueue: "todo-events-operational",
  bucket: "todo-data",
};

async function createTable(ddb: DynamoDBClient, spec: CreateTableCommandInput) {
  try {
    await ddb.send(new CreateTableCommand(spec));
  } catch (err) {
    if ((err as Error).name !== "ResourceInUseException") throw err;
  }
  await waitUntilTableExists({ client: ddb, maxWaitTime: 30 }, { TableName: spec.TableName });
}

async function enableTtl(ddb: DynamoDBClient, table: string) {
  try {
    await ddb.send(
      new UpdateTimeToLiveCommand({
        TableName: table,
        TimeToLiveSpecification: { AttributeName: "expires_at", Enabled: true },
      }),
    );
  } catch (err) {
    // Re-runs report TTL already enabled as a ValidationException.
    if ((err as Error).name !== "ValidationException") throw err;
  }
}

export async function ensureResources(names: ResourceNames = DEFAULT_NAMES): Promise<{
  eventsTopicArn: string;
  operationalQueueUrl: string;
}> {
  const ddb = new DynamoDBClient({});
  const sns = new SNSClient({});
  const sqs = new SQSClient({ useQueueUrlAsEndpoint: false });
  const s3 = new S3Client({ forcePathStyle: true });

  await createTable(ddb, todoTableSpec(names.todoTable));
  await createTable(ddb, outboxTableSpec(names.outboxTable));
  await createTable(ddb, rateLimitTableSpec(names.rateLimitTable));
  await enableTtl(ddb, names.outboxTable);
  await enableTtl(ddb, names.rateLimitTable);

  const topic = await sns.send(new CreateTopicCommand({ Name: names.eventsTopic }));
  const queue = await sqs.send(new CreateQueueCommand({ QueueName: names.operationalQueue }));
  const attrs = await sqs.send(
    new GetQueueAttributesCommand({ QueueUrl: queue.QueueUrl, AttributeNames: ["QueueArn"] }),
  );
  await sns.send(
    new SubscribeCommand({
      TopicArn: topic.TopicArn,
      Protocol: "sqs",
      Endpoint: attrs.Attributes!.QueueArn,
      // Raw delivery: the consumer receives the CloudEvent JSON itself, not an
      // SNS envelope — the honest analogue of the queue's message body.
      Attributes: { RawMessageDelivery: "true" },
    }),
  );

  try {
    await s3.send(new CreateBucketCommand({ Bucket: names.bucket }));
  } catch (err) {
    const name = (err as Error).name;
    if (name !== "BucketAlreadyOwnedByYou" && name !== "BucketAlreadyExists") throw err;
  }

  return { eventsTopicArn: topic.TopicArn!, operationalQueueUrl: queue.QueueUrl! };
}
