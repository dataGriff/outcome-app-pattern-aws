import { Aws, CfnOutput, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as cognito from "aws-cdk-lib/aws-cognito";
import type { Construct } from "constructs";

/** What the other stacks need to know about identity: enough to verify tokens
 * (issuer + audience) and enough for the channels to run the Hosted UI
 * OAuth + PKCE flow themselves (domain + per-channel client id). */
export interface AuthConfig {
  issuer: string;
  /** All three client ids, comma-joined — the domain accepts a token minted
   * for any channel. */
  audience: string;
  /** The Hosted UI host, e.g. todo-123.auth.eu-west-2.amazoncognito.com. */
  cognitoDomain: string;
  webClientId: string;
  agentClientId: string;
  mobileClientId: string;
}

function callbacks(scope: Construct, key: string, fallback: string[]): string[] {
  const ctx = scope.node.tryGetContext(key) as string | undefined;
  return ctx ? ctx.split(",") : fallback;
}

/** The identity role: one Cognito user pool (Lite tier — always-free), Hosted
 * UI, and one public PKCE client per channel. Skippable with `-c auth=off`;
 * the services then fall back to the dev identity.
 *
 * Callback URLs are context-driven (`-c webCallbacks=...` etc.) because the
 * channels' Function URLs don't exist until ExperiencesStack deploys — after
 * the first deploy, re-run with the real WebUrl added. */
export class AuthStack extends Stack {
  readonly authConfig: AuthConfig;

  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const pool = new cognito.UserPool(this, "Users", {
      userPoolName: "todo-users",
      selfSignUpEnabled: true,
      signInAliases: { email: true },
      autoVerify: { email: true },
      standardAttributes: { email: { required: true, mutable: false } },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const prefix =
      (this.node.tryGetContext("cognitoPrefix") as string | undefined) ?? `todo-${Aws.ACCOUNT_ID}`;
    const domain = pool.addDomain("HostedUi", { cognitoDomain: { domainPrefix: prefix } });

    const client = (name: string, urls: string[]) =>
      pool.addClient(name, {
        userPoolClientName: name,
        generateSecret: false,
        oAuth: {
          flows: { authorizationCodeGrant: true },
          scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL],
          callbackUrls: urls,
          logoutUrls: urls,
        },
      });

    const web = client("todo-web", callbacks(this, "webCallbacks", ["http://localhost:8789/"]));
    const agent = client("todo-agent", callbacks(this, "agentCallbacks", ["http://localhost:8790/"]));
    const mobile = client(
      "todo-mobile",
      callbacks(this, "mobileCallbacks", ["exp://127.0.0.1:8081"]),
    );

    this.authConfig = {
      issuer: `https://cognito-idp.${Aws.REGION}.amazonaws.com/${pool.userPoolId}`,
      audience: [web, agent, mobile].map((c) => c.userPoolClientId).join(","),
      cognitoDomain: `${domain.domainName}.auth.${Aws.REGION}.amazoncognito.com`,
      webClientId: web.userPoolClientId,
      agentClientId: agent.userPoolClientId,
      mobileClientId: mobile.userPoolClientId,
    };

    new CfnOutput(this, "UserPoolId", { value: pool.userPoolId });
    new CfnOutput(this, "CognitoDomain", { value: this.authConfig.cognitoDomain });
    new CfnOutput(this, "WebClientId", { value: web.userPoolClientId });
    new CfnOutput(this, "AgentClientId", { value: agent.userPoolClientId });
    new CfnOutput(this, "MobileClientId", { value: mobile.userPoolClientId });
  }
}
