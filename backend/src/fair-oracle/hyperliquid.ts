import WebSocket from "ws";

export type HlMidCallback = (coin: string, midUsd: number) => void;

export type HlStreamOptions = {
  coins: readonly string[];
  wsUrl?: string;
  infoUrl?: string;
  onMid: HlMidCallback;
  onStatus?: (status: string) => void;
};

/**
 * Streams live mid prices from Hyperliquid (`allMids` WebSocket + REST seed/fallback).
 * Public API — requires zero API keys.
 */
export function startHyperliquidStream({
  coins,
  wsUrl = process.env.HYPERLIQUID_WS_URL ?? "wss://api.hyperliquid.xyz/ws",
  infoUrl = process.env.HYPERLIQUID_INFO_URL ?? "https://api.hyperliquid.xyz/info",
  onMid,
  onStatus = () => {},
}: HlStreamOptions) {
  const wanted = new Set(coins.map((c) => c.toUpperCase()));
  const latest = new Map<string, { usd: number; at: number }>();
  let stopped = false;
  let ws: WebSocket | undefined;
  let retryMs = 500;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let pingTimer: NodeJS.Timeout | undefined;
  let staleTimer: NodeJS.Timeout | undefined;

  const emitMids = (mids: Record<string, string> | undefined) => {
    if (!mids || typeof mids !== "object") return;
    const now = Date.now();
    for (const coin of wanted) {
      const raw = mids[coin];
      if (!raw) continue;
      const usd = Number(raw);
      if (!Number.isFinite(usd) || usd <= 0) continue;
      latest.set(coin, { usd, at: now });
      onMid(coin, usd);
    }
  };

  async function pollRest() {
    try {
      const res = await fetch(infoUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "allMids" }),
        signal: AbortSignal.timeout(6_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      emitMids((await res.json()) as Record<string, string>);
    } catch (e) {
      onStatus(`REST allMids fallback error: ${(e as Error).message}`);
    }
  }

  function touchWatchdog() {
    clearTimeout(staleTimer);
    staleTimer = setTimeout(() => {
      onStatus("WS idle > 12s, reconnecting & polling REST");
      void pollRest();
      ws?.terminate();
    }, 12_000);
    staleTimer.unref?.();
  }

  function connect() {
    if (stopped) return;
    ws = new WebSocket(wsUrl);

    ws.on("open", () => {
      retryMs = 500;
      onStatus("connected to Hyperliquid WS");
      touchWatchdog();
      ws?.send(JSON.stringify({ method: "subscribe", subscription: { type: "allMids" } }));
      clearInterval(pingTimer);
      pingTimer = setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ method: "ping" }));
      }, 25_000);
      pingTimer.unref?.();
    });

    ws.on("message", (raw) => {
      touchWatchdog();
      try {
        const msg = JSON.parse(raw.toString()) as { channel?: string; data?: { mids?: Record<string, string> } };
        if (msg.channel === "allMids" && msg.data?.mids) emitMids(msg.data.mids);
      } catch {
        // ignore malformed frames
      }
    });

    ws.on("error", (err) => {
      onStatus(`WS error: ${err.message}`);
    });

    ws.on("close", () => {
      clearInterval(pingTimer);
      clearTimeout(staleTimer);
      if (stopped) return;
      onStatus(`WS closed, retrying in ${retryMs} ms`);
      reconnectTimer = setTimeout(connect, retryMs);
      reconnectTimer.unref?.();
      retryMs = Math.min(retryMs * 2, 10_000);
    });
  }

  // Immediate REST seed on boot so we have prices within ~200ms before the first WS frame arrives.
  void pollRest();
  connect();

  // Safety net: if WS ever stalls for >4s, poll REST so oracle ticks never go stale.
  const backupInterval = setInterval(() => {
    const now = Date.now();
    const anyStale = [...wanted].some((c) => {
      const last = latest.get(c);
      return !last || now - last.at > 4_000;
    });
    if (anyStale) void pollRest();
  }, 3_000);
  backupInterval.unref?.();

  return {
    latest: (coin: string) => latest.get(coin.toUpperCase()),
    stop: async () => {
      stopped = true;
      clearTimeout(reconnectTimer);
      clearTimeout(staleTimer);
      clearInterval(pingTimer);
      clearInterval(backupInterval);
      ws?.terminate();
    },
  };
}

export type HlCandle = { t: number; o: number; h: number; l: number; c: number };

const HL_INTERVAL_MAP: Record<string, string> = {
  "1": "1m",
  "5": "5m",
  "15": "15m",
  "60": "1h",
  "240": "4h",
  "1D": "1d",
};

/** Backfills historical OHLC candles from Hyperliquid for pre-boot chart history (zero Pyth API key required). */
export async function fetchHyperliquidCandles(
  coin: string,
  pythResolution: string,
  fromSec: number,
  toSec: number,
  infoUrl = process.env.HYPERLIQUID_INFO_URL ?? "https://api.hyperliquid.xyz/info",
): Promise<HlCandle[]> {
  const interval = HL_INTERVAL_MAP[pythResolution];
  if (!interval) return [];

  const res = await fetch(infoUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "candleSnapshot",
      req: {
        coin: coin.toUpperCase(),
        interval,
        startTime: fromSec * 1000,
        endTime: toSec * 1000,
      },
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`Hyperliquid candleSnapshot HTTP ${res.status}`);
  const rows = (await res.json()) as { t: number; o: string; h: string; l: string; c: string }[];
  if (!Array.isArray(rows)) return [];
  return rows.map((r) => ({
    t: Math.floor(r.t / 1000),
    o: Number(r.o),
    h: Number(r.h),
    l: Number(r.l),
    c: Number(r.c),
  }));
}
