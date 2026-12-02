/**
 * What the API reads from the chain rather than the index (it changes with every slot or is set by the admin):
 * config (fees, limits, buckets), markets and the user's free balance, with short caches so many screens don't
 * multiply RPC reads. Mark prices from Hermes in memory.
 */
import type { Address } from "@solana/kit";
import { fetchMaybeUserAccount, findUserAccountPda, type Market } from "@tradrbot/solana-client";

import { programId } from "../../shared/config.js";
import { pythToWad } from "../../shared/math.js";
import { allMarkets, readConfig, type Rpc } from "../../shared/solana.js";
import type { PriceFeed } from "../../prices/hermes.js";

export function cached<T>(ms: number, fn: () => Promise<T>) {
  let value: { at: number; v: Promise<T> } | undefined;
  return () => {
    if (!value || Date.now() - value.at > ms) {
      value = { at: Date.now(), v: fn() };
      value.v.catch(() => (value = undefined));
    }
    return value.v;
  };
}

export function createChainReads(rpc: Rpc, prices: PriceFeed, priceMaxAge: number) {
  const config = cached(1_000, () => readConfig(rpc));
  const markets = cached(30_000, async () => new Map<number, Market>((await allMarkets(rpc)).map((m) => [m.data.id, m.data])));
  return {
    config,
    markets,
    async balance(user: Address): Promise<bigint> {
      const [pda] = await findUserAccountPda({ owner: user }, { programAddress: programId() });
      const a = await fetchMaybeUserAccount(rpc, pda, { commitment: "confirmed" });
      return a.exists ? a.data.balance : 0n;
    },
    /** Latest Pyth price (WAD), unless older than `priceMaxAge` (Hermes down): then none rather than a stale one. */
    markPrice(feedId: string): bigint | undefined {
      const u = prices.store.latest(feedId);
      return u && Date.now() / 1000 - u.publishTime <= priceMaxAge ? pythToWad(u.price, u.expo) : undefined;
    },
  };
}
export type ChainReads = ReturnType<typeof createChainReads>;

/** Per-position cap in force: the config's ceiling, lowered by the keeper's pool-scaled cap. */
export const maxNotionalOf = (m: Market) => (m.risk.maxNotional > 0n && m.risk.maxNotional < m.config.maxNotional ? m.risk.maxNotional : m.config.maxNotional);
