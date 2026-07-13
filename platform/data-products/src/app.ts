import { Hono } from "hono";
import { createProductsApp } from "./products";
import { vizHtml } from "./viz";
import type { Env } from "./env";

/** The platform worker's HTTP surface: the visualisation page at the root,
 * the product endpoints and the summarise trigger behind the same auth gate. */
export function createApp(env: Env): Hono {
  const products = createProductsApp(env);
  const app = new Hono();
  app.get("/", (c) => c.html(vizHtml));
  app.route("/", products);
  return app;
}
