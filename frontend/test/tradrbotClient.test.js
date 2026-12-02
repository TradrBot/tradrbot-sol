import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { normalizeConfig, priceLimit, RelayerError, toUnits, withCounterRetry } from "../src/lib/tradrbotClient.js";
import { orderMinimumIssue } from "../src/lib/orderMinimums.js";

describe("TradrBot protocol client", () => {
  const quote = { price: "8191581", expo: -2 };

  it("builds conservative 18 decimal limits from raw Pyth quotes", () => {
    assert.equal(priceLimit(quote, { isLong: true, slippageBps: 50 }), 82325389050000000000000n);
    assert.equal(priceLimit(quote, { isLong: false, slippageBps: 50 }), 81506230950000000000000n);
  });

  it("reverses the tolerance direction when closing", () => {
    assert.equal(priceLimit(quote, { isLong: true, closing: true, slippageBps: 50 }), 81506230950000000000000n);
    assert.equal(priceLimit(quote, { isLong: false, closing: true, slippageBps: 50 }), 82325389050000000000000n);
  });

  it("exposes readable protocol errors", () => {
    assert.equal(new RelayerError("MarketNotListed").message, "This market is not available yet.");
    assert.match(new RelayerError("NotActivated").message, /Deposit first/);
  });

  it("converts whole USDG to 6-decimal units exactly", () => {
    assert.equal(toUnits(11), 11_000_000n);
    assert.equal(toUnits("10.5"), 10_500_000n);
    assert.equal(toUnits(0.000001), 1n);
    assert.equal(toUnits(0.1 + 0.2), 300_000n);
    assert.throws(() => toUnits(-1), RelayerError);
  });

  it("reads /config market amounts as raw 6 decimal USDG", () => {
    const config = normalizeConfig({ markets: [{ id: 0, minMargin: "10000000", minNotional: "1000000000", maxNotional: "100000000000" }] });
    assert.deepEqual(config.markets[0], { id: 0, minMargin: 10, minNotional: 1000, maxNotional: 100000 });
    assert.equal(orderMinimumIssue(20, 50, config.markets[0]), null);
    assert.equal(orderMinimumIssue(5, 50, config.markets[0]).kind, "margin");
  });

  it("rebuilds an open that lost a race for its own position counter, and nothing else", async () => {
    let calls = 0;
    await assert.rejects(withCounterRetry(() => { calls += 1; throw new RelayerError("ConstraintSeeds"); }), { code: "ConstraintSeeds" });
    assert.equal(calls, 3);

    calls = 0;
    await assert.rejects(withCounterRetry(() => { calls += 1; throw new RelayerError("PriceTooOld"); }), { code: "PriceTooOld" });
    assert.equal(calls, 1);

    calls = 0;
    const result = await withCounterRetry(async () => { calls += 1; if (calls === 1) throw new RelayerError("ConstraintSeeds"); return "ok"; });
    assert.equal(result, "ok");
    assert.equal(calls, 2);
  });
});
