/**
 * Indexer + API in one process: ingestion (ingest.ts) into Postgres, and the HTTP API the app reads.
 * GET /status → { indexedUntil, slot, signature, live } (the rewards keeper waits on `indexedUntil`), GET /health.
 */
import { serve, type HttpBindings } from "@hono/node-server";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { env, envNumber, programId } from "../shared/config.js";
import { clientIp, RateLimiter } from "../shared/http.js";
import { installProcessHandlers, safeError, startDeadManPing } from "../shared/process.js";
import { connect } from "../shared/solana.js";
import { marketPriceFeed } from "../prices/hermes.js";
import { createChainReads } from "./api/chain.js";
import { coreRoutes } from "./api/core.js";
import { nftRoutes } from "./api/nft.js";
import { pointsRoutes } from "./api/points.js";
import { migrate, openDb } from "./db.js";
import { startIngest } from "./ingest.js";
import { createSeason } from "./season.js";

export type App = Hono<{ Bindings: HttpBindings }>;

export async function startIndexer() {
  const conn = connect();
  const db = openDb();
  await migrate(db);
  const ingest = startIngest({ conn, db, programId: programId(), pollMs: envNumber("INDEXER_POLL_MS", 2_000), log: (m) => console.log(`[ingest] ${m}`) });
  const prices = marketPriceFeed({ onStatus: (s) => console.log(`[hermes] ${s}`) });
  const chain = createChainReads(conn.rpc, prices, envNumber("API_PRICE_MAX_AGE_SECONDS", 60));
  const season = createSeason(db);

  const app: App = new Hono<{ Bindings: HttpBindings }>();
  const limiter = new RateLimiter(envNumber("API_IP_BURST", 60), envNumber("API_IP_PER_SECOND", 20));
  // Bot art: pages show many, images are immutable and cached; its own, larger budget.
  const artLimiter = new RateLimiter(envNumber("API_ART_BURST", 300), envNumber("API_ART_PER_SECOND", 30));
  app.use("*", async (c, next) => {
    c.header("access-control-allow-origin", "*");
    if (c.req.method === "OPTIONS") {
      c.header("access-control-allow-methods", "GET, POST, OPTIONS");
      c.header("access-control-allow-headers", "content-type");
      c.header("access-control-max-age", "86400");
      return c.body(null, 204);
    }
    const art = c.req.method === "GET" && (/^\/api\/nft\/\w+(\.bot|\.bg)?\.png$/.test(c.req.path) || c.req.path.startsWith("/api/nft-art/"));
    if (!(art ? artLimiter : limiter).allow(clientIp(c.env.incoming))) return c.json({ code: "RATE_LIMITED", message: "Too many requests. Please slow down." }, 429);
    await next();
  });
  app.use("/api/*", bodyLimit({ maxSize: 16 * 1024, onError: (c) => c.json({ code: "TOO_LARGE", message: "Request too large." }, 413) }));
  app.onError((e, c) => {
    console.error(`[api] ${c.req.path}: ${safeError(e)}`);
    return c.json({ code: "INTERNAL_ERROR", message: "Something went wrong. Please try again." }, 500);
  });

  app.get("/status", (c) => c.json(ingest.status()));
  app.get("/health", (c) => {
    const s = ingest.status();
    const ok = s.live && Date.now() / 1000 - s.indexedUntil < envNumber("INDEXER_MAX_LAG_SECONDS", 300);
    return c.json(s, ok ? 200 : 503);
  });
  coreRoutes(app, { db, chain, season });
  pointsRoutes(app, { db, chain, season });
  nftRoutes(app, { rpcUrl: conn.rpcUrl, collection: process.env.NFT_COLLECTION, publicUrl: env("PUBLIC_API_URL", `http://localhost:${envNumber("INDEXER_PORT", 8096)}`).replace(/\/$/, "") });

  const server = serve({ fetch: app.fetch, port: envNumber("INDEXER_PORT", envNumber("PORT", 8096)), hostname: process.env.HOST ?? "127.0.0.1" }, (i) => console.log(`[indexer] http://localhost:${i.port}`));
  startDeadManPing("indexer", () => ingest.status().live);
  installProcessHandlers("indexer", async () => {
    ingest.stop();
    server.close();
    await prices.stop();
    await db.end();
  });
}
