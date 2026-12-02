/**
 * Relayer: fee payer and `executor` of the program. The app builds and signs each transaction; the relayer checks it
 * against the policy (policy.ts), co-signs and sends it.
 * - GET  /config   what the app needs to build transactions (program, relayer, collateral, markets with price accounts)
 * - POST /tx       { tx: base64 } → { signature, status, positionId? } · 4xx { status: "rejected", code, message }
 * - POST /faucet   test USDG (not on mainnet)
 * - GET  /health
 * It also sends `heartbeat` when no trade has renewed the escape-hatch deadline: if the relayer is down, nobody does,
 * and after `escape_delay` owners can close directly (the intended fallback).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { getBase64Encoder, type Address } from "@solana/kit";
import { getHeartbeatInstructionAsync, type Market } from "@tradrbot/solana-client";

import { cluster, env, envNumber, marketInfo, programId } from "../shared/config.js";
import { clientIp, fail, json, RateLimiter, readBody } from "../shared/http.js";
import { installProcessHandlers, safeError, startDeadManPing } from "../shared/process.js";
import { createPythPoster } from "../shared/pyth-poster.js";
import { priceFeedAccount } from "../shared/pyth.js";
import { allMarkets, configAddress, connect, createSender, loadKeypair, readConfig } from "../shared/solana.js";
import { marketPriceFeed } from "../prices/hermes.js";
import { createFaucet, FaucetError } from "./faucet.js";
import { heartbeatPlan } from "./heartbeat.js";
import { DEFAULT_LIMITS, Rejected, type PolicyContext } from "./policy.js";
import { createRelay } from "./relay.js";

const SESSION_MAX_DURATION = 7 * 24 * 3600;

export async function startRelayer() {
  const port = envNumber("RELAYER_PORT", envNumber("PORT", 8091));
  const conn = connect();
  const { rpc } = conn;
  const { signer: relayer, secret } = await loadKeypair("RELAYER_KEYPAIR");
  const shard = envNumber("PYTH_SHARD_ID", 0);
  const configPda = await configAddress();

  let config = await readConfig(rpc);
  if (config.executor !== relayer.address) console.warn(`[relayer] ⚠ ${relayer.address} is not the program's executor (${config.executor}): trades will fail`);
  const mintInfo = await rpc.getAccountInfo(config.collateralMint, { encoding: "base64" }).send();
  if (!mintInfo.value) throw new Error("collateral mint not found");
  const tokenProgram = mintInfo.value.owner;

  // Markets: on-chain account + table name/feed + canonical price account. Refreshed so new listings and the
  // forward-only `last_publish_time` stay current.
  type Listed = { address: Address; data: Market; feedId: string; priceAccount: Address };
  let markets = new Map<Address, Listed>();
  async function loadMarkets() {
    const next = new Map<Address, Listed>();
    for (const m of await allMarkets(rpc)) {
      const feedId = Buffer.from(m.data.feedId).toString("hex");
      next.set(m.address, { ...m, feedId, priceAccount: await priceFeedAccount(feedId, shard) });
    }
    markets = next;
  }
  await loadMarkets();

  const limits = {
    ...DEFAULT_LIMITS,
    maxCuLimit: envNumber("RELAYER_MAX_CU_LIMIT", DEFAULT_LIMITS.maxCuLimit),
    maxCuPrice: BigInt(envNumber("RELAYER_MAX_CU_PRICE", Number(DEFAULT_LIMITS.maxCuPrice))),
  };
  const policy = (): PolicyContext => ({
    relayer: relayer.address,
    programId: programId(),
    config: configPda,
    collateralMint: config.collateralMint,
    vault: config.vault,
    tokenProgram,
    priceAccountOf: (m) => markets.get(m)?.priceAccount,
    limits,
  });

  const feed = marketPriceFeed({ onStatus: (s) => console.log(`[hermes] ${s}`) });
  const poster = createPythPoster({ rpc, rpcUrl: conn.rpcUrl, secret, shard, prices: feed.store, log: (m) => console.log(`[pyth] ${m}`) });
  const rent = new Map<number, Promise<bigint>>();
  const relay = createRelay({
    rpc,
    relayer,
    policy,
    poster,
    feedOf: (m) => (markets.get(m)?.data.retired ? undefined : markets.get(m)?.feedId),
    lastPublishTimeOf: (m) => markets.get(m)?.data.lastPublishTime ?? 0n,
    rentOf: (size) => {
      if (!rent.has(size)) rent.set(size, rpc.getMinimumBalanceForRentExemption(BigInt(size)).send());
      return rent.get(size)!;
    },
    maxIntentAge: envNumber("RELAYER_MAX_INTENT_AGE", 30),
    futureTolerance: envNumber("RELAYER_FUTURE_TOLERANCE", 2),
    confirmTimeoutMs: envNumber("RELAYER_CONFIRM_TIMEOUT_MS", 60_000),
  });
  const faucet = await createFaucet(conn, config.collateralMint);
  const send = createSender(conn, relayer);

  // Limits: per IP before decoding anything; per signer and per wallet only after signatures verified (nobody can
  // spend someone else's budget). Sessions cost the relayer rent: a tighter per-wallet budget for registrations.
  const ipLimiter = new RateLimiter(envNumber("RELAYER_IP_BURST", 30), envNumber("RELAYER_IP_PER_SECOND", 10));
  const signerLimiter = new RateLimiter(10, 2);
  const walletLimiter = new RateLimiter(10, 2);
  const sessionLimiter = new RateLimiter(envNumber("RELAYER_SESSIONS_PER_DAY", 5), envNumber("RELAYER_SESSIONS_PER_DAY", 5) / 86_400);
  let lastSentAt = Date.now();

  const rejected = (res: ServerResponse, status: number, code: string, message: string) => json(res, status, { status: "rejected", code, message });

  async function submit(req: IncomingMessage, res: ServerResponse) {
    let wire: Uint8Array;
    try {
      const body = JSON.parse(await readBody(req, 4_096)) as { tx?: unknown };
      if (typeof body?.tx !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(body.tx)) throw new Error("tx must be base64");
      wire = Uint8Array.from(getBase64Encoder().encode(body.tx));
    } catch (e) {
      return rejected(res, 400, "BadRequest", safeError(e));
    }
    try {
      const verdict = await relay.check(wire);
      if (!verdict.signers.every((s) => signerLimiter.allow(s))) return rejected(res, 429, "RateLimited", "too many transactions from this key");
      if (!verdict.wallets.every((w) => walletLimiter.allow(w))) return rejected(res, 429, "RateLimited", "too many transactions for this wallet");
      if (verdict.kinds.includes("RegisterSession") && !verdict.wallets.every((w) => sessionLimiter.allow(w))) {
        return rejected(res, 429, "RateLimited", "too many session keys registered today");
      }
      const result = await relay.submit(verdict);
      lastSentAt = Date.now();
      console.log(`[tx] ${verdict.kinds.join("+")} ${result.status} ${result.signature}${result.positionId ? ` · position ${result.positionId}` : ""}`);
      return json(res, 200, result);
    } catch (e) {
      if (e instanceof Rejected) {
        console.log(`[tx] rejected ${e.code}: ${e.message}`);
        return rejected(res, 400, e.code, e.message);
      }
      console.error(`[tx] ${safeError(e)}`);
      return rejected(res, 500, "Unknown", "relayer error");
    }
  }

  /** Amounts in raw collateral units (6 decimals), as strings. */
  function publicConfig() {
    const l = config.limits;
    return {
      cluster: cluster(),
      rpcUrl: env("PUBLIC_RPC_URL", conn.rpcUrl),
      programId: programId(),
      config: configPda,
      relayer: relayer.address,
      collateralMint: config.collateralMint,
      tokenProgram,
      limits: {
        intentTtl: l.intentTtl,
        maxIntentAge: envNumber("RELAYER_MAX_INTENT_AGE", 30),
        sessionMaxDuration: SESSION_MAX_DURATION,
        minDeposit: l.minDeposit.toString(),
        minWithdraw: l.minWithdraw.toString(),
        activationFee: l.activationFee.toString(),
        maxCuLimit: limits.maxCuLimit,
        maxCuPrice: limits.maxCuPrice.toString(),
      },
      markets: [...markets.values()]
        .sort((a, b) => a.data.id - b.data.id)
        .map((m) => ({
          id: m.data.id,
          address: m.address,
          symbol: marketInfo(m.data.id)?.name ?? String(m.data.id),
          feedId: m.feedId,
          priceAccount: m.priceAccount,
          maxLeverage: m.data.config.maxLeverage,
          liqBufferBps: m.data.config.liqBufferBps,
          maxConfBps: m.data.config.maxConfBps,
          minMargin: m.data.risk.minMargin.toString(),
          minNotional: m.data.risk.minNotional.toString(),
          maxNotional: (m.data.risk.maxNotional > 0n && m.data.risk.maxNotional < m.data.config.maxNotional ? m.data.risk.maxNotional : m.data.config.maxNotional).toString(),
          longOiCap: m.data.risk.longOiCap.toString(),
          shortOiCap: m.data.risk.shortOiCap.toString(),
          listed: !m.data.retired,
        })),
      chainTime: Math.floor(Date.now() / 1000),
      tradingPaused: config.tradingPaused,
    };
  }

  // ---------------------------------------------------------------- chain state, heartbeat, health
  let lamports: bigint | undefined;
  let lastHeartbeat: { at: number; signature: string } | undefined;
  const minLamports = BigInt(envNumber("RELAYER_MIN_LAMPORTS", 50_000_000));
  const heartbeatMargin = BigInt(envNumber("HEARTBEAT_MARGIN_SECONDS", 6 * 3600));
  async function watch() {
    try {
      [config, lamports] = await Promise.all([readConfig(rpc), rpc.getBalance(relayer.address).send().then((r) => r.value)]);
      await loadMarkets();
      const plan = heartbeatPlan({ now: BigInt(Math.floor(Date.now() / 1000)), lastActivity: config.lastExecutorActivity, escapeDelay: BigInt(config.limits.escapeDelay), margin: heartbeatMargin });
      if (plan.due && config.executor === relayer.address) {
        const signature = await send([await getHeartbeatInstructionAsync({ executor: relayer, config: configPda })]);
        lastHeartbeat = { at: Date.now(), signature };
        console.log(`[heartbeat] ${signature}`);
      }
    } catch (e) {
      console.error(`[watch] ${safeError(e)}`);
    }
  }
  const watcher = setInterval(watch, 10_000);

  function health() {
    const problems: string[] = [];
    const now = Date.now() / 1000;
    for (const m of markets.values()) {
      const u = feed.store.latest(m.feedId);
      if (!marketInfo(m.data.id)?.equity && (!u || now - u.publishTime > envNumber("PRICE_STALE_SECONDS", 5))) problems.push(`market ${m.data.id} price is stale`);
    }
    if (lamports !== undefined && lamports < minLamports) problems.push(`low SOL in the relayer (${Number(lamports) / 1e9})`);
    if (config.executor !== relayer.address) problems.push("the relayer is not the program's executor");
    const idle = now - Number(config.lastExecutorActivity);
    if (idle > config.limits.escapeDelay * 0.8) problems.push(`${(idle / 3600).toFixed(1)} h without executor activity`);
    return { ok: problems.length === 0, problems, cluster: cluster(), relayer: relayer.address, sol: lamports === undefined ? null : Number(lamports) / 1e9, tradingPaused: config.tradingPaused, lastSentAt: new Date(lastSentAt).toISOString(), lastHeartbeat: lastHeartbeat ?? null };
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    if (req.method === "OPTIONS") return json(res, 204, null);
    if (!ipLimiter.allow(clientIp(req))) return rejected(res, 429, "RateLimited", "too many requests from this IP");
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    if (req.method === "POST" && path === "/tx") return submit(req, res);
    if (req.method === "GET" && path === "/config") return json(res, 200, publicConfig());
    if (req.method === "GET" && path === "/health") {
      const h = health();
      return json(res, h.ok ? 200 : 503, h);
    }
    if (req.method === "POST" && path === "/faucet") {
      if (!faucet) return fail(res, 404, "NotFound", "no faucet on this cluster");
      try {
        const { address: wallet } = JSON.parse(await readBody(req, 1_024)) as { address?: unknown };
        return json(res, 200, await faucet(wallet, clientIp(req)));
      } catch (e) {
        if (e instanceof FaucetError) return fail(res, e.status, e.code, e.message);
        console.error(`[faucet] ${safeError(e)}`);
        return fail(res, 500, "Unknown", "faucet error");
      }
    }
    fail(res, 404, "NotFound", "not found");
  }

  const server = createServer((req, res) => {
    route(req, res).catch((e) => {
      console.error(`[http] ${safeError(e)}`);
      if (!res.headersSent) fail(res, 500, "Unknown", "relayer error");
      else res.end();
    });
  });
  server.headersTimeout = 10_000;
  // Long enough for a Pyth post plus confirmation.
  server.requestTimeout = 90_000;
  startDeadManPing("relayer", () => health().ok);
  server.listen(port, process.env.HOST ?? "127.0.0.1", () => console.log(`[relayer] ${cluster()} on http://localhost:${port} · ${relayer.address}`));
  installProcessHandlers("relayer", async () => {
    clearInterval(watcher);
    server.close();
    await feed.stop();
  });
}
