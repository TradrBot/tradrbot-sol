import type { HttpBindings } from "@hono/node-server";
import type { Context, Hono } from "hono";

import { clientIp } from "../shared/http.js";

export type App = Hono<{ Bindings: HttpBindings }>;
export type AppContext = Context<{ Bindings: HttpBindings }>;
export const ipOf = (c: AppContext) => clientIp(c.env.incoming);
