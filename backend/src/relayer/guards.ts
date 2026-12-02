/** Relayer guards that need no chain access: tested on their own. */
import { isLiquidatable } from "../shared/math.js";

export type MarketLimits = { retired: boolean; longOi: bigint; shortOi: bigint; longOiCap: bigint; shortOiCap: bigint; liqBufferBps: number };
export type PositionTerms = { isLong: boolean; entryPrice: bigint; leverage: number; liqBufferBps: number };

/**
 * Would the trade fill at `price` (WAD, the freshest Hermes print)? Checked before paying for a Pyth post: the program
 * checks the price limit, OI caps and the liquidation trigger only after the price, so the first simulation can't.
 */
export function wouldFill(
  t: { kind: "open"; priceLimit: bigint; isLong: boolean; notional: bigint } | { kind: "close"; priceLimit: bigint; position: PositionTerms },
  price: bigint,
  m: MarketLimits,
): string | undefined {
  if (t.kind === "open") {
    if (m.retired) return "market is retired";
    if (t.priceLimit !== 0n && (t.isLong ? price > t.priceLimit : price < t.priceLimit)) return "price limit exceeded at the current price";
    if (t.isLong ? m.longOi + t.notional > m.longOiCap : m.shortOi + t.notional > m.shortOiCap) return "open interest cap exceeded";
    return undefined;
  }
  const p = t.position;
  if (t.priceLimit !== 0n && (p.isLong ? price < t.priceLimit : price > t.priceLimit)) return "price limit exceeded at the current price";
  if (isLiquidatable(p, m.liqBufferBps, price)) return "position is past its liquidation trigger";
  return undefined;
}

/** A lamport allowance per key per UTC day (per wallet, and one global key for everything the relayer pays). */
export class DailyBudget {
  private readonly spent = new Map<string, { day: number; lamports: bigint }>();

  constructor(private readonly perDay: bigint) {}

  /** Charges `lamports` if it fits today's allowance; false (nothing charged) otherwise. */
  charge(key: string, lamports: bigint, now = Date.now()): boolean {
    const day = Math.floor(now / 86_400_000);
    const s = this.spent.get(key);
    const used = s?.day === day ? s.lamports : 0n;
    if (used + lamports > this.perDay) return false;
    if (s && s.day !== day) this.spent.clear(); // a new day: yesterday's keys go
    this.spent.set(key, { day, lamports: used + lamports });
    return true;
  }
}
