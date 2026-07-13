/** Embeds the committed OpenAPI contract in a TS module so every runtime
 * (Lambda bundle, tsx dev server, vitest) gets the same bytes without needing
 * a YAML loader. Run via `task gen:types`; `task gen:check` fails when stale. */
import { readFileSync, writeFileSync } from "node:fs";

const yaml = readFileSync("domain/contracts/api/todo-service.openapi.yaml", "utf8");
writeFileSync(
  "domain/api/src/contract.ts",
  `// Generated from domain/contracts/api/todo-service.openapi.yaml by \`task gen:types\` — do not edit.\nexport const openapiYaml = ${JSON.stringify(yaml)};\n`,
);
