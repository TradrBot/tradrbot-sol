import { fetchHyperliquidCandles, type HlCandle } from "./hyperliquid.js";

const RESOLUTIONS: Record<string, number> = {
  "1": 60,
  "5": 300,
  "15": 900,
  "60": 3_600,
  "240": 14_400,
  "1D": 86_400,
};

const MAX_BARS = 600;

/**
 * Aggregates the live fair-price ticks into OHLC candles in memory,
 * and seamlessly stitches Hyperliquid backfill candles for pre-boot timestamps.
 */
export class OracleCandleBook {
  private readonly startedAtSec = Math.floor(Date.now() / 1000);
  // coin -> resolution -> Map<bucketStartSec, HlCandle>
  private readonly live = new Map<string, Map<string, Map<number, HlCandle>>>();
  private readonly backfillCache = new Map<string, { at: number; data: Promise<HlCandle[]> }>();

  record(coin: string, publishTimeSec: number, usd: number): void {
    const symbol = coin.toUpperCase();
    let byRes = this.live.get(symbol);
    if (!byRes) {
      byRes = new Map();
      this.live.set(symbol, byRes);
    }

    for (const [res, step] of Object.entries(RESOLUTIONS)) {
      let bars = byRes.get(res);
      if (!bars) {
        bars = new Map();
        byRes.set(res, bars);
      }
      const bucket = Math.floor(publishTimeSec / step) * step;
      const cur = bars.get(bucket);
      if (!cur) {
        bars.set(bucket, { t: bucket, o: usd, h: usd, l: usd, c: usd });
        if (bars.size > MAX_BARS) {
          const oldest = bars.keys().next().value;
          if (oldest !== undefined) bars.delete(oldest);
        }
      } else {
        if (usd > cur.h) cur.h = usd;
        if (usd < cur.l) cur.l = usd;
        cur.c = usd;
      }
    }
  }

  /** Serves Pyth TradingView UDF history responses (`{ s: "ok", t, o, h, l, c }`). */
  async queryUdf(symbolParam: string, resolution: string, fromSec: number, toSec: number) {
    const step = RESOLUTIONS[resolution];
    if (!step) return { s: "error", errmsg: `Unsupported resolution ${resolution}` };

    // Accepts "Crypto.BTC/USD", "BTC/USD", or "BTC".
    const coin = symbolParam
      .replace(/^(Crypto|Equity\.US)\./i, "")
      .replace(/\/USD$/i, "")
      .toUpperCase();

    const merged = new Map<number, HlCandle>();

    // Backfill pre-boot history from Hyperliquid if requested window extends before oracle startup.
    if (fromSec < this.startedAtSec) {
      const backfillTo = Math.min(toSec, this.startedAtSec + step);
      const cacheKey = `${coin}|${resolution}|${Math.floor(fromSec / step)}|${Math.floor(backfillTo / step)}`;
      let cached = this.backfillCache.get(cacheKey);
      if (!cached || Date.now() - cached.at > 30_000) {
        const data = fetchHyperliquidCandles(coin, resolution, fromSec, backfillTo).catch(() => []);
        cached = { at: Date.now(), data };
        this.backfillCache.set(cacheKey, cached);
        if (this.backfillCache.size > 200) {
          const first = this.backfillCache.keys().next().value;
          if (first) this.backfillCache.delete(first);
        }
      }
      for (const c of await cached.data) {
        if (c.t + step > fromSec && c.t <= toSec) merged.set(c.t, { ...c });
      }
    }

    // Live oracle candles always win from boot onward (the median price that was signed).
    const liveBars = this.live.get(coin)?.get(resolution);
    if (liveBars) {
      for (const [t, c] of liveBars) {
        if (t + step > fromSec && t <= toSec) merged.set(t, { ...c });
      }
    }

    const sorted = [...merged.values()].sort((a, b) => a.t - b.t).slice(-MAX_BARS);
    if (sorted.length === 0) return { s: "no_data" };
    return {
      s: "ok",
      t: sorted.map((c) => c.t),
      o: sorted.map((c) => c.o),
      h: sorted.map((c) => c.h),
      l: sorted.map((c) => c.l),
      c: sorted.map((c) => c.c),
    };
  }
}
