import { createObjectStorage } from "./storage";
import type { Env } from "./env";

export function envFromProcess(env: NodeJS.ProcessEnv = process.env): Env {
  return {
    OBJECT_STORAGE: createObjectStorage(env.OBJECT_STORAGE_BUCKET ?? "todo-data"),
    SUMMARISER_OPEN_DAYS: env.SUMMARISER_OPEN_DAYS,
    SUMMARISER_FUNCTION: env.SUMMARISER_FUNCTION,
    AUTH_ISSUER: env.AUTH_ISSUER,
    AUTH_AUD: env.AUTH_AUD,
  };
}
