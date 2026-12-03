import type { PriceSourceId, SourceQuote } from "./sources.js";

/**
 * The fair price: the plain median of the venues that are live right now. No weights, no offset, no randomness,
 * no manual override. Anyone can recompute it from the venues' public prices with the rules below, which /audit
 * shows for every signed price.
 *
 * - A venue counts only if its last quote is at most `maxAgeMs` old.
 * - A venue more than `maxOutlierBps` away from the median of the live venues is left out (a glitch or a broken feed).
 * - With fewer than `minSources` venues left, there is no price: the contract then rejects trades as stale instead of
 *   trusting one or two venues. Failing closed is the honest default with leverage.
 * - Confidence is how much the venues used disagree: 1.4826 × the median absolute deviation from the price (the
 *   robust equivalent of one standard deviation), at least 1 bp. Half the full spread let one venue set it alone
 *   (Hyperliquid quotes a perp, often 15-20 bps off spot on a fast day) and pushed it past the Exchange's 20 bps
 *   limit, which stops trades and liquidations.
 */
export type FairConfig = { maxAgeMs: number; maxOutlierBps: number; minSources: number };

export const DEFAULT_FAIR_CONFIG: FairConfig = { maxAgeMs: 5_000, maxOutlierBps: 50, minSources: 3 };

export type FairSource = {
  source: PriceSourceId;
  usd: number | null;
  ageMs: number | null;
  used: boolean;
  excluded?: "missing" | "stale" | "outlier";
};

export type FairPrice = { usd: number; confBps: number; used: number; sources: FairSource[] };

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export function fairPrice(
  sources: readonly PriceSourceId[],
  quotes: ReadonlyMap<PriceSourceId, SourceQuote>,
  nowMs: number,
  cfg: FairConfig = DEFAULT_FAIR_CONFIG,
): FairPrice | null {
  const rows: FairSource[] = sources.map((source) => {
    const q = quotes.get(source);
    if (!q || !Number.isFinite(q.usd) || q.usd <= 0) return { source, usd: null, ageMs: null, used: false, excluded: "missing" };
    const ageMs = Math.max(0, nowMs - q.at);
    return ageMs > cfg.maxAgeMs ? { source, usd: q.usd, ageMs, used: false, excluded: "stale" } : { source, usd: q.usd, ageMs, used: true };
  });

  const live = rows.filter((r) => r.used);
  if (live.length < cfg.minSources) return null;
  const center = median(live.map((r) => r.usd!));
  for (const r of live) {
    if ((Math.abs(r.usd! - center) / center) * 10_000 > cfg.maxOutlierBps) Object.assign(r, { used: false, excluded: "outlier" });
  }

  const used = rows.filter((r) => r.used).map((r) => r.usd!);
  if (used.length < cfg.minSources) return null;
  const usd = median(used);
  const mad = median(used.map((p) => Math.abs(p - usd)));
  return { usd, confBps: Math.max(1, ((1.4826 * mad) / usd) * 10_000), used: used.length, sources: rows };
}

export function fairConfigFromEnv(env = process.env): FairConfig {
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    maxAgeMs: num(env.FAIR_MAX_AGE_MS, DEFAULT_FAIR_CONFIG.maxAgeMs),
    maxOutlierBps: num(env.FAIR_MAX_OUTLIER_BPS, DEFAULT_FAIR_CONFIG.maxOutlierBps),
    minSources: Math.max(2, Math.floor(num(env.FAIR_MIN_SOURCES, DEFAULT_FAIR_CONFIG.minSources))),
  };
}
