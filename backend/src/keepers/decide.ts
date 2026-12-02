/** The keepers' decisions, without chain access, so they are tested on their own. Amounts in USDG units (6 decimals). */
import { isLiquidatable } from "../shared/math.js";

export type BookPosition = { address: string; id: bigint; owner: string; isLong: boolean; leverage: number; entryPrice: bigint; liqBufferBps: number; openedAt: bigint };
export type MarketState = { liqBufferBps: number; maxConfBps: number; retired: boolean; frozenPrice: bigint; lastPublishTime: bigint };
export type Print = { price: bigint; conf: bigint; publishTime: bigint }; // price and conf in WAD

const I64_MAX = 2n ** 63n - 1n;

/**
 * Positions the program would liquidate with this print, deepest first. Mirrors `liquidate`: a retired market settles
 * at its frozen price; otherwise the print must be confident, not older than the market's forward-only mark nor than
 * the position's open, and past the position's trigger (buffer snapshotted at open, clamped).
 */
export function liquidatable(positions: readonly BookPosition[], m: MarketState, print: Print): BookPosition[] {
  const { price, publishTime } = m.retired ? { price: m.frozenPrice, publishTime: I64_MAX } : print;
  if (!m.retired) {
    if (print.conf * 10_000n > print.price * BigInt(m.maxConfBps)) return [];
    if (print.publishTime < m.lastPublishTime) return [];
  }
  const out = positions.filter((p) => publishTime >= p.openedAt && isLiquidatable(p, m.liqBufferBps, price));
  const depth = (p: BookPosition) => (p.isLong ? p.entryPrice - price : price - p.entryPrice) * 10_000n / p.entryPrice * BigInt(p.leverage);
  return out.sort((a, b) => (depth(b) > depth(a) ? 1 : depth(b) < depth(a) ? -1 : 0));
}

export type HarvestInput = { head: bigint; tail: bigint; sideBucket: bigint; lpCash: bigint; nextOwed: bigint; minPay: bigint };

/** Harvest when there is a queue and cash for the next entry in full or at least `minPay` (no gas for cents). */
export function harvestDue({ head, tail, sideBucket, lpCash, nextOwed, minPay }: HarvestInput): boolean {
  if (head >= tail) return false;
  const available = sideBucket + lpCash;
  return available > 0n && available >= (nextOwed < minPay ? nextOwed : minPay);
}

export type PushInput = { accrued: bigint; queueEmpty: boolean; trackedLp: bigint; cap: bigint; lpCash: bigint; minPush: bigint; lastPushAt?: number; maxIntervalMs: number; nowMs: number };

/** What `push_rewards` would move (fees + LP above the cap while nobody waits, at most lp_cash) and whether it's worth it. */
export function pushPlan({ accrued, queueEmpty, trackedLp, cap, lpCash, minPush, lastPushAt, maxIntervalMs, nowMs }: PushInput) {
  let excess = queueEmpty && trackedLp > cap ? trackedLp - cap : 0n;
  if (excess > lpCash) excess = lpCash;
  const total = accrued + excess;
  const overdue = lastPushAt === undefined || nowMs - lastPushAt >= maxIntervalMs;
  return { total, due: total > 0n && (total >= minPush || overdue) };
}

/** Per-position size cap: `multiple` × pool equity, never below `floor`, never above the market's own ceiling. */
export function targetCap(equity: bigint, floor: bigint, multiple: number, ceiling: bigint): bigint {
  const scaled = equity > 0n ? (equity * BigInt(Math.round(multiple * 100))) / 100n : 0n;
  const cap = scaled > floor ? scaled : floor;
  return cap < ceiling ? cap : ceiling;
}

/** Rewrite only when the cap moves more than `minChangeBps` (0 on chain means unset: always written). */
export function shouldUpdate(current: bigint, target: bigint, minChangeBps: number): boolean {
  if (current === 0n) return true;
  if (current === target) return false;
  const diff = current > target ? current - target : target - current;
  return diff * 10_000n > current * BigInt(minChangeBps);
}

/** Each wallet's share of a round: budget × its points / all points (floored, so the sum never exceeds the budget). */
export function rewardShares(budget: bigint, users: readonly { user: string; points: bigint }[]): { user: string; amount: bigint }[] {
  const all = users.reduce((s, u) => s + u.points, 0n);
  if (all === 0n || budget === 0n) return [];
  return users.map((u) => ({ user: u.user, amount: (budget * u.points) / all })).filter((u) => u.amount > 0n);
}
