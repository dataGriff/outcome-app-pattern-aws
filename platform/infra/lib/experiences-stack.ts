import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import type { Construct } from "constructs";
import type { AuthConfig } from "./auth-stack";

const root = fileURLToPath(new URL("../../..", import.meta.url));

export interface ExperiencesStackProps extends StackProps {
  domainApiUrl: string;
  auth?: AuthConfig;
}

/** The experiences zone: the web and agent channels, each a Lambda behind a
 * streaming Function URL (web pipes the SSE proxy; the MCP transport replies
 * over SSE). The mobile channel builds client-side (Expo) — nothing to host. */
export class ExperiencesStack extends Stack {
  constructor(scope: Construct, id: string, props: ExperiencesStackProps) {
    super(scope, id, props);
    const auth = props.auth;
    // Function URLs end with a trailing slash; the services join paths onto a
    // bare origin.
    const domainApiUrl = props.domainApiUrl.replace(/\/$/, "");

    const web = new NodejsFunction(this, "Web", {
      functionName: "todo-web",
      entry: join(root, "experiences/web/src/lambda.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.minutes(15),
      depsLockFilePath: join(root, "package-lock.json"),
      environment: {
        DOMAIN_API_URL: domainApiUrl,
        ...(auth
          ? {
              AUTH_ISSUER: auth.issuer,
              AUTH_AUD: auth.webClientId,
              COGNITO_DOMAIN: auth.cognitoDomain,
            }
          : {}),
        ...(process.env.TURNSTILE_SECRET ? { TURNSTILE_SECRET: process.env.TURNSTILE_SECRET } : {}),
      },
    });
    const webUrl = web.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });

    const agent = new NodejsFunction(this, "Agent", {
      functionName: "todo-agent",
      entry: join(root, "experiences/agent/src/lambda.ts"),
      handler: "handler",
      runtime: lambda.Runtime.NODEJS_22_X,
      memorySize: 256,
      timeout: Duration.minutes(15),
      depsLockFilePath: join(root, "package-lock.json"),
      environment: {
        DOMAIN_API_URL: domainApiUrl,
        ...(auth ? { AUTH_ISSUER: auth.issuer, AUTH_AUD: auth.agentClientId } : {}),
      },
    });
    const agentUrl = agent.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.NONE,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });

    new CfnOutput(this, "WebUrl", { value: webUrl.url });
    new CfnOutput(this, "AgentUrl", { value: agentUrl.url });
  }
}
