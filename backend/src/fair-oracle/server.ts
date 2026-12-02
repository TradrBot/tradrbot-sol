/**
 * Fair oracle for the Solana program: signs (ed25519) the median of public venue prices, which `post_price` verifies
 * on-chain. A port of `backend/fair-oracle` of the EVM repo: same venues, same median rule, same Hermes-compatible
 * routes, so `prices`, `relayer` and `keepers` use it by pointing HERMES_URL / PYTH_HISTORY_URL here.
 *
 * No weights, no offset, no randomness, no admin API, no way to set a price by hand. GET /audit shows every venue's
 * quote behind the last signed price, so anyone can check it.
 *
 * Events carry `"signed": "ed25519"` and one base64 signature per parsed feed (same order), instead of Pyth's VAA.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { env, envNumber, MARKETS, programId } from "../shared/config.js";
import { clientIp, fail, json, RateLimiter } from "../shared/http.js";
import { installProcessHandlers, safeError, startDeadManPing } from "../shared/process.js";
import { OracleCandleBook } from "./candles.js";
import { fairConfigFromEnv, fairPrice, type FairPrice } from "./median.js";
import { loadOracleSigner, quantizePrice, signedPriceMessage } from "./signer.js";
import { parseConfiguredSources, startMultiSourceFeed } from "./sources.js";

type Snapshot = { feedId: string; publishTime: number; fair: FairPrice; priceE8: bigint; confE8: bigint; expo: number; signature: string };
type Subscriber = { res: ServerResponse; feeds: Set<string> | null };

export async function startFairOracle() {
  const port = envNumber("ORACLE_PORT", envNumber("PORT", 8089));
  const tickIntervalMs = envNumber("ORACLE_TICK_MS", 400);
  const minEmitGapMs = envNumber("ORACLE_MIN_EMIT_MS", 180);
  const staleSeconds = envNumber("PRICE_STALE_SECONDS", 5);
  const fairCfg = fairConfigFromEnv();
  const program = programId();
  const signer = await loadOracleSigner(env("ORACLE_SIGNER_KEYPAIR"));

  const allowedCoins = new Set(env("ORACLE_COINS", "BTC,ETH").split(",").map((s) => s.trim().toUpperCase()).filter(Boolean));
  const markets = MARKETS.filter((m) => !m.equity)
    .map((m) => ({ name: m.name, coin: m.name.replace(/\/USD$/i, "").toUpperCase(), feedId: m.feedId.toLowerCase() }))
    .filter((m) => allowedCoins.has(m.coin));
  if (markets.length === 0) throw new Error(`no market matches ORACLE_COINS (${[...allowedCoins].join(",")})`);
  const byCoin = new Map(markets.map((m) => [m.coin, m]));
  const byFeed = new Map(markets.map((m) => [m.feedId, m]));
  const sourceIds = parseConfiguredSources();
  if (sourceIds.length < fairCfg.minSources) throw new Error(`ORACLE_SOURCES has ${sourceIds.length} venues; FAIR_MIN_SOURCES needs ${fairCfg.minSources}`);
  const candles = new OracleCandleBook();

  const latest = new Map<string, Snapshot>();
  const subscribers = new Set<Subscriber>();
  let lastEmitAt = 0;
  let signing = false;
  let pendingEmit = false;

  function hermesEvent(feeds: Set<string> | null) {
    const snaps = [...latest.values()].filter((s) => !feeds || feeds.has(s.feedId));
    if (snaps.length === 0) return null;
    return {
      signed: "ed25519" as const,
      signer: signer.address,
      binary: { encoding: "base64" as const, data: snaps.map((s) => s.signature) },
      parsed: snaps.map((s) => ({ id: s.feedId, price: { price: s.priceE8.toString(), conf: s.confE8.toString(), expo: s.expo, publish_time: s.publishTime } })),
    };
  }

  async function emitTick(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - lastEmitAt < minEmitGapMs) return;
    if (signing) {
      pendingEmit = true;
      return;
    }
    signing = true;
    try {
      const publishTime = Math.floor(now / 1000);
      let any = false;
      for (const m of markets) {
        const fair = fairPrice(sourceIds, feed.quotesFor(m.coin), now, fairCfg);
        if (!fair) {
          latest.delete(m.feedId); // not enough live venues: sign nothing, so on-chain it goes stale
          continue;
        }
        const q = quantizePrice(fair.usd, fair.confBps);
        const sig = await signer.sign(signedPriceMessage(program, { feedId: m.feedId, price: q.priceE8, conf: q.confE8, expo: q.expo, publishTime: BigInt(publishTime) }));
        latest.set(m.feedId, { feedId: m.feedId, publishTime, fair, priceE8: q.priceE8, confE8: q.confE8, expo: q.expo, signature: Buffer.from(sig).toString("base64") });
        candles.record(m.coin, publishTime, fair.usd);
        any = true;
      }
      if (!any) return;
      lastEmitAt = now;
      for (const sub of subscribers) {
        const ev = hermesEvent(sub.feeds);
        if (ev && !sub.res.write(`data: ${JSON.stringify(ev)}\n\n`)) {
          subscribers.delete(sub);
          sub.res.end();
        }
      }
    } catch (e) {
      console.error(`[fair-oracle] tick error: ${safeError(e)}`);
    } finally {
      signing = false;
      if (pendingEmit) {
        pendingEmit = false;
        void emitTick(true);
      }
    }
  }

  const feed = startMultiSourceFeed({
    coins: markets.map((m) => m.coin),
    sources: sourceIds,
    onStatus: (src, s) => {
      if (s === "connected" || s.startsWith("WS error") || s.startsWith("REST fallback")) console.log(`[fair-oracle:${src}] ${s}`);
    },
    onQuote: (coin) => {
      if (byCoin.has(coin)) void emitTick(false);
    },
  });
  const ticker = setInterval(() => void emitTick(false), tickIntervalMs);
  ticker.unref?.();
  const keepAlive = setInterval(() => {
    for (const sub of subscribers) sub.res.write(": keepalive\n\n");
  }, 10_000);
  keepAlive.unref?.();

  const requestedFeeds = (params: URLSearchParams): Set<string> | null => {
    const ids = [...params.getAll("ids[]"), ...params.getAll("ids")].map((id) => id.replace(/^0x/, "").toLowerCase());
    return ids.length > 0 ? new Set(ids) : null;
  };

  function health() {
    const nowSec = Date.now() / 1000;
    const feeds = markets.map((m) => {
      const s = latest.get(m.feedId);
      const age = s ? nowSec - s.publishTime : null;
      return { market: m.name, ageSeconds: age === null ? null : Number(age.toFixed(1)), venues: s?.fair.used ?? 0, stale: age === null || age > staleSeconds };
    });
    return { ok: feeds.every((f) => !f.stale), program, signer: signer.address, sources: feed.statuses(), subscribers: subscribers.size, feeds };
  }

  function audit() {
    return {
      rule: `median of venues quoted in the last ${fairCfg.maxAgeMs} ms, leaving out any more than ${fairCfg.maxOutlierBps} bps from the median; at least ${fairCfg.minSources} venues or no price`,
      signer: signer.address,
      program,
      markets: markets.map((m) => {
        const s = latest.get(m.feedId);
        return { market: m.name, feedId: m.feedId, publishTime: s?.publishTime ?? null, priceUsd: s?.fair.usd ?? null, confBps: s ? Number(s.fair.confBps.toFixed(2)) : null, venues: s?.fair.sources ?? [] };
      }),
    };
  }

  const ipLimiter = new RateLimiter(envNumber("ORACLE_IP_BURST", 100), envNumber("ORACLE_IP_PER_SECOND", 30));

  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, OPTIONS", "access-control-allow-headers": "content-type" });
      return res.end();
    }
    if (req.method !== "GET") return fail(res, 405, "METHOD_NOT_ALLOWED", "read-only service");
    if (!ipLimiter.allow(clientIp(req))) return fail(res, 429, "RATE_LIMITED", "too many requests");

    if (path === "/v2/updates/price/stream") {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache, no-transform", connection: "keep-alive", "access-control-allow-origin": "*" });
      res.write(": connected\n\n");
      const sub: Subscriber = { res, feeds: requestedFeeds(url.searchParams) };
      subscribers.add(sub);
      req.on("close", () => subscribers.delete(sub));
      const initial = hermesEvent(sub.feeds);
      if (initial) res.write(`data: ${JSON.stringify(initial)}\n\n`);
      return;
    }
    if (path === "/v2/updates/price/latest") {
      const feeds = requestedFeeds(url.searchParams);
      if (feeds && ![...feeds].some((id) => byFeed.has(id))) return fail(res, 403, "FEED_NOT_ENTITLED", "feed not served by this oracle");
      const ev = hermesEvent(feeds);
      return ev ? json(res, 200, ev) : fail(res, 503, "WARMING_UP", "not enough live venues yet");
    }
    if (path === "/history" || path === "/v1/fixed_rate@1000ms/history") {
      const symbol = url.searchParams.get("symbol") ?? "";
      const resolution = url.searchParams.get("resolution") ?? "";
      const from = Number(url.searchParams.get("from"));
      const to = Number(url.searchParams.get("to"));
      if (!symbol || !resolution || !Number.isFinite(from) || !Number.isFinite(to)) return json(res, 400, { s: "error", errmsg: "missing symbol, resolution, from, or to" });
      return json(res, 200, await candles.queryUdf(symbol, resolution, from, to));
    }
    if (path === "/audit") return json(res, 200, audit());
    if (path === "/health") {
      const h = health();
      return json(res, h.ok ? 200 : 503, h);
    }
    fail(res, 404, "NOT_FOUND", "not found");
  }

  const server = createServer((req, res) => {
    route(req, res).catch((e) => {
      console.error(`[fair-oracle:http] ${safeError(e)}`);
      if (!res.headersSent) fail(res, 500, "INTERNAL_ERROR", "oracle server error");
      else res.end();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 0; // SSE streams stay open

  startDeadManPing("fair-oracle", () => health().ok);
  const host = process.env.HOST ?? "127.0.0.1";
  server.listen(port, host, () => {
    console.log(`Fair oracle on http://${host}:${port} · signer ${signer.address} · markets ${markets.map((m) => m.coin).join(", ")} · venues ${sourceIds.join(", ")} · min ${fairCfg.minSources}`);
  });

  installProcessHandlers("fair-oracle", async () => {
    clearInterval(ticker);
    clearInterval(keepAlive);
    for (const sub of subscribers) sub.res.end();
    subscribers.clear();
    server.close();
    await feed.stop();
  });
}
