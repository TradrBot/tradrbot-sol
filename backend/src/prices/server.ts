/**
 * Price websocket and REST for the app. The Hermes key stays here; browsers only see prices.
 * - ws://host:PORT     a "snapshot" on connect, then a "price" per new print
 * - GET /prices        latest prices
 * - GET /history       candles (1m…1d, from Pyth) or ticks of the last 300 s
 * - GET /health        200 if every crypto price is fresh, 503 otherwise
 * Same messages as the EVM service. Equities add `marketOpen`, `previousClose`, `source` and `preview` (not listed
 * on-chain yet).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { WebSocket, WebSocketServer } from "ws";

import { envNumber, MARKETS, type MarketInfo } from "../shared/config.js";
import { clientIp, fail, json, RateLimiter } from "../shared/http.js";
import { installProcessHandlers, safeError, startDeadManPing } from "../shared/process.js";
import { allMarkets, connect } from "../shared/solana.js";
import { createCandleSource, MAX_TICK_SECONDS, parseHistoryQuery, UpstreamBusy, type Candle } from "./history.js";
import { marketPriceFeed } from "./hermes.js";
import type { PriceUpdate } from "./store.js";

/** Pyth publishes equities in extended hours; no new print for this long means the market is closed. */
const EQUITY_OPEN_SECONDS = 120;

export function previousCloseFrom(daily: Candle[], now = Date.now() / 1000): number | null {
  const today = Math.floor(now / 86_400) * 86_400;
  return daily.filter((c) => c.t < today && Number.isFinite(c.c) && c.c > 0).at(-1)?.c ?? null;
}

