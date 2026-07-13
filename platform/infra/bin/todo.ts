import { App } from "aws-cdk-lib";
import { AuthStack } from "../lib/auth-stack";
import { DomainStack } from "../lib/domain-stack";
import { ExperiencesStack } from "../lib/experiences-stack";
import { PlatformStack } from "../lib/platform-stack";

const app = new App();
const env = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION ?? "eu-west-2",
};

// `-c auth=off` deploys without Cognito: the services fall back to the dev
// identity, same as local dev.
const auth = app.node.tryGetContext("auth") !== "off" ? new AuthStack(app, "TodoAuth", { env }) : undefined;

const domain = new DomainStack(app, "TodoDomain", { env, auth: auth?.authConfig });

new PlatformStack(app, "TodoPlatform", {
  env,
  eventsTopic: domain.eventsTopic,
  auth: auth?.authConfig,
});

new ExperiencesStack(app, "TodoExperiences", {
  env,
  domainApiUrl: domain.apiUrl,
  auth: auth?.authConfig,
});
