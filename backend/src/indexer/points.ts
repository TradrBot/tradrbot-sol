/**
 * TradrBot Points, season 1. Pure rules, tested on their own; also mirrored by the app.
 * - Volume: 10 points per $100 of notional, credited at close. Hold time scales closes (under 1 min: 0, then held/5 min,
 *   full from 5 min), so open-and-close farms nothing; liquidations always count in full.
 * - Onboarding: 2,500 once, dated at the wallet's first deposit (the guided tour ends there).
 * - First agent trade: 5,000 once, dated at the first position an agent key opens for the wallet.
 * - Referrals: 5,000 when a referee reaches 1,000 volume points, plus 10% of every volume point they earn.
 * - Liquidation pool (Solana first): liquidated margin earns bonus points from a fixed pool until $1M of margin has
 *   been liquidated platform-wide: first $100k at 500 pts/$, $100k–$400k at 250, $400k–$1M at 100 (185M in all).
 *   Margin lost, not notional, so leverage doesn't change it.
 * Amounts in USDG units (6 decimals), times in seconds, whole points (floored).
 */
export const POINTS = { perHundredUsd: 10n, minHoldSec: 60n, fullHoldSec: 300n } as const;
export const ONBOARDING_POINTS = 2_500n;
export const FIRST_AGENT_TRADE_POINTS = 5_000n;
export const REFERRAL = { bonus: 5_000n, unlockAt: 1_000n, shareBps: 1_000n } as const;

const USD = 1_000_000n;

export function volumePoints(notional: bigint, heldSec: bigint, liquidated = false): bigint {
  if (liquidated) heldSec = POINTS.fullHoldSec;
  if (heldSec < POINTS.minHoldSec) return 0n;
  const held = heldSec > POINTS.fullHoldSec ? POINTS.fullHoldSec : heldSec;
  return (notional * POINTS.perHundredUsd * held) / (100n * USD * POINTS.fullHoldSec);
}

/** Tiers by cumulative liquidated margin (USDG units): [from, to, points per $]. */
export const LIQUIDATION_TIERS = [
  { from: 0n, to: 100_000n * USD, perUsd: 500n },
  { from: 100_000n * USD, to: 400_000n * USD, perUsd: 250n },
  { from: 400_000n * USD, to: 1_000_000n * USD, perUsd: 100n },
] as const;
export const LIQUIDATION_POOL_CAP = 1_000_000n * USD;

/** Bonus for liquidating `margin` when `before` had already been liquidated platform-wide. Crosses tiers exactly. */
export function liquidationPoolPoints(before: bigint, margin: bigint): bigint {
  let micro = 0n; // points × 1e6
  for (const t of LIQUIDATION_TIERS) {
    const lo = before > t.from ? before : t.from;
    const end = before + margin;
    const hi = end < t.to ? end : t.to;
    if (hi > lo) micro += (hi - lo) * t.perUsd;
  }
  return micro / USD;
}

/** Pool progress for the API: how much was liquidated, the tier in force (null once the pool is spent). */
export function liquidationPoolStatus(liquidated: bigint) {
  const tier = LIQUIDATION_TIERS.find((t) => liquidated < t.to);
  const total = LIQUIDATION_TIERS.reduce((s, t) => s + ((t.to - t.from) * t.perUsd) / USD, 0n);
  return {
    liquidated,
    cap: LIQUIDATION_POOL_CAP,
    progressBps: Number(((liquidated < LIQUIDATION_POOL_CAP ? liquidated : LIQUIDATION_POOL_CAP) * 10_000n) / LIQUIDATION_POOL_CAP),
    pointsAwarded: liquidationPoolPoints(0n, liquidated),
    pointsTotal: total,
    tier: tier ? { index: LIQUIDATION_TIERS.indexOf(tier), perUsd: tier.perUsd, from: tier.from, to: tier.to, left: tier.to - liquidated } : null,
  };
}

export type Close = { user: string; points: bigint; at: bigint }; // a referee's volume points at a close

/** Referral points each referrer earned in [from, to). `closes` sorted by time; `referrerOf`: referee → referrer. */
export function referralPoints(referrerOf: Map<string, string>, closes: readonly Close[], from = 0n, to = 2n ** 62n): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const cumulative = new Map<string, bigint>();
  const add = (k: string, v: bigint) => v && out.set(k, (out.get(k) ?? 0n) + v);
  for (const c of closes) {
    const referrer = referrerOf.get(c.user);
    if (!referrer) continue;
    const before = cumulative.get(c.user) ?? 0n;
    const after = before + c.points;
    cumulative.set(c.user, after);
    if (c.at < from || c.at >= to) continue;
    add(referrer, (c.points * REFERRAL.shareBps) / 10_000n);
    if (before < REFERRAL.unlockAt && after >= REFERRAL.unlockAt) add(referrer, REFERRAL.bonus);
  }
  return out;
}

/** What the referee signs (ed25519 `signMessage`, no transaction) to accept an invite. */
export function referralMessage(referee: string, referrer: string, issuedAt: number, cluster: string) {
  return ["TradrBot referral", `I was invited by ${referrer}`, `Wallet: ${referee}`, `Issued: ${new Date(issuedAt * 1000).toISOString()}`, `Cluster: ${cluster}`].join("\n");
}
