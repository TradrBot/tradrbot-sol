/**
 * Price history for the app's chart.
 * - Candles: from Pyth's history endpoint (TradingView format), fetched on demand and cached a few seconds.
 * - Ticks: the last seconds this service already holds in memory, from the same Hermes stream as the websocket.
 */

export const INTERVALS = {
  "1m": { seconds: 60, resolution: "1" },
  "5m": { seconds: 300, resolution: "5" },
  "15m": { seconds: 900, resolution: "15" },
  "1h": { seconds: 3600, resolution: "60" },
  "4h": { seconds: 14_400, resolution: "240" },
  "1d": { seconds: 86_400, resolution: "1D" },
} as const;
export type Interval = keyof typeof INTERVALS;

export const MAX_CANDLES = 500;
export const MAX_TICK_SECONDS = 300;

export type Candle = { t: number; o: number; h: number; l: number; c: number };

export type HistoryQuery =
  | { kind: "candles"; market: number; interval: Interval; from: number; to: number }
  | { kind: "ticks"; market: number; from: number };

/** Validates `GET /history` params; throws an Error whose message is the 400 body. */
export function parseHistoryQuery(params: URLSearchParams, marketIds: readonly number[], now = Math.floor(Date.now() / 1000)): HistoryQuery {
  const market = Number(params.get("market"));
  if (!params.has("market") || !marketIds.includes(market)) throw new Error(`market must be one of: ${marketIds.join(", ")}`);

  const interval = params.get("interval") ?? "";
  const from = Number(params.get("from"));
  if (!params.has("from") || !Number.isInteger(from) || from < 0) throw new Error("from must be an integer (Unix seconds)");

  if (interval === "tick") return { kind: "ticks", market, from: Math.max(from, now - MAX_TICK_SECONDS) };

  if (!(interval in INTERVALS)) throw new Error(`interval must be one of: ${[...Object.keys(INTERVALS), "tick"].join(", ")}`);
  const rawTo = params.has("to") ? Number(params.get("to")) : now;
  if (!Number.isInteger(rawTo) || rawTo <= from) throw new Error("to must be an integer greater than from");

  // Range aligned to the interval grid: requests share a few cache keys (nobody can force a new Pyth request by moving
  // a second). `to` never past the open candle; at most MAX_CANDLES, the newest.
  const step = INTERVALS[interval as Interval].seconds;
  const to = Math.ceil(Math.min(rawTo, now + step) / step) * step;
  const start = Math.floor(Math.max(from, to - MAX_CANDLES * step) / step) * step;
  return { kind: "candles", market, interval: interval as Interval, from: start, to };
}

type PythHistory = { s: string; t?: number[]; o?: number[]; h?: number[]; l?: number[]; c?: number[]; errmsg?: string };

/** Pyth columns → candles, oldest first, only inside [from, to]. */
export function toCandles(r: PythHistory, from: number, to: number, step: number): Candle[] {
  if (r.s === "no_data") return [];
  if (r.s !== "ok") throw new Error(`Pyth: ${r.errmsg ?? r.s}`);
  if (!r.t) return [];
  return r.t
    .map((t, i) => ({ t, o: r.o![i]!, h: r.h![i]!, l: r.l![i]!, c: r.c![i]! }))
    .filter((c) => c.t + step > from && c.t <= to)
    .sort((a, b) => a.t - b.t)
    .slice(-MAX_CANDLES);
}

/** Not sent to Pyth because the global cap was hit: the server answers 503, not 502. */
export class UpstreamBusy extends Error {}

/**
 * Candles from Pyth with a short cache (many browsers ask the same) and a GLOBAL request cap: a per-IP limit is not
 * enough against many IPs, and if Pyth throttles the key everything sharing it loses prices.
 */
export function createCandleSource({
  url = process.env.PYTH_HISTORY_URL ?? "https://benchmarks.pyth.network/v1/shims/tradingview/history",
  // Ideally its own key: if someone abuses /history and Pyth throttles it, the relayer and liquidator streams go on.
  apiKey = process.env.PYTH_HISTORY_API_KEY || process.env.HERMES_API_KEY,
  cacheMs = Number(process.env.HISTORY_CACHE_MS ?? 5000),
  maxPerSecond = Number(process.env.HISTORY_UPSTREAM_PER_SECOND ?? 5),
  burst = Number(process.env.HISTORY_UPSTREAM_BURST ?? 20),
  now = Date.now,
}: { url?: string; apiKey?: string; cacheMs?: number; maxPerSecond?: number; burst?: number; now?: () => number } = {}) {
  const cache = new Map<string, { at: number; candles: Promise<Candle[]> }>();
  let tokens = burst;
  let refilledAt = now();
  const takeToken = () => {
    const t = now();
    tokens = Math.min(burst, tokens + ((t - refilledAt) / 1000) * maxPerSecond);
    refilledAt = t;
    if (tokens < 1) return false;
    tokens -= 1;
    return true;
  };

  return async function candles(symbol: string, interval: Interval, from: number, to: number): Promise<Candle[]> {
    const { seconds, resolution } = INTERVALS[interval];
    const key = `${symbol}|${interval}|${Math.floor(from / seconds)}|${Math.floor(to / seconds)}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < cacheMs) return hit.candles;
    if (!takeToken()) throw new UpstreamBusy("Pyth request cap reached");

    const query = new URLSearchParams({ symbol, resolution, from: String(from), to: String(to) });
    const get = (key: string | undefined) => fetch(`${url}?${query}`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(10_000) });
    const candles = get(apiKey).then(async (first) => {
      // The main key rejected (expired, revoked): the fallback key, if there is one, answers instead.
      const fallbackKey = process.env.HERMES_FALLBACK_API_KEY;
      const res = (first.status === 401 || first.status === 403) && fallbackKey ? await get(fallbackKey) : first;
      if (!res.ok) throw new Error(`Pyth answered ${res.status}`);
      return toCandles((await res.json()) as PythHistory, from, to, seconds);
    });
    cache.set(key, { at: Date.now(), candles });
    candles.catch(() => cache.delete(key));
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return candles;
  };
}
