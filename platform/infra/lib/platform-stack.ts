import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { SqsEventSource } from "aws-cdk-lib/aws-lambda-event-sources";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import * as s3 from "aws-cdk-lib/aws-s3";
import type * as sns from "aws-cdk-lib/aws-sns";
import { SqsSubscription } from "aws-cdk-lib/aws-sns-subscriptions";
import * as sqs from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import type { AuthConfig } from "./auth-stack";

const root = fileURLToPath(new URL("../../..", import.meta.url));

export interface PlatformStackProps extends StackProps {
  eventsTopic: sns.Topic;
  auth?: AuthConfig;
}

/** The platform zone: the operational queue off the events topic, the
 * streaming consumer landing JSONL in object storage, the watermark
 * summariser, and the data-products read surface + viz. */
export class PlatformStack extends Stack {
  readonly dataProductsUrl: string;

  constructor(scope: Construct, id: string, props: PlatformStackProps) {
    super(scope, id, props);
    const auth = props.auth;

    // Object storage role. The bucket name is pinned by the data contracts
    // (location: s3://todo-data-hungovercoders/...) — override with
    // `-c bucket=...` only if you also change the contracts.
    const bucketName =
      (this.node.tryGetContext("bucket") as string | undefined) ?? "todo-data-hungovercoders";
    const objectStorage = new s3.Bucket(this, "ObjectStorage", {
      bucketName,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      removalPolicy: RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // Operational queue role — the per-consumer queue off the events topic,
    // raw delivery so the consumer sees the CloudEvent itself.
    const dlq = new sqs.Queue(this, "OperationalDlq", {
      queueName: "todo-events-operational-dlq",
      retentionPeriod: Duration.days(14),
    });
    const operationalQueue = new sqs.Queue(this, "OperationalQueue", {
      queueName: "todo-events-operational",
      visibilityTimeout: Duration.minutes(2),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 5 },
    });
    props.eventsTopic.addSubscription(
      new SqsSubscription(operationalQueue, { rawMessageDelivery: true }),
    );

    // Streaming role — SQS batches to JSONL partitions, title stripped.
    const consumer = new NodejsFunction(this, "StreamingConsumer", {
      functionName: "todo-streaming-consumer",
      entry: join(root, "platform/data-products/src/lambda.ts"),
      handler: "consumerHandler",
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.minutes(1),
      depsLockFilePath: join(root, "package-lock.json"),
      environment: { OBJECT_STORAGE_BUCKET: bucketName },
    });
    consumer.addEventSource(
      new SqsEventSource(operationalQueue, {
        batchSize: 25,
        maxBatchingWindow: Duration.seconds(5),
      }),
    );
    objectStorage.grantReadWrite(consumer);

    // Summariser role — the dbt transform, hourly, full recompute. A container
    // image because dbt + duckdb don't fit a zip; the honest name stays.
    const summariser = new lambda.DockerImageFunction(this, "Summariser", {
      functionName: "todo-summariser",
      code: lambda.DockerImageCode.fromImageAsset(
        join(root, "platform/data-products/transform"),
      ),
      memorySize: 1024,
      timeout: Duration.minutes(10),
      environment: { OBJECT_STORAGE_BUCKET: bucketName },
    });
    new events.Rule(this, "SummariserSchedule", {
      schedule: events.Schedule.cron({ minute: "0" }),
      targets: [new targets.LambdaFunction(summariser)],
    });
    objectStorage.grantReadWrite(summariser);

    // Bronze housekeeping — daily merge of each closed day's JSONL fragments
    // into one file (dbt can't compact its source files).
    const compaction = new NodejsFunction(this, "Compaction", {
      functionName: "todo-compaction",
      entry: join(root, "platform/data-products/src/lambda.ts"),
      handler: "compactionHandler",
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.minutes(5),
      depsLockFilePath: join(root, "package-lock.json"),
      environment: { OBJECT_STORAGE_BUCKET: bucketName },
    });
    new events.Rule(this, "CompactionSchedule", {
      schedule: events.Schedule.cron({ minute: "30", hour: "2" }),
      targets: [new targets.LambdaFunction(compaction)],
    });
    objectStorage.grantReadWrite(compaction);

    // Data products role — the read surface + viz behind a buffered Function
    // URL (no streaming responses here).
    const dataProducts = new NodejsFunction(this, "DataProducts", {
      functionName: "todo-data-products",
      entry: join(root, "platform/data-products/src/lambda.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.minutes(1),
      depsLockFilePath: join(root, "package-lock.json"),
      environment: {
        OBJECT_STORAGE_BUCKET: bucketName,
        SUMMARISER_FUNCTION: summariser.functionName,
        ...(auth ? { AUTH_ISSUER: auth.issuer, AUTH_AUD: auth.audience } : {}),
      },
    });
    const url = dataProducts.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });
    objectStorage.grantReadWrite(dataProducts);
    // POST /run/summarise triggers the transform on demand.
    summariser.grantInvoke(dataProducts);

    this.dataProductsUrl = url.url;
    new CfnOutput(this, "DataProductsUrl", { value: url.url });
  }
}
