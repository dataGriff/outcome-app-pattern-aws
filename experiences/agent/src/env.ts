export interface Config {
  /** The todo API the tools drive — the agent calls the same /todos CRUD
   * endpoints as the web and mobile channels, forwarding the caller's bearer
   * so the todos it touches are the caller's own. */
  domainApiUrl: string;
  /** Cognito identity. Set both to validate the caller's token at the /mcp
   * boundary. Unset = inert (the demo runs open, dev identity downstream). */
  authIssuer?: string;
  authAud?: string;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    domainApiUrl: env.DOMAIN_API_URL ?? "http://localhost:8787",
    authIssuer: env.AUTH_ISSUER,
    authAud: env.AUTH_AUD,
  };
}
