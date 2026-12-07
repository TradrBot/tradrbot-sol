// TradrBot Points, season 1: volume. Same rule as the indexer (backend/indexer/src/points/rules.ts), so the app can
// show what a trade earns the instant it closes, before the indexer confirms it.
// 10 points per $100 of notional, × min(held / 5 min, 1); nothing under 1 minute. Whole points.
// Liquidations always get full points (the indexer does that; the app shows its figure).
export const POINTS = { perHundredUsd: 10, minHoldMs: 60_000, fullHoldMs: 300_000 };

export const maxPoints = (notional) => Math.floor((Math.max(0, notional) * POINTS.perHundredUsd) / 100);

export function volumePoints(notional, heldMs) {
  if (heldMs < POINTS.minHoldMs) return 0;
  return Math.floor((Math.max(0, notional) * POINTS.perHundredUsd * Math.min(heldMs, POINTS.fullHoldMs)) / (100 * POINTS.fullHoldMs));
}

/** 0 → 1: how far a position is towards full points. */
export const holdProgress = (heldMs) => Math.max(0, Math.min(1, heldMs / POINTS.fullHoldMs));

export const fmtPoints = (n) => Math.round(n).toLocaleString("en-US");

/** Tells the points chip and the close burst that a trade just earned points. */
export function announcePoints(detail) {
  dispatchEvent(new CustomEvent("tb-points", { detail }));
}

// Liquidation pool: margin lost to liquidations earns bonus points until $1M of it has been liquidated platform-wide
// (margin, not notional, so leverage doesn't change it). Same tiers as the indexer.
export const LIQUIDATION_POOL = {
  cap: 1_000_000,
  tiers: [
    { from: 0, to: 100_000, perUsd: 500 },
    { from: 100_000, to: 400_000, perUsd: 250 },
    { from: 400_000, to: 1_000_000, perUsd: 100 },
  ],
};

/** The tier that liquidated margin (USD, platform-wide) is in now; null once the pool is used up. */
export const liquidationPoolTier = (liquidated) => LIQUIDATION_POOL.tiers.find((t) => liquidated < t.to) ?? null;

/** Points the pool still has to give once `liquidated` (USD, platform-wide) is spent. */
export function liquidationPoolLeft(liquidated) {
  return LIQUIDATION_POOL.tiers.reduce((s, t) => s + Math.max(0, t.to - Math.max(t.from, liquidated)) * t.perUsd, 0);
}
