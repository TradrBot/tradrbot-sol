import { generateKeyPair, getAddressFromPublicKey, getAddressEncoder, signBytes, verifySignature, type SignatureBytes } from "@solana/kit";
import { describe, expect, it } from "vitest";

import { fairPrice } from "../src/fair-oracle/median.js";
import { MESSAGE_LENGTH, quantizePrice, signedPriceMessage } from "../src/fair-oracle/signer.js";
import type { PriceSourceId, SourceQuote } from "../src/fair-oracle/sources.js";
import { handleEvent } from "../src/prices/hermes.js";
import type { PriceUpdate } from "../src/prices/store.js";
import { ed25519Instruction } from "../src/shared/price-poster.js";
import { programId } from "../src/shared/config.js";

const ALL: PriceSourceId[] = ["hyperliquid", "coinbase", "binance", "kraken", "okx", "bitstamp"];
const NOW = 1_800_000_000_000;
const quotes = (prices: Partial<Record<PriceSourceId, number | [number, number]>>) =>
  new Map(
    Object.entries(prices).map(([source, v]) => {
      const [usd, ageMs] = Array.isArray(v) ? v : [v, 0];
      return [source as PriceSourceId, { source: source as PriceSourceId, usd, at: NOW - ageMs } satisfies SourceQuote];
    }),
  );
const cfg = { maxAgeMs: 5_000, maxOutlierBps: 50, minSources: 3 };
const BTC = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";

describe("fair price", () => {
  it("is the median of the live venues", () => {
    const p = fairPrice(ALL, quotes({ hyperliquid: 60_010, coinbase: 60_000, binance: 60_005, kraken: 59_990, okx: 60_020, bitstamp: 59_995 }), NOW, cfg)!;
    expect(p.usd).toBe(60_002.5);
    expect(p.used).toBe(6);
  });
  it("leaves out stale venues and outliers", () => {
    const p = fairPrice(ALL, quotes({ hyperliquid: 60_000, coinbase: 60_010, binance: [70_000, 10_000], kraken: 61_000, okx: 59_990 }), NOW, cfg)!;
    expect(p.usd).toBe(60_000);
    expect(p.sources.find((s) => s.source === "binance")?.excluded).toBe("stale");
    expect(p.sources.find((s) => s.source === "kraken")?.excluded).toBe("outlier");
  });
  it("confidence is the venues' robust disagreement, not one venue's distance", () => {
    const p = fairPrice(ALL, quotes({ coinbase: 50_000, binance: 50_005, kraken: 49_995, okx: 50_010, bitstamp: 49_990, hyperliquid: 50_125 }), NOW, cfg)!;
    expect(p.confBps).toBeGreaterThan(1);
    expect(p.confBps).toBeLessThan(4);
  });
  it("gives no price with fewer than the minimum venues", () => {
    expect(fairPrice(ALL, quotes({ hyperliquid: 60_000, coinbase: 60_010 }), NOW, cfg)).toBeNull();
  });
});

describe("signed price message", () => {
  const m = { feedId: BTC, price: 6_000_000_000_000n, conf: 600_000_000n, expo: -8, publishTime: 1_800_000_000n };

  it("matches the program's layout byte for byte", () => {
    const bytes = signedPriceMessage(programId(), m);
    expect(bytes.length).toBe(MESSAGE_LENGTH);
    expect(MESSAGE_LENGTH).toBe(109);
    expect(Buffer.from(bytes.subarray(0, 17)).toString()).toBe("TRADRBOT_PRICE_V1");
    expect([...bytes.subarray(17, 49)]).toEqual([...getAddressEncoder().encode(programId())]);
    expect(Buffer.from(bytes.subarray(49, 81)).toString("hex")).toBe(BTC);
    const v = new DataView(bytes.buffer);
    expect([v.getBigInt64(81, true), v.getBigUint64(89, true), v.getInt32(97, true), v.getBigInt64(101, true)]).toEqual([m.price, m.conf, -8, m.publishTime]);
    // Golden vector shared with tests/src/lib.rs (`message_matches_the_backend`).
    expect(Buffer.from(bytes).toString("hex")).toMatchSnapshot();
  });

  it("quantizes like Pyth (expo -8)", () => {
    expect(quantizePrice(60_000.12345678, 1)).toEqual({ priceE8: 6_000_012_345_678n, confE8: 600_001_235n, expo: -8 });
  });

  it("the precompile instruction carries key, signature and message in its own data", async () => {
    const keys = await generateKeyPair();
    const message = signedPriceMessage(programId(), m);
    const sig = new Uint8Array(await signBytes(keys.privateKey, message));
    const key = Uint8Array.from(getAddressEncoder().encode(await getAddressFromPublicKey(keys.publicKey)));
    const ix = ed25519Instruction(key, sig, message);
    const d = ix.data!;
    const u16 = (i: number) => d[2 + 2 * i]! | (d[3 + 2 * i]! << 8);
    expect([d[0], u16(1), u16(3), u16(6)]).toEqual([1, 0xffff, 0xffff, 0xffff]);
    expect([...d.subarray(u16(2), u16(2) + 32)]).toEqual([...key]);
    expect([...d.subarray(u16(4), u16(4) + u16(5))]).toEqual([...message]);
    expect(await verifySignature(keys.publicKey, d.subarray(u16(0), u16(0) + 64) as SignatureBytes, message)).toBe(true);
  });
});

describe("fair oracle events", () => {
  const event = (data: string[]) => ({
    signed: "ed25519" as const,
    binary: { encoding: "base64" as const, data },
    parsed: [
      { id: BTC, price: { price: "6000000000000", conf: "600000000", expo: -8, publish_time: 1_000 } },
      { id: "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace", price: { price: "300000000000", conf: "30000000", expo: -8, publish_time: 1_000 } },
    ],
  });

  it("each feed keeps its own signature", () => {
    const got: PriceUpdate[] = [];
    handleEvent(event(["c2lnQQ==", "c2lnQg=="]), new Set([BTC, "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace"]), (u) => got.push(u));
    expect(got.map((u) => u.updateData)).toEqual([["c2lnQQ=="], ["c2lnQg=="]]);
  });

  it("refuses an event without one signature per feed", () => {
    expect(() => handleEvent(event(["c2lnQQ=="]), new Set([BTC]), () => {})).toThrow();
  });
});
