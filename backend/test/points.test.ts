import { describe, expect, it } from "vitest";

import { liquidationPoolPoints, liquidationPoolStatus, referralPoints, REFERRAL, volumePoints } from "../src/indexer/points.js";
import { rewardShares } from "../src/keepers/decide.js";

const usd = (n: number) => BigInt(Math.round(n * 1e6));

describe("volume points", () => {
  it("10 points per $100 of notional, scaled by hold time", () => {
    expect(volumePoints(usd(10_000), 300n)).toBe(1_000n);
    expect(volumePoints(usd(10_000), 3_600n)).toBe(1_000n);
    expect(volumePoints(usd(10_000), 150n)).toBe(500n);
    expect(volumePoints(usd(10_000), 59n)).toBe(0n);
  });

  it("liquidations always count in full", () => {
    expect(volumePoints(usd(10_000), 1n, true)).toBe(1_000n);
  });
});

describe("liquidation pool", () => {
  it("pays each tier's rate", () => {
    expect(liquidationPoolPoints(0n, usd(1))).toBe(500n);
    expect(liquidationPoolPoints(usd(150_000), usd(1))).toBe(250n);
    expect(liquidationPoolPoints(usd(500_000), usd(1))).toBe(100n);
  });

  it("splits a liquidation that crosses tier boundaries", () => {
    // $99,990 already: $10 at 500 + $10 at 250
    expect(liquidationPoolPoints(usd(99_990), usd(20))).toBe(5_000n + 2_500n);
    // $399,999.5 already: $0.5 at 250 + $1.5 at 100
    expect(liquidationPoolPoints(usd(399_999.5), usd(2))).toBe(125n + 150n);
  });

  it("stops at $1M and totals 185M points", () => {
    expect(liquidationPoolPoints(usd(999_999), usd(10))).toBe(100n);
    expect(liquidationPoolPoints(usd(1_000_000), usd(1_000))).toBe(0n);
    expect(liquidationPoolPoints(0n, usd(2_000_000))).toBe(185_000_000n);
  });

  it("is path-independent: many small liquidations add up to one big one", () => {
    let liquidated = 0n;
    let points = 0n;
    for (let i = 0; i < 1_000; i++) {
      points += liquidationPoolPoints(liquidated, usd(1_000));
      liquidated += usd(1_000);
    }
    expect(points).toBe(liquidationPoolPoints(0n, usd(1_000_000)));
  });

  it("reports progress and the tier in force", () => {
    const s = liquidationPoolStatus(usd(250_000));
    expect(s.progressBps).toBe(2_500);
    expect(s.tier).toMatchObject({ index: 1, perUsd: 250n, left: usd(150_000) });
    expect(s.pointsAwarded).toBe(50_000_000n + 37_500_000n);
    expect(s.pointsTotal).toBe(185_000_000n);
    expect(liquidationPoolStatus(usd(1_000_000)).tier).toBeNull();
  });
});

describe("referrals", () => {
  it("10% share plus the unlock bonus once, only inside the window", () => {
    const refs = new Map([["bob", "alice"]]);
    const closes = [
      { user: "bob", points: 600n, at: 10n },
      { user: "bob", points: 600n, at: 20n }, // crosses 1,000: bonus
      { user: "bob", points: 600n, at: 30n },
      { user: "carol", points: 999n, at: 30n }, // not referred
    ];
    expect(referralPoints(refs, closes).get("alice")).toBe(60n * 3n + REFERRAL.bonus);
    expect(referralPoints(refs, closes, 15n, 25n).get("alice")).toBe(60n + REFERRAL.bonus);
    expect(referralPoints(refs, closes, 25n).get("alice")).toBe(60n);
  });
});

describe("reward shares", () => {
  it("pro rata, floored, never above the budget", () => {
    const shares = rewardShares(1_000n, [
      { user: "a", points: 1n },
      { user: "b", points: 1n },
      { user: "c", points: 1n },
    ]);
    expect(shares.map((s) => s.amount)).toEqual([333n, 333n, 333n]);
    expect(rewardShares(0n, [{ user: "a", points: 5n }])).toEqual([]);
    expect(rewardShares(10n, [{ user: "a", points: 0n }])).toEqual([]);
  });
});
