/** Stands in for the operational queue's Lambda event source mapping: long-
 * polls SQS and invokes the streaming consumer in-process with the same event
 * shape the cloud mapping would deliver. */
import {
  DeleteMessageBatchCommand,
  GetQueueUrlCommand,
  ReceiveMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import type { SQSEvent } from "aws-lambda";
import { consume } from "../platform/data-products/src/consumer";
import { envFromProcess } from "../platform/data-products/src/deps";

const sqs = new SQSClient({ useQueueUrlAsEndpoint: false });
const env = envFromProcess();
const queueName = process.env.OPERATIONAL_QUEUE ?? "todo-events-operational";
const { QueueUrl } = await sqs.send(new GetQueueUrlCommand({ QueueName: queueName }));

console.log(`queue-runner polling ${queueName}`);
for (;;) {
  const { Messages } = await sqs.send(
    new ReceiveMessageCommand({
      QueueUrl,
      MaxNumberOfMessages: 10,
      WaitTimeSeconds: 5,
    }),
  );
  if (!Messages || Messages.length === 0) continue;
  const event = {
    Records: Messages.map((m) => ({ body: m.Body! })),
  } as SQSEvent;
  await consume(event, env);
  // Delete only after a successful consume — the mapping's ack-after-success.
  await sqs.send(
    new DeleteMessageBatchCommand({
      QueueUrl,
      Entries: Messages.map((m) => ({ Id: m.MessageId!, ReceiptHandle: m.ReceiptHandle! })),
    }),
  );
}
