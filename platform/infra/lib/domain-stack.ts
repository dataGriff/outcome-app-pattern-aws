import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { DynamoEventSource, SqsDlq } from "aws-cdk-lib/aws-lambda-event-sources";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import * as sns from "aws-cdk-lib/aws-sns";
import * as sqs from "aws-cdk-lib/aws-sqs";
import type { Construct } from "constructs";
import type { CreateTableCommandInput } from "@aws-sdk/client-dynamodb";
import {
  OUTBOX_BY_USER_INDEX,
  OUTBOX_TABLE,
  OUTBOX_UNPUBLISHED_INDEX,
  RATE_LIMIT_TABLE,
  TODO_TABLE,
  TODOS_BY_CREATED_INDEX,
  outboxTableSpec,
  rateLimitTableSpec,
  todoTableSpec,
} from "../../../domain/api/src/store/names";
import type { AuthConfig } from "./auth-stack";

const root = fileURLToPath(new URL("../../..", import.meta.url));

export interface DomainStackProps extends StackProps {
  auth?: AuthConfig;
}

/** The domain-owned table specs are SDK CreateTable inputs; CloudFormation
 * takes the same shape with lower-camel keys (and no StreamEnabled flag), so
 * one recursive rename keeps the store schema single-sourced from
 * domain/api/src/store/names.ts. */
function cfnTableProps(spec: CreateTableCommandInput): dynamodb.CfnTableProps {
  const rename = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(rename);
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.entries(v).map(([k, val]) => [k.charAt(0).toLowerCase() + k.slice(1), rename(val)]),
      );
    }
    return v;
  };
  const props = rename(spec) as Record<string, unknown> & {
    streamSpecification?: { streamViewType: string };
  };
  if (props.streamSpecification) {
    props.streamSpecification = { streamViewType: props.streamSpecification.streamViewType };
  }
  return props as unknown as dynamodb.CfnTableProps;
}

/** The domain zone: the behaviour API, its operational store + outbox, the
 * events topic and the relay between them. Role-named constructs, honest
 * implementation names. */
export class DomainStack extends Stack {
  readonly apiUrl: string;
  readonly eventsTopic: sns.Topic;

  constructor(scope: Construct, id: string, props?: DomainStackProps) {
    super(scope, id, props);
    const auth = props?.auth;

    // Operational store role — DynamoDB, provisioned (always-free) capacity.
    new dynamodb.CfnTable(this, "OperationalStore", cfnTableProps(todoTableSpec(TODO_TABLE)));
    const outboxCfn = new dynamodb.CfnTable(this, "Outbox", {
      ...cfnTableProps(outboxTableSpec(OUTBOX_TABLE)),
      // TTL prunes rows only once the relay marks them published (expires_at
      // is set at mark time — never at insert, or unpublished rows would die).
      timeToLiveSpecification: { attributeName: "expires_at", enabled: true },
    });
    new dynamodb.CfnTable(this, "RateLimits", {
      ...cfnTableProps(rateLimitTableSpec(RATE_LIMIT_TABLE)),
      timeToLiveSpecification: { attributeName: "expires_at", enabled: true },
    });

    // ITable views over the L1 tables so grants cover the indexes and stream.
    const todoTable = dynamodb.Table.fromTableAttributes(this, "OperationalStoreRef", {
      tableName: TODO_TABLE,
      localIndexes: [TODOS_BY_CREATED_INDEX],
    });
    const outboxTable = dynamodb.Table.fromTableAttributes(this, "OutboxRef", {
      tableName: OUTBOX_TABLE,
      globalIndexes: [OUTBOX_BY_USER_INDEX, OUTBOX_UNPUBLISHED_INDEX],
      tableStreamArn: outboxCfn.attrStreamArn,
    });
    const rateLimitTable = dynamodb.Table.fromTableAttributes(this, "RateLimitsRef", {
      tableName: RATE_LIMIT_TABLE,
    });

    // Events broker role — SNS, always-free publishes.
    this.eventsTopic = new sns.Topic(this, "Events", { topicName: "todo-events" });

    // Behaviour API role — one Hono Lambda behind a streaming Function URL so
    // GET /events/stream can hold SSE open; the 15-minute timeout is the
    // ceiling the in-app 13.5-minute stream deadline stays under.
    const behaviourService = new NodejsFunction(this, "BehaviourService", {
      functionName: "todo-behaviour-service",
      entry: join(root, "domain/api/src/lambda.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.minutes(15),
      depsLockFilePath: join(root, "package-lock.json"),
      environment: {
        TODO_TABLE,
        OUTBOX_TABLE,
        RATE_LIMIT_TABLE,
        EVENTS_TOPIC_ARN: this.eventsTopic.topicArn,
        ...(auth ? { AUTH_ISSUER: auth.issuer, AUTH_AUD: auth.audience } : {}),
      },
    });
    const apiUrl = behaviourService.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });
    todoTable.grantReadWriteData(behaviourService);
    outboxTable.grantReadWriteData(behaviourService);
    rateLimitTable.grantReadWriteData(behaviourService);
    this.eventsTopic.grantPublish(behaviourService);

    // Relay role — publish-before-mark off the outbox stream, with a
    // scheduled backstop sweep over the sparse unpublished GSI (the stream
    // keeps records 24h; the sweep catches anything that slips past).
    const relay = new NodejsFunction(this, "OutboxRelay", {
      functionName: "todo-outbox-relay",
      entry: join(root, "domain/api/src/relay.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.minutes(1),
      depsLockFilePath: join(root, "package-lock.json"),
      environment: {
        OUTBOX_TABLE,
        EVENTS_TOPIC_ARN: this.eventsTopic.topicArn,
      },
    });
    const relayDlq = new sqs.Queue(this, "OutboxRelayDlq", {
      queueName: "todo-outbox-relay-dlq",
      retentionPeriod: Duration.days(14),
    });
    relay.addEventSource(
      new DynamoEventSource(outboxTable, {
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 50,
        bisectBatchOnError: true,
        reportBatchItemFailures: true,
        retryAttempts: 10,
        onFailure: new SqsDlq(relayDlq),
        filters: [lambda.FilterCriteria.filter({ eventName: lambda.FilterRule.isEqual("INSERT") })],
      }),
    );
    new events.Rule(this, "BackstopSchedule", {
      schedule: events.Schedule.rate(Duration.minutes(15)),
      targets: [
        new targets.LambdaFunction(relay, {
          event: events.RuleTargetInput.fromObject({ source: "backstop" }),
        }),
      ],
    });
    outboxTable.grantReadWriteData(relay);
    this.eventsTopic.grantPublish(relay);

    this.apiUrl = apiUrl.url;
    new CfnOutput(this, "DomainApiUrl", { value: apiUrl.url });
  }
}
