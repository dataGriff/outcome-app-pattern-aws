export interface Config {
  /** The domain API's base URL (Function URL in the cloud, :8787 locally). */
  domainApiUrl: string;
  /** Cognito identity. Set all three to require login in the browser and
   * validate the forwarded bearer in-process; unset = open (dev identity). */
  authIssuer?: string;
  authAud?: string;
  /** The Cognito Hosted UI domain the login page redirects to. */
  cognitoDomain?: string;
  /** Human-challenge on create when set; inert otherwise. */
  turnstileSecret?: string;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    domainApiUrl: env.DOMAIN_API_URL ?? "http://localhost:8787",
    authIssuer: env.AUTH_ISSUER,
    authAud: env.AUTH_AUD,
    cognitoDomain: env.COGNITO_DOMAIN,
    turnstileSecret: env.TURNSTILE_SECRET,
  };
}
