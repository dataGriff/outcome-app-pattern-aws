/** Embeds text assets (the committed OpenAPI contract, the viz page) in TS
 * modules so every runtime (Lambda bundle, tsx dev server, vitest) gets the
 * same bytes without needing custom loaders. Run via `task gen:types`;
 * `task gen:check` fails when stale. */
import { readFileSync, writeFileSync } from "node:fs";

const yaml = readFileSync("domain/contracts/api/todo-service.openapi.yaml", "utf8");
writeFileSync(
  "domain/api/src/contract.ts",
  `// Generated from domain/contracts/api/todo-service.openapi.yaml by \`task gen:types\` — do not edit.\nexport const openapiYaml = ${JSON.stringify(yaml)};\n`,
);

const viz = readFileSync("platform/data-products/viz/index.html", "utf8");
writeFileSync(
  "platform/data-products/src/viz.ts",
  `// Generated from platform/data-products/viz/index.html by \`task gen:types\` — do not edit.\nexport const vizHtml = ${JSON.stringify(viz)};\n`,
);

const page = readFileSync("experiences/web/public/index.html", "utf8");
writeFileSync(
  "experiences/web/src/page.ts",
  `// Generated from experiences/web/public/index.html by \`task gen:types\` — do not edit.\nexport const indexHtml = ${JSON.stringify(page)};\n`,
);