export async function startPrices() {
  const port = envNumber("PRICES_PORT", envNumber("PORT", 8090));
  const staleSeconds = envNumber("PRICE_STALE_SECONDS", 5);
  const maxClients = envNumber("PRICES_MAX_CLIENTS", 2000);
  const maxClientsPerIp = envNumber("PRICES_MAX_CLIENTS_PER_IP", 20);
  const MAX_BUFFERED = 1_000_000;
  const byFeed = new Map(MARKETS.map((m) => [m.feedId, m]));
  const previousClose = new Map<number, number | null>();
  const candles = createCandleSource();
  const symbol = (m: MarketInfo) => `${m.equity ? "Equity.US" : "Crypto"}.${m.name}`;

  // Listed = a Market account exists and isn't retired. Off-chain only, so a failing RPC never stops the prices.
  const { rpc } = connect();
  let listed = new Set<number>();
  const refreshListed = () =>
    allMarkets(rpc)
      .then((ms) => (listed = new Set(ms.filter((m) => !m.data.retired).map((m) => m.data.id))))
      .catch((e) => console.error(`[prices] markets: ${safeError(e)}`));
  void refreshListed();
  setInterval(refreshListed, 60_000).unref();

  function message(m: MarketInfo, u: PriceUpdate) {
    const base = { market: m.id, name: m.name, price: u.price.toString(), conf: u.conf.toString(), expo: u.expo, publishTime: u.publishTime, usd: Number(u.price) * 10 ** u.expo };
    if (!m.equity) return { ...base, preview: false };
    const marketOpen = Date.now() / 1000 - u.publishTime <= EQUITY_OPEN_SECONDS;
    return { ...base, marketOpen, previousClose: previousClose.get(m.id) ?? null, source: "pyth", preview: !listed.has(m.id) };
  }

  let hermesStatus = "connecting";
  const feed = marketPriceFeed({
    historySeconds: MAX_TICK_SECONDS,
    onStatus: (s) => {
      hermesStatus = s;
      console.log(`[hermes] ${s}`);
    },
    onUpdate: (u) => {
      const m = byFeed.get(u.feedId);
      if (m) broadcast(JSON.stringify({ type: "price", ...message(m, u) }));
    },
  });

  async function refreshPreviousCloses() {
    const now = Math.floor(Date.now() / 1000);
    for (const m of MARKETS.filter((x) => x.equity)) {
      try {
        previousClose.set(m.id, previousCloseFrom(await candles(symbol(m), "1d", now - 10 * 86_400, now), now));
      } catch (e) {
        console.error(`[prices] ${m.name} previous close: ${safeError(e)}`);
      }
    }
  }
  void refreshPreviousCloses();
  setInterval(refreshPreviousCloses, 10 * 60_000).unref();

  const snapshot = () => MARKETS.flatMap((m) => {
    const u = feed.store.latest(m.feedId);
    return u ? [message(m, u)] : [];
  });

  function health() {
    const now = Date.now() / 1000;
    // Equities don't count: off-hours they don't move.
    const prices = MARKETS.filter((m) => !m.equity).map((m) => {
      const u = feed.store.latest(m.feedId);
      const age = u ? now - u.publishTime : null;
      return { name: m.name, ageSeconds: age === null ? null : Number(age.toFixed(1)), stale: age === null || age > staleSeconds };
    });
    return { ok: prices.every((p) => !p.stale), clients: wss.clients.size, hermes: hermesStatus, prices };
  }

  async function history(params: URLSearchParams, res: ServerResponse) {
    let q;
    try {
      q = parseHistoryQuery(params, MARKETS.map((m) => m.id));
    } catch (e) {
      return fail(res, 400, "INVALID_REQUEST", (e as Error).message);
    }
    const m = MARKETS.find((x) => x.id === q.market)!;
    const extra = m.equity ? { preview: !listed.has(m.id) } : {};
    if (q.kind === "ticks") {
      const ticks = feed.store.since(m.feedId, q.from).map((u) => ({ t: u.publishTime * 1000, usd: Number(u.price) * 10 ** u.expo }));
      return json(res, 200, { market: m.id, name: m.name, ...extra, ticks });
    }
    try {
      const list = await candles(symbol(m), q.interval, q.from, q.to);
      return json(res, 200, { market: m.id, name: m.name, interval: q.interval, ...extra, ...(m.equity ? { source: "pyth" } : {}), candles: list });
    } catch (e) {
      if (e instanceof UpstreamBusy) return fail(res, 503, "BUSY", "history is busy right now, try again in a few seconds");
      console.error(`[history] ${safeError(e)}`);
      return fail(res, 502, "UPSTREAM_ERROR", "could not fetch history from Pyth");
    }
  }

  const ipLimiter = new RateLimiter(envNumber("PRICES_IP_BURST", 30), envNumber("PRICES_IP_PER_SECOND", 10));
  async function route(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    // /history may cost a Pyth request: it counts more.
    if (!ipLimiter.allow(clientIp(req), path === "/history" ? 3 : 1)) return fail(res, 429, "RATE_LIMITED", "too many requests");
    if (path === "/prices") return json(res, 200, snapshot());
    if (path === "/history") return history(url.searchParams, res);
    if (path === "/health") {
      const h = health();
      return json(res, h.ok ? 200 : 503, h);
    }
    fail(res, 404, "NOT_FOUND", "not found");
  }

  const server = createServer((req, res) => {
    route(req, res).catch((e) => {
      console.error(`[http] ${safeError(e)}`);
      if (!res.headersSent) fail(res, 400, "INVALID_REQUEST", "invalid request");
      else res.end();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;

  // Listen-only websocket: small inbound frames, global and per-IP caps, dead connections dropped on missed pongs.
  const awaitingPong = new WeakMap<WebSocket, boolean>();
  const perIp = new Map<string, number>();
  const wss = new WebSocketServer({ server, maxPayload: 1024 });
  wss.on("connection", (ws, req) => {
    const ip = clientIp(req);
    if (wss.clients.size > maxClients || (perIp.get(ip) ?? 0) >= maxClientsPerIp) return ws.close(1013, "too many connections");
    perIp.set(ip, (perIp.get(ip) ?? 0) + 1);
    ws.on("close", () => {
      const n = (perIp.get(ip) ?? 1) - 1;
      if (n <= 0) perIp.delete(ip);
      else perIp.set(ip, n);
    });
    ws.on("error", () => ws.terminate());
    ws.on("pong", () => awaitingPong.set(ws, false));
    ws.send(JSON.stringify({ type: "snapshot", prices: snapshot() }));
  });
  const pinger = setInterval(() => {
    for (const ws of wss.clients) {
      if (awaitingPong.get(ws)) ws.terminate();
      else {
        awaitingPong.set(ws, true);
        ws.ping();
      }
    }
  }, 30_000);

  function broadcast(data: string) {
    for (const client of wss.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (client.bufferedAmount > MAX_BUFFERED) client.terminate();
      else client.send(data);
    }
  }

  startDeadManPing("prices", () => health().prices.some((p) => p.ageSeconds !== null && p.ageSeconds < 60));
  server.listen(port, process.env.HOST ?? "127.0.0.1", () => console.log(`[prices] ws://localhost:${port}`));
  installProcessHandlers("prices", async () => {
    clearInterval(pinger);
    wss.close();
    server.close();
    await feed.stop();
  });
}
