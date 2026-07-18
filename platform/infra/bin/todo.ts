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

// The demo deploys open (dev identity), like the source pattern's
// unprovisioned Access: `-c auth=on` provisions Cognito and enforces bearers
// everywhere. See docs/security.
const auth = app.node.tryGetContext("auth") === "on" ? new AuthStack(app, "TodoAuth", { env }) : undefined;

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
