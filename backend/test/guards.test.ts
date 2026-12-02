import { describe, expect, it } from "vitest";

import { isStale } from "../src/keepers/sessions.js";
import { DailyBudget, wouldFill, type MarketLimits } from "../src/relayer/guards.js";
import { WAD } from "../src/shared/math.js";

const price = 60_000n * WAD;
const market = (o: Partial<MarketLimits> = {}): MarketLimits => ({ retired: false, longOi: 0n, shortOi: 0n, longOiCap: 1_000_000n, shortOiCap: 1_000_000n, liqBufferBps: 5, ...o });

describe("would the trade fill at the freshest print (before paying a Pyth post)", () => {
  const open = (o: Partial<{ priceLimit: bigint; isLong: boolean; notional: bigint }> = {}) => ({ kind: "open" as const, priceLimit: 0n, isLong: true, notional: 1_000n, ...o });

  it("opens: price limit, OI cap, retired market", () => {
    expect(wouldFill(open(), price, market())).toBeUndefined();
    expect(wouldFill(open({ priceLimit: price - 1n }), price, market())).toMatch(/limit/);
    expect(wouldFill(open({ isLong: false, priceLimit: price + 1n }), price, market())).toMatch(/limit/);
    expect(wouldFill(open({ notional: 1_000_001n }), price, market())).toMatch(/interest/);
    expect(wouldFill(open({ isLong: false }), price, market({ shortOi: 999_500n }))).toMatch(/interest/);
    expect(wouldFill(open(), price, market({ retired: true }))).toMatch(/retired/);
  });

  it("closes: price limit, and never a position past its trigger", () => {
    const position = { isLong: true, entryPrice: price, leverage: 100, liqBufferBps: 5 };
    expect(wouldFill({ kind: "close", priceLimit: price, position }, price, market())).toBeUndefined();
    expect(wouldFill({ kind: "close", priceLimit: price + 1n, position }, price, market())).toMatch(/limit/);
    expect(wouldFill({ kind: "close", priceLimit: 0n, position }, price - 570n * WAD, market())).toMatch(/liquidation/);
  });
});

describe("daily lamport budget", () => {
  it("charges until the allowance, per key, and resets the next UTC day", () => {
    const b = new DailyBudget(10n);
    const day = 86_400_000;
    expect(b.charge("w", 6n, day)).toBe(true);
    expect(b.charge("w", 5n, day)).toBe(false);
    expect(b.charge("w", 4n, day)).toBe(true);
    expect(b.charge("x", 10n, day)).toBe(true);
    expect(b.charge("w", 10n, 2 * day)).toBe(true);
  });
});

describe("stale sessions", () => {
  it("expired or epoch-killed, only when the user account is known", () => {
    expect(isStale({ expiry: 100n, epoch: 0n }, 0n, 100n)).toBe(true);
    expect(isStale({ expiry: 101n, epoch: 0n }, 1n, 100n)).toBe(true);
    expect(isStale({ expiry: 101n, epoch: 1n }, 1n, 100n)).toBe(false);
    expect(isStale({ expiry: 0n, epoch: 0n }, undefined, 100n)).toBe(false);
  });
});
