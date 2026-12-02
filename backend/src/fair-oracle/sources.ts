// Venue connectors, copied from ../oracle/src/sources.ts (Hyperliquid, Coinbase, Binance, Kraken, OKX, Bitstamp).
// Only the live-quote plumbing is kept: the random-weight composite is replaced by the plain median in median.ts.
import WebSocket from "ws";

export type PriceSourceId = "hyperliquid" | "coinbase" | "binance" | "kraken" | "okx" | "bitstamp";

export const ALL_PRICE_SOURCES: readonly PriceSourceId[] = ["hyperliquid", "coinbase", "binance", "kraken", "okx", "bitstamp"];

export type SourceQuote = {
  source: PriceSourceId;
  usd: number;
  at: number;
};
// ---------------------------------------------------------------- Live 6-Venue CEX + DEX Stream Manager

export type MultiSourceStreamOptions = {
  coins: readonly string[];
  sources?: readonly PriceSourceId[];
  onQuote: (coin: string, quote: SourceQuote) => void;
  onStatus?: (source: PriceSourceId, status: string) => void;
};

type ConnectorSpec = {
  id: PriceSourceId;
  wsUrl: (coins: readonly string[]) => string;
  pingMs?: number;
  pingPayload?: () => string;
  onOpen?: (ws: WebSocket, coins: readonly string[]) => void;
  onMessage: (raw: string, coins: ReadonlySet<string>, emit: (coin: string, usd: number) => void) => void;
  pollRest: (coins: readonly string[], emit: (coin: string, usd: number) => void) => Promise<void>;
};

const KRAKEN_REST_MAP: Record<string, string> = { BTC: "XBT" };

function krakenRestKey(coin: string): string {
  return KRAKEN_REST_MAP[coin] ?? coin;
}

