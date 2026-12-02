import { describe, expect, it } from "vitest";

import { harvestDue, liquidatable, pushPlan, shouldUpdate, targetCap, type BookPosition, type MarketState } from "../src/keepers/decide.js";
import { heartbeatPlan } from "../src/relayer/heartbeat.js";
import { isLiquidatable, liquidationDistance, settle, WAD } from "../src/shared/math.js";

const entry = 60_000n * WAD;
const pos = (o: Partial<BookPosition> = {}): BookPosition => ({ address: "p", id: 1n, owner: "u", isLong: true, leverage: 100, entryPrice: entry, liqBufferBps: 5, openedAt: 1_000n, ...o });
const market = (o: Partial<MarketState> = {}): MarketState => ({ liqBufferBps: 5, maxConfBps: 100, retired: false, frozenPrice: 0n, lastPublishTime: 0n, ...o });
const print = (price: bigint, o: { conf?: bigint; publishTime?: bigint } = {}) => ({ price, conf: o.conf ?? 0n, publishTime: o.publishTime ?? 2_000n });

describe("math port (same cases as math.rs)", () => {
  it("liquidation trigger at 100x", () => {
    expect(liquidationDistance(entry, 100n, 5n)).toBe(570n * WAD);
    const p = { entryPrice: entry, leverage: 100, isLong: true, liqBufferBps: 5 };
    expect(isLiquidatable(p, 5, entry - 570n * WAD)).toBe(true);
    expect(isLiquidatable(p, 5, entry - 569n * WAD)).toBe(false);
    expect(isLiquidatable({ ...p, isLong: false }, 5, entry + 570n * WAD)).toBe(true);
  });

  it("loss rounded up and capped; gain below raw PnL", () => {
    const impact = { baseRate: WAD / 10n, rateMultiplier: 15_000n * WAD, positionMultiplier: (814_598n * WAD) / 1000n, referenceNotional: 100_000n * WAD };
    const base = { margin: 10_000_000n, leverage: 100, entryPrice: entry, isLong: true, deadbandDivisor: 50_000, impact };
    expect(settle({ ...base, exitPrice: (entry * 99n) / 100n })).toEqual({ gain: 0n, loss: 10_000_000n });
    expect(settle({ ...base, exitPrice: entry - WAD })).toEqual({ gain: 0n, loss: 16_667n });
    const { gain } = settle({ ...base, exitPrice: (entry * 101n) / 100n });
    expect(gain > 0n && gain < 10_000_000n).toBe(true);
  });
});

describe("liquidator decision", () => {
  it("liquidates past the trigger only", () => {
    expect(liquidatable([pos()], market(), print(entry - 570n * WAD))).toHaveLength(1);
    expect(liquidatable([pos()], market(), print(entry - 569n * WAD))).toHaveLength(0);
  });

  it("never with a print older than the position's open (the program refuses it)", () => {
    expect(liquidatable([pos({ openedAt: 3_000n })], market(), print(entry / 2n, { publishTime: 2_999n }))).toHaveLength(0);
    expect(liquidatable([pos({ openedAt: 3_000n })], market(), print(entry / 2n, { publishTime: 3_000n }))).toHaveLength(1);
  });

  it("never with a print older than the market's forward-only mark", () => {
    expect(liquidatable([pos()], market({ lastPublishTime: 2_001n }), print(entry / 2n))).toHaveLength(0);
  });

  it("never with an uncertain price", () => {
    const price = entry / 2n;
    expect(liquidatable([pos()], market({ maxConfBps: 10 }), print(price, { conf: price / 999n }))).toHaveLength(0);
    expect(liquidatable([pos()], market({ maxConfBps: 10 }), print(price, { conf: price / 1_000n }))).toHaveLength(1);
  });

  it("retired markets settle at the frozen price, whatever Pyth says", () => {
    const m = market({ retired: true, frozenPrice: entry / 2n, maxConfBps: 1 });
    expect(liquidatable([pos()], m, print(entry * 2n, { conf: entry, publishTime: 0n }))).toHaveLength(1);
    expect(liquidatable([pos()], market({ retired: true, frozenPrice: entry }), print(entry / 2n))).toHaveLength(0);
  });

  it("uses each position's own buffer (clamped) and sorts deepest first", () => {
    const shallow = pos({ id: 1n, leverage: 50 });
    const deep = pos({ id: 2n, leverage: 200 });
    const shortOk = pos({ id: 3n, isLong: false });
    const out = liquidatable([shallow, deep, shortOk], market(), print((entry * 97n) / 100n));
    expect(out.map((p) => p.id)).toEqual([2n, 1n]);
    // a 9,999 bps buffer clamps to (BPS-1)/lev = 99 bps at 100x: the trigger is 1 bp below entry, before zero equity
    expect(liquidatable([pos({ liqBufferBps: 9_999 })], market(), print(entry - entry / 10_000n))).toHaveLength(1);
    expect(liquidatable([pos({ liqBufferBps: 9_999 })], market(), print(entry - entry / 10_000n + 1n))).toHaveLength(0);
  });
});

describe("other keeper decisions", () => {
  it("harvest needs a queue and cash for the next entry or the minimum", () => {
    const base = { head: 0n, tail: 1n, sideBucket: 0n, lpCash: 0n, nextOwed: 5_000_000n, minPay: 1_000_000n };
    expect(harvestDue(base)).toBe(false);
    expect(harvestDue({ ...base, sideBucket: 999_999n })).toBe(false);
    expect(harvestDue({ ...base, lpCash: 1_000_000n })).toBe(true);
    expect(harvestDue({ ...base, tail: 0n, lpCash: 10n ** 12n })).toBe(false);
  });

  it("push_rewards when worth it or overdue, LP excess only with no queue", () => {
    const base = { accrued: 5n, queueEmpty: true, trackedLp: 100n, cap: 80n, lpCash: 10n, minPush: 1_000n, lastPushAt: 0, maxIntervalMs: 1_000, nowMs: 500 };
    expect(pushPlan(base)).toEqual({ total: 15n, due: false });
    expect(pushPlan({ ...base, nowMs: 1_000 }).due).toBe(true);
    expect(pushPlan({ ...base, queueEmpty: false }).total).toBe(5n);
  });

  it("size cap: multiple of equity between floor and ceiling, rewritten on big moves", () => {
    expect(targetCap(0n, 25n, 3, 1_000n)).toBe(25n);
    expect(targetCap(100n, 25n, 3, 1_000n)).toBe(300n);
    expect(targetCap(10_000n, 25n, 3, 1_000n)).toBe(1_000n);
    expect(shouldUpdate(0n, 5n, 1_000)).toBe(true);
    expect(shouldUpdate(1_000n, 1_090n, 1_000)).toBe(false);
    expect(shouldUpdate(1_000n, 1_101n, 1_000)).toBe(true);
  });

  it("heartbeat ahead of the escape hatch, at most half-way", () => {
    expect(heartbeatPlan({ now: 50n, lastActivity: 0n, escapeDelay: 100n, margin: 10n }).due).toBe(false);
    expect(heartbeatPlan({ now: 90n, lastActivity: 0n, escapeDelay: 100n, margin: 10n }).due).toBe(true);
    expect(heartbeatPlan({ now: 50n, lastActivity: 0n, escapeDelay: 100n, margin: 1_000n }).due).toBe(true);
  });
});
