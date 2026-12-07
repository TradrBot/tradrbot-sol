/**
 * Indexer + API in one process: ingestion (ingest.ts) into Postgres, the HTTP API the app reads, the agent registrar
 * and the hosted-agent runner. GET /status → { indexedUntil, slot, signature, live } (the rewards keeper waits on
 * `indexedUntil`), GET /health.
 */
import { serve, type HttpBindings } from "@hono/node-server";
import { address } from "@solana/kit";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";

import { env, envNumber, programId } from "../shared/config.js";
import { RateLimiter } from "../shared/http.js";
import { installProcessHandlers, safeError, startDeadManPing } from "../shared/process.js";
import { connect, createSender, loadKeypair } from "../shared/solana.js";
import { marketPriceFeed } from "../prices/hermes.js";
import { createRegistrar } from "./agents.js";
import { adminRoutes, createAdminAuth } from "./api/admin.js";
import { identityRoutes } from "./api/identity.js";
import { agentRoutes } from "./api/agents.js";
import { createChainReads } from "./api/chain.js";
import { coreRoutes } from "./api/core.js";
import { feedRoutes } from "./api/feeds.js";
import { leaderboardRoutes } from "./api/leaderboard.js";
import { nftRoutes } from "./api/nft.js";
import { pointsRoutes } from "./api/points.js";
import { profileRoutes } from "./api/profiles.js";
import { runnerRoutes } from "./api/runner.js";
import { ipOf, type App } from "./app.js";
import { createFeatures, featureRoutes } from "./features.js";
import { hasSecret } from "./runner/crypto.js";
import { startRunner } from "./runner/loop.js";
import { createTrader } from "./runner/trade.js";
import { createStore } from "./store.js";
import { migrate, openDb, openIdentityDb } from "./db.js";
import { startIngest } from "./ingest.js";
import { createSeason } from "./season.js";
import { tweetRoutes } from "./tweets.js";


export async function startIndexer() {
  const conn = connect();
  const db = openDb();
  await migrate(db);
  const ingest = startIngest({ conn, db, programId: programId(), pollMs: envNumber("INDEXER_POLL_MS", 2_000), log: (m) => console.log(`[ingest] ${m}`) });
  const prices = marketPriceFeed({ onStatus: (s) => console.log(`[hermes] ${s}`) });
  const chain = createChainReads(conn.rpc, prices, envNumber("API_PRICE_MAX_AGE_SECONDS", 60));
  const season = createSeason(db);
  const store = createStore(db);
  const features = createFeatures(store);
  const port = envNumber("INDEXER_PORT", envNumber("PORT", 8096));
  const publicUrl = env("PUBLIC_API_URL", `http://localhost:${port}`).replace(/\/$/, "");

  // Agent keys are marked on-chain from the registrar wallet (optional): their positions pay the agent fee. A renewed
  // session comes back unmarked (register_session resets it), so known keys are re-checked every 10 minutes.
  const registrar = process.env.AGENT_REGISTRAR_KEYPAIR
    ? await loadKeypair("AGENT_REGISTRAR_KEYPAIR").then(({ signer }) => createRegistrar({ rpc: conn.rpc, signer, send: createSender(conn, signer), log: (m) => console.log(`[agents] ${m}`) }))
    : undefined;
  if (registrar) {
    const backfill = () => void store.agents().then((keys) => registrar.backfill(keys)).catch((e) => console.error(`[agents] ${safeError(e)}`));
    backfill();
    setInterval(backfill, 10 * 60_000).unref();
  }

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
    if (!(art ? artLimiter : limiter).allow(ipOf(c))) return c.json({ code: "RATE_LIMITED", message: "Too many requests. Please slow down." }, 429);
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
  const { botsOf } = nftRoutes(app, { rpcUrl: conn.rpcUrl, collection: process.env.NFT_COLLECTION, publicUrl });
  coreRoutes(app, { db, chain, season, store });
  pointsRoutes(app, { db, chain, season, store, features });
  profileRoutes(app, store);
  featureRoutes(app, features);
  leaderboardRoutes(app, { db, store, chain, botsOf, minTrades: envNumber("LEADERBOARD_MIN_TRADES", 1) });
  feedRoutes(app, { db, chain });
  const auth = createAdminAuth();
  adminRoutes(app, { db, store, features, chain, auth });
  tweetRoutes(app, { db, isAdmin: auth.who, onChange: () => season.forget() });
  identityRoutes(app, { db, identity: await openIdentityDb(), auth });
  agentRoutes(app, { db, rpc: conn.rpc, store, season, features, registrar });

  // Hosted agents: TradrBot runs the model (OpenRouter) and trades with a session key it keeps encrypted, through the
  // relayer like any client. Needs OPENROUTER_API_KEY and AGENT_SECRET; without them the routes answer, launching is off.
  const trader = createTrader(
    {
      relayer: env("RUNNER_RELAYER_URL", "http://127.0.0.1:8091").replace(/\/$/, ""),
      api: `http://127.0.0.1:${port}`,
      prices: env("RUNNER_PRICES_URL", "http://127.0.0.1:8090").replace(/\/$/, ""),
    },
    conn.rpc,
  );
  const runnerEnabled = !!process.env.OPENROUTER_API_KEY && hasSecret() && !!process.env.AGENT_TREASURY;
  runnerRoutes(app, {
    rpc: conn.rpc,
    store,
    season,
    trader,
    features,
    treasury: process.env.AGENT_TREASURY ? address(process.env.AGENT_TREASURY) : undefined,
    collateral: async () => {
      const cfg = await chain.config();
      const mint = await conn.rpc.getAccountInfo(cfg.collateralMint, { encoding: "base64" }).send();
      return { mint: cfg.collateralMint, tokenProgram: mint.value!.owner };
    },
    enabled: runnerEnabled,
    registrar,
  });
  const runner = runnerEnabled
    ? startRunner({ store, trader, apiKey: env("OPENROUTER_API_KEY"), apiUrl: `http://127.0.0.1:${port}`, idle: async () => !(await features.on("agents")), log: (m) => console.log(`[runner] ${m}`) })
    : undefined;

  const server = serve({ fetch: app.fetch, port, hostname: process.env.HOST ?? "127.0.0.1" }, (i) => console.log(`[indexer] http://localhost:${i.port}`));
  startDeadManPing("indexer", () => ingest.status().live);
  installProcessHandlers("indexer", async () => {
    ingest.stop();
    runner?.stop();
    server.close();
    await prices.stop();
    await db.end();
  });
}
