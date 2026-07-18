import { Hono } from "hono";
import { createProductsApp } from "./products";
import { vizHtml } from "./viz";
import type { Env } from "./env";

/** The platform service's HTTP surface: the visualisation page at the root,
 * the product endpoints and the summarise trigger — all behind the products
 * app's auth gate, so the viz route is registered inside it, after the
 * middleware. */
export function createApp(env: Env): Hono {
  const products = createProductsApp(env);
  products.get("/", (c) => c.html(vizHtml));
  const app = new Hono();
  app.route("/", products);
  return app;
}