const CONNECTORS: Record<PriceSourceId, ConnectorSpec> = {
  // 1. Hyperliquid (DEX Perp — sub-second BBO + allMids + REST fallback)
  hyperliquid: {
    id: "hyperliquid",
    wsUrl: () => process.env.HYPERLIQUID_WS_URL ?? "wss://api.hyperliquid.xyz/ws",
    pingMs: 25_000,
    pingPayload: () => JSON.stringify({ method: "ping" }),
    onOpen: (ws, coins) => {
      ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "allMids" } }));
      for (const coin of coins) {
        ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "bbo", coin } }));
      }
    },
    onMessage: (raw, coins, emit) => {
      const msg = JSON.parse(raw) as {
        channel?: string;
        data?: { coin?: string; bbo?: [{ px?: string }?, { px?: string }?]; mids?: Record<string, string> };
      };
      if (msg.channel === "bbo" && msg.data?.coin && coins.has(msg.data.coin.toUpperCase())) {
        const bid = Number(msg.data.bbo?.[0]?.px);
        const ask = Number(msg.data.bbo?.[1]?.px);
        if (bid > 0 && ask > 0) emit(msg.data.coin.toUpperCase(), (bid + ask) / 2);
      } else if (msg.channel === "allMids" && msg.data?.mids) {
        for (const coin of coins) {
          const usd = Number(msg.data.mids[coin]);
          if (usd > 0) emit(coin, usd);
        }
      }
    },
    pollRest: async (coins, emit) => {
      const url = process.env.HYPERLIQUID_INFO_URL ?? "https://api.hyperliquid.xyz/info";
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "allMids" }),
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const mids = (await res.json()) as Record<string, string>;
      for (const coin of coins) {
        const usd = Number(mids[coin]);
        if (usd > 0) emit(coin, usd);
      }
    },
  },

  // 2. Coinbase Exchange (CEX USD Spot)
  coinbase: {
    id: "coinbase",
    wsUrl: () => "wss://ws-feed.exchange.coinbase.com",
    onOpen: (ws, coins) => {
      ws.send(
        JSON.stringify({
          type: "subscribe",
          product_ids: coins.map((c) => `${c}-USD`),
          channels: ["ticker"],
        }),
      );
    },
    onMessage: (raw, coins, emit) => {
      const msg = JSON.parse(raw) as { type?: string; product_id?: string; best_bid?: string; best_ask?: string; price?: string };
      if (msg.type !== "ticker" || !msg.product_id) return;
      const coin = msg.product_id.split("-")[0]?.toUpperCase() ?? "";
      if (!coins.has(coin)) return;
      const bid = Number(msg.best_bid);
      const ask = Number(msg.best_ask);
      const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : Number(msg.price);
      if (mid > 0) emit(coin, mid);
    },
    pollRest: async (coins, emit) => {
      await Promise.all(
        coins.map(async (coin) => {
          const res = await fetch(`https://api.exchange.coinbase.com/products/${coin}-USD/ticker`, {
            signal: AbortSignal.timeout(6_000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const d = (await res.json()) as { bid?: string; ask?: string; price?: string };
          const bid = Number(d.bid);
          const ask = Number(d.ask);
          const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : Number(d.price);
          if (mid > 0) emit(coin, mid);
        }),
      );
    },
  },

  // 3. Binance Public Market Data Mirror (CEX USDC Spot — globally unblocked, no HTTP 451, USD-tight)
  binance: {
    id: "binance",
    wsUrl: (coins) =>
      `wss://data-stream.binance.vision/stream?streams=${coins.map((c) => `${c.toLowerCase()}usdc@bookTicker`).join("/")}`,
    onMessage: (raw, coins, emit) => {
      const msg = JSON.parse(raw) as { data?: { s?: string; b?: string; a?: string } };
      const sym = msg.data?.s?.toUpperCase();
      if (!sym || !sym.endsWith("USDC")) return;
      const coin = sym.slice(0, -4);
      if (!coins.has(coin)) return;
      const bid = Number(msg.data?.b);
      const ask = Number(msg.data?.a);
      if (bid > 0 && ask > 0) emit(coin, (bid + ask) / 2);
    },
    pollRest: async (coins, emit) => {
      const symbols = encodeURIComponent(JSON.stringify(coins.map((c) => `${c}USDC`)));
      const res = await fetch(`https://data-api.binance.vision/api/v3/ticker/bookTicker?symbols=${symbols}`, {
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const rows = (await res.json()) as { symbol?: string; bidPrice?: string; askPrice?: string }[];
      for (const r of rows) {
        const coin = r.symbol?.replace(/USDC$/i, "").toUpperCase() ?? "";
        const bid = Number(r.bidPrice);
        const ask = Number(r.askPrice);
        if (coin && bid > 0 && ask > 0) emit(coin, (bid + ask) / 2);
      }
    },
  },

  // 4. Kraken (CEX USD Spot — WS v2 + REST fallback)
  kraken: {
    id: "kraken",
    wsUrl: () => "wss://ws.kraken.com/v2",
    pingMs: 25_000,
    pingPayload: () => JSON.stringify({ method: "ping" }),
    onOpen: (ws, coins) => {
      ws.send(
        JSON.stringify({
          method: "subscribe",
          params: { channel: "ticker", symbol: coins.map((c) => `${c}/USD`) },
        }),
      );
    },
    onMessage: (raw, coins, emit) => {
      const msg = JSON.parse(raw) as { channel?: string; data?: { symbol?: string; bid?: number; ask?: number; last?: number }[] };
      if (msg.channel !== "ticker" || !Array.isArray(msg.data)) return;
      for (const row of msg.data) {
        const coin = row.symbol?.split("/")[0]?.toUpperCase() ?? "";
        if (!coins.has(coin)) continue;
        const bid = Number(row.bid);
        const ask = Number(row.ask);
        const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : Number(row.last);
        if (mid > 0) emit(coin, mid);
      }
    },
    pollRest: async (coins, emit) => {
      const pairs = coins.map((c) => `${krakenRestKey(c)}USD`).join(",");
      const res = await fetch(`https://api.kraken.com/0/public/Ticker?pair=${pairs}`, {
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { result?: Record<string, { a?: [string]; b?: [string] }> };
      if (!data.result) return;
      for (const [pairKey, row] of Object.entries(data.result)) {
        const coin = coins.find((c) => pairKey.includes(krakenRestKey(c)) || pairKey.includes(c));
        if (!coin) continue;
        const ask = Number(row.a?.[0]);
        const bid = Number(row.b?.[0]);
        if (bid > 0 && ask > 0) emit(coin, (bid + ask) / 2);
      }
    },
  },

  // 5. OKX (CEX Pure-USD Index — zero USDT peg skew)
  okx: {
    id: "okx",
    wsUrl: () => "wss://ws.okx.com:8443/ws/v5/public",
    pingMs: 25_000,
    pingPayload: () => "ping",
    onOpen: (ws, coins) => {
      ws.send(
        JSON.stringify({
          op: "subscribe",
          args: coins.map((c) => ({ channel: "index-tickers", instId: `${c}-USD` })),
        }),
      );
    },
    onMessage: (raw, coins, emit) => {
      if (raw === "pong") return;
      const msg = JSON.parse(raw) as { data?: { instId?: string; idxPx?: string }[] };
      if (!Array.isArray(msg.data)) return;
      for (const row of msg.data) {
        const coin = row.instId?.split("-")[0]?.toUpperCase() ?? "";
        if (!coins.has(coin)) continue;
        const px = Number(row.idxPx);
        if (px > 0) emit(coin, px);
      }
    },
    pollRest: async (coins, emit) => {
      const res = await fetch("https://www.okx.com/api/v5/market/index-tickers?quoteCcy=USD", {
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { data?: { instId?: string; idxPx?: string }[] };
      const wanted = new Set(coins);
      for (const row of body.data ?? []) {
        const coin = row.instId?.split("-")[0]?.toUpperCase() ?? "";
        if (!wanted.has(coin)) continue;
        const px = Number(row.idxPx);
        if (px > 0) emit(coin, px);
      }
    },
  },

  // 6. Bitstamp (CEX USD Spot — top-of-book orderbook mid)
  bitstamp: {
    id: "bitstamp",
    wsUrl: () => "wss://ws.bitstamp.net",
    pingMs: 25_000,
    pingPayload: () => JSON.stringify({ event: "bts:heartbeat" }),
    onOpen: (ws, coins) => {
      for (const coin of coins) {
        ws.send(JSON.stringify({ event: "bts:subscribe", data: { channel: `order_book_${coin.toLowerCase()}usd` } }));
      }
    },
    onMessage: (raw, coins, emit) => {
      const msg = JSON.parse(raw) as { event?: string; channel?: string; data?: { bids?: [string, string][]; asks?: [string, string][] } };
      if (msg.event !== "data" || !msg.channel) return;
      const coin = msg.channel.replace(/^order_book_/i, "").replace(/usd$/i, "").toUpperCase();
      if (!coins.has(coin)) return;
      const bid = Number(msg.data?.bids?.[0]?.[0]);
      const ask = Number(msg.data?.asks?.[0]?.[0]);
      if (bid > 0 && ask > 0) emit(coin, (bid + ask) / 2);
    },
    pollRest: async (coins, emit) => {
      await Promise.all(
        coins.map(async (coin) => {
          const res = await fetch(`https://www.bitstamp.net/api/v2/ticker/${coin.toLowerCase()}usd/`, {
            signal: AbortSignal.timeout(6_000),
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const d = (await res.json()) as { bid?: string; ask?: string; last?: string };
          const bid = Number(d.bid);
          const ask = Number(d.ask);
          const mid = bid > 0 && ask > 0 ? (bid + ask) / 2 : Number(d.last);
          if (mid > 0) emit(coin, mid);
        }),
      );
    },
  },
};

export function parseConfiguredSources(envValue = process.env.ORACLE_SOURCES): PriceSourceId[] {
  if (!envValue || !envValue.trim()) return [...ALL_PRICE_SOURCES];
  const valid = new Set<string>(ALL_PRICE_SOURCES);
  const parsed = envValue
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is PriceSourceId => valid.has(s));
  if (parsed.length === 0) {
    throw new Error(`ORACLE_SOURCES "${envValue}" matched none of: ${ALL_PRICE_SOURCES.join(", ")}`);
  }
  return [...new Set(parsed)];
}

/**
 * Starts all configured CEX + DEX price feeds in parallel with auto-reconnect, keepalive pings,
 * and automatic REST fallback if any venue's WebSocket stalls.
 */
export function startMultiSourceFeed({
  coins,
  sources = parseConfiguredSources(),
  onQuote,
  onStatus = () => {},
}: MultiSourceStreamOptions) {
  const cleanCoins = [...new Set(coins.map((c) => c.toUpperCase()))];
  const coinSet = new Set(cleanCoins);
  // coin -> source -> SourceQuote
  const quotesByCoin = new Map<string, Map<PriceSourceId, SourceQuote>>();
  for (const c of cleanCoins) quotesByCoin.set(c, new Map());

  const statuses = new Map<PriceSourceId, string>();
  const stops: (() => void)[] = [];

  for (const id of sources) {
    const spec = CONNECTORS[id];
    let stopped = false;
    let ws: WebSocket | undefined;
    let retryMs = 500;
    let reconnectTimer: NodeJS.Timeout | undefined;
    let pingTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;

    const setStatus = (s: string) => {
      statuses.set(id, s);
      onStatus(id, s);
    };

    const emit = (coin: string, usd: number) => {
      if (!Number.isFinite(usd) || usd <= 0) return;
      const key = coin.toUpperCase();
      if (!coinSet.has(key)) return;
      const quote: SourceQuote = { source: id, usd, at: Date.now() };
      quotesByCoin.get(key)!.set(id, quote);
      onQuote(key, quote);
    };

    const pollRest = async () => {
      try {
        await spec.pollRest(cleanCoins, emit);
      } catch (e) {
        setStatus(`REST fallback error: ${(e as Error).message}`);
      }
    };

    const touchIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        setStatus("WS idle > 15s, reconnecting & polling REST");
        void pollRest();
        ws?.terminate();
      }, 15_000);
      idleTimer.unref?.();
    };

    const connect = () => {
      if (stopped) return;
      setStatus("connecting");
      ws = new WebSocket(spec.wsUrl(cleanCoins));

      ws.on("open", () => {
        retryMs = 500;
        setStatus("connected");
        touchIdle();
        spec.onOpen?.(ws!, cleanCoins);
        clearInterval(pingTimer);
        if (spec.pingMs && spec.pingPayload) {
          pingTimer = setInterval(() => {
            if (ws?.readyState === WebSocket.OPEN) ws.send(spec.pingPayload!());
          }, spec.pingMs);
          pingTimer.unref?.();
        }
      });

      ws.on("message", (buf) => {
        touchIdle();
        try {
          spec.onMessage(buf.toString(), coinSet, emit);
        } catch {
          // ignore malformed frames
        }
      });

      ws.on("error", (err) => {
        setStatus(`WS error: ${err.message}`);
      });

      ws.on("close", () => {
        clearInterval(pingTimer);
        clearTimeout(idleTimer);
        if (stopped) return;
        setStatus(`reconnecting in ${retryMs}ms`);
        reconnectTimer = setTimeout(connect, retryMs);
        reconnectTimer.unref?.();
        retryMs = Math.min(retryMs * 2, 10_000);
      });
    };

    // Immediate REST seed on startup + WS stream + backup REST poll if stale > 6s.
    void pollRest();
    connect();
    const backup = setInterval(() => {
      const now = Date.now();
      const stale = cleanCoins.some((c) => {
        const q = quotesByCoin.get(c)?.get(id);
        return !q || now - q.at > 6_000;
      });
      if (stale) void pollRest();
    }, 5_000);
    backup.unref?.();

    stops.push(() => {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearTimeout(idleTimer);
      clearInterval(pingTimer);
      clearInterval(backup);
      ws?.terminate();
    });
  }

  return {
    sources,
    quotesFor: (coin: string): ReadonlyMap<PriceSourceId, SourceQuote> =>
      quotesByCoin.get(coin.toUpperCase()) ?? new Map(),
    statuses: () => Object.fromEntries(statuses),
    stop: async () => {
      for (const s of stops) s();
    },
  };
}
